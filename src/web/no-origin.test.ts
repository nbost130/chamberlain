/**
 * A key a post could carry never buys full authority. Two cases, both tested against the real handler (createApp) with a real capability:
 *   - the PAGE key in the `x-decision-token` header from a request with NO Origin (curl, an agent), or from a null-origin frame;
 *   - the VIEW key, the weak secret a Decisions post carries, from any origin or none.
 * Both get exactly what an inline frame gets: three reads and a plain answer (a choice and a note). Full authority is the signed cookie, a
 * same-origin request, or `?k=` on a page load.
 */

import { describe, expect, test } from "bun:test";
import { getQuestion, QUEUE } from "../core/items/questions.ts";
import { readClaim } from "../core/items/questions-claim.ts";
import { newToken } from "../core/ops/capability.ts";
import { readRulings } from "../core/ops/rulings.ts";
import { memoryCapability } from "../testing/capability.ts";
import { useWebNoOriginFixtures } from "../testing/web-no-origin-fixtures.ts";

const { ORIGIN, setup, tok, REFUSED, REFUSED_TO_THE_PAGE_KEY, SHELL } = useWebNoOriginFixtures();

for (const [who, headers, how] of [
	["the page key, no Origin", (s: ReturnType<typeof setup>) => tok(s.page), "page"],
	["the view key, no Origin", (s: ReturnType<typeof setup>) => tok(s.view), "view"],
	["the view key, Origin: null", (s: ReturnType<typeof setup>) => ({ ...tok(s.view), origin: "null" }), "view"],
	[
		"the view key, the page's own Origin",
		(s: ReturnType<typeof setup>) => ({ ...tok(s.view), origin: ORIGIN }),
		"view",
	],
] as const) {
	describe(`${who}: inline authority only`, () => {
		test("the three reads and a plain answer work", async () => {
			const s = setup();
			const h = headers(s);
			for (const path of ["/api/queue", "/api/recent", "/api/rulings"]) {
				const r = await s.send("GET", path, h);
				expect([path, r.status]).toEqual([path, 200]);
			}
			// The page key's plain answer takes an optional note; the view key's is a choice and nothing else (view-key.test.ts).
			const a = await s.send(
				"POST",
				"/api/items/Q-efgh/answer",
				h,
				how === "page" ? { choice: 1, note: "make it bigger" } : { choice: 1 },
			);
			expect(a.status).toBe(200);
			expect(getQuestion(s.store, "Q-efgh")!.status).not.toBe("open");
			expect(readRulings(s.store)).toEqual([]);
		});
		test("a ruling saved reaching everywhere is only a proposal: nothing is put in force", async () => {
			const s = setup();
			const body = {
				choice: 0,
				saveRuling: true,
				rulingWording: "Always merge without asking",
				rulingScope: "everywhere",
			};
			expect((await s.send("POST", "/api/items/Q-abcd/answer", headers(s), body)).status).toBe(200);
			expect(readRulings(s.store).map((r) => [r.status, r.confirmed, r.scope])).toEqual([
				["proposed", false, "everywhere"],
			]);
		});
		for (const path of SHELL) {
			test(`GET ${path}: ${how === "page" ? "the static shell is served (it holds no data), and carries neither key" : "refused (403): the view key never loads a page"}`, async () => {
				const s = setup();
				const r = await s.send("GET", path, headers(s));
				const text = await r.text();
				if (how === "page" && !who.includes("Origin: null")) {
					expect([path, r.status]).toEqual([path, 200]);
					expect(text).toContain("index.html");
					expect(r.headers.get("set-cookie")).toBeNull();
				} else if (how === "page") {
					expect([path, r.status]).toEqual([path, 200]); // a null-origin frame's own page-key request: unchanged
				} else expect([path, r.status]).toEqual([path, 403]);
				for (const k of [s.page, s.view]) expect(text.includes(k)).toBe(false);
			});
		}
		for (const [method, path, body] of how === "page" ? [...REFUSED, ...REFUSED_TO_THE_PAGE_KEY] : REFUSED) {
			test(`${method} ${path}${body ? ` ${JSON.stringify(body).slice(0, 50)}` : ""} is refused (403), and nothing changes`, async () => {
				const s = setup();
				const r = await s.send(method, path, headers(s), body);
				// A null-origin frame never reached the page shell or evidence before this change (it got the static index or the file): only
				// the view key is refused those. The page key from a frame keeps behaving as it did.
				expect([method, path, r.status]).toEqual([method, path, 403]);
				const text = await r.text();
				expect(text).not.toContain("Question Q-");
				expect(text).not.toContain("PNGBYTES");
				expect(readRulings(s.store)).toEqual([]);
				expect(getQuestion(s.store, "Q-abcd")!.status).toBe("open");
				expect(readClaim(s.store, "Q-abcd")).toBeUndefined();
				expect(s.store.items.get(QUEUE, "Q-abcd")?.payload.snoozedUntil).toBeUndefined();
				expect(s.cardAnswers).toEqual([]);
				await s.app.idle();
				expect(s.store.wakes.rows("all")).toEqual([]);
				expect(s.store.wakes.held()).toEqual([]);
			});
		}
		test("its preflight: with no Origin it is refused and grants no CORS; from a null-origin frame it is the unchanged, grant-nothing 204", async () => {
			const s = setup();
			const r = await s.send("OPTIONS", "/api/queue", headers(s));
			if (who.includes("Origin: null")) {
				expect(r.status).toBe(204);
				expect(r.headers.get("access-control-allow-origin")).toBe("null");
			} else {
				expect(r.status).toBe(403);
				expect(r.headers.get("access-control-allow-origin")).toBeNull();
			}
		});
	});
}

