/** A new Steward session is measured at once, not at the next hourly check (#171). */

import { expect, test } from "bun:test";
import { assistant, fakeId, hook, measure, queued, row, session } from "../../testing/core-steward-health-fixtures.ts";
import { memStore } from "../../testing/store.ts";
import { type Health, readHealth } from "./steward-health.ts";
import { HEALTH_CONFIG as C } from "./steward-health-config.ts";
import { healthTicker } from "./steward-health-ticker.ts";

const MIN = 60_000;
const boundary = () => row({ type: "system", subtype: "compact_boundary", timestamp: "new" });

/** A reading of `contextSession`, the way guardedHealth stamps one: a thread, the probe's session, and the transcript's own. */
const reading = async (
	contextSession: string,
	lines: string[],
	now: number,
	contextPending?: boolean,
): Promise<Health> => ({
	...(await measure([boundary(), ...lines, assistant(10_000)], contextSession, now)),
	thread: "steward",
	contextSession,
	...(contextPending ? { contextPending } : {}),
});

function rig(sessions: { now: number; live: string | undefined; lines: string[]; pending?: boolean }) {
	const store = memStore();
	let collected = 0;
	const handoffs: string[] = [];
	const tick = healthTicker({
		store,
		now: () => sessions.now,
		session: () => ({ session: sessions.live, pending: sessions.pending }),
		collect: () => {
			collected++;
			return reading(sessions.live ?? session, sessions.lines, sessions.now, sessions.pending);
		},
		handoff: (_h, s) => {
			handoffs.push(s);
		},
	});
	return { store, tick, handoffs, collected: () => collected };
}

test("a session that differs from the stored reading's is measured at once, and the reading names it", async () => {
	const s = { now: Date.parse("2026-12-15T00:00:00Z"), live: "s1" as string | undefined, lines: [hook(1, false)] };
	const r = rig(s);
	await r.tick();
	expect(readHealth(r.store)?.contextSession).toBe("s1");
	s.now += 5 * MIN;
	await r.tick();
	expect(r.collected()).toBe(1);
	s.live = "s2";
	await r.tick();
	expect(r.collected()).toBe(2);
	expect(readHealth(r.store)).toMatchObject({ contextSession: "s2", at: new Date(s.now).toISOString() });
	// Measured again for the new session only once: the same session waits for the hour.
	s.now += 5 * MIN;
	await r.tick();
	expect(r.collected()).toBe(2);
	s.now += C.intervalMs;
	await r.tick();
	expect(r.collected()).toBe(3);
});

test("an unreadable session, or a stored reading that never had one, does not measure every minute", async () => {
	const s = { now: Date.parse("2026-12-15T00:00:00Z"), live: undefined as string | undefined, lines: [hook(1, false)] };
	const r = rig(s);
	await r.tick();
	s.now += MIN;
	await r.tick();
	expect(r.collected()).toBe(1);
	// The probe can read a session now, but the stored reading has none to compare: the hourly check stays in charge.
	const stored = readHealth(r.store) as Health;
	delete stored.contextSession;
	r.store.state.set("steward-health", stored);
	s.live = "s9";
	s.now += MIN;
	await r.tick();
	expect(r.collected()).toBe(1);
});

test("measuring a new session starts no second hand-off for a thread told within the hour, and the next hourly check may", async () => {
	const slips = [hook(1), hook(2), hook(3)];
	const s = { now: Date.parse("2026-12-15T00:00:00Z"), live: "s1" as string | undefined, lines: slips };
	const r = rig(s);
	await r.tick();
	expect(r.handoffs).toEqual(["s1"]);
	expect(readHealth(r.store)?.verdict).toBe("HAND OFF");
	// Fresh sessions follow every few minutes while the hand-off wake waits: each is measured, none is told again.
	for (const next of ["s2", "s3", "s4"]) {
		s.now += 10 * MIN;
		s.live = next;
		await r.tick();
		expect(readHealth(r.store)).toMatchObject({ contextSession: next, verdict: "HAND OFF" });
	}
	expect(r.handoffs).toEqual(["s1"]);
	s.now += C.intervalMs;
	s.live = "s5";
	await r.tick();
	expect(r.handoffs).toEqual(["s1", "s5"]);
});

test("a thread that was fine, then slips in a new session, is handed off at once", async () => {
	const s = { now: Date.parse("2026-12-15T00:00:00Z"), live: "s1" as string | undefined, lines: [hook(1, false)] };
	const r = rig(s);
	await r.tick();
	expect(r.handoffs).toEqual([]);
	s.now += 10 * MIN;
	s.live = "s2";
	s.lines = [hook(1), hook(2), hook(3)];
	await r.tick();
	expect(r.handoffs).toEqual(["s2"]);
});

test("a different thread's earlier hand-off does not hold this one back", async () => {
	const s = {
		now: Date.parse("2026-12-15T00:00:00Z"),
		live: "s1" as string | undefined,
		lines: [hook(1), hook(2), hook(3)],
	};
	const store = memStore();
	const handoffs: string[] = [];
	let thread = "steward-a";
	const tick = healthTicker({
		store,
		now: () => s.now,
		session: () => ({ session: s.live }),
		collect: async () => ({ ...(await reading(s.live ?? session, s.lines, s.now)), thread }),
		handoff: (_h, id) => {
			handoffs.push(id);
		},
	});
	await tick();
	thread = "steward-b";
	s.now += 10 * MIN;
	s.live = fakeId("c");
	await tick();
	expect(handoffs).toEqual(["s1", fakeId("c")]);
	expect(queued(store)).toHaveLength(0);
});

