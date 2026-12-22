/** A reading taken before a session's first turn completed is measured again once it has, even when the Steward runs its turns back to back. */

import { expect, test } from "bun:test";
import { assistant, hook, measure } from "../../testing/core-steward-health-fixtures.ts";
import { memStore } from "../../testing/store.ts";
import { HEALTH_CONFIG as C } from "./steward-health-config.ts";
import { healthTicker } from "./steward-health-ticker.ts";

const MIN = 60_000;

/** One reading per call, with the turn facts the engine's probe gives; `tokens` is known only while the Steward is idle, as on Antigravity. */
function turnsRig() {
	const store = memStore();
	const s = { now: Date.parse("2026-12-22T12:07:06Z"), pending: false, completed: undefined as number | undefined };
	let collected = 0;
	const tick = healthTicker({
		store,
		now: () => s.now,
		session: () => ({ session: "s1", pending: s.pending, completedTurn: s.completed }),
		collect: async () => {
			collected++;
			const h = {
				...(await measure([hook(1, false), assistant(10_000)], "s1", s.now)),
				contextSession: "s1",
				contextPending: s.pending,
				completedTurn: s.completed,
			};
			return s.pending || s.completed === undefined ? { ...h, tokens: undefined } : h;
		},
	});
	const next = async (pending: boolean, completed?: number) => {
		Object.assign(s, { now: s.now + MIN, pending, completed });
		await tick();
		return collected;
	};
	return {
		next,
		skip: (ms: number) => {
			s.now += ms;
		},
	};
}

test("a session measured before its first turn began is measured again once that turn completes", async () => {
	const { next } = turnsRig();
	expect(await next(false)).toBe(1);
	expect(await next(true)).toBe(1);
	expect(await next(true, 1)).toBe(2);
	expect(await next(true, 2)).toBe(2);
	// Idle at last: the context size that was missing is read, once.
	expect(await next(false, 3)).toBe(3);
	expect(await next(true, 3)).toBe(3);
	expect(await next(false, 4)).toBe(3);
});

test("a reading that already had a completed turn and the context size waits for the hour when its turn ends", async () => {
	const { next } = turnsRig();
	expect(await next(true)).toBe(1);
	expect(await next(false, 1)).toBe(2);
	expect(await next(true, 1)).toBe(2);
	expect(await next(false, 2)).toBe(2);
});

test("turns back to back, never idle: measured again once after the first completes, then hourly", async () => {
	const { next, skip } = turnsRig();
	expect(await next(true)).toBe(1);
	expect(await next(true)).toBe(1);
	expect(await next(true, 1)).toBe(2);
	expect(await next(true, 5)).toBe(2);
	skip(C.intervalMs);
	expect(await next(true, 6)).toBe(3);
});
