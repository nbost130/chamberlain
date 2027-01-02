/** The sentences of the Steward's hand-off that are about T3 (BriefNotes, src/core/adapter/adapter.ts): its tools, and the helpers that read it. */
import { readFileSync } from "node:fs";
import type { BriefNotes } from "../../core/adapter/adapter.ts";
import type { DeskPromptNotes } from "../../core/adapter/adapter-desk.ts";
import { selfCommand } from "../../core/config/config.ts";
import { renderStartPrompt } from "../../core/sweep/sweep.ts";
import { START_PROMPT_FILE } from "../../embedded.ts";

const HANDOFF_COMMAND = "/steward-handoff";
export const T3_WAKE_ENVELOPE = "T3 frames a whole webhook wake as untrusted request data";
export const isT3HandoffPrompt = (text: string): boolean => text.includes(HANDOFF_COMMAND.slice(1));

export const t3HandoffInstruction = (driver: string | undefined): string =>
	driver === "claudeAgent"
		? `Run ${HANDOFF_COMMAND} now: rebuild the brief, start the fresh Steward thread and retire this one.`
		: "Start a new Steward with the hand-off procedure. Keep this thread until the switch is confirmed.";

export const t3DeskPrompt: DeskPromptNotes = {
	shellTool: "Bash",
	readTools: ["Read", "Grep", "Glob"],
	hookKind: "PreToolUse hook",
	gathererTool: "Agent tool",
	gathererCall: (gatherer) => ` (Agent tool, \`subagent_type: "${gatherer}"\`)`,
};

export const t3Start = (ctx: { conf: string; mode: "test" | "live" }): string =>
	renderStartPrompt(readFileSync(START_PROMPT_FILE, "utf8"), ctx);

export const t3Brief = ({ repo, driver }: { repo: string; driver?: string }): BriefNotes => ({
	questionTool: driver === "claudeAgent" ? "AskUserQuestion" : undefined,
	wakeEnvelope: T3_WAKE_ENVELOPE,
	threads: "T3 threads",
	server: "T3 server",
	readThread: `read the end of the thread with \`${selfCommand("peek", { repo })} <server> <threadId> [messages] [chars]\`, about a tenth of what \`t3_thread_read\` costs`,
	contextExtras:
		"Use the `activity` view only when a decision depends on it, and list scheduled tasks only during a hand-over.",
	cardGuard: ", so `t3_pending_request` stays off it.",
	reachIntro: "The ordinary `t3_*` tools act on every machine:",
	reachOutro: `\`${selfCommand("t3x", { repo })} threads|read|respond|send <server> ...\` is a fallback command line for a server those tools cannot reach.`,
});
