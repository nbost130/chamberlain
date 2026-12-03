/** The review findings of #153 on the fresh wake transport (fresh-wake.ts), each with its regression test. */
import { describe, expect, test } from "bun:test";
import { FRESH, world } from "../../testing/fresh-wake-fixtures.ts";
import { LANDING_GRACE_MS, type TransportRecord } from "./fresh-wake.ts";

describe("#153: the review findings", () => {
	const DAY = 24 * 60 * 60_000;
	const seed = (w: ReturnType<typeof world>, id: string, rec: TransportRecord) => w.transports.put(id, rec);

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

describe("#155: the transport reports its start and settles an answerless dispatch (the relay keeps the ledger)", () => {
	const dispatched = (w: ReturnType<typeof world>, thread?: string): TransportRecord => ({
		via: "rpc",
		at: w.clock.t,
		dispatchedAt: w.clock.t,
		...(thread ? { thread } : {}),
	});

	test("settle asks the thread the dispatch went to, never the one the new Steward uses, and says landed, wait, gone or unknown", async () => {
		const w = world({ landed: ["yes", "no", "no", "unknown"] });
		w.transports.put("d1", dispatched(w, "old-thread"));
		expect(await w.wake.settle?.("d1")).toBe("landed");
		expect(await w.wake.settle?.("d1")).toBe("wait");
		w.clock.t += LANDING_GRACE_MS;
		expect(await w.wake.settle?.("d1")).toBe("gone");
		expect(await w.wake.settle?.("d1")).toBe("unknown");
		expect(w.landedAsked).toEqual(["old-thread", "old-thread", "old-thread", "old-thread"]);
	});

	test("a record with no thread is unknown, never gone: only the current thread showing the message settles it", async () => {
		const w = world({ landed: ["no", "yes"] });
		w.transports.put("legacy", dispatched(w));
		w.clock.t += LANDING_GRACE_MS * 10;
		expect(await w.wake.settle?.("legacy")).toBe("unknown");
		expect(await w.wake.settle?.("legacy")).toBe("landed");
	});

	test("a wake with nothing recorded, or on the webhook, has nothing to settle", async () => {
		const w = world();
		expect(await w.wake.settle?.("none")).toBeUndefined();
		w.transports.put("web", { via: "webhook", at: w.clock.t });
		expect(await w.wake.settle?.("web")).toBeUndefined();
	});

	test("the start is reported just before the request: after the dispatch is recorded for RPC, before the webhook's request, and never when nothing was dispatched", async () => {
		const order: string[] = [];
		const w = world({ rpc: [{ outcome: "unsent" }, { outcome: "sent" }] });
		const onStart = () =>
			order.push(`start:${w.transports.get("d1")?.dispatchedAt === undefined ? "unrecorded" : "recorded"}`);
		// RPC unsent: no dispatch began, the wake moves to the webhook, whose start is reported before its request
		await w.wake.send("d1", "hello", { ...FRESH, onStart });
		expect(order).toEqual(["start:unrecorded"]);
		expect(w.webSends).toHaveLength(1);
		const x = world({ rpc: [{ outcome: "sent" }] });
		const seen: string[] = [];
		await x.wake.send("d2", "hello", {
			...FRESH,
			onStart: () =>
				seen.push(`start:${x.transports.get("d2")?.dispatchedAt === undefined ? "unrecorded" : "recorded"}`),
		});
		expect(seen).toEqual(["start:recorded"]);
	});

	test("an RPC send without an answer says unknown; one that dispatched nothing says unsent", async () => {
		const w = world({ rpc: [{ outcome: "unknown" }, { outcome: "unsent" }] });
		expect(await w.wake.send("d1", "hello", FRESH)).toMatchObject({ ok: false, unknown: true });
		// a second attempt of the same wake (the relay settled the first as gone): the connection fails, nothing is dispatched by it
		expect(await w.wake.send("d1", "hello", FRESH)).toMatchObject({ ok: false, unsent: true });
		expect(w.webSends).toEqual([]);
	});

	test("after a dispatch is settled as gone, the next send goes to the thread the relay names now, which is then the one on record", async () => {
		const w = world({ rpc: [{ outcome: "unknown" }, { outcome: "sent" }] });
		await w.wake.send("d1", "hello", { freshContext: true, thread: "old-thread" });
		expect(await w.wake.send("d1", "hello", { freshContext: true, thread: "new-thread" })).toMatchObject({ ok: true });
		expect(w.rpcSends.map((x) => x.thread)).toEqual(["old-thread", "new-thread"]);
		expect(w.transports.get("d1")).toMatchObject({ thread: "new-thread" });
	});
});
