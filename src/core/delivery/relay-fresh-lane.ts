/**
 * The fresh-context lane (#151): a Steward wake that starts a new session is sent as ONE IMMUTABLE COMMAND. T3 de-duplicates by command id and
 * answers a repeat of an accepted one with the original success (it creates no second message), a repeat of a rejected one with "previously
 * rejected", and a command it never saw by delivering it. So when a reply is lost the answer is to send the identical command again: the repeat IS
 * the receipt lookup, and nothing is polled. What makes that safe is that nothing a command is made of ever changes (store-fresh.ts): not the
 * thread (T3 refuses one id for another thread), not the text (T3 ignores the text of a replay), not the news it carries.
 *
 * The states of one wake with commands C1..Ck. `attempts` counts the tries that ended without an answer or in a proven rejection, since the last retry.
 *
 *   state                  exactly when                                          the news Ck carries
 *   ---------------------  ----------------------------------------------------  ------------------------------------------
 *   mint                   no command, or Ck is rejected, and attempts < max     none claimed (a rejection released it)
 *   resend                 Ck has no result                                      stays claimed by Ck
 *   delivered              Ck answered success (new or replayed)                 bound delivered, exactly Ck's, in that commit
 *   webhook, last try      Ck was proven rejected and one attempt is left        released, in the commit that records the rejection
 *   dead_letter, rejected  Ck was proven rejected and attempts reached max       released, in the commit that records the rejection
 *                          (only a budget of one: otherwise the webhook had the last try)
 *   dead_letter, poison    attempts >= max when a try begins and Ck has no       stays claimed; a retry resends Ck unchanged
 *                          result: the daemon died in `max` tries
 *   cancelled (operator)   the operator cancels                                  Ck unresolved: stays claimed, one alarm names it
 *
 * One try is: ONE transaction that checks the budget, counts the attempt and, when it mints, inserts the command (so a crash at any step can lose
 * neither the wake's fresh ownership nor its budget); the send; then ONE transaction for the answer. A try the process survived but T3 did not
 * answer (a timeout, a lost reply, a refusal without a receipt, a connection failure) is refunded and backs off, so only a daemon that DIES in its
 * tries spends the budget. A wake in backoff is skipped (`notBefore`), so it never blocks the wakes behind it.
 */
import { crashPoint } from "../crash.ts";
import type { AlarmText } from "../messages.ts";
import { freshStamp } from "../steward/rights-fresh.ts";
import { invalidateRights } from "../steward/rights-sent.ts";
import type { GenSnapshot } from "../steward/steward-gens.ts";
import type { WakeCommand } from "../store/store-fresh.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import { commandSeed, finalSendMessage } from "./deliver.ts";
import { mayMint } from "./fresh-start.ts";
import { land } from "./relay-compose.ts";
import { type Carried, type Ctx, type InlineRights, type Lane, raise } from "./relay-ctx.ts";
import { type FreshStart, fitFresh, lastTryByWebhook } from "./relay-fresh.ts";
import { freshAlarms } from "./relay-fresh-alarms.ts";
import { ownText } from "./relay-prereq.ts";

/** How long a command may wait unresolved, measured from its immutable `created_at`, before its alarm. */
export const STUCK_MS = 15 * 60_000;
/** The pause after a try T3 did not answer: 30 s, 1 m, 2 m, 5 m, then every 15 m. */
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 900_000];

/** What the send gate hands the lane once a wake is composed (relay-send.ts). */
type MintArgs = {
	l: Lane;
	row: OutboxRow;
	post: OutboxRow;
	inline: InlineRights | undefined;
	carried: Carried | undefined;
	want: FreshStart | undefined;
	snap: GenSnapshot | undefined;
	before: OutboxRow[];
};

export type FreshLane = {
	/** Consecutive unanswered tries of each wake (by row id), for the pause between them. In memory: a restart tries every pending wake at once, each try still idempotent. */
	fails: Map<number, number>;
	/** Whether the wake has a command T3 has not answered: it is resent whatever the webhook's readiness (the relay's pass asks). */
	awaiting(l: Lane, row: OutboxRow): boolean;
	/** Whether the lane owns this wake for a new try: it has a command, or it has never been tried (any other wake has a webhook history and keeps it). */
	eligible(row: OutboxRow): boolean;
	/** The wake has a command T3 has not answered: send that very command again, whatever else changed. Undefined when it has none. */
	resume(l: Lane, row: OutboxRow, prerequisite: boolean): Promise<OutboxRow[] | undefined>;
	/** The wake is composed and goes fresh: mint its command and try it. Undefined when it does not go fresh (it goes by the webhook as it always did). */
	mint(a: MintArgs): Promise<OutboxRow[] | undefined>;
	/** Once a pass, whatever the transport's readiness or any backoff: the alarms of commands that wait too long, and of news a cancel left claimed. */
	scan(): void;
};

