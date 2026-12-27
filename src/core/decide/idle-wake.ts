/**
 * The idle-parents wake, split to fit the relay. `maxThreads` caps only NEW threads: re-raises and a Steward hand-off list every open
 * one, and one message over the replay bound is dead-lettered unsent. So a long list goes as several wakes, each with its own delivery
 * id, and every thread is in exactly one of them.
 */
import { idleThreadsWake } from "../messages.ts";
import { exceedsEncodedCap, TRANSFER_DIGEST_MAX_BYTES } from "../steward/steward-types.ts";
import type { Item } from "../store/store.ts";
import { fencedFindings } from "../sweep/sweep.ts";
import { TRANSFER_WRAP_RESERVE_BYTES } from "./hold-digest-batch.ts";
import { DIGEST_PREFIX } from "./idle-parents.ts";

/** The most one part may encode to: the replay bound, less the room a Steward switch's transfer header needs. */
export const IDLE_WAKE_MAX_BYTES = TRANSFER_DIGEST_MAX_BYTES - TRANSFER_WRAP_RESERVE_BYTES;

export type IdleWake = { deliveryId: string; message: string };

/** `idle-parents:<at>` for the first part (the whole list, when it fits), then `idle-parents:<at>:<n>`. */
const partId = (at: number, n: number) => (n === 1 ? `idle-parents:${at}` : `idle-parents:${at}:${n}`);

const threadCount = (items: readonly Item[]) => items.filter((i) => !i.dedupKey.startsWith(DIGEST_PREFIX)).length;

const render = (items: readonly Item[], classified: boolean, part: string) =>
	idleThreadsWake(threadCount(items), fencedFindings(items), classified, part);

/** Pure: whether these items fit one part, measured with the longest part label and delivery id a split can give them. */
const fits = (items: readonly Item[], classified: boolean, at: number) =>
	!exceedsEncodedCap(render(items, classified, "part 9999 of 9999. "), partId(at, 9999), IDLE_WAKE_MAX_BYTES);

/** Pure: the wakes that carry the notified items, in their order. One line is bounded by its title and excerpt clips. */
export function idleWakes(items: readonly Item[], classified: boolean, at: number): IdleWake[] {
	const parts: Item[][] = [];
	for (const item of items) {
		const open = parts.at(-1);
		if (open && fits([...open, item], classified, at)) open.push(item);
		else parts.push([item]);
	}
	return parts.map((p, i) => ({
		deliveryId: partId(at, i + 1),
		message: render(p, classified, parts.length > 1 ? `part ${i + 1} of ${parts.length}. ` : ""),
	}));
}
