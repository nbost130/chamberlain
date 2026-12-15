/**
 * When a server's read token or operate token should be renewed. A session `t3 auth session list` still lists is matched to the
 * file that was written at issue time, and the warning uses that session's `expiresAt`. With no match, a file older than 25 days
 * stands in for a 30-day token. The session id, subject and client are never kept.
 */
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { secretPath } from "../../core/config/layout.ts";
import { SECRETS_DIR } from "../../core/config/layout-schema.ts";
import { alarms } from "../../core/messages.ts";
import { t3BaseDir } from "./settings.ts";

export const DAY_MS = 86_400_000;
/** Warn this long before the expiry T3 reports. Five days is the same lead the 25-day file-age rule gives a 30-day token. */
const TOKEN_WARN_LEAD_MS = 5 * DAY_MS;
/** File age that stands in for "five days short of a 30-day token" when T3's list names no session for the file. */
const TOKEN_MAX_AGE_MS = 25 * DAY_MS;
/**
 * A token file written by `t3 auth session issue … > file` is stamped at issue time. A session counts only when it is the
 * only one of that role inside this window. Two sessions that close is not a match: the file-age rule is used instead.
 */
const EXPIRY_MATCH_MS = 2 * 60_000;
/** One shared read of the local session list. Several servers check in the same minute. */
const SESSION_LIST_MS = 60_000;

const SCOPE = { read: "orchestration:read", operate: "orchestration:operate" } as const;
export type TokenRole = keyof typeof SCOPE;

/** The only fields read off `t3 auth session list --json`. Everything else in that row is dropped. */
export type SessionExpiry = { issuedAtMs: number; expiresAtMs: number; scopes: readonly string[] };

export type TokenAlarm = { key: string; title: string; summary: string };

/** True when a known expiry is inside the lead (or already past), otherwise when the file is older than {@link TOKEN_MAX_AGE_MS}. */
export function tokenDue(now: number, mtimeMs: number, expiresAtMs: number | undefined): boolean {
	if (expiresAtMs !== undefined) return expiresAtMs - now <= TOKEN_WARN_LEAD_MS;
	return now - mtimeMs > TOKEN_MAX_AGE_MS;
}

/** The expiry of the one session in the window for this role, or undefined when there isn't exactly one. */
export function matchExpiry(mtimeMs: number, role: TokenRole, sessions: readonly SessionExpiry[]): number | undefined {
	const scope = SCOPE[role];
	const hits = sessions.filter(
		(s) =>
			s.scopes.includes(scope) &&
			Number.isFinite(s.issuedAtMs) &&
			Number.isFinite(s.expiresAtMs) &&
			Math.abs(s.issuedAtMs - mtimeMs) <= EXPIRY_MATCH_MS,
	);
	const hit = hits[0];
	return hits.length === 1 && hit ? hit.expiresAtMs : undefined;
}

/** Local `t3 auth session list` describes tokens minted on this machine. A linked or remote server's file is not one of them. */
export function usesLocalSessions(srv: { environmentId?: string; origin?: unknown }): boolean {
	if (srv.environmentId) return false;
	if (typeof srv.origin !== "string") return false;
	try {
		const host = new URL(srv.origin).hostname;
		return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
	} catch {
		return false;
	}
}

function own(row: object, key: string): unknown {
	return Object.hasOwn(row, key) ? (row as Record<string, unknown>)[key] : undefined;
}

function millis(v: unknown): number {
	if (typeof v !== "string") return Number.NaN;
	return Date.parse(v);
}

/** Rows of `t3 auth session list --json`, as expiries. A row without both times is skipped. Not an array: none. */
export function parseSessionExpiries(raw: unknown): SessionExpiry[] {
	if (!Array.isArray(raw)) return [];
	const out: SessionExpiry[] = [];
	for (const row of raw) {
		if (!row || typeof row !== "object") continue;
		const issuedAtMs = millis(own(row, "issuedAt"));
		const expiresAtMs = millis(own(row, "expiresAt"));
		if (!Number.isFinite(issuedAtMs) || !Number.isFinite(expiresAtMs)) continue;
		const scopesRaw = own(row, "scopes");
		const scopes = Array.isArray(scopesRaw) ? scopesRaw.filter((s): s is string => typeof s === "string") : [];
		out.push({ issuedAtMs, expiresAtMs, scopes });
	}
	return out;
}

