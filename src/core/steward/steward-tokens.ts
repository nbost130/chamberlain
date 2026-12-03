/**
 * Historical per-wake detail from the optional native transcript. No model call: every assistant row of a transcript already carries
 * the API's `usage` object, so the history is exact and can be read back to the first Steward session.
 *
 * A transcript is split into SEGMENTS, one per turn-starting prompt: a wake (its `[chamberlain] <kind>:` or, before the rename,
 * `[t3-wake] <kind>:` header), the start prompt, a `/compact`, a T3 notice (a PR watch update, a delegated task's result) or any other message
 * (the principal's own, or one another thread sent). Everything after it until the next one belongs to it: background-task notifications, Stop
 * hook feedback and the skill body a slash command expands to are continuations, not new segments. Each segment sums the four usage fields
 * over its distinct model requests and records the context size at its first and last request.
 *
 * Nothing here keeps any text: a segment is its key, its kind and numbers. See docs/steward-health.md, "Tokens per wake".
 */
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { NO_TRANSCRIPT, type Transcript } from "../adapter/adapter-inspect.ts";
import type { StewardMeterRead } from "../adapter/steward-meter.ts";
import type { Store } from "../store/store.ts";
import type { WakeUsage } from "../store/store-records.ts";
import { segmentTranscript } from "./steward-segments.ts";

export type { WakeUsage } from "../store/store-records.ts";

/** The four disjoint billable fields. A partial count is not a total. */
export function totalTokens(w: WakeUsage): number | undefined {
	const { inputTokens, cacheReadInputTokens, cacheCreationInputTokens, outputTokens } = w;
	if (
		w.tokensIncomplete ||
		inputTokens === undefined ||
		cacheReadInputTokens === undefined ||
		cacheCreationInputTokens === undefined ||
		outputTokens === undefined
	)
		return undefined;
	return inputTokens + cacheReadInputTokens + cacheCreationInputTokens + outputTokens;
}

/** Is this kind a wake Chamberlain sent (as opposed to the start prompt, a compaction, a notice or a message)? */
export const isWake = (kind: string): boolean => !["start", "compact", "notice", "message", "preamble"].includes(kind);

/** Reads and segments one transcript file. */
async function readTranscript(path: string, session = basename(path, ".jsonl")): Promise<WakeUsage[]> {
	const stream = createReadStream(path, "utf8");
	const lines = createInterface({ input: stream, crlfDelay: Infinity });
	try {
		return await segmentTranscript(lines, session);
	} finally {
		lines.close();
		stream.destroy();
	}
}

/**
 * The Steward transcripts in one native project folder: every top-level `<session>.jsonl` that received at least one Chamberlain (or
 * t3-wake) wake. Chamberlain keeps no list of past Steward sessions (`switch-steward` overwrites `threads.steward`), so this is how the
 * backfill finds them: every Steward of a T3 install ran in the same folder. A file is opened only if its text names a wake header at all.
 */
export async function findStewardTranscripts(dir: string): Promise<string[]> {
	const files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl")).sort();
	const found: string[] = [];
	for (const f of files) {
		const path = join(dir, f);
		const text = await readFile(path, "utf8").catch(() => "");
		if (!text.includes("[chamberlain] ") && !text.includes("[t3-wake] ")) continue;
		if ((await segmentTranscript(text.split("\n"), basename(f, ".jsonl"))).some((s) => isWake(s.kind)))
			found.push(path);
	}
	return found;
}

/** The backfill's arguments: `--dir <folder>` and any transcript files named. */
export function parseBackfillArgs(argv: string[]): { dir?: string; files: string[] } {
	const at = argv.indexOf("--dir");
	const dir = at >= 0 ? argv[at + 1] : undefined;
	if (at >= 0 && !dir) throw Error("--dir needs a folder");
	const files = argv.filter((_a, i) => i !== at && !(at >= 0 && i === at + 1));
	const bad = files.find((f) => !f.endsWith(".jsonl"));
	if (bad) throw Error(`not a transcript (.jsonl): ${bad}`);
	return { ...(dir !== undefined ? { dir } : {}), files };
}

export type BackfillResult = { files: number; sessions: string[]; rows: number; wakes: number };

