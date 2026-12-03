/** One attempt's POST and what follows its answer, the settling of a send that had none, and the steps before an attempt (the transitions of relay-ledger.ts). */
import { crashPoint } from "../crash.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import type { Posted } from "./relay.ts";
import { bindSettled, landWith, settledCarry } from "./relay-carry.ts";
import { deadLetter, deadLetterQuiet } from "./relay-compose.ts";
import type { Carried, Ctx, InlineRights, Landing, Lane } from "./relay-ctx.ts";
import { laneOf } from "./relay-ctx.ts";
import { deliveredLog } from "./relay-delivered-log.ts";
import type { FreshStart } from "./relay-fresh.ts";
import { settleFresh } from "./relay-fresh.ts";
import {
	clearLedger,
	giveBack,
	type Ledger,
	ledgerIds,
	markUnknown,
	poisoned,
	RECHECK_MS,
	readLedger,
	reap,
	riding,
	start,
	wait,
} from "./relay-ledger.ts";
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

/** The attempt as it always was, for a wake whose transport keeps no ledger: counted and committed before the POST. */
export function countAttempt(r: Ctx, row: OutboxRow, expectGen: number | undefined): number | undefined {
	return r.store.tx(() => {
		const n = r.store.wakes.beginAttempt(row.id, r.clock(), expectGen);
		crashPoint("attempt-begun");
		return n;
	});
}

