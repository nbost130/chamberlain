/**
 * The fresh wake transport (fresh-wake.ts) under the real relay and a real SQLite outbox: the review rounds of #153, each with a test that
 * fails on the code it replaced. The setup is the reviewer's: a fake T3 behind the transport, the relay's own attempt accounting around it.
 */
import { expect, test } from "bun:test";
import { preparationFailed } from "../../core/delivery/preflight.ts";
import { createRelay } from "../../core/delivery/relay.ts";
import { testRelayLock } from "../../testing/lock.ts";
import { memStore } from "../../testing/store.ts";
import { freshWake, LANDING_GRACE_MS, type TransportRecord } from "./fresh-wake.ts";
import { wakeTransports } from "./index.ts";

const STEP = 30_001;
const KEY = "t3:wake-transport:";

function rig(maxAttempts = 3) {
	let t = 10_000;
	const store = memStore();
	const rpc: string[] = [];
	const web: string[] = [];
	const asked: string[] = [];
	const logs: string[] = [];
	const writes: { key: string; value: unknown }[] = [];
	const set = store.state.set.bind(store.state);
	store.state.set = (key, value) => {
		writes.push({ key, value });
		set(key, value);
	};
	const s = {
		enabled: true,
		webOK: true,
		busy: false,
		projection: (_thread: string, _id: string): "yes" | "no" | "unknown" => "unknown",
	};
	const transports = wakeTransports(store);
	const wake = freshWake(
		{
			ready: () => true,
			prepare: async () => preparationFailed("auth").reason && { ok: true },
			send: async (id) => {
				web.push(id);
				return { ok: s.webOK };
			},
		},
		{
			enabled: () => s.enabled,
			template: () => "{{body.message}}",
			steward: () => "new",
			send: async (thread, _text, id, o) => {
				o.onDispatch();
				rpc.push(`${thread}:${id}`);
				return { outcome: "sent", detail: "fixture" };
			},
			landed: (thread, id) => {
				asked.push(`${thread}:${id}`);
				return s.projection(thread, id);
			},
			live: (id) => ["pending", "dead_letter"].includes(store.wakes.find(id)?.status ?? ""),
			earlier: (id) => store.wakes.find(id)?.lastAttemptAt !== undefined,
			transports,
			now: () => t,
		},
	);
	const relay = createRelay({
		store,
		wake,
		lock: testRelayLock(store),
		gate: () => (s.busy ? "busy" : "idle"),
		log: (e) => logs.push(e),
		alarm: () => {},
		now: () => t,
		retryAfterMs: () => 1,
		maxAttempts,
	});
	return {
		store,
		relay,
		wake,
		transports,
		s,
		rpc,
		web,
		asked,
		logs,
		writes,
		enqueue: (id: string, kind = "sweep") => store.wakes.enqueue({ deliveryId: id, message: id, queuedAt: t, kind }),
		attempt: (id: string) => store.wakes.beginAttempt(store.wakes.find(id)?.id as number, t),
		row: (id: string) => store.wakes.find(id),
		seed: (id: string, rec: TransportRecord) => transports.put(id, rec),
		advance: (by: number) => {
			t += by;
		},
		now: () => t,
	};
}

const dispatched = (r: ReturnType<typeof rig>, thread = "old"): TransportRecord => ({
	via: "rpc",
	at: r.now(),
	dispatchedAt: r.now(),
	thread,
});

test("1: a crash on the last counted attempt does not dead-letter a wake nothing was sent for, once the projection recovers", async () => {
	const r = rig(1);
	r.enqueue("crashed");
	r.attempt("crashed");
	r.seed("crashed", { via: "rpc", at: r.now() });
	await r.relay.pass();
	r.advance(LANDING_GRACE_MS + STEP);
	r.s.projection = () => "no";
	await r.relay.pass();
	expect(r.row("crashed")).toMatchObject({ status: "delivered" });
	expect(r.rpc).toEqual(["new:crashed"]);
	expect(r.logs).toContain("deliver-attempt-refunded");
});

test("1: a dispatch that WAS started and then failed still dead-letters at its limit (the budget is for real sends)", async () => {
	const r = rig(1);
	r.s.webOK = false;
	r.enqueue("sent-and-failed");
	await r.relay.pass();
	expect(r.row("sent-and-failed")).toMatchObject({ status: "dead_letter" });
	expect(r.web).toEqual(["sent-and-failed"]);
});

