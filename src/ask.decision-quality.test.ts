/** ask (#177): the risk declaration an approval must carry, and the tradeoff rows and option-quality checks on options. */
import { describe, expect, test } from "bun:test";
import { parseAsk } from "./ask-parse.ts";
import { base, ID, mk, NOW, refuses } from "./testing/ask-fixtures.ts";
import { declaration, RISK_LOW } from "./testing/risk-fixtures.ts";

const PR = "https://github.com/acme/app/pull/42";
const REC = { action: "approve", why: "Tests and a staging run cover it" };
const idea = {
	kind: "idea",
	context: "- Cost: an hour\n- Evidence: two threads asked",
	options: ["Do it", "Decline"],
	recommended: 0,
	proposedRuling: undefined,
};

describe("ask: an approval needs a complete risk declaration", () => {
	test("each approval shape without one is refused, naming the fix", () => {
		for (const [over, why] of [
			[{ tag: "Approval" }, "its tag is Approval"],
			[{ tag: "release" }, "its tag is release"],
			[{ tag: "Deploy" }, "its tag is Deploy"],
			[{ tag: "Review" }, "its tag is Review"],
			[{ context: `- merges ${PR}` }, "it points at a pull request"],
			[{ details: PR }, "it points at a pull request"],
			[{ evidence: [{ type: "link", url: PR }] }, "it points at a pull request"],
			[{ title: "Land PR #77?" }, "it points at a pull request"],
		] as const)
			refuses(
				over,
				`ask: this is an approval (${why}), so it needs a "risk" declaration: rate all seven (blast, behavior, undo, evidence, sensitivity, novelty, deps)`,
			);
	});
	test("an idea cannot be an approval: an idea tagged Approval, Release, Deploy or Review is refused", () => {
		for (const tag of ["Approval", "review", " Deploy "])
			refuses({ ...idea, tag }, /ask: an idea cannot be an approval \(its tag is \w+\); drop the tag/);
	});
	test("a partial or off-scale one is refused like any other ask refusal", () => {
		const { deps: _d, ...partial } = declaration();
		refuses({ tag: "Approval", risk: partial }, /ask: "risk" is missing deps/);
		refuses(
			{ tag: "Approval", risk: { ...declaration(), undo: { level: "severe", why: "x" } } },
			/risk.undo.level must be/,
		);
		refuses({ tag: "Approval", risk: { ...declaration(), score: 7 } }, /there is no overall score/);
		refuses({ tag: "Approval", risk: null }, /needs a "risk" declaration/);
	});
	test("a complete one is kept with the item, exactly the seven dimensions", () => {
		const q = mk({ tag: "Approval", risk: declaration({ blast: "medium" }) });
		expect(q.risk).toEqual(declaration({ blast: "medium" }));
		expect(Object.keys(q.risk!)).toHaveLength(7);
	});
	test("optional on a question that is not an approval: kept when given, absent otherwise", () => {
		expect(mk({})).not.toHaveProperty("risk");
		expect(mk({ risk: RISK_LOW }).risk).toEqual(RISK_LOW);
	});
	test("refused on an idea and on a secret", () => {
		refuses(
			{ ...idea, risk: RISK_LOW },
			'ask: an idea carries no "risk" declaration (that is for approvals); drop "risk"',
		);
		refuses(
			{ secret: true, options: [], threadId: "th", risk: RISK_LOW },
			'ask: a secret carries no "risk" declaration',
		);
		// an idea and a secret need none, whatever they mention
		expect(mk({ ...idea, context: `${idea.context}\n- ${PR}` })).not.toHaveProperty("risk");
		expect(mk({ tag: "Secret", options: [], threadId: "th", context: PR })).not.toHaveProperty("risk");
	});
});

describe("ask: a flagged declaration only adds urgency", () => {
	test('"urgent": false on a flagged item is ignored, with a line saying why', () => {
		const heard: string[] = [];
		const q = parseAsk(
			{ ...base, risk: declaration({ evidence: "high" }), recommendation: REC, urgent: false },
			ID,
			NOW,
			(l) => heard.push(l),
		);
		expect(q).not.toHaveProperty("urgent");
		expect(heard).toEqual([
			'ask: "urgent": false ignored: a flagged risk declaration is always urgent, so it is filed and posted as urgent',
		]);
	});
	test('an unflagged declaration leaves "urgent": false as it was', () => {
		const heard: string[] = [];
		const q = parseAsk({ ...base, risk: declaration({ blast: "high" }), urgent: false }, ID, NOW, (l) => heard.push(l));
		expect(q.urgent).toBe(false);
		expect(heard).toEqual([]);
	});
});

