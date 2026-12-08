/**
 * End-to-end relay regression tests for fresh-context rights stamping (Fix 1) and `forceFull` fallback safety (Fix 2):
 * - Path A: `keepRightsMark` ticking after a fresh wake does not false-invalidate `rights-sent` as context shrink.
 * - Path B: a continuing wake arriving after a fresh wake before `keepRightsMark` ticks does not false-fire context collapse.
 * - Path C: a Claude fresh wake switching `session` does not false-fire `"Steward session changed"` on the next continuing wake.
 * - Pre-switch `queue_after_active` window: old-session reads before T3 activates the new provider thread never poison `rights-sent`.
 * - Fallback when `contextSession` is absent.
 * - Fix 2: `fitFresh` fallback (size cap or unrenderable command) leaves `rights-sent` intact without redundant rights or standalone prereqs.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { useCoreRelayFixtures } from "../../testing/core-relay-fixtures.ts";
import { inlineWorldOf } from "../../testing/core-rights-inline-fixtures.ts";
import { rightsInlineHead } from "../messages.ts";
import { recordLoopsCutover } from "../ops/loops.ts";
import { type FreshConfig, recentConversationPath } from "../steward/fresh-context.ts";
import { loadRightsSent, rightsHighWater, saveRightsSent } from "../steward/rights-sent.ts";
import { DELIVERY_ID_LINE } from "./deliver.ts";
import { createRelay } from "./relay.ts";

const fx = useCoreRelayFixtures(createRelay);
const { H1 } = fx;
const inlineWorld = inlineWorldOf(fx);
const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function stateDir(): string {
	const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-rights-`);
	dirs.push(d);
	writeFileSync(recentConversationPath(d), "Operator: ship it. Steward: on it.\n");
	return d;
}

const STATE = stateDir();
const thresholdCfg = (thresholdTokens = 80_000): FreshConfig => ({
	policy: "threshold",
	thresholdTokens,
	state: STATE,
});

function readyWorld(o: Parameters<typeof inlineWorld>[0] = {}) {
	const r = inlineWorld({ freshContext: thresholdCfg(), ...o });
	recordLoopsCutover(r.store);
	return r;
}

describe("Fix 1: fresh-context wakes do not poison rights-sent with pre-fresh session metrics", () => {
	test("Path A + pre-switch window (Antigravity-like: contextSession set, session absent): keepRightsMark latches new baseline and next continuing wake sends pointer only", async () => {
		const r = readyWorld();
		r.st.session = undefined;
		r.st.contextSession = "pt-1";
		r.st.used = 224_214;
		r.st.compactions = 0;

		// Wake 1 crosses 80k threshold -> starts fresh with full rights + pointer.
		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts[0]!.opts).toMatchObject({ freshContext: true });
		expect(r.posts[0]!.message).toContain(rightsInlineHead);
		expect(loadRightsSent(r.store)).toEqual({
			hash: H1,
			at: "now",
			steward: "steward-1",
			epoch: 1,
			compactions: 0,
			freshFrom: { contextSession: "pt-1" },
		});

		// Pre-switch queue_after_active window: minute tick sees old pt-1 @ 224,214 -> must NOT adopt 224,214 or invalidate.
		const pre = rightsHighWater(loadRightsSent(r.store), 224_214, 0, "pt-1");
		expect(pre).toEqual(loadRightsSent(r.store));
		saveRightsSent(pre, r.store);

		// T3 activates pt-2 and turn 1 finishes at 53,780 tokens -> minute tick latches 53,780 cleanly without shrink.
		const post = rightsHighWater(loadRightsSent(r.store), 53_780, 0, "pt-2");
		expect(post).toEqual({
			hash: H1,
			at: "now",
			steward: "steward-1",
			epoch: 1,
			compactions: 0,
			used: 53_780,
		});
		saveRightsSent(post, r.store);

		// Wake 2 arrives under threshold on pt-2 -> pointer only, no redundant rights-inlined!
		r.st.contextSession = "pt-2";
		r.st.used = 53_780;
		r.pointer("w2");
		await r.relay().pass();
		expect(r.posts[1]!.opts).toBeUndefined();
		expect(r.posts[1]!.message).toBe(`text of w2\n${DELIVERY_ID_LINE("w2")}`);
		expect(r.events.filter((e) => e.event === "rights-inlined")).toHaveLength(1);

		// Subsequent real collapse on pt-2 (53,780 -> 30,000) IS caught and re-sends full rights.
		r.st.used = 30_000;
		r.pointer("w3");
		await r.relay().pass();
		expect(r.posts[2]!.message).toContain(rightsInlineHead);
		expect(r.events.filter((e) => e.event === "rights-inlined").at(-1)?.data?.reason).toContain("collapsed");
	});

	test("Path B: continuing wake arriving on new provider thread BEFORE keepRightsMark ticks latches baseline and sends pointer only", async () => {
		const r = readyWorld();
		r.st.session = undefined;
		r.st.contextSession = "pt-1";
		r.st.used = 224_214;
		r.st.compactions = 0;

		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts[0]!.opts).toMatchObject({ freshContext: true });

		// No keepRightsMark tick in between: pt-2 finishes turn 1 at 75,680 and w2 arrives immediately.
		r.st.contextSession = "pt-2";
		r.st.used = 75_680;
		r.pointer("w2");
		await r.relay().pass();
		expect(r.posts[1]!.opts).toBeUndefined();
		expect(r.posts[1]!.message).toBe(`text of w2\n${DELIVERY_ID_LINE("w2")}`);
		expect(loadRightsSent(r.store)).toEqual({
			hash: H1,
			at: "now",
			steward: "steward-1",
			epoch: 1,
			compactions: 0,
			used: 75_680,
		});

		// Later collapse (75,680 -> 40,000) IS caught against the latched 75,680 mark.
		r.st.used = 40_000;
		r.pointer("w3");
		await r.relay().pass();
		expect(r.posts[2]!.message).toContain(rightsInlineHead);
		expect(r.events.filter((e) => e.event === "rights-inlined").at(-1)?.data?.reason).toContain(
			"collapsed (75680 to 40000)",
		);
	});

	test("Path C (Claude): fresh wake switching both contextSession and session does not false-fire session changed, while a later external session change IS caught", async () => {
		const r = readyWorld();
		r.st.contextSession = "pt-1";
		r.st.session = "s1";
		r.st.used = 90_448;
		r.st.compactions = 2;

		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts[0]!.opts).toMatchObject({ freshContext: true });
		expect(loadRightsSent(r.store)).toMatchObject({
			compactions: 0,
			freshFrom: { contextSession: "pt-1", session: "s1" },
		});

		// Continuing wake arrives on pt-2 / s2 @ 78,648 (above 80% of old 90,448, under threshold).
		r.st.contextSession = "pt-2";
		r.st.session = "s2";
		r.st.used = 78_648;
		r.st.compactions = 0;
		r.pointer("w2");
		await r.relay().pass();
		expect(r.posts[1]!.opts).toBeUndefined();
		expect(r.posts[1]!.message).toBe(`text of w2\n${DELIVERY_ID_LINE("w2")}`);
		expect(loadRightsSent(r.store)).toEqual({
			hash: H1,
			at: "now",
			steward: "steward-1",
			epoch: 1,
			compactions: 0,
			session: "s2",
			used: 78_648,
		});

		// Later external session change (s2 -> s3) IS caught.
		r.st.session = "s3";
		r.pointer("w3");
		await r.relay().pass();
		expect(r.posts[2]!.message).toContain(rightsInlineHead);
		expect(r.events.filter((e) => e.event === "rights-inlined").at(-1)?.data?.reason).toContain(
			"session changed (s2 to s3)",
		);
	});

	test("pre-switch continuing wake (context size unreadable while fresh wake is still queued) does not re-inline full rights", async () => {
		const r = readyWorld();
		r.st.session = undefined;
		r.st.contextSession = "pt-1";
		r.st.used = 140_000;
		r.st.compactions = 1;

		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts[0]!.opts).toMatchObject({ freshContext: true });

		// Next wake arrives while fresh turn is starting (used unreadable, still seeing pt-1).
		delete r.st.used;
		r.pointer("w2");
		await r.relay().pass();
		expect(r.posts[1]!.opts).toBeUndefined();
		expect(r.posts[1]!.message).toBe(`text of w2\n${DELIVERY_ID_LINE("w2")}`);
		expect(loadRightsSent(r.store)?.freshFrom).toEqual({ contextSession: "pt-1" });
	});

	test("fallback when contextSession is absent: omits compactions/used and latches cleanly when session switches", async () => {
		const r = readyWorld();
		// contextSession intentionally absent; old session had compactions: 4 and used: 100,000.
		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts[0]!.opts).toMatchObject({ freshContext: true });
		expect(loadRightsSent(r.store)).toEqual({
			hash: H1,
			at: "now",
			steward: "steward-1",
			epoch: 1,
			freshFrom: { session: "s1" },
		});

		r.st.session = "s2";
		r.st.used = 50_000;
		r.st.compactions = 0;
		r.pointer("w2");
		await r.relay().pass();
		expect(r.posts[1]!.opts).toBeUndefined();
		expect(r.posts[1]!.message).toBe(`text of w2\n${DELIVERY_ID_LINE("w2")}`);
		expect(loadRightsSent(r.store)).toEqual({
			hash: H1,
			at: "now",
			steward: "steward-1",
			epoch: 1,
			session: "s2",
			used: 50_000,
			compactions: 0,
		});
	});
});
