/**
 * Unit regression tests for fresh-context rights stamping and latching (`rights-fresh.ts`, `rights-sent.ts`, `engine-steward.ts`).
 */
import { describe, expect, test } from "bun:test";
import { memStore } from "../../testing/store.ts";
import type { StewardProbe } from "../adapter/adapter-inspect.ts";
import type { RightsSent } from "../decide/decide.ts";
import { CoreRights } from "../engine/engine-core-rights.ts";
import { createStewardCheck } from "../engine/engine-steward.ts";
import { freshStamp, settleFresh } from "./rights-fresh.ts";
import {
	latchRightsSent,
	loadRightsSent,
	openRightsSent,
	parseRightsSent,
	recordOf,
	rightsGap,
	rightsHash,
	rightsHighWater,
	saveRightsSent,
} from "./rights-sent.ts";

const HASH = "a".repeat(64);
const STEWARD = "steward-1";
const AT = "2026-12-08T00:00:00.000Z";

describe("freshStamp and parseRightsSent with freshFrom", () => {
	test("strips pre-fresh used/session/compactions, sets compactions: 0 and freshFrom when contextSession is known", () => {
		const raw = {
			steward: STEWARD,
			session: "s1",
			hash: HASH,
			at: AT,
			used: 224_214,
			compactions: 3,
			epoch: 5,
			full: true as const,
		};
		const stamped = freshStamp(raw, { contextSession: "pt-1", session: "s1" });
		expect(stamped).toEqual({
			steward: STEWARD,
			hash: HASH,
			at: AT,
			epoch: 5,
			full: true,
			compactions: 0,
			freshFrom: { contextSession: "pt-1", session: "s1" },
		});
		const rec = recordOf(stamped);
		expect(parseRightsSent(rec)).toEqual(rec);
	});

	test("without contextSession, omits compactions as well so non-T3 adapters adopt their first baseline cleanly", () => {
		const raw = {
			steward: STEWARD,
			session: "s1",
			hash: HASH,
			at: AT,
			used: 100_000,
			compactions: 4,
			full: true as const,
		};
		expect(freshStamp(raw, { session: "s1" })).toEqual({
			steward: STEWARD,
			hash: HASH,
			at: AT,
			full: true,
			freshFrom: { session: "s1" },
		});
		expect(freshStamp(raw, undefined)).toEqual({
			steward: STEWARD,
			hash: HASH,
			at: AT,
			full: true,
		});
	});

	test("parseRightsSent rejects malformed freshFrom values", () => {
		for (const bad of [
			"pt-1",
			42,
			[],
			{ contextSession: "" },
			{ session: "" },
			{ contextSession: 7 },
			{ session: null },
		]) {
			expect(parseRightsSent({ hash: HASH, freshFrom: bad })).toBeUndefined();
		}
		expect(parseRightsSent({ hash: HASH, freshFrom: {} })).toEqual({ hash: HASH });
	});
});

