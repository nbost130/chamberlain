/**
 * The risk model's public face: a seven-dimension declaration with level words, the one flag rule, the recommendation a flagged
 * declaration carries, validation, the radar's geometry, and a markdown rendering. Nothing in src/risk/ imports from outside it.
 */
export { renderRiskMarkdown } from "./markdown.ts";
export {
	levelLegend,
	RISK_DIMENSIONS,
	RISK_LEVELS,
	RISK_WORDS,
	type RiskAssessment,
	type RiskDeclaration,
	type RiskDimension,
	type RiskLevel,
	riskChip,
	riskFlag,
	riskLegend,
} from "./model.ts";
export { type RadarGeometry, radarGeometry } from "./radar.ts";
export { parseRecommendation, parseRisk, type Recommendation, RISK_SHAPE, requireRecommendation } from "./validate.ts";
export { type RiskView, riskView } from "./view.ts";
