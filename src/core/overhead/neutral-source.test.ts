import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { maskPrivateNames, NO_PRIVATE_NAMES, privateNamesPattern } from "../../../scripts/private-names.ts";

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

/** A source file's lines. A failed read is reported by masked path and code: the runtime's own error names the file in full. */
function linesOf(f: string): string[] {
	try {
		return readFileSync(`${root}${f}`, "utf8").split("\n");
	} catch (error) {
		throw new Error(`${maskPrivateNames(f, PRIVATE)} cannot be read (${(error as NodeJS.ErrnoException).code})`);
	}
}

/**
 * The place of every source line any of the patterns matches. Places only, with listed names masked: a failure is printed in a
 * public CI log, so no line, pattern or name goes into it.
 */
function hitsOf(...patterns: RegExp[]): string[] {
	return files.flatMap((f) =>
		linesOf(f).flatMap((line, i) =>
			patterns.some((p) => p.test(line.trim())) ? [maskPrivateNames(`${f}:${i + 1}`, PRIVATE)] : [],
		),
	);
}

test("no operator path, account, tool or model is hard-coded in the overhead source", () => {
	expect(files.length).toBeGreaterThan(8);
	expect(hitsOf(GENERIC, MODELS)).toEqual([]);
});

test.skipIf(!PRIVATE)(
	PRIVATE
		? "no name on the private list is in the overhead source"
		: `private names in the source: ${NO_PRIVATE_NAMES}`,
	() => {
		expect(hitsOf(PRIVATE!)).toEqual([]);
	},
);
