/**
 * The guard tests run in public CI, so a failing one must not print a name from the private list. Each case here plants a synthetic name
 * in a throwaway copy of the tree, runs the real test there, and reads everything it printed. Every check in this file says true or
 * false, or counts.
 */
import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");
type Plant = (at: (file: string) => string) => void;
type Case = {
	what: string;
	guard: string;
	plant?: Plant;
	/** The listed name; a synthetic one. */
	name?: string;
	/** Part of the name of the test that has to fail; without it the whole run has to pass. */
	fails?: string;
	/** Text the output has to hold. */
	shows?: string;
};

function insert(file: string, anchor: string, replacement: string): void {
	const text = readFileSync(file, "utf8");
	expect(text.includes(anchor)).toBe(true);
	writeFileSync(
		file,
		text.replace(anchor, () => replacement),
	);
}

function runPlanted(guard: string, name: string, plant?: Plant): { exitCode: number; output: string } {
	const dir = mkdtempSync(join(tmpdir(), "planted-"));
	try {
		for (const part of ["src", "scripts", "bunfig.toml", "package.json", "tsconfig.json"])
			cpSync(join(repo, part), join(dir, part), { recursive: true });
		plant?.((file) => join(dir, "src/core/overhead", file));
		const run = Bun.spawnSync({
			cmd: [process.execPath, "test", `./src/core/overhead/${guard}`],
			cwd: dir,
			env: { PATH: process.env.PATH ?? "", TMPDIR: process.env.TMPDIR ?? "", CHAMBERLAIN_PRIVATE_NAMES: name },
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

/** A failing check that prints the list of launches. The name is put together at run time: the runtime quotes a failing test's source. */
const LAUNCH_PROBE = `import { expect, test } from "bun:test";
import { crossing, inv, rig } from "../../testing/overhead-tick-rig.ts";
test("probe", async () => {
	const r = rig({ cfg: crossing({ investigator: { ...inv, instructions: ["zed", "corp"].join("") } }) });
	await r.tick();
	expect(r.t3.launched).toEqual([]);
});
`;

const cases: Case[] = [
	{
		what: "a name on a source line that also holds a forbidden path",
		guard: "neutral-source.test.ts",
		fails: SOURCE,
		plant: (at) =>
			insert(at("config.ts"), "export const OVERHEAD_DEFAULTS", "// zedcorp ~/dev\nexport const OVERHEAD_DEFAULTS"),
	},
	{
		what: "a name in the name of a reported file",
		guard: "neutral-source.test.ts",
		fails: SOURCE,
		plant: (at) => writeFileSync(at("zedcorp-extra.ts"), "// zedcorp\n"),
	},
	{
		what: "a name in the name of a file that cannot be read",
		guard: "neutral-source.test.ts",
		fails: SOURCE,
		shows: "core/overhead/<private>-gone.ts cannot be read (ENOENT)",
		plant: (at) => symlinkSync(at("nothing-here"), at("zedcorp-gone.ts")),
	},
	{
		what: "a name in a default",
		guard: "config.test.ts",
		fails: DEFAULTS,
		plant: (at) => insert(at("config.ts"), "owners: [],", 'owners: ["zedcorp"],'),
	},
	{
		what: "a name in a default that is compared whole",
		guard: "config.test.ts",
		fails: DEFAULTS,
		plant: (at) => insert(at("config.ts"), 'mode: "report" }', 'mode: "report", by: "zedcorp" } as never'),
	},
	{
		what: "a name that serialising would escape",
		guard: "config.test.ts",
		name: 'zed"corp',
		fails: DEFAULTS,
		plant: (at) => insert(at("config.ts"), "owners: [],", 'owners: ["zed\\"corp"],'),
	},
	{ what: "a listed name that is also a value in the fixtures", guard: "config.test.ts", name: "acme" },
	{
		what: "a name beside a forbidden path in the brief",
		guard: "tick.test.ts",
		fails: BRIEF,
		plant: (at) => insert(at("brief.ts"), "Do not deploy,", "zedcorp ~/dev. Do not deploy,"),
	},
	{
		what: "a name in a brief that a content check refuses",
		guard: "tick.test.ts",
		fails: "ranks and shows tokens",
		plant: (at) => insert(at("brief.ts"), "}k tokens`", "}k zedcorp`"),
	},
	{
		what: "a name in a launch that a list check prints",
		guard: "probe.test.ts",
		fails: "probe",
		plant: (at) => writeFileSync(at("probe.test.ts"), LAUNCH_PROBE),
	},
];

test.each(cases.map((c) => [c.what, c] as const))("test output does not print %s", (_what, c) => {
	const name = c.name ?? "zedcorp";
	const { exitCode, output } = runPlanted(c.guard, name, c.plant);
	expect(exitCode).toBe(c.fails ? 1 : 0);
	const failed = output.split("\n").filter((line) => line.startsWith("(fail)"));
	expect(c.fails ? failed.some((line) => line.includes(c.fails as string)) : failed.length === 0).toBe(true);
	expect(output.includes(c.shows ?? "")).toBe(true);
	// true or false only: the planted run's own output is what must not be echoed here.
	expect(output.toLowerCase().includes(name)).toBe(false);
});
