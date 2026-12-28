/**
 * Deploys a source install of Chamberlain when its branch moves (#255): a systemd timer runs this every few minutes from the install's
 * own checkout (deploy/systemd/chamberlain-deploy.timer). It deploys only a fast-forward whose CI is green and that leaves the versioned
 * config files' schema alone, backs the ledger up first, restarts in the documented order (docs/COMPATIBILITY.md, "Deploy order": both
 * stopped, the daemon started first so it migrates, then the page), and rolls back an unhealthy deploy, restoring the ledger only when a
 * migration ran. A refused or rolled-back commit exits 1 once, so the unit's OnFailure alert fires once, and is never tried again. A deploy
 * under way is written down before any unit stops, so a run that dies mid-deploy is recovered by the next.
 *
 *   bun scripts/auto-deploy.ts [--checkout DIR] [--branch main] [--units chamberlain.service,chamberlain-web.service]
 *     [--page URL] [--db PATH] [--keep 5] [--settle 10] [--dry-run]
 *
 * The page defaults to /api/queue at config.json's "web" address, the ledger to chamberlain.db in the state directory.
 * Exit 0: nothing to do, waiting on CI, deployed, or a refusal already reported. Exit 1: a new refusal, a rollback, or a failure. Exit 2: bad flags.
 */
import { dirname, join, resolve } from "node:path";
import { CONF, STATE } from "../src/core/config/config.ts";
import { loadConfig } from "../src/web/config.ts";
import { flagReader } from "./args.ts";
import {
	type Attempt,
	backupLedger,
	ciGate,
	githubRepo,
	type Host,
	migrationVersion,
	type Opts,
	readState,
	realHost,
	restoreLedger,
	SCHEMA_FILE,
	type State,
	schemaVersionIn,
	takeLock,
	writeState,
} from "./deploy-lib.ts";
import { startAll, stopAll, switchTo } from "./deploy-units.ts";

/** How a run ended. `alert` runs exit 1, which is what the unit's OnFailure alert listens for. */
export type Outcome = {
	kind: "noop" | "waiting" | "refused" | "deployed" | "rolled-back" | "failed";
	detail: string;
	alert: boolean;
};

/** The page the deployer probes when no --page is given: /api/queue at the address config.json's "web" section gives the page. */
function configuredPage(): string {
	const w = loadConfig(CONF);
	return `http://${w.host.includes(":") ? `[${w.host}]` : w.host}:${w.port}/api/queue`;
}

export function parseOpts(argv: string[], cwd: string, page: () => string = configuredPage): Opts {
	const flag = flagReader(argv);
	const keep = Number(flag("--keep") ?? 5);
	const settle = Number(flag("--settle") ?? 10);
	if (!Number.isInteger(keep) || keep < 1)
		throw new Error(`--keep must be a whole number of backups, 1 or more, got ${flag("--keep")}`);
	if (!(settle > 0)) throw new Error(`--settle must be a number of seconds above 0, got ${flag("--settle")}`);
	return {
		checkout: resolve(flag("--checkout") ?? cwd),
		branch: flag("--branch") ?? "main",
		units: (flag("--units") ?? "chamberlain.service,chamberlain-web.service").split(",").filter(Boolean),
		page: flag("--page") ?? page(),
		db: resolve(flag("--db") ?? join(STATE, "chamberlain.db")),
		keep,
		settleMs: settle * 1000,
		dryRun: argv.includes("--dry-run"),
	};
}

const git = (host: Host, o: Opts, ...args: string[]) => host.run(["git", ...args], o.checkout);
const stamp = (host: Host) => host.now().toISOString().replace(/[:.]/g, "-");
const refused = (detail: string): Outcome => ({ kind: "refused", detail, alert: true });

/** A rise in the versioned config files' schema: the new daemon rewrites them, and the old build refuses them, so no rollback could run. */
async function schemaRises(host: Host, o: Opts, head: string, target: string): Promise<string | undefined> {
	const at = async (sha: string) => schemaVersionIn((await git(host, o, "show", `${sha}:${SCHEMA_FILE}`)).out);
	const [was, will] = [await at(head), await at(target)];
	return was !== undefined && will !== undefined && will > was
		? `the config file schema rises from ${was} to ${will}`
		: undefined;
}

/** Why `target` may not be deployed (refused) or not yet (waiting), or undefined when it may. */
async function gate(host: Host, o: Opts, head: string, target: string): Promise<Outcome | undefined> {
	if ((await git(host, o, "status", "--porcelain")).out) return refused("the checkout has local changes");
	if ((await git(host, o, "merge-base", "--is-ancestor", head, target)).code !== 0)
		return refused(`${target} is not a fast-forward of ${head}`);
	const rise = await schemaRises(host, o, head, target);
	if (rise) return refused(`${rise}, which a rollback cannot undo: deploy ${target} by hand (docs/auto-deploy.md)`);
	const repo = githubRepo((await git(host, o, "remote", "get-url", "origin")).out);
	if (!repo) return refused("origin is not a GitHub repository, so its CI cannot be read");
	const ci = await ciGate(host, repo, target);
	if (ci.state === "red") return refused(`CI is red on ${target}: ${ci.why}`);
	if (ci.state === "waiting") return { kind: "waiting", detail: `CI on ${target}: ${ci.why}`, alert: false };
	return undefined;
}

/**
 * Puts `a.from` back after an unhealthy deploy: every unit stopped and seen down first, then the ledger restored if the migration version
 * rose (read only once nothing can still be migrating), then the old commit started in order.
 */
