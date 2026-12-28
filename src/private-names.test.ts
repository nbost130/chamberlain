import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const errorOf = (env: Record<string, string>) => {
	try {
		privateNames(env);
		return "no error";
	} catch (error) {
		return (error as Error).message;
	}
};

test("the errors name the file symbolically, never by its real path", () => {
	mkdirSync(file);
	expect(errorOf({ XDG_CONFIG_HOME: dir })).toBe("$XDG_CONFIG_HOME/chamberlain/private-names is not a regular file");
	mkdirSync(join(dir, ".config", "chamberlain", "private-names"), { recursive: true });
	expect(errorOf({ HOME: dir })).toBe("~/.config/chamberlain/private-names is not a regular file");
});

test.skipIf(process.getuid?.() === 0)(
	"a file that may not be read is an error that keeps its code and hides its path",
	() => {
		writeFileSync(file, "zedcorp\n");
		chmodSync(file, 0o000);
		expect(errorOf({ XDG_CONFIG_HOME: dir })).toBe(
			"$XDG_CONFIG_HOME/chamberlain/private-names cannot be read (EACCES)",
		);
	},
);

test("masking replaces every listed name, the longest first", async () => {
	const { maskPrivateNames } = await import("../scripts/private-names.ts");
	const pattern = privateNamesPattern({ [PRIVATE_NAMES_ENV]: "zed,zed-corp" });
	expect(maskPrivateNames("core/Zed-Corp/zed.ts:1", pattern)).toBe("core/<private>/<private>.ts:1");
});

test("the pattern matches any name in any case, and takes each name literally", () => {
	const pattern = privateNamesPattern({ [PRIVATE_NAMES_ENV]: "zed.corp,a(b" })!;
	expect(["ZED.CORP", "x a(b y", "zedXcorp"].map((s) => pattern.test(s))).toEqual([true, true, false]);
});

const STALE = { CHAMBERLAIN_PRIVATE_NAMES_FORWARDED: "stale" };

test("a forwarded value is only a fallback: the variable and then the file come first", () => {
	expect(privateNames({ XDG_CONFIG_HOME: dir, ...STALE })).toEqual(["stale"]);
	writeFileSync(file, "zedcorp\n");
	expect(privateNames({ XDG_CONFIG_HOME: dir, ...STALE })).toEqual(["zedcorp"]);
	expect(privateNames({ XDG_CONFIG_HOME: dir, ...STALE, [PRIVATE_NAMES_ENV]: "quux" })).toEqual(["quux"]);
});

test("the pre-push hand-off drops an inherited forwarded value", () => {
	const scratch = scratchGitHome();
	try {
		expect(privateNames(testRunEnv({ XDG_CONFIG_HOME: dir, ...STALE }, scratch))).toEqual([]);
		writeFileSync(file, "zedcorp\n");
		expect(privateNames(testRunEnv({ XDG_CONFIG_HOME: dir, ...STALE }, scratch))).toEqual(["zedcorp"]);
	} finally {
		rmSync(scratch.root, { recursive: true, force: true });
	}
});

test("the pre-push test run is handed the list although its HOME is scratch", () => {
	writeFileSync(file, "zed, corp\nquux\n");
	const scratch = scratchGitHome();
	try {
		const env = testRunEnv({ XDG_CONFIG_HOME: dir }, scratch);
		expect(privateNames(env)).toEqual(["zed, corp", "quux"]);
	} finally {
		rmSync(scratch.root, { recursive: true, force: true });
	}
});

test("the test preload hands the developer's file to the tests although it replaces HOME, each name whole", () => {
	writeFileSync(file, "zed, corp\nquux\n");
	const probe = join(dir, "probe.test.ts");
	const helper = JSON.stringify(join(import.meta.dir, "../scripts/private-names.ts"));
	writeFileSync(
		probe,
		`import { expect, test } from "bun:test";\nimport { privateNames } from ${helper};\ntest("probe", () => expect(privateNames(process.env)).toEqual(["zed, corp", "quux"]));\n`,
	);
	const run = Bun.spawnSync({
		cmd: [process.execPath, "test", probe],
		cwd: join(import.meta.dir, ".."),
		// An inherited forwarded value must not get in the way of the file.
		env: { PATH: process.env.PATH ?? "", TMPDIR: process.env.TMPDIR ?? "", XDG_CONFIG_HOME: dir, ...STALE },
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(run.exitCode).toBe(0);
});
