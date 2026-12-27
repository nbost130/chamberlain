/**
 * #219: combined transfer digests reserve room for another Steward switch, and repeated solo re-transfers
 * wrap the root payload once instead of stacking headers toward the 24,000-byte replay bound.
 */
import { describe, expect, test } from "bun:test";
import { testRelayLock } from "../../testing/lock.ts";
import { useStewardSwitchFixtures } from "../../testing/steward-switch-fixtures.ts";
import { composeWake } from "../decide/hold.ts";
import { TRANSFER_WRAP_RESERVE_BYTES } from "../decide/hold-digest-batch.ts";
import { IDLE_WAKE_MAX_BYTES } from "../decide/idle-wake.ts";
import { createRelay } from "../delivery/relay.ts";
import { commitSwitch } from "./steward-commit.ts";
import { isDischarged } from "./steward-discharge.ts";
import { prepareSwitch } from "./steward-prepare.ts";
import { composeTransferBatch, transferPass } from "./steward-transfer.ts";
import { encodedSendBytes, TRANSFER_DIGEST_MAX_BYTES } from "./steward-types.ts";

const { confWorld, memStoreSeeded, writeSwitchRefs, deliverAndLedger, fakeClock } = useStewardSwitchFixtures();

const MULTI_CAP = TRANSFER_DIGEST_MAX_BYTES - TRANSFER_WRAP_RESERVE_BYTES;

function switchTo(store: ReturnType<typeof memStoreSeeded>, conf: string, thread: string, now: number) {
	const prep = prepareSwitch(store, conf, { toThread: thread, live: true, now });
	if (!prep.ok) throw new Error(prep.error);
	writeSwitchRefs(conf, prep.id);
	expect(commitSwitch(store, conf, { id: prep.id, live: true, now }).ok).toBe(true);
}

/** Drain every held/pending Steward wake on the current generation via the real relay. */
async function drainTransfers(
	store: ReturnType<typeof memStoreSeeded>,
	conf: string,
	clock: ReturnType<typeof fakeClock>,
) {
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
	// Deliver switch notices and all transfer batches across passes (leaving room for the 30 s post grace).
	for (let i = 0; i < 10; i++) {
		await relay.pass();
		clock.advance(31_000);
		if (!store.wakes.rows("pending", null).length && !store.wakes.held(null).length) break;
	}
	return { posts, alarms };
}

