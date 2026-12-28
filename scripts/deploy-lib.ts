/**
 * The pieces of the live install's deployer (scripts/auto-deploy.ts, #255): what it is told, the host it acts on, the CI gate, the
 * ledger backup and the state that keeps a refused commit from alerting on every tick and lets a run that died mid-deploy be recovered.
 * Every effect on git, systemd, GitHub and the page goes through `Host`, so the tests drive the whole deploy against stand-ins.
 */
import { Database } from "bun:sqlite";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { FlockBusyError, holdFlock } from "../src/core/flock.ts";

/** What one run is told: the checkout, the branch it follows, the units in start order, the page to probe and the ledger. */
export type Opts = {
	checkout: string;
	branch: string;
	units: string[];
	page: string;
	db: string;
	keep: number;
	settleMs: number;
	dryRun: boolean;
};

/** Every effect the deployer has. None throws: a command that could not start reports code 127, a request with no answer status 0. */
export type Host = {
	run(cmd: string[], cwd?: string): Promise<{ code: number; out: string }>;
	getJson(url: string): Promise<{ status: number; json: unknown; error?: string }>;
	probe(url: string): Promise<number>;
	sleep(ms: number): Promise<void>;
	now(): Date;
	log(line: string): void;
};

export const realHost: Host = {
	async run(cmd, cwd) {
		try {
			const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
			const [out, err, code] = await Promise.all([
				new Response(p.stdout).text(),
				new Response(p.stderr).text(),
				p.exited,
			]);
			return { code, out: `${out}${err}`.trim() };
		} catch (e) {
			return { code: 127, out: `could not run ${cmd[0]}: ${String(e)}` };
		}
	},
	async getJson(url) {
		try {
			const r = await fetch(url, {
				headers: { accept: "application/vnd.github+json", "user-agent": "chamberlain-auto-deploy" },
			});
			return { status: r.status, json: r.ok ? await r.json() : undefined };
		} catch (e) {
			return { status: 0, json: undefined, error: String(e) };
		}
	},
	async probe(url) {
		try {
			return (await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) })).status;
		} catch (e) {
			// Status 0 is "the page did not answer": the deploy counts it unhealthy, so the failure is acted on, not hidden.
			console.log(`page probe ${url}: ${String(e)}`);
			return 0;
		}
	},
	sleep: (ms) => Bun.sleep(ms),
	now: () => new Date(),
	log: (line) => console.log(line),
};

/** The GitHub repository an origin URL names (https or ssh), or undefined for any other host. */
export function githubRepo(url: string): string | undefined {
	return /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1];
}

type CheckRun = { name: string; status: string; conclusion: string | null };
/** Every check run on `sha`, page by page; undefined unless GitHub answered every page and the count adds up to its total. */
async function allCheckRuns(host: Host, repo: string, sha: string): Promise<{ runs?: CheckRun[]; why: string }> {
	const runs: CheckRun[] = [];
	for (let page = 1; page <= 10; page++) {
		const r = await host.getJson(
			`https://api.github.com/repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`,
		);
		const j = r.json as { total_count?: number; check_runs?: CheckRun[] } | undefined;
		if (r.status !== 200 || !Array.isArray(j?.check_runs) || typeof j.total_count !== "number")
			return { why: `GitHub answered ${r.status} for the check runs${r.error ? ` (${r.error})` : ""}` };
		runs.push(...j.check_runs);
		if (runs.length >= j.total_count) return { runs, why: "" };
		if (!j.check_runs.length) break;
	}
	return { why: `GitHub listed ${runs.length} check runs of a larger total` };
}

/**
 * The CI gate on one commit: green when every check run finished as success, skipped or neutral; waiting while any runs, none is reported
 * yet, or the list cannot be read whole. GitHub's default filter lists the latest run of each check, so a check re-run to green counts green.
 */
export type Gate = { state: "green" } | { state: "waiting"; why: string } | { state: "red"; why: string };
const PASSING = new Set(["success", "skipped", "neutral"]);
export async function ciGate(host: Host, repo: string, sha: string): Promise<Gate> {
	const { runs, why } = await allCheckRuns(host, repo, sha);
	if (!runs) return { state: "waiting", why };
	if (!runs.length) return { state: "waiting", why: "no check run is reported yet" };
	const failed = runs.find((c) => c.status === "completed" && !PASSING.has(c.conclusion ?? ""));
	if (failed) return { state: "red", why: `check "${failed.name}" ended ${failed.conclusion}` };
	const running = runs.find((c) => c.status !== "completed");
	return running ? { state: "waiting", why: `check "${running.name}" is ${running.status}` } : { state: "green" };
}

