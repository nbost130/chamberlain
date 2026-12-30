/**
 * Required-check verdicts for one pull request. Each check suite and each commit-status stream is reduced to its latest
 * entry; every matching stream under a required name must pass. Reruns stay in the same check suite, so a later run
 * supersedes an earlier one only there. A missing or cancelled required check is neither green nor failed. Classic branch
 * protection and rulesets both contribute required checks; an app/integration id, when set, must match. With no required
 * checks, every reduced stream counts.
 *
 * GraphQL has no app field on StatusContext, so a status's app id is read from its bot creator's avatar path (see
 * `statusAppId`). A status or check run that names no app never satisfies an app-scoped check, and unless it is green it
 * holds that check at pending.
 */

export type CheckVerdict = "green" | "failed" | "pending";

type RequiredCheck = { context: string; appId: number | null };

type CheckRunEntry = {
	kind: "check_run";
	name: string;
	suiteId: string | null;
	runId: number | null;
	verdict: CheckVerdict;
	appId: number | null;
};

type StatusEntry = {
	kind: "status_context";
	name: string;
	at: string;
	verdict: CheckVerdict;
	appId: number | null;
};

type CheckEntry = CheckRunEntry | StatusEntry;

const GREEN_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAIL_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const FAIL_STATES = new Set(["FAILURE", "ERROR"]);
const VERDICT_RANK: Record<CheckVerdict, number> = { green: 0, pending: 1, failed: 2 };
/** GitHub serves a GitHub App's avatar at `/in/<app id>`; a user's is at `/u/<id>`. */
const APP_AVATAR = /^https:\/\/avatars\.githubusercontent\.com\/in\/(\d+)(?:\?|$)/;

export function asRecord(v: unknown, what: string): Record<string, unknown> {
	if (!v || typeof v !== "object" || Array.isArray(v)) throw Error(`pr-batch: ${what} is not an object`);
	return v as Record<string, unknown>;
}

function pageFull(raw: unknown, what: string): Record<string, unknown> {
	const conn = asRecord(raw, what);
	const info = asRecord(conn.pageInfo, `${what}.pageInfo`);
	if (info.hasNextPage === true) throw Error(`pr-batch: ${what} has another page`);
	if (info.hasNextPage !== false) throw Error(`pr-batch: ${what}.pageInfo.hasNextPage missing`);
	if (!Array.isArray(conn.nodes)) throw Error(`pr-batch: ${what}.nodes is not a list`);
	return conn;
}

function runVerdict(status: unknown, conclusion: unknown): CheckVerdict {
	if (status !== "COMPLETED") return "pending";
	if (typeof conclusion === "string" && GREEN_CONCLUSIONS.has(conclusion)) return "green";
	if (typeof conclusion === "string" && FAIL_CONCLUSIONS.has(conclusion)) return "failed";
	return "pending";
}

function contextVerdict(state: unknown): CheckVerdict {
	if (state === "SUCCESS") return "green";
	if (typeof state === "string" && FAIL_STATES.has(state)) return "failed";
	return "pending";
}

function textOf(v: unknown): string {
	return typeof v === "string" ? v : "";
}

function safeInt(v: unknown): number | null {
	return typeof v === "number" && Number.isSafeInteger(v) ? v : null;
}

function appIdOf(raw: unknown): number | null {
	if (raw === null || raw === undefined) return null;
	if (typeof raw === "number" && Number.isSafeInteger(raw)) return raw;
	if (typeof raw === "object" && !Array.isArray(raw)) {
		const id = (raw as { databaseId?: unknown }).databaseId;
		if (id === null || id === undefined) return null;
		if (typeof id === "number" && Number.isSafeInteger(id)) return id;
	}
	throw Error("pr-batch: required check app id is not an integer");
}

/** A missing avatar, or a creator that is not a bot, names no app. */
function statusAppId(creator: unknown, avatarUrl: unknown): number | null {
	if ((creator as { __typename?: unknown } | null | undefined)?.__typename !== "Bot") return null;
	const id = APP_AVATAR.exec(textOf(avatarUrl))?.[1];
	return id ? Number(id) : null;
}

function suiteOf(raw: unknown): Record<string, unknown> | null {
	if (raw === null || raw === undefined) return null;
	return asRecord(raw, "checkSuite");
}

function suiteIdOf(raw: unknown): string | null {
	const suite = suiteOf(raw);
	if (!suite) return null;
	const id = suite.id;
	if (id === null || id === undefined || id === "") return null;
	if (typeof id === "string") return id;
	throw Error("pr-batch: checkSuite.id is not a string");
}

