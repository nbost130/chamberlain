/**
 * #219 upgrade-path regressions: a pre-existing unacknowledged ~23,868-byte multi-item digest
 * (transfer digest or ordinary digest) splits under the 24,000-byte replay bound with intact receipt tracking.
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

const { confWorld, memStoreSeeded, writeSwitchRefs, deliverAndLedger, fakeClock } = useStewardSwitchFixtures();

function switchTo(store: ReturnType<typeof memStoreSeeded>, conf: string, thread: string, now: number) {
	const prep = prepareSwitch(store, conf, { toThread: thread, live: true, now });
	if (!prep.ok) throw new Error(prep.error);
	writeSwitchRefs(conf, prep.id);
	expect(commitSwitch(store, conf, { id: prep.id, live: true, now }).ok).toBe(true);
}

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
	for (let i = 0; i < 10; i++) {
		await relay.pass();
		clock.advance(31_000);
		if (!store.wakes.rows("pending", null).length && !store.wakes.held(null).length) break;
	}
	return { posts, alarms };
}

describe("upgrade path: pre-existing ~23,868B unacknowledged digests split under 24KB (#219)", () => {
	test("pre-existing 23,868B unacknowledged transfer digest splits into member replays under 24KB with intact receipt tracking", async () => {
		const w = confWorld();
		const clock = fakeClock(1_700_000_000_000);
		const store = memStoreSeeded(w.conf, clock.t);

		// Two wakes delivered to g1, then combined into one 23,868B transfer digest on g2 (simulating pre-fix transfer).
		const body1 = `LEGACY-TRANSFER-1\n${"a".repeat(11_305)}`;
		const body2 = `LEGACY-TRANSFER-2\n${"b".repeat(11_305)}`;
		const r1 = deliverAndLedger(store, { deliveryId: "idle-parents:500", message: body1, at: clock.t, gen: 1 });
		const r2 = deliverAndLedger(store, { deliveryId: "idle-parents:500:2", message: body2, at: clock.t + 1, gen: 1 });

		clock.advance(1_000);
		switchTo(store, w.conf, "thread-g2", clock.t);
		transferPass(store, clock.t);

		const legacyDigest = store.wakes.compose(
			clock.t,
			(held) => ({
				...composeWake(
					held.filter((h) => h.kind === "transfer"),
					clock.t,
				),
				kind: "digest",
			}),
			null,
		)!;
		store.wakes.finish(legacyDigest.id, "delivered", clock.t);
		store.steward.insertLedger({ outboxId: legacyDigest.id, gen: 2, origin: "live" });
		const notice2 = store.wakes.rows("pending", null).find((r) => r.kind === "switch_notice")!;
		store.wakes.finish(notice2.id, "delivered", clock.t);
		store.steward.insertLedger({ outboxId: notice2.id, gen: 2, origin: "live" });
		store.steward.insertReceipt({
			outboxId: notice2.id,
			kind: "t3-run",
			runId: "run-notice-g2",
			thread: "thread-g2",
			recordedAt: clock.t,
		});

		const legacyBytes = encodedSendBytes(legacyDigest.message, legacyDigest.deliveryId);
		expect(legacyBytes).toBe(23_868);
		const wholeWrapped = transferMessage(
			{ rootId: legacyDigest.deliveryId, fromGen: 2, fromThread: "thread-g2", createdAt: legacyDigest.createdAt },
			legacyDigest.message,
		);
		expect(encodedSendBytes(wholeWrapped, transferItemId(legacyDigest.id, 2))).toBeGreaterThan(
			TRANSFER_DIGEST_MAX_BYTES,
		);

		// Upgrade switch g2 → g3: must split into bounded member replays, idempotently.
		clock.advance(1_000);
		switchTo(store, w.conf, "thread-g3", clock.t);
		transferPass(store, clock.t);
		const heldAfterFirst = store.wakes
			.held(null)
			.filter((h) => h.kind === "transfer")
			.map((h) => h.deliveryId)
			.sort();
		expect(heldAfterFirst).toEqual([transferItemId(r1, 2), transferItemId(r2, 2)].sort());
		transferPass(store, clock.t + 1);
		expect(
			store.wakes
				.held(null)
				.filter((h) => h.kind === "transfer")
				.map((h) => h.deliveryId)
				.sort(),
		).toEqual(heldAfterFirst);

		const g3 = await drainTransfers(store, w.conf, clock);
		expect(g3.alarms).toEqual([]);
		expect(store.wakes.rows("dead_letter", null)).toEqual([]);
		expect(g3.posts.every((p) => p.bytes < TRANSFER_DIGEST_MAX_BYTES)).toBe(true);
		const replay1 = g3.posts.find((p) => p.message.includes("LEGACY-TRANSFER-1"));
		const replay2 = g3.posts.find((p) => p.message.includes("LEGACY-TRANSFER-2"));
		expect(replay1).toBeDefined();
		expect(replay2).toBeDefined();

		// Partial receipt on member 1 only: must NOT discharge member 2 or the original digest.
		const row1 = store.wakes.find(replay1!.id)!;
		store.steward.insertReceipt({
			outboxId: row1.id,
			kind: "t3-run",
			runId: "run-g3-1",
			thread: "thread-g3",
			recordedAt: clock.t,
		});
		transferPass(store, clock.t);
		expect(isDischarged(store, r1)).toBe(true);
		expect(isDischarged(store, r2)).toBe(false);
		expect(isDischarged(store, legacyDigest.id)).toBe(false);
		expect(store.steward.transfer(1)?.closedAt).toBeUndefined();
		expect(store.steward.transfer(2)?.closedAt).toBeUndefined();

		// Receipt on member 2 discharges both roots and the legacy digest and closes both transfers.
		const row2 = store.wakes.find(replay2!.id)!;
		store.steward.insertReceipt({
			outboxId: row2.id,
			kind: "t3-run",
			runId: "run-g3-2",
			thread: "thread-g3",
			recordedAt: clock.t,
		});
		transferPass(store, clock.t);
		expect(isDischarged(store, r2)).toBe(true);
		expect(isDischarged(store, legacyDigest.id)).toBe(true);
		expect(store.steward.transfer(1)?.closedAt).toBeDefined();
		expect(store.steward.transfer(2)?.closedAt).toBeDefined();
		expect(store.wakes.prune(clock.t + 1_000_000)).toBeGreaterThan(0);
		expect(store.wakes.byId(legacyDigest.id)).toBeUndefined();
	});

	test("pre-existing 23,868B unacknowledged ordinary digest splits under 24KB and preserves partial receipt tracking across another switch", async () => {
		const w = confWorld();
		const clock = fakeClock(1_700_000_000_000);
		const store = memStoreSeeded(w.conf, clock.t);

		// Simulate a pre-existing 23,868B ordinary multi-item digest delivered to g1 without acknowledgment.
		store.wakes.hold({
			deliveryId: "ordinary-1",
			message: `ORDINARY-MEMBER-1\n${"x".repeat(11_692)}`,
			queuedAt: clock.t,
			kind: "turn_ended",
			thread: "th-1",
		});
		store.wakes.hold({
			deliveryId: "ordinary-2",
			message: `ORDINARY-MEMBER-2\n${"y".repeat(11_692)}`,
			queuedAt: clock.t + 1,
			kind: "turn_ended",
			thread: "th-2",
		});
		const legacyDigest = store.wakes.compose(
			clock.t,
			(held) => ({ ...composeWake(held, clock.t), kind: "digest" }),
			null,
		)!;
		store.wakes.finish(legacyDigest.id, "delivered", clock.t);
		store.steward.insertLedger({ outboxId: legacyDigest.id, gen: 1, origin: "live" });

		const legacyBytes = encodedSendBytes(legacyDigest.message, legacyDigest.deliveryId);
		expect(legacyBytes).toBe(23_868);
		const wholeWrapped = transferMessage(
			{ rootId: legacyDigest.deliveryId, fromGen: 1, fromThread: w.stewardThread, createdAt: legacyDigest.createdAt },
			legacyDigest.message,
		);
		expect(encodedSendBytes(wholeWrapped, transferItemId(legacyDigest.id, 1))).toBeGreaterThan(
			TRANSFER_DIGEST_MAX_BYTES,
		);

		// Switch 1 (g1 → g2): splits into 2 bounded transfer parts, idempotently.
		clock.advance(1_000);
		switchTo(store, w.conf, "thread-g2", clock.t);
		transferPass(store, clock.t);
		const parts = store.steward.transferItemsForOrig(1, legacyDigest.id);
		expect(parts).toHaveLength(2);
		transferPass(store, clock.t + 1);
		expect(store.steward.transferItemsForOrig(1, legacyDigest.id)).toHaveLength(2);

		const g2 = await drainTransfers(store, w.conf, clock);
		expect(g2.alarms).toEqual([]);
		expect(store.wakes.rows("dead_letter", null)).toEqual([]);
		expect(g2.posts.every((p) => p.bytes < TRANSFER_DIGEST_MAX_BYTES)).toBe(true);
		const part1Post = g2.posts.find((p) => p.message.includes("ORDINARY-MEMBER-1"));
		const part2Post = g2.posts.find((p) => p.message.includes("ORDINARY-MEMBER-2"));
		expect(part1Post).toBeDefined();
		expect(part2Post).toBeDefined();

		// Receipt ONLY on part 1 (and g2 switch notice): original digest must stay undischarged and unpruned.
		for (const p of g2.posts) {
			if (p.id === part2Post!.id) continue;
			const row = store.wakes.find(p.id)!;
			store.steward.insertReceipt({
				outboxId: row.id,
				kind: "t3-run",
				runId: `run-g2-${row.id}`,
				thread: "thread-g2",
				recordedAt: clock.t,
			});
		}
		transferPass(store, clock.t);
		expect(isDischarged(store, legacyDigest.id)).toBe(false);
		expect(store.steward.transfer(1)?.closedAt).toBeUndefined();
		store.wakes.prune(clock.t + 1_000_000);
		expect(store.wakes.byId(legacyDigest.id)).toBeDefined();

		// Switch 2 (g2 → g3): only unacknowledged part 2 is re-transferred (no double delivery of part 1, no header stacking).
		clock.advance(1_000);
		switchTo(store, w.conf, "thread-g3", clock.t);
		transferPass(store, clock.t);
		const g3 = await drainTransfers(store, w.conf, clock);
		expect(g3.alarms).toEqual([]);
		expect(store.wakes.rows("dead_letter", null)).toEqual([]);
		expect(g3.posts.every((p) => p.bytes < TRANSFER_DIGEST_MAX_BYTES)).toBe(true);
		const g3Text = g3.posts.map((p) => p.message).join("\n");
		expect(g3Text).not.toContain("ORDINARY-MEMBER-1");
		expect(g3Text).toContain("ORDINARY-MEMBER-2");
		const g3Part2 = g3.posts.find((p) => p.message.includes("ORDINARY-MEMBER-2"))!;
		expect(g3Part2.message.match(/Original delivery id:/g)).toHaveLength(1);

		// Receipt on g3 completes discharge of the original digest and closes both transfers.
		const g3Part2Row = store.wakes.find(g3Part2.id)!;
		store.steward.insertReceipt({
			outboxId: g3Part2Row.id,
			kind: "t3-run",
			runId: "run-g3-part2",
			thread: "thread-g3",
			recordedAt: clock.t,
		});
		transferPass(store, clock.t);
		expect(isDischarged(store, legacyDigest.id)).toBe(true);
		expect(store.steward.transfer(1)?.closedAt).toBeDefined();
		expect(store.steward.transfer(2)?.closedAt).toBeDefined();
		expect(store.wakes.prune(clock.t + 1_000_000)).toBeGreaterThan(0);
		expect(store.wakes.byId(legacyDigest.id)).toBeUndefined();
	});
});
