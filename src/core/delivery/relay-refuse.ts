/** How long one wake may wait on a transport that sent nothing before it raises its own alarm (the preflight setting, when there is one). */
const HELD_ALARM_AFTER_MS = 15 * 60_000;

/** The refusals of an attempt that never reached the transport, or that the transport answered without sending. */
import { alarms } from "../messages.ts";
import { encodedSendBytes, TRANSFER_DIGEST_MAX_BYTES } from "../steward/steward-types.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import type { Posted } from "./relay.ts";
import { deadLetter } from "./relay-compose.ts";
import { type Ctx, type Lane, raise } from "./relay-ctx.ts";

/**
 * A row at its attempt limit: dead-lettered (true) unless its transport knows no send was ever started for it (a crash on the last counted
 * attempt, a wait that never became a send). Then the attempt is given back and the wake goes on (false): a wake is never dead-lettered
 * without a send having been really attempted.
 */
export function atLimit(r: Ctx, l: Lane, row: OutboxRow): boolean {
	if (l.wake.attempted?.(row.deliveryId, row.lastAttemptAt) !== false) {
		deadLetter(r, l, row, row.attempts);
		return true;
	}
	r.store.wakes.refundAttempt(row.id);
	r.d.log("deliver-attempt-refunded", { deliveryId: row.deliveryId, reason: "no send was ever started" });
	return false;
}

/** The log line and the shared unreachable alarm of an attempt that did not deliver: a refusal (`deliver-error`) or a wait (`deliver-waiting`). */
export function noteFailure(r: Ctx, { l, row, n, res }: Posted, event: "deliver-error" | "deliver-waiting"): void {
	r.d.log(event, {
		deliveryId: row.deliveryId,
		attempt: n,
		...(l.name ? { receiver: l.name } : {}),
		...(res.status !== undefined ? { http: res.status } : {}),
		...(res.error ? { error: res.error.slice(0, 200) } : {}),
	});
	if (++l.failures >= 2) raise(r, l.akey("wake-delivery"), alarms.wakeUnreachable(l.desk, l.failures, r.max));
}

/** A call that sent nothing and settled nothing: the attempt is given back, the row waits, and it can never be dead-lettered by it. */
export function held(r: Ctx, p: Posted): OutboxRow[] {
	const { l, row, res, before } = p;
	r.store.wakes.refundAttempt(row.id);
	noteFailure(r, p, "deliver-waiting");
	// The wake's OWN clock: other wakes delivering normally reset the shared failure count above, so only this one can tell that THIS wake has waited too long.
	const since = r.heldSince.get(row.id) ?? r.clock();
	r.heldSince.set(row.id, since);
	const waited = r.clock() - since;
	const key = l.akey(`wake-held:${row.deliveryId}`);
	if (waited >= (r.d.preflightAlarmAfterMs ?? HELD_ALARM_AFTER_MS) && !r.reported.has(key)) {
		r.reported.add(key);
		raise(r, key, alarms.wakeHeld(row.deliveryId, Math.floor(waited / 60_000)));
	}
	r.notBefore.set(row.id, r.clock() + (res.retryAfterMs ?? 30_000));
	return before;
}

/** Dead-letter an oversized pending row without POSTing; raise the bound alarm once. */
export function refuseOversized(r: Ctx, l: Lane, row: OutboxRow): void {
	const maxBytes = TRANSFER_DIGEST_MAX_BYTES;
	const transfer = row.kind === "transfer";
	const event = transfer ? "transfer-oversized-dead-letter" : "digest-oversized-dead-letter";
	const alarmKey = transfer ? "transfer-oversized" : "digest-oversized";
	const alarmText = transfer
		? alarms.transferOversized([row.deliveryId], maxBytes)
		: alarms.digestOversized([row.deliveryId], maxBytes);
	if (r.store.wakes.finish(row.id, "dead_letter", r.clock())) {
		r.d.log(event, {
			deliveryId: row.deliveryId,
			bytes: encodedSendBytes(row.message, row.deliveryId),
			maxBytes,
		});
		r.notBefore.delete(row.id);
		r.owed.delete(row.id);
		if (!r.reported.has(row.deliveryId)) {
			r.reported.add(row.deliveryId);
			raise(r, l.akey(alarmKey), alarmText);
		}
	}
}
