import { describe, expect, test } from "bun:test";
import { type BatchPr, type BotComment, conflictKey, prBatchFindings, rplusQueued } from "./findings.ts";

const headOf = (n: number) => `${n}`.padStart(40, "a");

const pr = (over: Partial<BatchPr> & Pick<BatchPr, "number">): BatchPr => ({
	title: `PR ${over.number}`,
	head: headOf(over.number),
	draft: false,
	mergeable: "MERGEABLE",
	checks: "green",
	queued: false,
	...over,
});

const bot = (body: string): BotComment => ({ body, bot: true });
const human = (body: string): BotComment => ({ body, bot: false });

describe("prBatchFindings", () => {
	test("reports ready for r+, failing required checks and conflicts, and skips drafts", () => {
		const findings = prBatchFindings(
			"acme/app",
			[
				pr({ number: 1 }),
				pr({ number: 2, checks: "failed" }),
				pr({ number: 3, mergeable: "CONFLICTING", checks: "pending" }),
				pr({ number: 4, draft: true, queued: true, checks: "failed", mergeable: "CONFLICTING" }),
				pr({ number: 5, queued: true }),
			],
			10,
		);
		expect(findings.map((f) => f.dedupKey)).toEqual([
			`ready:acme/app#1:${headOf(1)}`,
			`fail:acme/app#2:${headOf(2)}`,
			`conflict:acme/app#3:${headOf(3)}`,
		]);
	});
	test("a queued PR is not ready for r+", () => {
		expect(prBatchFindings("acme/app", [pr({ number: 1, queued: true })], 10).map((f) => f.dedupKey)).toEqual([]);
	});
	test("a failing optional check does not fail or block ready when required checks are green", () => {
		const findings = prBatchFindings("acme/app", [pr({ number: 1, checks: "green" })], 10);
		expect(findings.map((f) => f.dedupKey)).toEqual([`ready:acme/app#1:${headOf(1)}`]);
	});
	test("zero queued PRs never emit batch-ready", () => {
		const two = [pr({ number: 8 }), pr({ number: 7 })];
		expect(prBatchFindings("acme/app", two, 2).some((f) => f.dedupKey.startsWith("batch:"))).toBe(false);
	});
	test("a rollup-ready batch needs the threshold of queued PRs and no open rollup", () => {
		const two = [pr({ number: 8, queued: true }), pr({ number: 7, queued: true })];
		expect(prBatchFindings("acme/app", two, 2).some((f) => f.dedupKey === "batch:acme/app")).toBe(true);
		expect(prBatchFindings("acme/app", two, 3).some((f) => f.dedupKey.startsWith("batch:"))).toBe(false);
		const withRollup = [...two, pr({ number: 9, title: "Rollup of 2 pull requests" })];
		expect(prBatchFindings("acme/app", withRollup, 2).some((f) => f.dedupKey.startsWith("batch:"))).toBe(false);
		const draftRollup = [...two, pr({ number: 9, title: "Rollup of 2 pull requests", draft: true })];
		expect(prBatchFindings("acme/app", draftRollup, 2).some((f) => f.dedupKey.startsWith("batch:"))).toBe(false);
	});
	test("batch membership stays in the body, not the dedup key", () => {
		const a = prBatchFindings("acme/app", [pr({ number: 1, queued: true }), pr({ number: 2, queued: true })], 2);
		const b = prBatchFindings(
			"acme/app",
			[pr({ number: 1, queued: true }), pr({ number: 2, queued: true }), pr({ number: 3, queued: true })],
			2,
		);
		expect(a.find((f) => f.dedupKey.startsWith("batch:"))?.dedupKey).toBe("batch:acme/app");
		expect(b.find((f) => f.dedupKey.startsWith("batch:"))?.dedupKey).toBe("batch:acme/app");
		expect(a.find((f) => f.dedupKey.startsWith("batch:"))?.text).toContain("1,2");
		expect(b.find((f) => f.dedupKey.startsWith("batch:"))?.text).toContain("1,2,3");
	});
	test("UNKNOWN mergeable re-emits an unresolved conflict and stays quiet otherwise", () => {
		const unknown = pr({ number: 3, mergeable: "UNKNOWN", checks: "pending" });
		const key = conflictKey("acme/app", unknown);
		expect(prBatchFindings("acme/app", [unknown], 10).some((f) => f.dedupKey === key)).toBe(false);
		expect(prBatchFindings("acme/app", [unknown], 10, (k) => k === key).map((f) => f.dedupKey)).toEqual([key]);
		const back = pr({ number: 3, mergeable: "CONFLICTING", checks: "pending" });
		expect(prBatchFindings("acme/app", [back], 10).map((f) => f.dedupKey)).toEqual([key]);
		const clear = pr({ number: 3, mergeable: "MERGEABLE" });
		expect(prBatchFindings("acme/app", [clear], 10, () => true).some((f) => f.dedupKey.startsWith("conflict:"))).toBe(
			false,
		);
	});
});

describe("rplusQueued", () => {
	const head = headOf(1);
	const approved = `:pushpin: Commit ${head} has been approved by someone`;
	test("quoted or human r+ never counts as queued", () => {
		expect(rplusQueued([human("@bors r+")], head)).toBe(false);
		expect(rplusQueued([human(`> ${approved}`)], head)).toBe(false);
		expect(rplusQueued([bot("please review"), human("@bors r+")], head)).toBe(false);
	});
	test("only a bot approval of the current head queues the PR", () => {
		expect(rplusQueued([bot(approved)], head)).toBe(true);
		expect(rplusQueued([bot(`:pushpin: Commit ${headOf(2)} has been approved`)], head)).toBe(false);
	});
	test("a later bot unapproval or r- cancels the queue", () => {
		expect(rplusQueued([bot(approved), bot("This pull request was unapproved")], head)).toBe(false);
		expect(rplusQueued([bot(approved), bot("@bors r-")], head)).toBe(false);
		expect(rplusQueued([bot(approved), human("@bors r-")], head)).toBe(true);
	});
	test("re-approval after a push queues the new head", () => {
		const next = headOf(9);
		expect(rplusQueued([bot(approved), bot(`:pushpin: Commit ${next} has been approved by someone`)], next)).toBe(true);
	});
});
