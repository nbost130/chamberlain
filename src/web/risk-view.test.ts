/**
 * The risk radar and the tradeoff table (#177), on the full queue page and the inline Decisions view: seven dots in their level's colour, a
 * tap or focus that reads a dot, the table under the options with the recommended option marked, and the server's view, which carries the
 * radar's words and never a score, and never a secret's declaration.
 */
import { describe, expect, test } from "bun:test";
import type { QuestionState } from "../core/items/questions.ts";
import { riskView } from "../risk/index.ts";
import { item } from "../testing/core-questions-fixtures.ts";
import { type El, run, settle } from "../testing/inline-dom.ts";
import { declaration } from "../testing/risk-fixtures.ts";
import { webPage } from "../testing/web-parity-fixtures.ts";
import { type AppDeps, view } from "./app-ctx.ts";

const DECL = declaration({ undo: "high", blast: "medium" });
const q = {
	...item("Q-rsk1", {
		tag: "Approval",
		risk: DECL,
		recommended: 1,
		options: [
			{ label: "Ship now", tradeoffs: { speed: "high", reversibility: "low" } },
			{ label: "Ship behind a flag", tradeoffs: { speed: "medium", reversibility: "high" } },
		],
	}),
	status: "open" as const,
	delivered: false,
};
const shown = { ...q, riskView: riskView(DECL) };

describe("the server's view of an item", () => {
	test("carries the radar's axes, the flag and the chip; no score", () => {
		const v = view({} as AppDeps, q as QuestionState) as Record<string, unknown>;
		expect(v.riskView).toEqual(riskView(DECL));
		expect(Object.keys(v).filter((k) => /score|total|overall/i.test(k))).toEqual([]);
	});
	test("a secret never carries one out, whatever was stored", () => {
		const v = view({} as AppDeps, { ...q, secret: true } as QuestionState) as Record<string, unknown>;
		expect(v).not.toHaveProperty("riskView");
		expect(v).not.toHaveProperty("risk");
	});
	test("an item with no declaration gets no radar", () => {
		expect(view({} as AppDeps, { ...q, risk: undefined } as QuestionState)).not.toHaveProperty("riskView");
	});
});

describe("the full queue page", () => {
	test("the chip on the row and the crumbs, seven dots in their level's class, the note, and the table under the options", async () => {
		const html = await webPage({ items: [shown] }, "/item/Q-rsk1");
		expect(html.match(/class="t-risk"/g)?.length).toBeGreaterThanOrEqual(2);
		expect(html).toContain("Risk: Undo");
		const dots = [...html.matchAll(/<g class="rdot lv-(\w+)"[^>]*data-risk-dim="(\w+)"/g)].map((m) => [m[2], m[1]]);
		expect(dots).toEqual([
			["blast", "medium"],
			["behavior", "low"],
			["undo", "high"],
			["evidence", "low"],
			["sensitivity", "low"],
			["novelty", "low"],
			["deps", "low"],
		]);
		expect(html).toContain('class="risk-note"');
		const table = html.slice(html.indexOf('class="ttable"'));
		expect(html.indexOf('class="ttable"')).toBeGreaterThan(html.indexOf("YOUR ANSWER"));
		expect([...table.matchAll(/<th scope="col">([^<]*)<\/th>/g)].map((m) => m[1])).toEqual([
			"Option",
			"speed",
			"reversibility",
		]);
		expect(table).toMatch(
			/<tr class="rec-row"><th scope="row">Ship behind a flag<span class="rec">RECOMMENDED<\/span>/,
		);
	});
	test("no declaration and no tradeoffs: no radar, no table", async () => {
		const html = await webPage(
			{ items: [{ ...shown, riskView: undefined, options: [{ label: "A" }, { label: "B" }] }] },
			"/item/Q-rsk1",
		);
		expect(html).not.toContain("radar");
		expect(html).not.toContain("ttable");
	});
});

