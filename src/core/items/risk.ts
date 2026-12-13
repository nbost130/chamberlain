/**
 * The risk declaration an approval carries, and the one rule that flags it. Seven dimensions, each rated low, medium or high by whoever
 * did the work, with one line why. There is no overall level: nothing here, in storage or on the page sums the seven up. The flag is the
 * one reading the code makes, and it can only add escalation (questions.ts `alwaysUrgent`, questions-wake.ts `ranked`): it never lowers
 * urgency, never moves an item off the principal's queue, and never lets the Steward decide.
 */

export const RISK_DIMENSIONS = ["blast", "behavior", "undo", "evidence", "sensitivity", "novelty", "deps"] as const;
export type RiskDimension = (typeof RISK_DIMENSIONS)[number];
export const RISK_LEVELS = ["low", "medium", "high"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];
type RiskRating = { level: RiskLevel; why: string };
export type RiskDeclaration = Record<RiskDimension, RiskRating>;
/** A declaration as storage may hold it: a payload written around ask can be partial, so every reader takes this. */
type LooseDeclaration = Partial<Record<string, Partial<RiskRating>>> | undefined;
const RISK_WHY_MAX = 100;

/** What each dimension is called and what each of its levels means, as the ask docs and both views word them. */
export const RISK_WORDS: Readonly<
	Record<RiskDimension, { label: string; levels: Readonly<Record<RiskLevel, string>> }>
> = {
	blast: {
		label: "Blast radius",
		levels: { low: "one area", medium: "a few areas", high: "shared code or many areas" },
	},
	behavior: {
		label: "Behavior",
		levels: {
			low: "nothing, or a defect corrected",
			medium: "adds something opt-in",
			high: "changes what happens by default",
		},
	},
	undo: {
		label: "Undo",
		levels: {
			low: "revert and done",
			medium: "needs a step (saved data or settings moved)",
			high: "data rewritten, released, or sent outside",
		},
	},
	evidence: {
		label: "Evidence",
		levels: { low: "shown working end to end", medium: "tests only", high: "not shown" },
	},
	sensitivity: {
		label: "Sensitivity",
		levels: { low: "none", medium: "saved data or settings", high: "sign-ins, keys, payments, or a release" },
	},
	novelty: {
		label: "Novelty",
		levels: { low: "well-trodden code", medium: "new code beside existing", high: "a new subsystem" },
	},
	deps: {
		label: "Dependencies",
		levels: { low: "none", medium: "updates a package", high: "adds a package" },
	},
};

/** The dimensions that flag an item on their own when high. Any two or more highs flag it too. */
const SINGLE_TRIGGERS = ["undo", "sensitivity", "evidence"] as const satisfies readonly RiskDimension[];
type RiskReason = (typeof SINGLE_TRIGGERS)[number] | "two-or-more-high";
export type RiskFlag = { flagged: boolean; reasons: RiskReason[] };

/** The dimensions rated high, in the radar's order. */
function highDimensions(decl: LooseDeclaration): RiskDimension[] {
	if (!decl || typeof decl !== "object") return [];
	return RISK_DIMENSIONS.filter((d) => decl[d]?.level === "high");
}

/**
 * Pure: the flag rule (the principal's approved threshold). Flagged when undo is high, OR sensitivity is high, OR evidence is high, OR two
 * or more dimensions are high. `reasons` lists every rule that fired, in that order. No declaration is never flagged.
 */
export function riskFlag(decl: LooseDeclaration): RiskFlag {
	const highs = highDimensions(decl);
	const reasons: RiskReason[] = SINGLE_TRIGGERS.filter((d) => highs.includes(d));
	if (highs.length >= 2) reasons.push("two-or-more-high");
	return { flagged: reasons.length > 0, reasons };
}

/** Pure: the Risk chip's words, naming the reasons that fired: "Risk: Undo, Sensitivity (2 high)" or "Risk: 2 high (Blast radius, Novelty)". */
export function riskChip(decl: LooseDeclaration): string | undefined {
	const { flagged, reasons } = riskFlag(decl);
	if (!flagged) return undefined;
	const highs = highDimensions(decl);
	const singles = reasons.filter((r) => r !== "two-or-more-high").map((d) => RISK_WORDS[d].label);
	const many = reasons.includes("two-or-more-high");
	if (!singles.length) return `Risk: ${highs.length} high (${highs.map((d) => RISK_WORDS[d].label).join(", ")})`;
	return `Risk: ${singles.join(", ")}${many ? ` (${highs.length} high)` : ""}`;
}

