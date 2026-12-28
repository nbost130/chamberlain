/**
 * The live install's deployer (#255, Nathan 2026-12-27: the install deploys itself on merge): what it refuses, what it waits for, and the
 * state that alerts once per commit, never retries it, and never stops the next commit being judged. Health, rollback and recovery are in
 * auto-deploy-rollback.test.ts. Driven against a stand-in host (src/testing/auto-deploy-fixtures.ts) with a real SQLite ledger.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdFlock } from "../src/core/flock.ts";
import { DAEMON, fakeHost, green, NEW, OLD, PAGE } from "../src/testing/auto-deploy-fixtures.ts";
import { parseOpts, tick } from "./auto-deploy.ts";
import { githubRepo, readState } from "./deploy-lib.ts";

const started = (calls: string[]) => calls.some((c) => c.includes(" start "));
const LATER = "c".repeat(40);
const runs = (n: number) => (green(n).json as { check_runs: unknown[] }).check_runs;
const red = () => ({
	status: 200,
	json: { total_count: 2, check_runs: [...runs(1), { name: "binaries", status: "completed", conclusion: "failure" }] },
});
/** 101 check runs: a full first page, and `second` as the second. */
const twoPages = (second: unknown[]) => (page: number) => ({
	status: 200,
	json: { total_count: 101, check_runs: page === 1 ? runs(100) : second },
});

describe("when it deploys nothing", () => {
	test("the branch has not moved: nothing is read from GitHub and no unit is touched", async () => {
		const h = fakeHost();
		h.f.upstream = OLD;
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "noop", alert: false });
		expect(h.f.apiCalls).toBe(0);
		expect(started(h.f.calls)).toBe(false);
	});

	test("local changes refuse the commit, alerting once; the next tick is quiet; a newer commit is judged (and refused) on its own", async () => {
		const h = fakeHost();
		h.f.dirty = true;
		expect(await tick(h.host, h.opts)).toMatchObject({
			kind: "refused",
			alert: true,
			detail: "the checkout has local changes",
		});
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "refused", alert: false });
		h.f.upstream = LATER;
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "refused", alert: true });
		expect(Object.keys(readState(h.opts).refused)).toEqual([NEW, LATER]);
		expect(started(h.f.calls)).toBe(false);
	});

	test("a branch that is not a fast-forward of the checkout is refused", async () => {
		const h = fakeHost();
		h.f.ancestor = false;
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "refused", alert: true });
		expect(started(h.f.calls)).toBe(false);
	});

	test("a rise in the config file schema is refused for a deploy by hand: no rollback could undo it", async () => {
		const h = fakeHost();
		h.f.schemaAt[NEW] = 3;
		expect(await tick(h.host, h.opts)).toMatchObject({
			kind: "refused",
			alert: true,
			detail: expect.stringContaining("the config file schema rises from 2 to 3"),
		});
		expect(started(h.f.calls)).toBe(false);
	});

	test("CI still running, not reported yet, unreadable, or listed short of its total: it waits, with no alert and no unit touched", async () => {
		const running = {
			status: 200,
			json: { total_count: 1, check_runs: [{ name: "checks", status: "in_progress", conclusion: null }] },
		};
		const cases = [
			() => running,
			() => green(0),
			() => ({ status: 403, json: undefined }),
			() => ({ status: 0, json: undefined }),
			() => ({ status: 200, json: { check_runs: runs(1) } }),
			twoPages([]),
		];
		for (const [k, checks] of cases.entries()) {
			const h = fakeHost();
			h.f.checks = checks;
			expect(await tick(h.host, h.opts), String(k)).toMatchObject({ kind: "waiting", alert: false });
			expect(started(h.f.calls)).toBe(false);
			expect(readState(h.opts).refused).toEqual({});
		}
	});

	test("every page of check runs is read: a failure on page two is red", async () => {
		const h = fakeHost();
		h.f.checks = twoPages([{ name: "late", status: "completed", conclusion: "failure" }]);
		expect(await tick(h.host, h.opts)).toMatchObject({
			kind: "refused",
			detail: expect.stringContaining('check "late" ended failure'),
		});
	});

	test("red CI refuses the commit once; the next merge is fetched and deployed although the last was refused", async () => {
		const h = fakeHost();
		h.f.checks = red;
		expect(await tick(h.host, h.opts)).toMatchObject({
			kind: "refused",
			alert: true,
			detail: expect.stringContaining('check "binaries" ended failure'),
		});
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "refused", alert: false });
		h.f.upstream = LATER;
		h.f.checks = () => green();
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "deployed" });
		expect(h.f.head).toBe(LATER);
		expect(readState(h.opts).deployed).toBe(LATER);
	});

	test("a failed fetch waits without alerting", async () => {
		const h = fakeHost();
		h.f.fetchFails = true;
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "waiting", alert: false });
	});

	test("--dry-run says what it would deploy and changes nothing but the fetch", async () => {
		const h = fakeHost();
		const out = await tick(h.host, { ...h.opts, dryRun: true });
		expect(out).toMatchObject({ kind: "noop", detail: `would deploy ${OLD} -> ${NEW}` });
		expect(started(h.f.calls)).toBe(false);
		expect(existsSync(join(h.f.dir, "auto-deploy.json"))).toBe(false);
	});

	test("a ledger that cannot be backed up refuses the commit before any unit stops", async () => {
		const h = fakeHost();
		writeFileSync(join(h.f.dir, "backup-pre-deploy"), "a file where the backup folder goes");
		expect(await tick(h.host, h.opts)).toMatchObject({
			kind: "refused",
			alert: true,
			detail: expect.stringContaining("could not be backed up"),
		});
		expect(h.actions()).toEqual([]);
	});
});

