/** A real app with questions that propose rulings, and the full queue page (static/app.js) run against it: the save offer's click-through tests (#178). */
import { afterEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AutoOfferMode } from "../core/config/rulings-config.ts";
import { askQuestion, type Question } from "../core/items/questions.ts";
import { newToken, TOKEN_HEADER } from "../core/ops/capability.ts";
import { createApp } from "../web/app.ts";
import { memoryCapability } from "./capability.ts";
import { memStore } from "./store.ts";

export const HOST = "127.0.0.1:3791";
export const ORIGIN = `http://${HOST}`;
const NOW = 1_800_000_000_000;

const question = (id: string, over: Partial<Question> = {}): Question => ({
	id,
	kind: "product",
	title: `Question ${id}`,
	context: "x",
	options: [{ label: "A" }, { label: "B" }],
	recommended: 0,
	proposedRuling: `Proposed for ${id}`,
	thread: "t",
	server: "main",
	createdAt: "2026-11-09T10:00:00.000Z",
	...over,
});

/** Registers the scratch cleanup for the calling test file and returns `setup`: a real app holding three questions, one of them in a repo. */
export function useRulingOfferFixtures() {
	process.env.CHAMBERLAIN_T3_STATE_DB = "/nonexistent/statev2.sqlite";
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});
	function setup(autoOffer: AutoOfferMode = "off") {
		const root = mkdtempSync(`${tmpdir()}/chamberlain-offer-`);
		dirs.push(root);
		for (const f of ["index.html", "app.js", "app.css", "inline.js"]) writeFileSync(`${root}/${f}`, `/* ${f} */`);
		const store = memStore();
		askQuestion(store, question("Q-repo1", { repo: "acme/site", proposedScope: "repo:acme/site" }));
		askQuestion(store, question("Q-plain"));
		askQuestion(store, question("Q-wide", { proposedScope: "everywhere" }));
		const page = newToken();
		const view = newToken();
		const cap = memoryCapability(page, { now: NOW }, view);
		const app = createApp({
			capability: cap.capability,
			store,
			state: `${root}/state`,
			log: () => {},
			hosts: [HOST],
			staticDir: root,
			now: () => NOW,
			mirror: { list: () => [], answer: async () => ({ status: 200, body: { ok: true } }) },
			autoOffer: () => autoOffer,
		});
		return { app, store, page, view };
	}
	return { setup };
}

type Listener = (ev: unknown) => void;

/** The full queue page against a real app, with the page's own key: fire its clicks, changes and inputs as the browser would. */
export async function realPage(serve: (req: Request) => Promise<Response>, pageKey: string) {
	const listeners: Record<string, Listener> = {};
	const app: Record<string, unknown> = {
		innerHTML: "",
		className: "",
		addEventListener: (t: string, f: Listener) => {
			listeners[t] = f;
		},
	};
	const stub = { textContent: "", className: "", hidden: false, querySelector: () => null, focus() {} };
	const document = {
		getElementById: (id: string) => (id === "app" ? app : stub),
		addEventListener() {},
		querySelector: () => null,
		activeElement: null,
	};
	const fetch = async (
		path: string,
		init: { method?: string; headers?: Record<string, string>; body?: string } = {},
	) => {
		const res = await serve(
			new Request(`${ORIGIN}${path}`, {
				method: init.method ?? "GET",
				headers: { host: HOST, origin: ORIGIN, [TOKEN_HEADER]: pageKey, ...(init.headers ?? {}) },
				...(init.body ? { body: init.body } : {}),
			}),
		);
		const text = await res.text();
		return { ok: res.ok, status: res.status, json: async () => JSON.parse(text) };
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
		readFileSync(new URL("../web/static/app.js", import.meta.url), "utf8"),
	)(
		document,
		{ addEventListener: noop },
		{ pathname: "/", reload: noop },
		{ replaceState: noop, pushState: noop },
		() => ({ matches: false }),
		fetch,
		(f: () => void) => setTimeout(f, 0),
		noop,
		() => 0,
	);
	const wait = () => new Promise((r) => setTimeout(r, 20));
	await wait();
	const act = async (name: string) => {
		listeners.click!({ target: { closest: () => ({ dataset: { act: name } }) } });
		await wait();
	};
	const change = async (target: Record<string, unknown>) => {
		listeners.change!({ target: { dataset: {}, ...target } });
		await wait();
	};
	const input = async (target: Record<string, unknown>) => {
		listeners.input!({ target: { dataset: {}, ...target } });
		await wait();
	};
	return { html: () => String(app.innerHTML), act, change, input };
}
