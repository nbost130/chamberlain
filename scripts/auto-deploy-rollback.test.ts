/**
 * The deployer's deploy, health check, rollback and recovery (#255): the documented order, a unit that falls over at any point rolled
 * back, the ledger restored only when a migration ran (read with every unit down), nothing deleted, and a run that died mid-deploy
 * recovered by the next one instead of leaving the units down. Against the stand-in host (src/testing/auto-deploy-fixtures.ts).
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DAEMON, fakeHost, NEW, OLD, PAGE } from "../src/testing/auto-deploy-fixtures.ts";
import { type Outcome, tick } from "./auto-deploy.ts";
import { migrationVersion, readState, writeState } from "./deploy-lib.ts";

type H = ReturnType<typeof fakeHost>;
const aside = (h: H) => readdirSync(h.f.dir).find((x) => x.startsWith("failed-deploy-"));

describe("a green, fast-forward commit", () => {
	test("deploys in the documented order, the ledger backed up first: page and daemon stopped, the daemon started first, then the page", async () => {
		const h = fakeHost();
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "deployed", alert: false });
		expect(h.actions()).toEqual([
			`systemctl --user stop ${PAGE}`,
			`systemctl --user stop ${DAEMON}`,
			`git checkout -q --detach ${NEW}`,
			`systemctl --user start ${DAEMON}`,
			`systemctl --user start ${PAGE}`,
		]);
		expect(readState(h.opts)).toEqual({ deployed: NEW, refused: {} });
		expect(readdirSync(join(h.f.dir, "backup-pre-deploy"))).toEqual([`2026-12-27T12-00-00-000Z-${NEW.slice(0, 7)}.db`]);
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "noop" });
	});

	test("a changed lockfile installs between the checkout and the starts", async () => {
		const h = fakeHost();
		h.f.lockChanged = true;
		await tick(h.host, h.opts);
		expect(h.actions().slice(2, 4)).toEqual([`git checkout -q --detach ${NEW}`, "bun install --frozen-lockfile"]);
	});

	test("the newest backups are kept, and with --keep 1 the one just taken always stays", async () => {
		for (const keep of [2, 1]) {
			const h = fakeHost();
			const dir = join(h.f.dir, "backup-pre-deploy");
			await tick(h.host, { ...h.opts, keep });
			for (const old of ["2026-01-01-x.db", "2026-02-01-x.db"]) writeFileSync(join(dir, old), "");
			h.f.upstream = "c".repeat(40);
			await tick(h.host, { ...h.opts, keep });
			expect(readdirSync(dir), String(keep)).toHaveLength(keep);
			expect(readdirSync(dir), String(keep)).toContain(`2026-12-27T12-00-00-000Z-ccccccc.db`);
		}
	});
});

describe("an unhealthy deploy rolls back, and the commit is never tried again", () => {
	test("the page not coming up: the old commit back in the same order, the ledger untouched, the next tick quiet", async () => {
		const h = fakeHost();
		h.f.unitAt = (unit, sha) => ({ active: unit === PAGE && sha === NEW ? "failed" : "active", restarts: 0 });
		expect(await tick(h.host, h.opts)).toMatchObject({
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
		expect(aside(h)).toBeUndefined();
		const calls = h.f.calls.length;
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "refused", alert: false });
		expect(h.f.calls.slice(calls).some((c) => c.includes("checkout") || c.includes(" start "))).toBe(false);
	});

	test("a restart while settling, a unit falling over while the page settles, an unreadable restart count, or a page answering 5xx or nothing: rolled back; a 401 is serving", async () => {
		const cases: [string, (h: H) => void, Outcome["kind"], string?][] = [
			[
				"restart",
				(h) => (h.f.unitAt = (u, s) => ({ active: "active", restarts: u === DAEMON && s === NEW ? 1 : 0 })),
				"rolled-back",
			],
			["falls over after the probe", (h) => h.f.failAfterProbe.add(DAEMON), "failed", "after the page came up"],
			["unreadable count", (h) => (h.f.restartsUnreadable = true), "failed", "restart count cannot be read"],
			["502", (h) => (h.f.pageAt = (s) => (s === NEW ? 502 : 401)), "rolled-back"],
			["nothing", (h) => (h.f.pageAt = (s) => (s === NEW ? 0 : 401)), "rolled-back"],
			["401", (h) => (h.f.pageAt = () => 401), "deployed"],
		];
		for (const [name, set, kind, why] of cases) {
			const h = fakeHost();
			set(h);
			const out = await tick(h.host, h.opts);
			expect(out.kind, `${name}: ${out.detail}`).toBe(kind);
			if (kind !== "deployed") expect(out.detail, name).toContain(`${NEW} was unhealthy`);
			if (why) expect(out.detail, name).toContain(why);
		}
	});

	test("a migration ran: with every unit down, the ledger is restored from the backup and the migrated file kept aside", async () => {
		const h = fakeHost();
		h.f.migrateTo[NEW] = 2;
		h.f.pageAt = (s) => (s === NEW ? 502 : 401);
		expect(await tick(h.host, h.opts)).toMatchObject({
			kind: "rolled-back",
			detail: expect.stringContaining("the ledger was restored"),
		});
		expect(migrationVersion(h.opts.db)).toBe(1);
		expect(migrationVersion(join(h.f.dir, aside(h)!, "chamberlain.db"))).toBe(2);
	});

	test("a migration committed while the daemon was stopping is seen: the version is read only once every unit is down", async () => {
		const h = fakeHost();
		h.f.pageAt = (s) => (s === NEW ? 502 : 401);
		h.f.migrateOnStopTo = 2;
		expect(await tick(h.host, h.opts)).toMatchObject({
			kind: "rolled-back",
			detail: expect.stringContaining("the ledger was restored"),
		});
		expect(migrationVersion(h.opts.db)).toBe(1);
	});

	test("a unit that will not stop: nothing is checked out or restored, the units are started again on the old commit, and it alerts", async () => {
		const h = fakeHost();
		h.f.stopFails.add(DAEMON);
		h.up.add(DAEMON);
		h.up.add(PAGE);
		expect(await tick(h.host, h.opts)).toMatchObject({
			kind: "failed",
			alert: true,
			detail: expect.stringContaining(`${DAEMON} did not stop`),
		});
		expect(h.f.head).toBe(OLD);
		expect(h.actions().some((c) => c.includes("checkout"))).toBe(false);
		expect([...h.up].sort()).toEqual([DAEMON, PAGE].sort());
	});

	test("a unit that says it stopped but is still running counts as not stopped: nothing is checked out", async () => {
		const h = fakeHost();
		h.f.stopIgnored.add(DAEMON);
		h.up.add(DAEMON);
		expect(await tick(h.host, h.opts)).toMatchObject({
			kind: "failed",
			detail: expect.stringContaining(`${DAEMON} is active after it was stopped`),
		});
		expect(h.f.head).toBe(OLD);
		expect(h.actions().some((c) => c.includes("checkout"))).toBe(false);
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

describe("a run that died mid-deploy is recovered by the next", () => {
	test("the deploy is written down before any unit stops: a run killed mid-start leaves it, and the next run finishes it", async () => {
		const h = fakeHost();
		h.f.dieOn = `start ${DAEMON}`;
		await expect(tick(h.host, h.opts)).rejects.toThrow("the run died");
		expect(readState(h.opts).attempt).toMatchObject({ from: OLD, to: NEW, migrationBefore: 1 });
		expect(h.up.size).toBe(0);
		h.f.dieOn = undefined;
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "deployed", alert: false });
		expect(h.f.head).toBe(NEW);
		expect(readState(h.opts)).toEqual({ deployed: NEW, refused: {} });
	});

	const interrupted = (h: H, head: string) => {
		writeState(h.opts, { refused: {}, attempt: { from: OLD, to: NEW, migrationBefore: 1, install: false } });
		h.f.head = head;
		h.f.tracking = NEW;
	};

	test("it died after the checkout with the units down: the next tick starts them, and keeps the deploy if it is healthy", async () => {
		const h = fakeHost();
		interrupted(h, NEW);
		expect(await tick(h.host, h.opts)).toMatchObject({ kind: "deployed", alert: false });
		expect([...h.up].sort()).toEqual([DAEMON, PAGE].sort());
		expect(readState(h.opts)).toEqual({ deployed: NEW, refused: {} });
	});

	test("unhealthy there, or it died before the checkout moved: rolled back with the units up, refused once", async () => {
		for (const head of [NEW, OLD]) {
			const h = fakeHost();
			interrupted(h, head);
			h.f.pageAt = (s) => (s === NEW ? 502 : 401);
			expect(await tick(h.host, h.opts), head).toMatchObject({ kind: "rolled-back", alert: true });
			expect(h.f.head).toBe(OLD);
			expect([...h.up].sort()).toEqual([DAEMON, PAGE].sort());
			expect(await tick(h.host, h.opts)).toMatchObject({ kind: "refused", alert: false });
			expect(readState(h.opts).attempt).toBeUndefined();
		}
	});
});
