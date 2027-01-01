/** What a Claude Code Steward is told: its first message, and the sentences of its hand-off that are about this backend. */
import type { BriefNotes } from "../../core/adapter/adapter.ts";
import { selfCommand } from "../../core/config/config.ts";

export const claudeStart = ({ mode }: { mode: "test" | "live" }): string =>
	[
		mode === "test" ? "You are a TEST Steward. No action on any other session." : "You are the new Steward.",
		`Run \`${selfCommand("brief")} steward --mode ${mode}\` and read its output in full: that is your hand-off.`,
		"There is no wake task to create: the daemon wakes you by resuming this session. Your reply is under five lines.",
	].join("\n");

export const claudeBrief = (): BriefNotes => ({
	questionTool: "AskUserQuestion",
	threads: "Claude Code sessions",
	server: "machine",
	readThread:
		"read the end of the session's transcript (`~/.claude/projects/<dir>/<session id>.jsonl`), only as far back as you need",
	reachIntro:
		"You cannot send into another Claude Code session, answer its prompts or move it forward: a person may have it open. What needs them goes on the decision queue. What is watched:",
	questionShown: "This server shows it nowhere else; their alert command, when one is set, says that it waits.",
});