/** Raises an alarm once per episode: not while its item is open. Inside the caller's transaction, so the row commits with the state change that asked for it. */
function raiseOnce(r: Ctx, key: string, a: AlarmText): void {
	const open = r.store.items.get("alarm", key);
	if (open && open.status !== "resolved") return;
	raise(r, key, a);
}
const resolveAlarm = (r: Ctx, key: string): void => void r.store.items.resolve("alarm", key, r.clock());
const unresolvedKey = (c: WakeCommand) => `wake-unresolved:${c.deliveryId}:${c.seq}`;

/** A wake that ends here: poison when its last command has no result (stays claimed), or rejected every time (released). Inside the caller's transaction. */
function deadLetter(r: Ctx, row: OutboxRow, open: WakeCommand | undefined): void {
	if (!r.store.wakes.finish(row.id, "dead_letter", r.clock())) return;
	r.notBefore.delete(row.id);
	r.d.log("deliver-dead-letter", {
		deliveryId: row.deliveryId,
		attempts: row.attempts,
		fresh: true,
		poison: Boolean(open),
	});
	// The command's own "waiting too long" alarm, if it was raised, stays open until the command resolves: a retry that sticks again must not alert twice.
	if (open) raiseOnce(r, `wake-crashing:${row.deliveryId}`, freshAlarms.crashing(row.deliveryId, r.max));
	else raiseOnce(r, `wake-rejected:${row.deliveryId}`, freshAlarms.rejected(row.deliveryId, r.max));
}

type Began = number | "dead" | "gone";

/**
 * The start of a try, ONE transaction: the wake must still be pending; at the budget it is dead-lettered here and now (so the poison check and its
 * transition cannot be split by a crash); otherwise the attempt is counted and, when minting, the command is inserted with it.
 */
function begin(
	r: Ctx,
	row: OutboxRow,
	o: { expectGen?: number; mint?: Omit<WakeCommand, "result">; open?: WakeCommand },
): Began {
	return r.store.tx((): Began => {
		const cur = r.store.wakes.find(row.deliveryId);
		if (cur?.status !== "pending") return "gone";
		if (cur.attempts >= r.max) {
			deadLetter(r, cur, o.open);
			return "dead";
		}
		const n = r.store.wakes.beginAttempt(cur.id, r.clock(), o.expectGen);
		if (n === undefined) return "gone";
		crashPoint("command-minting");
		if (o.mint) {
			const epoch = invalidateRights(r.store);
			const minted = o.mint.stamp ? { ...o.mint, stamp: { ...o.mint.stamp, epoch } } : o.mint;
			r.store.fresh.mint(minted);
		}
		crashPoint("attempt-begun");
		return n;
	});
}

/** The one send of a command, exactly as frozen, and what follows T3's answer. */
async function attempt(
	r: Ctx,
	a: { lane: FreshLane; l: Lane; row: OutboxRow; cmd: WakeCommand; n: number },
): Promise<OutboxRow[]> {
	const { lane, l, row, cmd, n } = a;
	const res = await r.post(l, row, {
		message: cmd.text,
		fresh: { thread: cmd.threadId },
		command: { seed: commandSeed(cmd.deliveryId, cmd.seq) },
	});
	if (res.ok) {
		crashPoint("accepted");
		if (!landed(r, row, cmd, n)) return unanswered(r, lane, { row, cmd, n }, "the delivered commit failed");
		lane.fails.delete(row.id);
		return [row];
	}
	if (res.rejected) {
		lane.fails.delete(row.id);
		return rejected(r, row, cmd);
	}
	return unanswered(r, lane, { row, cmd, n }, res.error ?? `HTTP ${res.status ?? "?"}`);
}

/** T3 said success (new or replayed): ONE transaction records it, delivers the wake with the generation and rights stamp it was composed for, and binds exactly its news. */
function landed(r: Ctx, row: OutboxRow, cmd: WakeCommand, n: number): boolean {
	const ok = land(r, row, {
		...(cmd.stamp ? { inline: { text: "", stamp: cmd.stamp } } : {}),
		gen: cmd.gen,
		fresh: true,
		alongside: () => {
			r.store.fresh.record(cmd.commandId, "landed", r.clock());
			resolveAlarm(r, unresolvedKey(cmd));
			resolveAlarm(r, `wake-crashing:${row.deliveryId}`);
			return r.store.fresh.bindNews(cmd, r.clock());
		},
	});
	if (ok)
		r.d.log("wake-command-landed", { deliveryId: row.deliveryId, seq: cmd.seq, attempt: n, news: cmd.newsIds.length });
	return ok;
}

