/** The log and alarm of an attempt that did not deliver, and the refusal of a row too large to send at all. */
import { alarms } from "../messages.ts";
import { encodedSendBytes, TRANSFER_DIGEST_MAX_BYTES } from "../steward/steward-types.ts";
import type { OutboxRow } from "../store/store-wakes.ts";
import type { Posted } from "./relay.ts";
import { type Ctx, type Lane, raise } from "./relay-ctx.ts";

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
