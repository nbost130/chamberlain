import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { memStore } from "../../testing/store.ts";
import { REPO } from "../config/config.ts";
import { loopsCommand } from "../steward/fresh-context.ts";
import { closeLoop, hasLoopsCutover, LOOPS, loopPrRef, loopsOpen, parseLoopKey, setLoop } from "./loops.ts";
import { runLoops } from "./loops-cli.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("canonical loop keys", () => {
	test("accepts pr:, rollup:, and followup: keys and extracts PR refs only for PR/rollup", () => {
		expect(parseLoopKey("pr:example-org/app#162")).toEqual({
			kind: "pr",
			key: "pr:example-org/app#162",
			pr: "example-org/app#162",
		});
		expect(parseLoopKey("rollup:example-org/app#165")).toEqual({
			kind: "rollup",
			key: "rollup:example-org/app#165",
			pr: "example-org/app#165",
		});
		expect(parseLoopKey("followup:check-nightly-sweep")).toEqual({
			kind: "followup",
			key: "followup:check-nightly-sweep",
		});
		expect(loopPrRef("pr:o/r#7")).toBe("o/r#7");
		expect(loopPrRef("rollup:o/r#8")).toBe("o/r#8");
		expect(loopPrRef("followup:o/r#9")).toBeUndefined();
	});

	test("rejects malformed keys, credential-shaped keys, bad PR refs, unknown prefixes, and surrounding whitespace", () => {
		const pageKey = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE";
		for (const bad of [
			"",
			"pr:o/r#0",
			"pr:o/r#1?x=1",
			"pr:bad",
			"rollup:bad#1",
			"followup:",
			"followup:has space",
			`followup:ghp_${"a1b2c3d4e5".repeat(4)}`,
			`followup:${pageKey}`,
			"watch:o/r#1",
			" pr:o/r#1",
			"pr:o/r#1 ",
		]) {
			expect(parseLoopKey(bad)).toBeUndefined();
		}
	});
});

describe("loops store operations", () => {
	test("setLoop creates, updates (preserving rounds/owner when omitted), and reopens with a new occurrence", () => {
		const store = memStore();
		const t1 = new Date("2026-12-07T10:00:00.000Z");
		const created = setLoop(store, { key: "pr:o/r#42", summary: "lint fix", rounds: 1 }, t1);
		expect(created.action).toBe("created");
		expect(created.loop).toMatchObject({
			key: "pr:o/r#42",
			kind: "pr",
			pr: "o/r#42",
			owner: "Steward",
			summary: "lint fix",
			rounds: 1,
			occurrence: 1,
		});
		expect(store.items.get(LOOPS, "pr:o/r#42")).toMatchObject({
			mode: "silenced",
			subject: { kind: "pr", id: "o/r#42" },
		});

		const t2 = new Date("2026-12-07T10:05:00.000Z");
		const updated = setLoop(store, { key: "pr:o/r#42", summary: "waiting on CI" }, t2);
		expect(updated.action).toBe("updated");
		expect(updated.loop).toMatchObject({
			summary: "waiting on CI",
			rounds: 1,
			occurrence: 1,
			firstSeen: t1.getTime(),
			lastSeen: t2.getTime(),
		});

		const t3 = new Date("2026-12-07T10:10:00.000Z");
		setLoop(store, { key: "pr:o/r#42", summary: "second review fix", rounds: 2 }, t3);
		const retry = setLoop(store, { key: "pr:o/r#42", summary: "second review fix", rounds: 2 }, t3);
		expect(retry.loop.rounds).toBe(2);

		const closed = closeLoop(store, "pr:o/r#42", "merged", new Date("2026-12-07T10:15:00.000Z"));
		expect(closed?.key).toBe("pr:o/r#42");
		expect(loopsOpen(store)).toEqual([]);
		expect(closeLoop(store, "pr:o/r#42", "again")).toBeUndefined();

		const t4 = new Date("2026-12-07T10:20:00.000Z");
		const reopened = setLoop(store, { key: "pr:o/r#42", summary: "post-revert fix" }, t4);
		expect(reopened.action).toBe("reopened");
		expect(reopened.loop.occurrence).toBe(2);
		expect(reopened.loop.rounds).toBeUndefined();
		expect(reopened.loop.firstSeen).toBe(t4.getTime());
	});

	test("refuses secrets (including page keys and credential-shaped keys without echoing), multiline, oversized, and invalid rounds", () => {
		const store = memStore();
		const pageKey = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE";
		const ghTok = `ghp_${"a1b2c3d4e5".repeat(4)}`;
		for (const secret of [
			`token ${ghTok}`,
			"Authorization: Bearer abcdefghijklmnop",
			`key sk-${"Z9y8x7w6".repeat(3)}`,
			`-----BEGIN ${"OPENSSH"} PRIVATE KEY-----`,
			`slack xox${"b"}-${"1234567890"}-${"abcdefghij"}`,
			`aws AK${"IA"}${"ABCDEFGHIJKLMNOP"}`,
			`https://${"user"}:${"pa55word"}@example.com/repo`,
			`page key ${pageKey}`,
		]) {
			expect(() => setLoop(store, { key: "followup:s", summary: secret })).toThrow(/credential-shaped/);
		}
		for (const badKey of [`followup:${ghTok}`, `followup:${pageKey}`, `bad_${ghTok}`]) {
			const r = runLoops(store, ["set", badKey, "summary"]);
			expect(r.exit).toBe(2);
			expect(r.err).not.toContain(ghTok);
			expect(r.err).not.toContain(pageKey);
		}
		expect(() => setLoop(store, { key: "followup:a", summary: "line1\nline2" })).toThrow(/single line/);
		expect(() => setLoop(store, { key: "followup:a", summary: "x".repeat(241) })).toThrow(/at most 240/);
		expect(() => setLoop(store, { key: "pr:o/r#1", summary: "ok", rounds: -1 })).toThrow(/non-negative integer/);
		setLoop(store, { key: "followup:ok", summary: "clean summary" });
		expect(() => closeLoop(store, "followup:ok", `Bearer ${"secrettoken12345"}`)).toThrow(/credential-shaped/);
	});

	test("cutover distinguishes migrated loops from explicit --empty acknowledgment", () => {
		const store = memStore();
		expect(hasLoopsCutover(store)).toBe(false);
		expect(runLoops(store, ["cutover"]).exit).toBe(2);
		expect(hasLoopsCutover(store)).toBe(false);
		expect(runLoops(store, ["cutover", "--empty"])).toEqual({
			exit: 0,
			out: "cutover recorded (empty ledger acknowledged)",
		});
		expect(hasLoopsCutover(store)).toBe(true);

		const store2 = memStore();
		setLoop(store2, { key: "pr:o/r#1", summary: "migrated loop" });
		expect(hasLoopsCutover(store2)).toBe(false);
		expect(runLoops(store2, ["cutover", "--empty"]).exit).toBe(2);
		expect(runLoops(store2, ["cutover"])).toEqual({ exit: 0, out: "cutover recorded (1 open loop)" });
		expect(hasLoopsCutover(store2)).toBe(true);
	});
});

