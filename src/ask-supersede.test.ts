import { expect, test } from "bun:test";
import { fileQuestion } from "./ask.ts";
import { parseAsk } from "./ask-parse.ts";
import type { Seen } from "./core/decide/hold-lookup.ts";
import { closeDoneQuestions, openQuestionRefs } from "./core/decide/hold-reconcile-questions.ts";
import { closeQuestionQuietly } from "./core/items/question-close.ts";
import { getQuestion, questionStates } from "./core/items/questions.ts";
import { redactSecretFields } from "./core/items/secret-fields.ts";
import { queueRecords } from "./core/items/settled-records.ts";
import { appendHeld, heldOpen } from "./core/ops/afk-held.ts";
import { base, NOW } from "./testing/ask-fixtures.ts";
import { memStore } from "./testing/store.ts";

const THREAD = { thread: "Launch work", server: "main", threadId: "thread-1" };
const ask = (id: string, over: Record<string, unknown> = {}) =>
	parseAsk({ ...base, ...THREAD, title: "Ship the export for ticket #12 now", ...over }, id, NOW);
const file = (store: ReturnType<typeof memStore>, id: string, over: Record<string, unknown> = {}) =>
	fileQuestion(store, ask(id, over));
const status = (store: ReturnType<typeof memStore>, id: string) => getQuestion(store, id)?.status;

test("a newer question for the same thread and the same words closes the older one quietly", () => {
	const store = memStore();
	file(store, "Q-old11");
	appendHeld(store, { thread: THREAD.thread, what: "waits on the export", item: "Q-old11" });
	const filed = file(store, "Q-new11", { context: "- a second round" });
	expect(filed).toMatchObject({ item: { id: "Q-new11" }, superseded: ["Q-old11"] });
	expect(status(store, "Q-old11")).toBe("dismissed");
	expect(status(store, "Q-new11")).toBe("open");
	expect(heldOpen(store)).toEqual([]);
	// Nobody is told: a quiet close is housekeeping, not an answer.
	expect(store.wakes.rows("all")).toEqual([]);
});

test("a different pull request number, a different thread or no overlap leaves the older question open", () => {
	const store = memStore();
	file(store, "Q-old11");
	file(store, "Q-pr131", { title: "Ship the export for ticket #13 now" });
	file(store, "Q-other", { threadId: "thread-2" });
	file(store, "Q-words", { title: "Rotate the staging credentials schedule" });
	expect(status(store, "Q-old11")).toBe("open");
	expect(questionStates(store).size).toBe(4);
});

test("a review or an idea never supersedes a decision, and a decision never supersedes a review", () => {
	const store = memStore();
	file(store, "Q-dec11");
	const review = {
		kind: "review",
		context: "- Merged: yes\n- Review: clean",
		options: ["Acknowledge", "Dig in"],
		recommended: 0,
		proposedRuling: undefined,
	};
	expect(file(store, "Q-rev11", review)).toMatchObject({ item: { id: "Q-rev11" } });
	expect(status(store, "Q-dec11")).toBe("open");
	expect(file(store, "Q-dec22", { context: "- a second round" })).toMatchObject({
		superseded: ["Q-dec11"],
	});
	expect(status(store, "Q-rev11")).toBe("open");
	// Naming the other kind outright is refused, and nothing is recorded.
	expect(file(store, "Q-rev22", { ...review, supersedes: ["Q-dec22"] })).toMatchObject({
		error: expect.stringContaining("cannot supersede"),
	});
	expect(getQuestion(store, "Q-rev22")).toBeUndefined();
	expect(status(store, "Q-dec22")).toBe("open");
});

test("an explicit list is the whole answer: [] replaces nothing, and a list may name a differently worded question", () => {
	const store = memStore();
	file(store, "Q-old11");
	file(store, "Q-new11", { context: "- a second round", supersedes: [] });
	expect(status(store, "Q-old11")).toBe("open");
	expect(file(store, "Q-new22", { title: "A reworded ask entirely", supersedes: ["Q-old11"] })).toMatchObject({
		superseded: ["Q-old11"],
	});
	expect(status(store, "Q-old11")).toBe("dismissed");
});

test("a list naming a closed, unknown or other-thread question refuses the whole ask", () => {
	const store = memStore();
	file(store, "Q-old11");
	file(store, "Q-else1", { threadId: "thread-2", title: "Something in another thread" });
	for (const [id, text] of [
		["Q-nope11", "not an open question"],
		["Q-else1", "not in this question's thread"],
	] as const)
		expect(file(store, "Q-new11", { supersedes: ["Q-old11", id] })).toMatchObject({
			error: expect.stringContaining(text),
		});
	expect(status(store, "Q-old11")).toBe("open");
	expect(getQuestion(store, "Q-new11")).toBeUndefined();
});

test("a secret is never matched by the words", () => {
	const store = memStore();
	file(store, "Q-sec11", { secret: true, options: undefined, proposedRuling: undefined, kind: "only-you" });
	const filed = file(store, "Q-new11");
	expect(filed).toMatchObject({ item: { id: "Q-new11" } });
	expect(filed).not.toHaveProperty("superseded");
	expect(status(store, "Q-sec11")).toBe("open");
});

