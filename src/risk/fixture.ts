/** For tests: a complete declaration, every dimension low unless named, each with a line why. Here so src/risk/'s tests need nothing outside it. */
import { RISK_DIMENSIONS, type RiskDeclaration, type RiskDimension, type RiskLevel } from "./model.ts";

export const decl = (over: Partial<Record<RiskDimension, RiskLevel>> = {}): RiskDeclaration =>
	Object.fromEntries(
		RISK_DIMENSIONS.map((d) => [d, { level: over[d] ?? "low", why: `${d} is ${over[d] ?? "low"} for this change` }]),
	) as RiskDeclaration;
