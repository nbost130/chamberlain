/**
 * The Reviews tab grouped by repository (#261, Nathan 2026-12-27: "Group the reviews by repo and give me a button on each group for accepting
 * them all in that group keep the accept all at the bottom groups should be collapsible"). Against the queue page with stubbed browser globals.
 */
import { describe, expect, test } from "bun:test";
import { item, page } from "../testing/web-queue-actions-view-fixtures.ts";

const review = (id: string, repo?: string, over: Record<string, unknown> = {}) =>
	item(id, { kind: "review", urgent: false, title: `Review ${id}`, ...(repo ? { repo } : {}), ...over });
const REVIEWS = [
	review("Q-r1", "nbost130/chamberlain"),
	review("Q-r2", "Chamber-Hero/memberhero"),
	review("Q-r3"),
	review("Q-r4", "nbost130/chamberlain"),
	review("Q-r5", "Chamber-Hero/memberhero", { batchable: false }),
];
const accepted = (ids: string[]) => ({ json: { answered: ids, skipped: [] } });
const onReviews = async () => {
	const p = await page(() => ({ items: [item("Q-w1")], reviews: REVIEWS }), {
		reply: (path, body) => (path === "/api/accept-all" ? accepted(body.ids) : { json: { ok: true } }),
	});
	await p.tap({ list: "reviews" });
	return p;
};
const names = (html: string) => [...html.matchAll(/<span class="rg-name">([^<]*)<\/span>/g)].map((m) => m[1]);
/** The list's rows in order: number and title. */
const rows = (html: string) =>
	[...html.matchAll(/data-sel="(\d+)"[\s\S]*?<span class="title">([^<]*)<\/span>/g)].map((m) => `${m[1]} ${m[2]}`);
const head = (html: string, repo: string) =>
	new RegExp(
		`<button type="button" class="rg-toggle" data-act="rgroup-toggle" data-repo="${repo}" aria-expanded="(true|false)">`,
	).exec(html)?.[1];

describe("the Reviews tab, grouped by repository", () => {
	test("one group per repository, alphabetical, the reviews with none last as Other; rows numbered down the groups", async () => {
		const p = await onReviews();
		expect(names(p.html())).toEqual(["Chamber-Hero/memberhero", "nbost130/chamberlain", "Other"]);
		expect(rows(p.html())).toEqual([
			"0 Review Q-r2",
			"1 Review Q-r5",
			"2 Review Q-r1",
			"3 Review Q-r4",
			"4 Review Q-r3",
		]);
		expect(p.html()).toContain('<span class="rg-name">nbost130/chamberlain</span><span class="rg-n">2</span>');
	});

	test("a group's Accept counts only its batchable reviews; a group with none has no Accept", async () => {
		const p = await page(() => ({
			items: [],
			reviews: [review("Q-x", "acme/a", { batchable: false }), review("Q-y", "acme/b")],
		}));
		await p.tap({ list: "reviews" });
		expect(p.html()).not.toContain('data-act="rgroup-accept" data-repo="acme/a"');
		expect(p.html()).toContain('data-act="rgroup-accept" data-repo="acme/b" aria-label="Accept 1 review in acme/b"');
	});

	test("a heading folds its group and opens it again; folded, it keeps its count and its Accept, and other rows keep their numbers", async () => {
		const p = await onReviews();
		await p.tap({ act: "rgroup-toggle", repo: "nbost130/chamberlain" });
		expect(head(p.html(), "nbost130/chamberlain")).toBe("false");
		expect(rows(p.html())).toEqual(["0 Review Q-r2", "1 Review Q-r5", "4 Review Q-r3"]);
		expect(p.html()).toContain('<span class="rg-name">nbost130/chamberlain</span><span class="rg-n">2</span>');
		expect(p.html()).toContain('data-act="rgroup-accept" data-repo="nbost130/chamberlain"');
		await p.tap({ act: "rgroup-toggle", repo: "" });
		expect(rows(p.html())).toEqual(["0 Review Q-r2", "1 Review Q-r5"]);
		await p.tap({ act: "rgroup-toggle", repo: "nbost130/chamberlain" });
		expect(head(p.html(), "nbost130/chamberlain")).toBe("true");
		expect(rows(p.html())).toContain("2 Review Q-r1");
	});

	test("a group's Accept reviews and sends only that group's batchable reviews", async () => {
		const p = await onReviews();
		await p.tap({ act: "rgroup-accept", repo: "Chamber-Hero/memberhero" });
		expect(p.html()).toContain("<h3>Accept 1 recommendation in Chamber-Hero/memberhero</h3>");
		await p.tap({ act: "batch-go" });
		expect(p.calls.filter((c) => c.path === "/api/accept-all").map((c) => c.body.ids)).toEqual([["Q-r2"]]);
	});

	test("the Other group's Accept takes the reviews with no repository", async () => {
		const p = await onReviews();
		await p.tap({ act: "rgroup-accept", repo: "" });
		expect(p.html()).toContain("<h3>Accept 1 recommendation in Other</h3>");
		await p.tap({ act: "batch-go" });
		expect(p.calls.filter((c) => c.path === "/api/accept-all").map((c) => c.body.ids)).toEqual([["Q-r3"]]);
	});

	test("Accept all stays at the bottom and still takes every batchable review, folded groups included", async () => {
		const p = await onReviews();
		await p.tap({ act: "rgroup-toggle", repo: "nbost130/chamberlain" });
		expect(p.html()).toMatch(
			/<footer class="mbar q-mbar"><button type="button" class="btn-primary" data-act="accept-all" >Accept 4 recommendations<\/button><\/footer>/,
		);
		await p.tap({ act: "accept-all" });
		await p.tap({ act: "batch-go" });
		expect(p.calls.filter((c) => c.path === "/api/accept-all").map((c) => c.body.ids)).toEqual([
			["Q-r2", "Q-r1", "Q-r4", "Q-r3"],
		]);
	});

	test("the Waiting tab is not grouped by repository", async () => {
		const p = await page(() => ({ items: [item("Q-w1", { repo: "acme/a" })], reviews: REVIEWS }));
		expect(p.html()).not.toContain('class="rgroup"');
	});
});
