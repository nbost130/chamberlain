/**
 * The queue page (static/app.js) on a phone's item screen (#246), against stand-ins for the browser: its timers are held until the test fires
 * them, every request is recorded with its headers and keepalive flag, and <html data-theme> and localStorage are plain objects the test reads.
 * The address is real (history moves location.pathname), `app.querySelector` hands back one stand-in element per selector so a test sees
 * what took focus and what style was set, and `gate` holds the next request of a kind until the test lets its reply through.
 */
import { readFileSync } from "node:fs";

const JS = readFileSync(new URL("../web/static/app.js", import.meta.url), "utf8");
const THEME_JS = readFileSync(new URL("../web/static/theme.js", import.meta.url), "utf8");

export const phoneItem = (over: Record<string, unknown> = {}) => ({
	id: "Q-dock1",
	kind: "product",
	title: "Squash-merge the checkout PRs?",
	context: "",
	options: [{ label: "Squash", detail: "one commit per PR" }, { label: "Merge commit" }],
	recommended: 0,
	proposedRuling: "Squash-merge every PR in acme/shop",
	status: "open",
	createdAt: new Date().toISOString(),
	thread: "Build: checkout page",
	server: "s",
	batchable: true,
	...over,
});

type Sent = { method: string; path: string; body: any; keepalive: boolean; headers: Record<string, string> };
type Reply = { status: number; json: unknown };
type Gate = { method: "GET" | "POST"; reply?: Reply; release?: () => void };

