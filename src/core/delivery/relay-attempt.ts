/** One attempt's POST and what follows its answer, and the settling of a send that had none (the transitions of relay-ledger.ts). */
import { crashPoint } from "../crash.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import type { Posted } from "./relay.ts";
import { landWith, settledCarry } from "./relay-carry.ts";
import { deadLetter } from "./relay-compose.ts";
import type { Carried, Ctx, InlineRights, Landing, Lane } from "./relay-ctx.ts";
import { deliveredLog } from "./relay-delivered-log.ts";
import type { FreshStart } from "./relay-fresh.ts";
import { settleFresh } from "./relay-fresh.ts";
import { clearLedger, markUnknown, RECHECK_MS, readLedger, reap, start, unsent, wait } from "./relay-ledger.ts";
import { withInlineRights } from "./relay-prereq.ts";
import { noteFailure } from "./relay-refuse.ts";

/** The attempt the relay is about to POST: the row and its text, with whatever rides in it. */
export type Attempt = {
	l: Lane;
	row: OutboxRow;
	/** The row as POSTed: with the held news that rides in it, when there is any. */
	post: OutboxRow;
	n: number;
	before: OutboxRow[];
	target: string | undefined;
	inline: InlineRights | undefined;
	carried: Carried | undefined;
	/** The fresh start the policy asked for (relay-fresh.ts); it happens only when the rights ride in this POST and the pointer fits. */
	fresh: FreshStart | undefined;
	thread: string | undefined;
};

/** The one POST of an attempt (the full rights riding in it, when `rightsInline` found a gap), and what follows its answer. */
export async function posted(r: Ctx, a: Attempt): Promise<OutboxRow[]> {
	const { l, row, post, n, before, target, inline, carried } = a;
	const own = inline ? withInlineRights(post, inline) : carried ? post.message : undefined;
	const { text, fresh } = settleFresh(r, row, { want: a.fresh, inline, text: own ?? post.message, own });
	// A transport that reports its start does so just before its request; any other is taken to have started when it is called.
	if (l.wake.reports !== true) start(r, row);
	const res = await r.post(l, row, {
		...(target ? { target } : {}),
		...(text !== undefined ? { message: text } : {}),
		...(fresh ? { fresh: { ...(a.thread ? { thread: a.thread } : {}) } } : {}),
		...(l.wake.reports === true ? { onStart: () => start(r, row) } : {}),
	});
	const p: Posted = { l, row, n, res, before, ...(inline ? { inline } : {}), ...(carried ? { carried } : {}) };
	return res.ok ? accepted(r, p) : refused(r, p);
}

/** The transport accepted the POST: the row is owed its delivered commit, which lands now (the rows delivered include it only if it did). */
function accepted(r: Ctx, { l, row, n, res, before, inline, carried }: Posted): OutboxRow[] {
	crashPoint("accepted");
	r.owed.set(row.id, row);
	l.look.lastPostAt = r.clock();
	l.failures = 0;
	r.notBefore.delete(row.id);
	r.d.log("delivered", deliveredLog(l, row, n, res));
	// The rights and the held news that rode in this POST are recorded in the SAME commit as the wake (relay-carry.ts `landWith`), and on every retry of it.
	const landing: Landing = { l, ...(inline ? { inline } : {}), ...(carried ? { carried } : {}) };
	r.landing.set(row.id, landing);
	return landWith(r, row, landing) ? [...before, row] : before;
}

/**
 * The POST did not deliver. `unsent`: the transport sent nothing, the attempt is given back and the wake waits. `unknown`: a send started and
 * has no answer, on a transport that can settle it: the wake is not sent again or dead-lettered, even at its limit, until the backend says.
 * Otherwise the attempt failed: it stays counted, and the row is dead-lettered at the cap or waits its pause.
 */
function refused(r: Ctx, p: Posted): OutboxRow[] {
	const { l, row, n, res, before } = p;
	r.store.tx(() => r.store.steward.clearAttemptGen(row.id));
	if (res.unsent) {
		unsent(r, row);
		noteFailure(r, p, "deliver-waiting");
		wait(r, l, row, res.retryAfterMs === undefined ? {} : { retryAfterMs: res.retryAfterMs });
		return before;
	}
	noteFailure(r, p, "deliver-error");
	if (res.unknown && l.wake.settle) {
		markUnknown(r, row);
		r.notBefore.set(row.id, r.clock() + RECHECK_MS);
		return before;
	}
	clearLedger(r, row.deliveryId);
	if (n >= r.max) deadLetter(r, l, row, n);
	else r.notBefore.set(row.id, r.clock() + r.pause(n));
	return before;
}

/**
 * Before anything else for a wake whose attempt started a send and has no answer (a timeout, a lost reply, or a crash in the middle of it):
 * ask the backend. Landed: the wake is delivered, with exactly the news its dispatch carried. Gone, or a transport that cannot say: that attempt
 * failed, and the wake goes on. Not yet, or cannot be told: the wake waits, and nothing is counted. Undefined: nothing was open.
 */
async function settleOpen(r: Ctx, l: Lane, row: OutboxRow): Promise<OutboxRow[] | undefined> {
	const led = readLedger(r, row.deliveryId);
	// No ledger row but attempts behind the row: a build from before the ledger left it, so the transport is asked, as for an open send.
	const unanswered = led ? led.open && led.started : row.attempts > 0;
	if (!unanswered) return undefined;
	const verdict = await l.wake.settle?.(row.deliveryId);
	if (verdict === "landed") {
		r.d.log("wake-fresh-landed", { deliveryId: row.deliveryId });
		r.owed.set(row.id, row);
		r.notBefore.delete(row.id);
		const news = settledCarry(r, l, led?.carried);
		const landing: Landing = { l, ...(news ? { carried: news } : {}) };
		r.landing.set(row.id, landing);
		return landWith(r, row, landing) ? [row] : [];
	}
	if (verdict === "wait" || verdict === "unknown") {
		r.d.log("deliver-waiting", { deliveryId: row.deliveryId, reason: `the earlier send is ${verdict}` });
		wait(r, l, row, { legacy: !led });
		return [];
	}
	clearLedger(r, row.deliveryId);
	return undefined;
}

/**
 * Everything the relay settles about a wake before it counts a new attempt: an unanswered send is settled (it may deliver the wake, or make it
 * wait), an attempt counted and never started is given back, and a wake with its attempts all spent by started sends that failed is dead-lettered.
 * The rows to return when the wake is done for this pass, undefined to go on to the attempt.
 */
export async function beforeAttempt(r: Ctx, l: Lane, row: OutboxRow): Promise<OutboxRow[] | undefined> {
	const done = await settleOpen(r, l, row);
	if (done) return done;
	const attempts = row.attempts - reap(r, l, row);
	if (attempts < r.max) return undefined;
	deadLetter(r, l, row, attempts);
	return [];
}
