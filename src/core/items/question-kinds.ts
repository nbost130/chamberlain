/** What kind a queue question is, and which kinds may stand in for each other; and the quiet close a question may carry. Pure. */

/**
 * What a question is. `idea` and `review` never block the principal: an idea is a proposal from a lead, a review is a look at work
 * that already merged (the act-first PR review cards: they act on the answer, nothing waits on it). Each has its own list and tab and
 * stays out of the "waiting" count; every other kind is a decision somebody waits on.
 */
export type Kind = "only-you" | "product" | "ruling" | "idea" | "review";
export const KINDS: Kind[] = ["only-you", "product", "ruling", "idea", "review"];
/** Pure: a decision that somebody waits on (everything but an idea or a post-merge review). */
export const isBlockingKind = (k: Kind): boolean => k !== "idea" && k !== "review";
/** Pure: two kinds that may stand in for each other: a blocking decision for a blocking one, an idea for an idea, a review for a review. */
export const compatibleKinds = (a: Kind, b: Kind): boolean => (isBlockingKind(a) ? isBlockingKind(b) : a === b);

/** The quiet close a question carries (./question-close.ts), read back as a dismissal that settles nothing and is never an answer: why, when, and what replaced it; undefined when it has none. */
export function quietClose(
	payload: Record<string, unknown>,
): { how: string; t: string; supersededBy?: string } | undefined {
	const c = payload.closedQuietly as { how?: unknown; t?: unknown; supersededBy?: unknown } | undefined;
	if (!c || typeof c.how !== "string" || typeof c.t !== "string") return undefined;
	return { how: c.how, t: c.t, ...(typeof c.supersededBy === "string" ? { supersededBy: c.supersededBy } : {}) };
}

/** Pure: the dismissal a question reads back as: a person's (their note and time) or a quiet close's (why and when, marked `quiet`); undefined when it has neither. */
export function dismissalOf(
	given: { note?: string; t: string } | undefined,
	closed: { how: string; t: string } | undefined,
): { note?: string; t: string; quiet?: true } | undefined {
	if (given) return { ...(given.note ? { note: given.note } : {}), t: given.t };
	return closed ? { note: closed.how, t: closed.t, quiet: true } : undefined;
}

/** Where a question stands: open, answered, answered on its card, or dismissed (by hand, or closed quietly). */
export type QuestionStatus = "open" | "answered" | "answered-on-card" | "dismissed";

/** Pure: a question's status from its payload and whether it was dismissed or answered. */
export function statusOf(
	payload: Record<string, unknown>,
	{ dismissed, answered }: { dismissed: boolean; answered: boolean },
): QuestionStatus {
	if (payload.answeredOnCard === true) return "answered-on-card";
	return dismissed ? "dismissed" : answered ? "answered" : "open";
}
