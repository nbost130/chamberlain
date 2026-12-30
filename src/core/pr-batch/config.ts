/**
 * `sweep.prBatch`: built-in open-PR batch monitor. Off by default. Own housekeeping timer (default 20 minutes).
 * Mode defaults to shadow so a soak can match another reporter before the Steward is woken.
 */
import { bool, num, object, str } from "../config/config-fields.ts";
import { SAFE_REPO } from "../overhead/config-names.ts";
import type { ItemMode } from "../store/store.ts";

export const PR_BATCH = "pr-batch";

export type PrBatchRepo = { repo: string; batchSize: number };

export type PrBatchConfig = {
	enabled: boolean;
	intervalMinutes: number;
	mode: ItemMode;
	batchSize: number;
	rollupTitle: string;
	repos: readonly PrBatchRepo[];
};

export const PR_BATCH_DEFAULTS: PrBatchConfig = {
	enabled: false,
	intervalMinutes: 20,
	mode: "shadow",
	batchSize: 10,
	rollupTitle: "^Rollup of \\d+ pull requests?",
	repos: [],
};

const KEYS = ["enabled", "intervalMinutes", "mode", "batchSize", "rollupTitle", "repos"];
const MODES = new Set(["silenced", "shadow", "live"]);
const REPO_KEYS = ["repo", "batchSize"];

function parseMode(raw: unknown): ItemMode {
	if (raw === undefined) return PR_BATCH_DEFAULTS.mode;
	if (typeof raw !== "string" || !MODES.has(raw)) throw Error("sweep.prBatch: mode must be silenced, shadow or live");
	return raw as ItemMode;
}

function parseRepo(raw: unknown, i: number, batchSize: number): PrBatchRepo {
	const at = `sweep.prBatch: repos[${i}]`;
	if (typeof raw === "string") {
		if (!SAFE_REPO.test(raw)) throw Error(`${at} must be owner/name`);
		return { repo: raw, batchSize };
	}
	const o = object(raw, at, REPO_KEYS);
	const repo = str(o, "repo", at, "");
	if (!SAFE_REPO.test(repo)) throw Error(`${at}.repo must be owner/name`);
	return { repo, batchSize: num(o, "batchSize", at, { d: batchSize, whole: true }) };
}

function parseRepos(raw: unknown, batchSize: number): PrBatchRepo[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) throw Error("sweep.prBatch: repos must be an array");
	const repos = raw.map((r, i) => parseRepo(r, i, batchSize));
	const seen = new Set<string>();
	for (const r of repos) {
		const key = r.repo.toLowerCase();
		if (seen.has(key)) throw Error(`sweep.prBatch: ${r.repo} is listed twice`);
		seen.add(key);
	}
	return repos;
}

function parseRollupTitle(raw: unknown): string {
	const title =
		raw === undefined ? PR_BATCH_DEFAULTS.rollupTitle : str({ rollupTitle: raw }, "rollupTitle", "sweep.prBatch", "");
	try {
		new RegExp(title, "i");
	} catch {
		throw Error("sweep.prBatch: rollupTitle is not a valid regular expression");
	}
	return title;
}

/** Pure: the `sweep.prBatch` section, with defaults. Unknown keys throw. */
export function parsePrBatch(raw: unknown): PrBatchConfig {
	if (raw === undefined) return { ...PR_BATCH_DEFAULTS, repos: [] };
	const o = object(raw, "sweep.prBatch", KEYS);
	const batchSize = num(o, "batchSize", "sweep.prBatch", { d: PR_BATCH_DEFAULTS.batchSize, whole: true });
	return {
		enabled: bool(o, "enabled", "sweep.prBatch", PR_BATCH_DEFAULTS.enabled),
		intervalMinutes: num(o, "intervalMinutes", "sweep.prBatch", {
			d: PR_BATCH_DEFAULTS.intervalMinutes,
			whole: false,
		}),
		mode: parseMode(o.mode),
		batchSize,
		rollupTitle: parseRollupTitle(o.rollupTitle),
		repos: parseRepos(o.repos, batchSize),
	};
}
