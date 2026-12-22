/** No reader of T3's turn items may read the whole table: on a live database it is many gigabytes, and T3 has no index on `provider_turn_id` (#202). */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { deskTurns } from "./desk-record.ts";
import { fullScans, recordingSql } from "./internals-probe.ts";
import { t3Meter } from "./meter.ts";
import { base, fixture, turn } from "./meter-fixture.test.ts";

const TABLE = `${base}turn_items`;

/** The indexes T3 0.1.18 keeps on the table that these readers can use, and the keys of the tables they join. */
const INDEXES = `
	CREATE INDEX items_thread_ordinal ON ${TABLE}(thread_id, ordinal);
	CREATE INDEX items_run_ordinal ON ${TABLE}(run_id, ordinal);
	CREATE INDEX items_thread_type ON ${TABLE}(thread_id, type, status);
	CREATE UNIQUE INDEX turns_id ON ${base}provider_turns(provider_turn_id);
	CREATE INDEX turns_thread ON ${base}provider_turns(thread_id);
	CREATE UNIQUE INDEX attempts_id ON ${base}run_attempts(attempt_id);`;

test("the meter and the desk audit find a turn's items by an index T3 still has", () =>
	fixture((db, path) => {
		db.exec(INDEXES);
		turn(db, "claudeAgent");
		db.run(`ALTER TABLE ${TABLE} ADD COLUMN updated_at`);
		db.run(`CREATE TABLE ${base}subagents (thread_id, child_thread_id)`);
		const { result, sql } = recordingSql(() => {
			const desk = deskTurns(path, () => "fixture-thread");
			const list = desk.list({ after: "", until: "2031", limit: 5 });
			return {
				list,
				read: desk.read({ id: "fixture-provider", at: "", items: 0, rev: "" }),
				meter: t3Meter(path, "fixture-thread", 0, true),
			};
		});
		// each reader found the items, so the statements below are the ones that did it
		expect(result.list?.[0]?.items).toBe(5);
		expect(result.read?.ran).toHaveLength(5);
		expect(result.meter).toMatchObject({ rows: [{ toolCalls: 5 }] });
		expect(sql.filter((s) => s.includes(TABLE)).length).toBeGreaterThanOrEqual(4);
		expect(fullScans(db, sql, TABLE)).toEqual([]);
	}));

test("the desk's reads keep to its threads when the planner has statistics, and keep T3's order at the item cap", () =>
	fixture((db, path) => {
		db.exec(INDEXES);
		turn(db, "claudeAgent");
		db.run(`ALTER TABLE ${TABLE} ADD COLUMN updated_at`);
		db.run(`CREATE TABLE ${base}subagents (thread_id, child_thread_id)`);
		db.run(`CREATE INDEX items_thread_run ON ${TABLE}(thread_id, run_id)`);
		db.run(`DELETE FROM ${TABLE}`);
		const add = db.query(
			`INSERT INTO ${TABLE} VALUES (?, 'fixture-provider', 'fixture-thread', ?, ?, 'completed', ?, 't0')`,
		);
		db.transaction(() => {
			for (let i = 0; i < 399; i++) add.run("fixture-run", i, "reasoning", "{}");
			add.run("fixture-run", 399, "command_execution", '{"input":"pwd"}');
			add.run("a-run-that-sorts-first", 400, "subagent", "{}");
			// the desk's own thread holds nearly every row, which is when statistics argue for a scan
			for (let i = 0; i < 20_000; i++)
				db.query(
					`INSERT INTO ${TABLE} VALUES ('old', 'old-turn', 'fixture-thread', ?, 'reasoning', 'completed', '{}', 't0')`,
				).run(i);
		})();
		db.run("ANALYZE");
		const { result, sql } = recordingSql(() => {
			const desk = deskTurns(path, () => "fixture-thread");
			return {
				list: desk.list({ after: "", until: "2031", limit: 5 }),
				read: desk.read({ id: "fixture-provider", at: "", items: 0, rev: "" }),
			};
		});
		expect(result.list).toMatchObject([{ id: "fixture-provider", items: 401, rev: "401 t0" }]);
		expect(result.read).toEqual({ ran: [{ tool: "Bash", input: { command: "pwd" } }], refused: 0, unreadable: 1 });
		expect(fullScans(db, sql, TABLE)).toEqual([]);
	}));

test("a turn with no run has its items reported unread, not absent", () =>
	fixture((db, path) => {
		turn(db, "claudeAgent");
		db.run(`UPDATE ${base}provider_turns SET run_attempt_id = NULL`);
		const read = t3Meter(path, "fixture-thread", 0, true);
		expect(read).toMatchObject({ quality: { unknown: "turn-item coverage incomplete" } });
		expect("rows" in read && read.rows?.[0]?.toolCalls).toBeUndefined();
	}));

test("a whole-table read is named, by the table's own name or an alias", () => {
	using db = new Database(":memory:");
	db.exec(`CREATE TABLE ${TABLE} (thread_id, provider_turn_id); CREATE INDEX i ON ${TABLE}(thread_id)`);
	const scans = (where: string, alias = "") =>
		fullScans(db, [`select * from ${TABLE} ${alias} where ${where}`, "select 1"], TABLE).length;
	expect(scans("provider_turn_id = 'a'")).toBe(1);
	expect(scans("x.provider_turn_id = 'a'", "as x")).toBe(1);
	expect(scans("x.provider_turn_id = 'a'", "x")).toBe(1);
	expect(scans("thread_id = 'a'")).toBe(0);
});
