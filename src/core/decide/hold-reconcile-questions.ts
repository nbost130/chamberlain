/**
 * The question half of the held-ledger reconciler's ref pass (./hold-reconcile.ts): an open queue question that names, in `closesWith`,
 * a pull request or issue closes quietly (and its holds with it) once that PR or issue is merged or closed. Only the structured field is
 * read, never the prose; a lookup that fails or cannot tell leaves the question open.
 */
import { closeQuestionQuietly } from "../items/question-close.ts";
import { questionStates } from "../items/questions.ts";
import { REF_SHAPES } from "../ops/afk-held.ts";
import type { Store } from "../store/store.ts";
import type { Seen } from "./hold-lookup.ts";

/** An open question and the pull request or issue that makes it moot (`closesWith`). */
export type QuestionRef = { id: string; kind: "pr" | "issue"; value: string; secret?: true };

/** Every open question with a well-formed `closesWith`. A card pointer is left to its card. */
export function openQuestionRefs(store: Store): QuestionRef[] {
	const out: QuestionRef[] = [];
	for (const q of questionStates(store).values()) {
		if (q.status !== "open" || q.cardRequest || !q.closesWith) continue;
		const { pr, issue } = q.closesWith;
		const secret = q.secret ? { secret: true as const } : {};
		if (pr && REF_SHAPES.pr.test(pr)) out.push({ id: q.id, kind: "pr", value: pr, ...secret });
		else if (issue && REF_SHAPES.issue.test(issue)) out.push({ id: q.id, kind: "issue", value: issue, ...secret });
	}
	return out;
}

/**
 * Closes, quietly, each open question whose pull request or issue is done, and the holds that name it. A question answered or closed since
 * the pass began is skipped. Nothing is said to the Steward: what was seen stays on the question as its dismissal note.
 */
export function closeDoneQuestions(
	store: Store,
	questions: QuestionRef[],
	results: Map<string, Seen>,
	{ now, by }: { now: number; by: string },
): number {
	let n = 0;
	for (const q of questions) {
		const done = results.get(`${q.kind}:${q.value}`);
		if (done?.state !== "done") continue;
		try {
			// A secret's note never names what it waited on.
			const how = q.secret ? `Its pull request or issue is done; ${by}.` : `${done.saw}; ${by}.`;
			closeQuestionQuietly(store, q.id, { how, now: new Date(now) });
			n++;
		} catch {
			// EMPTY_CATCH_OK: answered or closed since this pass began, or a card pointer: nothing left to close.
		}
	}
	return n;
}
