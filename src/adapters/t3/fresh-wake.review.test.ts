/** The review findings of #153 on the fresh wake transport (fresh-wake.ts), each with its regression test. */
import { describe, expect, test } from "bun:test";
import { FRESH, world } from "../../testing/fresh-wake-fixtures.ts";
import { LANDING_GRACE_MS, type TransportRecord } from "./fresh-wake.ts";

describe("#153: the review findings", () => {
	const DAY = 24 * 60 * 60_000;
	const seed = (w: ReturnType<typeof world>, id: string, rec: TransportRecord) => w.transports.put(id, rec);

	test("finding 1: a crash after the dispatch was recorded, with T3's record unreadable, holds the wake before any attempt is counted, however long it lasts", async () => {
		const w = world({ landed: ["unknown", "unknown", "unknown"] });
		seed(w, "d1", { via: "rpc", at: w.clock.t, dispatchedAt: w.clock.t, thread: "gen-thread" });
		w.clock.t += LANDING_GRACE_MS + 1;
		for (let i = 0; i < 3; i++) {
			const held = await w.wake.prepare?.("gen-thread", undefined, "d1");
			expect(held).toMatchObject({ ok: false, reason: "unreachable" });
			expect(held && !held.ok && held.retryAfterMs).toBeGreaterThan(0);
		}
		expect(w.rpcSends).toEqual([]);
		expect(w.webSends).toEqual([]);
	});

	test("finding 1: inside the grace the wake waits too, and once T3 can say it either lands or is sent again over RPC", async () => {
		const w = world({ landed: ["no", "yes", "no"] });
		seed(w, "d1", { via: "rpc", at: w.clock.t, dispatchedAt: w.clock.t, thread: "gen-thread" });
		expect(await w.wake.prepare?.("gen-thread", undefined, "d1")).toMatchObject({ ok: false, reason: "busy" });
		expect(await w.wake.prepare?.("gen-thread", undefined, "d1")).toEqual({ ok: true });
		w.clock.t += LANDING_GRACE_MS;
		expect(await w.wake.prepare?.("gen-thread", undefined, "d1")).toEqual({ ok: true });
		expect(w.rpcSends).toEqual([]);
	});

	test("finding 1: a wake with nothing recorded, or on the webhook, is never held; the transport's own preparation still runs first", async () => {
		const w = world({ prepare: async () => ({ ok: false, reason: "auth", detail: "x" }) });
		expect(await w.wake.prepare?.("t", undefined, "d1")).toMatchObject({ ok: false, reason: "auth" });
		expect(w.prepareCalls).toEqual(["d1"]);
		const ok = world();
		seed(ok, "d2", { via: "webhook", at: ok.clock.t });
		expect(await ok.wake.prepare?.("t", undefined, "d2")).toEqual({ ok: true });
		expect(await ok.wake.prepare?.("t", undefined, "never-seen")).toEqual({ ok: true });
	});

	test("finding 2: a record of a live wake is not pruned by an unrelated write, and its retry still goes by the webhook", async () => {
		const live = new Set(["old"]);
		const w = world({ live: (id) => live.has(id) });
		seed(w, "old", { via: "webhook", at: w.clock.t });
		w.clock.t += 4 * DAY;
		await w.wake.send("other", "x", {});
		expect(w.transports.get("old")).toMatchObject({ via: "webhook" });
		await w.wake.send("old", "hello", FRESH);
		expect(w.rpcSends).toEqual([]);
		expect(w.webSends.map((x) => x.id)).toEqual(["other", "old"]);
	});

	test("finding 2: a settled wake's record is pruned once it is old, and not before", async () => {
		const w = world({ live: () => false });
		seed(w, "done", { via: "webhook", at: w.clock.t });
		w.clock.t += 2 * DAY;
		await w.wake.send("a", "x", {});
		expect(w.transports.get("done")).toBeDefined();
		w.clock.t += 2 * DAY;
		await w.wake.send("b", "x", {});
		expect(w.transports.get("done")).toBeUndefined();
	});

	test("finding 3: after a Steward switch the earlier dispatch is looked for in the thread it went to, not the new one", async () => {
		const w = world({ rpc: [{ outcome: "unknown" }], landed: ["yes"] });
		await w.wake.send("d1", "hello", { freshContext: true, thread: "old-thread" });
		expect(w.transports.get("d1")).toMatchObject({ thread: "old-thread" });
		const res = await w.wake.send("d1", "hello", { freshContext: true, thread: "new-thread" });
		expect(res.ok).toBe(true);
		expect(w.landedAsked).toEqual(["old-thread"]);
		expect(w.rpcSends).toHaveLength(1);
	});

	test("finding 3: absent from the old thread after the grace, it goes again to the new thread, which is then the one on record", async () => {
		const w = world({ rpc: [{ outcome: "unknown" }], landed: ["no"] });
		await w.wake.send("d1", "hello", { freshContext: true, thread: "old-thread" });
		w.clock.t += LANDING_GRACE_MS;
		expect((await w.wake.send("d1", "hello", { freshContext: true, thread: "new-thread" })).ok).toBe(true);
		expect(w.landedAsked).toEqual(["old-thread"]);
		expect(w.rpcSends.map((x) => x.thread)).toEqual(["old-thread", "new-thread"]);
		expect(w.transports.get("d1")).toMatchObject({ thread: "new-thread" });
	});

	test("off: a wake with no record goes by the webhook exactly as before, even when the relay asks fresh, and nothing is written", async () => {
		const w = world({ enabled: false });
		expect((await w.wake.send("d1", "hello", { ...FRESH, target: "https://hook" })).ok).toBe(true);
		expect(w.rpcSends).toEqual([]);
		expect(w.webSends).toEqual([{ id: "d1", message: "hello", opts: { target: "https://hook" } }]);
		expect(w.records()).toEqual({});
	});

	test("off: a wake already on record as RPC stays on it until it is settled", async () => {
		const w = world({ enabled: false, landed: ["yes"] });
		seed(w, "d1", { via: "rpc", at: w.clock.t, dispatchedAt: w.clock.t, thread: "gen-thread" });
		expect((await w.wake.send("d1", "hello", {})).ok).toBe(true);
		expect(w.webSends).toEqual([]);
	});

	test("switched on while a wake is retrying: preparing a wake that has attempts behind it and no record puts it on the webhook, where it stays", async () => {
		const w = world({ enabled: true, earlier: () => true });
		expect(await w.wake.prepare?.("gen-thread", undefined, "d1")).toEqual({ ok: true });
		expect(w.transports.get("d1")).toMatchObject({ via: "webhook" });
		await w.wake.send("d1", "hello", FRESH);
		expect(w.rpcSends).toEqual([]);
		expect(w.webSends).toHaveLength(1);
		const first = world({ enabled: true, earlier: () => false });
		await first.wake.prepare?.("gen-thread", undefined, "d2");
		await first.wake.send("d2", "hello", FRESH);
		expect(first.rpcSends).toHaveLength(1);
	});

	test("off with attempts behind it: preparing writes nothing", async () => {
		const w = world({ enabled: false, earlier: () => true });
		await w.wake.prepare?.("gen-thread", undefined, "d1");
		expect(w.records()).toEqual({});
	});
});
