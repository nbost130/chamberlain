/**
 * Deploys a source install of Chamberlain when its branch moves (#255): a systemd timer runs this every few minutes from the install's
 * own checkout (deploy/systemd/chamberlain-deploy.timer). It deploys only a fast-forward whose CI is green, backs the ledger up first,
 * restarts in the documented order (docs/COMPATIBILITY.md, "Deploy order": both stopped, the daemon started first so it migrates, then
 * the page), and rolls back an unhealthy deploy, restoring the ledger only when a migration ran. A refused or rolled-back commit exits 1
 * once, so the unit's OnFailure alert fires once, and is never tried again.
 *
 *   bun scripts/auto-deploy.ts [--checkout DIR] [--branch main] [--units chamberlain.service,chamberlain-web.service]
 *     [--page http://HOST:PORT/api/queue] [--db ~/.local/state/chamberlain/chamberlain.db] [--keep 5] [--settle 10] [--dry-run]
 *
 * Exit 0: nothing to do, waiting on CI, deployed, or a refusal already reported. Exit 1: a new refusal, a rollback, or a failure.
 */
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { STATE } from "../src/core/config/config.ts";
import { flagReader } from "./args.ts";
import {
	backupLedger,
	ciGate,
	githubRepo,
	type Host,
	migrationVersion,
	type Opts,
	readState,
	realHost,
	restoreLedger,
	takeLock,
	writeState,
} from "./deploy-lib.ts";

/** How a run ended. `alert` runs exit 1, which is what the unit's OnFailure alert listens for. */
export type Outcome = {
	kind: "noop" | "waiting" | "refused" | "deployed" | "rolled-back" | "failed";
	detail: string;
	alert: boolean;
};

export function parseOpts(argv: string[], cwd: string): Opts {
	const flag = flagReader(argv);
	const home = homedir();
	const db = flag("--db") ?? join(STATE, "chamberlain.db");
	return {
		checkout: resolve(flag("--checkout") ?? cwd),
		branch: flag("--branch") ?? "main",
		units: (flag("--units") ?? "chamberlain.service,chamberlain-web.service").split(",").filter(Boolean),
		page: flag("--page"),
		db: resolve(db.replace(/^~(?=\/)/, home)),
		keep: Number(flag("--keep") ?? 5),
		settleMs: Number(flag("--settle") ?? 10) * 1000,
		dryRun: argv.includes("--dry-run"),
	};
}

const git = (host: Host, o: Opts, ...args: string[]) => host.run(["git", ...args], o.checkout);
const systemctl = (host: Host, ...args: string[]) => host.run(["systemctl", "--user", ...args]);

/** One unit, started and watched for the settle time: healthy when it is active and systemd counted no restart meanwhile. */
async function startHealthy(host: Host, o: Opts, unit: string): Promise<string | undefined> {
	const restarts = async () => Number((await systemctl(host, "show", unit, "-p", "NRestarts", "--value")).out);
	const started = await systemctl(host, "start", unit);
	if (started.code !== 0) return `${unit} did not start: ${started.out}`;
	const before = await restarts();
	await host.sleep(o.settleMs);
	const state = (await systemctl(host, "show", unit, "-p", "ActiveState", "--value")).out;
	if (state !== "active") return `${unit} is ${state || "unknown"} after ${o.settleMs / 1000} s`;
	if ((await restarts()) !== before) return `${unit} restarted while settling`;
	return undefined;
}

/** The page answers at all (a 401 for want of a key counts: it is serving). Tried for the settle time before giving up. */
async function pageHealthy(host: Host, o: Opts): Promise<string | undefined> {
	if (!o.page) return undefined;
	let status = 0;
	for (let k = 0; k < 5; k++) {
		status = await host.probe(o.page);
		if (status >= 200 && status < 500) return undefined;
		await host.sleep(o.settleMs / 5);
	}
	return `the page at ${o.page} answered ${status || "nothing"}`;
}

/** Stops every unit (last first), moves the checkout to `sha`, installs when the lockfile changed, and starts them in order. */
async function switchTo(host: Host, o: Opts, sha: string, install: boolean): Promise<string | undefined> {
	for (const u of [...o.units].reverse()) await systemctl(host, "stop", u);
	const moved = await git(host, o, "checkout", "-q", "--detach", sha);
	if (moved.code !== 0) return `git checkout ${sha} failed: ${moved.out}`;
	if (install) {
		const r = await host.run([process.execPath, "install", "--frozen-lockfile"], o.checkout);
		if (r.code !== 0) return `bun install failed: ${r.out}`;
	}
	for (const u of o.units) {
		const bad = await startHealthy(host, o, u);
		if (bad) return bad;
	}
	return pageHealthy(host, o);
}

