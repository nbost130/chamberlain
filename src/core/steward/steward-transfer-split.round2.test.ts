/**
 * #219 fix round 2 regressions (Codex Sol findings):
 * 1. Folded multi-member single-block ~23.8KB digest splits under 24KB instead of falling back to ~24.2KB.
 * 2. Ordinary ~23.99KB digest whose single block still exceeds 24KB after preamble removal splits under 24KB.
 * 3. Pre-existing oversized (~24.2KB) transfer item (held or dead-lettered) is remediated under 24KB on replay.
 */
import { describe, expect, test } from "bun:test";
import { testRelayLock } from "../../testing/lock.ts";
import { useStewardSwitchFixtures } from "../../testing/steward-switch-fixtures.ts";
import { composeWake } from "../decide/hold.ts";
import { createRelay } from "../delivery/relay.ts";
import { commitSwitch } from "./steward-commit.ts";
import { isDischarged } from "./steward-discharge.ts";
import { transferMessage } from "./steward-header.ts";
import { prepareSwitch } from "./steward-prepare.ts";
import { transferItemId, transferPass } from "./steward-transfer.ts";
import { encodedSendBytes, TRANSFER_DIGEST_MAX_BYTES } from "./steward-types.ts";

const { confWorld, memStoreSeeded, writeSwitchRefs, fakeClock } = useStewardSwitchFixtures();
type MemStore = ReturnType<typeof memStoreSeeded>;
type Clock = ReturnType<typeof fakeClock>;

function switchGen(store: MemStore, conf: string, thread: string, now: number) {
	const prep = prepareSwitch(store, conf, { toThread: thread, live: true, now });
	if (!prep.ok) throw new Error(prep.error);
	writeSwitchRefs(conf, prep.id);
	expect(commitSwitch(store, conf, { id: prep.id, live: true, now }).ok).toBe(true);
}

function deliverDigestOnG1(
	store: MemStore,
	at: number,
	wakes: { deliveryId: string; message: string; thread: string }[],
) {
	for (const [i, wake] of wakes.entries()) {
		store.wakes.hold({ ...wake, queuedAt: at + i, kind: "turn_ended" });
	}
	const row = store.wakes.compose(at, (held) => ({ ...composeWake(held, at), kind: "digest" }), null)!;
	store.wakes.finish(row.id, "delivered", at);
	store.steward.insertLedger({ outboxId: row.id, gen: 1, origin: "live" });
	return row;
}

async function runRelay(store: MemStore, conf: string, clock: Clock) {
	const posts: { id: string; message: string; bytes: number }[] = [];
	const alarms: string[] = [];
	const relay = createRelay({
		store,
		lock: testRelayLock(store),
		gate: () => "idle",
		log: () => {},
		alarm: (k) => alarms.push(k),
		conf,
		now: () => clock.t,
		wake: {
			ready: () => true,
			send: async (id, message) => {
				posts.push({ id, message, bytes: Buffer.byteLength(message, "utf8") });
				return { ok: true, status: 202 };
			},
		},
	});
	for (let i = 0; i < 12; i++) {
		await relay.pass();
		clock.advance(31_000);
		if (!store.wakes.rows("pending", null).length && !store.wakes.held(null).length) break;
	}
	return { posts, alarms };
}

function receiptRow(store: MemStore, deliveryId: string, thread: string, at: number) {
	const row = store.wakes.find(deliveryId)!;
	store.steward.insertReceipt({ outboxId: row.id, kind: "t3-run", runId: `run-${row.id}`, thread, recordedAt: at });
}

