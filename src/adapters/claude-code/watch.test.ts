import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeThread, type ThreadInput } from "../../core/adapter/adapter.ts";
import { decide } from "../../core/decide/decide.ts";
import {
	claudeDirs,
	OTHER,
	prompt,
	recordingSink,
	SESSION,
	said,
	toolCall,
	toolResult,
} from "../../testing/claude-code-fixtures.ts";
import { appendHook, hookRecord, readHooks } from "./hooks.ts";
import { claudeServer } from "./server.ts";
import { readSession } from "./transcript.ts";
import { Scanner, watchClaude } from "./watch.ts";

const T = Date.now() - 60_000;
const hook = (ms: number, name: string, more: object = {}) => ({
	at: ms,
	session_id: SESSION,
	hook_event_name: name,
	...more,
});
const notice = (ms: number, type: string) => hook(ms, "Notification", { notification_type: type });

function rig(steward?: string) {
	const dirs = claudeDirs();
	const server = claudeServer({ name: "mac", adapter: "claude-code", projectsDir: dirs.projects });
	const env = { state: dirs.state, steward: () => steward };
	const out = recordingSink();
	const scanner = new Scanner(server, env);
	return { ...dirs, server, env, ...out, scan: () => scanner.scan(out.sink) };
}

/** What the core's rules find in a run of sightings, as the engine would. */
function wakes(seen: ReturnType<typeof rig>["seen"]): string[] {
	let prev: ReturnType<typeof normalizeThread> | undefined;
	return seen.flatMap((s) => {
		const thread: ThreadInput = {
			id: s.id,
			title: "t",
			status: s.status,
			pendingRequestId: s.request ?? null,
			latestRunId: s.run ?? null,
		};
		const next = normalizeThread(thread);
		const found = decide(prev, next, new Set()).map((c) => c.kind);
		prev = next;
		return found;
	});
}

describe("server entry", () => {
	test("defaults are the claude on PATH and ~/.claude/projects; a blank key is refused", () => {
		const s = claudeServer({ name: "mac", adapter: "claude-code" });
		expect(s.claudeBin).toBe("claude");
		expect(s.projectsDir.endsWith("/.claude/projects")).toBe(true);
		expect(s.projectsDir.startsWith("~")).toBe(false);
		expect(() => claudeServer({ name: "mac", adapter: "claude-code", claudeBin: " " })).toThrow("claudeBin");
	});
});

