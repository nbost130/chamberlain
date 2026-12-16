/** The gate before an attempt: is the row still wanted, is the destination ready, and is it still the same Steward generation. */
import { type GenSnapshot, snapshotGen } from "../steward/steward-gens.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import { prepareSafely } from "./preflight.ts";
import type { Ctx, Lane } from "./relay-ctx.ts";
import { clearPreflightAlarm, recordPreflightFailure } from "./relay-preflight.ts";

/**
 * The longest a row that `validateWake` holds goes between reads: the same bound as the watcher's own hold of that read
 * (FAILED_HOLD_MAX_MS, engine-watcher-draft.ts), so a failure that stands is sent within five minutes of the read that shows it.
 */
const WAIT_MAX_MS = 5 * 60_000;

export async function prepared(
	r: Ctx,
	l: Lane,
	row: OutboxRow,
	destination: { threadId?: string; target?: string },
): Promise<boolean> {
	const state = await r.d.validateWake?.(row);
	if (state === "wait") return waitFor(r, row);
	r.freshnessWaits.delete(row.id);
	if (state === "cancel") {
		r.store.wakes.cancel(row.deliveryId, r.clock());
		r.preflightReasons.delete(row.id);
		return false;
	}
	if (!l.wake.prepare) return true;
	const result = await prepareSafely(l.wake, destination.threadId, destination.target, row.deliveryId);
	if (!r.d.lock.held()) return false;
	if (result.ok) {
		r.preflightReasons.delete(row.id);
		clearPreflightAlarm(r, l);
		return true;
	}
	recordPreflightFailure(r, l, row, result);
	return false;
}

/**
 * A row its source says to hold (a failed wake whose thread is running again, or could not be read) is read again after the relay's own
 * pause, growing with each wait to WAIT_MAX_MS, not on every poll: each read is a backend call inside the serial queue. Logged once per row.
 */
function waitFor(r: Ctx, row: OutboxRow): false {
	const n = (r.freshnessWaits.get(row.id) ?? 0) + 1;
	r.freshnessWaits.set(row.id, n);
	const retryMs = Math.min(r.pause(n), WAIT_MAX_MS);
	r.notBefore.set(row.id, r.clock() + retryMs);
	if (n === 1) r.d.log("deliver-freshness-wait", { deliveryId: row.deliveryId, retryMs });
	return false;
}

export function readSnap(r: Ctx): GenSnapshot | undefined {
	return r.d.genSnapshot ? r.d.genSnapshot() : snapshotGen(r.store, r.d.conf);
}

export function sameGen(a: GenSnapshot | undefined, b: GenSnapshot | undefined): boolean {
	return a?.gen === b?.gen;
}
