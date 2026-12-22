/**
 * `sweep.preparePr` in config.json: built-in prepare-pr monitor with its own housekeeping timer.
 * Off by default. When enabled, oneWay and other modes are independent (shadow→live for one-way only).
 * `hosts` adds other machines, each read over ssh (remote.ts) with a mode of its own.
 */
import { homedir } from "node:os";
import type { ItemMode } from "../store/store.ts";
import { DEFAULT_NO_MISTAKES_STATE, DEFAULT_REPOS, type RepoTarget } from "./discover.ts";

export const PREPARE_PR = "prepare-pr";
export const PREPARE_PR_OTHER = "prepare-pr-other";
/** The source that tells mistakes in `hosts`. */
export const PREPARE_PR_HOSTS = "prepare-pr-hosts";

/** Another machine to look for parked runs on. */
export type PreparePrHost = {
	/** A name in the `servers` list, whose `sshHost` is where it is reached. */
	name: string;
	/** Checkout paths as that machine's no-mistakes knows them. */
	repos: readonly RepoTarget[];
	/** Its no-mistakes database. A leading `~/` is that machine's home. */
	stateDb: string;
	/** Default shadow. */
	mode: ItemMode;
};

/** A mistake in `hosts`: the entry that was left out, and what is wrong with it. */
type HostProblem = { host: string; error: string };

export type PreparePrConfig = {
	enabled: boolean;
	/** Minutes between scans (housekeeping asks each minute). Default 1. */
	intervalMinutes: number;
	stateDb: string;
	repos: readonly RepoTarget[];
	/** Mode for one-way-door urgent findings (`check:prepare-pr`). Default shadow. */
	oneWayMode: ItemMode;
	/** Mode for other gates + settled-mismatch (`check:prepare-pr-other`). Default shadow. */
	otherMode: ItemMode;
	/** Other machines. Default none. */
	hosts: readonly PreparePrHost[];
	/** Entries of `hosts` that were left out. Told as findings (remote.ts), never thrown: they must not cost the checks that work. */
	hostProblems: readonly HostProblem[];
};

export const PREPARE_PR_DEFAULTS: PreparePrConfig = {
	enabled: false,
	intervalMinutes: 1,
	stateDb: DEFAULT_NO_MISTAKES_STATE,
	repos: DEFAULT_REPOS,
	oneWayMode: "shadow",
	otherMode: "shadow",
	hosts: [],
	hostProblems: [],
};

const KEYS = ["enabled", "intervalMinutes", "stateDb", "repos", "oneWayMode", "otherMode", "hosts"];
const HOST_KEYS = ["name", "repos", "stateDb", "mode"];
const MODES = new Set(["silenced", "shadow", "live"]);

/** An object with none but the `known` keys. */
function section(raw: unknown, known: readonly string[], where: string): Record<string, unknown> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error(`${where}: expected an object`);
	for (const k of Object.keys(raw))
		if (!known.includes(k)) throw Error(`${where}: unknown key "${k}" (known: ${known.join(", ")})`);
	return raw as Record<string, unknown>;
}

function repoList(raw: unknown, at: string): RepoTarget[] {
	if (!Array.isArray(raw) || !raw.length) throw Error(`sweep.preparePr: ${at} must be a non-empty array`);
	return raw.map((r, i) => {
		if (!r || typeof r !== "object" || Array.isArray(r)) throw Error(`sweep.preparePr: ${at}[${i}] must be an object`);
		const o = r as Record<string, unknown>;
		if (typeof o.name !== "string" || !o.name.trim()) throw Error(`sweep.preparePr: ${at}[${i}].name required`);
		if (typeof o.path !== "string" || !o.path.trim()) throw Error(`sweep.preparePr: ${at}[${i}].path required`);
		return { name: o.name.trim(), path: o.path.trim() };
	});
}

function parseRepos(raw: unknown): readonly RepoTarget[] {
	if (raw === undefined) return PREPARE_PR_DEFAULTS.repos;
	return repoList(raw, "repos").map((r) => ({ ...r, path: r.path.replace(/^~(?=\/)/, homedir()) }));
}

