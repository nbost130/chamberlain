/**
 * The pieces of the live install's deployer (scripts/auto-deploy.ts, #255): what it is told, the host it acts on, the CI gate, the
 * ledger backup and the state that keeps a refused commit from alerting on every tick. Every effect goes through `Host`, so the
 * tests drive the whole deploy against stand-ins for git, systemctl, the GitHub API and the page.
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

/** What one run is told: the checkout, the branch it follows, the units in start order, the page to probe and the ledger. */
export type Opts = {
	checkout: string;
	branch: string;
	units: string[];
	page?: string;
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

/** The CI gate on one commit: green when every check run finished as success, skipped or neutral; waiting while any runs or none is reported yet. */
export type Gate = { state: "green" } | { state: "waiting"; why: string } | { state: "red"; why: string };
const PASSING = new Set(["success", "skipped", "neutral"]);
export async function ciGate(host: Host, repo: string, sha: string): Promise<Gate> {
	const r = await host.getJson(`https://api.github.com/repos/${repo}/commits/${sha}/check-runs?per_page=100`);
	const runs = (r.json as { check_runs?: { name: string; status: string; conclusion: string | null }[] } | undefined)
		?.check_runs;
	if (r.status !== 200 || !Array.isArray(runs))
		return { state: "waiting", why: `GitHub answered ${r.status} for the check runs${r.error ? ` (${r.error})` : ""}` };
	if (!runs.length) return { state: "waiting", why: "no check run is reported yet" };
	const failed = runs.find((c) => c.status === "completed" && !PASSING.has(c.conclusion ?? ""));
	if (failed) return { state: "red", why: `check "${failed.name}" ended ${failed.conclusion}` };
	const running = runs.find((c) => c.status !== "completed");
	return running ? { state: "waiting", why: `check "${running.name}" is ${running.status}` } : { state: "green" };
}

/** What the deployer remembers between runs, beside the ledger: the commit it last deployed and the ones it refused (each alerted once). */
export type State = { deployed?: string; refused: Record<string, string> };
const statePath = (o: Opts) => join(dirname(o.db), "auto-deploy.json");
export function readState(o: Opts): State {
	if (!existsSync(statePath(o))) return { refused: {} };
	const s = JSON.parse(readFileSync(statePath(o), "utf8")) as Partial<State>;
	return { deployed: s.deployed, refused: s.refused ?? {} };
}
export function writeState(o: Opts, s: State): void {
	const p = statePath(o);
	writeFileSync(`${p}.tmp`, `${JSON.stringify(s, null, "\t")}\n`, { mode: 0o600 });
	renameSync(`${p}.tmp`, p);
}

/** One run at a time: the lock holds the pid of the run that took it, and a lock whose process is gone is taken over. */
export function takeLock(o: Opts): (() => void) | undefined {
	const p = join(dirname(o.db), "auto-deploy.lock");
	for (let tries = 0; tries < 2; tries++) {
		if (!existsSync(p)) {
			const fd = openSync(p, "wx", 0o600);
			writeFileSync(fd, String(process.pid));
			closeSync(fd);
			return () => rmSync(p, { force: true });
		}
		if (alive(Number(readFileSync(p, "utf8")))) return undefined;
		rmSync(p, { force: true });
	}
	return undefined;
}
function alive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		// ESRCH: no such process, so the lock is stale. EPERM: it exists under another user, so it is alive.
		return (e as { code?: string }).code === "EPERM";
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

/** A whole, consistent copy of the ledger (VACUUM INTO: no -wal or -shm beside it); only the newest `keep` copies are kept. */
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
	const all = readdirSync(dir)
		.filter((f) => f.endsWith(".db"))
		.sort();
	for (const f of all.slice(0, Math.max(0, all.length - o.keep))) rmSync(join(dir, f), { force: true });
	return to;
}

/** Puts the backup back as the ledger. The migrated file and its -wal and -shm are moved aside to `aside`, never deleted. */
export function restoreLedger(o: Opts, backup: string, aside: string): void {
	mkdirSync(aside, { recursive: true, mode: 0o700 });
	for (const ext of ["", "-wal", "-shm"])
		if (existsSync(`${o.db}${ext}`)) renameSync(`${o.db}${ext}`, join(aside, `chamberlain.db${ext}`));
	writeFileSync(o.db, readFileSync(backup), { mode: 0o600 });
}
