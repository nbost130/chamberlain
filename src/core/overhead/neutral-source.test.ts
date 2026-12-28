import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { NO_PRIVATE_NAMES, privateNamesPattern } from "../../../scripts/private-names.ts";

/**
 * The overhead monitor is a general Chamberlain feature, so no operator's name, repository, host, tool or model is built into its source or
 * its defaults: all of that is configuration (docs/CONFIGURATION.md, "overhead"). This scans the source, not the tests or the docs.
 */
const root = new URL("../..", import.meta.url).pathname;
const files = [
	...readdirSync(`${root}core/overhead`)
		.filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
		.map((f) => `core/overhead/${f}`),
	"overhead.ts",
	"adapters/t3/investigator.ts",
];
const GENERIC = /nbost|treehouse|\/home\/|~\/dev/i;
const MODELS = /claude-(opus|sonnet|haiku|fable)|\b(opus|sonnet|haiku) ?5/i;
const PRIVATE = privateNamesPattern(process.env);

/** Every source line any of the patterns matches, as its place and its text. */
function hitsOf(...patterns: RegExp[]): { at: string; line: string }[] {
	return files.flatMap((f) =>
		readFileSync(`${root}${f}`, "utf8")
			.split("\n")
			.map((line, i) => ({ at: `${f}:${i + 1}`, line: line.trim() }))
			.filter((hit) => patterns.some((p) => p.test(hit.line)))
			.map(({ at, line }) => ({ at, line: line.slice(0, 100) })),
	);
}

test("no operator path, account, tool or model is hard-coded in the overhead source", () => {
	expect(files.length).toBeGreaterThan(8);
	expect(hitsOf(GENERIC, MODELS)).toEqual([]);
});

// Only places are reported: a failure is printed in a public CI log, so neither the line nor the pattern goes into it.
test.skipIf(!PRIVATE)(
	PRIVATE
		? "no name on the private list is in the overhead source"
		: `private names in the source: ${NO_PRIVATE_NAMES}`,
	() => {
		expect(hitsOf(PRIVATE!).map((hit) => hit.at)).toEqual([]);
	},
);
