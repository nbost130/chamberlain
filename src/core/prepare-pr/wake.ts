/**
 * The prepare-pr wake, split to fit the relay. A large backlog of parked runs can exceed the replay bound in one message,
 * which is dead-lettered unsent. The list goes as several wakes, each with its own delivery id.
 */
import { type ListWake, type ListWakeItem, splitListWakes } from "../decide/list-wake.ts";
import { preparePrWake } from "../messages.ts";
import { fencedFindings } from "../sweep/sweep.ts";

/** Pure: the wakes that carry one pass's notified findings, in their order. `head` is that pass's first line. */
export function preparePrWakes(
	items: readonly ListWakeItem[],
	at: number,
	prefix: string,
	head: (count: number, part: string) => string,
): ListWake[] {
	return splitListWakes(items, at, prefix, (part, label) =>
		preparePrWake(head(part.length, label), fencedFindings(part)),
	);
}
