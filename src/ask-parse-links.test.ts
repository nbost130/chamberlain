import { expect, test } from "bun:test";
import { parseAsk } from "./ask-parse.ts";
import { splitQueue } from "./core/items/questions-wake.ts";
import { mk, NOW, refuses } from "./testing/ask-fixtures.ts";

const REVIEW = { kind: "review", context: "- Merged: yes", options: ["Acknowledge", "Dig in"], recommended: 0 };

test("supersedes is a list of question ids, [] allowed, and closesWith names exactly one pull request or issue", () => {
	expect(mk({ supersedes: ["Q-old11"] }).supersedes).toEqual(["Q-old11"]);
	expect(mk({ supersedes: [] }).supersedes).toEqual([]);
	expect(mk({})).not.toHaveProperty("supersedes");
	refuses({ supersedes: "Q-old11" }, "list of question ids");
	refuses({ supersedes: ["not an id"] }, "list of question ids");
	expect(mk({ closesWith: { pr: "owner/repo#12" } }).closesWith).toEqual({ pr: "owner/repo#12" });
	expect(mk({ closesWith: { issue: "owner/repo#3" } }).closesWith).toEqual({ issue: "owner/repo#3" });
	refuses({ closesWith: { pr: "owner/repo#12", issue: "owner/repo#3" } }, "closesWith");
	refuses({ closesWith: { pr: "12" } }, "closesWith");
	refuses({ closesWith: "owner/repo#12" }, "closesWith");
});

test("a review is silent like an idea: never urgent, never an approval, never secret", () => {
	const q = parseAsk({ ...mk({}), ...REVIEW, proposedRuling: undefined }, "Q-rev11", NOW);
	expect(q.kind).toBe("review");
	expect(q.urgent).toBeFalsy();
	for (const over of [{ urgent: true }, { tag: "Approval" }])
		expect(() => parseAsk({ ...REVIEW, title: "t", thread: "t", server: "s", ...over }, "Q-rev22", NOW)).toThrow(
			/review/,
		);
});

test("splitQueue separates blocking decisions, ideas and reviews", () => {
	const items = [
		{ kind: "product" },
		{ kind: "idea" },
		{ kind: "review" },
		{ kind: "only-you" },
		{ kind: "review" },
	] as const;
	const split = splitQueue([...items]);
	expect(split.items.map((i) => i.kind)).toEqual(["product", "only-you"]);
	expect(split.ideas).toHaveLength(1);
	expect(split.reviews).toHaveLength(2);
});
