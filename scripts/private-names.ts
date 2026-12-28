/**
 * The operator's own names (people, hosts, organisations, projects) that must never be built into the repository. A public tree cannot
 * spell them out, so the guard tests read them from the operator's machine or from a CI secret (CONTRIBUTING.md, "Private names").
 *
 * The test preload and the pre-push hook replace HOME and drop CHAMBERLAIN_* before any test runs, so both call this on the environment
 * they were started with and hand the answer on in PRIVATE_NAMES_ENV.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const PRIVATE_NAMES_ENV = "CHAMBERLAIN_PRIVATE_NAMES";

/** Goes in the name of a skipped check, so the run says why the check did not happen. */
export const NO_PRIVATE_NAMES = `SKIPPED, no private-name list: set ${PRIVATE_NAMES_ENV} or create ~/.config/chamberlain/private-names`;

const clean = (names: string[]) => names.map((n) => n.trim()).filter(Boolean);

/**
 * The file's text, or null when there is no file. Anything else that stops the read is an error: a list that is there but unreadable
 * must not pass for an empty one. Opened non-blocking and checked on the open descriptor, so a FIFO cannot hang the run.
 */
function readList(file: string): string | null {
	let fd: number;
	try {
		fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw new Error(`${file} cannot be read (${code})`);
	}
	try {
		if (!fstatSync(fd).isFile()) throw new Error(`${file} is not a regular file`);
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

/** The names from the variable (newlines or commas), else from the file (one per line, `#` comments), else none. */
export function privateNames(env: Record<string, string | undefined>): string[] {
	const fromEnv = clean((env[PRIVATE_NAMES_ENV] ?? "").split(/[\n,]/));
	if (fromEnv.length > 0) return fromEnv;
	const configHome = env.XDG_CONFIG_HOME || (env.HOME ? join(env.HOME, ".config") : "");
	const text = configHome ? readList(join(configHome, "chamberlain", "private-names")) : null;
	return clean((text ?? "").split("\n").map((line) => line.replace(/#.*/, "")));
}

/** One case-insensitive pattern matching any of the names, or null when there are none (an empty pattern would match everything). */
export function privateNamesPattern(env: Record<string, string | undefined>): RegExp | null {
	const names = privateNames(env);
	if (names.length === 0) return null;
	return new RegExp(names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");
}
