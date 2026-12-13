/**
 * #177 and #178 together, against the real handler: one approval carries a flagged risk declaration, its recommendation, tradeoff rows and a
 * proposed ruling scope. Each feature keeps its own rule on the shared item: the flag keeps it out of Accept all, the queue sends the radar,
 * the recommendation and the scope side by side, and a view-key save reaching everywhere is still only a proposal.
 */
import { describe, expect, test } from "bun:test";
import { askQuestion, getQuestion } from "../core/items/questions.ts";
import { readRulings } from "../core/ops/rulings.ts";
import { declaration } from "../testing/risk-fixtures.ts";
import { useWebViewKeyFixtures } from "../testing/web-view-key-fixtures.ts";

const { ORIGIN, setup, tok } = useWebViewKeyFixtures();

const REC = { action: "approve" as const, why: "Staging ran it twice; the migration rolls back" };
const both = {
	id: "Q-both",
	kind: "product" as const,
	tag: "Approval",
	title: "Merge the rulings scope PR?",
	context: "x",
	options: [
		{ label: "Merge", tradeoffs: { speed: "high" as const, safety: "medium" as const } },
		{ label: "Hold", tradeoffs: { speed: "low" as const, safety: "high" as const } },
	],
	recommended: 0,
	proposedRuling: "Merge reviewed rulings PRs at the cap",
	proposedScope: "everywhere" as const,
	risk: declaration({ undo: "high" }),
	recommendation: REC,
	thread: "t",
	server: "main",
	createdAt: "2026-11-09T10:00:00.000Z",
};

describe("an approval carrying risk, a recommendation and a proposed scope", () => {
	test("the queue sends the radar, the recommendation, the tradeoffs and the scope on the one item", async () => {
		const s = setup();
		askQuestion(s.store, both);
		const r = await s.send("GET", "/api/queue", { ...tok(s.view), origin: ORIGIN });
		expect(r.status).toBe(200);
		const body = (await r.json()) as { items: Record<string, unknown>[] };
		const q = body.items.find((i) => i.id === "Q-both") as Record<string, any>;
		expect(q.riskView.flagged).toBe(true);
		expect(q.riskView.axes).toHaveLength(7);
		expect(q).not.toHaveProperty("riskView.score");
		expect(q.recommendation).toEqual(REC);
		expect(q.proposedScope).toBe("everywhere");
		expect(q.options[0].tradeoffs).toEqual({ speed: "high", safety: "medium" });
	});
	test("Accept all with the page key skips it as flagged, and answers nothing for it", async () => {
		const s = setup();
		askQuestion(s.store, both);
		const r = await s.send(
			"POST",
			"/api/accept-all",
			{ ...tok(s.page), origin: ORIGIN },
			{
				ids: ["Q-both"],
				rulings: { "Q-both": { scope: "everywhere" } },
			},
		);
		expect(r.status).toBe(200);
		expect(await r.json()).toEqual({
			answered: [],
			skipped: [{ id: "Q-both", why: "a flagged risk declaration: answer it on its own" }],
		});
		await s.app.idle();
		expect(getQuestion(s.store, "Q-both")).toMatchObject({ status: "open" });
		expect(readRulings(s.store)).toEqual([]);
	});
	test("answered on its own with the view key, its everywhere ruling is a proposal and the risk stays on the answered item", async () => {
		const s = setup();
		askQuestion(s.store, both);
		const body = { choice: 0, saveRuling: true, rulingScope: "everywhere" };
		const r = await s.send("POST", "/api/items/Q-both/answer", { ...tok(s.view), origin: ORIGIN }, body);
		expect(r.status).toBe(200);
		await s.app.idle();
		expect(getQuestion(s.store, "Q-both")).toMatchObject({ status: "answered", risk: both.risk, recommendation: REC });
		expect(readRulings(s.store).map((x) => [x.status, x.confirmed, x.scope, x.item])).toEqual([
			["proposed", false, "everywhere", "Q-both"],
		]);
	});
});
