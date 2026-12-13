/** What a view draws for a declaration: one axis per dimension in words, the flag and its chip, and the radar's geometry. No overall score. */
import {
	type LooseDeclaration,
	RISK_DIMENSIONS,
	RISK_LEVELS,
	RISK_WORDS,
	type RiskDimension,
	type RiskLevel,
	riskChip,
} from "./model.ts";
import { type RadarGeometry, radarGeometry } from "./radar.ts";

type RiskAxis = { key: RiskDimension; label: string; level: RiskLevel; words: string; why: string };
export type RiskView = { flagged: boolean; chip?: string; axes: RiskAxis[]; radar: RadarGeometry };

/** The dimensions a stored declaration rates on the scale, in the radar's order, in words. A partial one gives fewer. */
function riskAxes(decl: LooseDeclaration): RiskAxis[] {
	if (!decl || typeof decl !== "object") return [];
	return RISK_DIMENSIONS.flatMap((key): RiskAxis[] => {
		const r = decl[key];
		if (!r || !RISK_LEVELS.includes(r.level as RiskLevel)) return [];
		const level = r.level as RiskLevel;
		return [
			{ key, label: RISK_WORDS[key].label, level, words: RISK_WORDS[key].levels[level], why: String(r.why ?? "") },
		];
	});
}

/** Pure: the view of a declaration, or undefined when it rates nothing. */
export function riskView(decl: LooseDeclaration): RiskView | undefined {
	const axes = riskAxes(decl);
	if (!axes.length) return undefined;
	const chip = riskChip(decl);
	return { flagged: chip !== undefined, ...(chip ? { chip } : {}), axes, radar: radarGeometry(axes) };
}