test("1: T3's record readable at preparation and unreadable at send spends no attempt, however many times", async () => {
	const r = rig(3);
	r.enqueue("flaky");
	r.attempt("flaky");
	r.seed("flaky", dispatched(r));
	let reads = 0;
	r.s.projection = () => (++reads % 2 ? "no" : "unknown");
	r.advance(LANDING_GRACE_MS);
	for (let i = 0; i < 20; i++) {
		await r.relay.pass();
		r.advance(STEP);
	}
	expect(r.row("flaky")?.status).not.toBe("dead_letter");
	expect(r.row("flaky")?.attempts ?? 0).toBeLessThanOrEqual(2);
	r.s.projection = () => "no";
	await r.relay.pass();
	r.advance(STEP);
	await r.relay.pass();
	expect(r.row("flaky")).toMatchObject({ status: "delivered" });
});

test("2: a receipt settles only the wake that was dispatched: news queued after it stays held and goes in a later wake", async () => {
	const r = rig();
	r.enqueue("seen", "needs_input");
	r.attempt("seen");
	r.seed("seen", dispatched(r));
	r.s.busy = true;
	await r.relay.pass();
	expect(
		r.store.wakes.hold({ deliveryId: "new-news", queuedAt: r.now(), message: "never sent news", kind: "turn_ended" }),
	).toBe(true);
	r.s.projection = () => "yes";
	r.advance(STEP);
	await r.relay.pass();
	expect(r.row("seen")).toMatchObject({ status: "delivered" });
	expect(r.store.wakes.isDelivered("new-news")).toBe(false);
	expect(r.store.wakes.held().map((h) => h.deliveryId)).toContain("new-news");
	expect(r.logs).not.toContain("news-carried");
	expect([...r.rpc, ...r.web]).toEqual([]);
});

test("3: a webhook that accepted a wake while the feature was off, reply lost, stays on the webhook when an operator retries it with the feature on", async () => {
	const r = rig(1);
	r.s.enabled = false;
	r.s.webOK = false;
	r.enqueue("web-off");
	await r.relay.pass();
	expect(r.row("web-off")).toMatchObject({ status: "dead_letter" });
	expect(r.web).toEqual(["web-off"]);
	expect(r.transports.get("web-off")).toBeUndefined();
	expect(r.store.wakes.retry("web-off")).toBe("dead_letter");
	// the retry keeps its history: the budget is fresh, the time of the last attempt is not forgotten
	expect(r.row("web-off")).toMatchObject({ status: "pending", attempts: 0 });
	expect(r.row("web-off")?.lastAttemptAt).toBeDefined();
	r.s.enabled = true;
	r.s.webOK = true;
	r.advance(STEP);
	await r.relay.pass();
	expect(r.rpc).toEqual([]);
	expect(r.web).toEqual(["web-off", "web-off"]);
	expect(r.transports.get("web-off")).toMatchObject({ via: "webhook" });
});

test("4: a record from before the upgrade, with no thread, is never taken as 'not landed': the old Steward's receipt is not missed", async () => {
	const r = rig();
	r.enqueue("legacy");
	r.attempt("legacy");
	r.seed("legacy", { via: "rpc", at: r.now(), dispatchedAt: r.now() });
	r.s.projection = (thread) => (thread === "old" ? "yes" : "no");
	r.advance(LANDING_GRACE_MS + STEP);
	for (let i = 0; i < 5; i++) {
		await r.relay.pass();
		r.advance(STEP);
	}
	expect(r.rpc).toEqual([]);
	expect(r.row("legacy")).toMatchObject({ status: "pending" });
	// the current thread showing it IS proof it landed
	r.s.projection = () => "yes";
	await r.relay.pass();
	expect(r.row("legacy")).toMatchObject({ status: "delivered" });
	expect(r.rpc).toEqual([]);
});

test("5: a write touches one wake's record, however many dead letters wait, and a settled wake's record is swept", async () => {
	const r = rig(1);
	r.s.webOK = false;
	for (let n = 0; n < 210; n++) {
		r.enqueue(`dead-${n}`);
		r.advance(60_000);
		await r.relay.pass();
	}
	expect(r.store.wakes.rows("dead_letter")).toHaveLength(210);
	const mine = r.writes.filter((w) => w.key.startsWith(KEY));
	// the choice, then the mark that a send was started: two small records per wake, never a record of the others
	expect(mine).toHaveLength(420);
	for (const w of mine) expect(w.value).toMatchObject({ via: "webhook" });
	for (const w of mine)
		expect(
			Object.keys(w.value as object)
				.sort()
				.join(),
		).toMatch(/^at,(attemptedAt,)?via$/);
	// every dead letter is live, so none is swept; a delivered wake's, three days later, is
	r.s.webOK = true;
	r.enqueue("ok");
	await r.relay.pass();
	expect(r.row("ok")).toMatchObject({ status: "delivered" });
	r.advance(4 * 24 * 60 * 60_000);
	r.enqueue("later");
	await r.relay.pass();
	expect(r.transports.get("ok")).toBeUndefined();
	expect(r.transports.get("dead-0")).toBeDefined();
	expect(r.transports.get("dead-209")).toBeDefined();
});
