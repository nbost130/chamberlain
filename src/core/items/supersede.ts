/**
 * Which open questions a new one replaces. A thread that asks again (a new round, a reworded question, a retry after a card timed out)
 * would otherwise leave its older question open beside the new one, and the principal would answer the same thing twice or find a
 * question that no longer means anything. Two ways, never both:
 *   - the filer names them: `supersedes: ["Q-..."]` on the ask. The list is the whole answer, so `[]` means "replace nothing" and
 *     turns the second way off. Each one must be open, in the same thread, and a compatible kind (a decision may only replace a decision,
 *     an idea an idea, a review a review, so a review card can never retire a decision somebody waits on, or the other way round);
 *   - with no list, the same thread's open question that is plainly the same question: same server and thread, a compatible kind, the
 *     same pull-request and issue numbers in the title, strongly overlapping titles and mostly the same words. Precision comes first (as in
 *     ./settled.ts): a miss leaves a duplicate the filer can name next time, a wrong match would drop a live decision.
 * A daemon card's pointer question and a secret are never replaced by the second way: a pointer closes with its card, and a secret asks the
 * principal for something only they hold.
 */

import type { Store } from "../store/store.ts";
import { compatibleKinds, type Question, type QuestionState, questionStates } from "./questions.ts";
import { titlesOverlap, tokens } from "./settled-title.ts";

/** How much of the two titles' words must be shared for the same-thread match (shared over all distinct words of both). */
const SAME_WORDS = 0.7;

/** Pure: the `#123` numbers a title names, sorted and joined: two titles about different pull requests never match. */
const numbersIn = (title: string): string => [...new Set(title.match(/#\d+/g) ?? [])].sort().join(",");

/** Pure: the share of the distinct words of both titles that both have. */
function sharedWords(a: string, b: string): number {
	const x = new Set(tokens(a)),
		y = new Set(tokens(b));
	const both = [...x].filter((w) => y.has(w)).length;
	return both / (new Set([...x, ...y]).size || 1);
}

/** Pure: whether `old` is in the same thread as the new question: the same server and thread id, or with no thread id on either, the same thread title. */
function sameThread(old: QuestionState, q: Question): boolean {
	if (old.server !== q.server) return false;
	if (old.threadId !== undefined && q.threadId !== undefined) return old.threadId === q.threadId;
	return old.threadId === undefined && q.threadId === undefined && old.thread === q.thread;
}

/** Pure: whether the open question `old` is plainly the same question as the new `q`, by the same-thread match. */
function sameQuestion(old: QuestionState, q: Question): boolean {
	if (old.secret || q.secret || old.cardRequest || q.cardRequest) return false;
	if (!sameThread(old, q) || q.threadId === undefined || !compatibleKinds(old.kind, q.kind)) return false;
	if (numbersIn(old.title) !== numbersIn(q.title)) return false;
	return titlesOverlap(old.title, q.title) !== undefined && sharedWords(old.title, q.title) >= SAME_WORDS;
}

const describe = (kind: Question["kind"]) => (kind === "review" || kind === "idea" ? `a ${kind}` : "a decision");

/** Why the question the filer named cannot be superseded by `q`, or undefined when it can. */
function namedProblem(id: string, old: QuestionState | undefined, q: Question): string | undefined {
	if (!old) return `ask: "supersedes" names ${id}, which is not an open question`;
	if (old.cardRequest)
		return `ask: ${id} points to a question card in its thread; it closes when that card does, not by supersede`;
	if (!sameThread(old, q)) return `ask: ${id} is not in this question's thread, so it cannot be superseded by it`;
	if (!compatibleKinds(old.kind, q.kind))
		return `ask: ${id} is ${describe(old.kind)}, and ${describe(q.kind)} cannot supersede it`;
	return undefined;
}

/** The ids of the open questions `q` replaces, or the first thing wrong with the list it named. Reads only; the caller closes them. */
export function supersedeTargets(store: Store, q: Question): { ids: string[] } | { error: string } {
	const open = [...questionStates(store).values()].filter((x) => x.status === "open" && x.id !== q.id);
	if (q.supersedes === undefined) return { ids: open.filter((x) => sameQuestion(x, q)).map((x) => x.id) };
	const byId = new Map(open.map((x) => [x.id, x]));
	for (const id of q.supersedes) {
		const error = namedProblem(id, byId.get(id), q);
		if (error) return { error };
	}
	return { ids: q.supersedes };
}
