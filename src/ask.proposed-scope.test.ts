/** `proposedScope` on a question (#178): the scope the save offer's picker starts from. It needs a proposedRuling and a scope that parses. */
import { describe, expect, test } from "bun:test";
import { parseAsk } from "./ask-parse.ts";
import { base, NOW } from "./testing/ask-fixtures.ts";

describe("proposedScope on a question", () => {
	test("a repo, a bare owner/name, or everywhere is kept as a scope", () => {
		expect(parseAsk({ ...base, proposedScope: "repo:acme/site" }, "Q-abc12", NOW).proposedScope).toBe("repo:acme/site");
		expect(parseAsk({ ...base, proposedScope: "acme/site" }, "Q-abc12", NOW).proposedScope).toBe("repo:acme/site");
		expect(parseAsk({ ...base, proposedScope: "everywhere" }, "Q-abc12", NOW).proposedScope).toBe("everywhere");
	});
	test("absent, the question carries none", () => {
		expect(parseAsk(base, "Q-abc12", NOW)).not.toHaveProperty("proposedScope");
	});
	test("refused without a proposedRuling, or when it is not a scope", () => {
		const { proposedRuling: _, ...noRuling } = base as Record<string, unknown>;
		expect(() => parseAsk({ ...noRuling, proposedScope: "everywhere" }, "Q-abc12", NOW)).toThrow(
			"proposedScope needs a proposedRuling",
		);
		expect(() => parseAsk({ ...base, proposedScope: "nowhere" }, "Q-abc12", NOW)).toThrow(/^ask: proposedScope /);
	});
});