/** The phone's item screen for the first of `items`, with `stored` as this device's saved theme (localStorage). */
export async function phonePage(items: Record<string, unknown>[], stored?: string) {
	const on: Record<string, (ev: any) => void> = {};
	const listen = (scope: string) => (t: string, f: (ev: any) => void) => {
		on[`${scope}:${t}`] = f;
	};
	const toast = { textContent: "", className: "", hidden: true };
	const els = new Map<string, any>();
	const focused: string[] = [];
	const el = (sel: string) => {
		if (!els.has(sel))
			els.set(sel, {
				sel,
				style: {},
				focus() {
					focused.push(sel);
					document.activeElement = this;
				},
			});
		return els.get(sel);
	};
	const app: any = {
		innerHTML: "",
		className: "",
		addEventListener: listen("app"),
		querySelector: (sel: string) => el(sel),
		querySelectorAll: (sel: string) => [el(`${sel}#1`), el(`${sel}#2`)],
	};
	const html = { dataset: { theme: "deepfield" } as Record<string, string> };
	const storage = new Map<string, string>(stored ? [["decisions-theme", stored]] : []);
	const document: any = {
		documentElement: html,
		getElementById: (id: string) =>
			id === "app"
				? app
				: id === "toast"
					? toast
					: { textContent: "", className: "", hidden: false, focus() {}, querySelector: () => ({ focus() {} }) },
		addEventListener: listen("doc"),
		querySelector: () => null,
		activeElement: null,
		visibilityState: "visible",
	};
	const sent: Sent[] = [];
	const gates: Gate[] = [];
	const location = { pathname: `/item/${String(items[0]?.id)}` };
	let queue = items;
	const fetch = async (
		path: string,
		init?: { method?: string; body?: string; keepalive?: boolean; headers?: Record<string, string> },
	) => {
		const method = init?.method === "POST" ? "POST" : "GET";
		if (method === "POST")
			sent.push({
				method,
				path,
				body: JSON.parse(init?.body ?? "{}"),
				keepalive: init?.keepalive === true,
				headers: { ...init?.headers },
			});
		else sent.push({ method, path, body: undefined, keepalive: false, headers: { ...init?.headers } });
		// A GET answers with the queue as it stood when it was asked, so a reply let through late is a stale one.
		const snapshot = [...queue];
		const g = gates.find((x) => x.method === method && !x.release);
		if (g) await new Promise<void>((r) => (g.release = r));
		if (g?.reply && g.reply.status >= 400)
			return { ok: false, status: g.reply.status, json: async () => g.reply!.json };
		if (method === "POST") {
			if (/\/(answer|dismiss|direction|snooze)$/.test(path))
				queue = queue.filter((i) => !path.includes(`/${String(i.id)}/`));
			return { ok: true, status: 200, json: async () => g?.reply?.json ?? { ok: true, to: "thread" } };
		}
		// Split by kind as the server does: ideas and reviews have their own lists (tabs), everything else is Waiting.
		const of = (k: string) => snapshot.filter((i) => i.kind === k);
		const items = snapshot.filter((i) => i.kind !== "idea" && i.kind !== "review");
		return {
			ok: true,
			status: 200,
			json: async () => ({ items, ideas: of("idea"), reviews: of("review"), rulings: [] }),
		};
	};
	/** Holds the next `method` request; the returned function lets it through, with `reply` (a status of 400 or more refuses it). */
	const gate = (method: Gate["method"], reply?: Reply) => {
		const g: Gate = { method, reply };
		gates.push(g);
		return async () => {
			for (let k = 0; k < 50 && !g.release; k++) await new Promise((r) => setTimeout(r, 1));
			g.release?.();
			await settle();
		};
	};
	const timers = new Map<number, { fn: () => void; ms: number }>();
	let seq = 0;
	const mq = { matches: true, addEventListener: listen("mq") };
	const globals: Record<string, unknown> = {
		document,
		window: {
			addEventListener: listen("win"),
			localStorage: {
				getItem: (k: string) => storage.get(k) ?? null,
				setItem: (k: string, v: string) => storage.set(k, v),
			},
		},
		location,
		history: {
			replaceState: (_: unknown, __: string, to: string) => (location.pathname = to),
			pushState: (_: unknown, __: string, to: string) => (location.pathname = to),
		},
		matchMedia: () => mq,
		fetch,
		setTimeout: (fn: () => void, ms: number) => {
			timers.set(++seq, { fn, ms });
			return seq;
		},
		clearTimeout: (id: number) => timers.delete(id),
		setInterval: () => 0,
		confirm: () => true,
	};
	new Function(...Object.keys(globals), JS)(...Object.values(globals));
	const settle = () => new Promise((r) => setTimeout(r, 10));
	await settle();
	/** A tap on the control carrying these data- attributes. `on` is what the tap landed on when it is not the control itself. */
	const tap = async (dataset: Record<string, string>, landed?: object) => {
		let prevented = false;
		const t: any = { dataset, closest: (sel: string) => (sel === ".mtop" ? (dataset.in === "mtop" ? t : null) : t) };
		on["app:click"]?.({ target: landed ?? t, preventDefault: () => (prevented = true) });
		await settle();
		return prevented;
	};
	/** A key pressed with whatever `document.activeElement` currently is. */
	const key = async (
		k: string,
		mods: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {},
	) => {
		let prevented = false;
		on["doc:keydown"]?.({ key: k, ...mods, preventDefault: () => (prevented = true) });
		await settle();
		return prevented;
	};
	/** Crosses the 760 px breakpoint (`phone = false` means > 760 px desktop width). */
	const resize = async (phone: boolean, via: "media" | "resize" | "none" = "media") => {
		mq.matches = phone;
		if (via === "media") on["mq:change"]?.({ matches: phone });
		else if (via === "resize") on["win:resize"]?.({});
		await settle();
	};
	/** Runs the timers set for `ms` (the dock's hold is 5000), as if that long passed. */
	const pass = async (ms: number) => {
		for (const [id, t] of [...timers])
			if (t.ms === ms) {
				timers.delete(id);
				t.fn();
			}
		await settle();
	};
	const held = () => [...timers.values()].filter((t) => t.ms === 5000).length;
	const answers = () => sent.filter((s) => s.path.endsWith("/answer"));
	/** The More sheet as drawn, or "" when it is not. */
	const sheet = () => {
		const h = app.innerHTML as string;
		const k = h.indexOf('<div class="sheet-back"');
		return k < 0 ? "" : h.slice(k);
	};
	/** The queue the server answers with from now on, as if another session changed it. */
	const setQueue = (next: Record<string, unknown>[]) => {
		queue = next;
	};
	return {
		app,
		setQueue,
		toast,
		html,
		storage,
		document,
		location,
		on,
		tap,
		key,
		pass,
		held,
		answers,
		sent,
		sheet,
		gate,
		el,
		focused,
		settle,
		resize,
	};
}

/** theme.js run against a saved value (or storage that throws): the theme it puts on <html> and the theme-color it sets. */
export function themeOnLoad(saved: string | null | Error) {
	const html = { dataset: {} as Record<string, string> };
	const meta = {
		content: "",
		setAttribute(_: string, v: string) {
			this.content = v;
		},
	};
	const document = { documentElement: html, querySelector: () => meta };
	const localStorage = {
		getItem: () => {
			if (saved instanceof Error) throw saved;
			return saved;
		},
	};
	new Function("document", "localStorage", THEME_JS)(document, localStorage);
	return { theme: html.dataset.theme, color: meta.content };
}
