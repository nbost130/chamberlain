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
	messageId?: string;
	runId?: string;
	text?: string;
	createdBy?: string;
	creationSource?: string;
};

/** The runs of a projection, as far as this module reads them. */
type Run = { id?: string; userMessageId?: string };

const hasCompactId = (id: unknown): boolean => typeof id === "string" && id.startsWith(IDLE_COMPACT_ID);
const blank = (i: Item): boolean => String(i.text ?? "").trim() === "";
const idsOf = (i: Item): string[] => [i.itemId, i.id, i.messageId].filter((x): x is string => typeof x === "string");

/**
 * Pure: an item that starts an idle compaction: it has an `idle-compact:` id, or it is a `/compact` message no person typed. A message is
 * a person's own when T3 says `createdBy: "user"` and its source is not the server itself; the principal's own `/compact` is theirs.
 */
const startsCompaction = (i: Item): boolean =>
	idsOf(i).some(hasCompactId) ||
	(i.type === "user_message" &&
		String(i.text ?? "").trim() === "/compact" &&
		(i.createdBy !== "user" || i.creationSource === "server"));

/** Pure: a message somebody wrote to the thread in their own words, which no compaction produced. */
const isRealWords = (i: Item): boolean => i.type === "user_message" && !blank(i) && !startsCompaction(i);

/**
 * Pure: the ids of the runs that were an idle compaction: a run whose first item starts one, or that a run's own `userMessageId` says
 * one started. A run in which somebody wrote real words (a person steering into it) is not one, so what it says is kept.
 */
function compactRunIds(items: readonly Item[], runs: readonly Run[]): Set<string> {
	const starts = new Set(items.filter(startsCompaction).flatMap(idsOf));
	const ids = new Set<string>();
	const seen = new Set<string>();
	for (const i of items) {
		if (!i.runId) continue;
		if (!seen.has(i.runId) && startsCompaction(i)) ids.add(i.runId);
		seen.add(i.runId);
	}
	for (const r of runs)
		if (r.id && r.userMessageId && (hasCompactId(r.userMessageId) || starts.has(r.userMessageId))) ids.add(r.id);
	for (const i of items) if (i.runId && isRealWords(i)) ids.delete(i.runId);
	return ids;
}

/**
 * Pure: `items` without the items of T3's idle compactions, in their order. An item is one when it starts a compaction
 * (`startsCompaction`) or belongs to a run one started (`compactRunIds`). An assistant message with no text and no run id, after such a
 * message and before anything else is said, is the compaction's too, for a projection that carries no run ids. Anything else stays, so
 * a projection with no idle compaction comes back as it was.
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
		const emptyReply = i.type === "assistant_message" && !i.runId && blank(i);
		if (inCompaction && emptyReply) continue;
		// Anyone else speaking, in any words or none, ends the compaction's reach, and so does a machine's notification.
		if (i.type === "user_message" || i.type === "notification" || (i.type === "assistant_message" && !emptyReply))
			inCompaction = false;
		out.push(i);
	}
	return out;
}
