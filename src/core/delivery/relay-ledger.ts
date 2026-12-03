/**
 * The delivery ledger: everything the relay must remember about ONE wake between its attempts, as ONE row in SQLite (`wake-ledger:<delivery id>`),
 * written in the same transaction as the outbox change it pairs with. Nothing here is held in memory, and no time is compared to decide who pays:
 * a counted attempt is paid for by the send that started IN it, which is a flag on the attempt, not an inference from clocks.
 *
 * The row exists only while something about the wake is unsettled (an open attempt, an unanswered send, a wait); it is deleted when the wake is
 * delivered, dead-lettered or failed for good, so scanning every row stays cheap.
 *
 *   seq        the id of the latest counted attempt; every BEGIN raises it
 *   open       the attempt `seq` has no result yet
 *   started    a send really started in attempt `seq` (the transport reports it just before its request)
 *   unknown    the send of `seq` ended without an answer (timeout, lost reply) on a transport that can settle it
 *   carried    the held news riding in the dispatch of `seq`
 *   frozen     the news of a send given back as absent from T3's record: the send under the same ids carries exactly that, never other news
 *   crashed    attempts in a row counted and never started, each refunded; the third is a poison wake (the bound a crash loop would otherwise lose)
 *   waitingSince, alarmed   when the wake first waited on a backend that could not say what became of its send, and whether it raised its alarm
 *
 * Transitions, each with its invariant (restated in the PR that introduced it):
 *   REAP     (just before BEGIN) an attempt that is open and never started (a crash between its count and its send) is refunded, whatever the count.
 *   BEGIN    attempts + 1, a NEW seq, open, not started, with the news it carries.               I1: attempts = sends started + at most one open attempt.
 *   START    started = true, just before the request.                                            I2: started implies the request was begun.
 *   OK       the wake is delivered and the row deleted in the delivered commit, with exactly the news in `carried`.   I3: news bound = news carried.
 *   FAILED   a definite failure (an HTTP status, a typed refusal): the row is deleted; attempts stay counted.
 *   UNKNOWN  started, no answer, settle-able: `unknown`; the wake is neither sent again nor dead-lettered.   I4: a landed send is never dead-lettered.
 *   UNSENT   the transport sent nothing: attempts - 1, open = false; the wake waits.                 I1 again.
 *            A transport that THREW before its request is the same, and counts toward POISON like a crash.
 *   SETTLE   (before anything else, for an open started attempt, whatever the cause: UNKNOWN or a crash) landed: delivered with `carried`;
 *            gone (T3's record does not show it): the attempt is GIVEN BACK, not failed, and the wake sends again under the same ids (T3 drops a
 *            repeat), still claiming the news it carried; wait/unknown: the wake waits, nothing is counted.   I5: a send with no answer is never a
 *            failure and never a dead letter.
 *   LIMIT    attempts >= max with no open attempt: dead-lettered, row deleted, `carried` released.    I6: dead-lettered only after max started sends got a definite failure.
 *   POISON   the third REAP in a row with no send ever started: dead-lettered as a poison wake, one alarm. I9: the only dead letter with zero sends.
 *            Not for a wake with a `frozen` send behind it (given back as absent, and so possibly landed late): that one waits under its alarm.
 *   WAIT     waitingSince on first wait, kept until the wake is delivered or gone; past the bound, `alarmed` and ONE alarm, recorded in the same
 *            transaction as the flag.                                                                  I7: one alarm per stuck episode, across restarts.
 *   CLAIM    held news in a started attempt of a PENDING wake is not composed or carried by anything else; a cancelled or dead-lettered
 *            wake's is bound if its send landed, released if not, and claimed until T3 can say.      I8: news is sent once, and never held for good.
 *
 * While the transport does not report (`reports()` false: the feature is off, any other transport) none of this runs and the relay counts an
 * attempt before the POST exactly as it always did, a crash before the POST included.
 */
import { crashPoint } from "../crash.ts";
import { type AlarmText, alarms } from "../messages.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import { type Ctx, type Lane, raise } from "./relay-ctx.ts";

export type Ledger = {
	seq: number;
	open: boolean;
	started: boolean;
	unknown: boolean;
	carried: string[];
	/**
	 * Set once a send of this wake has been given back after it may have landed (SETTLE gone): the news that send carried. T3 drops a repeat of a
	 * message id, so the send under the same id must carry exactly this news (none, if the list is empty): anything else would be bound delivered
	 * with the wake and never reach T3.
	 */
	frozen?: string[];
	/** Attempts in a row counted and never started, each given back (`reap`): a wake whose build or send kills the process. */
	crashed?: number;
	waitingSince?: number;
	alarmed?: boolean;
	/** The wake's own preflight episode (the destination not ready for THIS wake): since when, and whether its one alarm was raised. */
	pfSince?: number;
	pfAlarmed?: boolean;
};

