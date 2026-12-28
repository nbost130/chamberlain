/**
 * The queue page on a phone, from an item's own screen (static/app.js): every way off the item (Dismiss, Snooze, Direction, Not now) goes on
 * to the next one, or back to the list when none is left. Not now keeps the item, last, so it names the next one itself (Nathan, 2026-12-27);
 * on desktop the item it selects is the one drawn.
 */
import { describe, expect, test } from "bun:test";
import { BUTTONS, item, page, rowOf } from "../testing/web-queue-actions-view-fixtures.ts";

describe("on a phone, from an item's own screen", () => {
	test("settling an item goes on to the next one, or back to the list when none is left", async () => {
		let items = [item("Q-aaaa"), item("Q-bbbb")];
		const p = await page(() => ({ items }), { path: "/item/Q-aaaa" });
		expect(rowOf(p.html())).toEqual(BUTTONS);
		items = [item("Q-bbbb")];
		await p.tap({ act: "dismiss" });
		expect(p.calls.map((c) => c.path)).toEqual(["/api/items/Q-aaaa/dismiss"]);
		expect(p.went).toContain("/item/Q-bbbb");
		items = [];
		await p.tap({ act: "snooze-panel" });
		await p.tap({ snooze: "hour" });
		expect(p.went.at(-1)).toBe("/");
	});

	test("Direction goes on to the next item too", async () => {
		let items = [item("Q-aaaa"), item("Q-bbbb")];
		const p = await page(() => ({ items }), { path: "/item/Q-aaaa" });
		await p.type("note", "do it the simple way");
		items = [item("Q-bbbb")];
		await p.tap({ act: "direction" });
		expect(p.calls.map((c) => c.path)).toEqual(["/api/items/Q-aaaa/direction"]);
		expect(p.went).toContain("/item/Q-bbbb");
	});

	test("Not now puts the item last and goes on to the one after it, never back to the same item (Nathan, 2026-12-27)", async () => {
		let items = [item("Q-aaaa"), item("Q-bbbb"), item("Q-cccc")];
		const p = await page(() => ({ items }), { path: "/item/Q-aaaa" });
		items = [item("Q-bbbb"), item("Q-cccc"), item("Q-aaaa")];
		await p.tap({ act: "not-now" });
		expect(p.calls.map((c) => c.path)).toEqual(["/api/items/Q-aaaa/not-now"]);
		expect(p.went).toContain("/item/Q-bbbb");
		expect(p.went).not.toContain("/item/Q-aaaa");
	});

	test("Not now on the last item wraps to the first; on the only item it goes back to the list", async () => {
		let items = [item("Q-aaaa"), item("Q-bbbb")];
		const last = await page(() => ({ items }), { path: "/item/Q-bbbb" });
		await last.tap({ act: "not-now" });
		expect(last.went).toContain("/item/Q-aaaa");
		items = [item("Q-aaaa")];
		const only = await page(() => ({ items }), { path: "/item/Q-aaaa" });
		await only.tap({ act: "not-now" });
		expect(only.went).toEqual(["/"]);
	});
});

describe("Not now on desktop", () => {
	test("an item that keeps its place after Not now (first of its kind) is not left on screen while the next one is selected: Answer posts for the item shown", async () => {
		let items = [item("Q-aaaa"), item("Q-bbbb", { kind: "ruling" })];
		const p = await page(() => ({ items }));
		items = [item("Q-bbbb", { kind: "ruling" }), item("Q-aaaa")];
		await p.tap({ act: "not-now" });
		expect(p.html()).toContain('<h1 tabindex="-1">Title Q-bbbb</h1>');
		await p.tap({ act: "answer" });
		expect(p.calls.map((c) => c.path)).toEqual(["/api/items/Q-aaaa/not-now", "/api/items/Q-bbbb/answer"]);
	});
});
