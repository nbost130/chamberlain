/**
 * The queue page (static/app.js) on a phone's item screen (#246), against stand-ins for the browser: its timers are held until the test fires
 * them, every request is recorded with its keepalive flag, and <html data-theme> and localStorage are plain objects the test reads.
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

type Sent = { method: string; path: string; body: any; keepalive: boolean };

/** The phone's item screen for the first of `items`, with `stored` as this device's saved theme (localStorage). */
export async function phonePage(items: Record<string, unknown>[], stored?: string) {
	const on: Record<string, (ev: any) => void> = {};
	const listen = (scope: string) => (t: string, f: (ev: any) => void) => {
		on[`${scope}:${t}`] = f;
	};
	const app: any = { innerHTML: "", className: "", addEventListener: listen("app"), querySelector: () => null };
	const html = { dataset: { theme: "deepfield" } as Record<string, string> };
	const storage = new Map<string, string>(stored ? [["decisions-theme", stored]] : []);
	const document: any = {
		documentElement: html,
		getElementById: (id: string) =>
			id === "app" ? app : { textContent: "", className: "", hidden: false, focus() {} },
		addEventListener: listen("doc"),
		querySelector: () => null,
		activeElement: null,
		visibilityState: "visible",
	};
	const sent: Sent[] = [];
	let queue = items;
	const fetch = async (path: string, init?: { method?: string; body?: string; keepalive?: boolean }) => {
		if (init?.method === "POST") {
			sent.push({ method: init.method, path, body: JSON.parse(init.body ?? "{}"), keepalive: init.keepalive === true });
			queue = queue.slice(1);
			return { ok: true, status: 200, json: async () => ({ ok: true, to: "thread" }) };
		}
		return { ok: true, status: 200, json: async () => ({ items: [...queue], rulings: [] }) };
	};
	const timers = new Map<number, { fn: () => void; ms: number }>();
	let seq = 0;
	const globals: Record<string, unknown> = {
		document,
		window: {
			addEventListener: listen("win"),
			localStorage: {
				getItem: (k: string) => storage.get(k) ?? null,
				setItem: (k: string, v: string) => storage.set(k, v),
			},
		},
		location: { pathname: `/item/${String(items[0]?.id)}` },
		history: { replaceState() {}, pushState() {} },
		matchMedia: () => ({ matches: true }),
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
		const el: any = { dataset, closest: () => el };
		on["app:click"]?.({ target: landed ?? el, preventDefault() {} });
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
	return { app, html, storage, document, on, tap, pass, held, answers, settle };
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