/** `stdout` of the session list, or none when it is not that JSON. */
export function sessionExpiriesFrom(stdout: string): SessionExpiry[] {
	try {
		return parseSessionExpiries(JSON.parse(stdout));
	} catch {
		return [];
	}
}

/**
 * Active sessions from `t3 auth session list --json`. `null` means the command did not run: the caller then uses file age,
 * which still warns before a 30-day lapse. An empty array means the command ran and listed nothing. One lookup is shared
 * for a minute, and it does not block the daemon: stderr from the CLI is discarded.
 */
export function readSessionExpiries(now = Date.now()): Promise<SessionExpiry[] | null> {
	if (listed && now - listed.at < SESSION_LIST_MS) return Promise.resolve(listed.value);
	pending ??= listSessions().then((value) => {
		listed = { at: Date.now(), value };
		pending = undefined;
		return value;
	});
	return pending;
}

let listed: { at: number; value: SessionExpiry[] | null } | undefined;
let pending: Promise<SessionExpiry[] | null> | undefined;

function listSessions(): Promise<SessionExpiry[] | null> {
	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout>;
		const finish = (value: SessionExpiry[] | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(value);
		};
		const child = spawn("t3", ["auth", "session", "list", "--json", "--base-dir", t3BaseDir()], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		timer = setTimeout(() => {
			child.kill();
			finish(null);
		}, 5_000);
		const chunks: Buffer[] = [];
		child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.on("error", () => finish(null));
		child.on("close", (code) =>
			finish(code === 0 ? sessionExpiriesFrom(Buffer.concat(chunks).toString("utf8")) : null),
		);
	});
}

function shownPath(conf: string, path: string, name: string): string {
	return path.startsWith(`${conf}/${SECRETS_DIR}/`) ? `${SECRETS_DIR}/${name}` : name;
}

type TokenFile = { server: string; role: TokenRole; name: string };

/** One token file's alarm, or undefined when it is not yet due or not on disk. */
function alarmForToken(
	conf: string,
	file: TokenFile,
	sessions: readonly SessionExpiry[],
	now = Date.now(),
): TokenAlarm | undefined {
	const path = secretPath(conf, file.name);
	if (!path) return undefined;
	let mtimeMs: number;
	try {
		mtimeMs = statSync(path).mtimeMs;
	} catch {
		return undefined;
	}
	const expiresAtMs = matchExpiry(mtimeMs, file.role, sessions);
	if (!tokenDue(now, mtimeMs, expiresAtMs)) return undefined;
	const text = alarms.tokenExpiring(file.server, shownPath(conf, path, file.name), {
		role: file.role,
		ageDays: Math.round((now - mtimeMs) / DAY_MS),
		...(expiresAtMs !== undefined ? { expiresAt: new Date(expiresAtMs).toISOString() } : {}),
	});
	const key = file.role === "read" ? `token:${file.server}` : `token:${file.server}:operate`;
	return { key, title: text.title, summary: text.summary };
}

type TokenServer = { name: string; tokenFile: string; operateTokenFile?: string | null };
type TokenHost = { conf: string; alarm: (key: string, title: string, summary: string) => void };

type SessionRead = readonly SessionExpiry[] | null | Promise<readonly SessionExpiry[] | null>;

/** A loopback server with no environment id may use the local list. Anything else is file age, applied at once. */
export function applySessionList(
	srv: { environmentId?: string; origin?: unknown },
	read: () => SessionRead,
	apply: (sessions: readonly SessionExpiry[] | null) => void,
) {
	if (!usesLocalSessions(srv)) {
		apply(null);
		return;
	}
	const listed = read();
	if (listed instanceof Promise) void listed.then(apply);
	else apply(listed);
}

/** The read token, and the operate token when it is a different file. `sessions === null` means the list was not read. */
export function checkServerTokens(
	env: TokenHost,
	srv: TokenServer,
	sessions: readonly SessionExpiry[] | null,
	now = Date.now(),
) {
	const known = sessions ?? [];
	const files: { role: TokenRole; name: string }[] = [{ role: "read", name: srv.tokenFile }];
	if (typeof srv.operateTokenFile === "string" && srv.operateTokenFile && srv.operateTokenFile !== srv.tokenFile)
		files.push({ role: "operate", name: srv.operateTokenFile });
	for (const f of files) {
		const alarm = alarmForToken(env.conf, { server: srv.name, role: f.role, name: f.name }, known, now);
		if (alarm) env.alarm(alarm.key, alarm.title, alarm.summary);
	}
}
