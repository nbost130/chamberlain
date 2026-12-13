/** The risk model on its own: the flag rule's every branch, its chip, and the checks on a declaration and a recommendation. */
import { describe, expect, test } from "bun:test";
import { decl } from "./fixture.ts";
import {
	parseRecommendation,
	parseRisk,
	RISK_DIMENSIONS,
	type RiskLevel,
	requireRecommendation,
	riskChip,
	riskFlag,
} from "./index.ts";

describe("riskFlag: the one rule (undo high, OR sensitivity high, OR evidence high, OR two or more high)", () => {
	const all = (l: RiskLevel) => Object.fromEntries(RISK_DIMENSIONS.map((d) => [d, l]));
	const cases: [string, Parameters<typeof decl>[0], boolean, string[]][] = [
		["every dimension low", {}, false, []],
		["every dimension medium", all("medium"), false, []],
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
		["every dimension high", all("high"), true, ["undo", "sensitivity", "evidence", "two-or-more-high"]],
		["one high on a non-trigger, the rest medium", { blast: "high", behavior: "medium", undo: "medium" }, false, []],
	];
	for (const [name, levels, flagged, reasons] of cases)
		test(name, () => expect(riskFlag(decl(levels))).toEqual({ flagged, reasons: reasons as never }));

	test("no declaration, or a partial or malformed stored one, is read without throwing and flags only on what it holds", () => {
		expect(riskFlag(undefined)).toEqual({ flagged: false, reasons: [] });
		expect(riskFlag({})).toEqual({ flagged: false, reasons: [] });
		expect(riskFlag({ undo: { level: "high" } })).toEqual({ flagged: true, reasons: ["undo"] });
		expect(riskFlag("high" as never)).toEqual({ flagged: false, reasons: [] });
	});

	test("pure: the same answer every time, and the declaration is left as it was", () => {
		const d = decl({ undo: "high", blast: "high" });
		const before = JSON.stringify(d);
		expect(riskFlag(d)).toEqual(riskFlag(d));
		expect(JSON.stringify(d)).toBe(before);
	});
});

describe("riskChip: names the reasons that fired, never a score", () => {
	test("each shape", () => {
		expect(riskChip(decl())).toBeUndefined();
		expect(riskChip(decl({ undo: "high" }))).toBe("Risk: Undo");
		expect(riskChip(decl({ undo: "high", sensitivity: "high" }))).toBe("Risk: Undo, Sensitivity (2 high)");
		expect(riskChip(decl({ blast: "high", novelty: "high" }))).toBe("Risk: 2 high (Blast radius, Novelty)");
	});
});

describe("parseRisk: exactly seven dimensions, each a level on the scale and one line why", () => {
	const raw = (over: Record<string, unknown> = {}) => ({ ...decl(), ...over });
	test("a complete declaration is kept, trimmed", () => {
		const d = parseRisk(raw({ undo: { level: "high", why: "  rewrites saved rows  " } }));
		expect(d.undo).toEqual({ level: "high", why: "rewrites saved rows" });
		expect(Object.keys(d)).toEqual([...RISK_DIMENSIONS]);
	});
	const { deps: _, ...noDeps } = decl();
	const refusals: [string, unknown, RegExp][] = [
		["not an object", "high", /^"risk" must be an object: rate all seven/],
		["a list", [], /"risk" must be an object/],
		["a dimension left out", noDeps, /"risk" is missing deps; rate all seven/],
		["an overall score", raw({ score: 3 }), /"score", which is not a dimension \(there is no overall score\)/],
		["an overall level", raw({ overall: { level: "high", why: "x" } }), /"overall", which is not a dimension/],
		["a rating that is not an object", raw({ undo: "high" }), /risk.undo must be an object/],
		["a rating with a number", raw({ undo: { level: "high", why: "x", score: 9 } }), /risk.undo has "score"/],
		[
			"a level off the scale",
			raw({ blast: { level: "huge", why: "x" } }),
			/risk.blast.level must be "low", "medium" or "high" \(Blast radius: low = one area/,
		],
		["a missing why", raw({ novelty: { level: "low" } }), /risk.novelty.why must be one line of 1-100 characters/],
		["an empty why", raw({ novelty: { level: "low", why: "   " } }), /risk.novelty.why must be one line/],
		["a why over 100 characters", raw({ novelty: { level: "low", why: "x".repeat(101) } }), /1-100/],
		["a why on two lines", raw({ novelty: { level: "low", why: "one\ntwo" } }), /risk.novelty.why must be one line/],
		["a Unicode line break", raw({ novelty: { level: "low", why: "one\u2028two" } }), /must be one line/],
		["a Unicode paragraph break", raw({ novelty: { level: "low", why: "one\u2029two" } }), /must be one line/],
	];
	for (const [name, input, err] of refusals)
		test(`refuses ${name}, naming the fix`, () => expect(() => parseRisk(input)).toThrow(err));
	test("a why of exactly 100 characters is kept", () => {
		expect(parseRisk(raw({ deps: { level: "low", why: "y".repeat(100) } })).deps.why).toHaveLength(100);
	});
});

describe("the recommendation: required on a flagged declaration, optional otherwise", () => {
	const flagged = decl({ undo: "high" });
	test("a flagged declaration with no recommendation is refused, naming the fix", () => {
		expect(() => requireRecommendation(undefined, flagged)).toThrow(
			/flagged \(Risk: Undo\), so it needs a "recommendation": \{"action": "approve"\|"reject"\|"modify"/,
		);
	});
	test("an unflagged declaration, or none, needs no recommendation", () => {
		expect(requireRecommendation(undefined, decl())).toBeUndefined();
		expect(requireRecommendation(undefined, undefined)).toBeUndefined();
	});
	test("each action is kept, trimmed; modify keeps what to change", () => {
		expect(requireRecommendation({ action: "approve", why: " tested " }, flagged)).toEqual({
			action: "approve",
			why: "tested",
		});
		expect(parseRecommendation({ action: "modify", why: "w", modify: " run e2e " })).toEqual({
			action: "modify",
			why: "w",
			modify: "run e2e",
		});
	});
	const refusals: [string, unknown, RegExp][] = [
		["modify with no modify text", { action: "modify", why: "w" }, /"modify" must say what to change \(1-300/],
		["modify text on approve", { action: "approve", why: "w", modify: "x" }, /only for action "modify"/],
		["an action off the list", { action: "merge", why: "w" }, /action must be "approve", "reject" or "modify"/],
		["no why", { action: "reject" }, /why must be 1-200 characters/],
		["a why over 200 characters", { action: "reject", why: "x".repeat(201) }, /why must be 1-200/],
		["an extra key", { action: "reject", why: "w", score: 2 }, /has "score"; give only action, why and modify/],
		["not an object", "approve", /"recommendation" must be an object/],
	];
	for (const [name, input, err] of refusals)
		test(`refuses ${name}`, () => expect(() => parseRecommendation(input)).toThrow(err));
});