function suiteAppId(raw: unknown): number | null {
	const suite = suiteOf(raw);
	if (!suite) return null;
	return appIdOf(suite.app);
}

function oneContext(raw: unknown, i: number): CheckEntry | null {
	if (raw === null || raw === undefined) return null;
	const n = asRecord(raw, `context ${i}`);
	if (typeof n.name === "string" && n.name) {
		return {
			kind: "check_run",
			name: n.name,
			suiteId: suiteIdOf(n.checkSuite),
			runId: safeInt(n.databaseId),
			verdict: runVerdict(n.status, n.conclusion),
			appId: suiteAppId(n.checkSuite),
		};
	}
	if (typeof n.context === "string" && n.context) {
		return {
			kind: "status_context",
			name: n.context,
			at: textOf(n.createdAt),
			verdict: contextVerdict(n.state),
			appId: statusAppId(n.creator, n.avatarUrl),
		};
	}
	throw Error(`pr-batch: context ${i} has no name`);
}

/** Every check context on the head. Throws when the contexts page is truncated. */
export function checkEntries(raw: unknown): CheckEntry[] {
	if (raw === null || raw === undefined) return [];
	const rollup = asRecord(raw, "statusCheckRollup");
	const conn = pageFull(rollup.contexts, "statusCheckRollup.contexts");
	const out: CheckEntry[] = [];
	for (const [i, node] of (conn.nodes as unknown[]).entries()) {
		const entry = oneContext(node, i);
		if (entry) out.push(entry);
	}
	return out;
}

function requiredFromList(raw: unknown, what: string, appKey: "app" | "integrationId"): RequiredCheck[] {
	if (raw === null || raw === undefined) return [];
	if (!Array.isArray(raw)) throw Error(`pr-batch: ${what} is not a list`);
	return raw.map((c, j) => {
		const row = asRecord(c, `${what} ${j}`);
		if (typeof row.context !== "string" || !row.context) throw Error(`pr-batch: ${what} ${j} has no context`);
		return { context: row.context, appId: appIdOf(row[appKey]) };
	});
}

function ruleChecks(raw: unknown, i: number): RequiredCheck[] {
	if (raw === null || raw === undefined) return [];
	const rule = asRecord(raw, `rule ${i}`);
	const params = rule.parameters;
	if (params === null || params === undefined) return [];
	const p = asRecord(params, `rule ${i} parameters`);
	if (p.requiredStatusChecks === undefined) return [];
	return requiredFromList(p.requiredStatusChecks, `rule ${i} requiredStatusChecks`, "integrationId");
}

function classicChecks(raw: unknown): RequiredCheck[] {
	if (raw === null || raw === undefined) return [];
	const rule = asRecord(raw, "baseRef.branchProtectionRule");
	if (rule.requiredStatusChecks !== undefined && rule.requiredStatusChecks !== null)
		return requiredFromList(rule.requiredStatusChecks, "branchProtectionRule.requiredStatusChecks", "app");
	const names = rule.requiredStatusCheckContexts;
	if (names === null || names === undefined) return [];
	if (!Array.isArray(names)) throw Error("pr-batch: branchProtectionRule.requiredStatusCheckContexts is not a list");
	return names.map((context, j) => {
		if (typeof context !== "string" || !context) throw Error(`pr-batch: branchProtectionRule context ${j} has no name`);
		return { context, appId: null };
	});
}

function rulesetChecks(raw: unknown): RequiredCheck[] {
	if (raw === null || raw === undefined) return [];
	const conn = pageFull(raw, "baseRef.rules");
	const out: RequiredCheck[] = [];
	for (const [i, node] of (conn.nodes as unknown[]).entries()) out.push(...ruleChecks(node, i));
	return out;
}

function checkKey(c: RequiredCheck): string {
	return `${c.context}\0${c.appId ?? ""}`;
}

/** Required checks from classic branch protection and rulesets. Empty means count every context. */
export function requiredContexts(baseRef: unknown): RequiredCheck[] {
	if (baseRef === null || baseRef === undefined) return [];
	const ref = asRecord(baseRef, "baseRef");
	if (!("branchProtectionRule" in ref)) throw Error("pr-batch: baseRef.branchProtectionRule missing");
	const seen = new Set<string>();
	const out: RequiredCheck[] = [];
	for (const check of [...classicChecks(ref.branchProtectionRule), ...rulesetChecks(ref.rules)]) {
		const key = checkKey(check);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(check);
	}
	return out;
}

