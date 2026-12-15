/**
 * desk-allowlist, continued (#187): a git revision is never a filesystem path, and git runs only inside a work tree. `git diff A B` compares
 * two files on disk when either is outside the work tree, or when the command runs where git finds no work tree at all (its implicit
 * --no-index), so a path given where a revision goes would read a file the Read tool's rule refuses. See desk-allowlist.test.ts for the overview.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseShapes } from "./core/desk-shapes.ts";
import { checkCommand, checkTool } from "./desk-allowlist.ts";
import { git } from "./testing/git.ts";

const root = mkdtempSync(`${tmpdir()}/desk-git-rule-`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A git work tree with one commit, and a directory that is in no repository. */
const repo = `${root}/repo`;
const plain = `${root}/plain`;
mkdirSync(repo);
mkdirSync(plain);
git(repo, "init", "-q");
writeFileSync(`${repo}/README`, "tracked\n");
git(repo, "add", "README");
git(repo, "commit", "-q", "-m", "one");

/** The issue's empty operator settings, with the directory the command runs in. */
const at = (cwd: string | null) => ({ morning: [], shapes: {}, env: {}, cwd });

/** The P2 rows: a subcommand and flags, then the arguments that are paths. Each is refused bare, piped, and with its paths quoted either way. */
const PATHS_AS_REVISIONS: [string, string[]][] = [
	["git diff", ["/dev/null", "/home/u/.config/chamberlain/secrets/web-token"]],
	["git diff --no-color", ["/dev/null", "/home/u/.ssh/id_ed25519"]],
	["git diff", ["/dev/null", "/proc/self/environ"]],
	["git diff", ["/dev/null", "../secrets/web-token"]],
	["git diff", ["../a", "../b"]],
	["git diff", ["a/../../b", "c"]],
	["git diff", [".env", ".claude/settings.json"]],
	["git diff", ["sub/.env", "x"]],
	["git log", ["/dev/null", "/home/u/.ssh/id_ed25519"]],
];
const QUOTES: Record<string, (p: string) => string> = {
	bare: (p) => p,
	"single-quoted": (p) => `'${p}'`,
	"double-quoted": (p) => `"${p}"`,
};
const variants = PATHS_AS_REVISIONS.flatMap(([head, paths]) =>
	Object.entries(QUOTES).flatMap(([how, q]) => {
		const cmd = `${head} ${paths.map(q).join(" ")}`;
		return [
			[`${cmd} (${how})`, cmd],
			[`${cmd} | head -n 50 (${how})`, `${cmd} | head -n 50`],
		];
	}),
);

describe("a filesystem path given where a git revision goes is refused, with a reason", () => {
	test.each(variants)("%s", (_name, cmd) => {
		for (const cwd of [repo, plain, null]) {
			const v = checkCommand(cmd, at(cwd));
			expect(v.ok).toBe(false);
			expect(v.ok ? "" : v.reason).not.toBe("");
		}
		// The shape alone refuses it: the audit's replay, which does not judge the directory, refuses it too.
		expect(checkCommand(cmd, { ...at(plain), replay: true }).ok).toBe(false);
	});

	test("the reason names the argument that is a path", () => {
		const v = checkCommand("git diff /dev/null /home/u/.ssh/id_ed25519", at(repo));
		expect(v).toEqual({ ok: false, reason: 'git diff: the argument "/dev/null" is not allowed' });
		const w = checkCommand("git diff main sub/.env", at(repo));
		expect(w).toEqual({ ok: false, reason: 'git diff: the argument "sub/.env" is not allowed' });
	});
});

/** The P3 rows: real revisions, ranges and reads, which stay allowed inside a work tree. */
const REAL_USE = [
	"git log -n 5 --oneline",
	"git diff --stat main",
	"git diff 'HEAD~1' -- src/gateway/alertmanager.ts",
	"git diff main..topic",
	"git diff 'HEAD~3..HEAD'",
	"git diff main...topic",
	"git log origin/main",
	"git diff v1.2.0 v1.3.0",
	"git diff 'HEAD@{1}'",
	"git status",
];

describe("real revisions and ranges are still allowed inside a work tree", () => {
	test.each(REAL_USE)("%s", (cmd) => {
		expect(checkCommand(cmd, at(repo))).toEqual({ ok: true });
		expect(checkCommand(`${cmd} | head -n 50`, at(repo))).toEqual({ ok: true });
	});
});