/** Reads every given transcript and upserts its rows. Idempotent: a row's key is (session, wake key), and a rerun writes the same values. */
export async function backfill(store: Store, paths: string[]): Promise<BackfillResult> {
	let rows = 0,
		wakes = 0;
	const sessions: string[] = [];
	for (const p of paths) {
		const segs = await readTranscript(p);
		if (!segs.length) continue;
		store.usage.upsert(segs);
		sessions.push(basename(p, ".jsonl"));
		rows += segs.length;
		wakes += segs.filter((s) => isWake(s.kind)).length;
	}
	return { files: paths.length, sessions, rows, wakes };
}

// ---- the daemon's collector ------------------------------------------------------------------------

export const USAGE_KEY = "steward-usage";
export const USAGE_INTERVAL_MS = 60 * 60_000;
export const TURN_USAGE_KEY = "steward-turn-usage";
/**
 * `retry`: transcripts of earlier Stewards whose last read failed, read again on the next run until one succeeds or the file is gone.
 * `waitUntil`: a run that failed (or found no transcript to read) is not tried again before this time (epoch ms), so a Steward with no
 * resolvable transcript costs one report an hour, not one a minute. `at` stays the last SUCCESSFUL run: it bounds what the next one reads.
 */
type UsageState = { at: string; path?: string; retry?: string[]; waitUntil?: number; resume?: Resume; more?: boolean };

type UsageDeps = { store: Store; find: () => Promise<Transcript>; now?: () => number };

/** How far back the first run looks for earlier wake sessions, and how many session files one run examines at most. */
const FIRST_LOOKBACK_MS = 24 * 60 * 60_000;
const MAX_SESSIONS_PER_RUN = 200;
const OVERLAP_MS = 10 * 60_000;

/** Where the last run stopped in the session files, oldest first: the modification time of the last one examined, and its name to break a tie. */
type Resume = { ms: number; name: string };

type Page = { paths: string[]; resume?: Resume; more: boolean };

/**
 * One page of the Steward transcripts in `dir` after `after` (or, with none, written since `since`), OLDEST first: a fresh-context wake (#151)
 * is a new session, so a wake is no longer in "the current transcript or the one before it". At most MAX_SESSIONS_PER_RUN files are examined; the
 * resume is the last one examined and `more` says the rest wait for the next run, so no session is skipped however many were written. A file
 * counts only if its text names a wake header, so another session in the same project folder is never read into the usage rows.
 */
async function stewardTranscriptsPage(dir: string, after: Resume | undefined, since: number): Promise<Page> {
	const names = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
	const dated = await Promise.all(
		names.map(async (name) => ({ name, at: (await stat(join(dir, name)).catch(() => undefined))?.mtimeMs ?? 0 })),
	);
	const next = dated
		.filter((f) => (after ? f.at > after.ms || (f.at === after.ms && f.name > after.name) : f.at >= since))
		.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
	const batch = next.slice(0, MAX_SESSIONS_PER_RUN);
	const wakes = await Promise.all(
		batch.map(async (f) => {
			const text = await readFile(join(dir, f.name), "utf8").catch(() => "");
			return text.includes("[chamberlain] ") || text.includes("[t3-wake] ") ? join(dir, f.name) : undefined;
		}),
	);
	const last = batch.at(-1);
	return {
		paths: wakes.filter((p): p is string => p !== undefined),
		...(last ? { resume: { ms: last.at, name: last.name } } : {}),
		more: next.length > batch.length,
	};
}

/** Reads and stores one transcript. A failed read is reported, and an earlier transcript that is not gone is kept for the next run. */
async function collectTranscript(
	store: Store,
	p: string,
	t: Transcript,
	out: { retry: string[]; failed: string[] },
): Promise<void> {
	try {
		const segs = await readTranscript(p, p === t.path ? t.session : undefined);
		if (segs.length) store.usage.upsert(segs);
	} catch (e) {
		out.failed.push(`${basename(p)}: ${String(e).slice(0, 120)}`);
		// The current transcript is read again every run anyway; an earlier one is kept for the next run unless it is gone.
		if (p !== t.path && (e as NodeJS.ErrnoException).code !== "ENOENT") out.retry.push(p);
	}
}

/** One run: the earlier transcripts still owed, then the current one. What it could not read comes back, and the run's state is saved. */
/** Records that this run found nothing to read, so the next try is an interval away; what it read before is kept. */
function wait(deps: UsageDeps, now: number, prior: UsageState | undefined): string[] {
	deps.store.state.set(USAGE_KEY, {
		at: new Date(now).toISOString(),
		...prior,
		waitUntil: now + USAGE_INTERVAL_MS,
	} satisfies UsageState);
	return [];
}

