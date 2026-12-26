/**
 * Closing a queue question without anyone answering it, and without waking anyone: it was replaced by a newer question, it was
 * answered where the Steward could see (in its thread), or the pull request it was about merged or closed. The question reads back as
 * dismissed ("already handled / no longer needed"): it is never an answer, settles nothing, and sends no wake. The one thing it does
 * beyond the question is close the holds that name it with `item`, so a hold never outlives the question it waits on.
 *
 * Not for a person's own dismissal (src/web/queue-actions.ts): that records the dismissal as an answer-shaped claim and tells the
 * Steward. This is the Steward's own housekeeping, so it makes no noise. It never touches a daemon card's pointer question: that one
 * closes with its card (./card-hold.ts).
 */

import { closeHeldForItem } from "../ops/afk-held.ts";
import type { Store } from "../store/store.ts";
import { quietClose } from "./question-kinds.ts";
import { getQuestion, QUEUE } from "./questions.ts";

/**
 * Whether the question was closed quietly. An answer path asks this INSIDE its own write transaction, just before it claims the wake: a
 * close that committed after the page read the question as open would otherwise leave an answer, a ruling and a wake on a dismissed one.
 */
export const closedQuietly = (store: Store, id: string): boolean => {
	const row = store.items.get(QUEUE, id);
	return row !== undefined && quietClose(row.payload as Record<string, unknown>) !== undefined;
};

/** Why a quiet close stands in the question's dismissal note, and what replaced it when something did. */
export type QuietClose = { how: string; supersededBy?: string; now?: Date };

/**
 * Closes the open question `id`, and every hold that names it, in one transaction. Throws, naming it, when there is no such
 * question, when it is already closed, or when it is a card pointer (its card closes it). Returns how many holds closed with it.
 */
export function closeQuestionQuietly(
	store: Store,
	id: string,
	{ how, supersededBy, now = new Date() }: QuietClose,
): number {
	return store.tx(() => {
		const q = getQuestion(store, id);
		if (!q) throw Error(`no question ${id}`);
		if (q.status !== "open") throw Error(`${id} is not open (${q.status})`);
		if (q.cardRequest)
			throw Error(
				`${id} points to a question card waiting in its thread: it closes when that card does, not by hand here`,
			);
		store.items.resolve(QUEUE, id, now.getTime(), {
			closedQuietly: { how, t: now.toISOString(), ...(supersededBy ? { supersededBy } : {}) },
		});
		return closeHeldForItem(store, id, `${how} (item ${id}, closed quietly)`);
	});
}
