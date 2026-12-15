import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolveSteward, t3Transcript, threadReadKey } from "./transcript.ts";

const session = "11111111-2222-3333-4444-555555555555";

test("identity follows the active provider thread, not newest transcript", () => {
	const dir = mkdtempSync(`${tmpdir()}/health-db-`),
		path = `${dir}/state.sqlite`;
	const db = new Database(path);
	try {
		writeFileSync(`${dir}/steward-thread`, "steward", { mode: 0o600 });
		db.exec(
			"create table orchestration_v2_projection_threads(thread_id text, active_provider_thread_id text); create table orchestration_v2_projection_provider_threads(provider_thread_id text, provider_session_id text, payload_json text); create table orchestration_v2_projection_provider_sessions(provider_session_id text, payload_json text)",
		);
		db.query("insert into orchestration_v2_projection_threads values (?,?)").run("steward", "active");
		db.query("insert into orchestration_v2_projection_provider_threads values (?,?,?)").run(
			"active",
			"provider",
			JSON.stringify({ nativeThreadRef: { driver: "claudeAgent", nativeId: session } }),
		);
		db.query("insert into orchestration_v2_projection_provider_sessions values (?,?)").run(
			"provider",
			JSON.stringify({ cwd: "/home/test/Projects/chamberlain" }),
		);
		expect(resolveSteward(path, dir)).toEqual({
			thread: "steward",
			session,
			project: "-home-test-Projects-chamberlain",
		});
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the transcript is the Claude Code file for that session under the Steward's project folder", async () => {
	const dir = mkdtempSync(`${tmpdir()}/health-db-`),
		path = `${dir}/state.sqlite`;
	const db = new Database(path);
	try {
		writeFileSync(`${dir}/steward-thread`, "steward", { mode: 0o600 });
		db.exec(
			"create table orchestration_v2_projection_threads(thread_id text, active_provider_thread_id text); create table orchestration_v2_projection_provider_threads(provider_thread_id text, provider_session_id text, payload_json text); create table orchestration_v2_projection_provider_sessions(provider_session_id text, payload_json text)",
		);
		db.query("insert into orchestration_v2_projection_threads values (?,?)").run("steward", "active");
		db.query("insert into orchestration_v2_projection_provider_threads values (?,?,?)").run(
			"active",
			"provider",
			JSON.stringify({ nativeThreadRef: { driver: "claudeAgent", nativeId: session } }),
		);
		db.query("insert into orchestration_v2_projection_provider_sessions values (?,?)").run(
			"provider",
			JSON.stringify({ cwd: "/home/test/Projects/chamberlain" }),
		);
		expect(await t3Transcript({ dbPath: path, conf: dir, claudeDir: "/claude" })).toMatchObject({
			path: `/claude/projects/-home-test-Projects-chamberlain/${session}.jsonl`,
			session,
			thread: "steward",
		});
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the Steward's thread reads are its t3_thread_read calls and its peek.ts runs, by the thread they read", () => {
	expect(threadReadKey("mcp__t3-code__t3_thread_read", { threadId: "t1", environmentId: "env" })).toBe("env:t1");
	expect(threadReadKey("mcp__t3-code__t3_thread_read", { threadId: "t1" })).toBe("local:t1");
	expect(threadReadKey("Bash", { command: "bun src/adapters/t3/peek.ts main thread-9 5" })).toBe("main:thread-9");
	expect(threadReadKey("Bash", { command: "ls" })).toBeUndefined();
	expect(threadReadKey("Read", { file_path: "/x" })).toBeUndefined();
});

describe("the Steward thread's earlier sessions", () => {
	const id = (c: string) => [8, 4, 4, 4, 12].map((n) => c.repeat(n)).join("-");
	const cwd = "/home/test/Projects/chamberlain";
	let dir: string;
	let claude: string;
	let path: string;
	let db: Database;

	const provider = (
		providerThread: string,
		threadId: string,
		nativeId: string,
		o: { driver?: string; cwd?: string; written?: number; transcript?: boolean } = {},
	) => {
		db.query("insert into orchestration_v2_projection_provider_threads values (?,?,?,?)").run(
			providerThread,
			threadId,
			`s-${providerThread}`,
			JSON.stringify({ nativeThreadRef: { driver: o.driver ?? "claudeAgent", nativeId } }),
		);
		db.query("insert into orchestration_v2_projection_provider_sessions values (?,?)").run(
			`s-${providerThread}`,
			JSON.stringify({ cwd: o.cwd ?? cwd }),
		);
		if (o.transcript === false) return;
		const folder = `${claude}/projects/${(o.cwd ?? cwd).replace(/[^a-zA-Z0-9]/g, "-")}`;
		mkdirSync(folder, { recursive: true });
		writeFileSync(`${folder}/${nativeId}.jsonl`, "{}\n");
		const at = new Date(o.written ?? Date.now());
		utimesSync(`${folder}/${nativeId}.jsonl`, at, at);
	};

	beforeEach(() => {
		dir = mkdtempSync(`${tmpdir()}/health-earlier-`);
		claude = `${dir}/claude`;
		path = `${dir}/state.sqlite`;
		writeFileSync(`${dir}/steward-thread`, "steward", { mode: 0o600 });
		db = new Database(path);
		db.exec(
			"create table orchestration_v2_projection_threads(thread_id text, active_provider_thread_id text); create table orchestration_v2_projection_provider_threads(provider_thread_id text, thread_id text, provider_session_id text, payload_json text); create table orchestration_v2_projection_provider_sessions(provider_session_id text, payload_json text)",
		);
		db.query("insert into orchestration_v2_projection_threads values (?,?)").run("steward", "now");
	});
	afterEach(() => {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("the transcript lists the thread's other Claude sessions that have a file, newest write first, never the current one", async () => {
		const t0 = Date.parse("2026-12-15T00:00:00Z");
		provider("now", "steward", id("1"), { written: t0 + 30 * 60_000 });
		provider("old", "steward", id("2"), { written: t0 });
		provider("newer", "steward", id("3"), { written: t0 + 20 * 60_000 });
		provider("newest-but-one", "steward", id("4"), { written: t0 + 10 * 60_000 });
		const t = await t3Transcript({ dbPath: path, conf: dir, claudeDir: claude });
		expect(t.session).toBe(id("1"));
		const earlier = await t.recent!();
		expect(earlier.map((e) => e.session)).toEqual([id("3"), id("4"), id("2")]);
		expect(earlier[0]!.path).toBe(`${claude}/projects/-home-test-Projects-chamberlain/${id("3")}.jsonl`);
	});

	test("another thread's sessions, a session of another driver, one with no file and one with an odd id are left out", async () => {
		provider("now", "steward", id("1"));
		provider("a", "another-thread", id("2"));
		provider("b", "steward", id("3"), { driver: "codex" });
		provider("c", "steward", id("4"), { transcript: false });
		provider("d", "steward", "not-a-session-id");
		provider("e", "steward", id("5"), { cwd: "relative/path" });
		provider("fine", "steward", id("6"), { cwd: "/home/test/other" });
		const t = await t3Transcript({ dbPath: path, conf: dir, claudeDir: claude });
		expect((await t.recent!()).map((e) => e.session)).toEqual([id("6")]);
	});

	test("a session that two provider threads name is listed once, and no more than the cap are returned", async () => {
		provider("now", "steward", id("1"));
		const recent = Date.now() + 3_600_000;
		provider("x", "steward", id("2"), { written: recent });
		provider("y", "steward", id("2"), { written: recent });
		for (let i = 0; i < 40; i++)
			provider(`p${i}`, "steward", `${String(i).padStart(8, "0")}-0000-0000-0000-000000000000`);
		const t = await t3Transcript({ dbPath: path, conf: dir, claudeDir: claude });
		const earlier = await t.recent!();
		expect(earlier).toHaveLength(30);
		expect(earlier.filter((e) => e.session === id("2"))).toHaveLength(1);
	});
});
