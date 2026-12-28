/**
 * The claim on the news (#151, fix round 1, finding 3): a connection that runs the fresh lane sees the news a command claims as claimed whether it
 * was opened before the first command was minted, and by whom it was minted. A connection that does not run the lane (the page, the command line)
 * reads exactly what it always read, and no fresh table, until it asks.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { useCoreSqliteStoreFixtures } from "../../testing/core-sqlite-store-fixtures.ts";
import { testRelay } from "../../testing/relay.ts";
import { runWakesCli } from "../delivery/wakes-cli.ts";
import { MIGRATIONS } from "./migrations.ts";
import { openStore } from "./sqlite-store.ts";

const command = (news: string[]) => ({
	commandId: "w#1",
	deliveryId: "w",
	seq: 1,
	threadId: "t",
	gen: 1,
	text: "x",
	newsIds: news,
	createdAt: 1,
});

const fixtures = useCoreSqliteStoreFixtures();

test("migration 27 preserves unresolved item claims from an existing database", () => {
	const dir = mkdtempSync(`${tmpdir()}/chamberlain-claims-upgrade-`);
	fixtures.dirs.push(dir);
	const path = `${dir}/ledger.db`;
	const db = fixtures.raw(path);
	db.exec("CREATE TABLE migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
	for (const m of MIGRATIONS.filter((x) => x.version <= 26)) {
		db.exec(m.sql);
		db.query("INSERT INTO migrations VALUES (?, ?, 'before')").run(m.version, m.name);
	}
	db.exec(`INSERT INTO held_wakes (delivery_id, message, queued_at) VALUES ('held', 'fixture', 1);
		INSERT INTO wake_command (command_id, delivery_id, seq, thread_id, gen, text, news_ids, created_at)
		VALUES ('w#1', 'w', 1, 'fixture-thread', 1, 'fixture', '["held"]', 2)`);
	db.close();
	const store = openStore(path);
	fixtures.open.push(store);
	store.fresh.claimNews();
	expect(store.wakes.held()).toEqual([]);
	expect(store.fresh.record("w#1", "rejected", 3)).toBe(true);
	expect(store.wakes.held().map((h) => h.deliveryId)).toEqual(["held"]);
});

test("a lane connection opened BEFORE the first command was minted, by another connection, still sees the news as claimed", () => {
	const dir = mkdtempSync(`${tmpdir()}/chamberlain-claims-`);
	try {
		const path = `${dir}/c.db`;
		const lane = openStore(path);
		lane.fresh.claimNews();
		const other = openStore(path);
		other.wakes.hold({ deliveryId: "n1", message: "news", queuedAt: 1, kind: "turn_ended" });
		other.wakes.hold({ deliveryId: "n2", message: "news", queuedAt: 2, kind: "turn_ended" });
		other.fresh.mint(command(["n1"]));
		expect(lane.wakes.held().map((h) => h.deliveryId)).toEqual(["n2"]);
		// a rejection releases it, for every connection that runs the lane
		other.fresh.record("w#1", "rejected", 5, 4);
		expect(lane.wakes.held().map((h) => h.deliveryId)).toEqual(["n1", "n2"]);
		other.close();
		lane.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a connection that does not run the lane keeps main's own held-news query: it only displays, and reads no fresh table", () => {
	const dir = mkdtempSync(`${tmpdir()}/chamberlain-claims-`);
	try {
		const path = `${dir}/c.db`;
		const lane = openStore(path);
		lane.wakes.hold({ deliveryId: "n1", message: "news", queuedAt: 1, kind: "turn_ended" });
		lane.fresh.mint(command(["n1"]));
		const page = openStore(path);
		expect(page.wakes.held().map((h) => h.deliveryId)).toEqual(["n1"]);
		page.fresh.claimNews();
		expect(page.wakes.held()).toEqual([]);
		page.close();
		lane.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the relay that runs the lane turns the claim on for its own connection when it is built, before any command exists there", () => {
	const dir = mkdtempSync(`${tmpdir()}/chamberlain-claims-`);
	try {
		const path = `${dir}/c.db`;
		const lane = openStore(path);
		const other = openStore(path);
		other.wakes.hold({ deliveryId: "n1", message: "news", queuedAt: 1, kind: "turn_ended" });
		other.fresh.mint(command(["n1"]));
		expect(lane.wakes.held().map((h) => h.deliveryId)).toEqual(["n1"]);
		const wake = { ready: () => true, fresh: true as const, send: async () => ({ ok: true }) };
		testRelay(lane, wake, {
			freshContext: { policy: "every-wake", thresholdTokens: 1, state: dir },
		});
		expect(lane.wakes.held()).toEqual([]);
		other.close();
		lane.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("`wakes list` is a separate connection that reads the held news through the claim: claimed news is not shown as waiting, and is named with its command", () => {
	const dir = mkdtempSync(`${tmpdir()}/chamberlain-claims-`);
	try {
		const path = `${dir}/c.db`;
		const lane = openStore(path);
		lane.wakes.hold({ deliveryId: "n1", message: "news", queuedAt: 1, kind: "turn_ended" });
		lane.wakes.hold({ deliveryId: "n2", message: "news", queuedAt: 2, kind: "turn_ended" });
		lane.wakes.enqueue({ deliveryId: "w", message: "text", queuedAt: 3, kind: "needs_input" });
		lane.fresh.mint({ ...command(["n1"]), commandId: "w#1", deliveryId: "w" });
		const cli = openStore(path);
		const lines: string[] = [];
		expect(runWakesCli(cli, ["list"], (l) => lines.push(l))).toBe(0);
		const held = lines.slice(lines.findIndex((l) => l.startsWith("held for the Steward")));
		expect(held[0]).toContain(": 1");
		expect(held.join("\n")).toContain("n2");
		expect(held.join("\n")).not.toMatch(/^ {2}n1\b/m);
		expect(lines.join("\n")).toContain("claimed by the fresh command w#1, which T3 has not answered");
		cli.close();
		lane.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("`wakes fresh-check` answers with the very check the daemon makes at start: 1 and the reason when it would refuse, 0 when it would not", () => {
	const s = openStore(":memory:");
	const say: string[] = [];
	expect(runWakesCli(s, ["fresh-check", "off"], (l) => say.push(l))).toBe(0);
	s.wakes.enqueue({ deliveryId: "w", message: "text", queuedAt: 1, kind: "needs_input" });
	s.fresh.mint({ ...command([]), commandId: "w#1", deliveryId: "w" });
	say.length = 0;
	expect(runWakesCli(s, ["fresh-check", "off"], (l) => say.push(l))).toBe(1);
	expect(say.join("\n")).toContain("fresh commands have no answer from T3");
	expect(runWakesCli(s, ["fresh-check", "on"], () => {})).toBe(0);
	s.close();
});