/** A deploy under way, written before any unit stops, so a run that dies mid-deploy is recovered by the next one. */
export type Attempt = { from: string; to: string; backup?: string; migrationBefore: number; install: boolean };
/** What the deployer remembers between runs, beside the ledger: the commit it last deployed, the ones it refused, and a deploy under way. */
export type State = { deployed?: string; refused: Record<string, string>; attempt?: Attempt };
const statePath = (o: Opts) => join(dirname(o.db), "auto-deploy.json");
export function readState(o: Opts): State {
	if (!existsSync(statePath(o))) return { refused: {} };
	const s = JSON.parse(readFileSync(statePath(o), "utf8")) as Partial<State>;
	return { deployed: s.deployed, refused: s.refused ?? {}, attempt: s.attempt };
}
export function writeState(o: Opts, s: State): void {
	const p = statePath(o);
	writeFileSync(`${p}.tmp`, `${JSON.stringify(s, null, "\t")}\n`, { mode: 0o600 });
	renameSync(`${p}.tmp`, p);
}

/** One run at a time: a kernel flock on a lock file beside the ledger, gone however its holder dies. Undefined while another run holds it. */
export function takeLock(o: Opts): (() => void) | undefined {
	const p = join(dirname(o.db), "auto-deploy.lock");
	closeSync(openSync(p, "a", 0o600));
	try {
		const lock = holdFlock(p, { waitMs: 0 });
		return () => lock.release();
	} catch (e) {
		if (e instanceof FlockBusyError) return undefined;
		throw e;
	}
}

/** The ledger's applied migration, 0 for a file with none yet. */
export function migrationVersion(db: string): number {
	if (!existsSync(db)) return 0;
	const d = new Database(db, { readonly: true });
	try {
		const has = d.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'migrations'").get();
		return has ? ((d.query("SELECT MAX(version) AS v FROM migrations").get() as { v: number | null }).v ?? 0) : 0;
	} finally {
		d.close();
	}
}

/** A whole, consistent copy of the ledger (VACUUM INTO: no -wal or -shm beside it). This copy is always kept, with the newest others up to `keep`. */
export function backupLedger(o: Opts, stamp: string): string | undefined {
	if (!existsSync(o.db)) return undefined;
	const dir = join(dirname(o.db), "backup-pre-deploy");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const to = join(dir, `${stamp}.db`);
	const d = new Database(o.db);
	try {
		d.exec(`VACUUM INTO '${to.replaceAll("'", "''")}'`);
	} finally {
		d.close();
	}
	const others = readdirSync(dir)
		.filter((f) => f.endsWith(".db") && join(dir, f) !== to)
		.sort();
	for (const f of others.slice(0, Math.max(0, others.length - (o.keep - 1)))) rmSync(join(dir, f), { force: true });
	return to;
}

/**
 * Puts the backup back as the ledger, with both units stopped (the caller's job: no connection may hold the file). The backup is read first,
 * so a missing one throws before anything moves; the migrated file and its -wal and -shm are moved to `aside`, never deleted.
 */
export function restoreLedger(o: Opts, backup: string, aside: string): void {
	const copy = readFileSync(backup);
	mkdirSync(aside, { recursive: true, mode: 0o700 });
	for (const ext of ["", "-wal", "-shm"])
		if (existsSync(`${o.db}${ext}`)) renameSync(`${o.db}${ext}`, join(aside, `chamberlain.db${ext}`));
	writeFileSync(o.db, copy, { mode: 0o600 });
}

/** The versioned-file schema (src/core/store/schema.ts) a commit's build writes, or undefined if that commit has no such file. */
export const SCHEMA_FILE = "src/core/store/schema.ts";
export const schemaVersionIn = (source: string): number | undefined => {
	const m = /export const SCHEMA_VERSION = (\d+);/.exec(source);
	return m ? Number(m[1]) : undefined;
};
