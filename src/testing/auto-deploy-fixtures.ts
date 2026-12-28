/**
 * A stand-in host for the deployer's tests (scripts/auto-deploy*.test.ts): git, systemctl, the GitHub API and the page, answering from a
 * few fields the test sets, with every command recorded in order. The remote-tracking ref moves only on `git fetch` (to `upstream`), as a
 * real one does. Units are up only between a start and a stop; a stop can fail; a unit can fall over after the page probe. The ledger is a
 * real SQLite file in a temporary directory, so a backup, a migration and a restore are the real ones; the daemon's start (or stop) writes
 * the migration set for the commit, as a real daemon's would.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Host, Opts } from "../../scripts/deploy-lib.ts";

export const OLD = "a".repeat(40);
export const NEW = "b".repeat(40);
export const DAEMON = "chamberlain.service";
export const PAGE = "chamberlain-web.service";

type Unit = { active: string; restarts: number };
type Reply = { status: number; json: unknown };
export const green = (n = 1): Reply => ({
	status: 200,
	json: {
		total_count: n,
		check_runs: Array.from({ length: n }, (_, k) => ({ name: `c${k}`, status: "completed", conclusion: "success" })),
	},
});

export function fakeHost() {
	const dir = mkdtempSync(join(tmpdir(), "auto-deploy-"));
	const db = join(dir, "chamberlain.db");
	const d = new Database(db);
	d.exec("CREATE TABLE migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
	d.exec("INSERT INTO migrations VALUES (1, 'first', 'then')");
	d.close();
	const migrate = (to: number | undefined) => {
		if (!to) return;
		const w = new Database(db);
		w.exec(`INSERT OR IGNORE INTO migrations VALUES (${to}, 'new', 'now')`);
		w.close();
	};
	const f = {
		dir,
		head: OLD,
		/** The remote branch; `tracking` (origin/main here) follows it on each fetch. */
		upstream: NEW,
		tracking: OLD,
		dirty: false,
		ancestor: true,
		lockChanged: false,
		fetchFails: false,
		originUrl: "git@github.com:acme/widget.git",
		/** The check-runs reply for a page (1-based). */
		checks: (_page: number): Reply => green(),
		/** How a unit settles at a commit: its state and the restarts systemd counts while it settles. */
		unitAt: (_unit: string, _sha: string): Unit => ({ active: "active", restarts: 0 }),
		/** Units that fall over (state failed) once the page has been probed. */
		failAfterProbe: new Set<string>(),
		stopFails: new Set<string>(),
		/** Units whose stop exits 0 but leaves them running. */
		stopIgnored: new Set<string>(),
		/** A command (matched as a substring) at which the run dies, as a killed process would. */
		dieOn: undefined as string | undefined,
		restartsUnreadable: false,
		pageAt: (_sha: string) => 401,
		schemaAt: {} as Record<string, number>,
		migrateTo: {} as Record<string, number>,
		migrateOnStopTo: undefined as number | undefined,
		calls: [] as string[],
		logs: [] as string[],
		apiCalls: 0,
	};
	const up = new Set<string>();
	const restarts: Record<string, number> = {};
	const pending: Record<string, number> = {};
	const fallen = new Set<string>();
	const git = (b?: string, c?: string, e?: string): { code: number; out: string } => {
		if (b === "status") return { code: 0, out: f.dirty ? " M src/daemon.ts" : "" };
		if (b === "fetch") {
			if (!f.fetchFails) f.tracking = f.upstream;
			return { code: f.fetchFails ? 1 : 0, out: f.fetchFails ? "could not resolve host" : "" };
		}
		if (b === "rev-parse") return { code: 0, out: c === "HEAD" ? f.head : f.tracking };
		if (b === "merge-base") return { code: f.ancestor ? 0 : 1, out: "" };
		if (b === "remote") return { code: 0, out: f.originUrl };
		if (b === "diff") return { code: f.lockChanged ? 1 : 0, out: "" };
		if (b === "show")
			return { code: 0, out: `export const SCHEMA_VERSION = ${f.schemaAt[String(c).slice(0, 40)] ?? 2};` };
		if (b === "checkout") {
			f.head = String(e);
			return { code: 0, out: "" };
		}
		return { code: 2, out: `the stand-in does not know git ${b}` };
	};
	const systemctl = (verb?: string, unit = ""): { code: number; out: string } => {
		if (verb === "start") {
			up.add(unit);
			fallen.delete(unit);
			pending[unit] = f.unitAt(unit, f.head).restarts;
			if (unit === DAEMON) migrate(f.migrateTo[f.head]);
			return { code: 0, out: "" };
		}
		if (verb === "stop") {
			if (f.stopFails.has(unit)) return { code: 1, out: `Job for ${unit} failed` };
			if (f.stopIgnored.has(unit)) return { code: 0, out: "" };
			if (unit === DAEMON && up.has(unit)) migrate(f.migrateOnStopTo);
			up.delete(unit);
			return { code: 0, out: "" };
		}
		return { code: 2, out: "" };
	};
	const show = (unit: string, prop: string) => {
		if (prop === "NRestarts") return f.restartsUnreadable ? "" : String(restarts[unit] ?? 0);
		if (!up.has(unit)) return "inactive";
		return fallen.has(unit) ? "failed" : f.unitAt(unit, f.head).active;
	};
	const answer = (cmd: string[]): { code: number; out: string } => {
		if (cmd[0] === "git") return git(cmd[1], cmd[2], cmd[4]);
		if (cmd[0] === "systemctl" && cmd[2] === "show") return { code: 0, out: show(String(cmd[3]), String(cmd[5])) };
		if (cmd[0] === "systemctl") return systemctl(cmd[2], cmd[3]);
		if (cmd[1] === "install") return { code: 0, out: "" };
		return { code: 2, out: `the stand-in does not know ${cmd.join(" ")}` };
	};
	const host: Host = {
		run: async (cmd) => {
			const line = cmd[0] === process.execPath ? `bun ${cmd.slice(1).join(" ")}` : cmd.join(" ");
			if (f.dieOn && line.includes(f.dieOn)) throw new Error(`the run died at ${line}`);
			f.calls.push(line);
			return answer(cmd);
		},
		getJson: async (url) => {
			f.apiCalls++;
			return f.checks(Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1));
		},
		probe: async () => {
			for (const u of f.failAfterProbe) if (up.has(u)) fallen.add(u);
			return f.pageAt(f.head);
		},
		sleep: async () => {
			for (const [u, n] of Object.entries(pending)) restarts[u] = (restarts[u] ?? 0) + n;
			for (const u of Object.keys(pending)) delete pending[u];
		},
		now: () => new Date("2026-12-27T12:00:00Z"),
		log: (line) => f.logs.push(line),
	};
	const opts: Opts = {
		checkout: dir,
		branch: "main",
		units: [DAEMON, PAGE],
		page: "http://127.0.0.1:1/api/queue",
		db,
		keep: 2,
		settleMs: 10,
		dryRun: false,
	};
	/** The systemctl start and stop, checkout and install commands, in order, without the reads between them. */
	const actions = () => f.calls.filter((c) => / (start|stop) |^bun install|checkout/.test(c));
	return { f, host, opts, actions, up };
}
