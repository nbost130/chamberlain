/**
 * The live install's deployer (#255, Nathan 2026-12-27: the install deploys itself on merge). Driven against a stand-in host
 * (src/testing/auto-deploy-fixtures.ts) with a real SQLite ledger, so the backup, the migration check and the restore are real.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DAEMON, fakeHost, NEW, OLD, PAGE } from "../src/testing/auto-deploy-fixtures.ts";
import { type Outcome, parseOpts, tick } from "./auto-deploy.ts";
import { githubRepo, migrationVersion, readState } from "./deploy-lib.ts";

const started = (calls: string[]) => calls.some((c) => c.includes(" start "));

describe("when it deploys nothing", () => {
	test("the branch has not moved: nothing is read from GitHub and no unit is touched", async () => {
		const h = fakeHost();
		h.f.origin = OLD;
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "noop", alert: false });
		expect(h.f.apiCalls).toBe(0);
		expect(started(h.f.calls)).toBe(false);
	});

	test("local changes in the checkout refuse the commit, alerting once; the next tick is quiet", async () => {
		const h = fakeHost();
		h.f.dirty = true;
		expect(await tick(h.host, h.opts)).toMatchObject({
			kind: "refused",
			alert: true,
			detail: "the checkout has local changes",
		});
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "refused", alert: false });
		expect(started(h.f.calls)).toBe(false);
	});

	test("a branch that is not a fast-forward of the checkout is refused", async () => {
		const h = fakeHost();
		h.f.ancestor = false;
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "refused", alert: true });
		expect(started(h.f.calls)).toBe(false);
	});

	test("CI still running, not reported yet, or unreadable: it waits, with no alert and no unit touched", async () => {
		const runs = (status: string, conclusion: string | null) => ({
			status: 200,
			json: { check_runs: [{ name: "checks", status, conclusion }] },
		});
		for (const checks of [
			runs("in_progress", null),
			{ status: 200, json: { check_runs: [] } },
			{ status: 403, json: undefined },
			{ status: 0, json: undefined },
		]) {
			const h = fakeHost();
			h.f.checks = checks;
			expect(await tick(h.host, h.opts), JSON.stringify(checks)).toMatchObject({ kind: "waiting", alert: false });
			expect(started(h.f.calls)).toBe(false);
			expect(readState(h.opts).refused).toEqual({});
		}
	});

	test("red CI refuses the commit once; a later commit is judged on its own", async () => {
		const h = fakeHost();
		h.f.checks = {
			status: 200,
			json: {
				check_runs: [
					{ name: "checks", status: "completed", conclusion: "success" },
					{ name: "binaries", status: "completed", conclusion: "failure" },
				],
			},
		};
		expect(await tick(h.host, h.opts)).toMatchObject({
			kind: "refused",
			alert: true,
			detail: expect.stringContaining('check "binaries" ended failure'),
		});
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "refused", alert: false });
		h.f.origin = "c".repeat(40);
		h.f.checks = {
			status: 200,
			json: { check_runs: [{ name: "checks", status: "completed", conclusion: "success" }] },
		};
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "deployed" });
	});

	test("a failed fetch waits without alerting", async () => {
		const h = fakeHost();
		h.f.fetchFails = true;
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "waiting", alert: false });
	});

	test("--dry-run says what it would deploy and changes nothing", async () => {
		const h = fakeHost();
		const out = await tick(h.host, { ...h.opts, dryRun: true });
		expect(out).toMatchObject({ kind: "noop", detail: `would deploy ${OLD} -> ${NEW}` });
		expect(started(h.f.calls)).toBe(false);
		expect(existsSync(join(h.f.dir, "auto-deploy.json"))).toBe(false);
	});
});

describe("a green, fast-forward commit", () => {
	test("deploys in the documented order: page and daemon stopped, the daemon started first, then the page; the ledger backed up first", async () => {
		const h = fakeHost();
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "deployed", alert: false });
		expect(h.actions()).toEqual([
			`systemctl --user stop ${PAGE}`,
			`systemctl --user stop ${DAEMON}`,
			`git checkout -q --detach ${NEW}`,
			`systemctl --user start ${DAEMON}`,
			`systemctl --user start ${PAGE}`,
		]);
		expect(h.f.head).toBe(NEW);
		expect(readState(h.opts).deployed).toBe(NEW);
		expect(readdirSync(join(h.f.dir, "backup-pre-deploy"))).toEqual([`2026-12-27T12-00-00-000Z-${NEW.slice(0, 7)}.db`]);
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "noop" });
	});

	test("a changed lockfile installs between the checkout and the starts; an unchanged one never installs", async () => {
		const h = fakeHost();
		h.f.lockChanged = true;
		await tick(h.host, h.opts);
		expect(h.actions().slice(2, 4)).toEqual([`git checkout -q --detach ${NEW}`, "bun install --frozen-lockfile"]);
	});

	test("only the newest backups are kept", async () => {
		const h = fakeHost();
		const dir = join(h.f.dir, "backup-pre-deploy");
		await tick(h.host, h.opts);
		for (const old of ["2026-01-01-x.db", "2026-02-01-x.db"]) writeFileSync(join(dir, old), "");
		h.f.head = OLD;
		h.f.origin = "c".repeat(40);
		await tick(h.host, h.opts);
		expect(readdirSync(dir)).toHaveLength(2);
		expect(readdirSync(dir)).not.toContain("2026-01-01-x.db");
	});
});

describe("an unhealthy deploy rolls back, and the commit is never tried again", () => {
	test("the page not coming up: the old commit is put back in the same order, the ledger untouched, and the next tick is quiet", async () => {
		const h = fakeHost();
		h.f.unitAt = (unit, sha) => ({ active: unit === PAGE && sha === NEW ? "failed" : "active", restarts: 0 });
		const out = await tick(h.host, h.opts);
		expect(out).toMatchObject({
			kind: "rolled-back",
			alert: true,
			detail: expect.stringContaining(`${PAGE} is failed`),
		});
		expect(h.f.head).toBe(OLD);
		expect(h.actions().slice(-3)).toEqual([
			`git checkout -q --detach ${OLD}`,
			`systemctl --user start ${DAEMON}`,
			`systemctl --user start ${PAGE}`,
		]);
		expect(readdirSync(h.f.dir).some((x) => x.startsWith("failed-deploy-"))).toBe(false);
		const calls = h.f.calls.length;
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "refused", alert: false });
		expect(h.f.calls.slice(calls).some((c) => c.includes("checkout") || c.includes(" start "))).toBe(false);
	});

	test("a restart counted while settling, or a page answering 5xx or nothing, is unhealthy; a 401 is serving", async () => {
		const cases: [string, (h: ReturnType<typeof fakeHost>) => void, Outcome["kind"]][] = [
			[
				"restart",
				(h) => (h.f.unitAt = (u, s) => ({ active: "active", restarts: u === DAEMON && s === NEW ? 1 : 0 })),
				"rolled-back",
			],
			["502", (h) => (h.f.pageAt = (s) => (s === NEW ? 502 : 401)), "rolled-back"],
			["nothing", (h) => (h.f.pageAt = (s) => (s === NEW ? 0 : 401)), "rolled-back"],
			["401", (h) => (h.f.pageAt = () => 401), "deployed"],
		];
		for (const [name, set, kind] of cases) {
			const h = fakeHost();
			set(h);
			expect((await tick(h.host, h.opts)).kind, name).toBe(kind);
		}
	});

	test("a migration ran: the ledger is restored from the backup and the migrated file is kept aside, never deleted", async () => {
		const h = fakeHost();
		h.f.migrateTo[NEW] = 2;
		h.f.pageAt = (s) => (s === NEW ? 502 : 401);
		const out = await tick(h.host, h.opts);
		expect(out).toMatchObject({ kind: "rolled-back", detail: expect.stringContaining("the ledger was restored") });
		expect(migrationVersion(h.opts.db)).toBe(1);
		const aside = readdirSync(h.f.dir).find((x) => x.startsWith("failed-deploy-"));
		expect(aside).toBeDefined();
		expect(migrationVersion(join(h.f.dir, aside!, "chamberlain.db"))).toBe(2);
	});

	test("a rollback that is unhealthy too fails loudly and is not retried", async () => {
		const h = fakeHost();
		h.f.pageAt = () => 502;
		expect(await tick(h.host, h.opts)).toMatchObject({
			kind: "failed",
			alert: true,
			detail: expect.stringContaining("the rollback"),
		});
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "refused", alert: false });
	});
});

describe("one run at a time, and what it is told", () => {
	test("a lock held by a live process waits and runs nothing; a lock left by a dead one is taken over", async () => {
		const h = fakeHost();
		const lock = join(h.f.dir, "auto-deploy.lock");
		writeFileSync(lock, String(process.pid));
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "waiting", detail: "another deploy run holds the lock" });
		expect(h.f.calls).toEqual([]);
		writeFileSync(lock, "2147483646");
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "deployed" });
		expect(existsSync(lock)).toBe(false);
	});

	test("the origin's GitHub repository, from https and ssh addresses; any other host is none", () => {
		expect(githubRepo("https://github.com/acme/widget.git")).toBe("acme/widget");
		expect(githubRepo("git@github.com:acme/widget.git\n")).toBe("acme/widget");
		expect(githubRepo("https://github.com/acme/widget")).toBe("acme/widget");
		expect(githubRepo("https://gitlab.com/acme/widget.git")).toBeUndefined();
	});

	test("the defaults: this checkout, main, the daemon before the page, no page probe, five backups, ten seconds to settle", () => {
		const o = parseOpts(["--db", "/srv/state/chamberlain.db"], "/srv/app");
		expect(o).toEqual({
			checkout: "/srv/app",
			branch: "main",
			units: [DAEMON, PAGE],
			page: undefined,
			db: "/srv/state/chamberlain.db",
			keep: 5,
			settleMs: 10_000,
			dryRun: false,
		});
	});
});