test("pacing counts from the hand-off that was started, so sessions turning over faster than an hour cannot starve the next one", async () => {
	const s = {
		now: Date.parse("2026-12-15T00:00:00Z"),
		live: "s1" as string | undefined,
		lines: [hook(1), hook(2), hook(3)],
	};
	const r = rig(s);
	await r.tick();
	// A new session every 20 minutes, each measured as HAND OFF: the pace is not moved by them.
	for (const next of ["s2", "s3"]) {
		s.now += 20 * MIN;
		s.live = next;
		await r.tick();
	}
	expect(r.handoffs).toEqual(["s1"]);
	s.now += 20 * MIN;
	s.live = "s4";
	await r.tick();
	expect(r.handoffs).toEqual(["s1", "s4"]);
});

test("a hand-off that did not start does not hold the next one back, and an intervening clean reading does not let it repeat", async () => {
	const store = memStore();
	const s = { now: Date.parse("2026-12-15T00:00:00Z"), live: "s1", lines: [hook(1), hook(2), hook(3)], failing: true };
	const asked: string[] = [];
	const tick = healthTicker({
		store,
		now: () => s.now,
		session: () => ({ session: s.live }),
		collect: () => reading(s.live, s.lines, s.now),
		ask: async () => {
			asked.push(s.live);
			if (s.failing) throw Error("offline");
		},
	});
	await expect(tick()).rejects.toThrow("offline");
	// The question never went out, so the next session is not held back by it.
	s.now += 10 * MIN;
	s.live = "s2";
	s.failing = false;
	await tick();
	expect(asked).toEqual(["s1", "s2"]);
	// Told at s2; a clean reading in s3, then slips again in s4 within the hour: still told once.
	s.now += 10 * MIN;
	s.live = "s3";
	s.lines = [hook(1, false)];
	await tick();
	s.now += 10 * MIN;
	s.live = "s4";
	s.lines = [hook(1), hook(2), hook(3)];
	await tick();
	expect(asked).toEqual(["s1", "s2"]);
});

test("a reading taken while the new session's first turn ran is measured again when that turn ends, once", async () => {
	const s = {
		now: Date.parse("2026-12-15T00:00:00Z"),
		live: "s1" as string | undefined,
		lines: [hook(1, false)],
		pending: false,
	};
	const r = rig(s);
	await r.tick();
	s.now += 10 * MIN;
	s.live = "s2";
	s.pending = true;
	await r.tick();
	expect(r.collected()).toBe(2);
	expect(readHealth(r.store)?.contextPending).toBe(true);
	// Still running: nothing new to measure.
	s.now += MIN;
	await r.tick();
	expect(r.collected()).toBe(2);
	// The turn ends: measured once more, and then the hourly check is back in charge.
	s.now += MIN;
	s.pending = false;
	await r.tick();
	expect(r.collected()).toBe(3);
	expect(readHealth(r.store)?.contextPending).toBeUndefined();
	s.now += MIN;
	await r.tick();
	expect(r.collected()).toBe(3);
});

test("telling the same session again, once the hour is up, does not move the pace for the next one", async () => {
	const s = {
		now: Date.parse("2026-12-15T00:00:00Z"),
		live: "s1" as string | undefined,
		lines: [hook(1), hook(2), hook(3)],
	};
	const r = rig(s);
	await r.tick();
	s.now += C.intervalMs;
	await r.tick();
	// The same session was handed to the outbox again (it knows the id, so nothing is queued): not a new start.
	expect(r.handoffs).toEqual(["s1", "s1"]);
	s.now += 5 * MIN;
	s.live = "s2";
	await r.tick();
	expect(r.handoffs).toEqual(["s1", "s1", "s2"]);
});

test("an urgent context fallback is never held back by a hand-off told within the hour", async () => {
	const store = memStore();
	const s = { now: Date.parse("2026-12-15T00:00:00Z"), live: "s1" };
	const handoffs: string[] = [];
	let fallback: { thread: string; session: string; reason: string } | undefined;
	const tick = healthTicker({
		store,
		now: () => s.now,
		session: () => ({ session: s.live }),
		contextHandoff: () => fallback,
		collect: async () => ({ ...(await reading(s.live, [hook(1), hook(2), hook(3)], s.now)) }),
		handoff: (_h, id) => {
			handoffs.push(id);
		},
	});
	await tick();
	s.now += 10 * MIN;
	s.live = "s2";
	fallback = { thread: "steward", session: "s2", reason: "No context reading for 60 turns." };
	await tick();
	expect(handoffs).toEqual(["s1", "s2"]);
});

test("turns that run back to back: a reading taken before the first one ended is measured again once it has, though a turn is always running", async () => {
	const store = memStore();
	const s = { now: Date.parse("2026-12-22T12:07:06Z"), completed: undefined as number | undefined };
	let collected = 0;
	const tick = healthTicker({
		store,
		now: () => s.now,
		session: () => ({ session: "s1", pending: true, completedTurn: s.completed }),
		collect: async () => {
			collected++;
			return { ...(await reading("s1", [hook(1, false)], s.now, true)), completedTurn: s.completed };
		},
	});
	await tick();
	s.now += MIN;
	await tick();
	expect(collected).toBe(1);
	s.completed = 1;
	s.now += MIN;
	await tick();
	expect(collected).toBe(2);
	// Later turns wait for the hour: the first completed one was all that was missing.
	s.completed = 5;
	s.now += 10 * MIN;
	await tick();
	expect(collected).toBe(2);
	s.now += C.intervalMs;
	await tick();
	expect(collected).toBe(3);
});
