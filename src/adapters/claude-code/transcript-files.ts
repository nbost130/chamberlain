/** The session transcripts on disk. Only `<projects>/<dir>/<session id>.jsonl`: subagents' transcripts lie deeper. */
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { firstCwd, readSession, type Session } from "./transcript.ts";

export type TranscriptFile = { id: string; path: string; mtimeMs: number; size: number };

const SESSION_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const HEAD_BYTES = 16_384;
const TAIL_BYTES = 65_536;
/** A tool result or a first prompt can be long: a read window grows up to this before it is given up. */
const WINDOW_MAX = 4_194_304;

function entries(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return []; // not a directory, or gone since it was listed
	}
}

function fileAt(dir: string, name: string): TranscriptFile | undefined {
	const id = SESSION_FILE.exec(name)?.[1];
	if (!id) return undefined;
	const path = join(dir, name);
	try {
		const s = statSync(path);
		return { id, path, mtimeMs: s.mtimeMs, size: s.size };
	} catch {
		return undefined;
	}
}

/** Every session transcript written since `since`. */
export function listTranscripts(projectsDir: string, since: number): TranscriptFile[] {
	return entries(projectsDir).flatMap((project) => {
		const dir = join(projectsDir, project);
		return entries(dir).flatMap((name) => {
			const f = fileAt(dir, name);
			return f && f.mtimeMs >= since ? [f] : [];
		});
	});
}

/** The transcript of one session, wherever under the projects it lies. */
export function findTranscript(projectsDir: string, id: string): TranscriptFile | undefined {
	for (const project of entries(projectsDir)) {
		const f = fileAt(join(projectsDir, project), `${id}.jsonl`);
		if (f) return f;
	}
	return undefined;
}

function window(fd: number, from: number, length: number): string {
	const buf = Buffer.alloc(length);
	return buf.toString("utf8", 0, readSync(fd, buf, 0, length, from));
}

/** What `read` makes of the open transcript; undefined when it cannot be opened. */
function reading<T>(file: TranscriptFile, read: (fd: number) => T): T | undefined {
	let fd: number;
	try {
		fd = openSync(file.path, "r");
	} catch {
		return undefined;
	}
	try {
		return read(fd);
	} finally {
		closeSync(fd);
	}
}

/** The session a transcript holds, read from its two ends; undefined when it has no turn yet or cannot be read. */
export const loadSession = (file: TranscriptFile): Session | undefined =>
	reading(file, (fd) => {
		const head = window(fd, 0, Math.min(HEAD_BYTES, file.size));
		for (let want = TAIL_BYTES; ; want *= 4) {
			const length = Math.min(want, file.size);
			const session = readSession(file.id, head, window(fd, file.size - length, length), file.mtimeMs);
			if (session || length === file.size || want >= WINDOW_MAX) return session;
		}
	});

/** The directory a session was started in, which is the only one `--resume` finds it from; read from the transcript's start. */
export const startCwd = (file: TranscriptFile): string | undefined =>
	reading(file, (fd) => {
		for (let want = HEAD_BYTES; ; want *= 4) {
			const length = Math.min(want, file.size);
			const cwd = firstCwd(window(fd, 0, length));
			if (cwd || length === file.size || want >= WINDOW_MAX) return cwd;
		}
	});