/** The two stuck episodes a wake can have, each with its own start and its own flag. */
export type Episode = "wait" | "preflight";
const FIELDS = {
	wait: { since: "waitingSince", alarmed: "alarmed" },
	preflight: { since: "pfSince", alarmed: "pfAlarmed" },
} as const;

const PREFIX = "wake-ledger:";
/** How long a wake may be stuck before it raises its own alarm (the preflight setting, when there is one). */
const STUCK_ALARM_AFTER_MS = 15 * 60_000;
/** Attempts counted and never started, in a row, after which a wake is a poison wake. Main's attempt bound (3) for a send that never starts. */
const POISON_AFTER = 3;
/** How long a waiting wake is left alone before the backend is asked again. */
export const RECHECK_MS = 30_000;

const ledgerKey = (deliveryId: string): string => `${PREFIX}${deliveryId}`;
export const readLedger = (r: Ctx, deliveryId: string): Ledger | undefined =>
	r.store.state.get<Ledger>(ledgerKey(deliveryId));
const write = (r: Ctx, deliveryId: string, led: Ledger): void => r.store.state.set(ledgerKey(deliveryId), led);
export const clearLedger = (r: Ctx, deliveryId: string): void => r.store.state.delete(ledgerKey(deliveryId));
/** The delivery ids that have a ledger row. */
export const ledgerIds = (r: Ctx): string[] => r.store.state.keys(PREFIX).map((k) => k.slice(PREFIX.length));

/** Whether this wake's attempts run through the ledger: its transport reports its starts (the feature is on), or it already has a row (it is in flight). */
export const tracked = (r: Ctx, l: Lane, row: OutboxRow): boolean =>
	l.wake.reports?.() === true || readLedger(r, row.deliveryId) !== undefined;

const blank = (): Ledger => ({ seq: 0, open: false, started: false, unknown: false, carried: [] });

/**
 * BEGIN: the attempt is counted, with the news it carries, under a NEW seq. A previous attempt counted and never started (a crash between its
 * count and its send) was given back by `reap` just before, so the count here is exactly the sends started plus this one.
 */
export function begin(
	r: Ctx,
	row: OutboxRow,
	expectGen: number | undefined,
	carried: readonly string[],
): number | undefined {
	return r.store.tx(() => {
		const led = readLedger(r, row.deliveryId) ?? blank();
		const n = r.store.wakes.beginAttempt(row.id, r.clock(), expectGen);
		crashPoint("attempt-begun");
		write(r, row.deliveryId, {
			...led,
			seq: led.seq + 1,
			open: n !== undefined,
			started: false,
			unknown: false,
			carried: n !== undefined ? [...carried] : [],
		});
		return n;
	});
}

/**
 * An attempt counted and never started (a crash between its count and its send, or a transport that threw before it began) is given back, now,
 * whatever the count. Returns what was done: `refunded` 0 or 1, and `poison` when this was the third in a row, which the caller dead-letters.
 */
export function reap(r: Ctx, row: OutboxRow): { refunded: number; poison: boolean } {
	return r.store.tx(() => {
		const led = readLedger(r, row.deliveryId);
		if (!led?.open || led.started) return { refunded: 0, poison: false };
		r.store.wakes.refundAttempt(row.id);
		const crashed = (led.crashed ?? 0) + 1;
		write(r, row.deliveryId, { ...led, open: false, carried: [], crashed });
		r.d.log("deliver-attempt-refunded", {
			deliveryId: row.deliveryId,
			reason: "an attempt was counted and its send never started",
		});
		return { refunded: 1, poison: crashed >= POISON_AFTER };
	});
}

/** POISON: the wake is dead-lettered by the caller; this is its one alarm, recorded with the dead letter. */
export function poisoned(r: Ctx, l: Lane, row: OutboxRow, dead: () => void): void {
	r.store.tx(() => {
		r.d.log("deliver-poison", {
			deliveryId: row.deliveryId,
			reason: "the daemon died before its send began, three attempts in a row",
		});
		raise(r, l.akey(`wake-crashing:${row.deliveryId}`), alarms.wakeCrashing(row.deliveryId, POISON_AFTER));
		r.reported.add(row.deliveryId);
		dead();
	});
}

/** START: a send of the open attempt has begun. A streak of crashes before the send is over. */
export function start(r: Ctx, row: OutboxRow): void {
	r.store.state.update<Ledger>(ledgerKey(row.deliveryId), (led) => {
		if (!led) return led;
		const { crashed: _c, ...rest } = led;
		return { ...rest, started: true };
	});
}

/** UNKNOWN: the started send ended without an answer. */
export function markUnknown(r: Ctx, row: OutboxRow): void {
	r.store.state.update<Ledger>(ledgerKey(row.deliveryId), (led) => (led ? { ...led, unknown: true } : led));
}

