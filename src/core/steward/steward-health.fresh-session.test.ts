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
const reading = async (contextSession: string, lines: string[], now: number): Promise<Health> => ({
	...(await measure([boundary(), ...lines, assistant(10_000)], contextSession, now)),
	thread: "steward",
	contextSession,
});

function rig(sessions: { now: number; live: string | undefined; lines: string[] }) {
	const store = memStore();
	let collected = 0;
	const handoffs: string[] = [];
	const tick = healthTicker({
		store,
		now: () => sessions.now,
		session: () => sessions.live,
		collect: () => {
			collected++;
			return reading(sessions.live ?? session, sessions.lines, sessions.now);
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
		session: () => s.live,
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
