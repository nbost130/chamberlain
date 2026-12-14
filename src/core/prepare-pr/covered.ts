/**
 * Which parked runs the operator is already being asked about. A run is covered while an open queue question or an open
 * hold names it (the hold's `--run`, or the run id in their words) or waits on a thread linked to it (`prepare_pr_links`).
 * A covered run's finding drops its repeat interval, so each gate state is told once (see `stateKey` in findings.ts);
 * the interval returns with the next evaluation after the question and the hold have closed.
 */
import { type QuestionState, questionStates } from "../items/questions.ts";
import type { Evaluation, Finding } from "../items/source.ts";
import { type Held, heldOpen } from "../ops/afk-held.ts";
import type { Store } from "../store/store.ts";

/** One open wait on the operator: the words it was written in, the run it names and the threads it waits on. */
type Wait = { words: string; runId?: string; threadIds: (string | undefined)[] };

const questionWait = (q: QuestionState): Wait => ({
	words: [q.title, q.context, q.details, q.blocks, ...q.options.flatMap((o) => [o.label, o.detail, o.relay])].join(
		"\n",
	),
	threadIds: [q.threadId],
});

const holdWait = (h: Held): Wait => ({
	words: h.what,
	...(h.ref?.runId ? { runId: h.ref.runId } : {}),
	threadIds: [h.threadId, h.ref?.threadId],
});

/** An idea waits on nothing, and a hold whose question is no longer open waits on nothing either. */
function openWaits(store: Store): Wait[] {
	const questions = questionStates(store);
	const asked = [...questions.values()].filter((q) => q.status === "open" && q.kind !== "idea");
	const held = heldOpen(store).filter((h) => !h.item || questions.get(h.item)?.status === "open");
	return [...asked.map(questionWait), ...held.map(holdWait)];
}

const wordsName = (words: string, runId: string) =>
	words
		.toLowerCase()
		.split(/[^a-z0-9_-]+/)
		.includes(runId.toLowerCase());

const isCovered = (runId: string, waits: readonly Wait[], linked: ReadonlySet<string>) =>
	waits.some((w) => w.runId === runId || wordsName(w.words, runId) || w.threadIds.some((t) => t && linked.has(t)));

/** The same evaluations, with every covered run's finding told once instead of repeated. */
export function quietCovered(store: Store, evaluations: readonly Evaluation[]): Evaluation[] {
	const waits = openWaits(store);
	const links = store.preparePrLinks.listOpen();
	const once = (f: Finding): Finding => {
		const runId = f.subject?.id;
		if (!runId) return f;
		const linked = new Set(links.filter((l) => l.runId === runId).map((l) => l.threadId));
		if (!isCovered(runId, waits, linked)) return f;
		const { repeatIntervalMs: _, ...rest } = f;
		return rest;
	};
	return evaluations.map((e) => (e.findings ? { ...e, findings: e.findings.map(once) } : e));
}
