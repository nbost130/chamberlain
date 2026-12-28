/**
 * The phone dock as a bottom sheet (#257, Nathan 2026-12-27): it starts on the recommended choice alone, with a grabber; the grabber, "N more"
 * or a swipe up shows every choice, and a swipe down folds it again. Each new item starts folded.
 */
import { describe, expect, test } from "bun:test";
import { phoneItem, phonePage } from "../testing/web-phone-dock-fixtures.ts";

type Page = Awaited<ReturnType<typeof phonePage>>;
const taps = (p: Page) => (p.app.innerHTML as string).match(/data-tap="\d"/g) ?? [];
/** A swipe on the dock from y=500 by `dy` pixels (negative is up), with the dock scrolled `top` into its choices. */
async function swipe(p: Page, dy: number, top = 0) {
	p.on["app:touchstart"]?.({ target: { closest: () => ({ scrollTop: top }) }, touches: [{ clientY: 500 }] });
	p.on["app:touchend"]?.({ changedTouches: [{ clientY: 500 + dy }] });
	await p.settle();
}
const three = () => phoneItem({ options: [{ label: "Squash" }, { label: "Merge commit" }, { label: "Rebase" }] });

describe("the dock starts on the recommended choice", () => {
	test("folded: the recommended choice alone, a grabber that says it opens, and how many more there are", async () => {
		const p = await phonePage([three()]);
		expect(taps(p)).toEqual(['data-tap="0"']);
		expect(p.app.innerHTML).toContain(
			'class="grab" data-act="dock-toggle" aria-expanded="false" aria-label="Show all 3 choices"',
		);
		expect(p.app.innerHTML).toContain('data-act="dock-toggle" aria-expanded="false">2 more choices');
		expect(p.app.innerHTML).toContain('<div class="dock" role="group" aria-label="Answer">');
	});

	test("the grabber or N more opens it to every choice; the grabber folds it again", async () => {
		for (const how of ["grab", "more"]) {
			const p = await phonePage([three()]);
			await p.tap({ act: "dock-toggle", how });
			expect(taps(p), how).toEqual(['data-tap="0"', 'data-tap="1"', 'data-tap="2"']);
			expect(p.app.innerHTML).toContain('<div class="dock open"');
			expect(p.app.innerHTML).toContain('aria-expanded="true" aria-label="Show only the recommended choice"');
			expect(p.app.innerHTML).not.toContain("more choices");
			await p.tap({ act: "dock-toggle" });
			expect(taps(p), how).toEqual(['data-tap="0"']);
		}
	});

	test("a swipe up opens it and a swipe down folds it; a short swipe does neither", async () => {
		const p = await phonePage([three()]);
		await swipe(p, -20);
		expect(taps(p)).toHaveLength(1);
		await swipe(p, -80);
		expect(taps(p)).toHaveLength(3);
		await swipe(p, -80);
		expect(taps(p), "up on an open sheet keeps it open").toHaveLength(3);
		await swipe(p, 20);
		expect(taps(p)).toHaveLength(3);
		await swipe(p, 80);
		expect(taps(p)).toHaveLength(1);
	});

	test("a swipe down in an open sheet scrolled into its choices scrolls it; it does not fold", async () => {
		const p = await phonePage([three()]);
		await swipe(p, -80);
		await swipe(p, 80, 120);
		expect(taps(p)).toHaveLength(3);
	});

	test("with no recommendation, or one choice only, it starts open and has no grabber", async () => {
		for (const over of [{ recommended: undefined }, { options: [{ label: "Ship it" }] }]) {
			const p = await phonePage([phoneItem(over)]);
			expect(taps(p).length, JSON.stringify(over)).toBe((over.options ?? [0, 1]).length);
			expect(p.app.innerHTML).not.toContain('class="grab"');
			await swipe(p, 80);
			expect(taps(p).length).toBe((over.options ?? [0, 1]).length);
		}
	});

	test("each new item starts folded, whatever the last one was", async () => {
		const p = await phonePage([three(), { ...three(), id: "Q-dock2", title: "Next one" }]);
		await p.tap({ act: "dock-toggle" });
		await p.tap({ tap: "2" });
		expect(p.app.innerHTML).toContain('<h1 tabindex="-1">Next one</h1>');
		expect(taps(p)).toEqual(['data-tap="0"']);
	});
});