/** Why `target` may not be deployed yet (refused) or now (waiting), or undefined when it may. */
async function gate(host: Host, o: Opts, head: string, target: string): Promise<Outcome | undefined> {
	const anc = await git(host, o, "merge-base", "--is-ancestor", head, target);
	if (anc.code !== 0) return { kind: "refused", detail: `${target} is not a fast-forward of ${head}`, alert: true };
	const repo = githubRepo((await git(host, o, "remote", "get-url", "origin")).out);
	if (!repo)
		return { kind: "refused", detail: "origin is not a GitHub repository, so its CI cannot be read", alert: true };
	const ci = await ciGate(host, repo, target);
	if (ci.state === "red") return { kind: "refused", detail: `CI is red on ${target}: ${ci.why}`, alert: true };
	if (ci.state === "waiting") return { kind: "waiting", detail: `CI on ${target}: ${ci.why}`, alert: false };
	return undefined;
}

/** Puts `head` back after an unhealthy deploy, with the ledger restored when a migration ran. */
async function rollBack(
	host: Host,
	o: Opts,
	r: { head: string; install: boolean; backup?: string; migrated: boolean },
) {
	for (const u of [...o.units].reverse()) await systemctl(host, "stop", u);
	if (r.migrated && r.backup) restoreLedger(o, r.backup, join(dirname(o.db), `failed-deploy-${stamp(host)}`));
	return switchTo(host, o, r.head, r.install);
}

const stamp = (host: Host) => host.now().toISOString().replace(/[:.]/g, "-");

/** Fetches, gates and deploys the branch's head, rolling back if it comes up unhealthy. The caller holds the lock. */
export async function deploy(host: Host, o: Opts): Promise<Outcome> {
	if ((await git(host, o, "status", "--porcelain")).out)
		return { kind: "refused", detail: "the checkout has local changes", alert: true };
	const fetched = await git(host, o, "fetch", "-q", "origin", o.branch);
	if (fetched.code !== 0) return { kind: "waiting", detail: `git fetch failed: ${fetched.out}`, alert: false };
	const head = (await git(host, o, "rev-parse", "HEAD")).out;
	const target = (await git(host, o, "rev-parse", `origin/${o.branch}`)).out;
	if (head === target) return { kind: "noop", detail: `at ${head}`, alert: false };
	const held = await gate(host, o, head, target);
	if (held) return held;
	if (o.dryRun) return { kind: "noop", detail: `would deploy ${head} -> ${target}`, alert: false };
	const install = (await git(host, o, "diff", "--quiet", head, target, "--", "bun.lock", "package.json")).code !== 0;
	const before = migrationVersion(o.db);
	const backup = backupLedger(o, `${stamp(host)}-${target.slice(0, 7)}`);
	host.log(`deploying ${head} -> ${target}${backup ? `; ledger backed up to ${backup}` : ""}`);
	const bad = await switchTo(host, o, target, install);
	if (!bad) return { kind: "deployed", detail: `deployed ${target}`, alert: false };
	const migrated = migrationVersion(o.db) > before;
	const again = await rollBack(host, o, { head, install, backup, migrated });
	const ledger = migrated
		? ` A migration had run, so the ledger was restored from ${backup}; the migrated copy is kept aside.`
		: "";
	if (again)
		return {
			kind: "failed",
			detail: `${target} was unhealthy (${bad}); the rollback to ${head} is unhealthy too (${again}).${ledger}`,
			alert: true,
		};
	return {
		kind: "rolled-back",
		detail: `${target} was unhealthy (${bad}); rolled back to ${head}.${ledger}`,
		alert: true,
	};
}

/** One timer tick: the lock, the deploy, and the state that reports each refused commit once and never retries it. */
export async function tick(host: Host, o: Opts): Promise<Outcome> {
	const release = takeLock(o);
	if (!release) return { kind: "waiting", detail: "another deploy run holds the lock", alert: false };
	try {
		const s = readState(o);
		const target = (await git(host, o, "rev-parse", `origin/${o.branch}`)).out;
		if (s.refused[target] && !o.dryRun)
			return { kind: "refused", detail: `${target} was refused before: ${s.refused[target]}`, alert: false };
		const out = await deploy(host, o);
		const now = (await git(host, o, "rev-parse", `origin/${o.branch}`)).out;
		if (out.kind === "deployed") s.deployed = now;
		// A commit that alerted is never tried again, so a bad one cannot deploy, fail and roll back on every tick.
		if (out.alert) s.refused[now] = out.detail;
		if (!o.dryRun) writeState(o, s);
		return out;
	} finally {
		release();
	}
}

if (import.meta.main) {
	const o = parseOpts(process.argv.slice(2), process.cwd());
	const out = await tick(realHost, o);
	console.log(`auto-deploy: ${out.kind}: ${out.detail}`);
	process.exit(out.alert ? 1 : 0);
}
