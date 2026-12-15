/**
 * What an environment variable means for a scalar key: the one reader behind `setting` (./layout.ts) and the migration's fold of daemon.env
 * (./config-fold.ts), so the two cannot drift. A blank value (empty or only spaces) is unset, for every kind. A value that is set but cannot
 * be used is "unusable": the caller ignores it and says so, by the variable's name, never by its value (a value may be a secret).
 */
import { SCALARS, type ScalarKey, type ScalarKind } from "./layout-schema.ts";

/** What one variable holds: nothing, a value its key takes, or something it cannot take. */
export type EnvReading = "unset" | "unusable" | { value: unknown };

/** The number a variable holds for a numeric key, or undefined when it is not finite or out of the kind's range. */
function envNumber(raw: string, kind: "posnum" | "nonneg" | "posint"): number | undefined {
	const n = Number(raw);
	if (!Number.isFinite(n)) return undefined;
	if (kind === "posnum" && n <= 0) return undefined;
	if (kind === "nonneg" && n < 0) return undefined;
	if (kind === "posint" && (!Number.isInteger(n) || n < 1)) return undefined;
	return n;
}

/** Pure: a comma-separated value as a list, or undefined when it names nothing (`,,`). */
function envList(raw: string): string[] | undefined {
	const l = raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return l.length ? l : undefined;
}

/** Pure: the typed value a non-blank variable holds for a kind, or undefined when it is unusable. A switch is only `1` or `0`. */
function typed(kind: ScalarKind, raw: string): unknown {
	if (kind === "string") return raw;
	if (kind === "boolean") return raw === "1" ? true : raw === "0" ? false : undefined;
	if (kind === "list") return envList(raw);
	return envNumber(raw, kind);
}

/** Pure: what the variable for `key` means, given its raw value (undefined when it is not in the environment). */
export function readEnv(key: ScalarKey, raw: string | undefined): EnvReading {
	if (raw === undefined || raw.trim() === "") return "unset";
	const value = typed(SCALARS[key], raw);
	return value === undefined ? "unusable" : { value };
}

/** What a variable of each kind must hold, for the line that says one was ignored. */
export const ENV_KIND_TEXT: Record<ScalarKind, string> = {
	string: "text",
	boolean: "1 or 0",
	list: "comma-separated names",
	posnum: "a number above 0",
	nonneg: "a number, 0 or more",
	posint: "a whole number, 1 or more",
};
