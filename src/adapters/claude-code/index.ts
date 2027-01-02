/**
 * The Claude Code adapter: Chamberlain on the `claude` CLI or the Claude Desktop app's Code tab, with no server between. It watches session
 * transcripts and hook events, wakes the Steward by resuming its one session, and has no way to write into any other session: no `send`,
 * `answer` or `listWaiting`.
 */
import type { Adapter, AdapterEntry, AdapterEnv } from "../../core/adapter/adapter.ts";
import { alertCommand } from "../../core/config/config.ts";
import { claudeBrief, claudeStart } from "./brief.ts";
import { type PostDeps, postNotice } from "./post.ts";
import { runProcess } from "./run.ts";
import { claudeServer } from "./server.ts";
import { claudeWake, type WakeDeps } from "./wake.ts";
import { watchClaude } from "./watch.ts";

export type ClaudeDeps = WakeDeps & PostDeps & { everyMs?: number };

const defaults: ClaudeDeps = { run: runProcess, which: (bin) => Bun.which(bin), alertCommand };

export function createClaudeAdapter(env: AdapterEnv, deps: ClaudeDeps = defaults): Adapter {
	const server = claudeServer(env.server);
	const steward = claudeWake(server, env, deps);
	return {
		id: "claude-code",
		capabilities: [],
		watch: (sink, signal) =>
			watchClaude(server, env, sink, { signal, ...(deps.everyMs ? { everyMs: deps.everyMs } : {}) }),
		wake: steward.wake,
		isBusy: steward.isBusy,
		post: (item) => postNotice(item, deps),
		serverLine: () => `server: ${server.name} (Claude Code sessions on this machine)`,
	};
}

export const claudeEntry: AdapterEntry = {
	create: (env) => createClaudeAdapter(env),
	brief: claudeBrief,
	start: claudeStart,
	setupCommands: { hook: () => import("./hook-cli.ts") },
};