describe("the inline Decisions view", () => {
	const dqOf = async () => {
		const dq = run(() => ({ items: [shown] }), { src: "http://queue.test/inline.js?view=decisions&k=k" });
		await settle();
		return dq;
	};
	test("the chip, seven dots, the list of every line, and the table under the options", async () => {
		const dq = await dqOf();
		expect(dq.all((e) => e.className === "dq-risk-chip").map((e) => e.textContent)).toEqual(["Risk: Undo"]);
		const dots = dq.all((e) => (e.attrs.class ?? "").startsWith("rdot "));
		expect(dots.map((d) => d.attrs.class)).toEqual([
			"rdot lv-medium",
			"rdot lv-low",
			"rdot lv-high",
			"rdot lv-low",
			"rdot lv-low",
			"rdot lv-low",
			"rdot lv-low",
		]);
		expect(dots.every((d) => d.attrs.tabindex === "0" && d.attrs.role === "button")).toBe(true);
		const list = dq.all((e) => e.className === "dq-risk-list")[0]!;
		expect(list.textContent).toContain("undo is high for this change");
		const rows = dq.all((e) => e.tag === "tr").map((r) => r.children.map((c: El) => c.textContent));
		expect(rows).toEqual([
			["Option", "speed", "reversibility"],
			["Ship now", "●●● high", "●○○ low"],
			["Ship behind a flagRecommended", "●●○ medium", "●●● high"],
		]);
	});
	test("a tap on a dot, or its focus, reads the dimension, its level words and the why into the note", async () => {
		const dq = await dqOf();
		const dots = dq.all((e) => (e.attrs.class ?? "").startsWith("rdot "));
		const note = dq.all((e) => e.className === "dq-risk-note")[0]!;
		expect(note.textContent).toBe("Tap a dot to read it.");
		await dots[2]!.listeners.click![0]!();
		expect(note.textContent).toBe(
			"Undo: high (data rewritten, released, or sent outside). undo is high for this change",
		);
		await dots[0]!.listeners.focus![0]!();
		expect(note.textContent).toBe("Blast radius: medium (a few areas). blast is medium for this change");
		expect(dots[0]!.className).toContain("on");
	});
});

describe("a flagged item that arrives on a refresh", () => {
	test("takes its ranked place above the cards already showing, not the bottom of the list", async () => {
		const plain = (id: string) => ({ ...q, id, title: `Plain ${id}`, risk: undefined, riskView: undefined });
		let items: unknown[] = [plain("Q-p1"), plain("Q-p2")];
		const dq = run(() => ({ items }), { src: "http://queue.test/inline.js?view=decisions&k=k" });
		await settle();
		items = [{ ...shown, id: "Q-new", title: "Flagged arrival" }, ...items];
		for (const fn of dq.all((e) => e.tag === "button" && e.textContent === "Refresh")[0]!.listeners.click ?? [])
			await fn();
		await settle();
		const titles = dq
			.all((e) => e.className === "dq-card")
			.map((c) => ["Flagged arrival", "Plain Q-p1", "Plain Q-p2"].find((t) => c.textContent.includes(t)));
		expect(titles).toEqual(["Flagged arrival", "Plain Q-p1", "Plain Q-p2"]);
	});
});

describe("a declaration revised while its card is showing", () => {
	test("is redrawn on refresh with the new one, and nothing of the old", async () => {
		const next = declaration({ deps: "high" });
		let items: unknown[] = [shown];
		const dq = run(() => ({ items }), { src: "http://queue.test/inline.js?view=decisions&k=k" });
		await settle();
		items = [{ ...shown, risk: next, riskView: riskView(next) }];
		for (const fn of dq.all((e) => e.tag === "button" && e.textContent === "Refresh")[0]!.listeners.click ?? [])
			await fn();
		await settle();
		const lists = dq.all((e) => e.className === "dq-risk-list");
		expect(lists).toHaveLength(1);
		expect(lists[0]!.textContent).toContain("deps is high for this change");
		expect(lists[0]!.textContent).not.toContain("undo is high for this change");
		expect(dq.all((e) => e.className === "dq-card")).toHaveLength(1);
	});
});

describe("the recommendation beside the radar (#177)", () => {
	const rec = {
		...shown,
		recommendation: { action: "modify", why: "Sound, but sign-ins change", modify: "Ship it behind a flag" },
	};
	test("the full page shows the action, what to change and why, inside the risk block", async () => {
		const html = await webPage({ items: [rec] }, "/item/Q-rsk1");
		const block = html.slice(html.indexOf('class="risk'), html.indexOf("risk-list"));
		expect(block).toContain('class="risk-rec rec-modify"');
		expect(block).toContain("<b>Modify</b>");
		expect(block).toContain("Change: Ship it behind a flag");
		expect(block).toContain("Sound, but sign-ins change");
	});
	test("the inline view shows the same, inside its risk block", async () => {
		const dq = run(() => ({ items: [rec] }), { src: "http://queue.test/inline.js?view=decisions&k=k" });
		await settle();
		const box =
			dq.all((e) => e.className.startsWith("dq-risk "))[0] ?? dq.all((e) => e.className === "dq-risk flagged")[0]!;
		expect(box.all((e) => e.className === "dq-rec rec-modify")[0]!.textContent).toBe(
			"RECOMMENDATIONModifyChange: Ship it behind a flagSound, but sign-ins change",
		);
	});
	test("a secret never carries one out", () => {
		const v = view({} as AppDeps, { ...rec, secret: true } as QuestionState) as Record<string, unknown>;
		expect(v).not.toHaveProperty("recommendation");
	});
});