const SHAPE = `rate all seven (${RISK_DIMENSIONS.join(", ")}), each {"level": "low"|"medium"|"high", "why": "<one line, at most ${RISK_WHY_MAX} characters>"}`;

const levelLegend = (d: RiskDimension) => RISK_LEVELS.map((l) => `${l} = ${RISK_WORDS[d].levels[l]}`).join("; ");
/** Every dimension's level words in one line, for the Steward's brief: the one place they are written is RISK_WORDS. */
export const riskLegend = (): string =>
	RISK_DIMENSIONS.map((d) => `\`${d}\` (${RISK_WORDS[d].label}: ${levelLegend(d)})`).join("; ");

function parseRating(d: RiskDimension, x: unknown): RiskRating {
	if (!x || typeof x !== "object" || Array.isArray(x)) throw Error(`ask: risk.${d} must be an object: ${SHAPE}`);
	const r = x as Record<string, unknown>;
	const extra = Object.keys(r).filter((k) => k !== "level" && k !== "why");
	if (extra.length)
		throw Error(`ask: risk.${d} has ${extra.map((k) => `"${k}"`).join(", ")}; give only "level" and "why"`);
	if (!RISK_LEVELS.includes(r.level as RiskLevel))
		throw Error(`ask: risk.${d}.level must be "low", "medium" or "high" (${RISK_WORDS[d].label}: ${levelLegend(d)})`);
	const why = typeof r.why === "string" ? r.why.trim() : "";
	if (!why || why.length > RISK_WHY_MAX || /[\r\n]/.test(why))
		throw Error(`ask: risk.${d}.why must be one line of 1-${RISK_WHY_MAX} characters saying why it is ${r.level}`);
	return { level: r.level as RiskLevel, why };
}

/** A checked risk declaration, or the first thing wrong with it in words that name the fix. Exactly the seven keys: no score, no extras. */
export function parseRisk(raw: unknown): RiskDeclaration {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error(`ask: "risk" must be an object: ${SHAPE}`);
	const o = raw as Record<string, unknown>;
	const unknown = Object.keys(o).filter((k) => !(RISK_DIMENSIONS as readonly string[]).includes(k));
	if (unknown.length)
		throw Error(
			`ask: "risk" has ${unknown.map((k) => `"${k}"`).join(", ")}, which is not a dimension (there is no overall score); ${SHAPE}`,
		);
	const missing = RISK_DIMENSIONS.filter((d) => !Object.hasOwn(o, d));
	if (missing.length) throw Error(`ask: "risk" is missing ${missing.join(", ")}; ${SHAPE}`);
	return Object.fromEntries(RISK_DIMENSIONS.map((d) => [d, parseRating(d, o[d])])) as RiskDeclaration;
}

/** The tags that make a question an approval, which must carry a risk declaration. */
const APPROVAL_TAG = /^\s*(approval|release|deploy|review)\s*$/i;
const PR_URL = /https?:\/\/[^\s)>\]]+\/(?:pull|pulls|merge_requests)\/\d+/i;
const PR_TITLE = /\b(?:PR|pull request|MR|merge request)\s*#\d+/i;

/**
 * Pure: whether a question is an approval and so needs a risk declaration: its tag is Approval, Release, Deploy or Review, or it points at
 * a pull request (a PR address in its title, context, details or a link, or "PR #n" in its title).
 */
export function isApprovalAsk(q: {
	tag?: string | undefined;
	title?: string | undefined;
	context?: string | undefined;
	details?: string | undefined;
	evidence?: { url?: string | undefined }[] | undefined;
}): boolean {
	if (APPROVAL_TAG.test(q.tag ?? "")) return true;
	if (PR_TITLE.test(q.title ?? "")) return true;
	return [q.title, q.context, q.details, ...(q.evidence ?? []).map((e) => e.url)].some(
		(s) => typeof s === "string" && PR_URL.test(s),
	);
}

type RiskAxis = { key: RiskDimension; label: string; level: RiskLevel; words: string; why: string };
export type RiskView = { flagged: boolean; chip?: string; axes: RiskAxis[] };

/** Pure: what both views draw for a declaration: one axis per dimension with its level words, and the flag. Undefined when there is none. */
export function riskView(decl: LooseDeclaration): RiskView | undefined {
	if (!decl || typeof decl !== "object") return undefined;
	const axes = RISK_DIMENSIONS.flatMap((key): RiskAxis[] => {
		const r = decl[key];
		if (!r || !RISK_LEVELS.includes(r.level as RiskLevel)) return [];
		const level = r.level as RiskLevel;
		return [
			{ key, label: RISK_WORDS[key].label, level, words: RISK_WORDS[key].levels[level], why: String(r.why ?? "") },
		];
	});
	if (!axes.length) return undefined;
	const chip = riskChip(decl);
	return { flagged: chip !== undefined, ...(chip ? { chip } : {}), axes };
}

