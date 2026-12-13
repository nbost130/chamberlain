/** The Steward's brief (#177): the risk declaration an approval carries, the line that sends it to the principal, and the option-quality rule. */
import { describe, expect, test } from "bun:test";
import { RISK_DIMENSIONS, RISK_LEVELS, RISK_WORDS } from "../../risk/index.ts";
import { base } from "../../testing/core-brief-fixtures.ts";
import { stewardBrief } from "./brief.ts";

describe("stewardBrief: decision quality", () => {
	const b = stewardBrief(base);
	test("an approval carries all seven dimensions, every level's words, and no overall score", () => {
		expect(b).toContain("an ask tagged Approval, Release, Deploy or Review, or one that points at a pull request");
		for (const d of RISK_DIMENSIONS)
			for (const l of RISK_LEVELS) expect(b).toContain(`${l} = ${RISK_WORDS[d].levels[l]}`);
		expect(b).toContain("There is no overall score: never sum them or write one.");
	});
	test("a declaration over the line goes to the principal, even where the rights would let the Steward decide; the flag never lets it decide", () => {
		expect(b).toContain(
			"When undo, sensitivity or evidence is high, or two or more dimensions are high, the item is flagged",
		);
		expect(b).toContain(
			"A thread question or PR whose declaration crosses that line goes to Ada, even where the decision rights or a ruling would otherwise let you decide it.",
		);
		expect(b).toContain("The flag only ever adds escalation: it never lets you decide anything.");
		expect(b).toContain('"recommendation": {"action": "approve"|"reject"|"modify"');
		expect(b).toContain("which ask refuses a flagged item without");
	});
	test("the option-quality rule, in close to Infinitary's words, and the tradeoff rows", () => {
		expect(b).toContain(
			"Every option must be one Ada would seriously consider: it gets something the others do not and gives something up; its label or its tradeoff row says both.",
		);
		expect(b).toContain(
			"Ask only for Ada's part: what they want, a consent, a sign-in. What the crew already decided is a fact in context, never a button.",
		);
		expect(b).toContain('"tradeoffs": {"<concern>": "high"|"medium"|"low"}');
	});
});
