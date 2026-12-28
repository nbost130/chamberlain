/**
 * The risk flag only adds escalation (#177): a flagged item is urgent and sorts first in its kind; nothing about a declaration ever lowers
 * urgency, moves an item off the owner's queue, changes where an answer goes, or reaches any module that could let the Steward decide.
 * And there is no overall risk score anywhere: not in the code, the stored row, or what the page is sent.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { RISK_DIMENSIONS } from "../../risk/index.ts";
import { item, queue } from "../../testing/core-questions-fixtures.ts";
import { declaration, RISK_LOW } from "../../testing/risk-fixtures.ts";
import { type Answer, isUrgent, type Question, type QuestionState, questionStates } from "./questions.ts";
import { answerRoute, batchable, ranked, splitQueue } from "./questions-wake.ts";

const FLAGGED = declaration({ undo: "high" });
const state = (q: Question): QuestionState => ({ ...q, status: "open", delivered: false });
const ids = (xs: QuestionState[]) => xs.map((x) => x.id);

describe("a flagged item is urgent", () => {
	test("whatever its urgent field says, read back from the store too", () => {
		const q = item("Q-flag1", { risk: FLAGGED, urgent: false });
		expect(isUrgent(q)).toBe(true);
		const stored = questionStates(queue(q)).get("Q-flag1")!;
		expect(stored).not.toHaveProperty("urgent");
		expect(isUrgent(stored)).toBe(true);
	});
	test("an unflagged declaration leaves urgency exactly as it was, both ways", () => {
		for (const over of [
			{},
			{ urgent: false as const },
			{ tag: "Approval" },
			{ tag: "Approval", urgent: false as const },
		])
			for (const risk of [RISK_LOW, declaration({ blast: "high" }), declaration({ novelty: "medium" })])
				expect([over, isUrgent(item("Q-x1", { ...over, risk }))]).toEqual([over, isUrgent(item("Q-x1", over))]);
	});
});

describe("a flagged item sorts above the unflagged items of its kind", () => {
	test("within a kind, flagged first; the kind order and the urgent/not-urgent split are kept", () => {
		const items = [
			item("Q-old1", { kind: "product", createdAt: "2026-11-01T00:00:00.000Z" }),
			item("Q-blk1", { kind: "product", blocks: "blocks 4 threads" }),
			item("Q-new1", { kind: "product", risk: FLAGGED, createdAt: "2026-11-09T12:00:00.000Z" }),
			item("Q-you1", { kind: "only-you" }),
			item("Q-low1", { kind: "product", risk: RISK_LOW, createdAt: "2026-10-01T00:00:00.000Z" }),
			item("Q-wait", { kind: "only-you", urgent: false }),
		].map(state);
		expect(ids(ranked(items))).toEqual(["Q-you1", "Q-new1", "Q-blk1", "Q-low1", "Q-old1", "Q-wait"]);
	});
	test("never downgrades: adding any declaration to any item never moves it later, nor makes it less urgent", () => {
		const base = [
			item("Q-a1", { kind: "only-you", createdAt: "2026-11-03T00:00:00.000Z" }),
			item("Q-b1", { kind: "product", blocks: "blocks 2" }),
			item("Q-c1", { kind: "ruling", urgent: false }),
			item("Q-d1", { kind: "product", tag: "Approval" }),
			item("Q-e1", { kind: "ruling" }),
		];
		const decls = [
			RISK_LOW,
			FLAGGED,
			declaration({ blast: "high", deps: "high" }),
			declaration({ deps: "high" }),
			declaration({ evidence: "medium" }),
		];
		for (const [k, target] of base.entries())
			for (const risk of decls) {
				const without = ranked(base.map(state));
				const withRisk = ranked(base.map((q, j) => state(j === k ? { ...q, risk } : q)));
				const at = (xs: QuestionState[]) => ids(xs).indexOf(target.id);
				expect([target.id, risk.undo.level, at(withRisk) <= at(without)]).toEqual([target.id, risk.undo.level, true]);
				expect(isUrgent({ ...target, risk }) || !isUrgent(target)).toBe(true);
				// every other item keeps its order relative to the rest
				const others = (xs: QuestionState[]) => ids(xs).filter((x) => x !== target.id);
				expect(others(withRisk)).toEqual(others(without));
			}
	});
});

describe("never reroutes, never takes the item off the owner's queue", () => {
	test("an answer goes where it would without the declaration, for every option and note", () => {
		const q = item("Q-rt1", {
			threadId: "th-1",
			options: [{ label: "Go", route: "thread", relay: "Carry on." }, { label: "Hold" }],
		});
		const answers: Answer[] = [
			{ choice: 0, label: "Go", by: "page", t: "t", deliveryId: "d" },
			{ choice: 1, label: "Hold", by: "page", t: "t", deliveryId: "d" },
			{ choice: 0, label: "Go", note: "careful", by: "page", t: "t", deliveryId: "d" },
		];
		for (const risk of [FLAGGED, RISK_LOW, declaration({ sensitivity: "high", undo: "high" })])
			for (const a of answers) expect(answerRoute({ ...q, risk }, a)).toEqual(answerRoute(q, a));
	});
	test("a flagged item stays on the owner's Waiting list, and is never answered in a batch: it is answered on its own", () => {
		for (const kind of ["only-you", "product", "ruling"] as const) {
			const q = state(item("Q-st1", { kind, risk: FLAGGED, recommended: 0 }));
			expect(ids(splitQueue(ranked([q])).items)).toEqual(["Q-st1"]);
			expect(batchable(q)).toBe(false);
		}
		// An unflagged declaration batches exactly as no declaration does.
		for (const kind of ["product", "ruling"] as const) {
			const plain = state(item("Q-st2", { kind, recommended: 0 }));
			expect(batchable(state(item("Q-st2", { kind, recommended: 0, risk: RISK_LOW })))).toBe(batchable(plain));
		}
	});
	test("risk stays in filing, ranking and display, with native assessments built at the card boundary", () => {
		const root = join(import.meta.dir, "../..");
		const importers = (pattern: RegExp) =>
			sources(root)
				.map((f) => relative(root, f))
				.filter((f) => !f.startsWith("risk/") && pattern.test(readFileSync(join(root, f), "utf8")))
				.sort();
		expect(importers(/from "[^"]*\/risk\/(?!command\.ts")[^"]*"/)).toEqual(
			[
				"core/items/questions-wake.ts",
				"core/items/questions.ts",
				"core/items/risk.ts",
				"core/steward/brief.ts",
				"web/app-batch.ts",
				"web/app-ctx.ts",
			].sort(),
		);
		expect(importers(/from "[^"]*\/risk\/command\.ts"/)).toEqual([
			"adapters/t3/projection.ts",
			"adapters/t3/wait-cards.ts",
			"core/adapter/adapter-waiting.ts",
			"core/items/card-hold.ts",
			"web/app-ctx.ts",
		]);
		expect(importers(/from "[^"]*items\/risk\.ts"|from "\.\/risk\.ts"/)).toEqual(["ask-parse.ts"]);
		expect(readFileSync(join(root, "core/steward/brief.ts"), "utf8")).toContain(
			'import { riskLegend } from "../../risk/index.ts";',
		);
	});
});

describe("there is no overall risk score anywhere", () => {
	test("no score, total or overall level in the code or the page's scripts", () => {
		const root = join(import.meta.dir, "../..");
		const files = [...sources(root), join(root, "web/static/app.js"), join(root, "web/static/inline.js")];
		const named = /\b(risk_?score|overall_?risk|risk_?total|total_?risk|overall_?(?:level|score))\b/i;
		const hits = files.filter((f) => named.test(readFileSync(f, "utf8"))).map((f) => relative(root, f));
		expect(hits).toEqual([]);
	});
	test("the stored row holds exactly the seven dimensions, each a level and a line", () => {
		const store = queue(item("Q-row1", { tag: "Approval", risk: FLAGGED }));
		const row = store.items.get("queue", "Q-row1")!;
		const risk = row.payload.risk as Record<string, Record<string, unknown>>;
		expect(Object.keys(risk)).toEqual([...RISK_DIMENSIONS]);
		for (const d of RISK_DIMENSIONS) expect(Object.keys(risk[d]!).sort()).toEqual(["level", "why"]);
		expect(Object.keys(row.payload).filter((k) => /risk|score/i.test(k))).toEqual(["risk"]);
	});
});

/** Every non-test TypeScript source under `dir`. */
function sources(dir: string): string[] {
	return readdirSync(dir).flatMap((n) => {
		const p = join(dir, n);
		if (statSync(p).isDirectory()) return n === "testing" || n === "node_modules" ? [] : sources(p);
		return p.endsWith(".ts") && !p.endsWith(".test.ts") ? [p] : [];
	});
}
