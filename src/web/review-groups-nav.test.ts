/**
 * Moving through the Reviews tab's repository groups (#261, Sol review). A review in a folded group is out of sight, so J and K, folding the
 * selected review's group, Not now, Dismiss, an answer and the phone's next item all pass over it. One repository spelled two ways is one group.
 */
import { describe, expect, test } from "bun:test";
import { phoneItem, phonePage } from "../testing/web-phone-dock-fixtures.ts";
import { item, page } from "../testing/web-queue-actions-view-fixtures.ts";

const review = (id: string, repo?: string, over: Record<string, unknown> = {}) =>
	item(id, { kind: "review", urgent: false, title: `Review ${id}`, ...(repo ? { repo } : {}), ...over });
/** Listed by group: acme/a (Q-a1, Q-a2), acme/b (Q-b1, Q-b2), then Other (Q-o1). */
const start = () => [
	review("Q-a1", "acme/a"),
	review("Q-b1", "acme/b"),
	review("Q-a2", "acme/a"),
	review("Q-b2", "acme/b"),
	review("Q-o1"),
];
/** The Reviews tab with acme/b folded and Q-a2 selected. `gone` lists the reviews the server has settled, as its next read leaves them out. */
const foldedB = async () => {
	const gone = new Set<string>();
	const p = await page(() => ({ items: [], reviews: start().filter((r) => !gone.has(r.id)) }), {
		reply: (path) => {
			const id = /^\/api\/items\/([^/]+)\/(dismiss|answer)$/.exec(path)?.[1];
			if (id) gone.add(id);
			return { json: { ok: true, to: "thread" } };
		},
	});
	await p.tap({ list: "reviews" });
	await p.key("j");
	await p.tap({ act: "rgroup-toggle", repo: "acme/b" });
	return p;
};
const selected = (html: string) =>
	/data-sel="\d+" aria-current="true">[\s\S]*?<span class="title">([^<]*)<\/span>/.exec(html)?.[1];

describe("moving through folded review groups", () => {
	test("J and K pass over a folded group's reviews, and stop at the ends", async () => {
		const p = await foldedB();
		expect(selected(p.html())).toBe("Review Q-a2");
		await p.key("j");
		expect(selected(p.html())).toBe("Review Q-o1");
		await p.key("j");
		expect(selected(p.html())).toBe("Review Q-o1");
		await p.key("k");
		expect(selected(p.html())).toBe("Review Q-a2");
		await p.key("k");
		await p.key("k");
		expect(selected(p.html())).toBe("Review Q-a1");
	});

	test("folding the selected review's group selects the next review in sight", async () => {
		const p = await page(() => ({ items: [], reviews: start() }));
		await p.tap({ list: "reviews" });
		await p.key("j");
		await p.key("j");
		expect(selected(p.html())).toBe("Review Q-b1");
		await p.tap({ act: "rgroup-toggle", repo: "acme/b" });
		expect(selected(p.html())).toBe("Review Q-o1");
	});

	test("Not now goes on to the next review in sight, not into the folded group", async () => {
		const p = await foldedB();
		await p.tap({ act: "not-now" });
		expect(p.calls.map((c) => c.path)).toEqual(["/api/items/Q-a2/not-now"]);
		expect(selected(p.html())).toBe("Review Q-o1");
	});

	test("Dismiss and an answer go on to the next review in sight once the server has settled theirs", async () => {
		for (const act of ["dismiss", "answer"]) {
			const p = await foldedB();
			await p.tap({ act });
			expect(p.calls.map((c) => c.path)).toEqual([`/api/items/Q-a2/${act}`]);
			expect(selected(p.html()), act).toBe("Review Q-o1");
		}
	});

	test("the phone's next item after a tap skips a folded group", async () => {
		const r = (id: string, repo: string) =>
			phoneItem({ id, kind: "review", title: `Review ${id}`, repo, batchable: false });
		const p = await phonePage([r("Q-a1", "acme/a"), r("Q-b1", "acme/b"), r("Q-c1", "acme/c")]);
		await p.tap({ nav: "/" });
		await p.tap({ act: "rgroup-toggle", repo: "acme/b" });
		await p.tap({ nav: "/item/Q-a1" });
		expect(p.app.innerHTML).toContain('<h1 tabindex="-1">Review Q-a1</h1>');
		await p.tap({ tap: "0" });
		expect(p.location.pathname).toBe("/item/Q-c1");
		expect(p.app.innerHTML).toContain('<h1 tabindex="-1">Review Q-c1</h1>');
	});
});

describe("repository names that differ only in case", () => {
	test("are one group, named as its first review spells it, and its Accept takes them all", async () => {
		const p = await page(
			() => ({
				items: [],
				reviews: [review("Q-c1", "Acme/Widget"), review("Q-c2", "acme/widget"), review("Q-c3", "ACME/WIDGET")],
			}),
			{ reply: (_path, body) => ({ json: { answered: body.ids, skipped: [] } }) },
		);
		await p.tap({ list: "reviews" });
		expect([...p.html().matchAll(/<span class="rg-name">([^<]*)<\/span>/g)].map((m) => m[1])).toEqual(["Acme/Widget"]);
		expect(p.html()).toContain('aria-label="Accept 3 reviews in Acme/Widget"');
		await p.tap({ act: "rgroup-accept", repo: "acme/widget" });
		expect(p.calls.map((c) => c.body.ids)).toEqual([["Q-c1", "Q-c2", "Q-c3"]]);
		expect(p.toast.textContent).toBe("Accepted 3 in Acme/Widget.");
	});
});
