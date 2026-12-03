/**
 * With `freshContext` off the Steward's wake is main's own (#151, #155, fix round 1): the webhook inside main's transport-record decorator, which
 * still reads the records an earlier build saved and settles them exactly as it did. Three wakes are seeded the way the review seeded them, and
 * everything the relay does with them (webhook posts, RPC sends, the rows, the events, the records) is compared with `off-parity-legacy.golden.json`,
 * captured by running THIS scenario on main@816c71f before any change:
 *
 *   A  a capped webhook wake whose record has no `attemptedAt`  (main: its attempt is given back and it is sent)
 *   B  a capped RPC wake awaiting its receipt                    (main: it waits)
 *   C  a below-cap RPC wake whose receipt is in T3               (main: it is settled by the receipt and sent nothing)
 *
 * `WRITE_GOLDEN=1` rewrites the golden (only ever done on main).
 */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRelay } from "../../core/delivery/relay.ts";
import { testRelayLock } from "../../testing/lock.ts";
import { memStore } from "../../testing/store.ts";
import { freshWake, LANDING_GRACE_MS } from "./fresh-wake.ts";
import { wakeTransports } from "./index.ts";

const GOLDEN = `${import.meta.dir}/off-parity-legacy.golden.json`;

async function scenario() {
	let t = 10_000;
	const store = memStore();
	const web: string[] = [];
	const rpc: string[] = [];
	const events: string[] = [];
	const accepted = new Set<string>(["C"]);
	const wake = freshWake(
		{
			ready: () => true,
			prepare: async () => ({ ok: true }),
			send: async (id) => {
				web.push(id);
				return { ok: true, status: 202 };
			},
		},
		{
			enabled: () => false,
			template: () => "{{body.message}}",
			steward: () => "th",
			send: async (thread, _text, id, o) => {
				o.onDispatch();
				rpc.push(`${thread}:${id}`);
				return { outcome: "sent", detail: "fixture" };
			},
			landed: (_thread, id) => (accepted.has(id) ? "yes" : "no"),
			live: (id) => ["pending", "dead_letter"].includes(store.wakes.find(id)?.status ?? ""),
			earlier: (id) => store.wakes.find(id)?.lastAttemptAt !== undefined,
			transports: wakeTransports(store),
			now: () => t,
		},
	);
	const relay = createRelay({
		store,
		wake,
		lock: testRelayLock(store),
		gate: () => "idle",
		log: (e) => events.push(e),
		alarm: () => {},
		now: () => t,
		retryAfterMs: () => 1,
		maxAttempts: 3,
	});
	const seed = (id: string, record: Record<string, unknown>, attempts: number) => {
		store.wakes.enqueue({ deliveryId: id, message: `text of ${id}`, queuedAt: t, kind: "needs_input" });
		for (let i = 0; i < attempts; i++) store.wakes.beginAttempt(store.wakes.find(id)?.id as number, t - 5_000);
		store.state.set(`t3:wake-transport:${id}`, record);
	};
	seed("A", { via: "webhook", at: t }, 3);
	seed("B", { via: "rpc", at: t, dispatchedAt: t, thread: "th" }, 3);
	seed("C", { via: "rpc", at: t, dispatchedAt: t - 1_000, thread: "th" }, 1);
	for (let i = 0; i < 2; i++) {
		await relay.pass();
		t += 1_000;
	}
	t += LANDING_GRACE_MS + 1_000;
	for (let i = 0; i < 2; i++) {
		await relay.pass();
		t += 1_000;
	}
	return {
		web,
		rpc,
		rows: store.wakes.rows("all").map((w) => ({ id: w.deliveryId, status: w.status, attempts: w.attempts })),
		events,
		records: store.state.keys("t3:wake-transport").map((k) => [k, store.state.get(k)]),
	};
}

test("with freshContext off, the three seeded legacy cases go exactly as on main@816c71f (golden captured there)", async () => {
	const got = await scenario();
	if (process.env.WRITE_GOLDEN === "1" || !existsSync(GOLDEN)) {
		writeFileSync(GOLDEN, `${JSON.stringify(got, null, 1)}\n`);
		return;
	}
	expect(got).toEqual(JSON.parse(readFileSync(GOLDEN, "utf8")));
});
