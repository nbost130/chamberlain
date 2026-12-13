/**
 * Checking a risk declaration and a recommendation as they arrive from outside (JSON a thread or a person wrote). Each refusal is the first
 * thing wrong, in words that name the fix. Callers add their own prefix to the message.
 */
import {
	levelLegend,
	RISK_DIMENSIONS,
	RISK_LEVELS,
	RISK_WORDS,
	type RiskDeclaration,
	type RiskDimension,
	type RiskLevel,
	type RiskRating,
	riskChip,
} from "./model.ts";

const RISK_WHY_MAX = 100;
const REC_WHY_MAX = 200;
const REC_MODIFY_MAX = 300;

/** The declaration's shape in words, for refusals and instructions. */
export const RISK_SHAPE = `rate all seven (${RISK_DIMENSIONS.join(", ")}), each {"level": "low"|"medium"|"high", "why": "<one line, at most ${RISK_WHY_MAX} characters>"}`;

function parseRating(d: RiskDimension, x: unknown): RiskRating {
	if (!x || typeof x !== "object" || Array.isArray(x)) throw Error(`risk.${d} must be an object: ${RISK_SHAPE}`);
	const r = x as Record<string, unknown>;
	const extra = Object.keys(r).filter((k) => k !== "level" && k !== "why");
	if (extra.length) throw Error(`risk.${d} has ${extra.map((k) => `"${k}"`).join(", ")}; give only "level" and "why"`);
	if (!RISK_LEVELS.includes(r.level as RiskLevel))
		throw Error(`risk.${d}.level must be "low", "medium" or "high" (${RISK_WORDS[d].label}: ${levelLegend(d)})`);
	const why = typeof r.why === "string" ? r.why.trim() : "";
	if (!why || why.length > RISK_WHY_MAX || /[\r\n\u2028\u2029]/.test(why))
		throw Error(`risk.${d}.why must be one line of 1-${RISK_WHY_MAX} characters saying why it is ${r.level}`);
	return { level: r.level as RiskLevel, why };
}

/** A checked risk declaration, or the first thing wrong with it. Exactly the seven keys: no score, no extras. */
export function parseRisk(raw: unknown): RiskDeclaration {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error(`"risk" must be an object: ${RISK_SHAPE}`);
	const o = raw as Record<string, unknown>;
	const unknown = Object.keys(o).filter((k) => !(RISK_DIMENSIONS as readonly string[]).includes(k));
	if (unknown.length)
		throw Error(
			`"risk" has ${unknown.map((k) => `"${k}"`).join(", ")}, which is not a dimension (there is no overall score); ${RISK_SHAPE}`,
		);
	const missing = RISK_DIMENSIONS.filter((d) => !Object.hasOwn(o, d));
	if (missing.length) throw Error(`"risk" is missing ${missing.join(", ")}; ${RISK_SHAPE}`);
	return Object.fromEntries(RISK_DIMENSIONS.map((d) => [d, parseRating(d, o[d])])) as RiskDeclaration;
}

/** What the declarer recommends the decider do: approve, reject, or modify (saying what to change), and why. */
export type Recommendation = { action: "approve" | "reject" | "modify"; why: string; modify?: string };
const ACTIONS = ["approve", "reject", "modify"] as const;
const RECOMMENDATION_SHAPE = `{"action": "approve"|"reject"|"modify", "why": "<1-${REC_WHY_MAX} characters>", "modify": "<what to change, when action is modify>"}`;

/** A checked recommendation, or the first thing wrong with it. */
export function parseRecommendation(raw: unknown): Recommendation {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw Error(`"recommendation" must be an object: ${RECOMMENDATION_SHAPE}`);
	const r = raw as Record<string, unknown>;
	const extra = Object.keys(r).filter((k) => k !== "action" && k !== "why" && k !== "modify");
	if (extra.length)
		throw Error(`"recommendation" has ${extra.map((k) => `"${k}"`).join(", ")}; give only action, why and modify`);
	if (!ACTIONS.includes(r.action as Recommendation["action"]))
		throw Error(`recommendation.action must be "approve", "reject" or "modify": ${RECOMMENDATION_SHAPE}`);
	const why = typeof r.why === "string" ? r.why.trim() : "";
	if (!why || why.length > REC_WHY_MAX)
		throw Error(`recommendation.why must be 1-${REC_WHY_MAX} characters saying why`);
	const modify = typeof r.modify === "string" ? r.modify.trim() : "";
	if (r.action === "modify" && (!modify || modify.length > REC_MODIFY_MAX))
		throw Error(
			`recommendation.action is "modify", so "modify" must say what to change (1-${REC_MODIFY_MAX} characters)`,
		);
	if (r.action !== "modify" && r.modify !== undefined)
		throw Error('recommendation "modify" is only for action "modify"; drop it or change the action');
	return { action: r.action as Recommendation["action"], why, ...(modify ? { modify } : {}) };
}

/**
 * A checked recommendation for a declaration: required when the declaration is flagged, optional otherwise. Undefined when none is given
 * and none is needed.
 */
export function requireRecommendation(raw: unknown, decl: RiskDeclaration | undefined): Recommendation | undefined {
	if (raw !== undefined && raw !== null) return parseRecommendation(raw);
	const chip = riskChip(decl);
	if (chip)
		throw Error(
			`the risk declaration is flagged (${chip}), so it needs a "recommendation": ${RECOMMENDATION_SHAPE}. Say whether to approve, reject or modify it, and why.`,
		);
	return undefined;
}