describe("#219 fix round 2: transfer split edge cases", () => {
	test("finding 1: folded multi-member single-block ~23.8KB digest splits strictly under 24KB", async () => {
		const w = confWorld();
		const clock = fakeClock(1_700_000_000_000);
		const store = memStoreSeeded(w.conf, clock.t);

		// Two timestamp-only turn_ended wakes for the same thread fold into 1 kept block (item 1 of 1).
		const legacyDigest = deliverDigestOnG1(store, clock.t, [
			{ deliveryId: "th-fold:ended:1700000000000", message: "earlier folded wake", thread: "th-fold" },
			{
				deliveryId: "th-fold:ended:1700000000001",
				message: `FOLDED-START\n${"a".repeat(23_350)}\nFOLDED-END`,
				thread: "th-fold",
			},
		]);
		expect(legacyDigest.members).toHaveLength(2);
		expect(legacyDigest.folded).toBe(1);
		expect(legacyDigest.message).toContain("=== item 1 of 1 · deliveryId: th-fold:ended:1700000000001");
		const origBytes = encodedSendBytes(legacyDigest.message, legacyDigest.deliveryId);
		expect(origBytes).toBeGreaterThan(23_600);
		expect(origBytes).toBeLessThanOrEqual(TRANSFER_DIGEST_MAX_BYTES);

		const wholeWrapped = transferMessage(
			{ rootId: legacyDigest.deliveryId, fromGen: 1, fromThread: w.stewardThread, createdAt: legacyDigest.createdAt },
			legacyDigest.message,
		);
		expect(encodedSendBytes(wholeWrapped, transferItemId(legacyDigest.id, 1))).toBeGreaterThan(24_100);

		clock.advance(1_000);
		switchGen(store, w.conf, "thread-g2", clock.t);
		transferPass(store, clock.t);
		const items = store.steward.transferItemsForOrig(1, legacyDigest.id);
		expect(items.length).toBeGreaterThanOrEqual(2);
		transferPass(store, clock.t + 1);
		expect(store.steward.transferItemsForOrig(1, legacyDigest.id).map((i) => i.itemId)).toEqual(
			items.map((i) => i.itemId),
		);

		const g2 = await runRelay(store, w.conf, clock);
		expect(g2.alarms).toEqual([]);
		expect(store.wakes.rows("dead_letter", null)).toEqual([]);
		expect(g2.posts.every((p) => p.bytes < TRANSFER_DIGEST_MAX_BYTES)).toBe(true);
		const transferPosts = g2.posts.filter((p) => !p.id.startsWith("switch-notice:"));
		expect(transferPosts.length).toBeGreaterThanOrEqual(2);
		const combined = transferPosts.map((p) => p.message).join("\n");
		expect(combined).toContain("FOLDED-START");
		expect(combined).toContain("FOLDED-END");

		// Partial receipt leaves original undischarged; final receipt discharges, closes, and prunes.
		for (const p of g2.posts) {
			if (p.id !== transferPosts.at(-1)!.id) receiptRow(store, p.id, "thread-g2", clock.t);
		}
		transferPass(store, clock.t);
		expect(isDischarged(store, legacyDigest.id)).toBe(false);
		expect(store.steward.transfer(1)?.closedAt).toBeUndefined();

		receiptRow(store, transferPosts.at(-1)!.id, "thread-g2", clock.t);
		transferPass(store, clock.t);
		expect(isDischarged(store, legacyDigest.id)).toBe(true);
		expect(store.steward.transfer(1)?.closedAt).toBeDefined();
		expect(store.wakes.prune(clock.t + 1_000_000)).toBeGreaterThan(0);
		expect(store.wakes.byId(legacyDigest.id)).toBeUndefined();
	});

	test("finding 2: ~23.99KB ordinary digest whose single block still exceeds 24KB after preamble removal splits under 24KB", async () => {
		const w = confWorld();
		const clock = fakeClock(1_700_000_000_000);
		const store = memStoreSeeded(w.conf, clock.t);

		const legacyDigest = deliverDigestOnG1(store, clock.t, [
			{ deliveryId: "ordinary-huge", message: `HUGE-START\n${"x".repeat(23_500)}\nHUGE-END`, thread: "th-huge" },
			{ deliveryId: "ordinary-tiny", message: "TINY-MEMBER", thread: "th-tiny" },
		]);
		const origBytes = encodedSendBytes(legacyDigest.message, legacyDigest.deliveryId);
		expect(origBytes).toBeGreaterThan(23_900);
		expect(origBytes).toBeLessThanOrEqual(TRANSFER_DIGEST_MAX_BYTES);

		const block1 = legacyDigest.message.slice(
			legacyDigest.message.indexOf("=== item 1 of 2"),
			legacyDigest.message.indexOf("\n\n=== item 2 of 2"),
		);
		const withoutPreamble = transferMessage(
			{ rootId: legacyDigest.deliveryId, fromGen: 1, fromThread: w.stewardThread, createdAt: legacyDigest.createdAt },
			block1,
		);
		expect(encodedSendBytes(withoutPreamble, `${transferItemId(legacyDigest.id, 1)}:1`)).toBeGreaterThan(
			TRANSFER_DIGEST_MAX_BYTES,
		);

		clock.advance(1_000);
		switchGen(store, w.conf, "thread-g2", clock.t);
		transferPass(store, clock.t);

		const heldTransfers = store.wakes.held(null).filter((h) => h.kind === "transfer");
		expect(heldTransfers.length).toBeGreaterThanOrEqual(3);
		for (const h of heldTransfers) {
			expect(encodedSendBytes(h.message, h.deliveryId)).toBeLessThan(TRANSFER_DIGEST_MAX_BYTES);
		}

		const g2 = await runRelay(store, w.conf, clock);
		expect(g2.alarms).toEqual([]);
		expect(store.wakes.rows("dead_letter", null)).toEqual([]);
		expect(g2.posts.every((p) => p.bytes < TRANSFER_DIGEST_MAX_BYTES)).toBe(true);
		const allText = g2.posts.map((p) => p.message).join("\n");
		expect(allText).toContain("HUGE-START");
		expect(allText).toContain("HUGE-END");
		expect(allText).toContain("TINY-MEMBER");

		const transferPosts = g2.posts.filter((p) => !p.id.startsWith("switch-notice:"));
		for (const p of g2.posts) {
			if (p.id !== transferPosts.at(-1)!.id) receiptRow(store, p.id, "thread-g2", clock.t);
		}
		transferPass(store, clock.t);
		expect(isDischarged(store, legacyDigest.id)).toBe(false);

		receiptRow(store, transferPosts.at(-1)!.id, "thread-g2", clock.t);
		transferPass(store, clock.t);
		expect(isDischarged(store, legacyDigest.id)).toBe(true);
		expect(store.steward.transfer(1)?.closedAt).toBeDefined();
	});

	for (const preexistingState of ["held", "dead_letter"] as const) {
		test(`finding 3: pre-existing oversized (~24.2KB) ${preexistingState} transfer item is split under 24KB on replay`, async () => {
			const w = confWorld();
			const clock = fakeClock(1_700_000_000_000);
			const store = memStoreSeeded(w.conf, clock.t);

			const legacyDigest = deliverDigestOnG1(store, clock.t, [
				{ deliveryId: "preexist-1", message: `PREEXIST-A\n${"p".repeat(11_692)}`, thread: "th-p1" },
				{ deliveryId: "preexist-2", message: `PREEXIST-B\n${"q".repeat(11_692)}`, thread: "th-p2" },
			]);
			clock.advance(1_000);
			switchGen(store, w.conf, "thread-g2", clock.t);

			// Seed the pre-fix state: an oversized ~24.2KB transfer_items row + held/dead_letter payload already exists.
			const legacyItemId = transferItemId(legacyDigest.id, 1);
			const oversizedMsg = transferMessage(
				{ rootId: legacyDigest.deliveryId, fromGen: 1, fromThread: w.stewardThread, createdAt: legacyDigest.createdAt },
				legacyDigest.message,
			);
			expect(encodedSendBytes(oversizedMsg, legacyItemId)).toBeGreaterThan(24_100);
			store.steward.insertTransferItem({
				itemId: legacyItemId,
				fromGen: 1,
				origOutboxId: legacyDigest.id,
				rootOutboxId: legacyDigest.id,
			});
			const baseItem = {
				deliveryId: legacyItemId,
				message: oversizedMsg,
				queuedAt: clock.t,
				kind: "transfer" as const,
				rights: [{ hash: "" }],
			};
			if (preexistingState === "held") {
				store.wakes.hold(baseItem);
			} else {
				store.wakes.enqueue(baseItem);
				store.wakes.finish(store.wakes.find(legacyItemId)!.id, "dead_letter", clock.t);
			}

			transferPass(store, clock.t);
			const items = store.steward.transferItemsForOrig(1, legacyDigest.id);
			expect(items.length).toBeGreaterThanOrEqual(2);
			expect(items.some((i) => i.itemId === legacyItemId)).toBe(false);
			transferPass(store, clock.t + 1);
			expect(store.steward.transferItemsForOrig(1, legacyDigest.id).map((i) => i.itemId)).toEqual(
				items.map((i) => i.itemId),
			);

			const g2 = await runRelay(store, w.conf, clock);
			expect(g2.alarms).toEqual([]);
			expect(store.wakes.rows("dead_letter", null)).toEqual([]);
			expect(g2.posts.every((p) => p.bytes < TRANSFER_DIGEST_MAX_BYTES)).toBe(true);
			const allText = g2.posts.map((p) => p.message).join("\n");
			expect(allText).toContain("PREEXIST-A");
			expect(allText).toContain("PREEXIST-B");

			for (const p of g2.posts) receiptRow(store, p.id, "thread-g2", clock.t);
			transferPass(store, clock.t);
			expect(isDischarged(store, legacyDigest.id)).toBe(true);
			expect(store.steward.transfer(1)?.closedAt).toBeDefined();
		});
	}
});
