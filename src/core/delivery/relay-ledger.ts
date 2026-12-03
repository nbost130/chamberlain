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
 *   started    a send really started in attempt `seq` (the transport reports it just before its request, or the relay records it before the call
 *              for a transport that does not report)
 *   unknown    the send of `seq` ended without an answer (timeout, lost reply) on a transport that can settle it
 *   carried    the held news riding in the dispatch of `seq`
 *   crashed    attempts in a row counted and never started, each refunded; the third raises an alarm (the bound a crash loop lost)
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
 *   SETTLE   (before anything else, for an open started attempt, whatever the cause: UNKNOWN or a crash) landed: delivered with `carried`;
 *            gone: FAILED; wait/unknown: the wake waits, nothing is counted.                          I5: a send is settled before it is repeated.
 *   LIMIT    attempts >= max with no open attempt: dead-lettered, row deleted, `carried` released.    I6: dead-lettered only after max started sends failed.
 *   WAIT     waitingSince on first wait; past the bound, `alarmed` and ONE alarm.                      I7: one alarm per waiting spell, across restarts.
 *   CLAIM    held news in an open started attempt's `carried` is not composed or carried by anything else.   I8: news is sent once.
 */
import { crashPoint } from "../crash.ts";
import { alarms } from "../messages.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import { type Ctx, type Lane, raise } from "./relay-ctx.ts";

export type Ledger = {
	seq: number;
	open: boolean;
	started: boolean;
	unknown: boolean;
	carried: string[];
	/** Attempts in a row counted and never started, each given back (`reap`): a wake whose build or send kills the process. */
	crashed?: number;
	waitingSince?: number;
	alarmed?: boolean;
};

const PREFIX = "wake-ledger:";
/** How long a wake may wait before it raises its own alarm (the preflight setting, when there is one). */
const WAIT_ALARM_AFTER_MS = 15 * 60_000;
/** Refunded attempts in a row after which a wake raises the alarm that something about it kills the process. */
const CRASH_ALARM_AFTER = 3;
/** How long a waiting wake is left alone before the backend is asked again. */
export const RECHECK_MS = 30_000;

const ledgerKey = (deliveryId: string): string => `${PREFIX}${deliveryId}`;
export const readLedger = (r: Ctx, deliveryId: string): Ledger | undefined =>
	r.store.state.get<Ledger>(ledgerKey(deliveryId));
const write = (r: Ctx, deliveryId: string, led: Ledger): void => r.store.state.set(ledgerKey(deliveryId), led);
export const clearLedger = (r: Ctx, deliveryId: string): void => r.store.state.delete(ledgerKey(deliveryId));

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
		const led = readLedger(r, row.deliveryId);
		const n = r.store.wakes.beginAttempt(row.id, r.clock(), expectGen);
		crashPoint("attempt-begun");
		write(r, row.deliveryId, {
			seq: (led?.seq ?? 0) + 1,
			open: n !== undefined,
			started: false,
			unknown: false,
			carried: n !== undefined ? [...carried] : [],
			...(led?.crashed ? { crashed: led.crashed } : {}),
			...(led?.waitingSince !== undefined ? { waitingSince: led.waitingSince } : {}),
			...(led?.alarmed ? { alarmed: true } : {}),
		});
		return n;
	});
}

/** An attempt counted and never started (a crash between its count and its send) is given back, now, whatever the count: 1 if it was, else 0. */
export function reap(r: Ctx, l: Lane, row: OutboxRow): number {
	return r.store.tx(() => {
		const led = readLedger(r, row.deliveryId);
		if (!led?.open || led.started) return 0;
		r.store.wakes.refundAttempt(row.id);
		const crashed = (led.crashed ?? 0) + 1;
		const alarm = crashed >= CRASH_ALARM_AFTER && !led.alarmed;
		write(r, row.deliveryId, { ...led, open: false, carried: [], crashed, ...(alarm ? { alarmed: true } : {}) });
		if (alarm) raise(r, l.akey(`wake-crashing:${row.deliveryId}`), alarms.wakeCrashing(row.deliveryId, crashed));
		r.d.log("deliver-attempt-refunded", {
			deliveryId: row.deliveryId,
			reason: "an attempt was counted and its send never started",
		});
		return 1;
	});
}

/** START: a send of the open attempt has begun. The wake is no longer waiting. */
export function start(r: Ctx, row: OutboxRow): void {
	r.store.state.update<Ledger>(ledgerKey(row.deliveryId), (led) => {
		if (!led) return led;
		const { waitingSince: _w, alarmed: _a, crashed: _c, ...rest } = led;
		return { ...rest, started: true };
	});
}

/** UNKNOWN: the started send ended without an answer. */
export function markUnknown(r: Ctx, row: OutboxRow): void {
	r.store.state.update<Ledger>(ledgerKey(row.deliveryId), (led) => (led ? { ...led, unknown: true } : led));
}

/** UNSENT: the transport sent nothing. The attempt is given back and the wake waits. */
export function unsent(r: Ctx, row: OutboxRow): void {
	r.store.tx(() => {
		r.store.wakes.refundAttempt(row.id);
		r.store.state.update<Ledger>(ledgerKey(row.deliveryId), (led) =>
			led ? { ...led, open: false, started: false, unknown: false, carried: [] } : led,
		);
	});
}

/** WAIT: the wake waits on a backend that cannot say, or on a transport that sent nothing. Raises its alarm once, past the bound, however many restarts. */
export function wait(r: Ctx, l: Lane, row: OutboxRow, o: { retryAfterMs?: number; legacy?: boolean } = {}): void {
	const { retryAfterMs = RECHECK_MS, legacy = false } = o;
	const now = r.clock();
	const led = r.store.state.update<Ledger>(ledgerKey(row.deliveryId), (prior) => ({
		seq: prior?.seq ?? 0,
		// A wake from a build before the ledger, with attempts behind it and no row, waits as an open started send: it is asked again next pass.
		open: prior?.open ?? legacy,
		started: prior?.started ?? legacy,
		unknown: prior?.unknown ?? legacy,
		carried: prior?.carried ?? [],
		waitingSince: prior?.waitingSince ?? now,
		...(prior?.alarmed ? { alarmed: true } : {}),
	}));
	const waited = now - (led?.waitingSince ?? now);
	if (led && !led.alarmed && waited >= (r.d.preflightAlarmAfterMs ?? WAIT_ALARM_AFTER_MS)) {
		write(r, row.deliveryId, { ...led, alarmed: true });
		raise(r, l.akey(`wake-held:${row.deliveryId}`), alarms.wakeHeld(row.deliveryId, Math.floor(waited / 60_000)));
	}
	r.notBefore.set(row.id, now + retryAfterMs);
}

/** CLAIM: held news riding in an open, started attempt, by the id of the wake whose dispatch carries it. */
export function claimed(r: Ctx): Map<string, string> {
	const out = new Map<string, string>();
	for (const key of r.store.state.keys(PREFIX)) {
		const led = r.store.state.get<Ledger>(key);
		if (led?.open && led.started) for (const id of led.carried) out.set(id, key.slice(PREFIX.length));
	}
	return out;
}
