/**
 * #155: the four findings left after #154, each with a test that fails on the code before. The setup is the reviewer's probe: the real relay and a
 * real SQLite outbox around the fresh transport, a fake T3 behind it, rights and continuity files so a wake really goes fresh.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRelay } from "../../core/delivery/relay.ts";
import { openLoopsPath, recentConversationPath } from "../../core/steward/fresh-context.ts";
import { rightsEpoch } from "../../core/steward/rights-sent.ts";
import { testRelayLock } from "../../testing/lock.ts";
import { memStore } from "../../testing/store.ts";
import { freshWake, LANDING_GRACE_MS, type TransportRecord } from "./fresh-wake.ts";
import { wakeTransports } from "./index.ts";
import type { WakeSend } from "./ping.ts";

const STEP = 30_001;
const OLD_KEY = "t3:wake-transport";
const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const state = mkdtempSync(`${tmpdir()}/chamberlain-r3-`);
dirs.push(state);
writeFileSync(openLoopsPath(state), "- Review the test queue.");
writeFileSync(recentConversationPath(state), "The Steward is handling the test queue.");

function rig(max = 3) {
	let t = 10_000;
	const store = memStore();
	const web: { id: string; text: string }[] = [];
	const rpc: { id: string; text: string; thread: string }[] = [];
	const asked: string[] = [];
	const events: { e: string; id: unknown }[] = [];
	const alarms: string[] = [];
	const s = {
		busy: false,
		webOK: true,
		rpcOutcome: "sent" as WakeSend["outcome"],
		projection: (_thread: string, _id: string): "yes" | "no" | "unknown" => "unknown",
	};
	const transports = wakeTransports(store);
	const wake = freshWake(
		{
			ready: () => true,
			prepare: async () => ({ ok: true as const }),
			send: async (id, text) => {
				web.push({ id, text });
				return { ok: s.webOK };
			},
		},
		{
			enabled: () => true,
			template: () => "{{body.message}}",
			steward: () => "new",
			send: async (thread, text, id, o) => {
				if (s.rpcOutcome !== "unsent") {
					o.onDispatch();
					rpc.push({ id, text, thread });
				}
				return { outcome: s.rpcOutcome, detail: "fixture" };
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
	const stamp = () => ({
		steward: "new",
		session: "s1",
		hash: "h",
		at: "now",
		full: true as const,
		epoch: rightsEpoch(store),
	});
	/** A pointer stamp: the wake depends on the rights, which the relay then supplies inline. */
	const pointerStamp = () => {
		const { full: _full, ...pointer } = stamp();
		return pointer;
	};
	const relay = createRelay({
		store,
		wake,
		lock: testRelayLock(store),
		gate: () => (s.busy ? "busy" : "idle"),
		freshContext: { policy: "every-wake", thresholdTokens: 120_000, state },
		rightsInline: true,
		rightsNow: async () => ({
			steward: "new",
			session: "s1",
			hash: "h",
			wake: (id: string) => ({ message: `rights for ${id}`, text: "Rights for this fixture.", stamp: stamp() }),
		}),
		log: (e, data) => events.push({ e, id: data?.deliveryId }),
		alarm: (key) => alarms.push(key),
		now: () => t,
		retryAfterMs: () => 1,
		maxAttempts: max,
	});
	const row = (id: string) => store.wakes.find(id)!;
	return {
		store,
		s,
		web,
		rpc,
		asked,
		events,
		alarms,
		row,
		transports,
		pass: () => relay.pass(),
		advance: (by = STEP) => {
			t += by;
		},
		now: () => t,
		attempt: (id: string) => store.wakes.beginAttempt(row(id).id, t),
		enqueue: (id: string, kind = "sweep", rights = false) =>
			store.wakes.enqueue({
				deliveryId: id,
				message: `text of ${id}`,
				queuedAt: t,
				kind,
				...(rights ? { rights: [pointerStamp()] } : {}),
			}),
		hold: (id: string) =>
			store.wakes.hold({ deliveryId: id, message: `news text ${id}`, queuedAt: t, kind: "turn_ended" }),
		dispatched: (thread?: string): TransportRecord => ({
			via: "rpc",
			at: t,
			dispatchedAt: t,
			...(thread ? { thread } : {}),
		}),
	};
}

test("1: after one real failed send, a crash before the final send does not dead-letter the wake: a counted attempt is spent only by a send started in it", async () => {
	const r = rig(2);
	r.enqueue("crashes-after-first");
	r.s.webOK = false;
	r.transports.put("crashes-after-first", { via: "webhook", at: r.now() });
	await r.pass();
	expect(r.web).toHaveLength(1);
	expect(r.row("crashes-after-first")).toMatchObject({ status: "pending", attempts: 1 });
	r.advance();
	r.attempt("crashes-after-first"); // attempt 2 is counted, and the process dies before its send starts
	r.s.webOK = true;
	await r.pass();
	expect(r.events.some(({ e }) => e === "deliver-attempt-refunded")).toBe(true);
	expect(r.row("crashes-after-first")).toMatchObject({ status: "delivered" });
	expect(r.web).toHaveLength(2);
});

