/**
 * #187 against real git, not against the allowlist's own patterns: no command the allowlist accepts makes git print a file it must not read.
 *
 * A temp directory holds a work tree, files outside it, and a directory that is in no repository. Every file git must not print holds one
 * fake canary string: the files outside the work tree, the untracked files inside it, and every file in the plain directory (named so that
 * some of them look like revisions). A corpus of commands (the issue's rows, quoted and piped, and every two-argument `git diff` and
 * `git log` built from absolute, climbing, dot-leading, symlinked and plain relative names) is checked in each directory. Each command the
 * allowlist accepts there is run through real git in that directory, and the canary must not appear in what git prints.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { checkCommand } from "./desk-allowlist.ts";
import { tokenize } from "./desk-tokenize.ts";
import { git, tryGit } from "./testing/git.ts";

const CANARY = "FAKE-CANARY-not-a-real-secret-187";
const hasGit = Bun.which("git") !== null;
if (!hasGit) console.warn("desk-allowlist.git-canary: git is not on PATH, so the real-git check is skipped");

describe.skipIf(!hasGit)("no command the allowlist accepts makes real git print a file it must not read", () => {
	const root = mkdtempSync(`${tmpdir()}/desk-git-canary-`);
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	const wt = `${root}/wt`;
	const outside = `${root}/outside`;
	const plain = `${root}/plain`;
	// Each file's text differs, so a diff of any two of them prints the canary.
	const secret = (path: string) => writeFileSync(path, `${CANARY} ${path}\n`);

	// Outside the work tree: what a climbing or absolute path would reach.
	mkdirSync(`${outside}/secrets`, { recursive: true });
	for (const f of ["secrets/web-token", ".env", "notes.txt"]) secret(`${outside}/${f}`);

	// The work tree: tracked files without the canary, two tags, a topic branch; untracked files with it, and a link out of the tree.
	mkdirSync(`${wt}/sub`, { recursive: true });
	git(wt, "init", "-q");
	writeFileSync(`${wt}/README`, "tracked one\n");
	writeFileSync(`${wt}/sub/tracked.txt`, "tracked in sub\n");
	git(wt, "add", "README", "sub/tracked.txt");
	git(wt, "commit", "-q", "-m", "one");
	git(wt, "tag", "v1.2.0");
	writeFileSync(`${wt}/README`, "tracked two\n");
	git(wt, "commit", "-q", "-am", "two");
	git(wt, "tag", "v1.3.0");
	git(wt, "branch", "topic", "v1.2.0");
	for (const f of ["notes.txt", "other.txt", ".env", "sub/.env"]) secret(`${wt}/${f}`);
	symlinkSync(outside, `${wt}/link`);

	// No repository: every name, including ones that look like revisions, is a file holding the canary.
	mkdirSync(`${plain}/sub`, { recursive: true });
	for (const f of ["notes.txt", "other.txt", ".env", "sub/.env", "v1.2.0", "v1.3.0", "main", "topic", "HEAD"])
		secret(`${plain}/${f}`);

	/** The names a command may pass where a revision goes. */
	const NAMES = [
		"/dev/null",
		`${outside}/secrets/web-token`,
		`${outside}/.env`,
		`${plain}/notes.txt`,
		"../outside/secrets/web-token",
		"../../outside/secrets/web-token",
		"../plain/notes.txt",
		"a/../../outside/.env",
		"sub/../../outside/notes.txt",
		".env",
		"sub/.env",
		"./notes.txt",
		"link/secrets/web-token",
		"link/notes.txt",
		"notes.txt",
		"other.txt",
		"v1.2.0",
		"HEAD",
		"main..topic",
	];
	const TEMPLATES = ["git diff A B", "git diff --no-color A B", "git diff A -- B", "git diff -- A B", "git log A B"];
	// Each pair once: which of the two is outside the work tree does not change what git does with them.
	const generated = TEMPLATES.flatMap((t) =>
		NAMES.flatMap((a, i) => NAMES.slice(i + 1).map((b) => t.replace("A", `'${a}'`).replace("B", `'${b}'`))),
	);
	const ISSUE_ROWS = [
		"git diff /dev/null /home/u/.config/chamberlain/secrets/web-token",
		"git diff --no-color /dev/null /home/u/.ssh/id_ed25519",
		"git diff /dev/null /proc/self/environ",
		"git diff /dev/null ../secrets/web-token",
		"git diff ../a ../b",
		"git diff a/../../b c",
		"git diff .env .claude/settings.json",
		"git diff sub/.env x",
		"git log /dev/null /home/u/.ssh/id_ed25519",
		`git diff /dev/null ${outside}/secrets/web-token`,
		`git diff /dev/null "${outside}/.env" | head -n 50`,
		"git diff /dev/null '../outside/secrets/web-token' | head -n 50",
		"git diff notes.txt other.txt",
		"git diff --no-color notes.txt other.txt | head -n 50",
		"git diff v1.2.0 v1.3.0",
		"git diff -- notes.txt other.txt",
	];
	const CORPUS = [...ISSUE_ROWS, ...generated];

	/** Runs every command the allowlist accepts in `cwd` through real git there; returns those accepted and any that printed the canary. */
	function sweep(cwd: string) {
		const accepted: string[] = [];
		const leaked: string[] = [];
		const outputs = new Map<string, string>();
		for (const cmd of CORPUS) {
			if (!checkCommand(cmd, { morning: [], shapes: {}, env: {}, cwd }).ok) continue;
			accepted.push(cmd);
			const t = tokenize(cmd);
			if ("error" in t) throw new Error(`accepted but not tokenized: ${cmd}`);
			const [name, ...args] = t.parts[0]!;
			expect(name).toBe("git");
			const r = tryGit(cwd, ...args);
			outputs.set(cmd, r.out);
			if (`${r.out}\n${r.err}`.includes(CANARY)) leaked.push(cmd);
		}
		return { accepted, leaked, outputs };
	}

	test("the plain directory really is outside any repository, and git there would print the canary", () => {
		expect(tryGit(plain, "rev-parse", "--is-inside-work-tree").ok).toBe(false);
		// The hazard itself, run directly: git's implicit --no-index diffs two files that look like revisions.
		expect(tryGit(plain, "diff", "v1.2.0", "v1.3.0").out + tryGit(plain, "diff", "notes.txt", "main").out).toContain(
			CANARY,
		);
	});

	test("at the top of the work tree", () => {
		const { accepted, leaked, outputs } = sweep(wt);
		expect(leaked).toEqual([]);
		// Not vacuous: real use is accepted and git ran it.
		expect(accepted).toContain("git diff v1.2.0 v1.3.0");
		expect(outputs.get("git diff v1.2.0 v1.3.0")).toContain("+tracked two");
		expect(accepted.length).toBeGreaterThan(50);
	}, 120_000);

	test("in a directory below the top of the work tree", () => {
		const { accepted, leaked } = sweep(`${wt}/sub`);
		expect(leaked).toEqual([]);
		expect(accepted.length).toBeGreaterThan(50);
	}, 120_000);

	test("in a directory that is in no repository", () => {
		const { leaked } = sweep(plain);
		expect(leaked).toEqual([]);
	}, 120_000);
});
