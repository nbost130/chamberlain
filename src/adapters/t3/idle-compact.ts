/**
 * T3's idle compaction. After a thread has sat idle for a while, T3 runs a `/compact` turn on it by itself. That turn adds items to the
 * thread's history: a system `user_message` whose text is `/compact` (its id starts `idle-compact:`), and its own, usually empty,
 * assistant message. None of them is anything a person or an agent said, but they are the newest items, so a read that takes "the
 * thread's last message" finds them and loses the real report before them: the idle check then lists an empty last message, and the
 * compact turn's time starts a new idle clock and a new re-list key (the key names the last message).
 *
 * `withoutIdleCompact` takes those items out, so every read of a thread's last message looks past them to the last real one.
 */

/** The id prefix T3 gives the items of an idle compaction. */
const IDLE_COMPACT_ID = "idle-compact:";

type Item = {
	type?: string;
	id?: string;
	itemId?: string;
	runId?: string;
	text?: string;
	createdBy?: string;
};

/** The runs of a projection, as far as this module reads them. */
type Run = { id?: string; userMessageId?: string };

const hasCompactId = (id: unknown): boolean => typeof id === "string" && id.startsWith(IDLE_COMPACT_ID);
const blank = (i: Item): boolean => String(i.text ?? "").trim() === "";

/** Pure: an item that starts an idle compaction: it has an `idle-compact:` id, or it is a `/compact` message no person typed. */
const startsCompaction = (i: Item): boolean =>
	hasCompactId(i.itemId) ||
	hasCompactId(i.id) ||
	// The principal's own `/compact` (`createdBy: "user"`) is theirs, and is not an idle compaction.
	(i.type === "user_message" && String(i.text ?? "").trim() === "/compact" && i.createdBy !== "user");

/** Pure: the ids of the runs that were an idle compaction, from the item that started them or from the run's own `userMessageId`. */
function compactRunIds(items: readonly Item[], runs: readonly Run[]): Set<string> {
	const ids = new Set<string>();
	for (const i of items) if (i.runId && startsCompaction(i)) ids.add(i.runId);
	for (const r of runs) if (r.id && hasCompactId(r.userMessageId)) ids.add(r.id);
	return ids;
}

/**
 * Pure: `items` without the items of T3's idle compactions, in their order. An item is one when it starts a compaction
 * (`startsCompaction`) or belongs to a run one started (`runs` also says which run a message started). An assistant message with no text
 * and no run id, after such a message and before anyone's next message, is the compaction's too, for a projection that carries no run
 * ids. Anything else stays, so a projection with no idle compaction comes back as it was.
 */
export function withoutIdleCompact<T extends Item>(items: readonly T[], runs: readonly Run[] = []): T[] {
	const compactRuns = compactRunIds(items, runs);
	let inCompaction = false;
	const out: T[] = [];
	for (const i of items) {
		if (startsCompaction(i)) {
			inCompaction = true;
			continue;
		}
		if (i.runId && compactRuns.has(i.runId)) continue;
		if (i.type === "user_message" && !blank(i)) inCompaction = false;
		if (inCompaction && i.type === "assistant_message" && !i.runId && blank(i)) continue;
		out.push(i);
	}
	return out;
}
