/**
 * Required-check verdicts for one pull request. Check runs and commit statuses are judged separately: the latest of each
 * kind counts, and every kind present under a required name must pass. A missing or cancelled required check is neither
 * green nor failed. Classic branch protection and rulesets both contribute required checks; an app/integration id, when
 * set, must match. With no required checks, every context counts.
 *
 * GraphQL has no app field on StatusContext, so a status's app id is read from its bot creator's avatar path (see
 * `statusAppId`). A status that names no app never satisfies an app-scoped check, and unless it is green it holds that
 * check at pending.
 */

export type CheckVerdict = "green" | "failed" | "pending";

type RequiredCheck = { context: string; appId: number | null };

type CheckKind = "check_run" | "status_context";

type CheckEntry = {
	kind: CheckKind;
	name: string;
	at: string;
	runId: number | null;
	verdict: CheckVerdict;
	appId: number | null;
};

const GREEN_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAIL_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const FAIL_STATES = new Set(["FAILURE", "ERROR"]);
const KINDS: readonly CheckKind[] = ["check_run", "status_context"];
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

function suiteAppId(raw: unknown): number | null {
	if (raw === null || raw === undefined) return null;
	return appIdOf(asRecord(raw, "checkSuite").app);
}

function oneContext(raw: unknown, i: number): CheckEntry | null {
	if (raw === null || raw === undefined) return null;
	const n = asRecord(raw, `context ${i}`);
	if (typeof n.name === "string" && n.name) {
		return {
			kind: "check_run",
			name: n.name,
			at: textOf(n.startedAt),
			runId: typeof n.databaseId === "number" ? n.databaseId : null,
			verdict: runVerdict(n.status, n.conclusion),
			appId: suiteAppId(n.checkSuite),
		};
	}
	if (typeof n.context === "string" && n.context) {
		return {
			kind: "status_context",
			name: n.context,
			at: textOf(n.createdAt),
			runId: null,
			verdict: contextVerdict(n.state),
			appId: statusAppId(n.creator, n.avatarUrl),
		};
	}
	throw Error(`pr-batch: context ${i} has no name`);
}

/** Not started yet: a pending run with no start time, so no date can rank it. */
function queued(e: CheckEntry): boolean {
	return !e.at && e.verdict === "pending";
}

/** True when `entry` outranks `prev`: a queued run first, then the higher check-run id, then the later date. */
function newer(entry: CheckEntry, prev: CheckEntry): boolean {
	if (queued(entry) !== queued(prev)) return queued(entry);
	if (entry.runId !== null && prev.runId !== null) return entry.runId >= prev.runId;
	return entry.at >= prev.at;
}

function pickLatest(entries: readonly CheckEntry[], match: (e: CheckEntry) => boolean): CheckEntry | undefined {
	let best: CheckEntry | undefined;
	for (const entry of entries) {
		if (!match(entry)) continue;
		if (!best || newer(entry, best)) best = entry;
	}
	return best;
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
	if (rule.requiredStatusChecks !== undefined)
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

function matches(req: RequiredCheck, entry: CheckEntry): boolean {
	if (entry.name !== req.context) return false;
	return req.appId === null || entry.appId === req.appId;
}

/** True when an app-scoped check has a same-named status that names no app and is not green. */
function unattributedBlock(req: RequiredCheck, entries: readonly CheckEntry[]): boolean {
	if (req.appId === null) return false;
	const status = pickLatest(entries, (e) => e.kind === "status_context" && e.name === req.context && e.appId === null);
	return status !== undefined && status.verdict !== "green";
}

/** One required check: the latest of each kind present must pass; no match at all is pending. */
function checkVerdict(req: RequiredCheck, entries: readonly CheckEntry[]): CheckVerdict {
	const found = KINDS.flatMap((kind) => pickLatest(entries, (e) => e.kind === kind && matches(req, e))?.verdict ?? []);
	if (found.includes("failed")) return "failed";
	if (!found.length || found.includes("pending") || unattributedBlock(req, entries)) return "pending";
	return "green";
}

function verdictOf(required: readonly RequiredCheck[], entries: readonly CheckEntry[]): CheckVerdict {
	const verdicts = required.map((req) => checkVerdict(req, entries));
	if (verdicts.includes("failed")) return "failed";
	return verdicts.includes("pending") ? "pending" : "green";
}

function everyContext(entries: readonly CheckEntry[]): RequiredCheck[] {
	const names = new Set<string>();
	for (const e of entries) names.add(e.name);
	return [...names].map((context) => ({ context, appId: null }));
}

/** Pure: green, failed, or pending for the required set (or every context when none are required). */
export function requiredVerdict(required: readonly RequiredCheck[], entries: readonly CheckEntry[]): CheckVerdict {
	return verdictOf(required.length ? required : everyContext(entries), entries);
}