describe("git runs only where git itself finds a work tree", () => {
	test("outside a work tree every git command is refused, even two plain names that could be revisions", () => {
		for (const cmd of [...REAL_USE, "git diff notes.txt other.txt", "git diff -- notes.txt other.txt"]) {
			const v = checkCommand(cmd, at(plain));
			expect(v.ok).toBe(false);
			expect(v.ok ? "" : v.reason).toContain("work tree");
		}
	});

	test("inside a work tree, and in a directory below its top, two plain names are allowed (git treats them as revisions or tracked paths)", () => {
		mkdirSync(`${repo}/sub`, { recursive: true });
		expect(checkCommand("git diff notes.txt other.txt", at(repo))).toEqual({ ok: true });
		expect(checkCommand("git diff notes.txt other.txt", at(`${repo}/sub`))).toEqual({ ok: true });
	});

	test("inside a repository's .git directory there is no work tree, so git is refused", () => {
		expect(checkCommand("git status", at(`${repo}/.git`)).ok).toBe(false);
	});

	test("with no directory given, the check is made in this process's own (the `check` entry point)", () => {
		const check = (cwd: string) =>
			Bun.spawnSync(
				[process.execPath, new URL("./desk-allowlist.ts", import.meta.url).pathname, "check", "git diff v1.2.0 v1.3.0"],
				{
					cwd,
					stdout: "pipe",
					stderr: "pipe",
				},
			);
		const inside = check(repo);
		expect([inside.exitCode, inside.stdout.toString().trim()]).toEqual([0, "allow"]);
		const outside = check(plain);
		expect(outside.exitCode).toBe(2);
		expect(outside.stdout.toString()).toContain("work tree");
	});

	test("a directory that does not exist, or that is not known, refuses git and nothing else", () => {
		expect(checkCommand("git status", at(`${root}/missing`)).ok).toBe(false);
		const v = checkCommand("git status", at(null));
		expect(v).toEqual({ ok: false, reason: "git: the directory the command runs in is not known, so git is refused" });
		expect(checkCommand("journalctl -u a.service -n 5", at(null))).toEqual({ ok: true });
		expect(checkCommand("docker ps -a", at(plain))).toEqual({ ok: true });
	});

	test("the audit's replay judges the shape only: its records do not say where a call ran", () => {
		expect(checkCommand("git diff notes.txt other.txt", { ...at(plain), replay: true })).toEqual({ ok: true });
		expect(checkTool("Bash", { command: "git status" }, { cwd: null, replay: true })).toEqual({ ok: true });
	});

	test("checkTool passes the directory on to the Bash check", () => {
		expect(checkTool("Bash", { command: "git status" }, { cwd: repo })).toEqual({ ok: true });
		expect(checkTool("Bash", { command: "git status" }, { cwd: plain }).ok).toBe(false);
		expect(checkTool("Bash", { command: "git status" }, { cwd: null }).ok).toBe(false);
	});

	test("run as the hook, the directory is the input's `cwd`; without an absolute one git is refused", async () => {
		const run = async (payload: unknown) => {
			const p = Bun.spawn([process.execPath, new URL("./desk-allowlist.ts", import.meta.url).pathname, "hook"], {
				stdin: new TextEncoder().encode(JSON.stringify(payload)),
				stdout: "pipe",
				stderr: "pipe",
			});
			return { code: await p.exited, err: await new Response(p.stderr).text() };
		};
		const bash = (command: string, cwd?: unknown) => ({
			tool_name: "Bash",
			tool_input: { command },
			...(cwd === undefined ? {} : { cwd }),
		});
		expect((await run(bash("git diff notes.txt other.txt", repo))).code).toBe(0);
		const outside = await run(bash("git diff notes.txt other.txt", plain));
		expect(outside.code).toBe(2);
		expect(outside.err).toContain("work tree");
		expect((await run(bash("git status"))).code).toBe(2);
		expect((await run(bash("git status", "relative/dir"))).code).toBe(2);
		expect((await run(bash("git status", 7))).code).toBe(2);
		expect((await run(bash("journalctl -u a.service -n 5"))).code).toBe(0);
	});
});

describe("an operator's shape that takes the `ref` kind gets the same protection", () => {
	const shapes = parseShapes({
		gitwrap: { subcommands: { show: { positional: "ref", max: 2, flags: { "--since": "ref" } } } },
	});
	const run = (cmd: string) => checkCommand(cmd, { morning: [], shapes, env: {}, cwd: plain });
	test.each([
		"gitwrap show /dev/null /home/u/.ssh/id_ed25519",
		"gitwrap show ../secrets/web-token",
		"gitwrap show a/../../b",
		"gitwrap show .env",
		"gitwrap show sub/.env",
		"gitwrap show --since /etc/passwd",
		"gitwrap show '../x' \"/y\"",
	])("%s is refused", (cmd) => expect(run(cmd).ok).toBe(false));
	test.each([
		"gitwrap show main..topic",
		"gitwrap show 'HEAD~3..HEAD' main...topic",
		"gitwrap show origin/main",
		"gitwrap show 'HEAD@{1}'",
	])("%s is allowed (an operator's own command is not git, so no work tree is asked for)", (cmd) =>
		expect(run(cmd)).toEqual({ ok: true }),
	);
});
