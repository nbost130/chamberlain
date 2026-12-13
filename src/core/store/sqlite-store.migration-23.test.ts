/**
 * Migration 23 (#178): every existing ruling comes back with scope `steward` and its history intact, plus one line saying so; until_closed is
 * empty; `until-closed` is a housekeeping reason now and `repeat` is not, and a row that carried `repeat` stays retired with the reason in its note.
 */
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { useCoreSqliteStoreFixtures } from "../../testing/core-sqlite-store-fixtures.ts";
import { MIGRATIONS } from "./migrations.ts";
import { openStore } from "./sqlite-store.ts";

const { open, dirs, raw } = useCoreSqliteStoreFixtures();

function at22() {
	const d = mkdtempSync(`${tmpdir()}/chamberlain-store-`);
	dirs.push(d);
	const path = `${d}/v22.db`;
	const db = raw(path);
	db.exec("CREATE TABLE migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
	for (const m of MIGRATIONS.filter((x) => x.version <= 22)) {
		db.exec(m.sql);
		db.query("INSERT INTO migrations (version, name, applied_at) VALUES (?, ?, 'then')").run(m.version, m.name);
	}
	const ins = db.query(
		"INSERT INTO rulings (id, seq, date, words, decides, source, status, confirmed, confirmed_at, retired_at, retired_how, retired_reason, retired_why, history) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	const h1 = [
		{ t: "2026-11-01T09:00:00.000Z", what: "stated in chat" },
		{ t: "2026-11-02T09:00:00.000Z", what: "wording edited", from: "old wording" },
	];
	ins.run(
		"R1",
		1,
		"2026-11-01",
		"w1",
		"d1",
		"chat",
		"in-force",
		1,
		"2026-11-01T09:00:00.000Z",
		null,
		null,
		null,
		null,
		JSON.stringify(h1),
	);
	ins.run("R2", 2, "2026-11-02", "w2", "d2", "card", "proposed", 0, null, null, null, null, null, "[]");
	ins.run(
		"R3",
		3,
		"2026-11-03",
		"w3",
		"d3",
		"chat",
		"retired",
		1,
		"2026-11-03T09:00:00.000Z",
		"2026-11-04T09:00:00.000Z",
		"retired",
		"superseded",
		"by R1",
		"[]",
	);
	ins.run(
		"R4",
		4,
		"2026-11-04",
		"w4",
		"d4",
		"chat",
		"retired",
		1,
		"2026-11-04T09:00:00.000Z",
		"2026-11-05T09:00:00.000Z",
		"retired",
		"repeat",
		null,
		"[]",
	);
	const before = db.query("SELECT * FROM rulings ORDER BY seq").all() as Record<string, unknown>[];
	db.close();
	return { path, before, h1 };
}

test("every existing ruling comes back scope steward, its history intact with one migration line, no until-closed", () => {
	const { path, before, h1 } = at22();
	const s = openStore(path);
	open.push(s);
	const list = s.rulings.list();
	expect(list.map((r) => [r.id, r.scope, r.untilClosed])).toEqual([
		["R1", "steward", undefined],
		["R2", "steward", undefined],
		["R3", "steward", undefined],
		["R4", "steward", undefined],
	]);
	const r1 = list[0]!.history ?? [];
	expect(r1.slice(0, 2)).toEqual(h1);
	expect(r1).toHaveLength(3);
	expect(r1[2]!.what).toBe(
		"scope steward (migration 23 added scopes; this ruling reaches the Steward alone, as before)",
	);
	expect(list.map((r): unknown[] => [r.status, r.confirmed, r.decides, r.words])).toEqual(
		before.map((b): unknown[] => [b.status, Boolean(b.confirmed), b.decides, b.words]),
	);
	expect([list[2]!.retiredHow, list[2]!.retiredWhy]).toEqual(["superseded", "by R1"]);
});

test("a row retired as repeat stays retired, the reason kept in its note and a history line; repeat is refused from now on", () => {
	const { path } = at22();
	const s = openStore(path);
	open.push(s);
	const r4 = s.rulings.list()[3]!;
	expect([r4.status, r4.retiredHow, r4.retiredWhy]).toEqual([
		"retired",
		"retired",
		"repeat of a rule the decision rights state",
	]);
	expect((r4.history ?? []).map((h) => h.what)).toContain(
		"retired as repeat; migration 23 keeps it retired, the reason in its note",
	);
	s.close();
	const db = raw(path);
	expect(() => db.exec("UPDATE rulings SET retired_reason = 'repeat' WHERE id = 'R4'")).toThrow(
		/retired_reason must be/,
	);
	db.exec("UPDATE rulings SET retired_reason = 'until-closed' WHERE id = 'R4'");
	expect(() => db.exec("UPDATE rulings SET scope = 'nowhere' WHERE id = 'R1'")).toThrow();
	expect(() => db.exec("UPDATE rulings SET until_closed = 'acme' WHERE id = 'R1'")).toThrow();
	db.exec("UPDATE rulings SET scope = 'repo:acme/site', until_closed = 'acme/site#12' WHERE id = 'R1'");
	db.close();
});