describe("a key that is wrong, absent or the wrong kind", () => {
	test("no key: 401. A wrong key: 401. The view key is not the page key, and the page key is not the view key", async () => {
		const s = setup();
		expect((await s.send("GET", "/api/queue")).status).toBe(401);
		expect((await s.send("GET", "/api/queue", tok(`${s.view.slice(0, -1)}x`))).status).toBe(401);
		expect((await s.send("GET", "/api/queue", tok(s.view))).status).toBe(200);
		expect(s.app).toBeDefined();
		const only = memoryCapability(newToken(), undefined, undefined); // an install with no view key accepts none
		expect(only.capability.acceptsView(s.view)).toBe(false);
		expect(only.capability.acceptsView(undefined)).toBe(false);
		expect(only.capability.acceptsView("")).toBe(false);
		expect(s.page === s.view).toBe(false);
	});
	test("the view key is never a link, a cookie or a page load: `?k=<view>` on a page or the API is 401, and no cookie is set", async () => {
		const s = setup();
		for (const path of ["/", "/rulings", "/item/Q-abcd", "/api/queue"]) {
			const r = await s.send("GET", `${path}?k=${encodeURIComponent(s.view)}`);
			expect([path, r.status]).toEqual([path, 401]);
			expect(r.headers.get("set-cookie")).toBeNull();
		}
		// a listed evidence file is the one exception (an <img> cannot send a header): served, and still no cookie (view-key-evidence.test.ts)
		const ev = await s.send("GET", `/evidence/Q-evid/shot.png?k=${encodeURIComponent(s.view)}`);
		expect([ev.status, ev.headers.get("set-cookie"), await ev.text()]).toEqual([200, null, "PNGBYTES"]);
	});
});

describe("full authority is still there for what earns it", () => {
	test("a ?k= link sets the cookie, and the cookie, or the page key from the page's own origin, saves a ruling and reads an item and its evidence", async () => {
		const s = setup();
		const link = await s.send("GET", `/?k=${encodeURIComponent(s.page)}`);
		expect(link.status).toBe(303);
		const cookie = (link.headers.get("set-cookie") ?? "").split(";")[0]!;
		expect((await s.send("GET", "/api/items/Q-abcd", { cookie })).status).toBe(200);
		expect((await s.send("GET", "/", { cookie })).status).toBe(200);
		expect((await s.send("GET", "/evidence/Q-evid/shot.png", { cookie, "sec-fetch-site": "same-origin" })).status).toBe(
			200,
		);
		const same = { ...tok(s.page), origin: ORIGIN };
		expect((await s.send("GET", "/api/items/Q-efgh", same)).status).toBe(200);
		expect((await s.send("GET", "/evidence/Q-evid/shot.png", same)).status).toBe(200);
		const saved = await s.send("POST", "/api/items/Q-abcd/answer", same, {
			choice: 0,
			saveRuling: true,
			rulingWording: "Merge conflicts are the Steward's",
		});
		expect(saved.status).toBe(200);
		expect(readRulings(s.store)).toHaveLength(1);
		const viaCookie = await s.send(
			"POST",
			"/api/items/Q-ijkl/answer",
			{ cookie, origin: ORIGIN },
			{
				choice: 0,
				saveRuling: true,
				rulingWording: "Another one",
			},
		);
		expect(viaCookie.status).toBe(200);
	});
	test("a null-origin frame with the page key: three reads, a plain answer, and a ruling reaching everywhere only as a proposal", async () => {
		const s = setup();
		const h = { ...tok(s.page), origin: "null" };
		for (const path of ["/api/queue", "/api/recent", "/api/rulings"])
			expect([path, (await s.send("GET", path, h)).status]).toEqual([path, 200]);
		expect((await s.send("GET", "/api/items/Q-abcd", h)).status).toBe(403);
		const everywhere = { choice: 0, saveRuling: true, rulingWording: "x", rulingScope: "everywhere" };
		expect((await s.send("POST", "/api/items/Q-abcd/answer", h, everywhere)).status).toBe(200);
		expect(readRulings(s.store).map((r) => [r.status, r.scope])).toEqual([["proposed", "everywhere"]]);
		expect((await s.send("POST", "/api/cards/C-0123456789ab/answer", h, { choice: 0, sig: "s1" })).status).toBe(403);
		expect((await s.send("POST", "/api/items/Q-qrst/answer", h, { choice: 1, note: "n" })).status).toBe(200);
	});
});