describe("one run at a time, and what it is told", () => {
	test("a run that finds the lock held runs nothing; the lock is free again once a run ends", async () => {
		const h = fakeHost();
		await tick(h.host, { ...h.opts, dryRun: true });
		const held = holdFlock(join(h.f.dir, "auto-deploy.lock"), { waitMs: 0 });
		const calls = h.f.calls.length;
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "waiting", detail: "another deploy run holds the lock" });
		expect(h.f.calls.length).toBe(calls);
		held.release();
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "deployed" });
	});

	test("the origin's GitHub repository, from https and ssh addresses; any other host is none", () => {
		expect(githubRepo("https://github.com/acme/widget.git")).toBe("acme/widget");
		expect(githubRepo("git@github.com:acme/widget.git\n")).toBe("acme/widget");
		expect(githubRepo("https://github.com/acme/widget")).toBe("acme/widget");
		expect(githubRepo("https://gitlab.com/acme/widget.git")).toBeUndefined();
	});

	test("the defaults: this checkout, main, the daemon before the page, the configured page, five backups, ten seconds to settle", () => {
		const o = parseOpts(["--db", "/srv/state/chamberlain.db"], "/srv/app", () => "http://127.0.0.1:3790/api/queue");
		expect(o).toEqual({
			checkout: "/srv/app",
			branch: "main",
			units: [DAEMON, PAGE],
			page: "http://127.0.0.1:3790/api/queue",
			db: "/srv/state/chamberlain.db",
			keep: 5,
			settleMs: 10_000,
			dryRun: false,
		});
	});

	test("--keep below 1 or not whole, and --settle of 0 or not a number, are refused", () => {
		const page = () => "http://x/";
		for (const argv of [
			["--keep", "0"],
			["--keep", "1.5"],
			["--keep", "x"],
			["--settle", "0"],
			["--settle", "soon"],
		])
			expect(() => parseOpts(argv, "/srv/app", page), argv.join(" ")).toThrow();
		expect(parseOpts(["--keep", "1"], "/srv/app", page).keep).toBe(1);
	});
});