/** T3's receipt says the command never landed and never will: ONE transaction records it, which releases its news, and ends the wake when the budget is used, or gives its last try to the webhook. */
function rejected(r: Ctx, row: OutboxRow, cmd: WakeCommand): OutboxRow[] {
	r.store.tx(() => {
		const cur = r.store.wakes.find(row.deliveryId);
		// With the time of the wake's last attempt: a later attempt by another path shows in it (mayMint).
		if (!r.store.fresh.record(cmd.commandId, "rejected", r.clock(), cur?.lastAttemptAt)) return;
		resolveAlarm(r, unresolvedKey(cmd));
		if (cur?.status !== "pending") return;
		if (cur.attempts >= r.max) deadLetter(r, cur, undefined);
		else if (cur.attempts === r.max - 1) lastTryByWebhook(r, cur);
	});
	r.d.log("wake-command-rejected", { deliveryId: row.deliveryId, seq: cmd.seq, news: cmd.newsIds.length });
	r.notBefore.set(row.id, r.clock() + r.pause(1));
	return [];
}

/** Anything T3 did not answer: the attempt is given back, the wake backs off, and nothing counts toward the failure alarm of the webhook. */
function unanswered(
	r: Ctx,
	lane: FreshLane,
	w: { row: OutboxRow; cmd: WakeCommand; n: number },
	error: string,
): OutboxRow[] {
	const { row, cmd, n } = w;
	r.store.wakes.refundAttempt(row.id);
	const k = (lane.fails.get(row.id) ?? 0) + 1;
	lane.fails.set(row.id, k);
	r.notBefore.set(row.id, r.clock() + (BACKOFF_MS[Math.min(k, BACKOFF_MS.length) - 1] as number));
	r.d.log("wake-command-failed", { deliveryId: row.deliveryId, seq: cmd.seq, attempt: n, error: error.slice(0, 200) });
	return [];
}

/** The ids a wake's text is minted with: its own at seq 1, the held news it carries, the thread and generation of the snapshot it was composed in. */
function commandOf(a: MintArgs, text: string, seq: number, now: number): Omit<WakeCommand, "result"> {
	const { row, snap, carried, inline } = a;
	const stamp = inline?.stamp ? freshStamp(inline.stamp, inline.freshFrom) : undefined;
	return {
		commandId: `${row.deliveryId}#${seq}`,
		deliveryId: row.deliveryId,
		seq,
		threadId: snap?.thread as string,
		gen: snap?.gen as number,
		text,
		newsIds: carried?.members ?? [],
		...(carried ? { news: carried.composed } : {}),
		...(stamp ? { stamp } : {}),
		createdAt: now,
	};
}

/**
 * The wake goes on by the webhook (the gate calls this when no command was minted): if it has commands they were all proven rejected, and the webhook
 * can accept a post whose reply is lost, so the wake is marked, BEFORE that attempt is counted, as never to be given another command.
 */
function leave(r: Ctx, row: OutboxRow): void {
	if (r.store.fresh.commands(row.deliveryId).length > 0) r.store.fresh.leave(row.deliveryId, r.clock());
}

/** The wake's last command, when T3 has not answered it. */
function openCommand(r: Ctx, deliveryId: string): WakeCommand | undefined {
	const last = r.store.fresh.commands(deliveryId).at(-1);
	return last && !last.result ? last : undefined;
}

/** The wake has a command T3 has not answered: send that very command again. Never the webhook: this wake may have landed already, and only its command can say. */
async function resume(r: Ctx, lane: FreshLane, l: Lane, row: OutboxRow): Promise<OutboxRow[] | undefined> {
	const open = openCommand(r, row.deliveryId);
	if (!open) return undefined;
	if (!l.wake.fresh) {
		if (!r.reported.has(`fresh-unavailable:${row.deliveryId}`)) {
			r.reported.add(`fresh-unavailable:${row.deliveryId}`);
			r.d.log("wake-fresh-hold", { deliveryId: row.deliveryId, seq: open.seq });
			raise(r, "wake-fresh-unavailable", freshAlarms.unavailable());
		}
		return [];
	}
	const n = begin(r, row, { open });
	if (typeof n !== "number") return [];
	crashPoint("attempt-counted");
	return attempt(r, { lane, l, row, cmd: open, n });
}

