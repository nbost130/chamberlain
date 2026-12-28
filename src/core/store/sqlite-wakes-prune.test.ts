/** Targeted tests for the in-transaction TypeScript graph walk in `pruneWakes`. */
import { describe, expect, test } from "bun:test";
import { useStewardSwitchFixtures } from "../../testing/steward-switch-fixtures.ts";
import { composeWake } from "../decide/hold.ts";
import { isDischarged } from "../steward/steward-discharge.ts";
import { transferPass } from "../steward/steward-transfer.ts";
import { openDatabase, queries } from "./database.ts";
import { MIGRATIONS } from "./migrations.ts";
import { pruneWakes } from "./sqlite-wakes-prune.ts";

const { switchWorld } = useStewardSwitchFixtures();
const HOUR = 3600_000;
const T0 = 1_700_000_000_000;

describe("pruneWakes graph walk invariants", () => {
	test("origin=unrecoverable is a direct pruning exception only, not discharged during member recursion", () => {
		const { s, switchTo, land, replay } = switchWorld(T0);
		const root = land("orig-unrec", T0 + 10 * HOUR);
		switchTo("g2", T0 + 11 * HOUR);
		transferPass(s, T0 + 11 * HOUR);
		const env = replay(2, T0 + 2 * HOUR);
		s.steward.setLedgerOrigin(root, "unrecoverable");
		s.steward.closeTransfer(1, T0 + 12 * HOUR);

		// Root is still in outbox (too new for cutoff T0 + 5 * HOUR); env is past cutoff.
		// isDischarged(env) is false because unrecoverable does not satisfy settles().
		expect(isDischarged(s, env.id)).toBe(false);
		expect(s.wakes.prune(T0 + 5 * HOUR)).toBe(0);
		expect(s.wakes.byId(root)).toBeDefined();
		expect(s.wakes.byId(env.id)).toBeDefined();

		// Once root ages past cutoff, root prunes directly; env stays until root is gone, then prunes on next pass.
		expect(s.wakes.prune(T0 + 20 * HOUR)).toBe(1);
		expect(s.wakes.byId(root)).toBeUndefined();
		expect(s.wakes.byId(env.id)).toBeDefined();
		expect(isDischarged(s, env.id)).toBe(true);
		expect(s.wakes.prune(T0 + 20 * HOUR)).toBe(1);
		expect(s.wakes.byId(env.id)).toBeUndefined();
	});

	test("depth-3 discharge bound matches isDischarged verbatim without depth-blind memo poisoning", () => {
		const { s, switchTo, land, replay } = switchWorld(T0);
		const origA = land("orig-da", T0, 1);
		const origB = land("orig-db", T0, 1);
		const pads: { id: number; gen: number; at: number }[] = [
			{ id: origA, gen: 1, at: T0 },
			{ id: origB, gen: 1, at: T0 },
		];
		const envs: number[] = [];
		let t = T0 + HOUR;
		for (let g = 2; g <= 5; g++) {
			switchTo(`g${g}`, t);
			transferPass(s, t);
			// Each hop composes 2 items into a digest so the next transfer chains root_outbox_id -> this digest.
			const row = replay(g, t + 1);
			expect(row.members).toHaveLength(2);
			envs.push(row.id);
			if (g < 5) pads.push({ id: land(`pad-g${g}`, t + 2, g), gen: g, at: t + 2 });
			t += HOUR;
		}
		for (const p of pads) {
			s.steward.insertReceipt({
				outboxId: p.id,
				kind: "t3-run",
				runId: `r-${p.id}`,
				thread: `g${p.gen}`,
				recordedAt: p.at,
			});
		}
		for (let g = 1; g <= 4; g++) s.steward.closeTransfer(g, t);
		const [e1, e2, e3, e4] = envs as [number, number, number, number];
		// Depth 1..3 are discharged; depth 4 (e4 -> e3 -> e2 -> e1 -> origs) exceeds depth < 3 while intermediates exist.
		expect([isDischarged(s, e1), isDischarged(s, e2), isDischarged(s, e3), isDischarged(s, e4)]).toEqual([
			true,
			true,
			true,
			false,
		]);

		// e1..e3 are evaluated before e4; depth-keyed memoization must not let (e1, depth=0)=true poison (e1, depth=3).
		expect(s.wakes.prune(t + 10)).toBe(pads.length + 3);
		expect(s.wakes.byId(e1)).toBeUndefined();
		expect(s.wakes.byId(e2)).toBeUndefined();
		expect(s.wakes.byId(e3)).toBeUndefined();
		expect(s.wakes.byId(e4)).toBeDefined();
		// Once e3 is gone, e4's root is missing so it prunes on the next pass.
		expect(s.wakes.prune(t + 10)).toBe(1);
		expect(s.wakes.byId(e4)).toBeUndefined();
	});

	test("chunked delete prunes >500 rows and cleans orphaned steward receipts", () => {
		const { s, land } = switchWorld(T0);
		const ids: number[] = [];
		for (let i = 0; i < 1100; i++) {
			const id = land(`bulk-${i}`, T0 + i);
			s.steward.insertReceipt({ outboxId: id, kind: "operator", recordedAt: T0 + i });
			ids.push(id);
		}
		expect(s.wakes.prune(T0 + 10_000)).toBe(1100);
		expect(s.wakes.rows("all")).toEqual([]);
		expect(s.steward.receiptFor(ids[0]!)).toBeUndefined();
		expect(s.steward.receiptFor(ids[1099]!)).toBeUndefined();
	});

	test("idle prune (zero candidates or zero eligible) cleans orphan receipts so reused rowids stay unhandled", () => {
		const { s, land } = switchWorld(T0);
		const first = land("old-wake", T0);
		s.steward.expireDelivery(first, T0 + 1);
		expect(s.wakes.prune(T0 + HOUR)).toBe(1);
		expect(s.wakes.rows("all")).toEqual([]);

		// Path A: late receipt arrives for pruned rowid, then idle prune runs with zero candidates.
		s.steward.insertReceipt({ outboxId: first, kind: "t3-run", runId: "late-a", thread: "g1", recordedAt: T0 });
		expect(s.steward.receiptFor(first)).toBeDefined();
		expect(s.wakes.prune(T0 + 2 * HOUR)).toBe(0);
		expect(s.steward.receiptFor(first)).toBeUndefined();

		// New wake reuses rowid `first`; it has no receipt and must survive prune.
		const reused = land("new-wake", T0 + 2 * HOUR);
		expect(reused).toBe(first);
		expect(s.steward.receiptFor(reused)).toBeUndefined();
		expect(isDischarged(s, reused)).toBe(false);
		expect(s.wakes.prune(T0 + 10 * HOUR)).toBe(0);
		expect(s.wakes.byId(reused)).toBeDefined();

		// Path B: candidates exist (reused is aged & unsettled -> eligible is empty), orphan receipt for another missing id.
		const ghostId = reused + 99;
		s.steward.insertReceipt({ outboxId: ghostId, kind: "t3-run", runId: "late-b", thread: "g1", recordedAt: T0 });
		expect(s.wakes.prune(T0 + 10 * HOUR)).toBe(0);
		expect(s.steward.receiptFor(ghostId)).toBeUndefined();
		expect(s.wakes.byId(reused)).toBeDefined();
	});

	test("closed historical transfer_items without live envelopes are not materialized", () => {
		const db = openDatabase(":memory:", {}, { migrations: MIGRATIONS, tooNew: () => Error("too new") });
		const base = queries(db);
		const CLOSED_COUNT = 2000;
		base.tx(() => {
			// Seed closed transfer (gen 1 -> 2) with 2,000 historical items whose envelopes are gone, plus 1 open transfer.
			base.run(
				"INSERT INTO steward_transfers (from_gen, to_gen, receipt_hw, notice_id, opened_at, sealed_at, closed_at) VALUES (1, 2, 0, 'n1', ?, ?, ?)",
				T0,
				T0,
				T0 + 1,
			);
			base.run(
				"INSERT INTO steward_transfers (from_gen, to_gen, receipt_hw, notice_id, opened_at, sealed_at, closed_at) VALUES (2, 3, 0, 'n2', ?, NULL, NULL)",
				T0 + 2,
			);
			for (let i = 1; i <= CLOSED_COUNT; i++) {
				base.run(
					"INSERT INTO transfer_items (item_id, from_gen, orig_outbox_id, root_outbox_id) VALUES (?, 1, ?, ?)",
					`transfer:${i}:g1`,
					i,
					i,
				);
			}
			// One aged unsettled candidate + one open-transfer item pointing to it.
			base.run(
				"INSERT INTO outbox (id, delivery_id, message, created_at, status, finished_at) VALUES (9001, 'aged-1', 'm', ?, 'delivered', ?)",
				T0,
				T0,
			);
			base.run("INSERT INTO outbox_members (delivery_id, outbox_id, queued_at) VALUES ('aged-1', 9001, ?)", T0);
			base.run("INSERT INTO steward_deliveries (outbox_id, gen, origin) VALUES (9001, 2, 'live')");
			base.run(
				"INSERT INTO transfer_items (item_id, from_gen, orig_outbox_id, root_outbox_id) VALUES ('transfer:9001:g2', 2, 9001, 9001)",
			);
		});

		let transferItemRowsLoaded = 0;
		const spy = {
			...base,
			all: (sql: string, ...p: unknown[]) => {
				const rows = base.all(sql, ...p);
				if (sql.includes("transfer_items")) transferItemRowsLoaded += rows.length;
				return rows;
			},
		};
		expect(pruneWakes(spy, T0 + HOUR)).toBe(0);
		expect(transferItemRowsLoaded).toBe(1);
		db.close();
	});

	test("split transfer keeps receipted descendant proof across prune until late sibling closes g1", () => {
		const { s, switchTo } = switchWorld(T0);
		// Build a ~23.8KB ordinary digest on g1 so g1 -> g2 splits it into two transfer parts.
		s.wakes.hold({
			deliveryId: "split-prune-1",
			message: `PART-1\n${"a".repeat(11_692)}`,
			queuedAt: T0,
			kind: "turn_ended",
			thread: "th-1",
		});
		s.wakes.hold({
			deliveryId: "split-prune-2",
			message: `PART-2\n${"b".repeat(11_692)}`,
			queuedAt: T0 + 1,
			kind: "turn_ended",
			thread: "th-2",
		});
		const orig = s.wakes.compose(T0, (held) => ({ ...composeWake(held, T0), kind: "digest" }), null)!;
		s.wakes.finish(orig.id, "delivered", T0);
		s.steward.insertLedger({ outboxId: orig.id, gen: 1, origin: "live" });

		const deliverHeld = (deliveryId: string, gen: number, at: number) => {
			const row = s.wakes.compose(
				at,
				(held) => composeWake([held.find((h) => h.deliveryId === deliveryId)!], at),
				null,
			)!;
			s.wakes.finish(row.id, "delivered", at);
			s.steward.insertLedger({ outboxId: row.id, gen, origin: "live" });
			return row;
		};
		const receipt = (outboxId: number, thread: string, at: number) =>
			s.steward.insertReceipt({ outboxId, kind: "t3-run", runId: `run-${outboxId}`, thread, recordedAt: at });

		// Switch g1 -> g2: orig splits into two parts; deliver part 2 on g2 while part 1 stays outstanding.
		switchTo("g2", T0 + HOUR);
		transferPass(s, T0 + HOUR);
		const parts = s.steward.transferItemsForOrig(1, orig.id);
		expect(parts).toHaveLength(2);
		const [part1Item, part2Item] = parts as [(typeof parts)[0], (typeof parts)[0]];
		const part2 = deliverHeld(part2Item.itemId, 2, T0 + HOUR + 1);

		// Switch g2 -> g3: part 2 is replayed on g3, receipted, and g2 closes while part 1 is still unreceipted.
		switchTo("g3", T0 + 2 * HOUR);
		transferPass(s, T0 + 2 * HOUR);
		const part2ReplayItem = s.steward.transferItemForOrig(2, part2.id)!;
		const part2G3 = deliverHeld(part2ReplayItem.itemId, 3, T0 + 2 * HOUR + 1);
		const part1 = deliverHeld(part1Item.itemId, 3, T0 + 2 * HOUR + 2);
		receipt(part2G3.id, "g3", T0 + 2 * HOUR + 3);
		transferPass(s, T0 + 2 * HOUR + 4);
		expect(s.steward.transfer(2)?.closedAt).toBeDefined();
		expect(s.steward.transfer(1)?.closedAt).toBeUndefined();
		expect(isDischarged(s, part2.id)).toBe(true);
		expect(isDischarged(s, orig.id)).toBe(false);

		// Prune while part 1 is still outstanding: must keep part 2's g3 receipt proof so isDischarged(part2) stays true.
		s.wakes.prune(T0 + 48 * HOUR);
		expect(s.wakes.byId(part2G3.id)).toBeDefined();
		expect(isDischarged(s, part2.id)).toBe(true);
		expect(isDischarged(s, orig.id)).toBe(false);

		// Late sibling receipt on part 1 discharges orig and closes g1; subsequent prune cleans up all four rows.
		receipt(part1.id, "g3", T0 + 49 * HOUR);
		transferPass(s, T0 + 49 * HOUR + 1);
		expect(isDischarged(s, orig.id)).toBe(true);
		expect(s.steward.transfer(1)?.closedAt).toBeDefined();
		s.wakes.prune(T0 + 96 * HOUR);
		expect(s.wakes.byId(orig.id)).toBeUndefined();
		expect(s.wakes.byId(part1.id)).toBeUndefined();
		expect(s.wakes.byId(part2.id)).toBeUndefined();
		expect(s.wakes.byId(part2G3.id)).toBeUndefined();
	});
});
