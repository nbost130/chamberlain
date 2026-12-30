/**
 * Required-check verdicts for one pull request. Latest entry per name wins. A missing or cancelled required check is
 * neither green nor failed. With no required-check rules, every context counts.
 */

export type CheckVerdict = "green" | "failed" | "pending";

type CheckEntry = { name: string; at: string; verdict: CheckVerdict };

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

function oneContext(raw: unknown, i: number): CheckEntry | null {
	if (raw === null || raw === undefined) return null;
	const n = asRecord(raw, `context ${i}`);
	if (typeof n.name === "string" && n.name) {
		const at = typeof n.startedAt === "string" ? n.startedAt : "";
		return { name: n.name, at, verdict: runVerdict(n.status, n.conclusion) };
	}
	if (typeof n.context === "string" && n.context) {
		const at = typeof n.createdAt === "string" ? n.createdAt : "";
		return { name: n.context, at, verdict: contextVerdict(n.state) };
	}
	throw Error(`pr-batch: context ${i} has no name`);
}

/** Latest entry per check name. Throws when the contexts page is truncated. */
export function latestContexts(raw: unknown): Map<string, CheckEntry> {
	if (raw === null || raw === undefined) return new Map();
	const rollup = asRecord(raw, "statusCheckRollup");
	const conn = pageFull(rollup.contexts, "statusCheckRollup.contexts");
	const latest = new Map<string, CheckEntry>();
	for (const [i, node] of (conn.nodes as unknown[]).entries()) {
		const entry = oneContext(node, i);
		if (!entry) continue;
		const prev = latest.get(entry.name);
		if (!prev || entry.at >= prev.at) latest.set(entry.name, entry);
	}
	return latest;
}

function ruleContexts(raw: unknown, i: number): string[] {
	if (raw === null || raw === undefined) return [];
	const rule = asRecord(raw, `rule ${i}`);
	const params = rule.parameters;
	if (params === null || params === undefined) return [];
	const p = asRecord(params, `rule ${i} parameters`);
	const checks = p.requiredStatusChecks;
	if (checks === undefined) return [];
	if (!Array.isArray(checks)) throw Error(`pr-batch: rule ${i} requiredStatusChecks is not a list`);
	return checks.map((c, j) => {
		const context = asRecord(c, `rule ${i} check ${j}`).context;
		if (typeof context !== "string" || !context) throw Error(`pr-batch: rule ${i} check ${j} has no context`);
		return context;
	});
}

/** Required context names from the base ref's rules. Empty means count every context. */
export function requiredContexts(baseRef: unknown): string[] {
	if (baseRef === null || baseRef === undefined) return [];
	const ref = asRecord(baseRef, "baseRef");
	if (ref.rules === null || ref.rules === undefined) return [];
	const conn = pageFull(ref.rules, "baseRef.rules");
	const names = new Set<string>();
	for (const [i, node] of (conn.nodes as unknown[]).entries()) for (const c of ruleContexts(node, i)) names.add(c);
	return [...names];
}

function verdictOf(names: readonly string[], latest: Map<string, CheckEntry>): CheckVerdict {
	if (!names.length) return "green";
	let pending = false;
	for (const name of names) {
		const entry = latest.get(name);
		if (!entry || entry.verdict === "pending") pending = true;
		else if (entry.verdict === "failed") return "failed";
	}
	return pending ? "pending" : "green";
}

/** Pure: green, failed, or pending for the required set (or every context when none are required). */
export function requiredVerdict(required: readonly string[], latest: Map<string, CheckEntry>): CheckVerdict {
	const names = required.length ? required : [...latest.keys()];
	return verdictOf(names, latest);
}