describe("ask: tradeoff rows on options", () => {
	const opt = (label: string, tradeoffs?: Record<string, unknown>) => ({ label, ...(tradeoffs ? { tradeoffs } : {}) });
	test("rows with the same 2-5 concerns on every option are kept, concerns trimmed", () => {
		const q = mk({
			options: [
				opt("Ship now", { " speed ": "high", privacy: "low" }),
				opt("Wait a week", { speed: "low", privacy: "high" }),
			],
		});
		expect(q.options.map((o) => o.tradeoffs)).toEqual([
			{ speed: "high", privacy: "low" },
			{ speed: "low", privacy: "high" },
		]);
		const five = { a: "high", b: "low", c: "low", d: "low", e: "low" } as const;
		expect(mk({ options: [opt("A", five), opt("B", { ...five, a: "low", b: "high" })] }).options[0]!.tradeoffs).toEqual(
			five,
		);
	});
	test("a concern is data: even one named __proto__ is kept as an ordinary concern", () => {
		const row = (a: string, b: string) => JSON.parse(`{"speed": "${a}", "__proto__": "${b}"}`);
		const q = mk({ options: [opt("A", row("high", "low")), opt("B", row("low", "high"))] });
		expect(q.options.map((o) => Object.entries(o.tradeoffs ?? {}))).toEqual([
			[
				["speed", "high"],
				["__proto__", "low"],
			],
			[
				["speed", "low"],
				["__proto__", "high"],
			],
		]);
	});
	test("each malformed shape is refused, naming the fix", () => {
		const cases: [unknown[], string | RegExp][] = [
			[
				[opt("A", { speed: "high", cost: "low" }), opt("B")],
				"ask: option 2 has no tradeoffs; when one option has them, every option needs a row",
			],
			[[opt("A"), opt("B", { speed: "high", cost: "low" })], "ask: option 1 has no tradeoffs"],
			[
				[opt("A", { speed: "high", cost: "low" }), opt("B", { speed: "low", privacy: "high" })],
				"ask: option 2 tradeoffs must name the same concerns as the others: speed, cost",
			],
			[
				[opt("A", { speed: "high", cost: "low" }), opt("B", { speed: "low", cost: "high", privacy: "low" })],
				/option 2 tradeoffs must name the same concerns/,
			],
			[
				[opt("A", { speed: "high" }), opt("B", { speed: "low" })],
				"ask: tradeoffs need 2-5 concerns, the ones the choice turns on (this has 1)",
			],
			[
				[
					opt("A", { a: "high", b: "low", c: "low", d: "low", e: "low", f: "low" }),
					opt("B", { a: "low", b: "high", c: "low", d: "low", e: "low", f: "low" }),
				],
				/need 2-5 concerns, .*\(this has 6\)/,
			],
			[
				[opt("A", { speed: "fast", cost: "low" }), opt("B", { speed: "low", cost: "high" })],
				'ask: option 1 tradeoff "speed" must be "high", "medium" or "low" (how well it serves it)',
			],
			[
				[opt("A", { speed: 3, cost: "low" }), opt("B", { speed: "low", cost: "high" })],
				/option 1 tradeoff "speed" must be/,
			],
			[
				[opt("A", ["high", "low"] as never), opt("B")],
				'ask: option 1 tradeoffs must be an object of concern to "high"|"medium"|"low"',
			],
			[
				[opt("A", { "  ": "high", cost: "low" }), opt("B", { x: "low", cost: "high" })],
				/option 1 has a tradeoff concern that is empty/,
			],
			[
				[opt("A", { speed: "high", " speed": "low" }), opt("B", { speed: "low", cost: "high" })],
				'ask: option 1 names the concern "speed" twice',
			],
		];
		for (const [options, err] of cases) refuses({ options }, err);
	});
	test("two options with identical rows are refused: one is not a real choice", () => {
		refuses(
			{
				options: [
					opt("Ship now", { speed: "high", privacy: "low" }),
					opt("Ship now, quietly", { privacy: "low", speed: "high" }),
				],
			},
			"ask: options 1 and 2 have identical tradeoff rows, so one is not a real choice: drop it, or say in its row what it gets and gives up",
		);
		refuses(
			{
				options: [
					opt("A", { speed: "high", privacy: "low" }),
					opt("B", { speed: "low", privacy: "high" }),
					opt("C", { speed: "high", privacy: "low" }),
				],
			},
			/options 1 and 3 have identical tradeoff rows/,
		);
	});
});

