/** Fixture Claude Code transcripts and hook spools, shaped as `~/.claude/projects` and `chamberlain hook` write them. */
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WatchSink } from "../core/adapter/adapter.ts";

export const SESSION = "11111111-1111-4111-8111-111111111111";
export const OTHER = "22222222-2222-4222-8222-222222222222";

const at = (ms: number) => new Date(ms).toISOString();
const base = (ms: number) => ({ timestamp: at(ms), cwd: "/work/shop", entrypoint: "claude-desktop" });

export const prompt = (ms: number, text: string, promptId = "p1") => ({
	...base(ms),
	type: "user",
	promptId,
	message: { role: "user", content: text },
});
export const said = (ms: number, stop: string | null = "end_turn") => ({
	...base(ms),
	type: "assistant",
	message: { role: "assistant", stop_reason: stop, content: [{ type: "text", text: "ok" }] },
});
export const toolCall = (ms: number, name: string, id: string) => ({
	...base(ms),
	type: "assistant",
	message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input: {} }] },
});
export const toolResult = (ms: number, id: string, promptId = "p1") => ({
	...base(ms),
	type: "user",
	promptId,
	message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done" }] },
});

const jsonl = (lines: readonly object[]) => lines.map((l) => `${JSON.stringify(l)}\n`).join("");

/** An empty `projects` root and state directory. */
export function claudeDirs() {
	const root = mkdtempSync(join(tmpdir(), "claude-code-"));
	const projects = join(root, "projects");
	const state = join(root, "state");
	mkdirSync(join(projects, "-work-shop"), { recursive: true });
	mkdirSync(state);
	const path = (id: string) => join(projects, "-work-shop", `${id}.jsonl`);
	return {
		root,
		projects,
		state,
		path,
		write: (id: string, lines: readonly object[]) => writeFileSync(path(id), jsonl(lines)),
		append: (id: string, lines: readonly object[]) => appendFileSync(path(id), jsonl(lines)),
		spool: (records: readonly object[]) => appendFileSync(join(state, "claude-code-hooks.jsonl"), jsonl(records)),
	};
}

/** A sink that keeps what the watcher reports. */
export function recordingSink() {
	const seen: { id: string; status: string; request: string | null | undefined; run: string | null | undefined }[] = [];
	const links: { up: boolean; mode?: string }[] = [];
	const synced: boolean[] = [];
	const logged: string[] = [];
	const sink: WatchSink = {
		event: ({ thread: t }) =>
			seen.push({ id: t.id, status: t.status, request: t.pendingRequestId, run: t.latestRunId }),
		connected: (up, info) => links.push({ up, ...(info?.mode ? { mode: info.mode } : {}) }),
		synced: (ready) => synced.push(ready),
		log: (event) => logged.push(event),
	};
	return { sink, seen, links, synced, logged, statuses: () => seen.map((s) => s.status) };
}
