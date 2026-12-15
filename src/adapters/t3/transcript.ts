/**
 * Where the Steward's Claude Code transcript is, for the health check. T3 keeps which provider session a thread runs in
 * its state database, and the session's working directory names Claude Code's project folder. Only a Claude Code
 * Steward has such a transcript: any other provider is reported as unavailable, never as healthy.
 */
import { Database } from "bun:sqlite";
import { stat } from "node:fs/promises";
import { NO_TRANSCRIPT, type Transcript } from "../../core/adapter/adapter-inspect.ts";
import { thread as stewardThread } from "../../core/config/layout.ts";
import { shellThreadRead } from "../../core/steward/steward-thread-reads.ts";

const NATIVE_ID = /^[a-f0-9-]{36}$/i;
/** How many earlier sessions the format signal may look back over. The last N graded replies usually need far fewer. */
const EARLIER_SESSIONS = 30;
/** Claude Code names a project folder after its working directory with every other character turned into a dash. */
const projectFolder = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

export function resolveSteward(dbPath: string, conf: string): { thread: string; session: string; project: string } {
	const thread = stewardThread(conf, "steward");
	if (!thread) throw Error("no Steward thread is set (threads.steward in config.json)");
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db
			.query(`select p.payload_json, s.payload_json as session_json from orchestration_v2_projection_threads t
			join orchestration_v2_projection_provider_threads p on p.provider_thread_id=t.active_provider_thread_id
			join orchestration_v2_projection_provider_sessions s on s.provider_session_id=p.provider_session_id where t.thread_id=?`)
			.get(thread) as { payload_json: string; session_json: string } | null;
		if (!row) throw Error("active Steward provider thread unavailable");
		const p = JSON.parse(row.payload_json),
			s = JSON.parse(row.session_json);
		const session = p.nativeThreadRef?.nativeId;
		if (
			p.nativeThreadRef?.driver !== "claudeAgent" ||
			!NATIVE_ID.test(session ?? "") ||
			typeof s.cwd !== "string" ||
			!s.cwd.startsWith("/")
		)
			throw Object.assign(Error("Steward Claude identity unavailable"), { code: NO_TRANSCRIPT });
		return { thread, session, project: projectFolder(s.cwd) };
	} finally {
		db.close();
	}
}

/** The Steward's reads of a thread in T3: its `t3_thread_read` tool, and `peek.ts` run from a shell. */
export function threadReadKey(tool: string, input: Record<string, unknown>): string | undefined {
	if (tool.endsWith("t3_thread_read") && typeof input.threadId === "string")
		return `${input.environmentId ?? "local"}:${input.threadId}`;
	if (tool === "Bash") return shellThreadRead(String(input.command ?? ""));
	return undefined;
}

/**
 * The Steward thread's other Claude Code sessions whose transcript is on disk, newest first by the file's last write. A wake that starts a
 * fresh-context session makes a new provider thread under the same T3 thread, so these are the earlier stretches of the same Steward.
 */
async function earlierSessions(o: {
	dbPath: string;
	thread: string;
	current: string;
	claudeDir: string;
}): Promise<{ path: string; session: string }[]> {
	const db = new Database(o.dbPath, { readonly: true });
	let rows: { payload_json: string; session_json: string }[];
	try {
		rows = db
			.query<{ payload_json: string; session_json: string }, [string]>(
				`select p.payload_json, s.payload_json as session_json from orchestration_v2_projection_provider_threads p
			join orchestration_v2_projection_provider_sessions s on s.provider_session_id=p.provider_session_id where p.thread_id=?`,
			)
			.all(o.thread);
	} finally {
		db.close();
	}
	const found = new Map<string, { path: string; session: string; written: number }>();
	for (const row of rows) {
		let p: { nativeThreadRef?: { driver?: string; nativeId?: string } }, s: { cwd?: unknown };
		try {
			[p, s] = [JSON.parse(row.payload_json), JSON.parse(row.session_json)];
		} catch {
			continue;
		}
		const session = p.nativeThreadRef?.nativeId;
		if (
			p.nativeThreadRef?.driver !== "claudeAgent" ||
			!session ||
			!NATIVE_ID.test(session) ||
			session === o.current ||
			found.has(session) ||
			typeof s.cwd !== "string" ||
			!s.cwd.startsWith("/")
		)
			continue;
		const path = `${o.claudeDir}/projects/${projectFolder(s.cwd)}/${session}.jsonl`;
		const written = await stat(path).then(
			(f) => f.mtimeMs,
			() => undefined,
		);
		if (written !== undefined) found.set(session, { path, session, written });
	}
	return [...found.values()]
		.sort((a, b) => b.written - a.written)
		.slice(0, EARLIER_SESSIONS)
		.map(({ path, session }) => ({ path, session }));
}

export async function t3Transcript(o: { dbPath: string; conf: string; claudeDir?: string }): Promise<Transcript> {
	const id = resolveSteward(o.dbPath, o.conf);
	const claudeDir = o.claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? `${process.env.HOME}/.claude`;
	return {
		path: `${claudeDir}/projects/${id.project}/${id.session}.jsonl`,
		session: id.session,
		thread: id.thread,
		threadReadKey,
		recent: () => earlierSessions({ dbPath: o.dbPath, thread: id.thread, current: id.session, claudeDir }),
	};
}