describe("transcripts only", () => {
	test("a turn that finishes wakes once, and says it watches transcripts only", () => {
		const r = rig();
		r.write(SESSION, [prompt(T, "fix the cart")]);
		r.scan();
		r.scan();
		r.append(SESSION, [said(T + 1000)]);
		r.scan();
		expect(r.statuses()).toEqual(["running", "completed"]);
		expect(wakes(r.seen)).toEqual(["turn_ended"]);
		expect(r.links).toEqual([{ up: true, mode: "transcripts only" }]);
		expect(r.synced).toEqual([true]);
	});

	test("a first sighting with a pending question wakes once", () => {
		const r = rig();
		r.write(SESSION, [prompt(T, "go"), toolCall(T + 1, "AskUserQuestion", "toolu_q")]);
		r.scan();
		r.scan();
		expect(r.seen).toEqual([{ id: SESSION, status: "waiting", request: "toolu_q", run: "p1" }]);
		expect(wakes(r.seen)).toEqual(["needs_input"]);
	});

	test("a running tool, an interrupt and an API error", () => {
		const r = rig();
		r.write(SESSION, [prompt(T, "go"), toolCall(T + 1, "Bash", "toolu_a")]);
		r.scan();
		r.append(SESSION, [toolResult(T + 2, "toolu_a"), prompt(T + 3, "[Request interrupted by user]")]);
		r.scan();
		r.append(SESSION, [prompt(T + 4, "again", "p2"), { ...said(T + 5), isApiErrorMessage: true }]);
		r.scan();
		expect(r.statuses()).toEqual(["running", "interrupted", "running", "failed"]);
		expect(wakes(r.seen)).toEqual(["turn_ended", "failed"]);
	});

	test("a turn that ran between two scans is still reported as ended, in a new session and an old one", () => {
		const r = rig();
		r.write(SESSION, [prompt(T, "one"), said(T + 1)]);
		r.scan();
		expect(wakes(r.seen)).toEqual([]);
		r.append(SESSION, [prompt(T + 2, "two", "p2"), said(T + 3)]);
		r.scan();
		const later = Date.now() + 1000;
		r.write(OTHER, [prompt(later, "new"), said(later + 1)]);
		r.scan();
		expect(wakes(r.seen.filter((s) => s.id === SESSION))).toEqual(["turn_ended"]);
		expect(wakes(r.seen.filter((s) => s.id === OTHER))).toEqual(["turn_ended"]);
	});

	test("a local slash command leaves a finished session idle", () => {
		const r = rig();
		r.write(SESSION, [prompt(T, "go"), said(T + 1)]);
		r.scan();
		r.append(SESSION, [
			prompt(T + 2, "<command-name>/status</command-name>", "p2"),
			prompt(T + 3, "<local-command-stdout></local-command-stdout>", "p2"),
		]);
		r.scan();
		expect(r.seen).toEqual([{ id: SESSION, status: "completed", request: null, run: "p1" }]);
		expect(wakes(r.seen)).toEqual([]);
	});

	test("/compact, with the summary it writes, leaves a finished session idle", () => {
		const r = rig();
		r.write(SESSION, [prompt(T, "go"), said(T + 1)]);
		r.scan();
		r.append(SESSION, [
			{ ...prompt(T + 2, "This session is being continued", "p2"), isCompactSummary: true },
			{ ...prompt(T + 3, "<local-command-caveat></local-command-caveat>", "p2"), isMeta: true },
			prompt(T + 4, "<command-name>/compact</command-name>", "p2"),
			prompt(T + 5, "<local-command-stdout>Compacted</local-command-stdout>", "p2"),
		]);
		r.scan();
		expect(r.seen).toEqual([{ id: SESSION, status: "completed", request: null, run: "p1" }]);
		expect(wakes(r.seen)).toEqual([]);
	});

	test("the Steward's own session, subagent files and sidechain lines are left out", () => {
		const r = rig(OTHER);
		r.write(OTHER, [prompt(T, "wake"), said(T + 1)]);
		r.write("agent-abc", [prompt(T, "sub")]);
		r.write(SESSION, [prompt(T, "go"), said(T + 1), { ...prompt(T + 2, "sub"), isSidechain: true }]);
		r.scan();
		expect(r.seen.map((s) => [s.id, s.status])).toEqual([[SESSION, "completed"]]);
	});

	test("a last record longer than the read window is still read", () => {
		const r = rig();
		r.write(SESSION, [prompt(T, "go"), toolCall(T + 1, "Read", "a"), toolResult(T + 2, "a")]);
		r.append(SESSION, [{ ...said(T + 3), padding: "x".repeat(200_000) }]);
		r.scan();
		expect(r.statuses()).toEqual(["completed"]);
	});

	test("no projects directory is a server that is down", () => {
		const r = rig();
		rmSync(r.projects, { recursive: true });
		r.scan();
		expect(r.links).toEqual([{ up: false }]);
		expect(r.synced).toEqual([]);
	});
});