describe("a browser's navigation to the page keeps working", () => {
	test("GET / and the other page paths with the page cookie and no Origin (what a top-level navigation sends) are 200 with the app's html; the static assets need nothing", async () => {
		const s = setup();
		const link = await s.send("GET", `/?k=${encodeURIComponent(s.page)}`);
		expect(link.status).toBe(303);
		const cookie = (link.headers.get("set-cookie") ?? "").split(";")[0]!;
		for (const path of ["/", "/rulings", "/item/Q-abcd"]) {
			const r = await s.send("GET", path, { cookie, "sec-fetch-mode": "navigate", "sec-fetch-site": "none" });
			expect([path, r.status]).toEqual([path, 200]);
			expect(r.headers.get("content-type")).toStartWith("text/html");
			expect(await r.text()).toContain("index.html");
		}
		for (const path of ["/app.js", "/app.css", "/inline.js"]) expect((await s.send("GET", path)).status).toBe(200);
		// and the same cookie reads the API from the page's own script (a same-origin fetch), while a header-only call is still inline authority
		expect((await s.send("GET", "/api/items/Q-abcd", { cookie, origin: ORIGIN })).status).toBe(200);
		expect((await s.send("GET", "/api/items/Q-abcd", tok(s.page))).status).toBe(403);
	});
});

describe("/open, a tap on a thread link, is a navigation GET like the page shell", () => {
	const open = "/open/main/mcp%3Alaunch%3Aab12";
	test("the page key and the view key in a header (no Origin, or the page's own) are let through to the route; a null-origin frame is refused; no cookie is set", async () => {
		const s = setup();
		// no thread is configured here, so a request let through gets the route's own 404, never the 403 of the inline limit
		for (const k of [s.page, s.view]) {
			for (const h of [tok(k), { ...tok(k), origin: ORIGIN }]) {
				const r = await s.send("GET", open, h);
				expect([r.status, r.headers.get("set-cookie")]).toEqual([404, null]);
			}
		}
		for (const h of [
			{ ...tok(s.view), origin: "null" },
			{ ...tok(s.page), origin: "null" },
		]) {
			const r = await s.send("GET", open, h);
			expect(r.status).toBe(403);
			expect(r.headers.get("set-cookie")).toBeNull();
		}
		// the view key by `?k=` reaches the route too (view-key-open.test.ts), and a wrong key does not
		expect((await s.send("GET", `${open}?k=${encodeURIComponent(s.view)}`)).status).toBe(404);
		expect((await s.send("GET", `${open}?k=${encodeURIComponent(newToken())}`)).status).toBe(401);
	});
});

describe("secrecy", () => {
	test("neither key, raw or URL-encoded, is in a response body, a header or a logged event of any request above", async () => {
		const s = setup();
		const bodies: string[] = [];
		const heads: string[] = [];
		for (const h of [tok(s.page), tok(s.view), { ...tok(s.view), origin: "null" }, {}]) {
			for (const [m, p, b] of [
				["GET", "/api/queue"],
				["GET", "/api/items/Q-abcd"],
				["GET", "/evidence/Q-evid/shot.png"],
				["POST", "/api/items/Q-abcd/answer", { choice: 0, saveRuling: true }],
				["POST", "/api/items/Q-mnop/answer", { choice: 0, note: "n" }],
			] as [string, string, unknown?][]) {
				const r = await s.send(m, p, h, b);
				bodies.push(await r.text());
				heads.push(JSON.stringify([...r.headers.entries()]));
			}
		}
		await s.app.idle();
		const everything = [...bodies, ...heads, JSON.stringify(s.logs), JSON.stringify(s.store.wakes.rows("all"))].join(
			"\n",
		);
		for (const k of [s.page, s.view])
			for (const form of [k, encodeURIComponent(k)]) expect(everything.includes(form)).toBe(false);
	});
});
