/** Risk declarations for tests: every dimension low, with any of them overridden. */
import { RISK_DIMENSIONS, type RiskDeclaration, type RiskLevel } from "../core/items/risk.ts";

export const declaration = (over: Partial<Record<(typeof RISK_DIMENSIONS)[number], RiskLevel>> = {}): RiskDeclaration =>
	Object.fromEntries(
		RISK_DIMENSIONS.map((d) => [d, { level: over[d] ?? "low", why: `${d} is ${over[d] ?? "low"} for this change` }]),
	) as RiskDeclaration;

/** A complete declaration that crosses no line: what an ordinary approval carries in tests that are not about risk. */
export const RISK_LOW = declaration();
