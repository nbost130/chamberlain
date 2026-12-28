/**
 * The news a wake carries, under the REAL webhook transport and the real relay (#160): a failure that proves the receiver never took the wake releases
 * the news for the retry, and one that does not keeps it reserved, so it is never sent twice, and says so in an alarm once the wake has ended.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createOutbox } from "../../core/delivery/deliver.ts";
import { createRelay } from "../../core/delivery/relay.ts";
import { testRelayLock } from "../../testing/lock.ts";
import { memStore } from "../../testing/store.ts";
import { webhookWake } from "./wake.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

/** A webhook on a real port that answers with `status()`, and what it was sent. */
function hook(status: () => number, port = 0) {
	const seen: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		fetch: async (req) => {
			seen.push(((await req.json()) as { message: string }).message);
			return new Response(null, { status: status() });
		},
	});
	cleanups.push(() => void server.stop(true));
	return { seen, port: server.port as number, stop: () => server.stop(true) };
}

/** A carrier with one held note, over the webhook on `port`, with freshContext off (the default). */
function world(port: number) {
	const store = memStore();
	const clock = { t: 1_000_000 };
	const alarms: string[] = [];
	const relay = createRelay({
		store,
		lock: testRelayLock(store),
		wake: webhookWake(() => `http://127.0.0.1:${port}/`),
		gate: () => "busy",
		log: () => {},
		alarm: (key) => {
			store.items.observe({ source: "alarm", kind: "alarm", dedupKey: key, now: clock.t });
			alarms.push(key);
		},
		now: () => clock.t,
		maxAttempts: 2,
		retryAfterMs: () => 1000,
	});
	const outbox = createOutbox({ store, log: () => {}, now: () => clock.t });
	outbox.deliver("the held note", "note:a", { kind: "note", thread: "t1" });
	outbox.deliver("a thread needs your answer", "carrier", { kind: "needs_input", thread: "t2" });
	const pass = async () => {
		await relay.pass();
		clock.t += 2000;
	};
	return { store, alarms, pass, held: () => store.wakes.held(null).map((h) => h.deliveryId) };
}

describe("a failure that proves nothing was taken releases the news for the retry", () => {
	test.each([503, 429, 404])("HTTP %d, then accepted", async (status) => {
		let now: number = status;
		const h = hook(() => now);
		const w = world(h.port);
		await w.pass();
		expect(w.held()).toEqual(["note:a"]);
		expect(w.store.fresh.webhookClaims()).toEqual([]);
		expect(w.store.wakes.find("carrier")).toMatchObject({ status: "pending", attempts: 1 });
		now = 202;
		await w.pass();
		expect(h.seen.at(-1)).toContain("the held note");
		expect(w.store.wakes.isDelivered("note:a")).toBe(true);
	});

	test("a refused connection, then a receiver that is up again", async () => {
		const down = hook(() => 202);
		await down.stop();
		const w = world(down.port);
		await w.pass();
		expect(w.held()).toEqual(["note:a"]);
		expect(w.store.fresh.webhookClaims()).toEqual([]);
		const up = hook(() => 202, down.port);
		await w.pass();
		expect(up.seen).toHaveLength(1);
		expect(up.seen[0]).toContain("the held note");
		expect(w.store.wakes.isDelivered("note:a")).toBe(true);
	});

	test("a receiver that keeps refusing still dead-letters the wake at its limit, and its news stays held for another", async () => {
		const h = hook(() => 503);
		const w = world(h.port);
		for (let i = 0; i < 4; i++) await w.pass();
		expect(h.seen).toHaveLength(2);
		expect(w.store.wakes.find("carrier")).toMatchObject({ status: "dead_letter", attempts: 2 });
		expect(w.held()).toEqual(["note:a"]);
		expect(w.alarms.filter((k) => k.startsWith("wake-news-"))).toEqual([]);
	});
});

test.each([500, 502, 504])(
	"HTTP %d proves nothing: the news goes at most once, and an alarm names it once the wake ends",
	async (status) => {
		let now: number = status;
		const h = hook(() => now);
		const w = world(h.port);
		await w.pass();
		expect(w.held()).toEqual([]);
		now = 202;
		await w.pass();
		expect(w.store.wakes.find("carrier")?.status).toBe("delivered");
		for (let i = 0; i < 3; i++) await w.pass();
		expect(h.seen.filter((m) => m.includes("the held note"))).toHaveLength(1);
		expect(w.alarms.filter((k) => k.startsWith("wake-news-unconfirmed:carrier:"))).toHaveLength(1);
	},
);