/** The command a composed wake goes with, and what it is logged as, or undefined when the wake does not go fresh. */
function fitted(r: Ctx, a: MintArgs): { text: string; event: string; fields: Record<string, unknown> } | undefined {
	const { l, row } = a;
	const own = ownText(a.post, a.inline, a.carried);
	const fit = fitFresh(r, row, { want: a.want, inline: a.inline, text: own ?? a.post.message, own });
	if (!fit?.fresh || fit.text === undefined) return undefined;
	const framed = finalSendMessage(fit.text, row.deliveryId);
	const text = l.wake.render ? l.wake.render(framed, row.deliveryId) : framed;
	return text === undefined ? undefined : { text, event: fit.event, fields: fit.fields };
}

/** The wake is composed and goes fresh: its command is minted with the attempt (one transaction) and tried. */
async function mint(r: Ctx, lane: FreshLane, a: MintArgs): Promise<OutboxRow[] | undefined> {
	const { l, row, snap } = a;
	if (!snap?.thread || !a.want) return undefined;
	const fit = fitted(r, a);
	if (!fit) return undefined;
	const seq = (r.store.fresh.commands(row.deliveryId).at(-1)?.seq ?? 0) + 1;
	const cmd = commandOf(a, fit.text, seq, r.clock());
	let n: Began;
	try {
		n = begin(r, row, { expectGen: snap.gen, mint: cmd });
	} catch (e) {
		r.d.log("wake-command-mint-failed", { deliveryId: row.deliveryId, error: String(e).slice(0, 200) });
		return a.before;
	}
	if (typeof n !== "number") return a.before;
	crashPoint("attempt-counted");
	const persisted = r.store.fresh.commands(row.deliveryId).at(-1) ?? cmd;
	if (a.inline?.freshOnly)
		r.d.log("rights-inlined", { deliveryId: row.deliveryId, reason: "fresh context wake starts a new session" });
	r.d.log(fit.event, fit.fields);
	r.d.log("wake-command-minted", { deliveryId: row.deliveryId, seq, news: persisted.newsIds.length });
	return [...a.before, ...(await attempt(r, { lane, l, row, cmd: persisted, n }))];
}

/** The alarms of one unresolved command, by what became of its wake. A poison or rejected wake raised its own when it was dead-lettered. */
function scanOne(r: Ctx, c: WakeCommand): void {
	const w = r.store.wakes.find(c.deliveryId);
	if (w?.status === "pending") {
		if (r.clock() - c.createdAt < STUCK_MS) return;
		r.store.tx(() => raiseOnce(r, unresolvedKey(c), freshAlarms.unresolved(c.deliveryId, c.seq, STUCK_MS / 60_000)));
	} else if (w?.status !== "dead_letter") {
		r.store.tx(() => {
			resolveAlarm(r, unresolvedKey(c));
			if (!c.newsIds.length) return;
			const key = `wake-news-cancelled:${c.deliveryId}:${c.seq}`;
			raiseOnce(r, key, freshAlarms.newsCancelled(c.deliveryId, c.seq, c.newsIds));
		});
	}
}

function createLane(r: Ctx): FreshLane {
	const lane: FreshLane = {
		fails: new Map(),
		eligible: (row) => mayMint(r.store, row),
		awaiting: (l, row) => !l.desk && openCommand(r, row.deliveryId) !== undefined,
		resume: (l, row, prerequisite) => (prerequisite || l.desk ? Promise.resolve(undefined) : resume(r, lane, l, row)),
		mint: async (a) => {
			const out = await mint(r, lane, a);
			if (!out) leave(r, a.row);
			return out;
		},
		scan: () => {
			for (const c of r.store.fresh.unresolved()) scanOne(r, c);
		},
	};
	return lane;
}

/**
 * Called once, when the relay is built (it holds the lock). Without `freshContext` on it does nothing at all: the relay is main's own, with no lane and no
 * read of a fresh table. With it, the claim on the news is made visible to this connection and the lane starts. The value is the one the daemon read once
 * and froze (daemon.ts), the same one the adapter was built from, and the startup guard (fresh-start.ts) has already refused any restart whose mode does
 * not match what is in flight, so there is nothing to finish, fence or drain here.
 */
export function withFresh(r: Ctx): Ctx {
	const cfg = r.d.freshContext;
	if (!cfg || cfg.policy === "off") return r;
	r.store.fresh.claimNews();
	r.fresh = createLane(r);
	return r;
}
