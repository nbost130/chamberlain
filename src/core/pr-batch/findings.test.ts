import { describe, expect, test } from "bun:test";
import { type BatchPr, prBatchFindings, rplusQueued } from "./findings.ts";

const pr = (over: Partial<BatchPr> & Pick<BatchPr, "number">): BatchPr => ({
	title: `PR ${over.number}`,
	head: `${over.number}`.padStart(40, "a"),
	draft: false,
	mergeable: "MERGEABLE",
	checks: "SUCCESS",
	rplus: false,
	...over,
});

const target = { repo: "acme/app", batchSize: 2 };
const rollup = "^Rollup of \\d+ pull requests?";

describe("prBatchFindings", () => {
	test("reports r+ queued, failing checks and conflicts, and skips drafts", () => {
		const findings = prBatchFindings(
			target,
			[
				pr({ number: 1, rplus: true }),
				pr({ number: 2, checks: "FAILURE" }),
				pr({ number: 3, mergeable: "CONFLICTING", checks: "PENDING" }),
				pr({ number: 4, draft: true, rplus: true, checks: "FAILURE", mergeable: "CONFLICTING" }),
			],
			rollup,
		);
		expect(findings.map((f) => f.dedupKey)).toEqual([
			"rplus:acme/app#1",
			`fail:acme/app#2:${"2".padStart(40, "a")}`,
			`conflict:acme/app#3:${"3".padStart(40, "a")}`,
		]);
	});
	test("a rollup-ready batch needs the threshold of green PRs and no open rollup", () => {
		const two = [pr({ number: 8 }), pr({ number: 7 })];
		expect(prBatchFindings(target, two, rollup).some((f) => f.dedupKey.startsWith("batch:"))).toBe(true);
		expect(prBatchFindings({ ...target, batchSize: 3 }, two, rollup).some((f) => f.dedupKey.startsWith("batch:"))).toBe(
			false,
		);
		const withRollup = [...two, pr({ number: 9, title: "Rollup of 2 pull requests" })];
		expect(prBatchFindings(target, withRollup, rollup).some((f) => f.dedupKey.startsWith("batch:"))).toBe(false);
	});
	test("r+ stays queued until a later r-", () => {
		expect(rplusQueued(["please review", "@bors r+"])).toBe(true);
		expect(rplusQueued(["@bors r+", "@bors r-"])).toBe(false);
		expect(rplusQueued(["@bors r-", "@bors r+ rollup=always"])).toBe(true);
	});
});
