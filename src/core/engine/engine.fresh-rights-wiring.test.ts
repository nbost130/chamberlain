/**
 * Integration test wiring the real `CoreRights.prototype.rightsNow` + `CoreRights.prototype.wakeRights` +
 * `createStewardCheck` (`keepRightsMark`) + `createRelay` over one shared SQLite store, verifying the
 * `probe.contextSession` seam end to end.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { testRelay } from "../../testing/relay.ts";
import { memStore } from "../../testing/store.ts";
import type { StewardProbe } from "../adapter/adapter-inspect.ts";
import { DELIVERY_ID_LINE } from "../delivery/deliver.ts";
import { rightsInlineHead } from "../messages.ts";
import { recordLoopsCutover } from "../ops/loops.ts";
import { recentConversationPath } from "../steward/fresh-context.ts";
import { loadRightsSent, openRightsSent, rightsHash } from "../steward/rights-sent.ts";
import { CoreRights } from "./engine-core-rights.ts";
import { createStewardCheck } from "./engine-steward.ts";

const STEWARD = "steward-1";
const RULES = "decision rights\n- R1: standing rule";
const HASH = rightsHash(STEWARD, RULES);
const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("CoreRights + createStewardCheck + createRelay fresh-context wiring", () => {
	test("forwards probe.contextSession through rightsNow and keepRightsMark across fresh reset, pre-switch tick, latch, continuing wake, and real collapse", async () => {
		const dir = mkdtempSync(`${tmpdir()}/chamberlain-fresh-wiring-`);
		dirs.push(dir);
		writeFileSync(recentConversationPath(dir), "Operator: check status. Steward: done.\n");

		const store = memStore();
		recordLoopsCutover(store);
		store.tx(() => store.steward.insertGen({ gen: 1, thread: STEWARD, wakeRef: "steward-gen-wake", createdAt: 1 }));

		let probe: StewardProbe = { readable: true, contextSession: "pt-1", contextTokens: 224_214, compactions: 0 };
		const core = {
			store,
			rightsSent: openRightsSent(store),
			rightsRules: () => RULES,
			privateFile: (n: string) => (n === "steward-thread" ? STEWARD : undefined),
			probe: () => probe,
			stewardSession: async () => undefined as string | undefined,
			raiseAlarm: () => {},
			wakeRights: undefined as unknown as CoreRights["wakeRights"],
		};
		core.wakeRights = CoreRights.prototype.wakeRights.bind(core);
		const rightsNow = (
			CoreRights.prototype as unknown as {
				rightsNow: (o?: { steward?: string }) => Promise<Record<string, unknown>>;
			}
		).rightsNow.bind(core);

		const posts: { id: string; message: string; fresh: boolean }[] = [];
		const events: { event: string; data?: Record<string, unknown> }[] = [];
		const { relay } = testRelay(
			store,
			{
				ready: () => true,
				fresh: true,
				send: async (id, message, opts) => {
					posts.push({ id, message, fresh: Boolean(opts?.command) });
					return { ok: true, status: 202 };
				},
			},
			{
				gate: () => "idle",
				freshContext: { policy: "threshold", thresholdTokens: 80_000, state: dir },
				rightsInline: true,
				rightsNow: rightsNow as never,
				log: (event, data) => events.push({ event, data }),
				alarm: () => {},
			},
		);

		const stewardCheck = createStewardCheck({
			privateFile: core.privateFile,
			exclude: new Set(),
			probe: () => probe,
			rightsSent: core.rightsSent,
			compactReady: () => false,
			compact: async () => ({ ok: false }),
			log: (event, data) => events.push({ event, data }),
			alarm: () => {},
			raiseAlarm: () => {},
			dry: true,
			compactAt: 500_000,
			compactState: { get: () => undefined, set: () => {} },
			onDecisionsThread: () => {},
		});

		const pointer = (id: string) =>
			store.wakes.enqueue({
				deliveryId: id,
				message: `text of ${id}`,
				queuedAt: 1000,
				kind: "needs_input",
				rights: [{ steward: STEWARD, hash: HASH, at: "prev" }],
			});

		// 1. Wake 1 crosses 80k threshold -> fresh wake carries full rights and records freshFrom.contextSession via CoreRights.rightsNow.
		pointer("w1");
		await relay.pass();
		expect(posts[0]!.fresh).toBe(true);
		expect(posts[0]!.message).toContain(rightsInlineHead);
		expect(loadRightsSent(store)).toMatchObject({
			steward: STEWARD,
			hash: HASH,
			epoch: 1,
			compactions: 0,
			freshFrom: { contextSession: "pt-1" },
		});
		expect(loadRightsSent(store)?.used).toBeUndefined();

		// 2. Pre-switch tick on old pt-1 @ 224,214: keepRightsMark must NOT adopt 224,214 or invalidate.
		await stewardCheck.check();
		expect(loadRightsSent(store)?.used).toBeUndefined();
		expect(loadRightsSent(store)?.freshFrom).toEqual({ contextSession: "pt-1" });
		expect(events.some((e) => e.event === "rights-invalidated")).toBe(false);

		// 3. T3 activates pt-2 and turn 1 finishes at 53,780: keepRightsMark latches 53,780 and clears freshFrom.
		probe = { readable: true, contextSession: "pt-2", contextTokens: 53_780, compactions: 0 };
		await stewardCheck.check();
		expect(loadRightsSent(store)).toMatchObject({
			steward: STEWARD,
			hash: HASH,
			epoch: 1,
			compactions: 0,
			used: 53_780,
		});
		expect(loadRightsSent(store)?.freshFrom).toBeUndefined();
		expect(events.some((e) => e.event === "rights-invalidated")).toBe(false);

		// 4. Continuing wake w2 on pt-2 @ 53,780 sends pointer only, and wakeRights also returns pointer.
		pointer("w2");
		await relay.pass();
		expect(posts[1]!.fresh).toBe(false);
		expect(posts[1]!.message).toBe(`text of w2\n${DELIVERY_ID_LINE("w2")}`);
		expect(core.wakeRights("", { session: undefined }).full).toBe(false);

		// 5. Real collapse on pt-2 (53,780 -> 30,000) IS caught by keepRightsMark and w3 re-inlines full rights.
		probe = { readable: true, contextSession: "pt-2", contextTokens: 30_000, compactions: 0 };
		await stewardCheck.check();
		expect(loadRightsSent(store)).toBeUndefined();
		expect(events.some((e) => e.event === "rights-invalidated" && e.data?.reason === "context shrink")).toBe(true);
		pointer("w3");
		await relay.pass();
		expect(posts[2]!.fresh).toBe(false);
		expect(posts[2]!.message).toContain(rightsInlineHead);
	});
});
