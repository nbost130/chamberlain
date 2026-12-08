/**
 * End-to-end relay regression tests for Fix 2: `forceFull` passed into `inlineRights()` instead of prematurely invalidating
 * `rights-sent` in `freshStart()` before `fitFresh()`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { useCoreRelayFixtures } from "../../testing/core-relay-fixtures.ts";
import { inlineWorldOf } from "../../testing/core-rights-inline-fixtures.ts";
import { testRelay } from "../../testing/relay.ts";
import { memStore } from "../../testing/store.ts";
import { rightsInlineHead } from "../messages.ts";
import { recordLoopsCutover } from "../ops/loops.ts";
import { type FreshConfig, recentConversationPath } from "../steward/fresh-context.ts";
import { loadRightsSent, rightsEpoch, saveRightsSent } from "../steward/rights-sent.ts";
import { TRANSFER_DIGEST_MAX_BYTES } from "../steward/steward-types.ts";
import { DELIVERY_ID_LINE } from "./deliver.ts";
import { createRelay } from "./relay.ts";

const fx = useCoreRelayFixtures(createRelay);
const { H1, BLOCK } = fx;
const inlineWorld = inlineWorldOf(fx);
const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function stateDir(): string {
	const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-fallback-`);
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

describe("Fix 2: fitFresh fallback never prematurely invalidates rights-sent or sends redundant rights", () => {
	test("oversized wake that cannot fit rights + pointer falls back to webhook without invalidating rights-sent, inlining rights, or queueing a prerequisite", async () => {
		const r = readyWorld();
		r.st.contextSession = "pt-1";
		r.st.used = 60_000;
		r.st.compactions = 0;
		// Establish a valid rights-sent record on the current session.
		r.pointer("w1");
		await r.relay().pass();
		const before = loadRightsSent(r.store);
		expect(before).toMatchObject({ steward: "steward-1", session: "s1", hash: H1, used: 60_000, epoch: 0 });
		expect(r.events.filter((e) => e.event === "rights-inlined")).toHaveLength(1);

		// Cross threshold with a large wake that fits alone on the webhook, but exceeds cap once rights/pointer are added.
		r.st.used = 120_000;
		const bigBody = "x".repeat(TRANSFER_DIGEST_MAX_BYTES - 120);
		r.outbox.deliver(bigBody, "w2", { kind: "needs_input", rights: [fx.stamp] });
		await r.relay().pass();

		expect(r.posts[1]!.opts).toBeUndefined();
		expect(r.posts[1]!.message).toBe(`${bigBody}\n${DELIVERY_ID_LINE("w2")}`);
		expect(r.posts[1]!.message).not.toContain(BLOCK);
		expect(r.rightsRows()).toEqual([]);
		expect(rightsEpoch(r.store)).toBe(0);
		expect(loadRightsSent(r.store)).toEqual(before);
		expect(r.events.filter((e) => e.event === "rights-inlined")).toHaveLength(1);
		expect(
			r.events.find((e) => e.event === "wake-fresh-skipped" && e.data?.deliveryId === "w2")?.data?.reason,
		).toContain("do not fit");
	});

	test("unrenderable fresh command (render returns undefined) falls back to webhook without invalidating rights-sent or re-inlining rights", async () => {
		const store = memStore();
		recordLoopsCutover(store);
		store.tx(() => store.steward.insertGen({ gen: 1, thread: "steward-1", wakeRef: "steward-gen-wake", createdAt: 1 }));
		const before = {
			hash: H1,
			at: "now",
			steward: "steward-1",
			session: "s1",
			used: 120_000,
			compactions: 0,
			epoch: 0,
		};
		saveRightsSent(before, store);
		const webPosts: string[] = [];
		const events: { event: string; data?: Record<string, unknown> }[] = [];
		const { relay } = testRelay(
			store,
			{
				ready: () => true,
				fresh: true,
				render: () => undefined,
				send: async (_id, message) => {
					webPosts.push(message);
					return { ok: true, status: 202 };
				},
			},
			{
				gate: () => "idle",
				freshContext: thresholdCfg(80_000),
				rightsInline: true,
				rightsNow: async () => ({
					steward: "steward-1",
					session: "s1",
					contextSession: "pt-1",
					hash: H1,
					used: 120_000,
					compactions: 0,
					wake: (id) => ({
						message: `[chamberlain] rights for ${id}\n${BLOCK}`,
						text: BLOCK,
						stamp: {
							steward: "steward-1",
							session: "s1",
							hash: H1,
							at: "now",
							used: 120_000,
							compactions: 0,
							full: true,
							epoch: 0,
						},
					}),
				}),
				log: (event, data) => events.push({ event, data }),
				alarm: () => {},
			},
		);
		store.wakes.enqueue({
			deliveryId: "w1",
			message: "text of w1",
			queuedAt: 1000,
			kind: "needs_input",
			rights: [fx.stamp],
		});
		await relay.pass();

		expect(webPosts).toEqual([`text of w1\n${DELIVERY_ID_LINE("w1")}`]);
		expect(rightsEpoch(store)).toBe(0);
		expect(loadRightsSent(store)).toEqual(before);
		expect(events.some((e) => e.event === "rights-inlined")).toBe(false);
		expect(events.find((e) => e.event === "wake-fresh-skipped")?.data?.reason).toContain(
			"no fresh command could be made",
		);
	});

	test("when there IS a real rights gap and fitFresh falls back to webhook, the webhook still carries the required rights", async () => {
		const r = readyWorld();
		r.st.contextSession = "pt-1";
		r.st.used = 120_000;
		r.st.compactions = 0;
		// No rights-sent record exists yet (real gap!). Create a wake where rights fit inline, but rights + freshPointer exceeds cap.
		const padding = "y".repeat(TRANSFER_DIGEST_MAX_BYTES - 1500);
		r.outbox.deliver(padding, "w1", { kind: "needs_input", rights: [fx.stamp] });
		await r.relay().pass();

		expect(r.posts[0]!.opts).toBeUndefined();
		expect(r.posts[0]!.message).toContain(rightsInlineHead);
		expect(r.posts[0]!.message).toContain(BLOCK);
		expect(loadRightsSent(r.store)).toMatchObject({ steward: "steward-1", session: "s1", hash: H1 });
		expect(r.events.find((e) => e.event === "wake-fresh-skipped")?.data?.reason).toContain("do not fit");
	});
});