describe("loops CLI", () => {
	test("runLoops handles list, set (including 3-round warning), close, --json, and errors", () => {
		const store = memStore();
		const now = new Date("2026-12-07T14:22:00.000Z");
		expect(runLoops(store, ["list"], now)).toEqual({ exit: 0, out: "none" });
		expect(runLoops(store, ["list", "--json"], now)).toEqual({ exit: 0, out: "[]" });

		expect(runLoops(store, ["set", "pr:o/r#10", "fix lint", "--rounds", "2"], now)).toEqual({
			exit: 0,
			out: "pr:o/r#10 (created) rounds=2",
		});
		expect(runLoops(store, ["set", "pr:o/r#10", "third attempt", "--rounds", "3", "--owner", "Worker"], now)).toEqual({
			exit: 0,
			out: "pr:o/r#10 (updated) rounds=3 (at 3-round stop limit)",
		});
		const listed = runLoops(store, ["list"], now);
		expect(listed.exit).toBe(0);
		expect(listed.out).toBe("pr:o/r#10 | rounds=3 | owner=Worker | third attempt (updated 2026-12-07T14:22Z)");
		const asJson = JSON.parse(runLoops(store, ["list", "--json"], now).out as string);
		expect(asJson).toHaveLength(1);
		expect(asJson[0]).toMatchObject({ key: "pr:o/r#10", rounds: 3, owner: "Worker", summary: "third attempt" });

		expect(runLoops(store, ["close", "pr:o/r#10", "held for operator"], now)).toEqual({
			exit: 0,
			out: "closed pr:o/r#10",
		});
		expect(runLoops(store, ["close", "pr:o/r#10"], now)).toEqual({ exit: 0, out: "no open loop pr:o/r#10" });
		expect(runLoops(store, ["set", "bad-key", "x"], now).exit).toBe(2);
		expect(runLoops(store, ["nope"], now).exit).toBe(2);
	});

	test("rendered state-bound command writes to the daemon's non-default state dir instead of the shell default", () => {
		const dir = mkdtempSync(`${tmpdir()}/chamberlain-loops-cli-`);
		dirs.push(dir);
		const conf = `${dir}/conf`;
		const defaultState = `${dir}/default-state`;
		const daemonState = `${dir}/daemon-state`;
		for (const d of [conf, defaultState, daemonState]) mkdirSync(d, { mode: 0o700 });
		const { XDG_STATE_HOME: _s, XDG_CONFIG_HOME: _c, CHAMBERLAIN_STATE: _a, ...rest } = process.env;
		const env = { ...rest, HOME: dir, CHAMBERLAIN_CONF: conf, CHAMBERLAIN_STATE: defaultState };

		const cmd = loopsCommand(daemonState);
		const write = spawnSync("/bin/sh", ["-c", `${cmd} set rollup:o/r#5 "waiting on #4"`], { env, encoding: "utf8" });
		expect(write.status).toBe(0);
		expect(write.stdout.trim()).toBe("rollup:o/r#5 (created)");

		// Daemon's DB sees the loop; the shell's default DB stays empty.
		const daemonList = spawnSync("/bin/sh", ["-c", `${cmd} list`], { env, encoding: "utf8" });
		expect(daemonList.stdout.trim()).toContain("rollup:o/r#5 | owner=Steward | waiting on #4");
		const defaultList = spawnSync(process.execPath, [`${REPO}/src/core/ops/loops-cli.ts`, "list"], {
			env,
			encoding: "utf8",
		});
		expect(defaultList.stdout.trim()).toBe("none");
	});
});
