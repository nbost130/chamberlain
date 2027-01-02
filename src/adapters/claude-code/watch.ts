/**
 * The `claude-code` watcher: every session transcript written lately, overtaken by the hook spool where hooks are installed,
 * reported to the core as thread states. A file watch asks for a scan at once; a timer scans anyway. The Steward's own
 * session is never reported.
 */
import { existsSync, type FSWatcher, watch } from "node:fs";
import { basename } from "node:path";
import type { AdapterEnv, ThreadInput, WatchSink } from "../../core/adapter/adapter.ts";
import { LIVE } from "../../core/decide/decide.ts";
import { readHooks, SPOOL_NAME, withHooks } from "./hooks.ts";
import type { ClaudeServer } from "./server.ts";
import type { Session } from "./transcript.ts";
import { listTranscripts, loadSession, type TranscriptFile } from "./transcript-files.ts";

/** A session not written for this long is not read. */
const RECENT_MS = 7 * 24 * 3600_000;
const RESCAN_MS = 10_000;
/** The least time between two scans, however often the files change. */
const SETTLE_MS = 500;

type Sent = { status: string; runId: string | null; key: string };

const threadOf = (s: Session): ThreadInput => ({
	id: s.id,
	title: s.title,
	status: s.status,
	pendingRequestId: s.requestId,
	latestRunId: s.runId,
	...(s.cwd ? { project: basename(s.cwd) } : {}),
});

type Cached = { mtimeMs: number; size: number; session: Session | undefined };

/** One pass over the transcripts and the spool, remembering what was reported so only changes are. */
export class Scanner {
	private readonly startedAt: number;
	private readonly read = new Map<string, Cached>();
	private readonly sent = new Map<string, Sent>();
	private mode: string | undefined;
	private synced = false;

	constructor(
		private readonly server: ClaudeServer,
		private readonly env: Pick<AdapterEnv, "state" | "steward">,
		private readonly now = Date.now,
	) {
		this.startedAt = now();
	}

	scan(sink: WatchSink): void {
		if (!existsSync(this.server.projectsDir)) {
			this.lost(sink);
			return;
		}
		const hooks = readHooks(this.env.state);
		this.up(sink, hooks.size ? "transcripts and hooks" : "transcripts only");
		const steward = this.env.steward();
		for (const f of listTranscripts(this.server.projectsDir, this.now() - RECENT_MS)) {
			const session = f.id === steward ? undefined : this.cached(f);
			if (session) this.report(sink, withHooks(session, hooks.get(f.id)));
		}
		if (this.synced) return;
		this.synced = true;
		sink.synced?.(true);
	}

	private up(sink: WatchSink, mode: string): void {
		if (mode === this.mode) return;
		this.mode = mode;
		sink.connected(true, { mode });
	}

	/** No projects directory: Claude Code has never run here, or the config points elsewhere. */
	private lost(sink: WatchSink): void {
		this.mode = undefined;
		this.synced = false;
		this.sent.clear();
		sink.connected(false);
	}

	private cached(f: TranscriptFile): Session | undefined {
		const held = this.read.get(f.path);
		if (held && held.mtimeMs === f.mtimeMs && held.size === f.size) return held.session;
		const session = loadSession(f);
		this.read.set(f.path, { mtimeMs: f.mtimeMs, size: f.size, session });
		return session;
	}

	/** A turn that started and ended between two scans: the core only sees a turn end after it saw the turn running. */
	private unseenRun(s: Session, was: Sent | undefined): boolean {
		if (LIVE.has(s.status)) return false;
		if (!was) return this.synced && s.at >= this.startedAt;
		return !LIVE.has(was.status) && was.runId !== s.runId;
	}

	private report(sink: WatchSink, s: Session): void {
		const thread = threadOf(s);
		const key = JSON.stringify(thread);
		const was = this.sent.get(s.id);
		if (was?.key === key) return;
		if (this.unseenRun(s, was)) sink.event({ kind: "state", thread: { ...thread, status: "running" } });
		sink.event({ kind: "state", thread });
		this.sent.set(s.id, { status: s.status, runId: s.runId, key });
	}
}

/** A file watch that calls `changed`, or nothing where the directory is missing or cannot be watched: the timer covers it. */
function watchDir(dir: string, recursive: boolean, changed: (file: string) => void): FSWatcher | undefined {
	try {
		const w = watch(dir, { recursive }, (_event, file) => changed(String(file ?? "")));
		w.on("error", () => w.close());
		return w;
	} catch {
		return undefined;
	}
}

export async function watchClaude(
	server: ClaudeServer,
	env: Pick<AdapterEnv, "state" | "steward">,
	sink: WatchSink,
	{ signal, everyMs = RESCAN_MS }: { signal: AbortSignal; everyMs?: number },
): Promise<void> {
	const scanner = new Scanner(server, env);
	let dirty = false;
	let wake = () => {};
	const changed = () => {
		dirty = true;
		wake();
	};
	signal.addEventListener("abort", () => wake(), { once: true });
	const watchers = [
		watchDir(server.projectsDir, true, changed),
		watchDir(env.state, false, (file) => file === SPOOL_NAME && changed()),
	];
	const pause = (ms: number) =>
		new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, ms);
			wake = () => {
				clearTimeout(timer);
				resolve();
			};
		});
	while (!signal.aborted) {
		dirty = false;
		try {
			scanner.scan(sink);
		} catch (e) {
			sink.log("watch-error", { server: server.name, error: String(e).slice(0, 200) });
		}
		if (!dirty) await pause(everyMs);
		if (!signal.aborted) await Bun.sleep(Math.min(SETTLE_MS, everyMs));
	}
	for (const w of watchers) w?.close();
	sink.connected(false);
}