describe("transfer digest byte bound across back-to-back Steward switches (#219)", () => {
	test("composeTransferBatch reserves TRANSFER_WRAP_RESERVE_BYTES for multi-item digests, while solo items use the full cap", () => {
		const half = Math.floor(MULTI_CAP / 2);
		const two = [
			{ deliveryId: "transfer:1:g1", message: "x".repeat(half), queuedAt: 1, kind: "transfer" as const },
			{ deliveryId: "transfer:2:g1", message: "x".repeat(half), queuedAt: 2, kind: "transfer" as const },
		];
		const combined = composeWake(two, 10);
		// Combined digest fits under 24,000 B, but leaves too little room for a second switch header.
		expect(encodedSendBytes(combined.message, combined.deliveryId)).toBeGreaterThan(MULTI_CAP);
		expect(encodedSendBytes(combined.message, combined.deliveryId)).toBeLessThanOrEqual(TRANSFER_DIGEST_MAX_BYTES);

		const batch = composeTransferBatch(two, 10)!;
		expect(batch.members).toEqual(["transfer:1:g1"]);
		expect(encodedSendBytes(batch.message, batch.deliveryId)).toBeLessThanOrEqual(TRANSFER_DIGEST_MAX_BYTES);

		// A lone transfer item between MULTI_CAP and TRANSFER_DIGEST_MAX_BYTES is still admitted (never stranded held).
		const solo = {
			deliveryId: "transfer:3:g1",
			message: "x".repeat(TRANSFER_DIGEST_MAX_BYTES - 512),
			queuedAt: 3,
			kind: "transfer" as const,
		};
		expect(encodedSendBytes(solo.message, solo.deliveryId)).toBeGreaterThan(MULTI_CAP);
		expect(encodedSendBytes(solo.message, solo.deliveryId)).toBeLessThanOrEqual(TRANSFER_DIGEST_MAX_BYTES);
		expect(composeTransferBatch([solo], 10)!.members).toEqual(["transfer:3:g1"]);
	});

	test("composeTransferBatch counts UTF-8 bytes (not JS string length) against the multi-item reserve", () => {
		// 3,600 CJK chars = 10,800 UTF-8 bytes each: two together exceed MULTI_CAP (21,952 B) despite .length < 8,000.
		const chunk = "界".repeat(3_600);
		const two = [
			{ deliveryId: "transfer:10:g1", message: chunk, queuedAt: 1, kind: "transfer" as const },
			{ deliveryId: "transfer:11:g1", message: chunk, queuedAt: 2, kind: "transfer" as const },
		];
		const combined = composeWake(two, 10);
		expect(encodedSendBytes(combined.message, combined.deliveryId)).toBeGreaterThan(MULTI_CAP);
		expect(encodedSendBytes(combined.message, combined.deliveryId)).toBeLessThanOrEqual(TRANSFER_DIGEST_MAX_BYTES);
		expect(composeTransferBatch(two, 10)!.members).toEqual(["transfer:10:g1"]);
	});

	test("two ~11.2KB wakes across back-to-back switches (g1→g2→g3) stay separate under 24KB and never dead-letter", async () => {
		const w = confWorld();
		const clock = fakeClock(1_700_000_000_000);
		const store = memStoreSeeded(w.conf, clock.t);

		// Two large wakes (such as two split idle-parents parts) whose g1→g2 transfer items would combine to ~23.7KB without reserve.
		const part1 = `[chamberlain] idle threads: part 1 of 2.\n${"a".repeat(11_150)}\nMARKER-PART-1`;
		const part2 = `[chamberlain] idle threads: part 2 of 2.\n${"b".repeat(11_150)}\nMARKER-PART-2`;
		const r1 = deliverAndLedger(store, { deliveryId: "idle-parents:100", message: part1, at: clock.t, gen: 1 });
		const r2 = deliverAndLedger(store, { deliveryId: "idle-parents:100:2", message: part2, at: clock.t + 1, gen: 1 });

		// Switch 1: g1 → g2 (deliver without receipt).
		clock.advance(1_000);
		switchTo(store, w.conf, "thread-g2", clock.t);
		transferPass(store, clock.t);
		const g2 = await drainTransfers(store, w.conf, clock);
		expect(g2.alarms).toEqual([]);
		expect(g2.posts.every((p) => p.bytes <= TRANSFER_DIGEST_MAX_BYTES)).toBe(true);
		expect(store.wakes.rows("dead_letter", null)).toEqual([]);

		// Switch 2: g2 → g3 before g2 acknowledges.
		clock.advance(1_000);
		switchTo(store, w.conf, "thread-g3", clock.t);
		transferPass(store, clock.t);
		const g3 = await drainTransfers(store, w.conf, clock);
		expect(g3.alarms).toEqual([]);
		expect(g3.posts.every((p) => p.bytes <= TRANSFER_DIGEST_MAX_BYTES)).toBe(true);
		expect(store.wakes.rows("dead_letter", null)).toEqual([]);

		const g3Text = g3.posts.map((p) => p.message).join("\n");
		expect(g3Text).toContain("MARKER-PART-1");
		expect(g3Text).toContain("MARKER-PART-2");

		// Receipts on g3 discharge both roots and close both transfers.
		for (const p of g3.posts) {
			const row = store.wakes.find(p.id)!;
			store.steward.insertReceipt({
				outboxId: row.id,
				kind: "t3-run",
				runId: `run-${row.id}`,
				thread: "thread-g3",
				recordedAt: clock.t,
			});
		}
		transferPass(store, clock.t);
		expect(isDischarged(store, r1)).toBe(true);
		expect(isDischarged(store, r2)).toBe(true);
		expect(store.steward.transfer(1)?.closedAt).toBeDefined();
		expect(store.steward.transfer(2)?.closedAt).toBeDefined();
	});

	test("a combined transfer digest under the reserve still fits under 24KB when re-wrapped on a second switch", async () => {
		const w = confWorld();
		const clock = fakeClock(1_700_000_000_000);
		const store = memStoreSeeded(w.conf, clock.t);

		// Two ~10KB wakes: their g1→g2 transfer items combine into one digest right under MULTI_CAP (~21.4KB).
		const w1 = `WAKE-ONE\n${"m".repeat(10_000)}`;
		const w2 = `WAKE-TWO\n${"n".repeat(10_000)}`;
		const r1 = deliverAndLedger(store, { deliveryId: "wake-1", message: w1, at: clock.t, gen: 1 });
		const r2 = deliverAndLedger(store, { deliveryId: "wake-2", message: w2, at: clock.t + 1, gen: 1 });

		clock.advance(1_000);
		switchTo(store, w.conf, "thread-g2", clock.t);
		transferPass(store, clock.t);
		const g2 = await drainTransfers(store, w.conf, clock);
		const g2Digest = g2.posts.find((p) => p.id.startsWith("digest:"));
		expect(g2Digest).toBeDefined();
		expect(g2Digest!.bytes).toBeLessThanOrEqual(MULTI_CAP);

		// Second switch (g2 → g3) before acknowledgment wraps that digest and stays within 24KB.
		clock.advance(1_000);
		switchTo(store, w.conf, "thread-g3", clock.t);
		transferPass(store, clock.t);
		const g3 = await drainTransfers(store, w.conf, clock);
		expect(g3.alarms).toEqual([]);
		expect(store.wakes.rows("dead_letter", null)).toEqual([]);
		expect(g3.posts.every((p) => p.bytes <= TRANSFER_DIGEST_MAX_BYTES)).toBe(true);
		const rewrapped = g3.posts.find((p) => p.message.includes("WAKE-ONE") && p.message.includes("WAKE-TWO"));
		expect(rewrapped).toBeDefined();

		for (const p of g3.posts) {
			const row = store.wakes.find(p.id)!;
			store.steward.insertReceipt({
				outboxId: row.id,
				kind: "t3-run",
				runId: `run-${row.id}`,
				thread: "thread-g3",
				recordedAt: clock.t,
			});
		}
		transferPass(store, clock.t);
		expect(isDischarged(store, r1)).toBe(true);
		expect(isDischarged(store, r2)).toBe(true);
		expect(store.steward.transfer(1)?.closedAt).toBeDefined();
		expect(store.steward.transfer(2)?.closedAt).toBeDefined();
	});

	test("six consecutive switches without acknowledgment do not stack headers past 24KB", async () => {
		const w = confWorld();
		const clock = fakeClock(1_700_000_000_000);
		const store = memStoreSeeded(w.conf, clock.t);

		// A single wake right near IDLE_WAKE_MAX_BYTES (~21.5KB); stacking 6 transfer headers would exceed 24,000 B.
		const body = `NEAR-MAX-WAKE\n${"z".repeat(IDLE_WAKE_MAX_BYTES - 400)}`;
		const rootId = deliverAndLedger(store, { deliveryId: "idle-parents:999", message: body, at: clock.t, gen: 1 });

		let lastPosts: { id: string; message: string; bytes: number }[] = [];
		let lastTransferId = "";
		for (let gen = 2; gen <= 7; gen++) {
			clock.advance(1_000);
			switchTo(store, w.conf, `thread-g${gen}`, clock.t);
			transferPass(store, clock.t);
			const res = await drainTransfers(store, w.conf, clock);
			expect(res.alarms).toEqual([]);
			expect(store.wakes.rows("dead_letter", null)).toEqual([]);
			expect(res.posts.every((p) => p.bytes <= TRANSFER_DIGEST_MAX_BYTES)).toBe(true);
			const transferPost = res.posts.find((p) => p.message.includes("NEAR-MAX-WAKE"));
			expect(transferPost).toBeDefined();
			expect(transferPost!.message.match(/Original delivery id:/g)).toHaveLength(1);
			lastPosts = res.posts;
			lastTransferId = transferPost!.id;
		}

		// Receipt on the final replay discharges the original root across all 6 hops.
		const finalRow = store.wakes.find(lastTransferId)!;
		store.steward.insertReceipt({
			outboxId: finalRow.id,
			kind: "t3-run",
			runId: `run-${finalRow.id}`,
			thread: "thread-g7",
			recordedAt: clock.t,
		});
		expect(isDischarged(store, rootId)).toBe(true);

		// Receipting the remaining g7 deliveries (switch notices) closes every open transfer.
		for (const p of lastPosts) {
			const row = store.wakes.find(p.id)!;
			if (row.id === finalRow.id) continue;
			store.steward.insertReceipt({
				outboxId: row.id,
				kind: "t3-run",
				runId: `run-${row.id}`,
				thread: "thread-g7",
				recordedAt: clock.t,
			});
		}
		transferPass(store, clock.t);
		for (let gen = 1; gen <= 6; gen++) {
			expect(store.steward.transfer(gen)?.closedAt).toBeDefined();
		}
	});
});
