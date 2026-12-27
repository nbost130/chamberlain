/**
 * The idle-parents wake, split to fit the relay. `maxThreads` caps only NEW threads: re-raises and a Steward hand-off list every open
 * one, and one message over the replay bound is dead-lettered unsent. So a long list goes as several wakes, each with its own delivery
 * id, and every thread is in exactly one of them.
 */
import { idleThreadsWake } from "../messages.ts";
import type { Item } from "../store/store.ts";
import { fencedFindings } from "../sweep/sweep.ts";
import { DIGEST_PREFIX } from "./idle-parents.ts";
import { LIST_WAKE_MAX_BYTES, type ListWake, type ListWakeItem, splitListWakes } from "./list-wake.ts";

/** The most one part may encode to: the replay bound, less the room a Steward switch's transfer header needs. */
export const IDLE_WAKE_MAX_BYTES = LIST_WAKE_MAX_BYTES;

export type IdleWake = ListWake;

const threadCount = (items: readonly ListWakeItem[]) =>
	items.filter((i) => !i.dedupKey.startsWith(DIGEST_PREFIX)).length;

/** Pure: the wakes that carry the notified items, in their order. One line is bounded by its title and excerpt clips. */
export function idleWakes(items: readonly Item[], classified: boolean, at: number): IdleWake[] {
	return splitListWakes(items, at, "idle-parents", (part, label) =>
		idleThreadsWake(threadCount(part), fencedFindings(part), classified, label),
	);
}
