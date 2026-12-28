/**
 * The risk model: seven dimensions, each rated low, medium or high by whoever did the work, with one line why, and the one rule that flags a
 * declaration. There is no overall level: nothing here sums the seven up. This folder imports nothing from outside itself (risk.test.ts
 * holds it to that), so it can be lifted out whole.
 */

export const RISK_DIMENSIONS = ["blast", "behavior", "undo", "evidence", "sensitivity", "novelty", "deps"] as const;
export type RiskDimension = (typeof RISK_DIMENSIONS)[number];
export const RISK_LEVELS = ["low", "medium", "high"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];
export type RiskRating = { level: RiskLevel; why: string };
export type RiskDeclaration = Record<RiskDimension, RiskRating>;
export type RiskAssessment = Partial<Record<RiskDimension, { level: RiskLevel | "unknown"; why: string }>>;
/** A declaration as storage may hold it: a record written by hand can be partial, so every reader takes this. */
export type LooseDeclaration = Partial<Record<string, Partial<NonNullable<RiskAssessment[RiskDimension]>>>> | undefined;

/** What each dimension is called (and its short radar label), and what each of its levels means. The one place these words are written. */
export const RISK_WORDS: Readonly<
	Record<RiskDimension, { label: string; short: string; levels: Readonly<Record<RiskLevel, string>> }>
> = {
	blast: {
		label: "Blast radius",
		short: "Blast",
		levels: { low: "one area", medium: "a few areas", high: "shared code or many areas" },
	},
	behavior: {
		label: "Behavior",
		short: "Behavior",
		levels: {
			low: "nothing, or a defect corrected",
			medium: "adds something opt-in",
			high: "changes what happens by default",
		},
	},
	undo: {
		label: "Undo",
		short: "Undo",
		levels: {
			low: "revert and done",
			medium: "needs a step (saved data or settings moved)",
			high: "data rewritten, released, or sent outside",
		},
	},
	evidence: {
		label: "Evidence",
		short: "Evidence",
		levels: { low: "shown working end to end", medium: "tests only", high: "not shown" },
	},
	sensitivity: {
		label: "Sensitivity",
		short: "Sensitivity",
		levels: { low: "none", medium: "saved data or settings", high: "sign-ins, keys, payments, or a release" },
	},
	novelty: {
		label: "Novelty",
		short: "Novelty",
		levels: { low: "well-trodden code", medium: "new code beside existing", high: "a new subsystem" },
	},
	deps: {
		label: "Dependencies",
		short: "Deps",
		levels: { low: "none", medium: "updates a package", high: "adds a package" },
	},
};

/** The dimensions that flag a declaration on their own when high. Any two or more highs flag it too. */
const SINGLE_TRIGGERS = ["undo", "sensitivity", "evidence"] as const satisfies readonly RiskDimension[];
type RiskReason = (typeof SINGLE_TRIGGERS)[number] | "two-or-more-high";
export type RiskFlag = { flagged: boolean; reasons: RiskReason[] };

/** The dimensions rated high, in the radar's order. */
function highDimensions(decl: LooseDeclaration): RiskDimension[] {
	if (!decl || typeof decl !== "object") return [];
	return RISK_DIMENSIONS.filter((d) => decl[d]?.level === "high");
}

/**
 * Pure: the flag rule. Flagged when undo is high, OR sensitivity is high, OR evidence is high, OR two or more dimensions are high.
 * `reasons` lists every rule that fired, in that order. No declaration is never flagged; a partial one flags only on what it holds.
 */
export function riskFlag(decl: LooseDeclaration): RiskFlag {
	const highs = highDimensions(decl);
	const reasons: RiskReason[] = SINGLE_TRIGGERS.filter((d) => highs.includes(d));
	if (highs.length >= 2) reasons.push("two-or-more-high");
	return { flagged: reasons.length > 0, reasons };
}

/** Pure: the flag in words, naming the reasons that fired: "Risk: Undo, Sensitivity (2 high)" or "Risk: 2 high (Blast radius, Novelty)". */
export function riskChip(decl: LooseDeclaration): string | undefined {
	const { flagged, reasons } = riskFlag(decl);
	if (!flagged) return undefined;
	const highs = highDimensions(decl);
	const singles = reasons.filter((r) => r !== "two-or-more-high").map((d) => RISK_WORDS[d].label);
	const many = reasons.includes("two-or-more-high");
	if (!singles.length) return `Risk: ${highs.length} high (${highs.map((d) => RISK_WORDS[d].label).join(", ")})`;
	return `Risk: ${singles.join(", ")}${many ? ` (${highs.length} high)` : ""}`;
}

/** One dimension's level words in one line: "low = one area; medium = a few areas; high = shared code or many areas". */
export const levelLegend = (d: RiskDimension): string =>
	RISK_LEVELS.map((l) => `${l} = ${RISK_WORDS[d].levels[l]}`).join("; ");

/** Every dimension's level words in one line, for instructions written to whoever declares the risk. */
export const riskLegend = (): string =>
	RISK_DIMENSIONS.map((d) => `\`${d}\` (${RISK_WORDS[d].label}: ${levelLegend(d)})`).join("; ");
