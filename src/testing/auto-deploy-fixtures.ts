/**
 * A stand-in host for the deployer's tests (scripts/auto-deploy.test.ts): git, systemctl, the GitHub API and the page, answering from
 * a few fields the test sets, with every command recorded in order. Its ledger is a real SQLite file in a temporary directory, so a
 * backup, a migration and a restore are the real ones. The daemon's start writes `migrateTo` into the ledger when one is set for the
 * commit being started, as a real daemon's migration would.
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

export function fakeHost() {
	const dir = mkdtempSync(join(tmpdir(), "auto-deploy-"));
	const db = join(dir, "chamberlain.db");
	const d = new Database(db);
	d.exec("CREATE TABLE migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
	d.exec("INSERT INTO migrations VALUES (1, 'first', 'then')");
	d.close();
	const f = {
		dir,
		head: OLD,
		origin: NEW,
		dirty: false,
		ancestor: true,
		lockChanged: false,
		fetchFails: false,
		originUrl: "git@github.com:acme/widget.git",
		checks: {
			status: 200,
			json: { check_runs: [{ name: "checks", status: "completed", conclusion: "success" }] } as unknown,
		},
		/** How a unit comes up at a commit: its state after settling and the restarts systemd counts meanwhile. */
		unitAt: (_unit: string, _sha: string): Unit => ({ active: "active", restarts: 0 }),
		pageAt: (_sha: string) => 401,
		migrateTo: {} as Record<string, number>,
		calls: [] as string[],
		logs: [] as string[],
		apiCalls: 0,
	};
	const restarts: Record<string, number> = {};
	const pending: Record<string, number> = {};
	const answer = (cmd: string[]): { code: number; out: string } => {
		const [a, b, c, d2, e] = cmd;
		if (a === "git") {
			if (b === "status") return { code: 0, out: f.dirty ? " M src/daemon.ts" : "" };
			if (b === "fetch") return { code: f.fetchFails ? 1 : 0, out: f.fetchFails ? "could not resolve host" : "" };
			if (b === "rev-parse") return { code: 0, out: c === "HEAD" ? f.head : f.origin };
			if (b === "merge-base") return { code: f.ancestor ? 0 : 1, out: "" };
			if (b === "remote") return { code: 0, out: f.originUrl };
			if (b === "diff") return { code: f.lockChanged ? 1 : 0, out: "" };
			if (b === "checkout") {
				f.head = String(e);
				return { code: 0, out: "" };
			}
		}
		if (a === "systemctl") {
			const unit = String(d2);
			if (c === "start") {
				const u = f.unitAt(unit, f.head);
				pending[unit] = u.restarts;
				const to = f.migrateTo[f.head];
				if (unit === DAEMON && to) {
					const w = new Database(db);
					w.exec(`INSERT OR IGNORE INTO migrations VALUES (${to}, 'new', 'now')`);
					w.close();
				}
				return { code: 0, out: "" };
			}
			if (c === "stop") return { code: 0, out: "" };
			if (c === "show" && cmd.includes("NRestarts")) return { code: 0, out: String(restarts[unit] ?? 0) };
			if (c === "show") return { code: 0, out: f.unitAt(unit, f.head).active };
		}
		if (b === "install") return { code: 0, out: "" };
		return { code: 2, out: `the stand-in does not know ${cmd.join(" ")}` };
	};
	const host: Host = {
		run: async (cmd) => {
			f.calls.push(cmd[0] === process.execPath ? `bun ${cmd.slice(1).join(" ")}` : cmd.join(" "));
			return answer(cmd);
		},
		getJson: async () => {
			f.apiCalls++;
			return f.checks as { status: number; json: unknown };
		},
		probe: async () => f.pageAt(f.head),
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
	/** The systemctl start, stop and install commands, in order, without the reads between them. */
	const actions = () => f.calls.filter((c) => / (start|stop) |^bun install|checkout/.test(c));
	return { f, host, opts, actions };
}