/**
 * The attempt is given back and the row stays (it may be waiting). The transport sent nothing (UNSENT): the news it was to carry is free again.
 * Or the send with no answer is not in T3's record (SETTLE gone, `sendAgain`): the wake sends again under the same ids, and the news stays
 * CLAIMED by it, because the record may only be late: no other wake carries what this one may already have delivered.
 */
export function giveBack(r: Ctx, row: OutboxRow, sendAgain = false): void {
	r.store.tx(() => {
		r.store.wakes.refundAttempt(row.id);
		r.store.state.update<Ledger>(ledgerKey(row.deliveryId), (led) =>
			led
				? {
						...led,
						open: false,
						unknown: false,
						...(sendAgain ? { frozen: led.frozen ?? led.carried } : { started: false, carried: [] as string[] }),
					}
				: led,
		);
	});
}

/**
 * The wake's ONE alarm of the stuck episode, recorded WITH the flag that says it was raised, in one transaction: a failure between the two can
 * neither hide the alarm (the flag is not committed) nor repeat it (both are). `immediate` raises it at once, otherwise once the wake has been
 * stuck as long as the bound.
 */
export function alarmOnce(
	r: Ctx,
	row: OutboxRow,
	a: { key: string; text: () => AlarmText; immediate?: boolean; episode?: Episode },
): void {
	const f = FIELDS[a.episode ?? "wait"];
	r.store.tx(() => {
		const led = readLedger(r, row.deliveryId);
		const since = led?.[f.since];
		if (!led || led[f.alarmed] || since === undefined) return;
		if (!a.immediate && r.clock() - since < (r.d.preflightAlarmAfterMs ?? STUCK_ALARM_AFTER_MS)) return;
		raise(r, a.key, a.text());
		write(r, row.deliveryId, { ...led, [f.alarmed]: true });
	});
}

/** The wake is stuck from now, or was since the episode's start: marks it on first call, in its own row, whatever else the row holds. */
export function stuck(r: Ctx, row: OutboxRow, o: { asOpen?: boolean; episode?: Episode } = {}): void {
	const now = r.clock();
	const since = FIELDS[o.episode ?? "wait"].since;
	r.store.state.update<Ledger>(ledgerKey(row.deliveryId), (prior) => {
		const led = prior ?? { ...blank(), ...(o.asOpen ? { open: true, started: true, unknown: true } : {}) };
		return led[since] === undefined ? { ...led, [since]: now } : led;
	});
}

/** The wake's preflight episode is over (the destination took it): its alarm is resolved and the episode starts afresh next time. */
export function endPreflight(r: Ctx, l: Lane, row: OutboxRow): void {
	const led = readLedger(r, row.deliveryId);
	if (led?.pfSince === undefined && !led?.pfAlarmed) return;
	r.store.tx(() => {
		const key = l.akey(`wake-preflight:${row.deliveryId}`);
		const item = r.store.items.get("alarm", key);
		if (item && item.status !== "resolved") r.store.items.resolve("alarm", key, r.clock());
		const { pfSince: _s, pfAlarmed: _a, ...rest } = led as Ledger;
		write(r, row.deliveryId, rest);
	});
}

/** WAIT: the wake waits on a backend that cannot say, or on a transport that sent nothing. */
export function wait(r: Ctx, l: Lane, row: OutboxRow, o: { retryAfterMs?: number; legacy?: boolean } = {}): void {
	stuck(r, row, { asOpen: o.legacy === true });
	const waited = Math.floor((r.clock() - (readLedger(r, row.deliveryId)?.waitingSince ?? r.clock())) / 60_000);
	alarmOnce(r, row, {
		key: l.akey(`wake-held:${row.deliveryId}`),
		text: () => alarms.wakeHeld(row.deliveryId, waited),
	});
	r.notBefore.set(row.id, r.clock() + (o.retryAfterMs ?? RECHECK_MS));
}

/**
 * CLAIM: held news riding in a started attempt of a wake, by the id of the wake whose dispatch carries it. It stays claimed for as long as the wake
 * has a ledger row: a pending wake sends it again under the same ids, and a wake that left the queue unsettled (cancelled) keeps it until
 * `reconcileCarriers` binds it (the send landed) or releases it (it did not), so nothing else carries what may already have been delivered.
 */
export function claimed(r: Ctx): Map<string, string> {
	const out = new Map<string, string>();
	for (const id of ledgerIds(r)) {
		const led = readLedger(r, id);
		if (led) for (const news of riding(led)) out.set(news, id);
	}
	return out;
}

/** The news a wake may already have delivered: what a started attempt carries, and what an earlier send carried that was given back (`frozen`). */
export const riding = (led: Ledger): string[] => [...(led.started ? led.carried : []), ...(led.frozen ?? [])];
