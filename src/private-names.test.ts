import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scratchGitHome, testRunEnv } from "../scripts/git-env.ts";
import { PRIVATE_NAMES_ENV, privateNames, privateNamesPattern } from "../scripts/private-names.ts";

let dir: string;
let file: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "private-names-"));
	mkdirSync(join(dir, "chamberlain"));
	file = join(dir, "chamberlain", "private-names");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const fromFile = () => privateNames({ XDG_CONFIG_HOME: dir });

test("the variable wins over the file, and splits on newlines and commas", () => {
	writeFileSync(file, "from-file\n");
	const env = { XDG_CONFIG_HOME: dir, [PRIVATE_NAMES_ENV]: " zedcorp, zed corp\n\n,quux\n" };
	expect(privateNames(env)).toEqual(["zedcorp", "zed corp", "quux"]);
});

test("a blank variable, as an unset CI secret gives, falls through to the file", () => {
	writeFileSync(file, "from-file\n");
	expect(privateNames({ XDG_CONFIG_HOME: dir, [PRIVATE_NAMES_ENV]: "" })).toEqual(["from-file"]);
});

test("the file's comments and blank lines are ignored", () => {
	writeFileSync(file, "# the list\n\nzedcorp\n  quux  # why\n\n");
	expect(fromFile()).toEqual(["zedcorp", "quux"]);
});

test("without XDG_CONFIG_HOME the file is read under HOME/.config", () => {
	mkdirSync(join(dir, ".config", "chamberlain"), { recursive: true });
	writeFileSync(join(dir, ".config", "chamberlain", "private-names"), "zedcorp\n");
	expect(privateNames({ HOME: dir })).toEqual(["zedcorp"]);
});

test("neither the variable nor the file is an empty list, and no pattern", () => {
	expect(fromFile()).toEqual([]);
	expect(privateNames({})).toEqual([]);
	expect(privateNamesPattern({ XDG_CONFIG_HOME: dir })).toBeNull();
});

test("a directory at the file path is an error, not an empty list", () => {
	mkdirSync(file);
	expect(fromFile).toThrow("is not a regular file");
});

test("the pattern matches any name in any case, and takes each name literally", () => {
	const pattern = privateNamesPattern({ [PRIVATE_NAMES_ENV]: "zed.corp,a(b" })!;
	expect(["ZED.CORP", "x a(b y", "zedXcorp"].map((s) => pattern.test(s))).toEqual([true, true, false]);
});

test("the pre-push test run is handed the list although its HOME is scratch", () => {
	writeFileSync(file, "zedcorp\nquux\n");
	const scratch = scratchGitHome();
	try {
		const env = testRunEnv({ XDG_CONFIG_HOME: dir }, scratch);
		expect(privateNames(env)).toEqual(["zedcorp", "quux"]);
	} finally {
		rmSync(scratch.root, { recursive: true, force: true });
	}
});

test("the test preload hands the developer's file to the tests although it replaces HOME", () => {
	writeFileSync(file, "zedcorp\n");
	const probe = join(dir, "probe.test.ts");
	writeFileSync(
		probe,
		`import { expect, test } from "bun:test";\ntest("probe", () => expect(process.env.${PRIVATE_NAMES_ENV}).toBe("zedcorp"));\n`,
	);
	const run = Bun.spawnSync({
		cmd: [process.execPath, "test", probe],
		cwd: join(import.meta.dir, ".."),
		env: { PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: dir },
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(run.exitCode, run.stderr.toString()).toBe(0);
});
