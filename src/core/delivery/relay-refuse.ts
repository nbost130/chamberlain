/** The refusals of an attempt that never reached the transport, or that the transport answered without sending. */
import { alarms } from "../messages.ts";
import { encodedSendBytes, exceedsEncodedCap, TRANSFER_DIGEST_MAX_BYTES } from "../steward/steward-types.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import type { Posted } from "./relay.ts";
import { deadLetter } from "./relay-compose.ts";
import { type Ctx, type Lane, raise } from "./relay-ctx.ts";

/**
 * A row at its attempt limit: dead-lettered (true) unless its transport knows no send was ever started for it (a crash on the last counted
 * attempt, a wait that never became a send). Then the attempt is given back and the wake goes on (false): a wake is never dead-lettered
 * without a send having been really attempted. Only the transport the freshContext-off path keeps (fresh-wake.ts) can say; the others never do.
 */
function atLimit(r: Ctx, l: Lane, row: OutboxRow): boolean {
	if (l.wake.attempted?.(row.deliveryId) !== false) {
		deadLetter(r, l, row, row.attempts);
		return true;
	}
	r.store.wakes.refundAttempt(row.id);
	r.d.log("deliver-attempt-refunded", { deliveryId: row.deliveryId, reason: "no send was ever started" });
	return false;
}

/** A call that sent nothing and settled nothing: the attempt is given back, the row waits, and it can never be dead-lettered by it. */
function held(r: Ctx, { l, row, n, res, before }: Posted): OutboxRow[] {
	r.store.wakes.refundAttempt(row.id);
	r.d.log("deliver-waiting", {
		deliveryId: row.deliveryId,
		attempt: n,
		...(l.name ? { receiver: l.name } : {}),
		...(res.error ? { error: res.error.slice(0, 200) } : {}),
	});
	if (++l.failures >= 2) raise(r, l.akey("wake-delivery"), alarms.wakeUnreachable(l.desk, l.failures, r.max));
	r.notBefore.set(row.id, r.clock() + (res.retryAfterMs ?? 30_000));
	return before;
}

/** Dead-letter an oversized pending row without POSTing; raise the bound alarm once. */
function refuseOversized(r: Ctx, l: Lane, row: OutboxRow): void {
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

/** The refusals of the send gate: a row at its attempt limit is dead-lettered, and one over the encoded replay bound is refused on finalSendMessage size before rights/CAS/POST (R2). */
export function refusedAtGate(r: Ctx, l: Lane, row: OutboxRow): boolean {
	if (row.attempts >= r.max && atLimit(r, l, row)) return true;
	if (!exceedsEncodedCap(row.message, row.deliveryId)) return false;
	refuseOversized(r, l, row);
	return true;
}

/** The POST failed: the attempt stays counted, attempt_gen is cleared, the failure may raise the alarm, and the row is dead-lettered at the cap or waits its pause. */
export function refused(r: Ctx, p: Posted): OutboxRow[] {
	const { l, row, n, res, before } = p;
	r.store.tx(() => r.store.steward.clearAttemptGen(row.id));
	if (res.unsent && !res.counted) return held(r, p);
	r.d.log("deliver-error", {
		deliveryId: row.deliveryId,
		attempt: n,
		...(l.name ? { receiver: l.name } : {}),
		...(res.status !== undefined ? { http: res.status } : {}),
		...(res.error ? { error: res.error.slice(0, 200) } : {}),
	});
	if (++l.failures >= 2) raise(r, l.akey("wake-delivery"), alarms.wakeUnreachable(l.desk, l.failures, r.max));
	if (n >= r.max) deadLetter(r, l, row, n);
	else r.notBefore.set(row.id, r.clock() + r.pause(n));
	return before;
}
