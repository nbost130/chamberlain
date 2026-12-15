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

describe("isApprovalAsk: an outright ask names its target in the ways people write it (#182)", () => {
	const ask = (title: string) => isApprovalAsk({ title });
	test("a deploy of a named branch or environment, and a pull request given by number", () => {
		for (const title of [
			"Deploy branch staging?",
			"Deploy to staging?",
			"Should we deploy production now?",
			"Should we merge pull request number 179?",
			"Merge pull request no. 179?",
			"Merge PR number 179?",
			"Deploy staging to production?",
			"Is staging ready to deploy?",
			"When can we deploy staging, today or tomorrow?",
			"When should we merge PR #179, now or after standup?",
		])
			expect([title, ask(title)]).toEqual([title, true]);
	});
	test("a merge or deploy named only as the condition for another question is background", () => {
		for (const title of [
			"After we merge PR #179, which label should we use?",
			"Once v0.7 is released, which header?",
			"Before we deploy main, should the banner say beta?",
			"If we merge #179 first, which colour?",
			"**After** we merge PR #179, which label should we use?",
			"Approve a production-ready icon?",
			"Is non-prod ready to deploy?",
			"Should we approve the production budget?",
			"Merge PRno179?",
		])
			expect([title, ask(title)]).toEqual([title, false]);
	});
	test("a scene-setting clause in front of a real ask does not hide it", () => {
		for (const title of [
			"Once CI is green, merge PR #179?",
			"If it passes, should I deploy staging?",
			"Once PR #179 is green, should we merge it?",
			"Now that PR #179 passed review, approve and merge it?",
		])
			expect([title, ask(title)]).toEqual([title, true]);
	});
	test("the same words in a context question behave the same way", () => {
		expect(isApprovalAsk({ context: "- After we merge PR #179, which label should we use?" })).toBe(false);
		expect(isApprovalAsk({ context: "- Should we merge pull request number 179?" })).toBe(true);
		expect(isApprovalAsk({ context: "- Merge pull request no. 179?" })).toBe(true);
	});
});
