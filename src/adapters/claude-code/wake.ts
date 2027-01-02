/**
 * The wake: one `claude -p --resume <Steward session>` at a time, the message on stdin. The command's exit is the result of the one attempt;
 * the core retries. The Steward is busy exactly while that command runs: a transcript is never read for it.
 */
import { readFileSync, statSync } from "node:fs";
import type { AdapterEnv } from "../../core/adapter/adapter.ts";
import type { Gate } from "../../core/decide/hold.ts";
import type { WakeResult, WakeTransport } from "../../core/delivery/deliver.ts";
import { renderWakePrompt } from "../../core/delivery/wake-render.ts";
import { WAKE_PROMPT_FILE } from "../../embedded.ts";
import type { Run } from "./run.ts";
import type { ClaudeServer } from "./server.ts";
import { findTranscript, startCwd, type TranscriptFile } from "./transcript-files.ts";

/** A wake is a whole turn of the Steward's; past this the command is ended. */
const WAKE_TIMEOUT_MS = 60 * 60_000;
const BUSY_RETRY_MS = 15_000;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WakeDeps = {
	run: Run;
	/** The path of a program, or null when there is none: Bun.which. */
	which(bin: string): string | null;
};

const template = (): string => readFileSync(WAKE_PROMPT_FILE, "utf8");

const resultOf = (code: number | null): WakeResult => {
	// No `status`: the relay logs that field as an HTTP code.
	if (code === 0) return { ok: true };
	if (code === null) return { ok: false, error: "claude did not finish in time, or was stopped" };
	return { ok: false, error: `claude exited ${code}` };
};

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * The directory to resume the Steward from, so the turn has its project's settings and instructions, or why there is none.
 * The command is never run from another one: the daemon's own directory would give the turn the wrong project.
 */
function sessionDir(file: TranscriptFile): { cwd: string } | { error: string } {
	const cwd = startCwd(file);
	if (!cwd) return { error: "the Steward's transcript names no working directory: not resumed" };
	if (!isDirectory(cwd)) return { error: `the Steward's working directory does not exist: ${cwd}` };
	return { cwd };
}

export function claudeWake(server: ClaudeServer, env: Pick<AdapterEnv, "steward">, d: WakeDeps) {
	let running = false;

	/** The Steward's session, once its id is a session id and it has a transcript: `--resume` needs both. */
	function steward() {
		const id = env.steward();
		if (!id || !SESSION_ID.test(id)) return undefined;
		const file = findTranscript(server.projectsDir, id);
		return file ? { id, file } : undefined;
	}

	async function send(deliveryId: string, message: string): Promise<WakeResult> {
		if (running)
			return { ok: false, unsent: true, retryAfterMs: BUSY_RETRY_MS, error: "the wake before is still running" };
		const to = steward();
		const bin = d.which(server.claudeBin);
		if (!to || !bin) return { ok: false, unsent: true, error: "no Steward session or no claude to run it" };
		const dir = sessionDir(to.file);
		if ("error" in dir) return { ok: false, unsent: true, error: dir.error };
		running = true;
		try {
			const { code } = await d.run([bin, "-p", "--resume", to.id], {
				stdin: renderWakePrompt(template(), { message, deliveryId }, "the wake"),
				timeoutMs: WAKE_TIMEOUT_MS,
				cwd: dir.cwd,
			});
			return resultOf(code);
		} catch {
			return { ok: false, error: "claude could not be started" };
		} finally {
			running = false;
		}
	}

	const wake: WakeTransport = {
		ready: () => steward() !== undefined && d.which(server.claudeBin) !== null,
		send,
	};
	return { wake, isBusy: (): Gate => (running ? "busy" : "idle") };
}
