/**
 * The full queue page's keyboard (static/app.js): Enter answers the item and, on /rulings, confirms the ruling, but never while a control that
 * Enter or Space activates on its own (a button, a link, a select, a summary, an element with such a role) has focus: that key is the control's.
 * The letter and digit shortcuts keep working with a button focused. Run against stand-ins for the page's document, as the inline view's tests do.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const JS = readFileSync(new URL("./static/app.js", import.meta.url), "utf8");

/** A focused element: its tag, and its `role` and `type` when it has them. */
const focus = (tagName: string, o: { role?: string; type?: string } = {}) => ({
	tagName,
	type: o.type ?? "",
	getAttribute: (k: string) => (k === "role" ? (o.role ?? null) : null),
	blur() {},
});

/** The page at `pathname` with one open item (and one unconfirmed ruling): returns its keydown, its focus, and every POST it makes. */
async function page(pathname: string) {
	const posts: string[] = [];
	let keydown: (ev: any) => void = () => {};
	const app: any = { innerHTML: "", className: "", addEventListener() {} };
	const document: any = {
		getElementById: (id: string) =>
			id === "app" ? app : { textContent: "", className: "", hidden: false, focus() {} },
		addEventListener: (t: string, f: (ev: any) => void) => {
			if (t === "keydown") keydown = f;
		},
		querySelector: () => null,
		activeElement: null,
	};
	const item = {
		id: "Q-keys1",
		kind: "product",
		title: "Which?",
		options: [{ label: "A" }, { label: "B" }],
		recommended: 0,
		status: "open",
		createdAt: new Date().toISOString(),
		thread: "t",
		server: "s",
		context: "",
	};
	const ruling = { id: "R-1", text: "Always A", status: "proposed", confirmed: false, kind: "product" };
	const fetch = async (path: string, init?: { method?: string }) => {
		if (init?.method === "POST") posts.push(path);
		return { ok: true, status: 200, json: async () => ({ items: [item], rulings: [ruling], ok: true }) };
	};
	const noop = () => {};
	new Function(
		"document",
		"window",
		"location",
		"history",
		"matchMedia",
		"fetch",
		"setTimeout",
		"clearTimeout",
		"setInterval",
		JS,
	)(
		document,
		{ addEventListener: noop },
		{ pathname },
		{ replaceState: noop, pushState: noop },
		() => ({ matches: false }),
		fetch,
		() => 0,
		noop,
		() => 0,
	);
	await new Promise((r) => setTimeout(r, 10));
	/** Presses `key` with `focused` (or nothing) focused: whether the page took the key (preventDefault), and the POSTs it made. */
	const press = async (key: string, focused: unknown = null, o: { shiftKey?: boolean } = {}) => {
		document.activeElement = focused;
		let taken = false;
		keydown({ key, shiftKey: o.shiftKey ?? false, preventDefault: () => (taken = true) });
		await new Promise((r) => setTimeout(r, 10));
		return { taken, posts: posts.splice(0) };
	};
	return { press, app };
}

const CONTROLS: [string, ReturnType<typeof focus>][] = [
	["a button", focus("BUTTON")],
	["a link", focus("A")],
	["a select", focus("SELECT")],
	["a summary", focus("SUMMARY")],
	["a div with role=button", focus("DIV", { role: "button" })],
	["a span with role=link", focus("SPAN", { role: "link" })],
	["a tab", focus("DIV", { role: "tab" })],
];

describe("Enter and Space on a focused control are the control's, never the page's", () => {
	test.each(CONTROLS)("on the queue, Enter on %s answers nothing and is not cancelled", async (_what, el) => {
		const { press } = await page("/");
		expect(await press("Enter", el)).toEqual({ taken: false, posts: [] });
		expect(await press("Enter", el, { shiftKey: true })).toEqual({ taken: false, posts: [] });
		expect(await press(" ", el)).toEqual({ taken: false, posts: [] });
	});
	test.each(CONTROLS)("on /rulings, Enter on %s confirms nothing and is not cancelled", async (_what, el) => {
		const { press } = await page("/rulings");
		expect(await press("Enter", el)).toEqual({ taken: false, posts: [] });
	});
	test("with nothing focused, or a radio option, Enter still answers; on /rulings it still confirms", async () => {
		const q = await page("/");
		expect(await q.press("Enter")).toEqual({ taken: true, posts: ["/api/items/Q-keys1/answer"] });
		const q2 = await page("/");
		const radio = focus("INPUT", { type: "radio" });
		expect(await q2.press("Enter", radio)).toEqual({ taken: true, posts: ["/api/items/Q-keys1/answer"] });
		const r = await page("/rulings");
		const pressed = await r.press("Enter");
		expect(pressed.taken).toBe(true);
		expect(pressed.posts).toHaveLength(1);
	});
	test("the letter and digit shortcuts still work with a button focused", async () => {
		const { press, app } = await page("/");
		expect((await press("2", focus("BUTTON"))).taken).toBe(true);
		expect(app.innerHTML).toMatch(/value="1"[^>]*checked/);
		expect((await press("s", focus("BUTTON"))).taken).toBe(true);
		expect((await press("j", focus("A"))).taken).toBe(true);
		expect((await press("h", focus("BUTTON"))).taken).toBe(true);
	});
});
