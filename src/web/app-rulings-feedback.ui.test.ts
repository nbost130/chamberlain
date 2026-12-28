/**
 * UI tests for feedback and rewording requests on the full rulings page (static/app.js) and the inline
 * Decisions view's Rulings tab (static/inline.js).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type El, run, settle } from "../testing/inline-dom.ts";

const NOW = Date.parse("2026-12-28T12:00:00Z");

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

/** Runs the full rulings page (static/app.js) against stubbed browser globals to exercise the feedback UI. */
async function rulingsPage(initialRulings: Record<string, unknown>[], opts: { holdPost?: boolean } = {}) {
	const listeners: Record<string, ((ev: unknown) => unknown)[]> = {};
	const docListeners: Record<string, ((ev: unknown) => unknown)[]> = {};
	let html = "";
	const focusCalls: string[] = [];
	const toast = { textContent: "", className: "", hidden: true };
	let releasePost: (() => void) | undefined;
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
	const els: Record<string, { id: string; tagName: string; type: string; value: string; focus(): void; blur(): void }> =
		{};
	const elOf = (id: string) => {
		els[id] ??= {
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
		};
		return els[id];
	};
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
	const js = readFileSync(new URL("./static/app.js", import.meta.url), "utf8");
	new Function("document", "window", "location", "history", "matchMedia", "fetch", js)(
		document,
		{ addEventListener() {} },
		{ pathname: "/rulings", hash: "" },
		{ replaceState() {}, pushState() {} },
		() => ({ matches: false }),
		async (url: string, init?: { method?: string; body?: string }) => {
			if (init?.method === "POST") {
				const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
				posts.push({ path: String(url), body });
				if (opts.holdPost)
					await new Promise<void>((r) => {
						releasePost = r;
					});
				const id = String(url).split("/")[3];
				rulings = rulings.map((r) =>
					r.id === id ? { ...r, pendingFeedback: { t: new Date(NOW).toISOString(), note: String(body.note) } } : r,
				);
				return { ok: true, status: 200, json: async () => ({ ok: true }) };
			}
			return { ok: true, status: 200, json: async () => ({ rulings }) };
		},
	);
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
	const keydown = (ev: Record<string, unknown>) => {
		for (const fn of docListeners.keydown ?? []) fn({ preventDefault() {}, ...ev });
	};
	return {
		html: () => app.innerHTML,
		posts,
		toast,
		focusCalls,
		clickRact,
		input,
		keydown,
		document,
		releasePost: () => releasePost?.(),
	};
}

describe("rulings page feedback UI", () => {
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

	test("F opens feedback, Ctrl+Enter submits it, and busy lock blocks Enter Confirm while in flight", async () => {
		const p = await rulingsPage([proposed], { holdPost: true });
		p.keydown({ key: "f" });
		expect(p.html()).toContain('id="rfeedback"');
		await p.input("rfeedback", "Drop the date clause.");
		p.keydown({ key: "Enter", ctrlKey: true });
		// While feedback POST is pending, Confirm button is disabled and pressing Enter does NOT issue a Confirm POST.
		p.document.activeElement = null;
		expect(p.html()).toContain('data-ract="confirm" disabled');
		p.keydown({ key: "Enter" });
		expect(p.posts).toEqual([{ path: "/api/rulings/R196/feedback", body: { note: "Drop the date clause." } }]);
		p.releasePost();
		await settle();
	});

	test("expired proposal hides Confirm and Ask for rewording", async () => {
		const p = await rulingsPage([{ ...proposed, expired: true, expires: "2026-12-01" }]);
		expect(p.html()).not.toContain('data-ract="feedback-open"');
		expect(p.html()).not.toContain('data-ract="confirm"');
		expect(p.html()).toContain("EXPIRED, NOT IN FORCE");
	});

	test("inline Decisions view Rulings tab shows rewording requested when pendingFeedback is present", async () => {
		const dq = run(() => ({ items: [] }), {
			src: "http://127.0.0.1:3794/inline.js?view=decisions&k=view-secret",
			rulings: () => ({
				rulings: [{ ...proposed, pendingFeedback: { t: new Date(NOW).toISOString() } }],
			}),
		});
		await settle();
		const tab = dq.all((e: El) => e.tag === "button" && e.textContent.startsWith("Rulings"))[0]!;
		for (const fn of tab.listeners.click ?? []) await fn();
		await settle();
		expect(dq.textContent).toContain("R196 · rewording requested");
	});
});
