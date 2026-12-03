import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { recordingSql, schemaOnly, uncompiled } from "./internals-probe.ts";
import { readStewardQueue } from "./queue.ts";

const SCHEMA = `CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, status TEXT, ordinal INTEGER, requested_at TEXT, completed_at TEXT, payload_json TEXT);
CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, role TEXT, payload_json TEXT);
CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, type TEXT, updated_at TEXT);
CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, created_at TEXT, resolved_at TEXT);
`;

function withDb<T>(schema: string, f: (path: string) => T): T {
	const dir = `${process.env.TMPDIR}/internals-probe-${crypto.randomUUID()}`;
	require("node:fs").mkdirSync(dir);
	const path = `${dir}/s.sqlite`;
	const db = new Database(path);
	db.exec(schema);
	db.close();
	return f(path);
}

test("the SQL a reader runs is recorded, and the recording is undone afterwards", () => {
	const before = Database.prototype.query;
	const { sql } = withDb(SCHEMA, (p) => recordingSql(() => readStewardQueue(p, "t")));
	expect(sql.some((s) => s.includes("orchestration_v2_projection_runs"))).toBe(true);
	expect(sql.some((s) => s.includes("orchestration_v2_projection_runtime_requests"))).toBe(true);
	expect(Database.prototype.query).toBe(before);
});

test("statements that match the schema compile, and one naming a missing column is reported", () => {
	const { sql } = withDb(SCHEMA, (p) => recordingSql(() => readStewardQueue(p, "t")));
	expect(uncompiled(schemaOnly(SCHEMA), sql)).toEqual([]);
	// the same schema with a column a reader uses renamed away, as a T3 migration might
	const renamed = schemaOnly(SCHEMA.replace("requested_at TEXT, completed_at", "asked_at TEXT, completed_at"));
	const bad = uncompiled(renamed, sql);
	expect(bad.length).toBeGreaterThan(0);
	expect(bad[0]?.error).toContain("requested_at");
});

test("a multi-line trigger in the schema file survives the load, so a statement that needs it is not silently dropped", () => {
	const withTrigger = `${SCHEMA}CREATE TABLE audit (n INTEGER);
CREATE TRIGGER runs_audit AFTER INSERT ON orchestration_v2_projection_runs
BEGIN
  INSERT INTO audit (n) VALUES (1);
END;
`;
	const db = schemaOnly(withTrigger);
	expect(db.query("select name from sqlite_master where type = 'trigger'").all()).toEqual([{ name: "runs_audit" }]);
});

test("the schema as `sqlite3 .schema` prints it loads, including the bookkeeping table AUTOINCREMENT adds", () => {
	const printed =
		"CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER);\nCREATE TABLE sqlite_sequence(name,seq);\n";
	expect(schemaOnly(printed).query("select name from sqlite_master where name = 'ledger'").all()).toEqual([
		{ name: "ledger" },
	]);
});

test("a virtual table and the shadow tables `.schema` prints beside it load as one, and a trigger over it survives", () => {
	const printed = `CREATE TABLE msgs (id INTEGER PRIMARY KEY, text TEXT);
CREATE VIRTUAL TABLE msgs_search USING fts5(
  text
);
/* msgs_search(text) */
CREATE TABLE 'msgs_search_data'(id INTEGER PRIMARY KEY, block BLOB);
CREATE TABLE 'msgs_search_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;
CREATE TABLE 'msgs_search_docsize'(id INTEGER PRIMARY KEY, sz BLOB, origin INTEGER);
CREATE TABLE 'msgs_search_config'(k PRIMARY KEY, v) WITHOUT ROWID;
CREATE TRIGGER msgs_ai AFTER INSERT ON msgs
BEGIN
  INSERT INTO msgs_search (rowid, text) VALUES (new.id, new.text);
END;
`;
	const db = schemaOnly(printed);
	db.exec("insert into msgs (id, text) values (1, 'hello')");
	expect(db.query("select rowid from msgs_search where msgs_search match 'hello'").all()).toEqual([{ rowid: 1 }]);
});

test("a schema file that does not load, holds nothing, or reaches outside memory is refused rather than half-read", () => {
	expect(() => schemaOnly("CREATE TABLE a (x INTEGER);\nCREATE TABLE b (y INTEGER")).toThrow("did not load");
	expect(() => schemaOnly("")).toThrow("no CREATE");
	expect(() => schemaOnly("ATTACH DATABASE '/tmp/x.db' AS x;\nCREATE TABLE a (x INTEGER);")).toThrow(
		"CREATE) statements only",
	);
});

test("a reader on a changed schema answers undefined, which is why the statements are compiled rather than the answer trusted", () => {
	const changed = SCHEMA.replace("requested_at TEXT, completed_at", "asked_at TEXT, completed_at");
	expect(withDb(changed, (p) => readStewardQueue(p, "t"))).toBeUndefined();
	expect(withDb(SCHEMA, (p) => readStewardQueue(p, "t"))).toBeDefined();
});
