/** The Steward brief's rulings instructions (#178): scope, until-closed, and the rulings every builder or butler brief carries. */
import { describe, expect, test } from "bun:test";
import { base } from "../../testing/core-brief-fixtures.ts";
import { stewardBrief } from "./brief.ts";

describe("the Steward brief on ruling scope", () => {
	const b = stewardBrief(base);
	test("every builder or butler brief carries the output of `rulings --for <repo> --render`, read from the one store", () => {
		expect(b).toMatch(
			/Every brief you write for a builder or butler carries the standing rulings that reach it: paste the output of `[^`]*rulings(?:-cli\.ts)? --for <owner\/repo> --render`/,
		);
		expect(b).toContain("`--for everywhere` when it works on no repository");
		expect(b).toContain("never copy rulings into a file of your own");
	});
	test("names the scope flags, says the Steward may propose a scope but never widen one, and names until-closed", () => {
		expect(b).toContain("`--scope <owner/repo>`");
		expect(b).toContain("`--scope everywhere` for every agent (only with `--stated-in-chat`");
		expect(b).toContain("you may propose a scope, never widen one");
		expect(b).toMatch(/ruling(?:\.ts)? scope <id> <scope> \[--stated-in-chat "<their words>"\]/);
		expect(b).toContain("`--until-closed <owner/repo#n>`");
		expect(b).toContain("put `proposedScope` beside `proposedRuling` in ask");
	});
	test("relayed chat words go to the auto-offer, which never saves a ruling", () => {
		expect(b).toMatch(/rulings(?:-cli\.ts)? heard "<their exact words>"/);
		expect(b).toContain("it never saves one");
	});
});
