/**
 * Which parked runs the operator is already being asked about. A wait is an open queue question with the open holds on it,
 * or an open hold on no question. A wait that names runs (a hold's `--run`, or a run id in its words) covers those runs;
 * one that names none covers the runs linked to its threads (`prepare_pr_links`). A covered run's finding drops its repeat
 * interval, so each gate state is told once (see `stateKey` in findings.ts), and its settled-thread finding is left out.
 * Both return with the next evaluation after the question and the hold have closed.
 */
import { isBlockingKind, type QuestionState, questionStates } from "../items/questions.ts";
import type { Evaluation, Finding } from "../items/source.ts";
import { type Held, heldOpen } from "../ops/afk-held.ts";
import type { Store } from "../store/store.ts";
import { SETTLED_MISMATCH } from "./findings.ts";

type Wait = { words: string[]; runIds: string[]; threadIds: string[] };

const given = (...parts: (string | undefined)[]): string[] => parts.filter((p) => p !== undefined);

const questionWait = (q: QuestionState): Wait => ({
	words: given(q.title, q.context, q.details, q.blocks, ...q.options.flatMap((o) => [o.label, o.detail, o.relay])),
	runIds: [],
	threadIds: given(q.threadId),
});

function addHold(w: Wait, h: Held): Wait {
	w.words.push(h.what, ...(h.notes ?? []).map((n) => n.text));
	w.runIds.push(...given(h.ref?.runId));
	w.threadIds.push(...given(h.threadId, h.ref?.threadId));
	return w;
}

/** An idea or a post-merge review waits on nothing, and neither does a hold whose question is no longer open. */
function openWaits(store: Store): Wait[] {
	const asked = new Map<string, Wait>();
	for (const q of questionStates(store).values())
		if (q.status === "open" && isBlockingKind(q.kind)) asked.set(q.id, questionWait(q));
	const loose: Wait[] = [];
	for (const h of heldOpen(store)) {
		if (!h.item) loose.push(addHold({ words: [], runIds: [], threadIds: [] }, h));
		else {
			const w = asked.get(h.item);
			if (w) addHold(w, h);
		}
	}
	return [...asked.values(), ...loose];
}

/** The runs a wait names: its holds' `--run`, and any known run id written as a word of its own. */
function namedRuns(w: Wait, known: readonly string[]): string[] {
	const words = new Set(
		w.words
			.join("\n")
			.toLowerCase()
			.split(/[^a-z0-9_-]+/),
	);
	return [...w.runIds, ...known.filter((id) => words.has(id.toLowerCase()))];
}

/** Says whether a run is covered, given the runs this pass knows of. */
function coverOf(store: Store, seen: readonly string[]): (runId: string) => boolean {
	const links = store.preparePrLinks.listOpen();
	const known = [...seen, ...links.map((l) => l.runId)];
	const waits = openWaits(store).map((w) => ({ named: namedRuns(w, known), threadIds: w.threadIds }));
	return (runId) => {
		const linked = new Set(links.filter((l) => l.runId === runId).map((l) => l.threadId));
		return waits.some((w) => (w.named.length ? w.named.includes(runId) : w.threadIds.some((t) => linked.has(t))));
	};
}

/** The same evaluations, with every covered run told once instead of repeated. */
export function quietCovered(store: Store, evaluations: readonly Evaluation[]): Evaluation[] {
	const seen = evaluations.flatMap((e) => e.findings ?? []).flatMap((f) => given(f.subject?.id));
	const isCovered = coverOf(store, seen);
	const quiet = (f: Finding): Finding[] => {
		if (!f.subject || !isCovered(f.subject.id)) return [f];
		// The settled-thread finding escalates the same park, which the operator is already asked about.
		if (f.dedupKey.startsWith(SETTLED_MISMATCH)) return [];
		const { repeatIntervalMs: _, ...once } = f;
		return [once];
	};
	return evaluations.map((e) => (e.findings ? { ...e, findings: e.findings.flatMap(quiet) } : e));
}