function worse(a: CheckVerdict, b: CheckVerdict): CheckVerdict {
	return VERDICT_RANK[a] >= VERDICT_RANK[b] ? a : b;
}

/** A check run that names its suite and run, so a rerun can supersede it. */
type StreamRun = CheckRunEntry & { suiteId: string; runId: number };

function isStreamRun(entry: CheckRunEntry): entry is StreamRun {
	return entry.suiteId !== null && entry.runId !== null;
}

/**
 * The higher run id. On a tie, the worse verdict, then the smaller named app id; if the winning row names no app it
 * takes the other row's, so a tie never drops the attribution.
 */
function laterRun(entry: StreamRun, prev: StreamRun): StreamRun {
	if (entry.runId !== prev.runId) return entry.runId > prev.runId ? entry : prev;
	const rank = VERDICT_RANK[entry.verdict] - VERDICT_RANK[prev.verdict];
	const smallerApp = (entry.appId ?? Number.POSITIVE_INFINITY) < (prev.appId ?? Number.POSITIVE_INFINITY);
	const entryWins = rank > 0 || (rank === 0 && smallerApp);
	const winner = entryWins ? entry : prev;
	const other = entryWins ? prev : entry;
	return { ...winner, appId: winner.appId ?? other.appId };
}

/** The later status; equal times keep the worse verdict. */
function laterStatus(entry: StatusEntry, prev: StatusEntry): StatusEntry {
	if (entry.at > prev.at) return entry;
	if (entry.at < prev.at) return prev;
	return { ...entry, verdict: worse(entry.verdict, prev.verdict) };
}

function keep<T>(streams: Map<string, T>, key: string, entry: T, later: (entry: T, prev: T) => T): void {
	const prev = streams.get(key);
	streams.set(key, prev ? later(entry, prev) : entry);
}

/** One latest entry per check-suite/name stream and per status name/app stream. */
function reduceStreams(entries: readonly CheckEntry[]): CheckEntry[] {
	const runs = new Map<string, StreamRun>();
	const statuses = new Map<string, StatusEntry>();
	const unkeyed: CheckRunEntry[] = [];
	for (const entry of entries) {
		if (entry.kind === "status_context") keep(statuses, `${entry.name}\0${entry.appId ?? ""}`, entry, laterStatus);
		else if (isStreamRun(entry)) keep(runs, `${entry.suiteId}\0${entry.name}`, entry, laterRun);
		else unkeyed.push(entry);
	}
	return [...runs.values(), ...statuses.values(), ...unkeyed];
}

function matches(req: RequiredCheck, entry: CheckEntry): boolean {
	if (entry.name !== req.context) return false;
	return req.appId === null || entry.appId === req.appId;
}

function reduceVerdict(streams: readonly CheckEntry[]): CheckVerdict {
	if (streams.some((e) => e.verdict === "failed")) return "failed";
	if (streams.some((e) => e.verdict === "pending")) return "pending";
	return "green";
}

/** True when an app-scoped check has a same-named status or check run that names no app and is not green. */
function unattributedHold(req: RequiredCheck, streams: readonly CheckEntry[]): boolean {
	if (req.appId === null) return false;
	return streams.some((e) => e.name === req.context && e.appId === null && e.verdict !== "green");
}

/** One required check: every matching reduced stream must pass; no match at all is pending. */
function verdictFor(req: RequiredCheck, streams: readonly CheckEntry[]): CheckVerdict {
	const found = streams.filter((e) => matches(req, e));
	if (found.some((e) => e.verdict === "failed")) return "failed";
	if (!found.length || found.some((e) => e.verdict === "pending") || unattributedHold(req, streams)) return "pending";
	return "green";
}

function verdictOf(required: readonly RequiredCheck[], streams: readonly CheckEntry[]): CheckVerdict {
	const verdicts = required.map((req) => verdictFor(req, streams));
	if (verdicts.includes("failed")) return "failed";
	return verdicts.includes("pending") ? "pending" : "green";
}

/** Pure: green, failed, or pending for the required set (or every reduced stream when none are required). */
export function requiredVerdict(required: readonly RequiredCheck[], entries: readonly CheckEntry[]): CheckVerdict {
	const streams = reduceStreams(entries);
	return required.length ? verdictOf(required, streams) : reduceVerdict(streams);
}
