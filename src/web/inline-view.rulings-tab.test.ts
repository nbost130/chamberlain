/**
 * The Rulings tab of the Decisions view: proposals first, each with a button that opens it on the full page, where the principal confirms it. The view
 * itself can put nothing in force. That button is the one link in the view that needs a signed-in browser (inline-links.test.ts holds the rest).
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type El, run, settle } from "../testing/inline-dom.ts";

const ORIGIN = "http://127.0.0.1:3794";
const ruling = (id: string, status: string, over: object = {}) => ({
	id,
	status,
	confirmed: status === "in-force",
	scope: "steward",
	date: "2026-12-22",
	source: "card",
	words: `words of ${id}`,
	decides: `decision of ${id}`,
	...over,
});

async function rulingsTab(rulings: unknown[]) {
	const calls: { method: string; path: string; body?: unknown }[] = [];
	const dq = run(() => ({ items: [] }), {
		src: `${ORIGIN}/inline.js?view=decisions&k=view-secret`,
		rulings: () => ({ rulings }),
		calls,
	});
	await settle();
	const tab = dq.all((e: El) => e.tag === "button" && e.textContent.startsWith("Rulings"))[0]!;
	for (const fn of tab.listeners.click ?? []) await fn();
	await settle();
	return { dq, calls };
}

test("proposals come first with their words and a button to the full page; the view posts nothing and the link carries no key", async () => {
	const { dq, calls } = await rulingsTab([ruling("R1", "in-force"), ruling("R2", "proposed"), ruling("R3", "retired")]);
	const text = dq.textContent;
	expect(text).toContain("Waiting for you (1)");
	expect(text).toContain("In force (1)");
	expect(text.indexOf("decision of R2")).toBeLessThan(text.indexOf("decision of R1"));
	expect(text).toContain("words of R2");
	expect(text).not.toContain("decision of R3");
	expect(text).toContain("in a browser signed in to the queue");
	expect(dq.all((e: El) => e.tag === "a").map((a) => a.href)).toEqual([`${ORIGIN}/rulings#R2`]);
	expect(calls.filter((c) => c.method === "POST")).toEqual([]);
});

test("with nothing proposed there is no waiting section and no link", async () => {
	const { dq } = await rulingsTab([ruling("R1", "in-force")]);
	expect(dq.textContent).not.toContain("Waiting for you");
	expect(dq.textContent).toContain("decision of R1");
	expect(dq.all((e: El) => e.tag === "a")).toEqual([]);
});

/** The full page's script, opened at `/rulings` with this fragment: the html it draws and the address it leaves. */
async function fullPage(
	hash: string,
	rulings = [ruling("R1", "in-force"), ruling("R2", "proposed"), ruling("R3", "proposed")],
) {
	const listeners: Record<string, ((ev: unknown) => unknown)[]> = {};
	let html = "";
	let area = {
		id: "rw",
		value: "",
		selectionStart: 0,
		selectionEnd: 0,
		focus() {
			document.activeElement = area;
		},
	};
	let retire = { id: "rretire", hidden: true, textContent: "" };
	const toast = { textContent: "", className: "", hidden: true };
	let narrow = {
		id: "rnarrow",
		hidden: true,
		textContent: "",
		querySelector() {
			return narrow;
		},
	};
	const app = {
		get innerHTML() {
			return html;
		},
		set innerHTML(next: string) {
			html = next;
			area = {
				id: "rw",
				value: "",
				selectionStart: 0,
				selectionEnd: 0,
				focus() {
					document.activeElement = area;
				},
			};
			retire = { id: "rretire", hidden: /id="rretire"[^>]*\shidden/.test(next), textContent: "" };
			narrow = {
				id: "rnarrow",
				hidden: /id="rnarrow"[^>]*\shidden/.test(next),
				textContent: "",
				querySelector() {
					return narrow;
				},
			};
		},
		className: "",
		addEventListener(type: string, fn: (ev: unknown) => unknown) {
			listeners[type] = [...(listeners[type] ?? []), fn];
		},
	};
	const replaced: string[] = [];
	const document = {
		getElementById: (id: string) =>
			id === "app"
				? app
				: id === "rw"
					? area
					: id === "rretire"
						? retire
						: id === "rnarrow"
							? narrow
							: id === "toast"
								? toast
								: { textContent: "", className: "", hidden: false },
		addEventListener() {},
		querySelector: () => null,
		activeElement: null as unknown,
	};
	const calls: { path: string; body?: unknown }[] = [];
	const globals = {
		document,
		window: { addEventListener() {} },
		location: { pathname: "/rulings", hash },
		history: { replaceState: (_s: unknown, _t: string, path: string) => replaced.push(path) },
		matchMedia: () => ({ matches: false }),
		fetch: async (url: string, init?: { method?: string; body?: string }) => {
			if (init?.method === "POST")
				calls.push({ path: String(url), body: init.body ? JSON.parse(init.body) : undefined });
			return { ok: true, status: 200, json: async () => ({ rulings }) };
		},
	};
	const js = readFileSync(new URL("./static/app.js", import.meta.url), "utf8");
	new Function(...Object.keys(globals), js)(...Object.values(globals));
	await settle();
	const fire = async (type: string, target: Record<string, unknown>) => {
		for (const fn of listeners[type] ?? []) await fn({ target, preventDefault() {} });
		await settle();
	};
	return {
		html: () => app.innerHTML,
		replaced,
		fire,
		calls,
		textarea: () => area,
		active: () => document.activeElement,
		retireBtn: () => retire,
		narrow: () => narrow,
		toast: () => toast,
	};
}

