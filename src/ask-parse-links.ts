/** The links a question may carry to other things: the questions it replaces and the pull request that makes it moot. */
import { alwaysUrgent, ITEM_ID, type Question } from "./core/items/questions.ts";
import { REF_SHAPES } from "./core/ops/afk-held.ts";

type Raw = Record<string, unknown>;

/**
 * `supersedes`: the open questions this one replaces, as ids. Present, even empty, it is the whole list and the same-thread match
 * ask.ts would otherwise make is off (`[]` says "replace nothing"). Absent, it is undefined and that match runs.
 */
function parseSupersedes(v: unknown): string[] | undefined {
	if (v === undefined || v === null) return undefined;
	if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !ITEM_ID.test(x)))
		throw Error('ask: "supersedes" must be a list of question ids like Q-abc123');
	return [...new Set(v as string[])];
}

/** `closesWith`: the pull request or issue (`owner/repo#n`) whose merge or close makes this question moot. One of `pr` or `issue`. */
function parseClosesWith(v: unknown): Question["closesWith"] {
	if (v === undefined || v === null) return undefined;
	const o = v as Raw;
	const keys = o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o) : [];
	const ok = keys.length === 1 && (keys[0] === "pr" || keys[0] === "issue");
	const ref = ok ? o[keys[0] as string] : undefined;
	if (!ok || typeof ref !== "string" || !REF_SHAPES[keys[0] as "pr" | "issue"].test(ref))
		throw Error('ask: "closesWith" must be {"pr": "owner/repo#n"} or {"issue": "owner/repo#n"}');
	return { [keys[0] as "pr" | "issue"]: ref };
}

/** `supersedes` and `closesWith` as the fields of the filed question: each left off when the ask did not send it. */
export function parseLinks(o: Raw): Pick<Question, "supersedes" | "closesWith"> {
	const supersedes = parseSupersedes(o.supersedes);
	const closesWith = parseClosesWith(o.closesWith);
	return { ...(supersedes ? { supersedes } : {}), ...(closesWith ? { closesWith } : {}) };
}

/** A post-merge review waits on nobody: it is never urgent, an approval or a secret (an idea's rule, and for the same reason). */
export function checkReview(o: Raw, q: Pick<Question, "secret" | "tag" | "risk">): void {
	if (o.urgent === true) throw Error("ask: a review cannot be urgent");
	if (alwaysUrgent(q)) throw Error("ask: a review cannot be an approval, a secret or carry a flagged risk");
}