describe("pre-switch window, latching, and post-switch protections", () => {
	test("queue_after_active window: old contextSession readings are ignored and never latch old peak tokens", () => {
		const rec: RightsSent = {
			hash: HASH,
			steward: STEWARD,
			at: AT,
			epoch: 2,
			compactions: 0,
			freshFrom: { contextSession: "pt-1", session: "s1" },
		};
		// Still on old provider thread with high tokens and old compactions: keep record untouched.
		expect(rightsHighWater(rec, 224_214, 3, "pt-1")).toBe(rec);
		expect(rightsHighWater(rec, 224_214, 3, undefined)).toBe(rec);
		expect(
			rightsGap(rec, {
				steward: STEWARD,
				hash: HASH,
				epoch: 2,
				contextSession: "pt-1",
				session: "s1",
				used: 224_214,
				compactions: 3,
			}),
		).toBeUndefined();
		// Hash or Steward change is still caught even pre-switch.
		expect(
			rightsGap(rec, { steward: STEWARD, hash: "b".repeat(64), epoch: 2, contextSession: "pt-1", session: "s1" }),
		).toContain("rulings changed");
		expect(
			rightsGap(rec, { steward: "steward-2", hash: HASH, epoch: 2, contextSession: "pt-1", session: "s1" }),
		).toContain("Steward thread changed");
	});

	test("Path A + Path C2: keepRightsMark latches used on new contextSession while preserving freshFrom.session until wake latches new session", async () => {
		const store = memStore();
		const initial: RightsSent = {
			hash: HASH,
			steward: STEWARD,
			at: AT,
			epoch: 1,
			compactions: 0,
			freshFrom: { contextSession: "pt-1", session: "s1" },
		};
		store.state.set("rights-sent", initial);
		const logs: [string, unknown][] = [];
		let probe: StewardProbe = { readable: true, contextSession: "pt-1", contextTokens: 224_214, compactions: 2 };
		const check = createStewardCheck({
			privateFile: (n) => (n === "steward-thread" ? STEWARD : undefined),
			exclude: new Set(),
			probe: () => probe,
			rightsSent: openRightsSent(store),
			compactReady: () => false,
			compact: async () => ({ ok: false }),
			log: (e, d) => logs.push([e, d]),
			alarm: () => {},
			raiseAlarm: () => {},
			dry: true,
			compactAt: 500_000,
			compactState: { get: () => undefined, set: () => {} },
			onDecisionsThread: () => {},
		});

		// Pre-switch tick: untouched.
		await check.check();
		expect(loadRightsSent(store)).toEqual(initial);
		expect(logs).toEqual([]);

		// Post-switch tick on pt-2 at 53,780 tokens: latches used, clears contextSession, keeps freshFrom.session.
		probe = { readable: true, contextSession: "pt-2", contextTokens: 53_780, compactions: 0 };
		await check.check();
		expect(loadRightsSent(store)).toEqual({
			hash: HASH,
			steward: STEWARD,
			at: AT,
			epoch: 1,
			compactions: 0,
			used: 53_780,
			freshFrom: { session: "s1" },
		});
		expect(logs).toEqual([]);

		// Continuing wake observes Claude's new session s2: no gap, and latchRightsSent settles session & removes freshFrom.
		const now = {
			steward: STEWARD,
			hash: HASH,
			epoch: 1,
			contextSession: "pt-2",
			session: "s2",
			used: 60_000,
			compactions: 0,
		};
		const cur = loadRightsSent(store);
		expect(rightsGap(cur, now)).toBeUndefined();
		latchRightsSent(store, cur, now);
		expect(loadRightsSent(store)).toEqual({
			hash: HASH,
			steward: STEWARD,
			at: AT,
			epoch: 1,
			compactions: 0,
			session: "s2",
			used: 60_000,
		});

		// A later external session change (s2 -> s3) IS caught.
		expect(rightsGap(loadRightsSent(store), { ...now, session: "s3" })).toContain("session changed (s2 to s3)");
	});

	test("turn-1 compaction on the new provider thread is caught by both rightsHighWater and rightsGap", () => {
		const rec: RightsSent = {
			hash: HASH,
			steward: STEWARD,
			at: AT,
			epoch: 1,
			compactions: 0,
			freshFrom: { contextSession: "pt-1" },
		};
		expect(rightsHighWater(rec, 45_000, 1, "pt-2")).toBeUndefined();
		expect(
			rightsGap(rec, { steward: STEWARD, hash: HASH, epoch: 1, contextSession: "pt-2", used: 45_000, compactions: 1 }),
		).toContain("compaction");
	});

	test("real collapse on pt-2 after latching is still caught, even while freshFrom.session is still pending", () => {
		const afterFirstTick: RightsSent = {
			hash: HASH,
			steward: STEWARD,
			at: AT,
			epoch: 1,
			compactions: 0,
			used: 75_000,
			freshFrom: { session: "s1" },
		};
		expect(rightsHighWater(afterFirstTick, 30_000, 0, "pt-2")).toBeUndefined();
		expect(
			rightsGap(afterFirstTick, {
				steward: STEWARD,
				hash: HASH,
				epoch: 1,
				contextSession: "pt-2",
				session: "s2",
				used: 30_000,
				compactions: 0,
			}),
		).toContain("collapsed (75000 to 30000)");
	});

	test("fallback when contextSession is absent: freshFrom.session gates rightsHighWater until session switches, and latch respects epoch", () => {
		const store = memStore();
		const rec: RightsSent = {
			hash: HASH,
			steward: STEWARD,
			at: AT,
			epoch: 1,
			freshFrom: { session: "s1" },
		};
		saveRightsSent({ hash: HASH, epoch: 0 }, store);
		store.state.set("rights-sent", rec);
		// Without contextSession, keepRightsMark cannot tell whether s1 switched yet, so it leaves rec untouched.
		expect(rightsHighWater(rec, 100_000, 4, undefined)).toBe(rec);
		expect(settleFresh(rec, { session: "s2", used: 55_000, compactions: 0 }).record).toEqual({
			hash: HASH,
			steward: STEWARD,
			at: AT,
			epoch: 1,
			session: "s2",
			used: 55_000,
			compactions: 0,
		});
		// Latch does not overwrite a newer epoch.
		store.state.set("rights-sent", { epoch: 2 });
		latchRightsSent(store, rec, { steward: STEWARD, hash: HASH, epoch: 1, session: "s2", used: 55_000 });
		expect(loadRightsSent(store)).toBeUndefined();
	});

	test("CoreRights.wakeRights returns pointer (not full) both pre-switch and post-switch after a fresh wake", () => {
		const store = memStore();
		const rules = "decision rights\n- R1: test";
		const hash = rightsHash(STEWARD, rules);
		store.state.set("rights-sent", {
			hash,
			steward: STEWARD,
			at: AT,
			epoch: 0,
			compactions: 0,
			freshFrom: { contextSession: "pt-1", session: "s1" },
		});
		let probe: StewardProbe = { readable: true, contextSession: "pt-1", contextTokens: 224_214, compactions: 2 };
		const fake = {
			store,
			rightsSent: openRightsSent(store),
			rightsRules: () => rules,
			privateFile: () => STEWARD,
			probe: () => probe,
			raiseAlarm: () => {},
		};
		const wakeRights = CoreRights.prototype.wakeRights.bind(fake);
		// Pre-switch (still seeing pt-1, s1, old compactions=2): must return pointer, not full!
		expect(wakeRights("", { session: "s1" }).full).toBe(false);
		// Post-switch (pt-2, s2, 55k tokens, compactions=0): must also return pointer!
		probe = { readable: true, contextSession: "pt-2", contextTokens: 55_000, compactions: 0 };
		expect(wakeRights("", { session: "s2" }).full).toBe(false);
		// Post-switch turn-1 compaction (compactions=1 > 0): must send full!
		probe = { readable: true, contextSession: "pt-2", contextTokens: 45_000, compactions: 1 };
		expect(wakeRights("", { session: "s2" }).full).toBe(true);
	});
});