test("the full page opened from that button selects the ruling among the proposals; an unknown one leaves the page as it was", async () => {
	const linked = await fullPage("#R2");
	expect(linked.html()).toContain("PROPOSED, NOT IN FORCE · R2");
	expect(linked.html()).toContain('data-ract="confirm"');
	expect(linked.html()).not.toContain("decision of R1");
	expect(linked.replaced).toEqual(["/rulings"]);
	const unknown = await fullPage("#R99");
	expect(unknown.html()).toContain("decision of R1");
	const plain = await fullPage("");
	expect(plain.html()).toContain("PROPOSED, NOT IN FORCE · R3");
	expect(plain.replaced).toEqual([]);
});

test("a wider proposal names the narrower copies and what supersedes will retire, with Confirm and retire (#185)", async () => {
	const page = await fullPage("#R2", [
		ruling("R1", "in-force", { words: "Approve", decides: "Lead with a photo", expires: "2027-01-01" }),
		ruling("R2", "proposed", {
			words: "Approve",
			decides: "Lead with a photo",
			scope: "everywhere",
			expires: "2027-01-01",
			supersedes: ["R4"],
			narrower: [{ id: "R1", scope: "steward", expires: "2027-01-01" }],
			willRetire: [{ id: "R4", scope: "steward", until: "launch" }],
		}),
		ruling("R4", "in-force", { words: "Old", decides: "Old rule", until: "launch" }),
	]);
	expect(page.html()).toContain("Narrower copies still in force: R1 (Steward only, expires 2027-01-01)");
	expect(page.html()).toContain("Confirming retires: R4 (Steward only, until launch)");
	expect(page.html()).toContain('data-ract="confirm-retire"');
	expect(page.html()).toContain("Confirm and retire R1");
	expect(page.html()).toContain('data-ract="confirm"');
});

test("changing the draft scope to match the displayed copy hides Confirm and retire (#185)", async () => {
	const page = await fullPage("#R2", [
		ruling("R1", "in-force", { words: "Approve", decides: "Lead with a photo" }),
		ruling("R2", "proposed", {
			words: "Approve",
			decides: "Lead with a photo",
			scope: "everywhere",
			narrower: [{ id: "R1", scope: "steward" }],
		}),
	]);
	expect(page.html()).toContain("Confirm and retire R1");
	await page.fire("change", { id: "rscope", value: "steward" });
	expect(page.retireBtn().hidden).toBe(true);
	expect(page.narrow().hidden).toBe(true);
	await page.fire("click", {
		closest: (sel: string) => (sel.includes("data-ract") ? { dataset: { ract: "confirm-retire" } } : null),
	});
	expect(page.calls.filter((c) => c.path.includes("/confirm"))).toEqual([]);
});

test("editing wording keeps focus and caret across consecutive keystrokes (#185)", async () => {
	const page = await fullPage("#R2", [
		ruling("R1", "in-force", { words: "Approve", decides: "Lead with a photo" }),
		ruling("R2", "proposed", {
			words: "Approve",
			decides: "Lead with a photo",
			scope: "everywhere",
			narrower: [{ id: "R1", scope: "steward" }],
		}),
	]);
	const first = page.textarea();
	first.focus();
	first.selectionStart = 4;
	first.selectionEnd = 4;
	first.value = "Lead with a phot";
	await page.fire("input", first);
	expect(page.textarea()).toBe(first);
	expect(page.active()).toBe(first);
	expect(first.selectionStart).toBe(4);
	first.value = "Lead with a pho";
	await page.fire("input", first);
	expect(page.textarea()).toBe(first);
	expect(page.active()).toBe(first);
	expect(first.selectionStart).toBe(4);
	expect(page.retireBtn().hidden).toBe(true);
	expect(page.narrow().hidden).toBe(true);
});

test("confirm and retire toast names the retired ids, never [object Object] (#185)", async () => {
	const page = await fullPage("#R2", [
		ruling("R1", "in-force", { words: "Approve", decides: "Lead with a photo" }),
		ruling("R2", "proposed", {
			words: "Approve",
			decides: "Lead with a photo",
			scope: "everywhere",
			expires: "2027-01-01",
			until: "launch",
			untilClosed: "acme/site#12",
			narrower: [{ id: "R1", scope: "steward" }],
		}),
	]);
	await page.fire("click", {
		closest: (sel: string) => (sel.includes("data-ract") ? { dataset: { ract: "confirm-retire" } } : null),
	});
	expect(page.calls.find((c) => c.path.includes("/confirm"))?.body).toMatchObject({
		expectedScope: "everywhere",
		expectedExpires: "2027-01-01",
		expectedUntil: "launch",
		expectedUntilClosed: "acme/site#12",
	});
	expect(page.toast().textContent).toBe("R2 confirmed and in force; R1 retired.");
	expect(page.toast().textContent).not.toContain("[object Object]");
});
