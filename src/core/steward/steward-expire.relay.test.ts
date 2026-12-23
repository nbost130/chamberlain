/** #212: once a wake is expired, the relay makes no first attempt at a replay of it, wherever the replay was waiting. (Probes from the reviews.) */
import { expect, test } from "bun:test";
import { testRelayLock } from "../../testing/lock.ts";
import { useStewardSwitchFixtures } from "../../testing/steward-switch-fixtures.ts";
import { preparationFailed } from "../delivery/preflight.ts";
import { createRelay } from "../delivery/relay.ts";
import type { RelayDeps } from "../delivery/relay-ctx.ts";
import type { Store } from "../store/store.ts";
import { runExpire } from "./steward-expire.ts";
import { transferPass } from "./steward-transfer.ts";

const { switchWorld } = useStewardSwitchFixtures();
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = 1_700_000_000_000;
const SWITCHED = T0 + 10 * HOUR;

const expire = (s: Store, hours: number, now: number) =>
	expect(runExpire(s, ["--gen", "1", "--older-than", String(hours), "--live"], () => {}, now)).toBe(0);

/** A generation 1 with `old` wakes (10h) and `recent` ones (1h) at the switch, all held for replay, and a relay on a clock of its own. */
function setup(old: number, recent: number, wake: Partial<RelayDeps["wake"]> = {}) {
	const f = switchWorld(T0);
	const olds = Array.from({ length: old }, (_, i) => f.land(`old-${i}`, T0));
	const recents = Array.from({ length: recent }, (_, i) => f.land(`recent-${i}`, T0 + 9 * HOUR));
	f.switchTo("g2", SWITCHED);
	f.s.wakes.cancel(f.s.steward.transfer(1)!.noticeId, SWITCHED);
	transferPass(f.s, SWITCHED);
	const posts: string[] = [];
	const clock = { t: SWITCHED + 1 };
	const relay = createRelay({
		store: f.s,
		lock: testRelayLock(f.s),
		now: () => clock.t,
		retryAfterMs: () => 1,
		gate: () => "idle",
		log: () => {},
		alarm: () => {},
		wake: {
			ready: () => true,
			send: async (_id, message) => {
				posts.push(message);
				return { ok: true, status: 202 };
			},
			...wake,
		},
	});
	const replayOf = (id: number) => f.s.wakes.find(`transfer:${id}:g1`);
	return { ...f, olds, recents, posts, clock, relay, replayOf };
}

test("held: expired replays, more than a digest of them, are given up in the pass that sends the wake still owed", async () => {
	const w = setup(12, 1);
	expire(w.s, 5, w.clock.t);
	await w.relay.pass();
	expect(w.posts).toHaveLength(1);
	expect(w.posts[0]).toContain("payload of recent-0");
	expect(w.posts[0]).not.toContain("payload of old");
	expect(w.replayOf(w.recents[0]!)?.status).toBe("delivered");
	expect(w.olds.every((id) => w.replayOf(id)?.status === "cancelled")).toBe(true);
});

test("held: when every replay is expired nothing is sent", async () => {
	const w = setup(3, 0);
	expire(w.s, 0, w.clock.t);
	await w.relay.pass();
	expect(w.posts).toEqual([]);
	expect(w.heldIds()).toEqual([]);
});

test("composed: a replay that waited out a failed preflight is cancelled, not sent, once it is expired", async () => {
	let up = false;
	const w = setup(1, 0, { prepare: async () => (up ? { ok: true } : preparationFailed("unreachable")) });
	await w.relay.pass();
	expect(w.replayOf(w.olds[0]!)).toMatchObject({ status: "pending", attempts: 0 });
	w.clock.t += 2;
	expire(w.s, 0, w.clock.t);
	up = true;
	await w.relay.pass();
	expect(w.posts).toEqual([]);
	expect(w.replayOf(w.olds[0]!)).toMatchObject({ status: "cancelled", attempts: 0 });
});

test("composed: an expiry committed while the preflight is running stops the first attempt", async () => {
	const w: ReturnType<typeof setup> = setup(1, 0, {
		prepare: async () => {
			expire(w.s, 0, w.clock.t);
			return { ok: true };
		},
	});
	await w.relay.pass();
	expect(w.posts).toEqual([]);
	expect(w.replayOf(w.olds[0]!)).toMatchObject({ status: "cancelled", attempts: 0 });
});

test("composed: a digest that still carries one owed wake goes whole", async () => {
	let up = false;
	const w = setup(4, 1, { prepare: async () => (up ? { ok: true } : preparationFailed("unreachable")) });
	await w.relay.pass();
	w.clock.t += 2;
	expire(w.s, 5, w.clock.t);
	up = true;
	await w.relay.pass();
	expect(w.posts).toHaveLength(1);
	expect(w.posts[0]).toContain("payload of recent-0");
});

test("attempted: a replay whose first send failed is still retried after it is expired", async () => {
	let calls = 0;
	const w = setup(1, 0, {
		send: async () => (++calls === 1 ? { ok: false, status: 503 } : { ok: true, status: 202 }),
	});
	await w.relay.pass();
	expire(w.s, 0, ++w.clock.t);
	expect(transferPass(w.s, ++w.clock.t)).toMatchObject({ dropped: 0, closed: 1 });
	await w.relay.pass();
	expect(w.replayOf(w.olds[0]!)).toMatchObject({ status: "delivered", attempts: 2 });
});

test("a pass looks at the next digest's replays, not the whole backlog", async () => {
	const reads = async (backlog: number) => {
		const w = setup(0, backlog);
		const real = w.s.steward.itemsOfTransfer;
		let n = 0;
		w.s.steward.itemsOfTransfer = (gen) => {
			n++;
			return real(gen);
		};
		await w.relay.pass();
		expect(w.posts).toHaveLength(1);
		return n;
	};
	expect(await reads(60)).toBe(await reads(6));
});

test("retention keeps the roots of an open transfer, so no new row can take a root's id and hold the transfer open", () => {
	const w = setup(1, 0);
	const later = SWITCHED + 32 * DAY;
	expire(w.s, 0, later);
	w.s.wakes.prune(later - 30 * DAY);
	expect(w.s.wakes.byId(w.olds[0]!)?.deliveryId).toBe("old-0");
	expect(transferPass(w.s, later)).toMatchObject({ dropped: 1, closed: 1 });
	w.s.wakes.prune(later - 30 * DAY);
	expect(w.s.wakes.byId(w.olds[0]!)).toBeUndefined();
});
