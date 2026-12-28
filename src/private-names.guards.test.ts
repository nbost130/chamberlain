/**
 * The guard tests run in public CI, so a failing one must not print a name from the private list. Each case here plants a synthetic name
 * in a throwaway copy of the tree, runs the real guard test there, and reads everything it printed.
 */
import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");
const NAME = "zedcorp";
type Plant = (at: (file: string) => string) => void;

function insert(file: string, anchor: string, replacement: string): void {
	const text = readFileSync(file, "utf8");
	expect(text).toContain(anchor);
	writeFileSync(file, text.replace(anchor, replacement));
}

function runPlanted(guard: string, plant: Plant): { exitCode: number; output: string } {
	const dir = mkdtempSync(join(tmpdir(), "planted-"));
	try {
		for (const part of ["src", "scripts", "bunfig.toml", "package.json", "tsconfig.json"])
			cpSync(join(repo, part), join(dir, part), { recursive: true });
		plant((file) => join(dir, "src/core/overhead", file));
		const run = Bun.spawnSync({
			cmd: [process.execPath, "test", `./src/core/overhead/${guard}`],
			cwd: dir,
			env: { PATH: process.env.PATH ?? "", TMPDIR: process.env.TMPDIR ?? "", CHAMBERLAIN_PRIVATE_NAMES: NAME },
			stdout: "pipe",
			stderr: "pipe",
		});
		return { exitCode: run.exitCode, output: `${run.stdout}${run.stderr}` };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const SOURCE = "no name on the private list is in the overhead source";
const DEFAULTS = "nothing in the defaults is a name on the private list";
const BRIEF = "the brief names nothing on the private list";

const cases: [string, string, string, Plant][] = [
	[
		"a name on a source line that also holds a forbidden path",
		"neutral-source.test.ts",
		SOURCE,
		(at) =>
			insert(at("config.ts"), "export const OVERHEAD_DEFAULTS", `// ${NAME} ~/dev\nexport const OVERHEAD_DEFAULTS`),
	],
	[
		"a name in the name of a reported file",
		"neutral-source.test.ts",
		SOURCE,
		(at) => writeFileSync(at(`${NAME}-extra.ts`), `// ${NAME}\n`),
	],
	[
		"a name in a default",
		"config.test.ts",
		DEFAULTS,
		(at) => insert(at("config.ts"), "owners: [],", `owners: ["${NAME}"],`),
	],
	[
		"a name in a default that is compared whole",
		"config.test.ts",
		DEFAULTS,
		(at) => insert(at("config.ts"), 'mode: "report" }', `mode: "report", by: "${NAME}" } as never`),
	],
	[
		"a name beside a forbidden path in the brief",
		"tick.test.ts",
		BRIEF,
		(at) => insert(at("brief.ts"), "Do not deploy,", `${NAME} ~/dev. Do not deploy,`),
	],
];

test.each(cases)("a failing guard does not print %s", (_what, guard, check, plant) => {
	const { exitCode, output } = runPlanted(guard, plant);
	expect(exitCode).toBe(1);
	expect(output.split("\n").some((line) => line.startsWith("(fail)") && line.includes(check))).toBe(true);
	// true or false only: the planted run's own output is what must not be echoed here.
	expect(output.toLowerCase().includes(NAME)).toBe(false);
});
