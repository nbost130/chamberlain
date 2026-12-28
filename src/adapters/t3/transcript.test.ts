import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { measure } from "../../core/steward/steward-health.ts";
import { assistant, row } from "../../testing/core-steward-health-fixtures.ts";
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
		const transcript = await t3Transcript({ dbPath: path, conf: dir, claudeDir: "/claude" });
		expect(transcript).toMatchObject({
			path: `/claude/projects/-home-test-Projects-chamberlain/${session}.jsonl`,
			session,
			thread: "steward",
		});
		const lines = [
			row({ type: "user", message: { content: "/steward-handoff" } }),
			assistant(2000, [{ type: "tool_use", id: "read", name: "Read", input: { file_path: transcript.path } }]),
		];
		expect((await measure(lines, session)).selfReads).toBe(1);
		expect((await measure(lines, session, Date.now(), { isHandoffPrompt: transcript.isHandoffPrompt })).selfReads).toBe(
			0,
		);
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

	const numId = (n: number) => `${String(n).padStart(8, "0")}-0000-0000-0000-000000000000`;
	const seed = (fn: () => void) => db.transaction(fn)();

	const provider = (
		providerThread: string,
		threadId: string,
		nativeId: string,
		o: { driver?: string; cwd?: string; written?: number; updatedAt?: number; transcript?: boolean } = {},
	) => {
		const updatedAt = new Date(o.updatedAt ?? o.written ?? Date.now()).toISOString();
		db.query("insert into orchestration_v2_projection_provider_threads values (?,?,?,?,?)").run(
			providerThread,
			threadId,
			`s-${providerThread}`,
			updatedAt,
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

	const countedStat = () => {
		const counts = { calls: 0, inFlight: 0, maxInFlight: 0 };
		return {
			get calls() {
				return counts.calls;
			},
			get maxInFlight() {
				return counts.maxInFlight;
			},
			stat: async (p: string) => {
				counts.calls++;
				counts.maxInFlight = Math.max(counts.maxInFlight, ++counts.inFlight);
				try {
					return await stat(p);
				} finally {
					counts.inFlight--;
				}
			},
		};
	};

	beforeEach(() => {
		dir = mkdtempSync(`${tmpdir()}/health-earlier-`);
		claude = `${dir}/claude`;
		path = `${dir}/state.sqlite`;
		writeFileSync(`${dir}/steward-thread`, "steward", { mode: 0o600 });
		db = new Database(path);
		db.exec(
			"create table orchestration_v2_projection_threads(thread_id text, active_provider_thread_id text); create table orchestration_v2_projection_provider_threads(provider_thread_id text, thread_id text, provider_session_id text, updated_at text, payload_json text); create table orchestration_v2_projection_provider_sessions(provider_session_id text, payload_json text)",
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
		provider("old", "steward", id("2"), { written: t0, updatedAt: t0 + 25 * 60_000 });
		provider("newer", "steward", id("3"), { written: t0 + 20 * 60_000, updatedAt: t0 + 5 * 60_000 });
		provider("newest-but-one", "steward", id("4"), { written: t0 + 10 * 60_000, updatedAt: t0 + 15 * 60_000 });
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
		const recent = Date.now() + 3_600_000;
		seed(() => {
			provider("now", "steward", id("1"));
			provider("x", "steward", id("2"), { written: recent });
			provider("y", "steward", id("2"), { written: recent });
			for (let i = 0; i < 40; i++) provider(`p${i}`, "steward", numId(i));
		});
		const t = await t3Transcript({ dbPath: path, conf: dir, claudeDir: claude });
		const earlier = await t.recent!();
		expect(earlier).toHaveLength(30);
		expect(earlier.filter((e) => e.session === id("2"))).toHaveLength(1);
	});

	test("a newer missing row does not hide an older readable transcript for the same session under another project directory (#194)", async () => {
		const t0 = Date.parse("2026-12-15T00:00:00Z");
		seed(() => {
			provider("now", "steward", id("1"), { written: t0 + 40 * 60_000 });
			provider("missing-dup-1", "steward", id("2"), {
				cwd: "/home/test/Projects/moved",
				updatedAt: t0 + 30 * 60_000,
				transcript: false,
			});
			provider("missing-dup-2", "steward", id("2"), {
				cwd: "/home/test/Projects/moved",
				updatedAt: t0 + 25 * 60_000,
				transcript: false,
			});
			provider("readable-old", "steward", id("2"), {
				cwd: "/home/test/Projects/chamberlain",
				written: t0 + 20 * 60_000,
			});
			provider("both-new", "steward", id("3"), { cwd: "/home/test/Projects/new-dir", written: t0 + 15 * 60_000 });
			provider("both-old", "steward", id("3"), { cwd: "/home/test/Projects/old-dir", written: t0 + 10 * 60_000 });
		});
		const spy = countedStat();
		const t = await t3Transcript({ dbPath: path, conf: dir, claudeDir: claude, stat: spy.stat });
		expect(await t.recent!()).toEqual([
			{ path: `${claude}/projects/-home-test-Projects-chamberlain/${id("2")}.jsonl`, session: id("2") },
			{ path: `${claude}/projects/-home-test-Projects-new-dir/${id("3")}.jsonl`, session: id("3") },
		]);
		// Identical missing path was deduplicated before probing (1 stat for moved, 1 for chamberlain, 2 for id("3") dirs).
		expect(spy.calls).toBe(4);
	});

	test("many historical provider threads only stat the newest bounded batch in parallel (#194)", async () => {
		const t0 = Date.parse("2026-12-01T00:00:00Z");
		seed(() => {
			provider("now", "steward", id("f"), { written: t0 + 1000 * 60_000 });
			for (let i = 0; i < 500; i++) provider(`p${i}`, "steward", numId(i), { written: t0 + i * 60_000 });
		});
		const spy = countedStat();
		const t = await t3Transcript({ dbPath: path, conf: dir, claudeDir: claude, stat: spy.stat });
		const earlier = await t.recent!();
		expect(earlier).toHaveLength(30);
		expect(earlier.map((e) => e.session)).toEqual(Array.from({ length: 30 }, (_, k) => numId(499 - k)));
		expect(spy.calls).toBe(30);
		expect(spy.maxInFlight).toBeGreaterThan(1);
		expect(spy.maxInFlight).toBeLessThanOrEqual(30);
	});

	test("missing recent transcripts are skipped and backfilled from the next bounded batch (#194)", async () => {
		const t0 = Date.parse("2026-12-01T00:00:00Z");
		seed(() => {
			provider("now", "steward", id("f"), { written: t0 + 1000 * 60_000 });
			for (let i = 0; i < 200; i++)
				provider(`p${i}`, "steward", numId(i), {
					written: t0 + i * 60_000,
					transcript: i < 185,
				});
		});
		const spy = countedStat();
		const t = await t3Transcript({ dbPath: path, conf: dir, claudeDir: claude, stat: spy.stat });
		const earlier = await t.recent!();
		expect(earlier).toHaveLength(30);
		expect(earlier.map((e) => e.session)).toEqual(Array.from({ length: 30 }, (_, k) => numId(184 - k)));
		expect(spy.calls).toBe(60);
	});

	test("when every historical transcript is missing, stat calls still stop at the bounded candidate window (#194)", async () => {
		const t0 = Date.parse("2026-12-01T00:00:00Z");
		seed(() => {
			provider("now", "steward", id("f"), { written: t0 + 1000 * 60_000 });
			for (let i = 0; i < 500; i++)
				provider(`p${i}`, "steward", numId(i), { written: t0 + i * 60_000, transcript: false });
		});
		const spy = countedStat();
		const t = await t3Transcript({ dbPath: path, conf: dir, claudeDir: claude, stat: spy.stat });
		expect(await t.recent!()).toEqual([]);
		expect(spy.calls).toBe(120);
	});

	test("newer non-Claude and duplicate rows do not starve valid Claude candidates or trigger extra stats (#194)", async () => {
		const t0 = Date.parse("2026-12-01T00:00:00Z");
		seed(() => {
			provider("now", "steward", id("f"), { written: t0 + 1000 * 60_000 });
			for (let i = 0; i < 30; i++) provider(`claude-${i}`, "steward", numId(i), { written: t0 + i * 60_000 });
			for (let i = 0; i < 150; i++)
				provider(`codex-${i}`, "steward", numId(500 + i), {
					driver: "codex",
					written: t0 + (200 + i) * 60_000,
					transcript: false,
				});
			provider("dup-current", "steward", id("f"), { written: t0 + 999 * 60_000, transcript: false });
		});
		const spy = countedStat();
		const t = await t3Transcript({ dbPath: path, conf: dir, claudeDir: claude, stat: spy.stat });
		const earlier = await t.recent!();
		expect(earlier).toHaveLength(30);
		expect(earlier.map((e) => e.session)).toEqual(Array.from({ length: 30 }, (_, k) => numId(29 - k)));
		expect(spy.calls).toBe(30);
	});
});
