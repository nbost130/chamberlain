/** Targeted tests for the in-transaction TypeScript graph walk in `pruneWakes`. */
import { describe, expect, test } from "bun:test";
import { useStewardSwitchFixtures } from "../../testing/steward-switch-fixtures.ts";
import { isDischarged } from "../steward/steward-discharge.ts";
import { transferPass } from "../steward/steward-transfer.ts";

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
});
