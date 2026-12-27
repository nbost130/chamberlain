/** The prepare-pr monitor's real tick over other hosts, with a fake ssh that answers from one no-mistakes database per host. */
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPreparePr } from "../core/engine/engine-prepare-pr.ts";
import type { Question } from "../core/items/questions.ts";
import { memStore } from "./store.ts";

const MINUTE = 60_000;
export const START = 1_800_000_000_000;
const REPO = "/srv/my-repo";
export const PR = "https://example.test/pull/7";

const SCHEMA = `
CREATE TABLE repos (id TEXT PRIMARY KEY, working_path TEXT NOT NULL UNIQUE, upstream_url TEXT NOT NULL);
CREATE TABLE runs (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL, branch TEXT, head_sha TEXT, status TEXT NOT NULL, pr_url TEXT, awaiting_agent_since INTEGER, updated_at INTEGER);
CREATE TABLE step_results (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step_name TEXT NOT NULL, step_order INTEGER NOT NULL, status TEXT NOT NULL);
CREATE TABLE agent_invocations (id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, step_name TEXT NOT NULL);
INSERT INTO repos VALUES ('r1', '${REPO}', 'git@example.test:me/my-repo.git'), ('r2', '/tmp/agent-checkout', 'git@example.test:me/my-repo.git'), ('r3', '/srv/other', 'git@example.test:me/other.git');
`;

type Run = {
	id: string;
	step?: string;
	status?: string;
	since?: number | string | null;
	repo?: string;
	ciCall?: boolean;
};

export function addRun(db: Database, r: Run) {
	const { id, step = "review", status = "awaiting_approval", since = START / 1000, repo = "r1", ciCall = false } = r;
	db.run(`INSERT INTO runs VALUES (?, ?, 'feat/x', 'abc1234567', 'running', '${PR}', ?, ?)`, [
		id,
		repo,
		since,
		START / 1000,
	]);
	for (const [i, name] of ["review", "gate.review.one-way-door", "test", "ci"].entries())
		db.run("INSERT INTO step_results VALUES (?, ?, ?, ?, ?)", [
			`${id}-${name}`,
			id,
			name,
			i,
			name === step ? status : "pending",
		]);
	if (ciCall) db.run("INSERT INTO agent_invocations (run_id, step_name) VALUES (?, 'ci')", [id]);
}

type HostConfig = { name: string; [key: string]: unknown };
type Call = { cmd: string; args: string[]; sql: string; ms: number | undefined };

/** `written`: what config.json holds as `hosts`, when it is not `hosts` itself. */
export function harness(hosts: HostConfig[] = [{ name: "alpha", mode: "live" }], written?: unknown) {
	const conf = mkdtempSync(join(tmpdir(), "prep-pr-hosts-"));
	const preparePr = {
		enabled: true,
		oneWayMode: "live",
		otherMode: "live",
		repos: [{ name: "my-repo", path: "/tmp/example" }],
		hosts: written ?? hosts.map((h) => ({ repos: [{ name: "my-repo", path: REPO }], ...h })),
	};
	writeFileSync(join(conf, "config.json"), JSON.stringify({ schemaVersion: 1, sweep: { preparePr } }), { mode: 0o600 });
	const store = memStore();
	const dbs = new Map(
		hosts.map((h) => {
			const db = new Database(":memory:");
			db.exec(SCHEMA);
			return [`ada@${h.name}`, db];
		}),
	);
	/** What ssh does for a host instead of answering. */
	const broken = new Map<string, () => Promise<string>>();
	const calls: Call[] = [];
	const wakes: string[] = [];
	const localRuns: string[] = [];
	let now = START;
	const prep = createPreparePr({
		store,
		log: () => {},
		outbox: {
			commit: (decide: () => { message: string } | readonly { message: string }[] | undefined) => {
				const draft = store.tx(decide);
				for (const w of draft === undefined ? [] : [draft].flat()) wakes.push(w.message);
			},
		} as never,
		conf,
		listRunning: () => localRuns,
		parkedSinceOf: () => new Map(),
		settledThreadIds: () => new Set(),
		sshHostOf: (name) => (name === "nowhere" ? undefined : `ada@${name}`),
		now: () => now,
		exec: async (cmd) => ({
			code: 0,
			stdout: cmd.includes("status")
				? `other_branch_run:\n  id: "${cmd.at(-1)}"\n  branch: feat/x\n  status: running\n  awaiting_agent: parked 20m0s\n  head: abc12345\ngate:\n  step: review\n  status: awaiting_approval\n`
				: "daemon: running\n",
		}),
		ssh: async (cmd, args, sql = "", ms) => {
			calls.push({ cmd, args, sql, ms });
			const target = args.at(-2)!;
			const instead = broken.get(target);
			if (instead) return instead();
			const statements = sql.split(/;\n/).filter((s) => s.trim());
			return statements
				.flatMap((s) => dbs.get(target)!.query(s).values())
				.map(([line]) => `${line}\n`)
				.join("");
		},
	});
	/** Runs `n` one-minute ticks and returns how many wakes they sent. */
	const ticks = async (n = 1) => {
		const before = wakes.length;
		for (let i = 0; i < n; i++) {
			now += MINUTE;
			await prep.tick();
		}
		return wakes.length - before;
	};
	const db = (host = "alpha") => dbs.get(`ada@${host}`)!;
	const item = (key: string, host = "alpha") => store.items.get(`check:prepare-pr@${host}`, key);
	return { conf, store, prep, db, broken, calls, wakes, localRuns, ticks, item };
}

export const down = async (): Promise<string> => {
	throw Error("/usr/bin/ssh exited 255: ssh: connect to host: Connection timed out");
};
export const question = (over: Partial<Question> = {}): Question => ({
	id: "Q-test0001",
	kind: "only-you",
	title: "Approve the change?",
	context: "A review step waits for you.",
	options: [{ label: "Approve" }],
	thread: "builder",
	server: "home",
	createdAt: new Date(0).toISOString(),
	...over,
});
