/**
 * Feedback and rewording requests on proposed rulings through the web API (/api/rulings/<id>/feedback),
 * authority enforcement, view-key redaction, and stale-Confirm protection.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { newToken, TOKEN_HEADER } from "../core/ops/capability.ts";
import { addInForce, propose, readRulings } from "../core/ops/rulings.ts";
import { retireRuling } from "../core/ops/rulings-change.ts";
import { rewordProposal } from "../core/ops/rulings-feedback.ts";
import { memoryCapability } from "../testing/capability.ts";
import { memStore } from "../testing/store.ts";
import { useWebAppPathsFixtures } from "../testing/web-app-paths-fixtures.ts";
import { createApp } from "./app.ts";

const { setup, read } = useWebAppPathsFixtures();
const NOW = Date.parse("2026-12-28T12:00:00Z");
const clock = () => NOW;
const scratchDirs: string[] = [];
afterEach(() => {
	for (const d of scratchDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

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
			rulings: { id: string; pendingFeedback?: { t: string; note: string; seq?: number } }[];
		};
		expect(listed.rulings.find((r) => r.id === p.id)?.pendingFeedback).toEqual({
			t: new Date(NOW).toISOString(),
			note: "Drop R193 mention and make it one sentence.",
			seq: (res.body as { ruling: { history: { seq?: number }[] } }).ruling.history.at(-1)?.seq,
		});

		rewordProposal(s.real, p.id, "Short one-sentence wording", { clock: () => NOW + 5000 });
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

	test("stale Confirm after a Steward reword returns 409 and preserves the rewrite; fresh expectedDecides succeeds", async () => {
		const s = setup({ now: clock });
		const p = propose(s.real, { words: "w", decides: "Old wording" }, clock);
		rewordProposal(s.real, p.id, "Steward rewrite", { clock: () => NOW + 2000 });

		const stale = await read(
			await s.post(`/api/rulings/${p.id}/confirm`, {
				decides: "Old wording",
				expectedDecides: "Old wording",
				expectedScope: "steward",
				expectedExpires: "",
				expectedUntil: "",
				expectedUntilClosed: "",
			}),
		);
		expect(stale).toEqual({ status: 409, body: { error: `${p.id} changed since the page was shown` } });
		expect(readRulings(s.real).find((r) => r.id === p.id)).toMatchObject({
			status: "proposed",
			decides: "Steward rewrite",
		});

		const fresh = await read(
			await s.post(`/api/rulings/${p.id}/confirm`, {
				decides: "Steward rewrite, tweaked",
				expectedDecides: "Steward rewrite",
				expectedScope: "steward",
				expectedExpires: "",
				expectedUntil: "",
				expectedUntilClosed: "",
			}),
		);
		expect(fresh.status).toBe(200);
		expect(readRulings(s.real).find((r) => r.id === p.id)).toMatchObject({
			status: "in-force",
			confirmed: true,
			decides: "Steward rewrite, tweaked",
		});
	});

	test("requires same-origin proof even with a valid signed cookie, and redacts feedback text from view-key reads", async () => {
		const root = mkdtempSync(`${tmpdir()}/chamberlain-fb-auth-`);
		scratchDirs.push(root);
		for (const f of ["index.html", "app.js", "app.css", "inline.js"]) writeFileSync(`${root}/${f}`, `/* ${f} */`);
		const host = "127.0.0.1:3799";
		const origin = `http://${host}`;
		const store = memStore();
		const p = propose(store, { words: "w", decides: "d" }, clock);
		const pageKey = newToken();
		const viewKey = newToken();
		const cap = memoryCapability(pageKey, { now: NOW }, viewKey);
		const app = createApp({
			capability: cap.capability,
			store,
			state: `${root}/state`,
			log: () => {},
			hosts: [host],
			staticDir: root,
			now: clock,
		});
		const link = await app.fetch(new Request(`${origin}/?k=${encodeURIComponent(pageKey)}`, { headers: { host } }));
		const cookie = (link.headers.get("set-cookie") ?? "").split(";")[0]!;

		// Signed cookie WITHOUT Origin must be refused (403) and write neither history nor held wakes.
		const noOrigin = await app.fetch(
			new Request(`${origin}/api/rulings/${p.id}/feedback`, {
				method: "POST",
				headers: { host, cookie, "content-type": "application/json", "x-decision-queue": "1" },
				body: JSON.stringify({ note: "secret feedback" }),
			}),
		);
		expect(noOrigin.status).toBe(403);
		expect(store.wakes.held()).toEqual([]);
		expect(readRulings(store)[0]!.history).toHaveLength(1);

		// Same-origin cookie POST succeeds.
		const ok = await app.fetch(
			new Request(`${origin}/api/rulings/${p.id}/feedback`, {
				method: "POST",
				headers: { host, cookie, origin, "content-type": "application/json", "x-decision-queue": "1" },
				body: JSON.stringify({ note: "private principal note" }),
			}),
		);
		expect(ok.status).toBe(200);
		expect(store.wakes.held()).toHaveLength(1);

		// View key GET /api/rulings sees waiting status (`pendingFeedback.t`) but NEVER the feedback note in pendingFeedback or history.
		const restrictedRes = await app.fetch(
			new Request(`${origin}/api/rulings`, { headers: { host, [TOKEN_HEADER]: viewKey } }),
		);
		expect(restrictedRes.status).toBe(200);
		const restrictedText = await restrictedRes.text();
		expect(restrictedText).not.toContain("private principal note");
		const restrictedBody = JSON.parse(restrictedText) as {
			rulings: { id: string; pendingFeedback?: { t: string; note?: string }; history?: { feedback?: string }[] }[];
		};
		expect(restrictedBody.rulings[0]!.pendingFeedback).toEqual({ t: new Date(NOW).toISOString() });
		expect(restrictedBody.rulings[0]!.history?.some((h) => "feedback" in h)).toBe(false);
	});

	test("expired proposals report expired: true in GET /api/rulings", async () => {
		let now = NOW;
		const s = setup({ now: () => now });
		const p = propose(s.real, { words: "w", decides: "d", opts: { expires: "2026-12-29" } }, () => now);
		const before = ((await read(await s.get("/api/rulings"))).body as { rulings: { id: string; expired: boolean }[] })
			.rulings;
		expect(before.find((r) => r.id === p.id)?.expired).toBe(false);

		now = Date.parse("2027-01-01T00:00:00Z");
		const after = ((await read(await s.get("/api/rulings"))).body as { rulings: { id: string; expired: boolean }[] })
			.rulings;
		expect(after.find((r) => r.id === p.id)?.expired).toBe(true);
	});
});