describe("with hooks", () => {
	const midTool = (r: ReturnType<typeof rig>) =>
		r.write(SESSION, [prompt(T, "go"), toolCall(T + 1, "Bash", "toolu_a")]);

	test("permission_prompt is waiting until the transcript moves on, and wakes once", () => {
		const r = rig();
		midTool(r);
		r.scan();
		r.spool([notice(T + 2, "permission_prompt")]);
		r.scan();
		r.spool([notice(T + 3, "permission_prompt")]);
		r.scan();
		expect(r.seen.at(-1)).toMatchObject({ status: "waiting", request: "toolu_a" });
		r.append(SESSION, [toolResult(T + 10, "toolu_a")]);
		r.scan();
		expect(r.statuses()).toEqual(["running", "waiting", "running"]);
		expect(wakes(r.seen)).toEqual(["needs_input"]);
		expect(r.links.at(-1)).toEqual({ up: true, mode: "transcripts and hooks" });
	});

	test("a repeated permission_prompt with no tool call yet keeps one request id, and wakes once", () => {
		const r = rig();
		r.write(SESSION, [prompt(T, "go")]);
		r.scan();
		r.spool([notice(T + 2, "permission_prompt")]);
		r.scan();
		r.spool([notice(T + 3, "permission_prompt")]);
		r.scan();
		expect(r.statuses()).toEqual(["running", "waiting"]);
		expect(r.seen.at(-1)).toMatchObject({ request: "permission-p1" });
		expect(wakes(r.seen)).toEqual(["needs_input"]);
	});

	test.each([
		["idle_prompt", notice(T + 2, "idle_prompt")],
		["Stop", hook(T + 2, "Stop")],
	])("%s ends the turn", (_name, record) => {
		const r = rig();
		midTool(r);
		r.scan();
		r.spool([record]);
		r.scan();
		expect(r.statuses()).toEqual(["running", "completed"]);
		expect(wakes(r.seen)).toEqual(["turn_ended"]);
	});

	test("StopFailure is failed, and the session's end after it does not hide that", () => {
		const r = rig();
		midTool(r);
		r.scan();
		r.spool([hook(T + 2, "StopFailure", { error: "rate_limit" }), hook(T + 3, "SessionEnd")]);
		r.scan();
		expect(r.statuses()).toEqual(["running", "failed"]);
		expect(wakes(r.seen)).toEqual(["failed"]);
	});

	test("a session closed mid-turn is interrupted; a hook older than the transcript changes nothing", () => {
		const r = rig();
		midTool(r);
		r.spool([hook(T - 5, "Stop")]);
		r.scan();
		r.spool([hook(T + 2, "SessionEnd")]);
		r.scan();
		expect(r.statuses()).toEqual(["running", "interrupted"]);
	});
});

describe("the spool", () => {
	const input = JSON.stringify({
		session_id: SESSION,
		hook_event_name: "Stop",
		cwd: "/work/shop",
		last_assistant_message: "private words",
		message: "private notice",
		error_details: "private details",
	});

	test("keeps which session, event and time, never message text, in a file only its owner reads", () => {
		const { state } = claudeDirs();
		appendHook(state, hookRecord(input, 5)!);
		const path = join(state, "claude-code-hooks.jsonl");
		expect(readFileSync(path, "utf8")).not.toContain("private");
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readHooks(state).get(SESSION)?.turn).toMatchObject({ at: 5, hook_event_name: "Stop" });
		expect(hookRecord("not json", 1)).toBeUndefined();
		expect(hookRecord("{}", 1)).toBeUndefined();
	});

	test("rotates past its size and still reads the file before", () => {
		const { state } = claudeDirs();
		const path = join(state, "claude-code-hooks.jsonl");
		writeFileSync(path, `${JSON.stringify(hook(1, "SessionEnd"))}\n${" ".repeat(1_100_000)}\n`);
		appendHook(state, hookRecord(input, 2)!);
		expect(statSync(path).size).toBeLessThan(1000);
		expect(readHooks(state).get(SESSION)).toMatchObject({ turn: { at: 2 }, ended: { at: 1 } });
	});
});

test("the watch loop reports changes until it is stopped, then reports the server down", async () => {
	const r = rig();
	const stop = new AbortController();
	const running = watchClaude(r.server, r.env, r.sink, { signal: stop.signal, everyMs: 5 });
	r.write(SESSION, [prompt(T, "go")]);
	while (!r.seen.length) await Bun.sleep(5);
	stop.abort();
	await running;
	expect(r.statuses()).toEqual(["running"]);
	expect(r.links.at(-1)).toEqual({ up: false });
});

test("a title is what the session was named, never the words of a prompt", () => {
	const ask = JSON.stringify(prompt(T, "the password is hunter2"));
	expect(readSession(SESSION, ask, ask, T)?.title).toBe("Claude Code session 11111111");
	const named = `${ask}\n${JSON.stringify({ type: "ai-title", aiTitle: "Fix the\ncart" })}`;
	expect(readSession(SESSION, named, named, T)?.title).toBe("Fix the cart");
});