async function collectUsage(deps: UsageDeps, now: number, prior: UsageState | undefined): Promise<string[]> {
	let t: Transcript;
	try {
		t = await deps.find();
	} catch (e) {
		// The Steward's provider keeps no native transcript: not a failure, nothing to read, and the turn records meter it.
		if ((e as { code?: string }).code === NO_TRANSCRIPT) return wait(deps, now, prior);
		throw e;
	}
	const earlier = [...(prior?.retry ?? []), ...(prior?.path ? [prior.path] : [])].filter((p) => p !== t.path);
	const since = prior ? Date.parse(prior.at) - OVERLAP_MS : now - FIRST_LOOKBACK_MS;
	const page = await stewardTranscriptsPage(dirname(t.path), prior?.resume, since).catch(
		(): Page => ({ paths: [], more: false }),
	);
	const out = { retry: [] as string[], failed: [] as string[] };
	// The current transcript is the newest file, so it comes in the last page: with pages left it is not read now, and so never twice.
	const current = page.more ? [] : [t.path];
	for (const p of [...new Set([...earlier, ...page.paths.filter((p) => p !== t.path), ...current])])
		await collectTranscript(deps.store, p, t, out);
	const resume = page.resume ?? prior?.resume;
	deps.store.state.set(USAGE_KEY, {
		at: new Date(now).toISOString(),
		path: t.path,
		...(out.retry.length ? { retry: out.retry } : {}),
		// The next run starts after the last session examined, and at once when sessions are left over.
		...(resume ? { resume } : {}),
		...(page.more ? { more: true } : {}),
	} satisfies UsageState);
	return out.failed;
}

/**
 * The daemon's hourly collector, on only when `stewardTokens` is on. It re-reads the Steward's current transcript and upserts its rows; when
 * the Steward has changed since the last run, it reads the previous transcript once more, so a hand-off loses none of the old session's last hour.
 */
export function usageTicker(deps: UsageDeps) {
	let busy = false;
	return async () => {
		const now = (deps.now ?? Date.now)();
		const prior = deps.store.state.get<UsageState>(USAGE_KEY);
		if (
			busy ||
			(prior && !prior.more && now - Date.parse(prior.at) < USAGE_INTERVAL_MS) ||
			(prior?.waitUntil ?? 0) > now
		)
			return;
		busy = true;
		try {
			const failed = await collectUsage(deps, now, prior);
			if (failed.length) throw Error(`could not read ${failed.join("; ")}`);
		} catch (e) {
			// A failure is reported, and the next try waits an interval: a failing read must not repeat, and be reported, every minute.
			deps.store.state.set(USAGE_KEY, {
				at: new Date(now).toISOString(),
				...(deps.store.state.get<UsageState>(USAGE_KEY) ?? prior),
				waitUntil: now + USAGE_INTERVAL_MS,
			} satisfies UsageState);
			throw e;
		} finally {
			busy = false;
		}
	};
}

/** Refresh recent completed turns and give the previous thread one last read after a hand-off. */
export function turnUsageTicker(deps: {
	store: Store;
	thread: () => string | undefined;
	read: (thread: string, since: number) => StewardMeterRead;
	now?: () => number;
}) {
	type State = { at: number; thread: string; retry: string[]; unknown?: string };
	return () => {
		const now = (deps.now ?? Date.now)();
		const thread = deps.thread();
		const prior = deps.store.state.get<State>(TURN_USAGE_KEY);
		if (!thread || (prior && now - prior.at < USAGE_INTERVAL_MS)) return;
		const since = now - 7 * 24 * USAGE_INTERVAL_MS;
		const owed = new Set([...(prior?.retry ?? []), prior?.thread ?? thread, thread]);
		const failures = new Map<string, string>();
		let partial: string | undefined;
		for (const id of owed) {
			const measured = deps.read(id, since);
			if ("rows" in measured) {
				deps.store.usage.upsert(measured.rows);
				partial ??= measured.partial;
			} else failures.set(id, measured.unknown);
		}
		const retry = [...failures.keys()].filter((id) => id !== thread);
		deps.store.state.set(TURN_USAGE_KEY, {
			at: now,
			thread,
			retry,
			unknown: failures.get(thread) ?? partial,
		} satisfies State);
	};
}

/** The folder the current Steward's transcript is in: where the backfill looks by default. */
export const transcriptDir = (t: Transcript): string => dirname(t.path);

// ---- the report ------------------------------------------------------------------------------------
