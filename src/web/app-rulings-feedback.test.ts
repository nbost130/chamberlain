/**
 * Feedback and rewording requests on proposed rulings through the web API (/api/rulings/<id>/feedback), the full rulings page
 * (static/app.js) and the inline Decisions view's Rulings tab (static/inline.js).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { addInForce, propose, readRulings } from "../core/ops/rulings.ts";
import { retireRuling } from "../core/ops/rulings-change.ts";
import { rewordProposal } from "../core/ops/rulings-feedback.ts";
import { type El, run, settle } from "../testing/inline-dom.ts";
import { useWebAppPathsFixtures } from "../testing/web-app-paths-fixtures.ts";

const { setup, read } = useWebAppPathsFixtures();
const NOW = Date.parse("2026-12-28T12:00:00Z");
const clock = () => NOW;

describe("POST /api/rulings/<id>/feedback", () => {
	test("queues a ruling_feedback wake, records pendingFeedback in GET /api/rulings, and clears once reworded", async () => {
		const s = setup({ now: clock });
		const p = propose(s.real, { words: "Yes, with fewer repeats", decides: "Long wording" }, clock);

		const res = await read(
			await s.post(`/api/rulings/${p.id}/feedback`, {
				note: "Drop R193 mention and make it one sentence.",
				decides: "Half-edited wording",
			}),
		);
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ ok: true, wake: "queued", ruling: { id: p.id, status: "proposed" } });
		expect(s.real.wakes.held()).toHaveLength(1);
		expect(s.real.wakes.held()[0]!.kind).toBe("ruling_feedback");
		expect(s.real.wakes.held()[0]!.message).toContain("Drop R193 mention and make it one sentence.");
		expect(s.real.wakes.held()[0]!.message).toContain("draft wording in box: Half-edited wording");

		const listed = (await read(await s.get("/api/rulings"))).body as {
			rulings: { id: string; pendingFeedback?: { t: string; note: string } }[];
		};
		expect(listed.rulings.find((r) => r.id === p.id)?.pendingFeedback).toEqual({
			t: new Date(NOW).toISOString(),
			note: "Drop R193 mention and make it one sentence.",
		});

		rewordProposal(s.real, p.id, "Short one-sentence wording", () => NOW + 5000);
		const after = (await read(await s.get("/api/rulings"))).body as {
			rulings: { id: string; decides: string; pendingFeedback?: { t: string; note: string } }[];
		};
		expect(after.rulings.find((r) => r.id === p.id)).toMatchObject({
			decides: "Short one-sentence wording",
		});
		expect(after.rulings.find((r) => r.id === p.id)?.pendingFeedback).toBeUndefined();
	});

	test("refuses blank or non-text note (400), missing ruling (400), and in-force or retired rulings (409)", async () => {
		const s = setup({ now: clock });
		const prop = propose(s.real, { words: "w1", decides: "d1" }, clock);
		const live = addInForce(s.real, { words: "w2", decides: "d2", source: "chat", how: "stated" }, clock);
		const ret = propose(s.real, { words: "w3", decides: "d3" }, clock);
		retireRuling(s.real, ret.id, { how: "retired" }, clock);

		expect((await read(await s.post(`/api/rulings/${prop.id}/feedback`, {}))).status).toBe(400);
		expect((await read(await s.post(`/api/rulings/${prop.id}/feedback`, { note: "   " }))).status).toBe(400);
		expect((await read(await s.post("/api/rulings/R999/feedback", { note: "fix" }))).status).toBe(400);
		expect((await read(await s.post(`/api/rulings/${live.id}/feedback`, { note: "fix" }))).status).toBe(409);
		expect((await read(await s.post(`/api/rulings/${ret.id}/feedback`, { note: "fix" }))).status).toBe(409);
		expect(s.real.wakes.held()).toHaveLength(0);
		expect(readRulings(s.real)).toHaveLength(3);
	});
});

/** Runs the full rulings page (static/app.js) against stubbed browser globals to exercise the feedback UI. */
async function rulingsPage(initialRulings: Record<string, unknown>[]) {
	const listeners: Record<string, ((ev: unknown) => unknown)[]> = {};
	const docListeners: Record<string, ((ev: unknown) => unknown)[]> = {};
	let html = "";
	const focusCalls: string[] = [];
	const toast = { textContent: "", className: "", hidden: true };
	const app = {
		get innerHTML() {
			return html;
		},
		set innerHTML(next: string) {
			html = next;
		},
		className: "",
		addEventListener(type: string, fn: (ev: unknown) => unknown) {
			listeners[type] = [...(listeners[type] ?? []), fn];
		},
		querySelector: () => null,
	};
	const elOf = (id: string) => ({
		id,
		tagName: "TEXTAREA",
		type: "",
		value: "",
		focus() {
			focusCalls.push(id);
			document.activeElement = this;
		},
		blur() {
			document.activeElement = null;
		},
	});
	const document = {
		getElementById: (id: string) =>
			id === "app" ? app : id === "toast" ? toast : id === "rfeedback" || id === "rw" ? elOf(id) : null,
		addEventListener(type: string, fn: (ev: unknown) => unknown) {
			docListeners[type] = [...(docListeners[type] ?? []), fn];
		},
		querySelector: () => null,
		activeElement: null as unknown,
	};
	let rulings = initialRulings;
	const posts: { path: string; body: Record<string, unknown> }[] = [];
	const globals = {
		document,
		window: { addEventListener() {} },
		location: { pathname: "/rulings", hash: "" },
		history: { replaceState() {}, pushState() {} },
		matchMedia: () => ({ matches: false }),
		fetch: async (url: string, init?: { method?: string; body?: string }) => {
			if (init?.method === "POST") {
				const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
				posts.push({ path: String(url), body });
				const id = String(url).split("/")[3];
				rulings = rulings.map((r) =>
					r.id === id ? { ...r, pendingFeedback: { t: new Date(NOW).toISOString(), note: String(body.note) } } : r,
				);
				return { ok: true, status: 200, json: async () => ({ ok: true }) };
			}
			return { ok: true, status: 200, json: async () => ({ rulings }) };
		},
	};
	const js = readFileSync(new URL("./static/app.js", import.meta.url), "utf8");
	new Function(...Object.keys(globals), js)(...Object.values(globals));
	await settle();
	const clickRact = async (ract: string) => {
		for (const fn of listeners.click ?? [])
			await fn({
				target: { closest: (sel: string) => (sel.includes("data-ract") ? { dataset: { ract } } : null) },
				preventDefault() {},
			});
		await settle();
	};
	const input = async (id: string, value: string) => {
		for (const fn of listeners.input ?? []) await fn({ target: { id, value } });
		await settle();
	};
	const keydown = async (ev: Record<string, unknown>) => {
		for (const fn of docListeners.keydown ?? []) await fn({ preventDefault() {}, ...ev });
		await settle();
	};
	return { html: () => app.innerHTML, posts, toast, focusCalls, clickRact, input, keydown, document };
}

