/**
 * The spool of Claude Code hook events: `chamberlain hook` appends to it, the watcher reads it. It keeps only which session,
 * which event and when. Hook input also carries message text (the last assistant message, a notification's wording, error
 * details); none of it is written down.
 */
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Session } from "./transcript.ts";

export type HookRecord = {
	at: number;
	session_id: string;
	hook_event_name: string;
	notification_type?: string;
	error?: string;
	cwd?: string;
	transcript_path?: string;
};

/** The newest hook of a session that says where its turn stands, and the newest end of a session. */
export type SessionHooks = { turn?: HookRecord; ended?: HookRecord };

const KEPT = ["session_id", "hook_event_name", "notification_type", "error", "cwd", "transcript_path"] as const;
const FIELD_MAX = 1024;
/** Past this the spool is renamed to `.1` (replacing the one before), so it stays bounded. */
const ROTATE_BYTES = 1_000_000;

const spoolPath = (state: string) => join(state, "claude-code-hooks.jsonl");
export const SPOOL_NAME = "claude-code-hooks.jsonl";

function parse(text: string): Record<string, unknown> | undefined {
	try {
		const o = JSON.parse(text) as unknown;
		return o && typeof o === "object" ? (o as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/** Pure: the record to keep for one hook's stdin, or undefined when it names no session or event. */
export function hookRecord(stdin: string, at: number): HookRecord | undefined {
	const input = parse(stdin);
	if (!input || typeof input.session_id !== "string" || typeof input.hook_event_name !== "string") return undefined;
	const kept = KEPT.flatMap((k) => (typeof input[k] === "string" ? [[k, input[k].slice(0, FIELD_MAX)]] : []));
	return { at, ...Object.fromEntries(kept) } as HookRecord;
}

export function appendHook(state: string, record: HookRecord): void {
	mkdirSync(state, { recursive: true, mode: 0o700 });
	const path = spoolPath(state);
	try {
		if (statSync(path).size > ROTATE_BYTES) renameSync(path, `${path}.1`);
	} catch {
		// EMPTY_CATCH_OK: no spool yet, or another hook rotated it first.
	}
	appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
	chmodSync(path, 0o600);
}

function lines(path: string): string[] {
	try {
		return readFileSync(path, "utf8").split("\n");
	} catch {
		return [];
	}
}

const TURN_EVENTS = new Set(["Stop", "StopFailure"]);
const TURN_NOTICES = new Set(["permission_prompt", "idle_prompt"]);
const saysTurn = (r: HookRecord): boolean =>
	TURN_EVENTS.has(r.hook_event_name) ||
	(r.hook_event_name === "Notification" && TURN_NOTICES.has(r.notification_type ?? ""));

/** Each session's newest hooks. Empty when no hook has ever written: the watcher then has the transcripts only. */
export function readHooks(state: string): Map<string, SessionHooks> {
	const out = new Map<string, SessionHooks>();
	const path = spoolPath(state);
	for (const raw of [...lines(`${path}.1`), ...lines(path)]) {
		const r = parse(raw) as HookRecord | undefined;
		if (!r || typeof r.session_id !== "string" || typeof r.at !== "number") continue;
		const held = out.get(r.session_id) ?? {};
		if (r.hook_event_name === "SessionEnd") held.ended = r;
		else if (saysTurn(r)) held.turn = r;
		out.set(r.session_id, held);
	}
	return out;
}

/** What one turn hook makes of a session whose transcript is older than it. */
function afterTurnHook(s: Session, hook: HookRecord): Session {
	if (hook.hook_event_name === "StopFailure") return { ...s, status: "failed", requestId: null };
	if (hook.notification_type === "permission_prompt")
		// The fallback id is the run's, not the hook's time: a repeated notice is the same question.
		return { ...s, status: "waiting", requestId: s.requestId ?? s.pendingToolId ?? `permission-${s.runId ?? s.at}` };
	// Stop or idle_prompt. A question that waits and a failure stay what the transcript says they are.
	return s.status === "waiting" || s.status === "failed" ? s : { ...s, status: "completed" };
}

/** Pure: the transcript's reading, overtaken by every hook newer than its last record. */
export function withHooks(s: Session, hooks: SessionHooks | undefined): Session {
	const turned = hooks?.turn && hooks.turn.at >= s.at ? afterTurnHook(s, hooks.turn) : s;
	const closed = hooks?.ended && hooks.ended.at >= s.at;
	return closed && (turned.status === "running" || turned.status === "waiting")
		? { ...turned, status: "interrupted", requestId: null }
		: turned;
}
