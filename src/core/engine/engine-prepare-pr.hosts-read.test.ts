/** #157, #150: reading other hosts for parked runs: failures, malformed runs, and what is sent over ssh. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addRun, down, harness, PR, START } from "../../testing/prepare-pr-hosts.ts";
import { exec } from "../sweep/sweep.ts";

const KEY = "prepare-pr:RUN1:review:awaiting_approval:abc12345";

describe("a host that cannot be read", () => {
	const two = [
		{ name: "alpha", mode: "live" },
		{ name: "beta", mode: "live" },
	];

	test("is told once an outage, keeps its items, and leaves the other host alone", async () => {
		const h = harness(two);
		addRun(h.db("alpha"), { id: "RUN1" });
		await h.ticks(16);
		h.broken.set("ada@alpha", down);
		addRun(h.db("beta"), { id: "RUN2", since: START / 1000 + 16 * 60 });
		expect(await h.ticks()).toBe(1);
		expect(h.wakes.at(-1)).toContain("could not check alpha");
		expect(await h.ticks(30)).toBe(1);
		expect(h.wakes.at(-1)).toContain("RUN2");
		expect(h.item(KEY)?.status).toBe("triggered");
		h.broken.clear();
		expect(await h.ticks()).toBe(0); // back, and the park it already told is not news
		h.broken.set("ada@alpha", down);
		expect(await h.ticks(5)).toBe(1);
	});

	test.each([
		["an empty answer", { name: "alpha", mode: "live" }, async () => "", "no repo at"],
		[
			"a path it does not know",
			{ name: "alpha", mode: "live", repos: [{ name: "x", path: "/no/such" }] },
			undefined,
			"no repo at",
		],
	])("%s is not a clear one", async (_name, host, answer, why) => {
		const h = harness([host]);
		if (answer) h.broken.set(`ada@${host.name}`, answer);
		expect(await h.ticks(3)).toBe(1);
		expect(h.wakes[0]).toContain(`could not check ${host.name}`);
		expect(h.wakes[0]).toContain(why);
	});

	test("a host that hangs holds up neither this host's check nor a second read", async () => {
		const h = harness();
		h.localRuns.push("LOCAL1");
		let answer = (_: string) => {};
		h.broken.set("ada@alpha", () => new Promise((resolve) => (answer = resolve)));
		const hung = h.ticks();
		await Bun.sleep(5);
		expect(h.wakes).toHaveLength(1);
		expect(h.wakes[0]).toContain("LOCAL1");
		const next = h.ticks();
		await Bun.sleep(5);
		expect(h.calls).toHaveLength(1);
		answer("");
		await Promise.all([hung, next]);
	});
});

describe("a run that cannot be read", () => {
	test.each([
		["no commit", "UPDATE runs SET head_sha = NULL WHERE id = 'BAD'"],
		["no gate", "UPDATE step_results SET status = 'pending' WHERE run_id = 'BAD'"],
		["a time that is not one", "UPDATE runs SET awaiting_agent_since = 'soon' WHERE id = 'BAD'"],
	])("%s: reported by itself, and the others are still told", async (_name, damage) => {
		const h = harness();
		for (const id of ["RUN1", "BAD", "RUN2"]) addRun(h.db(), { id });
		h.db().run(damage);
		expect(await h.ticks(16)).toBe(1);
		for (const id of ["RUN1", "RUN2", "BAD may be parked, but its record could not be read"])
			expect(h.wakes[0]).toContain(id);
	});

	test("one that changed in the last 15 minutes may be between two writes, however old its park, and waits", async () => {
		const h = harness();
		addRun(h.db(), { id: "BAD" });
		h.db().run("UPDATE runs SET head_sha = NULL, updated_at = updated_at + 1200"); // 20 minutes into the park
		expect(await h.ticks(35)).toBe(0);
		expect(await h.ticks()).toBe(1);
	});

	test("a line that is not JSON does not hide the rest", async () => {
		const h = harness();
		const run = { repo: 0, id: "RUN1", branch: "b", head: "abc12345", since: "1", step: "test", status: "fix_review" };
		h.broken.set("ada@alpha", async () => `{"repo":0,"known":1}\n{"repo":0,"id":\n${JSON.stringify(run)}\n`);
		expect(await h.ticks()).toBe(1);
		expect(h.wakes[0]).toContain("RUN1");
		expect(h.wakes[0]).toContain("runId unknown");
	});
});

describe("the read itself", () => {
	test("is ssh in batch mode with a short deadline, sqlite3 read-only, and nothing but SELECT", async () => {
		const h = harness();
		addRun(h.db(), { id: "RUN1", ciCall: true });
		await h.ticks(200);
		expect(h.calls.length).toBeGreaterThan(100);
		for (const c of h.calls) {
			expect(c.cmd).toBe("/usr/bin/ssh");
			expect(c.args.slice(0, -2)).toEqual(["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--"]);
			expect(c.args.at(-1)).toMatch(/^sqlite3 .*-readonly ~\/'\.no-mistakes\/state\.sqlite'$/);
			expect(c.ms).toBeLessThanOrEqual(15_000);
			for (const s of c.sql.split(/;\n/).filter((x) => x.trim())) expect(s).toMatch(/^SELECT /);
		}
	});

	test("a quote in a repository path stays inside its SQL string", async () => {
		const path = "/srv/it's; mine";
		const h = harness([{ name: "alpha", mode: "live", repos: [{ name: "my-repo", path }] }]);
		h.db().run("UPDATE repos SET working_path = ? WHERE id = 'r1'", [path]);
		addRun(h.db(), { id: "RUN1" });
		await h.ticks(16);
		expect(h.wakes).toHaveLength(1);
		expect(h.wakes[0]).toContain("RUN1");
	});

	test.skipIf(!Bun.which("sqlite3"))("works in a real shell and sqlite3, which refuses a write", async () => {
		const h = harness();
		addRun(h.db(), { id: "RUN1", ciCall: true });
		await h.ticks();
		const { args, sql } = h.calls[0]!;
		const home = mkdtempSync(join(tmpdir(), "prep-pr-home-"));
		mkdirSync(join(home, ".no-mistakes"));
		writeFileSync(join(home, ".no-mistakes", "state.sqlite"), h.db().serialize());
		const remote = (input: string) => exec("/usr/bin/env", [`HOME=${home}`, "/bin/sh", "-c", args.at(-1)!], input);
		const rows = (await remote(sql)).trim().split("\n");
		expect(rows.map((r) => JSON.parse(r))).toMatchObject([
			{ repo: 0, known: 1 },
			{ repo: 0, id: "RUN1", pr: PR, since: String(START / 1000), step: "review", reopened: 1 },
		]);
		await expect(remote("DELETE FROM runs;")).rejects.toThrow("readonly");
	});
});

test("this host's items and keys are the same with other hosts configured", async () => {
	const h = harness();
	h.localRuns.push("RUN1");
	addRun(h.db(), { id: "RUN1" });
	await h.ticks(16);
	const local = h.store.items.get("check:prepare-pr-other", KEY);
	expect(local?.payload.text).toBe(
		"my-repo branch feat/x runId RUN1 head abc12345 parked at review awaiting_approval for 1200s",
	);
	expect(local?.notificationCount).toBe(2); // its own 15-minute repeat, untouched
	expect(h.item(KEY)?.notificationCount).toBe(1);
});
