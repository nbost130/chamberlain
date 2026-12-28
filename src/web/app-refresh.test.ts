/**
 * The full queue page (static/app.js) stays current: it reads the queue again when it comes back into view (`visibilitychange` to visible, a
 * back-forward cache restore's `pageshow`) and after an action refused with 409, so an item settled elsewhere leaves the screen. A reload
 * keeps the item being looked at by its id and the text being typed, with the cursor where it was. Run against stand-ins for the page's
 * document, as app-keys.test.ts does.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const JS = readFileSync(new URL("./static/app.js", import.meta.url), "utf8");

type Item = { id: string; kind: string; title: string };
const item = (id: string, title: string, kind = "product") => ({
	id,
	kind,
	title,
	options: [{ label: "A" }, { label: "B" }],
	recommended: 0,
	status: "open",
	createdAt: new Date().toISOString(),
	thread: "t",
	server: "s",
	context: "",
});

/** A text field as the page sees it: its id, value and cursor, and whether the page focused it or moved its cursor. */
const field = (id: string, value = "") => ({
	id,
	tagName: "TEXTAREA",
	type: "textarea",
	dataset: {},
	value,
	selectionStart: 0,
	selectionEnd: 0,
	scrollTop: 0,
	focused: false,
	range: undefined as [number, number] | undefined,
	focus() {
		this.focused = true;
	},
	setSelectionRange(a: number, b: number) {
		this.range = [a, b];
	},
	blur() {},
	getAttribute: () => null,
});

/** The page at `pathname` over a queue the test changes (`queue`): its listeners, its focus, and every request it makes. */
async function page(queue: Item[], o: { answer?: number } = {}) {
	const requests: string[] = [];
	const on: Record<string, (ev: any) => void> = {};
	const app: any = {
		innerHTML: "",
		className: "",
		addEventListener: (t: string, f: (ev: any) => void) => {
			on[`app:${t}`] = f;
		},
		/** The field a redraw made: a fresh element, as innerHTML makes, holding what the markup says. */
		querySelector: (sel: string) => {
			const m = /<textarea id="note"[^>]*>([^<]*)<\/textarea>/.exec(app.innerHTML);
			if (sel !== "#note" || !m) return null;
			app.made = field("note", m[1]);
			return app.made;
		},
	};
	const document: any = {
		getElementById: (id: string) =>
			id === "app" ? app : { textContent: "", className: "", hidden: false, focus() {} },
		addEventListener: (t: string, f: (ev: any) => void) => {
			on[`doc:${t}`] = f;
		},
		querySelector: () => null,
		activeElement: null,
		visibilityState: "visible",
	};
	const window = {
		addEventListener: (t: string, f: (ev: any) => void) => {
			on[`win:${t}`] = f;
		},
	};
	const fetch = async (path: string, init?: { method?: string }) => {
		requests.push(`${init?.method ?? "GET"} ${path}`);
		if (init?.method === "POST" && o.answer === 409)
			return { ok: false, status: 409, json: async () => ({ error: "already answered elsewhere" }) };
		return { ok: true, status: 200, json: async () => ({ items: [...queue], ok: true }) };
	};
	const noop = () => {};
	new Function("document", "window", "location", "history", "matchMedia", "fetch", "setTimeout", "clearTimeout", JS)(
		document,
		window,
		{ pathname: "/" },
		{ replaceState: noop, pushState: noop },
		() => ({ matches: false }),
		fetch,
		() => 0,
		noop,
	);
	const settle = () => new Promise((r) => setTimeout(r, 10));
	await settle();
	const reads = () => requests.filter((r) => r === "GET /api/queue").length;
	/** The title of the item the detail pane shows. */
	const shown = () => /<h1[^>]*>([^<]*)<\/h1>/.exec(app.innerHTML)?.[1];
	return { on, app, document, requests, reads, shown, settle };
}

describe("the page reads the queue again when it comes back into view", () => {
	test("visibilitychange to visible reads it and shows what is new; going hidden reads nothing", async () => {
		const queue = [item("Q-a1", "First")];
		const p = await page(queue);
		expect(p.reads()).toBe(1);
		queue.push(item("Q-b2", "Arrived while away"));
		p.document.visibilityState = "hidden";
		p.on["doc:visibilitychange"]?.({});
		await p.settle();
		expect(p.reads()).toBe(1);
		p.document.visibilityState = "visible";
		p.on["doc:visibilitychange"]?.({});
		await p.settle();
		expect(p.reads()).toBe(2);
		expect(p.app.innerHTML).toContain("Arrived while away");
	});

	test("a page restored from the back-forward cache reads it; the first pageshow does not read it twice", async () => {
		const p = await page([item("Q-a1", "First")]);
		p.on["win:pageshow"]?.({ persisted: false });
		await p.settle();
		expect(p.reads()).toBe(1);
		p.on["win:pageshow"]?.({ persisted: true });
		await p.settle();
		expect(p.reads()).toBe(2);
	});
});

describe("a 409 means it was settled elsewhere: the queue is read again and the item leaves", () => {
	test("answering an item already answered elsewhere drops it from the screen", async () => {
		const queue = [item("Q-a1", "Settled elsewhere"), item("Q-b2", "Still open")];
		const p = await page(queue, { answer: 409 });
		queue.shift(); // another device answered it
		p.on["doc:keydown"]?.({ key: "Enter", shiftKey: false, preventDefault() {} });
		await p.settle();
		expect(p.requests).toEqual(["GET /api/queue", "POST /api/items/Q-a1/answer", "GET /api/queue"]);
		expect(p.app.innerHTML).not.toContain("Settled elsewhere");
		expect(p.shown()).toBe("Still open");
	});
});

describe("a reload keeps what is being typed", () => {
	test("the same item stays shown when a new one ranks above it, with its note, focus and cursor where they were", async () => {
		const queue = [item("Q-a1", "First"), item("Q-b2", "Being answered")];
		const p = await page(queue);
		p.on["doc:keydown"]?.({ key: "j", shiftKey: false, preventDefault() {} });
		expect(p.shown()).toBe("Being answered");
		const note = field("note", "half a thought");
		note.selectionStart = note.selectionEnd = 4;
		p.on["app:input"]?.({ target: note });
		p.document.activeElement = note;
		queue.unshift(item("Q-c3", "Urgent newcomer", "only-you"));
		p.on["doc:visibilitychange"]?.({});
		await p.settle();
		expect(p.reads()).toBe(2);
		expect(p.app.innerHTML).toContain("Urgent newcomer");
		expect(p.shown()).toBe("Being answered");
		expect(p.app.made).toMatchObject({ value: "half a thought", focused: true, range: [4, 4] });
	});
});