async function rollBack(host: Host, o: Opts, a: Attempt, cause: string): Promise<Outcome> {
	const fail = (why: string): Outcome => ({
		kind: "failed",
		detail: `${a.to} was unhealthy (${cause}); ${why}`,
		alert: true,
	});
	const down = await stopAll(host, o);
	if (down) {
		// Still on the old commit (the stop failed before the checkout moved): start what was stopped, so the page is not left down.
		if ((await git(host, o, "rev-parse", "HEAD")).out === a.from) await startAll(host, o);
		return fail(`the units could not be stopped, so nothing was restored: ${down}`);
	}
	const migrated = migrationVersion(o.db) > a.migrationBefore;
	if (migrated && !a.backup) return fail("a migration ran and there is no backup to restore");
	try {
		if (migrated && a.backup) restoreLedger(o, a.backup, join(dirname(o.db), `failed-deploy-${stamp(host)}`));
	} catch (e) {
		return fail(`the ledger restore failed, so the units are left stopped: ${String(e)}`);
	}
	const ledger = migrated
		? ` A migration had run, so the ledger was restored from ${a.backup}; the migrated copy is kept aside.`
		: "";
	const again = await switchTo(host, o, a.from, a.install);
	if (again) return fail(`the rollback to ${a.from} is unhealthy too (${again}).${ledger}`);
	return {
		kind: "rolled-back",
		detail: `${a.to} was unhealthy (${cause}); rolled back to ${a.from}.${ledger}`,
		alert: true,
	};
}

/** Deploys `target` over `head`, writing the attempt down (`save`) before any unit stops, and rolls back if it comes up unhealthy. */
async function deploy(
	host: Host,
	o: Opts,
	at: { head: string; target: string },
	save: (a: Attempt) => void,
): Promise<Outcome> {
	const held = await gate(host, o, at.head, at.target);
	if (held) return held;
	if (o.dryRun) return { kind: "noop", detail: `would deploy ${at.head} -> ${at.target}`, alert: false };
	const install =
		(await git(host, o, "diff", "--quiet", at.head, at.target, "--", "bun.lock", "package.json")).code !== 0;
	const a: Attempt = { from: at.head, to: at.target, migrationBefore: migrationVersion(o.db), install };
	try {
		a.backup = backupLedger(o, `${stamp(host)}-${at.target.slice(0, 7)}`);
	} catch (e) {
		return refused(`the ledger could not be backed up, so nothing was stopped: ${String(e)}`);
	}
	save(a);
	host.log(`deploying ${at.head} -> ${at.target}${a.backup ? `; ledger backed up to ${a.backup}` : ""}`);
	const bad = await switchTo(host, o, at.target, install);
	return bad ? rollBack(host, o, a, bad) : { kind: "deployed", detail: `deployed ${at.target}`, alert: false };
}

/** A deploy a run died in the middle of: kept if the checkout reached it and everything is healthy, rolled back otherwise. */
async function recover(host: Host, o: Opts, a: Attempt): Promise<Outcome> {
	const head = (await git(host, o, "rev-parse", "HEAD")).out;
	if (head === a.to && !(await startAll(host, o)))
		return { kind: "deployed", detail: `deployed ${a.to} (an earlier run stopped before it said so)`, alert: false };
	return rollBack(host, o, a, "an earlier run stopped in the middle of deploying it");
}

/** One timer tick: the lock, a deploy left half done, the fetch, and the state that reports each refused commit once and never retries it. */
export async function tick(host: Host, o: Opts): Promise<Outcome> {
	const release = takeLock(o);
	if (!release) return { kind: "waiting", detail: "another deploy run holds the lock", alert: false };
	try {
		const s = readState(o);
		const a = s.attempt;
		const out = a ? await recover(host, o, a) : await next(host, o, s);
		if (a) settle(s, a.to, out);
		if (!o.dryRun) writeState(o, s);
		return out;
	} finally {
		release();
	}
}

/** The branch's head, judged once: the SHA read here is the one gated, deployed and recorded. */
async function next(host: Host, o: Opts, s: State): Promise<Outcome> {
	const fetched = await git(host, o, "fetch", "-q", "origin", o.branch);
	if (fetched.code !== 0) return { kind: "waiting", detail: `git fetch failed: ${fetched.out}`, alert: false };
	const head = (await git(host, o, "rev-parse", "HEAD")).out;
	const target = (await git(host, o, "rev-parse", `origin/${o.branch}`)).out;
	if (head === target) return { kind: "noop", detail: `at ${head}`, alert: false };
	if (s.refused[target])
		return { kind: "refused", detail: `${target} was refused before: ${s.refused[target]}`, alert: false };
	const save = (a: Attempt) => {
		s.attempt = a;
		writeState(o, s);
	};
	const out = await deploy(host, o, { head, target }, save);
	settle(s, target, out);
	return out;
}
/** What a finished deploy of `sha` leaves in the state. A commit that alerted is never tried again, so a bad one cannot deploy, fail and roll back on every tick. */
function settle(s: State, sha: string, out: Outcome): void {
	s.attempt = undefined;
	if (out.kind === "deployed") s.deployed = sha;
	if (out.alert) s.refused[sha] = out.detail;
}

if (import.meta.main) {
	let o: Opts;
	try {
		o = parseOpts(process.argv.slice(2), process.cwd());
	} catch (e) {
		console.error(`auto-deploy: ${(e as Error).message}`);
		process.exit(2);
	}
	const out = await tick(realHost, o);
	console.log(`auto-deploy: ${out.kind}: ${out.detail}`);
	process.exit(out.alert ? 1 : 0);
}
