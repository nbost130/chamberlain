/**
 * The operator's own names (people, hosts, organisations, projects) that must never be built into the repository. A public tree cannot
 * spell them out, so the guard tests read them from the operator's machine or from a CI secret (CONTRIBUTING.md, "Private names").
 *
 * The test preload and the pre-push hook replace HOME and drop CHAMBERLAIN_* before any test runs, so both call this on the environment
 * they were started with and hand the answer on in FORWARDED_NAMES_ENV.
 *
 * Nothing here or in a guard test may print a name or the list file's real path: CI logs are public.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const PRIVATE_NAMES_ENV = "CHAMBERLAIN_PRIVATE_NAMES";

/** Set only by the preload and the pre-push hook: one name per line, so that a name holding a comma arrives whole. */
export const FORWARDED_NAMES_ENV = "CHAMBERLAIN_PRIVATE_NAMES_FORWARDED";

export function forwardPrivateNames(names: string[], env: Record<string, string | undefined>): void {
	if (names.length > 0) env[FORWARDED_NAMES_ENV] = names.join("\n");
}

/** Goes in the name of a skipped check, so the run says why the check did not happen. */
export const NO_PRIVATE_NAMES = `SKIPPED, no private-name list: set ${PRIVATE_NAMES_ENV} or create ~/.config/chamberlain/private-names`;

const clean = (names: string[]) => names.map((n) => n.trim()).filter(Boolean);

/**
 * The file's text, or null when there is no file. Anything else that stops the read is an error: a list that is there but unreadable
 * must not pass for an empty one. Opened non-blocking and checked on the open descriptor, so a FIFO cannot hang the run.
 */
function readList(file: string, shown: string): string | null {
	let fd: number;
	try {
		fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw new Error(`${shown} cannot be read (${code})`);
	}
	try {
		if (!fstatSync(fd).isFile()) throw new Error(`${shown} is not a regular file`);
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

/**
 * The names from the variable (newlines or commas), else from the file (one per line, `#` comments). The forwarded value counts only
 * where neither exists, as in the isolated test child, so that a stale one in a shell cannot hide the configured list.
 */
export function privateNames(env: Record<string, string | undefined>): string[] {
	const fromEnv = clean((env[PRIVATE_NAMES_ENV] ?? "").split(/[\n,]/));
	if (fromEnv.length > 0) return fromEnv;
	const configHome = env.XDG_CONFIG_HOME || (env.HOME ? join(env.HOME, ".config") : "");
	const shown = `${env.XDG_CONFIG_HOME ? "$XDG_CONFIG_HOME" : "~/.config"}/chamberlain/private-names`;
	const text = configHome ? readList(join(configHome, "chamberlain", "private-names"), shown) : null;
	if (text !== null) return clean(text.split("\n").map((line) => line.replace(/#.*/, "")));
	return clean((env[FORWARDED_NAMES_ENV] ?? "").split("\n"));
}

/** One case-insensitive pattern matching any of the names, or null when there are none (an empty pattern would match everything). */
export function privateNamesPattern(env: Record<string, string | undefined>): RegExp | null {
	const names = privateNames(env);
	if (names.length === 0) return null;
	// Longest first, so that masking takes a whole name where a shorter one is part of it.
	const longestFirst = [...names].sort((a, b) => b.length - a.length);
	return new RegExp(longestFirst.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");
}

/** `text` with every name the pattern matches replaced, for a report that has to carry a file name. */
export function maskPrivateNames(text: string, pattern: RegExp | null): string {
	return pattern ? text.replace(new RegExp(pattern.source, "gi"), "<private>") : text;
}
