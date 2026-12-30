/**
 * `sweep.prBatch`: built-in open-PR batch monitor. Off by default. Own housekeeping timer (default 20 minutes).
 * Mode defaults to shadow so a soak can match another reporter before the Steward is woken.
 */
import { bool, num, object } from "../config/config-fields.ts";
import { SAFE_REPO } from "../overhead/config-names.ts";
import type { ItemMode } from "../store/store.ts";

export const PR_BATCH = "pr-batch";

/** Bors rollup pull requests are titled `Rollup of <N> pull requests`. */
export const ROLLUP_TITLE = /^Rollup of \d+ pull requests\b/i;

export type PrBatchConfig = {
	enabled: boolean;
	intervalMinutes: number;
	mode: ItemMode;
	batchSize: number;
	repos: readonly string[];
};

export const PR_BATCH_DEFAULTS: PrBatchConfig = {
	enabled: false,
	intervalMinutes: 20,
	mode: "shadow",
	batchSize: 10,
	repos: [],
};

const KEYS = ["enabled", "intervalMinutes", "mode", "batchSize", "repos"];
const MODES = new Set(["silenced", "shadow", "live"]);

function parseMode(raw: unknown): ItemMode {
	if (raw === undefined) return PR_BATCH_DEFAULTS.mode;
	if (typeof raw !== "string" || !MODES.has(raw)) throw Error("sweep.prBatch: mode must be silenced, shadow or live");
	return raw as ItemMode;
}

function parseRepos(raw: unknown): string[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) throw Error("sweep.prBatch: repos must be an array");
	const repos = raw.map((r, i) => {
		if (typeof r !== "string" || !SAFE_REPO.test(r)) throw Error(`sweep.prBatch: repos[${i}] must be owner/name`);
		return r;
	});
	const seen = new Set<string>();
	for (const repo of repos) {
		const key = repo.toLowerCase();
		if (seen.has(key)) throw Error(`sweep.prBatch: ${repo} is listed twice`);
		seen.add(key);
	}
	return repos;
}

/** Pure: the `sweep.prBatch` section, with defaults. Unknown keys throw. Enabled with no repos throws. */
export function parsePrBatch(raw: unknown): PrBatchConfig {
	if (raw === undefined) return { ...PR_BATCH_DEFAULTS, repos: [] };
	const o = object(raw, "sweep.prBatch", KEYS);
	const enabled = bool(o, "enabled", "sweep.prBatch", PR_BATCH_DEFAULTS.enabled);
	const repos = parseRepos(o.repos);
	if (enabled && !repos.length) throw Error("sweep.prBatch: enabled needs repos");
	return {
		enabled,
		intervalMinutes: num(o, "intervalMinutes", "sweep.prBatch", {
			d: PR_BATCH_DEFAULTS.intervalMinutes,
			whole: false,
		}),
		mode: parseMode(o.mode),
		batchSize: num(o, "batchSize", "sweep.prBatch", { d: PR_BATCH_DEFAULTS.batchSize, whole: true }),
		repos,
	};
}
