/** The risk declaration (#177): the flag rule's every branch, its chip, the declaration's checks, and what counts as an approval. */
import { describe, expect, test } from "bun:test";
import { declaration } from "../../testing/risk-fixtures.ts";
import { isApprovalAsk, parseRisk, RISK_DIMENSIONS, riskChip, riskFlag, riskView } from "./risk.ts";

describe("riskFlag: the one rule (undo high, OR sensitivity high, OR evidence high, OR two or more high)", () => {
	const cases: [string, Parameters<typeof declaration>[0], boolean, string[]][] = [
		["every dimension low", {}, false, []],
		["every dimension medium", Object.fromEntries(RISK_DIMENSIONS.map((d) => [d, "medium"])), false, []],
		["undo high alone", { undo: "high" }, true, ["undo"]],
		["sensitivity high alone", { sensitivity: "high" }, true, ["sensitivity"]],
		["evidence high alone", { evidence: "high" }, true, ["evidence"]],
		["blast high alone (not a trigger)", { blast: "high" }, false, []],
		["behavior high alone (not a trigger)", { behavior: "high" }, false, []],
		["novelty high alone (not a trigger)", { novelty: "high" }, false, []],
		["deps high alone (not a trigger)", { deps: "high" }, false, []],
		["two highs, neither a trigger", { blast: "high", novelty: "high" }, true, ["two-or-more-high"]],
		["a trigger and another high", { undo: "high", deps: "high" }, true, ["undo", "two-or-more-high"]],
		["two triggers", { undo: "high", sensitivity: "high" }, true, ["undo", "sensitivity", "two-or-more-high"]],
		[
			"every dimension high",
			Object.fromEntries(RISK_DIMENSIONS.map((d) => [d, "high"])),
			true,
			["undo", "sensitivity", "evidence", "two-or-more-high"],
		],
		["one high on a non-trigger, the rest medium", { blast: "high", behavior: "medium", undo: "medium" }, false, []],
	];
	for (const [name, levels, flagged, reasons] of cases)
		test(name, () => expect(riskFlag(declaration(levels))).toEqual({ flagged, reasons: reasons as never }));

	test("no declaration, or a partial or malformed stored one, is read without throwing and flags only on what it holds", () => {
		expect(riskFlag(undefined)).toEqual({ flagged: false, reasons: [] });
		expect(riskFlag({})).toEqual({ flagged: false, reasons: [] });
		expect(riskFlag({ undo: { level: "high" } })).toEqual({ flagged: true, reasons: ["undo"] });
		expect(riskFlag("high" as never)).toEqual({ flagged: false, reasons: [] });
	});

	test("pure: the same answer every time, and the declaration is left as it was", () => {
		const d = declaration({ undo: "high", blast: "high" });
		const before = JSON.stringify(d);
		expect(riskFlag(d)).toEqual(riskFlag(d));
		expect(JSON.stringify(d)).toBe(before);
	});
});

describe("riskChip: names the reasons that fired, never a score", () => {
	test("each shape", () => {
		expect(riskChip(declaration())).toBeUndefined();
		expect(riskChip(declaration({ undo: "high" }))).toBe("Risk: Undo");
		expect(riskChip(declaration({ undo: "high", sensitivity: "high" }))).toBe("Risk: Undo, Sensitivity (2 high)");
		expect(riskChip(declaration({ blast: "high", novelty: "high" }))).toBe("Risk: 2 high (Blast radius, Novelty)");
	});
});

describe("parseRisk: exactly seven dimensions, each a level on the scale and one line why", () => {
	const raw = (over: Record<string, unknown> = {}) => ({ ...declaration(), ...over });
	test("a complete declaration is kept, trimmed", () => {
		const d = parseRisk(raw({ undo: { level: "high", why: "  rewrites saved rows  " } }));
		expect(d.undo).toEqual({ level: "high", why: "rewrites saved rows" });
		expect(Object.keys(d)).toEqual([...RISK_DIMENSIONS]);
	});
	const refusals: [string, unknown, RegExp][] = [
		["not an object", "high", /"risk" must be an object: rate all seven/],
		["a list", [], /"risk" must be an object/],
		[
			"a dimension left out",
			(() => {
				const { deps: _, ...r } = declaration();
				return r;
			})(),
			/"risk" is missing deps; rate all seven/,
		],
		["an overall score", raw({ score: 3 }), /"score", which is not a dimension \(there is no overall score\)/],
		["an overall level", raw({ overall: { level: "high", why: "x" } }), /"overall", which is not a dimension/],
		["a rating that is not an object", raw({ undo: "high" }), /risk.undo must be an object/],
		[
			"a rating with a number",
			raw({ undo: { level: "high", why: "x", score: 9 } }),
			/risk.undo has "score"; give only "level" and "why"/,
		],
		[
			"a level off the scale",
			raw({ blast: { level: "huge", why: "x" } }),
			/risk.blast.level must be "low", "medium" or "high" \(Blast radius: low = one area/,
		],
		["a missing why", raw({ novelty: { level: "low" } }), /risk.novelty.why must be one line of 1-100 characters/],
		["an empty why", raw({ novelty: { level: "low", why: "   " } }), /risk.novelty.why must be one line/],
		[
			"a why over 100 characters",
			raw({ novelty: { level: "low", why: "x".repeat(101) } }),
			/risk.novelty.why must be one line of 1-100/,
		],
		["a why on two lines", raw({ novelty: { level: "low", why: "one\ntwo" } }), /risk.novelty.why must be one line/],
	];
	for (const [name, input, err] of refusals)
		test(`refuses ${name}, naming the fix`, () => expect(() => parseRisk(input)).toThrow(err));
	test("a why of exactly 100 characters is kept", () => {
		expect(parseRisk(raw({ deps: { level: "low", why: "y".repeat(100) } })).deps.why).toHaveLength(100);
	});
});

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

describe("riskView: what the views draw, with no overall score", () => {
	test("seven axes with their level words, the flag and the chip; nothing that sums them", () => {
		const v = riskView(declaration({ undo: "high" }))!;
		expect(v.axes.map((a) => a.key)).toEqual([...RISK_DIMENSIONS]);
		expect(v.axes.find((a) => a.key === "undo")).toEqual({
			key: "undo",
			label: "Undo",
			level: "high",
			words: "data rewritten, released, or sent outside",
			why: "undo is high for this change",
		});
		expect(Object.keys(v).sort()).toEqual(["axes", "chip", "flagged"]);
		for (const a of v.axes) expect(Object.keys(a).sort()).toEqual(["key", "label", "level", "why", "words"]);
		expect(riskView(declaration())).toEqual({ flagged: false, axes: expect.any(Array) });
		expect(riskView(undefined)).toBeUndefined();
	});
});
