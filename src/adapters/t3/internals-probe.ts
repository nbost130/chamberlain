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

/**
 * The statements whose plan can read the whole of `table` (or the whole of one of its indexes), under its own name or an alias. On a T3 database
 * of many gigabytes one of these holds the daemon's only thread for minutes (#202).
 */
export function fullScans(db: Database, sql: string[], table: string): string[] {
	return sql
		.filter((s) => s.toLowerCase().includes(table.toLowerCase()))
		.filter((s) => {
			const names = new Set([
				table,
				...[...s.matchAll(new RegExp(`${table}\\s+(?:as\\s+)?(\\w+)`, "gi"))].map((m) => m[1]),
			]);
			const plan = db.prepare(`explain query plan ${s}`).all() as { detail: string }[];
			return plan.some(({ detail }) => names.has(/^SCAN (\w+)/.exec(detail)?.[1] ?? ""));
		})
		.map((s) => s.replace(/\s+/g, " ").slice(0, 160));
}

/**
 * `.schema` also prints tables the engine makes itself and refuses to have created by hand: SQLite's bookkeeping table (from AUTOINCREMENT)
 * and the shadow tables of a virtual table (an FTS5 index has `_data`, `_idx`, `_docsize`, `_config`, `_content`). Creating the virtual table
 * makes its shadows, so these lines are dropped; nothing else is.
 */
function withoutEngineTables(schema: string): string {
	const virtuals = [...schema.matchAll(/^CREATE VIRTUAL TABLE\s+["'`]?(\w+)["'`]?\s+USING/gim)].map(
		(m) => m[1] as string,
	);
	let out = schema.replace(/^CREATE TABLE sqlite_(sequence|stat\d)\([^)]*\);?\s*$/gim, "");
	for (const v of virtuals)
		out = out.replace(
			new RegExp(`^CREATE TABLE ["'\`]?${v}_(data|idx|docsize|config|content)["'\`]?\\(.*$`, "gim"),
			"",
		);
	return out;
}

/**
 * A database with the schema and no rows: `sqlite3 .schema` output (CREATE statements only) run whole into memory, so a multi-line trigger
 * arrives intact. Anything else is refused, and so is a schema that does not load: a silently skipped object would let a missing table pass.
 */
export function schemaOnly(schema: string): Database {
	if (!/^\s*create\s/im.test(schema)) throw new Error("the schema file holds no CREATE statement");
	// A trigger body legitimately holds BEGIN, INSERT, UPDATE, DELETE and SELECT, so those are not refused; what could reach outside memory is.
	if (/^\s*(attach|detach|pragma|vacuum|drop)\b/im.test(schema))
		throw new Error("the schema file must hold schema (CREATE) statements only, as `sqlite3 .schema` prints them");
	const db = new Database(":memory:");
	try {
		db.exec(withoutEngineTables(schema));
	} catch (e) {
		db.close();
		throw new Error(`the schema did not load: ${String(e).slice(0, 200)}`);
	}
	return db;
}
