/**
 * A declaration (and its recommendation) as plain markdown, for a pull request body or any other text a person reads: the flag line, one
 * table row per dimension in words, and the recommendation. No overall score, and no markup beyond markdown.
 */
import { RISK_DIMENSIONS, RISK_WORDS, type RiskDeclaration, riskChip } from "./model.ts";
import type { Recommendation } from "./validate.ts";

/** One line of text, safe in a markdown table cell: no line breaks, pipes and backslashes escaped, no inline HTML. */
const cell = (s: string) =>
	s
		.replace(/[\r\n]+/g, " ")
		.replace(/\\/g, "\\\\")
		.replace(/\|/g, "\\|")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.trim();

const ACTION_WORD: Readonly<Record<Recommendation["action"], string>> = {
	approve: "Approve",
	reject: "Reject",
	modify: "Modify",
};

function recommendationLines(rec: Recommendation): string[] {
	const lines = [`**Recommendation: ${ACTION_WORD[rec.action]}.** ${cell(rec.why)}`];
	if (rec.modify) lines.push(`Change: ${cell(rec.modify)}`);
	return lines;
}

/** Pure: the markdown for a checked declaration and, when there is one, its recommendation. */
export function renderRiskMarkdown(decl: RiskDeclaration, rec?: Recommendation): string {
	const chip = riskChip(decl);
	const head = chip ? `**Flagged.** ${chip}` : "Not flagged.";
	const rows = RISK_DIMENSIONS.map((d) => {
		const { level, why } = decl[d];
		return `| ${RISK_WORDS[d].label} | ${level} | ${RISK_WORDS[d].levels[level]} | ${cell(why)} |`;
	});
	const table = ["| Dimension | Level | Means | Why |", "| --- | --- | --- | --- |", ...rows];
	return ["### Risk", "", head, "", ...table, ...(rec ? ["", ...recommendationLines(rec)] : [])].join("\n");
}