test("1: a send that WAS started in the last counted attempt, then a crash, still spends it and dead-letters at the limit", async () => {
	const r = rig(1);
	r.enqueue("started");
	r.attempt("started");
	r.transports.put("started", { via: "webhook", at: r.now(), attemptedAt: r.now() });
	await r.pass();
	expect(r.row("started")).toMatchObject({ status: "dead_letter" });
	expect(r.web).toEqual([]);
});

test("2: the real pre-upgrade key (one entry holding every wake's record) is read: a record with no thread is unknown, and the old Steward's receipt is not missed", async () => {
	const r = rig();
	r.enqueue("legacy-disk", "needs_input", true);
	r.attempt("legacy-disk");
	r.store.state.set(OLD_KEY, { "legacy-disk": r.dispatched() });
	r.s.projection = (thread) => (thread === "old" ? "yes" : "no");
	r.advance(LANDING_GRACE_MS + STEP);
	for (let i = 0; i < 4; i++) {
		await r.pass();
		r.advance();
	}
	// asked of the thread the relay knows, and the message is not there: that proves nothing, so the wake waits and nothing is sent again
	expect(r.asked.length).toBeGreaterThan(0);
	expect(r.row("legacy-disk")).toMatchObject({ status: "pending" });
	expect([...r.web, ...r.rpc]).toEqual([]);
	// the current thread showing it IS proof it landed
	r.s.projection = () => "yes";
	await r.pass();
	expect(r.row("legacy-disk")).toMatchObject({ status: "delivered" });
	expect([...r.web, ...r.rpc]).toEqual([]);
});

test("2: a record found only under the old key is used as it is, moves to its own key when written, and the old entry empties as its records go", async () => {
	const r = rig();
	const rec = r.dispatched("old");
	r.store.state.set(OLD_KEY, { a: rec, b: { ...rec, at: 1 } });
	expect(r.transports.get("a")).toMatchObject({ thread: "old" });
	r.transports.put("a", { ...rec, carried: [] });
	expect(r.store.state.get(`${OLD_KEY}:a`)).toBeDefined();
	expect(Object.keys(r.store.state.get<object>(OLD_KEY) ?? {})).toEqual(["b"]);
	r.transports.sweep((id) => id === "b");
	expect(r.store.state.get(OLD_KEY)).toBeUndefined();
});

test("3: news the accepted RPC carried is bound delivered by its receipt, exactly once; news queued after that dispatch stays held and goes later", async () => {
	const r = rig();
	r.s.busy = true;
	r.s.rpcOutcome = "unknown";
	r.hold("before");
	r.enqueue("original", "needs_input", true);
	await r.pass();
	expect(r.rpc.map((p) => p.id)).toEqual(["original"]);
	expect(r.rpc[0]?.text).toContain("news text before");
	expect(r.row("original")).toMatchObject({ status: "pending" });
	r.advance();
	r.hold("after");
	r.s.projection = (thread, id) => (thread === "new" && id === "original" ? "yes" : "no");
	await r.pass();
	expect(r.row("original")).toMatchObject({ status: "delivered" });
	expect(r.store.wakes.isDelivered("before")).toBe(true);
	expect(r.store.wakes.isDelivered("after")).toBe(false);
	expect(r.rpc).toHaveLength(1);
	r.s.busy = false;
	r.s.rpcOutcome = "sent";
	r.advance();
	await r.pass();
	expect(r.store.wakes.isDelivered("after")).toBe(true);
	const texts = [...r.rpc, ...r.web].map((p) => p.text);
	expect(texts.filter((x) => x.includes("news text before"))).toHaveLength(1);
	expect(texts.filter((x) => x.includes("news text after"))).toHaveLength(1);
});

test("4: a wake that waits and waits while other wakes deliver normally raises its own alarm, and only for itself", async () => {
	const r = rig();
	r.enqueue("unconfirmed");
	r.attempt("unconfirmed");
	r.transports.put("unconfirmed", r.dispatched("old"));
	r.advance(LANDING_GRACE_MS);
	let read = 0;
	r.s.projection = (_thread, id) => (id === "unconfirmed" && ++read % 2 ? "no" : "unknown");
	for (let n = 0; n < 70; n++) {
		r.enqueue(`other-${n}`);
		await r.pass();
		r.advance();
	}
	expect(r.row("unconfirmed")).toMatchObject({ status: "pending", attempts: 1 });
	expect(r.row("other-69")).toMatchObject({ status: "delivered" });
	expect(r.events.filter(({ e, id }) => e === "deliver-waiting" && id === "unconfirmed").length).toBeGreaterThan(0);
	expect(r.alarms.filter((k) => k.startsWith("wake-held:"))).toEqual(["wake-held:unconfirmed"]);
});

test("4: a wake that is held only briefly raises no alarm", async () => {
	const r = rig();
	r.enqueue("brief");
	r.attempt("brief");
	r.transports.put("brief", r.dispatched("old"));
	r.advance(LANDING_GRACE_MS);
	r.s.projection = () => "unknown";
	await r.pass();
	r.advance();
	r.s.projection = () => "no";
	await r.pass();
	expect(r.row("brief")).toMatchObject({ status: "delivered" });
	expect(r.alarms.filter((k) => k.startsWith("wake-held:"))).toEqual([]);
});