/** The one POST of an attempt (the full rights riding in it, when `rightsInline` found a gap), and what follows its answer. */
export async function posted(r: Ctx, a: Attempt): Promise<OutboxRow[]> {
	const { l, row, post, n, before, target, inline, carried } = a;
	const own = inline ? withInlineRights(post, inline) : carried ? post.message : undefined;
	const { text, fresh } = settleFresh(r, row, { want: a.fresh, inline, text: own ?? post.message, own });
	const res = await r.post(l, row, {
		...(target ? { target } : {}),
		...(text !== undefined ? { message: text } : {}),
		...(fresh ? { fresh: { ...(a.thread ? { thread: a.thread } : {}) } } : {}),
		// A wake on the ledger records its start; any other is counted before the POST and nothing more.
		...(readLedger(r, row.deliveryId) ? { onStart: () => start(r, row) } : {}),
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
 * The POST did not deliver. For a wake on the ledger: a send that never STARTED (the transport threw before its request, or said `unsent`) is given
 * back like a crash, and waits; a send that started and has no answer, on a transport that can settle it, is not a failure at all (`unknown`: it is
 * settled against the backend, never dead-lettered meanwhile); anything else is a definite failure and stays counted. Without a ledger it is main's:
 * counted, and dead-lettered at the cap.
 */
function refused(r: Ctx, p: Posted): OutboxRow[] {
	const { l, row, n, res, before } = p;
	r.store.tx(() => r.store.steward.clearAttemptGen(row.id));
	const led = readLedger(r, row.deliveryId);
	if (led && (res.unsent || (!led.started && !res.unknown))) {
		// Nothing started. A transport that says so waits; one that THREW before its request is a crash by another name (it counts toward poison).
		if (res.unsent) {
			giveBack(r, row);
			noteFailure(r, p, "deliver-waiting");
			wait(r, l, row, res.retryAfterMs === undefined ? {} : { retryAfterMs: res.retryAfterMs });
			return before;
		}
		noteFailure(r, p, "deliver-error");
		return unstarted(r, l, row, before);
	}
	noteFailure(r, p, "deliver-error");
	if (led && res.unknown && l.wake.settle) {
		markUnknown(r, row);
		r.notBefore.set(row.id, r.clock() + RECHECK_MS);
		return before;
	}
	if (led) clearLedger(r, row.deliveryId);
	if (n >= r.max) deadLetter(r, l, row, n);
	else r.notBefore.set(row.id, r.clock() + r.pause(n));
	return before;
}

/** An attempt counted whose send never started: given back, and the wake is poison after three in a row. */
function unstarted(r: Ctx, l: Lane, row: OutboxRow, before: OutboxRow[]): OutboxRow[] {
	if (reap(r, row).poison) poisonOrWait(r, l, row);
	else r.notBefore.set(row.id, r.clock() + r.pause(1));
	return before;
}

/**
 * The third attempt in a row that never started: a poison wake, dead-lettered with its own alarm. Unless an earlier send of it may have landed (given
 * back as absent from T3's record, which may only be late): that send's delivery and news are still owed, so the wake is never a dead letter, it waits.
 */
function poisonOrWait(r: Ctx, l: Lane, row: OutboxRow): void {
	if (readLedger(r, row.deliveryId)?.frozen !== undefined) {
		wait(r, l, row);
		return;
	}
	const attempts = r.store.wakes.find(row.deliveryId)?.attempts ?? row.attempts;
	poisoned(r, l, row, () => deadLetterQuiet(r, l, row, attempts));
}

/**
 * Before anything else for a wake whose attempt started a send and has no answer (a timeout, a lost reply, or a crash in the middle of it):
 * ask the backend. Landed: the wake is delivered, with exactly the news its dispatch carried. Not in T3 (gone): the attempt is not a failure, it is
 * given back and the wake goes on, sending again under the same ids, which T3 drops if it did land after all. Not yet, or cannot be told: the wake
 * waits, and nothing is counted. A transport that cannot say (the webhook) counts the attempt as failed, as before. Undefined: nothing was open.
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
	if (verdict === "gone") {
		if (led) giveBack(r, row, true);
		else r.store.wakes.refundAttempt(row.id);
		r.d.log("deliver-attempt-refunded", {
			deliveryId: row.deliveryId,
			reason: "the send with no answer is not in the backend's record",
		});
		return undefined;
	}
	if (led) clearLedger(r, row.deliveryId);
	return undefined;
}

/**
 * Everything the relay settles about a wake before it counts a new attempt: an unanswered send is settled (it may deliver the wake, or make it
 * wait), an attempt counted and never started is given back (the third in a row makes the wake a poison wake), and a wake with its attempts all spent
 * by started sends that failed is dead-lettered. The rows to return when the wake is done for this pass, undefined to go on to the attempt.
 */
export async function beforeAttempt(r: Ctx, l: Lane, row: OutboxRow): Promise<OutboxRow[] | undefined> {
	const done = await settleOpen(r, l, row);
	if (done) return done;
	if (reap(r, row).poison) {
		poisonOrWait(r, l, row);
		return [];
	}
	// The count as it stands now: settling may have given an attempt back, and `row` was read before it.
	const attempts = r.store.wakes.find(row.deliveryId)?.attempts ?? row.attempts;
	if (attempts < r.max) return undefined;
	deadLetter(r, l, row, attempts);
	return [];
}

/**
 * The wakes that left the queue with a send unsettled (cancelled by the operator, dead-lettered, or delivered by another path) still have a ledger
 * row, and it may still claim the news it carried. Their news must not be held for good: if the send landed it is bound delivered with it, if not
 * it is released, and while T3 cannot say it stays claimed and the wake's own alarm covers a wait that is too long.
 */
export async function reconcileCarriers(r: Ctx): Promise<void> {
	for (const id of ledgerIds(r)) {
		const row = r.store.wakes.find(id);
		if (row?.status === "pending") continue;
		const led = readLedger(r, id);
		if (!led) continue;
		if (!(await carrierSettled(r, row, led))) continue;
		clearLedger(r, id);
	}
}

/** Whether a finished wake's ledger row can go: its carried news is bound (landed) or released (not), or it carried none. False: T3 cannot say yet. */
async function carrierSettled(r: Ctx, row: OutboxRow | undefined, led: Ledger): Promise<boolean> {
	const l = laneOf(r, row?.receiver);
	const news = riding(led);
	if (!row || !l?.wake.settle || !news.length) return true;
	if ((r.notBefore.get(row.id) ?? Number.NEGATIVE_INFINITY) > r.clock()) return false;
	const verdict = await l.wake.settle(row.deliveryId);
	if (verdict === "wait" || verdict === "unknown") {
		wait(r, l, row);
		return false;
	}
	if (verdict === "landed") bindSettled(r, l, news);
	return true;
}
