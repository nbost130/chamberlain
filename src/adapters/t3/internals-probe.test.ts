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

test("a reader on a changed schema answers undefined, which is why the statements are compiled rather than the answer trusted", () => {
	const changed = SCHEMA.replace("requested_at TEXT, completed_at", "asked_at TEXT, completed_at");
	expect(withDb(changed, (p) => readStewardQueue(p, "t"))).toBeUndefined();
	expect(withDb(SCHEMA, (p) => readStewardQueue(p, "t"))).toBeDefined();
});
