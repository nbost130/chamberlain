/**
 * Helpers for the live check of T3's state database (internals-contract.test.ts, #161): record the SQL the adapter's readers run, and ask
 * whether each statement still compiles against a schema. A reader that cannot read the database answers "unknown" and never throws, so a
 * T3 migration that renames a column would otherwise go unnoticed; compiling every statement against the schema makes it loud.
 */
import { Database } from "bun:sqlite";

type Method = (...a: unknown[]) => unknown;

/** Runs `fn` while recording every SQL string handed to bun:sqlite's `query` and `prepare`. The patch is always undone. */
export function recordingSql<T>(fn: () => T): { result: T; sql: string[] } {
	const proto = Database.prototype as unknown as Record<"query" | "prepare", Method>;
	const seen = new Set<string>();
	const originals = { query: proto.query, prepare: proto.prepare };
	for (const name of ["query", "prepare"] as const) {
		const original = originals[name];
		proto[name] = function (this: unknown, ...a: unknown[]) {
			if (typeof a[0] === "string") seen.add(a[0]);
			return original.apply(this, a);
		};
	}
	try {
		return { result: fn(), sql: [...seen] };
	} finally {
		proto.query = originals.query;
		proto.prepare = originals.prepare;
	}
}

/** The statements that do not compile against `db` (a missing table or column), each with the reason. */
export function uncompiled(db: Database, sql: string[]): { sql: string; error: string }[] {
	const bad: { sql: string; error: string }[] = [];
	for (const s of sql) {
		if (/^\s*pragma/i.test(s)) continue;
		try {
			db.prepare(s).finalize();
		} catch (e) {
			bad.push({ sql: s.replace(/\s+/g, " ").slice(0, 160), error: String(e).slice(0, 200) });
		}
	}
	return bad;
}

/** A database with the schema and no rows: `sqlite3 .schema` output run into memory. A statement that cannot run (a virtual table) is skipped. */
export function schemaOnly(schema: string): Database {
	const db = new Database(":memory:");
	for (const stmt of schema.split(/;\s*\n/)) {
		try {
			db.exec(stmt);
		} catch {
			// not something the readers use
		}
	}
	return db;
}