describe("rulings page feedback UI", () => {
	const proposed = {
		id: "R196",
		status: "proposed",
		confirmed: false,
		scope: "steward",
		date: "2026-12-26",
		source: "card",
		words: "Yes, with fewer repeats",
		decides: "Original long wording",
	};
	const inForce = {
		id: "R10",
		status: "in-force",
		confirmed: true,
		scope: "steward",
		date: "2026-12-20",
		source: "chat",
		words: "Always test",
		decides: "Run tests before merge",
	};

	test("proposed ruling offers Ask for rewording, posts feedback, and shows waiting state; in-force does not", async () => {
		const p = await rulingsPage([proposed, inForce]);
		expect(p.html()).toContain('data-ract="feedback-open"');
		expect(p.html()).toContain("Ask for rewording");

		await p.clickRact("feedback-open");
		expect(p.html()).toContain('id="rfeedback"');
		expect(p.focusCalls).toContain("rfeedback");

		// Blank note refuses to POST and toasts guidance.
		await p.clickRact("feedback");
		expect(p.posts).toEqual([]);
		expect(p.toast.textContent).toBe("Write what should change before sending feedback.");

		await p.input("rfeedback", "Make it shorter and clearer.");
		await p.clickRact("feedback");
		expect(p.posts).toEqual([{ path: "/api/rulings/R196/feedback", body: { note: "Make it shorter and clearer." } }]);
		expect(p.toast.textContent).toBe("Feedback on R196 sent to the Steward.");
		expect(p.html()).toContain("Rewording requested · waiting for the Steward");
		expect(p.html()).toContain("Make it shorter and clearer.");
		expect(p.html()).toContain("rewording requested");
		expect(p.html()).toContain("Send more feedback");

		// In-force ruling never shows Ask for rewording.
		const p2 = await rulingsPage([inForce]);
		expect(p2.html()).not.toContain('data-ract="feedback-open"');
	});

	test("F opens feedback and Ctrl+Enter submits it", async () => {
		const p = await rulingsPage([proposed]);
		await p.keydown({ key: "f" });
		expect(p.html()).toContain('id="rfeedback"');
		await p.input("rfeedback", "Drop the date clause.");
		await p.keydown({ key: "Enter", ctrlKey: true });
		expect(p.posts).toEqual([{ path: "/api/rulings/R196/feedback", body: { note: "Drop the date clause." } }]);
	});

	test("inline Decisions view Rulings tab shows rewording requested when pendingFeedback is present", async () => {
		const dq = run(() => ({ items: [] }), {
			src: "http://127.0.0.1:3794/inline.js?view=decisions&k=view-secret",
			rulings: () => ({
				rulings: [{ ...proposed, pendingFeedback: { t: new Date(NOW).toISOString(), note: "tighten" } }],
			}),
		});
		await settle();
		const tab = dq.all((e: El) => e.tag === "button" && e.textContent.startsWith("Rulings"))[0]!;
		for (const fn of tab.listeners.click ?? []) await fn();
		await settle();
		expect(dq.textContent).toContain("R196 · rewording requested");
	});
});
