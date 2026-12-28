import { type RiskAssessment, riskFlag } from "./model.ts";
import type { Recommendation } from "./validate.ts";

export type CommandAssessment = { risk: RiskAssessment; recommendation?: Recommendation };

/** Rate only what the request text supports. Only fixed explanations may leave this function. */
export function assessCommand(request: {
	prompt?: unknown;
	requestKind?: unknown;
	fullAccessOverride?: unknown;
}): CommandAssessment {
	const command = typeof request.prompt === "string" ? request.prompt.trim() : "";
	const fullAccess = Boolean(request.fullAccessOverride);
	const isCommand = request.requestKind === "command";
	const simpleRead = isCommand && !fullAccess && /^(?:pwd|ls)$/.test(command);
	const removal = isCommand && /^rm[ \t]+\S/.test(command);
	const risk: RiskAssessment = {
		blast: simpleRead
			? { level: "low", why: "The shown command lists or prints the current directory." }
			: { level: "unknown", why: "The request does not establish the scope of its effects." },
		undo: simpleRead
			? { level: "low", why: "The shown command has no file writes." }
			: removal
				? { level: "high", why: "The command starts with file removal, which can require recovery from backup." }
				: { level: "unknown", why: "The request does not establish how to reverse its effects." },
		evidence: simpleRead
			? {
					level: "medium",
					why: "The complete command matches a simple directory read. No execution evidence is shown.",
				}
			: { level: "high", why: "The request gives insufficient evidence to verify the command's effects." },
		sensitivity: fullAccess
			? { level: "high", why: "The request includes a full-access override." }
			: { level: "unknown", why: "The working directory, permissions, or data involved are unverified." },
	};
	if (!riskFlag(risk).flagged) return { risk };
	return {
		risk,
		recommendation: {
			action: "modify",
			why: "The approval needs a verified scope before it is safe to grant.",
			modify: "Ask for a narrower request with the exact command, target, and required permissions.",
		},
	};
}
