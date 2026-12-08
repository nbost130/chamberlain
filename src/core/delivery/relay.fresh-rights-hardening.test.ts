/**
 * Hardening regression tests for fresh-context rights tracking:
 * - Unanswered fresh command retry after ANY intervening fresh or non-fresh wake fails closed (bumps epoch & clears rights-sent) so
 *   a new session started with stale rights is never falsely treated as holding the newer rights.
 * - Precomposed full-block webhook rows (both pre-mint epoch 0 and post-mint same-epoch after latch) never overwrite the baseline.
 * - Queued threshold dedup suppresses redundant fresh resets on the same contextSession, while cancelled commands do not block resets.
 * - Stale-full rows that go fresh still capture `freshFrom`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { useCoreRelayFixtures } from "../../testing/core-relay-fixtures.ts";
import { inlineWorldOf } from "../../testing/core-rights-inline-fixtures.ts";
import { rightsInlineHead } from "../messages.ts";
import { recordLoopsCutover } from "../ops/loops.ts";
import { type FreshConfig, recentConversationPath } from "../steward/fresh-context.ts";
import { loadRightsSent, rightsEpoch, rightsHighWater, saveRightsSent } from "../steward/rights-sent.ts";
import { DELIVERY_ID_LINE } from "./deliver.ts";
import { createRelay } from "./relay.ts";

const fx = useCoreRelayFixtures(createRelay);
const { H1, H2 } = fx;
const inlineWorld = inlineWorldOf(fx);
const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function stateDir(): string {
	const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-hardening-`);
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

describe("fresh-context rights hardening", () => {
	test("retry of an unanswered fresh command after a newer fresh wake fails closed so a new session started with stale rights receives updated rights", async () => {
		const r = readyWorld();
		const relay = r.relay();
		r.st.contextSession = "pt-1";
		r.st.session = "s1";
		r.st.used = 120_000;
		r.st.compactions = 0;

		// Wake A mints at epoch 1 with H1, fails before reaching T3.
		r.w.answer = async () => ({ ok: false, error: "connection failed" });
		r.pointer("wA");
		await relay.pass();
		expect(rightsEpoch(r.store)).toBe(1);

		// Provider moves to pt-2 (still >= threshold) and wake B mints at epoch 2 with H2 and lands.
		r.w.answer = async () => ({ ok: true, status: 202 });
		r.st.contextSession = "pt-2";
		r.st.session = "s2";
		r.st.hash = H2;
		r.pointer("wB");
		await relay.pass();
		expect(loadRightsSent(r.store)).toMatchObject({ hash: H2, epoch: 2 });
		expect(r.store.wakes.find("wA")?.status).toBe("pending");

		// Wake A retries and reaches T3 for the first time, starting a new session with stale H1:
		// commitRights must fail closed (bump epoch to 3, clear rights-sent) rather than leaving B's H2 record intact,
		// while preserving the queuedFresh hint for pt-2 so wake C arriving while pt-2 is still reported above threshold
		// does not fire a redundant third fresh reset — it delivers H2 in full via webhook instead.
		r.clock.t += 60_000;
		await relay.pass();
		expect(r.store.wakes.find("wA")?.status).toBe("delivered");
		expect(rightsEpoch(r.store)).toBe(3);
		expect(loadRightsSent(r.store)).toBeUndefined();

		// Wake C arrives while T3 STILL reports pt-2 @ 120k (pre-switch): goes via webhook with full H2 (no 3rd fresh reset).
		r.pointer("wC");
		await relay.pass();
		expect(r.posts.at(-1)!.opts).toBeUndefined();
		expect(r.posts.at(-1)!.message).toContain(rightsInlineHead);
		expect(
			r.events.find((e) => e.event === "wake-fresh-skipped" && e.data?.deliveryId === "wC")?.data?.reason,
		).toContain("already queued");
		expect(loadRightsSent(r.store)).toMatchObject({ hash: H2, epoch: 3 });
	});

	test("retry of an unanswered fresh command after an intervening non-fresh wake fails closed so the new session receives updated rights", async () => {
		const r = readyWorld();
		const relay = r.relay();
		r.st.contextSession = "pt-1";
		r.st.session = "s1";
		r.st.used = 120_000;
		r.st.compactions = 0;

		// Wake A mints at epoch 1 with H1, fails before reaching T3.
		r.w.answer = async () => ({ ok: false, error: "connection failed" });
		r.pointer("wA");
		await relay.pass();
		expect(rightsEpoch(r.store)).toBe(1);

		// Non-fresh wake B delivers updated H2 to the old session at epoch 1 while A is in backoff.
		r.w.answer = async () => ({ ok: true, status: 202 });
		r.st.hash = H2;
		r.outbox.deliver("handoff B", "wB", { kind: "handoff", rights: [fx.stamp] });
		await relay.pass();
		expect(r.store.wakes.find("wA")?.status).toBe("pending");
		expect(loadRightsSent(r.store)).toMatchObject({ hash: H2, epoch: 1 });

		// Wake A retries and reaches T3 for the first time, starting a new session with stale H1:
		// commitRights must fail closed (bump epoch to 2, clear rights-sent) rather than trusting B's H2.
		r.clock.t += 60_000;
		await relay.pass();
		expect(r.store.wakes.find("wA")?.status).toBe("delivered");
		expect(rightsEpoch(r.store)).toBe(2);
		expect(loadRightsSent(r.store)).toBeUndefined();

		// The very next continuing wake on the new session therefore sends H2 in full (never just a pointer).
		r.st.contextSession = "pt-2";
		r.st.session = "s2";
		r.st.used = 50_000;
		r.pointer("wC");
		await relay.pass();
		expect(r.posts.at(-1)!.opts).toBeUndefined();
		expect(r.posts.at(-1)!.message).toContain(rightsInlineHead);
		expect(loadRightsSent(r.store)).toMatchObject({ hash: H2, session: "s2", used: 50_000, epoch: 2 });
	});

	test("precomposed same-hash full-block webhook rows (pre-mint or post-mint after latch) never restore old session metrics", async () => {
		const r = readyWorld();
		r.st.contextSession = "pt-1";
		r.st.session = "s1";
		r.st.used = 120_000;
		r.st.compactions = 0;
		r.pointer("wA");
		// Pre-mint full row (epoch 0): rejected by epoch mismatch.
		r.outbox.deliver("text of wQ0", "wQ0", {
			kind: "handoff",
			rights: [{ steward: "steward-1", session: "s1", hash: H1, at: "old", used: 120_000, full: true, epoch: 0 }],
		});
		await r.relay().pass();
		expect(loadRightsSent(r.store)).toEqual({
			hash: H1,
			at: "now",
			steward: "steward-1",
			epoch: 1,
			compactions: 0,
			freshFrom: { contextSession: "pt-1", session: "s1" },
		});

		// Provider switches to pt-2 and keepRightsMark latches 50k (clearing freshFrom.contextSession); wake latches s2 (clearing freshFrom).
		saveRightsSent(rightsHighWater(loadRightsSent(r.store), 50_000, 0, "pt-2"), r.store);
		r.st.contextSession = "pt-2";
		r.st.session = "s2";
		r.st.used = 50_000;
		r.pointer("wLatch");
		await r.relay().pass();
		expect(loadRightsSent(r.store)).toEqual({
			hash: H1,
			at: "now",
			steward: "steward-1",
			epoch: 1,
			compactions: 0,
			session: "s2",
			used: 50_000,
		});

		// Post-mint same-epoch, same-hash precomposed full row Q1 (old session s1, 120k) arrives late:
		// must NOT overwrite the latched 50k / s2 baseline!
		r.outbox.deliver("text of wQ1", "wQ1", {
			kind: "handoff",
			rights: [{ steward: "steward-1", session: "s1", hash: H1, at: "old", used: 120_000, full: true, epoch: 1 }],
		});
		await r.relay().pass();
		expect(loadRightsSent(r.store)).toEqual({
			hash: H1,
			at: "now",
			steward: "steward-1",
			epoch: 1,
			compactions: 0,
			session: "s2",
			used: 50_000,
		});
	});

	test("under threshold, an active queued fresh wake skips a redundant fresh reset, while a cancelled unanswered command does not block future resets", async () => {
		const r = readyWorld();
		r.st.contextSession = "pt-1";
		r.st.session = undefined;
		r.st.used = 224_214;
		r.st.compactions = 0;

		// Case 1: Wake A fails (still pending & unresolved), then operator cancels A -> Wake B MUST still go fresh!
		r.w.answer = async () => ({ ok: false, error: "connection failed" });
		r.pointer("wCancelled");
		await r.relay().pass();
		r.store.wakes.cancel("wCancelled", r.clock.t);
		expect(r.store.fresh.unresolved()).toHaveLength(1);

		r.w.answer = async () => ({ ok: true, status: 202 });
		r.pointer("wA");
		await r.relay().pass();
		expect(r.posts.at(-1)!.opts).toMatchObject({ freshContext: true });

		// Case 2: Wake A landed and is still awaiting pt-1 switch -> Wake B skips a redundant second fresh reset.
		r.pointer("wB");
		await r.relay().pass();
		expect(r.posts.at(-1)!.opts).toBeUndefined();
		expect(r.posts.at(-1)!.message).toBe(`text of wB\n${DELIVERY_ID_LINE("wB")}`);
		expect(
			r.events.find((e) => e.event === "wake-fresh-skipped" && e.data?.deliveryId === "wB")?.data?.reason,
		).toContain("already queued");
	});

	test("a row carrying only a stale full block that goes fresh still captures freshFrom", async () => {
		const r = readyWorld();
		r.st.contextSession = "pt-1";
		r.st.session = "s1";
		r.st.used = 120_000;
		r.st.compactions = 2;
		r.outbox.deliver("stale full row", "wStale", {
			kind: "needs_input",
			rights: [{ steward: "steward-1", session: "s1", hash: H2, at: "old", used: 90_000, full: true, epoch: 0 }],
		});
		await r.relay().pass();
		expect(r.posts[0]!.opts).toMatchObject({ freshContext: true });
		expect(loadRightsSent(r.store)).toEqual({
			hash: H1,
			at: "now",
			steward: "steward-1",
			epoch: 1,
			compactions: 0,
			freshFrom: { contextSession: "pt-1", session: "s1" },
		});
	});
});
