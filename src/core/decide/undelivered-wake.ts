/**
 * The undelivered-message wake, split to fit the relay. A large backlog of threads whose model never ran can exceed the
 * replay bound in one message, which is dead-lettered unsent. The list goes as several wakes, each with its own delivery id.
 */
import { undeliveredWake } from "../messages.ts";
import { fencedFindings } from "../sweep/sweep.ts";
import { type ListWake, type ListWakeItem, splitListWakes } from "./list-wake.ts";

/** Pure: the wakes that carry the notified undelivered threads, in their order. */
export function undeliveredWakes(items: readonly ListWakeItem[], at: number): ListWake[] {
	return splitListWakes(items, at, "undelivered", (part, label) =>
		undeliveredWake(part.length, fencedFindings(part), label),
	);
}
