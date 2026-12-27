/**
 * A list wake split to fit the relay. One message over the replay bound is dead-lettered unsent, so a long list goes as
 * several wakes, each with its own delivery id, and every item is in exactly one of them.
 */
import { exceedsEncodedCap, TRANSFER_DIGEST_MAX_BYTES } from "../steward/steward-types.ts";
import { TRANSFER_WRAP_RESERVE_BYTES } from "./hold-digest-batch.ts";

/** The most one part may encode to: the replay bound, less the room a Steward switch's transfer header needs. */
export const LIST_WAKE_MAX_BYTES = TRANSFER_DIGEST_MAX_BYTES - TRANSFER_WRAP_RESERVE_BYTES;

export type ListWake = { deliveryId: string; message: string };

export type ListWakeItem = { dedupKey: string; payload: Record<string, unknown> };

/** `prefix:<at>` for the first part (the whole list, when it fits), then `prefix:<at>:<n>`. */
const listWakeId = (prefix: string, at: number, n: number) => (n === 1 ? `${prefix}:${at}` : `${prefix}:${at}:${n}`);

/** Pure: the wakes that carry the notified items, in their order. One line is bounded by its own clips. */
export function splitListWakes(
	items: readonly ListWakeItem[],
	at: number,
	prefix: string,
	render: (items: readonly ListWakeItem[], part: string) => string,
): ListWake[] {
	const fits = (chunk: readonly ListWakeItem[]) =>
		!exceedsEncodedCap(render(chunk, "part 9999 of 9999. "), listWakeId(prefix, at, 9999), LIST_WAKE_MAX_BYTES);
	const parts: ListWakeItem[][] = [];
	for (const item of items) {
		const open = parts.at(-1);
		if (open && fits([...open, item])) open.push(item);
		else parts.push([item]);
	}
	return parts.map((p, i) => ({
		deliveryId: listWakeId(prefix, at, i + 1),
		message: render(p, parts.length > 1 ? `part ${i + 1} of ${parts.length}. ` : ""),
	}));
}