/** One entry of `hosts`. Its paths are the other machine's, so they are never expanded or defaulted from this one. */
function parseHost(raw: unknown, i: number): PreparePrHost {
	const at = `hosts[${i}]`;
	const o = section(raw, HOST_KEYS, `sweep.preparePr: ${at}`);
	if (typeof o.name !== "string" || !/^[\w.-]{1,40}$/.test(o.name))
		throw Error(`sweep.preparePr: ${at}.name must be the name of a server`);
	const repos = repoList(o.repos, `${at}.repos`);
	for (const r of repos)
		if (!r.path.startsWith("/")) throw Error(`sweep.preparePr: ${at}: ${r.path} must be an absolute path`);
	const stateDb = o.stateDb ?? "~/.no-mistakes/state.sqlite";
	if (typeof stateDb !== "string" || !/^~?\/./.test(stateDb))
		throw Error(`sweep.preparePr: ${at}.stateDb must start with / or ~/`);
	return { name: o.name, repos, stateDb, mode: parseMode(o.mode, `${at}.mode`, "shadow") };
}

/** Which entry a problem is about, with its name when it has one. */
function hostLabel(raw: unknown, i: number): string {
	const name = (raw as { name?: unknown } | null)?.name;
	return typeof name === "string" && name ? `hosts[${i}] (${name.slice(0, 40)})` : `hosts[${i}]`;
}

/** Each entry stands alone, as each host does when it cannot be read: one that is wrong is a problem to tell, and the others are kept. */
function parseHosts(raw: unknown): Pick<PreparePrConfig, "hosts" | "hostProblems"> {
	const hosts: PreparePrHost[] = [];
	const hostProblems: HostProblem[] = [];
	if (raw !== undefined && !Array.isArray(raw))
		hostProblems.push({ host: "other hosts", error: "sweep.preparePr: hosts must be an array" });
	for (const [i, entry] of (Array.isArray(raw) ? raw : []).entries()) {
		try {
			const host = parseHost(entry, i);
			if (hosts.some((h) => h.name === host.name))
				throw Error(`sweep.preparePr: hosts[${i}]: ${host.name} is already listed`);
			hosts.push(host);
		} catch (e) {
			hostProblems.push({ host: hostLabel(entry, i), error: (e as Error).message });
		}
	}
	return { hosts, hostProblems };
}

function parseMode(raw: unknown, key: string, fallback: ItemMode): ItemMode {
	if (raw === undefined) return fallback;
	if (typeof raw !== "string" || !MODES.has(raw))
		throw Error(`sweep.preparePr: ${key} must be silenced, shadow or live`);
	return raw as ItemMode;
}

function positiveMinutes(raw: unknown): number {
	if (raw === undefined) return PREPARE_PR_DEFAULTS.intervalMinutes;
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0)
		throw Error("sweep.preparePr: intervalMinutes must be a positive number");
	return raw;
}

/** Pure: the `sweep.preparePr` section, with defaults. Unknown keys throw; a mistake inside `hosts` is a `hostProblems` entry instead. */
export function parsePreparePr(raw: unknown): PreparePrConfig {
	if (raw === undefined) return { ...PREPARE_PR_DEFAULTS, repos: [...PREPARE_PR_DEFAULTS.repos] };
	const o = section(raw, KEYS, "sweep.preparePr");
	if (o.enabled !== undefined && typeof o.enabled !== "boolean")
		throw Error("sweep.preparePr: enabled must be true or false");
	if (o.stateDb !== undefined && (typeof o.stateDb !== "string" || !o.stateDb.trim()))
		throw Error("sweep.preparePr: stateDb must be a non-empty string");
	return {
		enabled: o.enabled ?? PREPARE_PR_DEFAULTS.enabled,
		intervalMinutes: positiveMinutes(o.intervalMinutes),
		stateDb: ((o.stateDb as string | undefined) ?? PREPARE_PR_DEFAULTS.stateDb).replace(/^~(?=\/)/, homedir()),
		repos: parseRepos(o.repos),
		oneWayMode: parseMode(o.oneWayMode, "oneWayMode", PREPARE_PR_DEFAULTS.oneWayMode),
		otherMode: parseMode(o.otherMode, "otherMode", PREPARE_PR_DEFAULTS.otherMode),
		...parseHosts(o.hosts),
	};
}
