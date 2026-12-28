/**
 * The full queue page's buttons (static/app.css): Answer and Not now sit first in the one row of buttons along an item's bottom edge, only a little
 * bigger than the small ones beside them (Nathan, 2026-11-15, undoing the large Answer button of #56). The inline view does the same
 * (inline-buttons.test.ts); the row's order is queue-actions-view.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

describe("the Answer button is only a little bigger than the buttons beside it", () => {
	const css = readFileSync(new URL("./static/app.css", import.meta.url), "utf8");
	const px = (rule: string, prop: string) => Number(new RegExp(`${prop}: (\\d+)px`).exec(rule)![1]);
	test("a few px taller and at most 1px larger type than .mini, not the large size of #56; on a touch screen 44px against .mini's 40px", () => {
		const answer = css.match(/\.btn-answer \{([^}]*)\}/)![1]!;
		const mini = css.match(/\.mini \{([^}]*)\}/)![1]!;
		const dh = px(answer, "min-height") - px(mini, "min-height");
		expect(dh).toBeGreaterThan(0);
		expect(dh).toBeLessThanOrEqual(6);
		expect(px(answer, "font-size") - px(mini, "font-size")).toBeLessThanOrEqual(1);
		expect(px(answer, "min-height")).toBeLessThan(48);
		expect(css).toMatch(
			/@media \(pointer: coarse\) \{ \.mini \{ min-height: 40px; \} \.item-actions \.btn-answer, \.item-actions \.btn-ghost \{ min-height: 44px; \} \}/,
		);
	});
	// Nathan, 2026-12-27 (#246), superseding the 2026-11-15 "same row on a phone" ruling: a phone answers from the dock (phone-dock.test.ts).
	test("desktop keeps the one row; a phone hides it on the item screen and draws the dock in its place", () => {
		expect(css).not.toMatch(/\.item-actions \.lead \{ display: none/);
		const phone = css.slice(css.indexOf("/* ---- theme switch, header health dot"));
		expect(phone).toMatch(/\.dock, \.sheet-back, \.mtop \.more, \.rgrid, \.held \{ display: none; \}/);
		expect(phone).toMatch(
			/@media \(max-width: 760px\) \{[\s\S]*\.detail > fieldset\.answer, \.detail > \.item-actions, \.detail > \.snooze-panel \{ display: none; \}/,
		);
		expect(phone).toMatch(
			/@media \(max-width: 760px\) \{[\s\S]*\.dock \{ display: flex;[^}]*position: sticky; bottom: 0;/,
		);
	});
	test("[hidden] still hides a flex button and a flex stack, so Confirm and retire can disappear (#185)", () => {
		expect(css).toMatch(/\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
		expect(css).toMatch(/\.btn-sm \{[^}]*display:\s*inline-flex/);
		expect(css).toMatch(/\.stack \{[^}]*display:\s*flex/);
	});
});
