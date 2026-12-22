import { expect, test } from "bun:test";
import { parseContextGuard } from "../../core/config/context-guard.ts";
import { guardedHealth } from "../../core/steward/steward-health.ts";
import { t3Meter } from "./meter.ts";
import { base, END, fixture, turn } from "./meter-fixture.test.ts";

const current = { tokens: 75_000, window: 150_000, at: END, source: "provider turn" } as const;

test("older sessions beyond the turn cap do not mark the active session incomplete", () =>
	fixture(async (db, path) => {
		turn(db, "antigravity", "fixture-provider");
		db.run(`DELETE FROM ${base}turn_items`);
		db.run(`INSERT INTO ${base}provider_threads VALUES ('retired', 'fixture-thread', 'antigravity', '{}')`);
		db.run(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1025)
			INSERT INTO ${base}provider_turns
			SELECT 'retired-' || n, 'retired', 'fixture-thread', n, 'fixture-attempt',
				datetime('2029-12-01 00:00:00', '+' || n || ' seconds'),
				datetime('2029-12-01 00:00:05', '+' || n || ' seconds'),
				'{}'
			FROM seq`);
		const meter = t3Meter(path, "fixture-thread", 0, true);
		if (!("rows" in meter)) throw Error(meter.unknown);
		expect(meter.partial).toBe("turn history incomplete");
		// a quality read is about the active session only: the items of every older turn took 18 s to read on a live database, and were thrown away
		expect(meter.rows).toHaveLength(1024);
		expect(meter.rows.filter((row) => row.toolCalls !== undefined).map((row) => row.session)).toEqual([
			"fixture-provider",
		]);
		expect(meter.quality).toEqual({ threadRereads: 0, sessionStart: expect.any(String) });
		const health = await guardedHealth({
			meter,
			probe: { readable: true, context: current },
			policy: parseContextGuard(undefined),
		});
		expect(health).toMatchObject({ verdict: "OK", unknown: [] });
	}));

test("an uncompacted active session that itself exceeds the turn cap stays incomplete", () =>
	fixture(async (db, path) => {
		turn(db, "antigravity", "fixture-provider");
		db.run(`DELETE FROM ${base}turn_items`);
		db.run(`WITH RECURSIVE seq(n) AS (SELECT 2 UNION ALL SELECT n + 1 FROM seq WHERE n <= 1025)
			INSERT INTO ${base}provider_turns
			SELECT 'active-' || n, 'fixture-provider', 'fixture-thread', n, 'fixture-attempt',
				datetime('2029-12-01 00:00:00', '+' || n || ' seconds'),
				datetime('2029-12-01 00:00:05', '+' || n || ' seconds'),
				'{}'
			FROM seq`);
		const meter = t3Meter(path, "fixture-thread", 0, true);
		if (!("rows" in meter)) throw Error(meter.unknown);
		expect(meter.quality).toEqual({
			threadRereads: 0,
			sessionStart: expect.any(String),
			unknown: "turn-item coverage incomplete",
		});
		const health = await guardedHealth({
			meter,
			probe: { readable: true, context: current },
			policy: parseContextGuard(undefined),
		});
		expect(health).toMatchObject({ verdict: "WATCH", unknown: ["turn-item coverage incomplete"] });

		db.run(
			`INSERT INTO ${base}turn_items VALUES ('fixture-run', 'fixture-provider', 'fixture-thread', 1, 'compaction', 'completed', '{}')`,
		);
		const compacted = t3Meter(path, "fixture-thread", 0, true);
		if (!("rows" in compacted)) throw Error(compacted.unknown);
		expect(compacted.quality).toEqual({ threadRereads: 0, boundary: END, sessionStart: expect.any(String) });
	}));
