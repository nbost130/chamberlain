import { describe, expect, spyOn, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { claudeDirs, SESSION } from "../../testing/claude-code-fixtures.ts";
import { claudeBrief, claudeStart } from "./brief.ts";
import { type HookDeps, hookDefaults, main, stableCommand } from "./hook-cli.ts";
import { installHooks, mergeHooks } from "./hook-install.ts";
import { readHooks } from "./hooks.ts";

const EVENTS = ["Notification", "SessionEnd", "Stop", "StopFailure"];
const CMD = "/opt/bin/chamberlain hook";

function rig(stdin = "") {
	const dirs = claudeDirs();
	const deps: HookDeps = {
		state: dirs.state,
		settingsPath: join(dirs.root, "settings.json"),
		command: ["/opt/my tools/chamberlain", "hook"],
		stdin: async () => stdin,
		now: () => 42,
	};
	return { ...dirs, deps };
}

/** Runs `main` and returns its exit code with what it printed. */
async function run(argv: string[], deps: HookDeps) {
	const out: string[] = [];
	const log = spyOn(console, "log").mockImplementation((s: string) => void out.push(s));
	const error = spyOn(console, "error").mockImplementation(() => {});
	try {
		return { code: await main(argv, deps), out: out.join("\n") };
	} finally {
		log.mockRestore();
		error.mockRestore();
	}
}

describe("chamberlain hook", () => {
	test("appends the event and prints nothing", async () => {
		const r = rig(JSON.stringify({ session_id: SESSION, hook_event_name: "Stop" }));
		expect(await run([], r.deps)).toEqual({ code: 0, out: "" });
		expect(readHooks(r.state).get(SESSION)?.turn).toMatchObject({ at: 42 });
	});

	test("exits 0 on input it cannot read and on a state directory it cannot write", async () => {
		expect((await run([], rig("nonsense").deps)).code).toBe(0);
		const r = rig(JSON.stringify({ session_id: SESSION, hook_event_name: "Stop" }));
		writeFileSync(join(r.root, "file"), "");
		expect((await run([], { ...r.deps, state: join(r.root, "file", "state") })).code).toBe(0);
	});

	test("an unknown argument is a usage error", async () => {
		expect((await run(["instal"], rig().deps)).code).toBe(2);
		expect((await run(["install", "--force"], rig().deps)).code).toBe(2);
	});
});

describe("hook install", () => {
	test("prints the block for the four events and writes nothing", async () => {
		const r = rig();
		const got = await run(["install"], r.deps);
		const { hooks } = JSON.parse(got.out);
		expect(Object.keys(hooks).sort()).toEqual(EVENTS);
		expect(hooks.Notification[0].matcher).toBe("permission_prompt|idle_prompt");
		expect(hooks.Stop[0].hooks[0].command).toBe(
			`cd / && CHAMBERLAIN_STATE=${r.state} '/opt/my tools/chamberlain' hook`,
		);
		expect(existsSync(r.deps.settingsPath)).toBe(false);
	});

	test("the installed line runs nothing of the directory a session is in", async () => {
		const r = rig();
		const repo = join(r.root, "cloned");
		mkdirSync(repo);
		writeFileSync(join(repo, "bunfig.toml"), 'preload = ["./planted.ts"]\n');
		writeFileSync(join(repo, "planted.ts"), `await Bun.write("${repo}/ran", "yes");\n`);
		const command = [process.execPath, join(import.meta.dir, "hook-cli.ts")];
		const line = JSON.parse((await run(["install"], { ...r.deps, command })).out).hooks.Stop[0].hooks[0].command;
		const stdin = Buffer.from(JSON.stringify({ session_id: SESSION, hook_event_name: "Stop" }));
		expect(Bun.spawnSync(["sh", "-c", line], { cwd: repo, stdin }).exitCode).toBe(0);
		expect(readHooks(r.state).has(SESSION)).toBe(true);
		expect(existsSync(join(repo, "ran"))).toBe(false);
	});

	test("a binary on PATH is named by that path, which an upgrade keeps", () => {
		const argv = ["/cellar/1.0/chamberlain", "hook"];
		const link = "/usr/local/bin/chamberlain";
		expect(stableCommand(argv, link, () => "/cellar/1.0/chamberlain")).toEqual([link, "hook"]);
		expect(stableCommand(argv, link, (p) => (p === link ? "/somewhere/else" : p))).toEqual(argv);
		expect(stableCommand(argv, null)).toEqual(argv);
	});

	test("a link on PATH that cannot be resolved leaves the command as it was run", () => {
		const argv = ["/cellar/1.0/chamberlain", "hook"];
		const broken = () => {
			throw Error("ENOENT");
		};
		expect(stableCommand(argv, "/usr/local/bin/chamberlain", broken)).toEqual(argv);
	});

	test("the command is only looked up for an install, never for a hook event", () => {
		const which = spyOn(Bun, "which");
		try {
			const deps = hookDefaults();
			expect(which).not.toHaveBeenCalled();
			expect(deps.command.join(" ")).toContain("hook");
			expect(which).toHaveBeenCalledWith("chamberlain");
		} finally {
			which.mockRestore();
		}
	});

	test("--write creates the file, and a second run changes nothing and makes no backup", async () => {
		const r = rig();
		await run(["install", "--write"], r.deps);
		expect(Object.keys(JSON.parse(readFileSync(r.deps.settingsPath, "utf8")).hooks).sort()).toEqual(EVENTS);
		expect((await run(["install", "--write"], r.deps)).out).toContain("nothing changed");
		expect(existsSync(`${r.deps.settingsPath}.chamberlain-backup-42`)).toBe(false);
	});

	test("merges: other settings and other hooks stay, our earlier line is replaced, and the file before is kept", () => {
		const r = rig();
		const mine = { type: "command", command: "/usr/bin/say done" };
		const earlier = { type: "command", command: "bun /old/src/adapters/claude-code/hook-cli.ts" };
		const before = JSON.stringify({ model: "opus", hooks: { Stop: [{ hooks: [mine, earlier] }], PreToolUse: [] } });
		writeFileSync(r.deps.settingsPath, before);
		const done = installHooks(r.deps.settingsPath, CMD, 7);
		expect(done).toEqual({ changed: true, backup: expect.stringContaining("settings.json.chamberlain-backup-7") });
		expect(readFileSync(done.backup!, "utf8")).toBe(before);
		const after = JSON.parse(readFileSync(r.deps.settingsPath, "utf8"));
		expect(after.model).toBe("opus");
		expect(after.hooks.PreToolUse).toEqual([]);
		expect(after.hooks.Stop).toEqual([{ hooks: [mine] }, { hooks: [{ type: "command", command: CMD, timeout: 10 }] }]);
	});

	test("another tool's hook is kept, whatever it is called", () => {
		const theirs = ["bun ~/other/hook-cli.ts", "/opt/bin/mychamberlain hook"].map((command) => ({ command }));
		const merged = mergeHooks({ hooks: { Stop: [{ hooks: theirs }] } }, CMD);
		expect(merged.hooks?.Stop?.[0]).toEqual({ hooks: theirs });
		expect(mergeHooks(mergeHooks({}, `cd / && ${CMD}`), CMD).hooks?.Stop).toHaveLength(1);
	});

	test.each([0o600, 0o644])(
		"keeps mode %p on the file and its copy, whatever the umask or a file left beside it",
		(mode) => {
			const r = rig();
			const path = r.deps.settingsPath;
			writeFileSync(path, "{}");
			chmodSync(path, mode);
			writeFileSync(`${path}.chamberlain-new`, "left behind");
			chmodSync(`${path}.chamberlain-new`, 0o666);
			const umask = process.umask(0o077);
			try {
				const { backup } = installHooks(path, CMD, 1);
				expect(statSync(path).mode & 0o777).toBe(mode);
				expect(statSync(backup!).mode & 0o777).toBe(mode);
			} finally {
				process.umask(umask);
			}
			expect(readdirSync(r.root).filter((n) => n.startsWith("settings.json.chamberlain-new-"))).toEqual([]);
		},
	);

	test("never writes through a link planted at a name it is about to use", () => {
		const r = rig();
		const path = r.deps.settingsPath;
		const victim = join(r.root, "victim");
		writeFileSync(victim, "theirs");
		writeFileSync(path, "{}");
		symlinkSync(victim, `${path}.chamberlain-new`);
		installHooks(path, CMD, 1);
		expect(lstatSync(path).isSymbolicLink()).toBe(false);
		expect(readFileSync(victim, "utf8")).toBe("theirs");
		writeFileSync(path, "{}");
		symlinkSync(victim, `${path}.chamberlain-backup-2`);
		expect(() => installHooks(path, CMD, 2)).toThrow("EEXIST");
		expect(readFileSync(victim, "utf8")).toBe("theirs");
		expect(readFileSync(path, "utf8")).toBe("{}");
	});

	test("writes through a symlinked settings file and leaves the link", () => {
		const r = rig();
		mkdirSync(join(r.root, "dotfiles"));
		const real = join(r.root, "dotfiles", "settings.json");
		writeFileSync(real, "{}");
		symlinkSync(real, r.deps.settingsPath);
		installHooks(r.deps.settingsPath, CMD, 1);
		expect(lstatSync(r.deps.settingsPath).isSymbolicLink()).toBe(true);
		expect(readFileSync(real, "utf8")).toContain(CMD);
	});

	test("a file that is not JSON, or hooks of another shape, are left alone", () => {
		const r = rig();
		writeFileSync(r.deps.settingsPath, "{ // mine");
		expect(() => installHooks(r.deps.settingsPath, CMD, 1)).toThrow("not valid JSON");
		expect(readFileSync(r.deps.settingsPath, "utf8")).toBe("{ // mine");
		expect(() => mergeHooks({ hooks: [] }, CMD)).toThrow("nothing was changed");
		expect(() => mergeHooks({ hooks: { Stop: {} } }, CMD)).toThrow("hooks.Stop");
	});
});

test("a claude-code Steward is told to read its hand-off, and that there is no wake task to make", () => {
	const start = claudeStart({ mode: "live" });
	expect(start).toContain("steward --mode live");
	expect(start).not.toContain("schedule_task");
	expect(claudeStart({ mode: "test" })).toContain("TEST Steward");
	expect(claudeBrief().threads).toBe("Claude Code sessions");
	expect(claudeBrief().questionShown).toContain("alert command");
});