/** Why a question counts as an approval, for the refusal: its tag, or the pull request it points at. */
const approvalWhy = (tag: string | undefined) =>
	APPROVAL_TAG.test(tag ?? "") ? `its tag is ${tag?.trim()}` : "it points at a pull request";

/**
 * The risk declaration an ask carries, checked: required on an approval (`isApprovalAsk`), refused on an idea and on a secret (a secret
 * is entered in its thread, never approved, and its text never leaves that thread), optional on anything else. A missing, partial or off-scale one is refused in words that name the fix.
 */
export function parseAskRisk(
	raw: unknown,
	q: Parameters<typeof isApprovalAsk>[0] & { kind: string; secret: boolean },
): RiskDeclaration | undefined {
	const given = raw !== undefined && raw !== null;
	if (q.kind === "idea") {
		if (given) throw Error('ask: an idea carries no "risk" declaration (that is for approvals); drop "risk"');
		return undefined;
	}
	if (q.secret) {
		if (given)
			throw Error(
				'ask: a secret carries no "risk" declaration (it is entered in its thread, not approved); drop "risk"',
			);
		return undefined;
	}
	if (given) return parseRisk(raw);
	if (isApprovalAsk(q))
		throw Error(
			`ask: this is an approval (${approvalWhy(q.tag)}), so it needs a "risk" declaration: ${SHAPE}. There is no overall score.`,
		);
	return undefined;
}

/** What the asker recommends the owner do with an approval: required when the flag fires, optional otherwise. */
export type Recommendation = { action: "approve" | "reject" | "modify"; why: string; modify?: string };
const ACTIONS = ["approve", "reject", "modify"] as const;
const RECOMMENDATION_SHAPE =
	'{"action": "approve"|"reject"|"modify", "why": "<1-200 characters>", "modify": "<what to change, when action is modify>"}';

/** A checked recommendation, or the first thing wrong with it, naming the fix. */
function parseRecommendation(raw: unknown): Recommendation {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw Error(`ask: "recommendation" must be an object: ${RECOMMENDATION_SHAPE}`);
	const r = raw as Record<string, unknown>;
	const extra = Object.keys(r).filter((k) => k !== "action" && k !== "why" && k !== "modify");
	if (extra.length)
		throw Error(`ask: "recommendation" has ${extra.map((k) => `"${k}"`).join(", ")}; give only action, why and modify`);
	if (!ACTIONS.includes(r.action as Recommendation["action"]))
		throw Error(`ask: recommendation.action must be "approve", "reject" or "modify": ${RECOMMENDATION_SHAPE}`);
	const why = typeof r.why === "string" ? r.why.trim() : "";
	if (!why || why.length > 200) throw Error("ask: recommendation.why must be 1-200 characters saying why");
	const modify = typeof r.modify === "string" ? r.modify.trim() : "";
	if (r.action === "modify" && (!modify || modify.length > 300))
		throw Error('ask: recommendation.action is "modify", so "modify" must say what to change (1-300 characters)');
	if (r.action !== "modify" && r.modify !== undefined)
		throw Error('ask: recommendation "modify" is only for action "modify"; drop it or change the action');
	return { action: r.action as Recommendation["action"], why, ...(modify ? { modify } : {}) };
}

/**
 * The recommendation an ask carries, checked: required when the declaration crosses the flag rule (the principal's standing rule,
 * 2026-12-13), optional otherwise, refused on a secret (its text never leaves its thread).
 */
export function parseAskRecommendation(
	raw: unknown,
	q: { risk: RiskDeclaration | undefined; secret: boolean },
): Recommendation | undefined {
	const given = raw !== undefined && raw !== null;
	if (q.secret) {
		if (given) throw Error('ask: a secret carries no "recommendation"; drop it');
		return undefined;
	}
	if (given) return parseRecommendation(raw);
	const chip = riskChip(q.risk);
	if (chip)
		throw Error(
			`ask: the risk declaration is flagged (${chip}), so it needs a "recommendation": ${RECOMMENDATION_SHAPE}. Say whether to approve, reject or modify it, and why.`,
		);
	return undefined;
}