describe("ask: the option-quality rule's mechanical part", () => {
	test("two options with one label are refused, case and spacing aside, with or without tradeoffs", () => {
		refuses({ options: ["Ship it", "ship  it"] }, "ask: options 1 and 2 have the same label; give each its own");
		refuses({ options: ["A", "B", "A (Recommended)"] }, "ask: options 1 and 3 have the same label; give each its own");
		expect(mk({ options: ["Ship it", "Hold it"] }).options).toHaveLength(2);
	});
});

describe("ask: a flagged item carries an explicit recommendation (the principal's standing rule, 2026-12-13)", () => {
	const flagged = { tag: "Approval", risk: declaration({ undo: "high" }) };
	test("a flagged ask with no recommendation is refused, naming the fix", () => {
		refuses(
			flagged,
			'ask: the risk declaration is flagged (Risk: Undo), so it needs a "recommendation": {"action": "approve"|"reject"|"modify"',
		);
		refuses({ ...flagged, recommendation: null }, /so it needs a "recommendation"/);
	});
	test("modify with no modify text is refused", () => {
		for (const modify of [undefined, "", "   "])
			refuses(
				{ ...flagged, recommendation: { action: "modify", why: "Close, but the flag must default off", modify } },
				'ask: recommendation.action is "modify", so "modify" must say what to change (1-300 characters)',
			);
	});
	test("an unflagged ask with no recommendation is accepted", () => {
		expect(mk({ tag: "Approval", risk: declaration({ blast: "high" }) })).not.toHaveProperty("recommendation");
		expect(mk({ tag: "Review", risk: RISK_LOW })).not.toHaveProperty("recommendation");
		expect(mk({})).not.toHaveProperty("recommendation");
	});
	test("each action is kept, trimmed; modify keeps what to change", () => {
		expect(
			mk({ ...flagged, recommendation: { action: "approve", why: "  staging run passed  " } }).recommendation,
		).toEqual({
			action: "approve",
			why: "staging run passed",
		});
		expect(mk({ ...flagged, recommendation: { action: "reject", why: "No rollback path" } }).recommendation).toEqual({
			action: "reject",
			why: "No rollback path",
		});
		expect(
			mk({ ...flagged, recommendation: { action: "modify", why: "Sound, but risky", modify: "Ship it behind a flag" } })
				.recommendation,
		).toEqual({ action: "modify", why: "Sound, but risky", modify: "Ship it behind a flag" });
		expect(mk({ risk: RISK_LOW, recommendation: { action: "approve", why: "Small" } }).recommendation?.action).toBe(
			"approve",
		);
	});
	test("a malformed recommendation is refused, naming the fix", () => {
		const cases: [unknown, string | RegExp][] = [
			["approve", /"recommendation" must be an object/],
			[{ action: "merge", why: "x" }, 'ask: recommendation.action must be "approve", "reject" or "modify"'],
			[{ action: "approve" }, "ask: recommendation.why must be 1-200 characters saying why"],
			[{ action: "approve", why: "x".repeat(201) }, /recommendation.why must be 1-200/],
			[{ action: "approve", why: "x", modify: "y" }, 'ask: recommendation "modify" is only for action "modify"'],
			[
				{ action: "approve", why: "x", score: 3 },
				'ask: "recommendation" has "score"; give only action, why and modify',
			],
		];
		for (const [recommendation, err] of cases) refuses({ ...flagged, recommendation }, err);
		refuses(
			{ secret: true, options: [], threadId: "th", recommendation: REC },
			'ask: a secret carries no "recommendation"',
		);
	});
});