test("closing a question quietly closes its holds, reads back as dismissed, and refuses a closed or missing one", () => {
	const store = memStore();
	file(store, "Q-old11");
	appendHeld(store, { thread: THREAD.thread, what: "a", item: "Q-old11" });
	appendHeld(store, { thread: THREAD.thread, what: "b", item: "Q-old11" });
	appendHeld(store, { thread: THREAD.thread, what: "unrelated" });
	expect(closeQuestionQuietly(store, "Q-old11", { how: "Answered in the thread" })).toBe(2);
	expect(getQuestion(store, "Q-old11")).toMatchObject({ status: "dismissed" });
	expect(heldOpen(store).map((h) => h.what)).toEqual(["unrelated"]);
	expect(store.wakes.rows("all")).toEqual([]);
	expect(() => closeQuestionQuietly(store, "Q-old11", { how: "again" })).toThrow("not open");
	expect(() => closeQuestionQuietly(store, "Q-none11", { how: "x" })).toThrow("no question");
});

test("a question whose pull request is done closes with it; a live or unreadable one stays", () => {
	const store = memStore();
	file(store, "Q-merged", { closesWith: { pr: "owner/repo#12" } });
	file(store, "Q-live11", { threadId: "thread-2", closesWith: { pr: "owner/repo#13" } });
	file(store, "Q-unk111", { threadId: "thread-3", closesWith: { issue: "owner/repo#14" } });
	file(store, "Q-plain1", { threadId: "thread-4" });
	appendHeld(store, { thread: THREAD.thread, what: "waits", item: "Q-merged" });
	const refs = openQuestionRefs(store);
	expect(refs.map((r) => `${r.id} ${r.kind}:${r.value}`).sort()).toEqual([
		"Q-live11 pr:owner/repo#13",
		"Q-merged pr:owner/repo#12",
		"Q-unk111 issue:owner/repo#14",
	]);
	const results = new Map<string, Seen>([
		["pr:owner/repo#12", { state: "done", saw: "owner/repo#12 merged" }],
		["pr:owner/repo#13", { state: "live" }],
		["issue:owner/repo#14", { state: "unknown", why: "rate limited" }],
	]);
	expect(closeDoneQuestions(store, refs, results, { now: Date.now(), by: "ref pass" })).toBe(1);
	expect(status(store, "Q-merged")).toBe("dismissed");
	expect(["Q-live11", "Q-unk111", "Q-plain1"].map((id) => status(store, id))).toEqual(["open", "open", "open"]);
	expect(heldOpen(store)).toEqual([]);
	expect(store.wakes.rows("all")).toEqual([]);
});

test("one changed word is a different decision: staging does not replace production, and a changed option does not either", () => {
	const store = memStore();
	file(store, "Q-stg111", { title: "Enable the billing export for staging" });
	file(store, "Q-prd111", { title: "Enable the billing export for production" });
	file(store, "Q-opt111", { title: "Enable the billing export for staging", options: ["Enable it", "Wait"] });
	expect(["Q-stg111", "Q-prd111", "Q-opt111"].map((id) => status(store, id))).toEqual(["open", "open", "open"]);
	expect(
		file(store, "Q-stg222", { title: "Enable the billing export for staging", context: "- round two" }),
	).toMatchObject({
		superseded: ["Q-stg111"],
	});
});

test('"supersedes": null is refused, and so is a list on a declaration revision', () => {
	expect(() => ask("Q-nul111", { supersedes: null })).toThrow("list of question ids");
	const store = memStore();
	file(store, "Q-old111");
	expect(fileQuestion(store, ask("Q-old111", { supersedes: [] }), true)).toMatchObject({
		error: expect.stringContaining("does not apply"),
	});
});

test("an idea closed quietly is not a settled record and does not cool a refiling down", () => {
	const store = memStore();
	file(store, "Q-ide111", {
		kind: "idea",
		context: "- Cost: a day\n- Evidence: profile",
		options: ["File it", "Decline"],
		recommended: 0,
		proposedRuling: undefined,
	});
	closeQuestionQuietly(store, "Q-ide111", { how: "Answered in the thread" });
	expect(queueRecords(store, Date.now() - 30 * 86_400_000)).toEqual([]);
	expect(queueRecords(store)).toEqual([]);
});

test("a secret question's view keeps neither its closesWith nor the words of a quiet close", () => {
	const dismissal: { note?: string; t: string; quiet: true } = {
		note: "owner/private-repo#7 merged; ref pass.",
		t: NOW,
		quiet: true as const,
	};
	const q = {
		secret: true,
		title: "t",
		context: "c",
		options: [],
		closesWith: { pr: "owner/private-repo#7" },
		dismissal,
	};
	const safe = redactSecretFields(
		q as typeof q & { dismissal: { note?: string; t: string; quiet?: true } },
	) as typeof q;
	expect(safe).not.toHaveProperty("closesWith");
	expect(safe.dismissal).toEqual({ t: NOW, quiet: true });
	expect(JSON.stringify(safe)).not.toContain("private-repo");
});
