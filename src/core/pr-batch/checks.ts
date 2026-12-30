/**
 * Required-check verdicts for one pull request. Latest matching entry wins, including a newer queued rerun. A missing or
 * cancelled required check is neither green nor failed. Classic branch protection and rulesets both contribute required
 * checks; an app/integration id, when set, must match. With no required checks, every context counts.
 */

export type CheckVerdict = "green" | "failed" | "pending";

type RequiredCheck = { context: string; appId: number | null };

type CheckEntry = { name: string; at: string; verdict: CheckVerdict; appId: number | null };

const GREEN_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAIL_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const FAIL_STATES = new Set(["FAILURE", "ERROR"]);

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

function stamp(...vals: unknown[]): string {
	for (const v of vals) if (typeof v === "string" && v) return v;
	return "";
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

function suiteOf(raw: unknown): { createdAt: unknown; app: unknown } {
	if (raw === null || raw === undefined) return { createdAt: undefined, app: undefined };
	const suite = asRecord(raw, "checkSuite");
	return { createdAt: suite.createdAt, app: suite.app };
}

function oneContext(raw: unknown, i: number): CheckEntry | null {
	if (raw === null || raw === undefined) return null;
	const n = asRecord(raw, `context ${i}`);
	if (typeof n.name === "string" && n.name) {
		const suite = suiteOf(n.checkSuite);
		return {
			name: n.name,
			at: stamp(n.startedAt, suite.createdAt),
			verdict: runVerdict(n.status, n.conclusion),
			appId: appIdOf(suite.app),
		};
	}
	if (typeof n.context === "string" && n.context) {
		return {
			name: n.context,
			at: stamp(n.createdAt),
			verdict: contextVerdict(n.state),
			appId: null,
		};
	}
	throw Error(`pr-batch: context ${i} has no name`);
}

/** True when `entry` is the later run: dated stamps compare, and an undated pending rerun beats a completed one. */
function newer(entry: CheckEntry, prev: CheckEntry): boolean {
	if (entry.at && prev.at) return entry.at >= prev.at;
	if (!entry.at && entry.verdict === "pending" && prev.verdict !== "pending") return true;
	if (entry.at && !prev.at) return prev.verdict !== "pending";
	return true;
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

function verdictOf(required: readonly RequiredCheck[], entries: readonly CheckEntry[]): CheckVerdict {
	if (!required.length) return "green";
	let pending = false;
	for (const req of required) {
		const entry = pickLatest(entries, (e) => matches(req, e));
		if (!entry || entry.verdict === "pending") pending = true;
		else if (entry.verdict === "failed") return "failed";
	}
	return pending ? "pending" : "green";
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
