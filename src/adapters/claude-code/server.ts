/** The keys a `claude-code` server entry has of its own, with their one set of defaults. */
import { tilde } from "../../core/config/config.ts";
import type { ServerEntry } from "../../core/config/servers.ts";

export type ClaudeServer = {
	name: string;
	/** The `claude` binary a wake runs: a name found on PATH, or a path. */
	claudeBin: string;
	/** Where Claude Code keeps its session transcripts. */
	projectsDir: string;
};

const DEFAULTS = { claudeBin: "claude", projectsDir: "~/.claude/projects" } as const;

export function claudeServer(entry: ServerEntry): ClaudeServer {
	const value = (key: keyof typeof DEFAULTS): string => {
		const v = entry[key];
		if (v === undefined) return tilde(DEFAULTS[key]);
		if (typeof v !== "string" || !v.trim())
			throw Error(`config.json: server ${entry.name}: ${key} must be a non-empty string`);
		return tilde(v.trim());
	};
	return { name: entry.name, claudeBin: value("claudeBin"), projectsDir: value("projectsDir") };
}
