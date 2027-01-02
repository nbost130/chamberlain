/**
 * Pure: what one Claude Code transcript (`~/.claude/projects/<dir>/<session id>.jsonl`) says about its session, read from its
 * first and last lines. The format is Claude Code's own and grows new record types, so everything unknown is ignored.
 *
 * A transcript shows a running turn, a finished one, an interrupted one, an API failure and a question put to the person
 * (a pending AskUserQuestion or ExitPlanMode call). It does not show a permission prompt: that takes the hooks (hooks.ts).
 */
type SessionStatus = "running" | "waiting" | "completed" | "interrupted" | "failed";

export type Session = {
	id: string;
	title: string;
	/** The directory the session started in. */
	cwd?: string;
	status: SessionStatus;
	/** The prompt the newest turn answers: a new one is a new run. */
	runId: string | null;
	/** The question that waits, when the status is `waiting`. */
	requestId: string | null;
	/** The newest tool call with no result yet. */
	pendingToolId: string | null;
	/** When the newest user or assistant record was written (ms). */
	at: number;
};

type Block = { type?: string; text?: string; id?: string; name?: string };
type Line = {
	type?: string;
	isSidechain?: boolean;
	isMeta?: boolean;
	isCompactSummary?: boolean;
	isApiErrorMessage?: boolean;
	timestamp?: string;
	cwd?: string;
	promptId?: string;
	uuid?: string;
	aiTitle?: string;
	customTitle?: string;
	message?: { stop_reason?: string | null; content?: unknown };
};

/** Tool calls that are a question to the person: the turn waits until they answer. */
const ASKS = new Set(["AskUserQuestion", "ExitPlanMode"]);
const DONE = new Set(["end_turn", "stop_sequence", "max_tokens", "refusal"]);
const TITLE_MAX = 80;

function parse(text: string): Line[] {
	return text.split("\n").flatMap((raw) => {
		try {
			const o = JSON.parse(raw) as unknown;
			return o && typeof o === "object" ? [o as Line] : [];
		} catch {
			return []; // a line cut by the read window, or still being written
		}
	});
}

const blocks = (l: Line): Block[] => (Array.isArray(l.message?.content) ? (l.message.content as Block[]) : []);

function textOf(l: Line): string {
	const content = l.message?.content;
	if (typeof content === "string") return content;
	return blocks(l)
		.flatMap((b) => (b.type === "text" ? [b.text ?? ""] : []))
		.join(" ");
}

/** A local slash command (`/status`) and its output. A command that prompts the model starts with `<command-message>`. */
const LOCAL_COMMAND = /^<(command-name>|local-command-)/;

/** A line of the conversation itself: not a subagent's, not injected context or a compaction summary, not a local command. */
const isTurn = (l: Line): boolean =>
	(l.type === "user" || l.type === "assistant") &&
	!l.isSidechain &&
	!l.isMeta &&
	!l.isCompactSummary &&
	!LOCAL_COMMAND.test(textOf(l));

/** The tool calls of the assistant lines that no later line has answered. */
function pendingCalls(turns: Line[]): Block[] {
	const answered = turns.findLastIndex((l) => l.type === "user");
	return turns.slice(answered + 1).flatMap((l) => blocks(l).filter((b) => b.type === "tool_use" && b.id));
}

function statusOf(last: Line, asking: boolean): SessionStatus {
	if (last.type === "user") return textOf(last).startsWith("[Request interrupted by user") ? "interrupted" : "running";
	if (last.isApiErrorMessage) return "failed";
	if (DONE.has(last.message?.stop_reason ?? "")) return "completed";
	return asking ? "waiting" : "running";
}

const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);

/** The title Claude Code or the person gave the session, else its id. Never the prompt's words: a title goes into wakes and records. */
function titleOf(id: string, lines: Line[]): string {
	const given = lines.findLast((l) => l.customTitle)?.customTitle ?? lines.findLast((l) => l.aiTitle)?.aiTitle;
	return oneLine(given ?? "") || `Claude Code session ${id.slice(0, 8)}`;
}

function runOf(turns: Line[]): string | null {
	const prompted = turns.findLast((l) => l.type === "user" && l.promptId);
	const typed = turns.findLast((l) => l.type === "user" && !blocks(l).some((b) => b.type === "tool_result"));
	return prompted?.promptId ?? typed?.uuid ?? null;
}

/** The first directory the records name: read from a transcript's start, the one the session was started in. */
export const firstCwd = (text: string): string | undefined => parse(text).find((l) => l.cwd)?.cwd;

/** The session, or undefined when `tail` holds no turn of it (the caller may read further back). `fallbackAt` is the file's time. */
export function readSession(id: string, headText: string, tailText: string, fallbackAt: number): Session | undefined {
	const tail = parse(tailText);
	const turns = tail.filter(isTurn);
	const last = turns.at(-1);
	if (!last) return undefined;
	const calls = pendingCalls(turns);
	const question = calls.findLast((b) => ASKS.has(b.name ?? ""))?.id ?? null;
	const status = statusOf(last, question !== null);
	const head = parse(headText);
	const cwd = head.find((l) => l.cwd)?.cwd ?? tail.findLast((l) => l.cwd)?.cwd;
	return {
		id,
		title: titleOf(id, [...head, ...tail]),
		...(cwd ? { cwd } : {}),
		status,
		runId: runOf(turns),
		requestId: status === "waiting" ? question : null,
		pendingToolId: calls.at(-1)?.id ?? null,
		at: Date.parse(last.timestamp ?? "") || fallbackAt,
	};
}
