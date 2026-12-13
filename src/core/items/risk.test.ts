/** What the ask makes of the risk model (#177): which questions are approvals, and the model's refusals worded as the ask's. */
import { describe, expect, test } from "bun:test";
import { isApprovalAsk, parseAskRecommendation, parseAskRisk } from "./risk.ts";

describe("isApprovalAsk: the tags Approval, Release, Deploy and Review, or a pointer at a pull request", () => {
	test("tags, in any case and spacing", () => {
		for (const tag of ["Approval", "release", " Deploy ", "REVIEW"])
			expect([tag, isApprovalAsk({ tag })]).toEqual([tag, true]);
		for (const tag of ["Secret", "Ruling", "Approvals", "Pre-release", undefined])
			expect([tag, isApprovalAsk({ tag })]).toEqual([tag, false]);
	});
	test("a pull request address in the title, context, details or a link; or PR #n in the title", () => {
		const pr = "https://github.com/acme/app/pull/42";
		for (const q of [
			{ title: `Merge ${pr}?` },
			{ context: `- the change: ${pr}` },
			{ details: `see ${pr}` },
			{ evidence: [{ url: pr }] },
			{ evidence: [{ url: "https://gitlab.example/g/p/-/merge_requests/7" }] },
			{ title: "Land PR #125 now?" },
			{ title: "Merge pull request #9" },
		])
			expect([q, isApprovalAsk(q)]).toEqual([q, true]);
		for (const q of [
			{ title: "Pick a header colour", context: "- issue #125 asks for it" },
			{ context: "- PR #12 is merged; this is the follow-up" },
			{ evidence: [{ url: "https://github.com/acme/app/issues/42" }] },
		])
			expect([q, isApprovalAsk(q)]).toEqual([q, false]);
	});
});

describe("the model's refusals come back as the ask's", () => {
	const q = { kind: "only-you", secret: false, tag: "Approval" };
	test("a malformed declaration and a missing recommendation both read ask:", () => {
		expect(() => parseAskRisk({ score: 1 }, q)).toThrow(/^ask: "risk" has "score", which is not a dimension/);
		const risk = Object.fromEntries(
			["blast", "behavior", "undo", "evidence", "sensitivity", "novelty", "deps"].map((d) => [
				d,
				{ level: d === "undo" ? "high" : "low", why: "x" },
			]),
		);
		const parsed = parseAskRisk(risk, q)!;
		expect(() => parseAskRecommendation(undefined, { risk: parsed, secret: false })).toThrow(
			/^ask: the risk declaration is flagged \(Risk: Undo\)/,
		);
		expect(() => parseAskRecommendation({ action: "modify", why: "w" }, { risk: parsed, secret: false })).toThrow(
			/^ask: recommendation.action is "modify"/,
		);
	});
});
