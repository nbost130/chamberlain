/**
 * The phone's item screen (#246, #257, Nathan 2026-12-27): the answers dock at the bottom, and a tap moves straight on to the next item while the
 * answer is held five seconds behind the top toast's Undo; leaving the page sends a held answer at once. Plus the Deepfield / Tokyo Night switch, saved per device and applied before the first paint
 * (static/theme.js). The server's answer is unchanged: one POST, sent once.
 */
import { describe, expect, test } from "bun:test";
import { phoneItem, phonePage, themeOnLoad } from "../testing/web-phone-dock-fixtures.ts";

describe("the dock answers with one tap, held five seconds behind the top toast", () => {
	test("opened: one tap target per option, the recommended one marked, and the ruling as a switch", async () => {
		const p = await phonePage([phoneItem()]);
		await p.tap({ act: "dock-toggle" });
		const dock = p.app.innerHTML.slice(p.app.innerHTML.indexOf('<div class="dock'));
		expect(dock.match(/data-tap="\d"/g)).toEqual(['data-tap="0"', 'data-tap="1"']);
		expect(dock).toMatch(/class="tap rec-tap"[^>]*data-tap="0"/);
		expect(dock).toContain('role="switch" aria-checked="false" data-act="rule-toggle"');
		expect(dock).toContain('data-act="note-open"');
		expect(dock).toContain('data-act="more"');
	});

	test("a tap sends nothing yet and moves straight on: the next item, unheld, under the top toast with its Undo", async () => {
		const p = await phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
		await p.tap({ tap: "1" });
		expect(p.answers()).toHaveLength(0);
		expect(p.held()).toBe(1);
		expect(p.location.pathname).toBe("/item/Q-dock2");
		expect(p.app.innerHTML).toContain('<h1 tabindex="-1">Next one</h1>');
		expect(p.app.innerHTML).toContain('class="held" data-act="undo"');
		expect(p.app.innerHTML).toContain("Sent “Merge commit”<small>Build: checkout page</small>");
		expect(p.app.innerHTML).not.toMatch(/data-tap="\d" disabled/);
	});

	test("the toast's Undo sends nothing and goes back to the item, with its choices", async () => {
		const p = await phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
		await p.tap({ tap: "1" });
		await p.tap({ act: "undo" });
		expect(p.held()).toBe(0);
		await p.pass(5000);
		expect(p.answers()).toHaveLength(0);
		expect(p.location.pathname).toBe("/item/Q-dock1");
		expect(p.app.innerHTML).toContain('<h1 tabindex="-1">Squash-merge the checkout PRs?</h1>');
		expect(p.app.innerHTML).toContain('data-tap="0"');
		expect(p.app.innerHTML).not.toContain('class="held"');
	});

	test("the last item answered goes to the queue, with the toast", async () => {
		const p = await phonePage([phoneItem()]);
		await p.tap({ tap: "0" });
		expect(p.location.pathname).toBe("/");
		expect(p.app.innerHTML).toContain('class="held" data-act="undo"');
		expect(p.app.innerHTML).not.toContain("Squash-merge the checkout PRs?");
	});

	test("the hold running out sends the answer once, with the tapped choice and the ruling as it stands then", async () => {
		const p = await phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
		await p.tap({ tap: "1" });
		await p.tap({ act: "undo" });
		await p.tap({ act: "rule-toggle" });
		await p.tap({ tap: "0" });
		await p.pass(5000);
		await p.pass(5000);
		expect(p.answers()).toHaveLength(1);
		const [a] = p.answers();
		expect(a!.path).toBe("/api/items/Q-dock1/answer");
		expect(a!.keepalive).toBe(true);
		expect(a!.headers).toMatchObject({ "content-type": "application/json", "x-decision-queue": "1" });
		expect(a!.body).toMatchObject({ choice: 0, saveRuling: true, rulingWording: "Squash-merge every PR in acme/shop" });
		expect(p.toast.textContent, "the top toast already said it: no second toast").toBe("");
		expect(p.app.innerHTML).not.toContain('class="held"');
	});

	test("leaving the page sends a held answer at once, with keepalive; the cleared timer sends nothing more", async () => {
		for (const leave of ["pagehide", "hidden"] as const) {
			const p = await phonePage([phoneItem()]);
			await p.tap({ tap: "0" });
			if (leave === "pagehide") p.on["win:pagehide"]?.({});
			else {
				p.document.visibilityState = "hidden";
				p.on["doc:visibilitychange"]?.({});
			}
			await p.settle();
			expect(p.answers(), leave).toHaveLength(1);
			expect(p.answers()[0]!.keepalive, leave).toBe(true);
			expect(p.answers()[0]!.body.choice, leave).toBe(0);
			expect(p.held(), leave).toBe(0);
			await p.pass(5000);
			expect(p.answers(), leave).toHaveLength(1);
		}
	});

	test("going hidden with nothing held sends nothing", async () => {
		const p = await phonePage([phoneItem()]);
		p.document.visibilityState = "hidden";
		p.on["doc:visibilitychange"]?.({});
		p.on["win:pagehide"]?.({});
		await p.settle();
		expect(p.answers()).toHaveLength(0);
	});
});

describe("the dock for what is never answered here, and the More sheet", () => {
	test("More is a modal: focus moves into it, Enter behind it answers nothing, and Escape puts focus back on the More that opened it", async () => {
		for (const [from, trigger] of [
			["dock", '.dock [data-act="more"]'],
			["mtop", ".mtop .more"],
		] as const) {
			const p = await phonePage([phoneItem()]);
			await p.tap({ act: "more", in: from });
			expect(p.focused.at(-1), from).toBe(".sheet button, .sheet a");
			expect(await p.key("Tab"), from).toBe(true);
			await p.key("Enter");
			await p.key("h");
			expect(
				p.sent.filter((s) => s.method === "POST"),
				from,
			).toHaveLength(0);
			expect(p.sheet(), from).not.toBe("");
			await p.key("Escape");
			expect(p.sheet(), from).toBe("");
			expect(p.focused.at(-1), from).toBe(trigger);
		}
	});

	test("the sheet belongs to its item: moving to another item does not carry it along", async () => {
		const p = await phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
		await p.tap({ act: "more" });
		expect(p.sheet()).not.toBe("");
		await p.tap({ act: "dismiss" });
		expect(p.location.pathname).toBe("/item/Q-dock2");
		expect(p.sheet()).toBe("");
	});

	test("R opens the phone's note before it takes the cursor", async () => {
		const p = await phonePage([phoneItem()]);
		expect(p.app.innerHTML).toContain('<section class="detail" aria-label');
		await p.key("r");
		expect(p.app.innerHTML).toContain('class="detail note-open"');
	});

	test("the ruling switch keeps one name; on and off is its checked state", async () => {
		const p = await phonePage([phoneItem()]);
		await p.tap({ act: "rule-toggle" });
		expect(p.app.innerHTML).toContain('role="switch" aria-checked="true" data-act="rule-toggle"');
		expect(p.app.innerHTML).toMatch(
			/data-act="rule-toggle" ><span class="sw" aria-hidden="true"><\/span>Save as a ruling<\/button>/,
		);
	});

	test("the phone's item header carries the theme switch", async () => {
		const p = await phonePage([phoneItem()]);
		const h = p.app.innerHTML;
		const mtop = h.slice(h.indexOf('<div class="mtop">'), h.indexOf("</div>", h.indexOf('class="bar"') + 200));
		expect(mtop).toContain('data-act="theme"');
	});

	test("a secret and a card pointer dock no tap targets: Not now and More, never Note or the ruling", async () => {
		for (const over of [{ secret: true }, { cardRequest: { requestId: "r" } }]) {
			const p = await phonePage([phoneItem(over)]);
			const dock = p.app.innerHTML.slice(p.app.innerHTML.indexOf('<div class="dock"'));
			expect(dock).not.toContain("data-tap");
			expect(dock).not.toContain("rule-toggle");
			expect(dock).not.toContain("note-open");
			expect(dock).toContain('data-act="not-now"');
			expect(dock).toContain('data-act="more"');
		}
	});

	test("More opens the sheet with Snooze, Direction and Dismiss; a tap inside keeps it open, the backdrop closes it", async () => {
		const p = await phonePage([phoneItem()]);
		await p.tap({ act: "more" });
		expect(p.sheet()).toContain('class="sheet-back" data-act="sheet-close"');
		for (const act of ["snooze-panel", "direction", "dismiss"]) expect(p.sheet()).toContain(`data-act="${act}"`);
		await p.tap({ act: "sheet-close" }, { closest: () => null });
		expect(p.sheet()).not.toBe("");
		await p.tap({ act: "sheet-close" });
		expect(p.sheet()).toBe("");
	});

	test("Snooze opens its choices inside the sheet, drawn once", async () => {
		const p = await phonePage([phoneItem()]);
		await p.tap({ act: "more" });
		await p.tap({ act: "snooze-panel" });
		expect(p.sheet()).toContain('id="snooze-custom"');
		expect(p.app.innerHTML.match(/id="snooze-custom"/g)).toHaveLength(1);
	});

	test("Ctrl+Enter or Cmd+Enter in More -> Snooze's custom date field never submits an answer without Undo", async () => {
		const p = await phonePage([phoneItem()]);
		await p.tap({ act: "more" });
		await p.tap({ act: "snooze-panel" });
		p.document.activeElement = { tagName: "INPUT", type: "datetime-local", id: "snooze-custom", blur() {} };
		expect(await p.key("Enter", { ctrlKey: true })).toBe(false);
		expect(await p.key("Enter", { metaKey: true })).toBe(false);
		expect(await p.key("Enter")).toBe(false);
		expect(p.answers()).toHaveLength(0);
		expect(p.sent.filter((s) => s.method === "POST")).toHaveLength(0);
		expect(p.held()).toBe(0);
		expect(p.sheet()).not.toBe("");
		await p.key("Escape");
		expect(p.sheet()).toBe("");
	});

	test("resizing above 760 px closes the More sheet and stops trapping Tab without focusing hidden controls", async () => {
		for (const via of ["media", "resize"] as const) {
			const p = await phonePage([phoneItem()]);
			await p.tap({ act: "more" });
			await p.tap({ act: "snooze-panel" });
			expect(p.sheet(), via).not.toBe("");
			expect(await p.key("Tab"), via).toBe(true);
			const focusedBefore = p.focused.length;
			await p.resize(false, via);
			expect(p.sheet(), via).toBe("");
			expect(p.focused.length, `${via}: never focuses hidden phone controls`).toBe(focusedBefore);
			expect(await p.key("Tab"), `${via}: Tab is no longer trapped`).toBe(false);
			expect(p.app.innerHTML.match(/id="snooze-custom"/g), via).toHaveLength(1);
			await p.resize(true, via);
			expect(p.sheet(), `${via}: resizing back never resurrects a closed sheet`).toBe("");
		}
		// Even before a resize/media event fires, a non-phone viewport stops trapping Tab.
		const p = await phonePage([phoneItem()]);
		await p.tap({ act: "more" });
		await p.resize(false, "none");
		expect(await p.key("Tab")).toBe(false);
	});
});

describe("the theme: Deepfield by default, Tokyo Night a tap away, saved on this device", () => {
	test("the header's switch flips <html data-theme> and saves it; a second tap flips it back", async () => {
		const p = await phonePage([phoneItem()]);
		expect(p.app.innerHTML).toContain('data-act="theme" aria-label="Theme: Deepfield. Switch to Tokyo Night"');
		await p.tap({ act: "theme" });
		expect(p.html.dataset.theme).toBe("tokyo");
		expect(p.storage.get("decisions-theme")).toBe("tokyo");
		expect(p.app.innerHTML).toContain("Theme: Tokyo Night. Switch to Deepfield");
		await p.tap({ act: "theme" });
		expect(p.html.dataset.theme).toBe("deepfield");
		expect(p.storage.get("decisions-theme")).toBe("deepfield");
	});

	test("the switch never sends a held answer: it is not a way of moving on", async () => {
		const p = await phonePage([phoneItem()]);
		await p.tap({ tap: "0" });
		await p.tap({ act: "theme" });
		expect(p.answers()).toHaveLength(0);
		expect(p.held()).toBe(1);
	});

	test("theme.js applies the saved theme before the page draws, and Deepfield for nothing, junk or blocked storage", () => {
		expect(themeOnLoad("tokyo")).toEqual({ theme: "tokyo", color: "#16161e" });
		expect(themeOnLoad("deepfield")).toEqual({ theme: "deepfield", color: "#020509" });
		expect(themeOnLoad(null)).toEqual({ theme: "deepfield", color: "#020509" });
		expect(themeOnLoad("toString")).toEqual({ theme: "deepfield", color: "#020509" });
		expect(themeOnLoad(new Error("blocked"))).toEqual({ theme: "deepfield", color: "#020509" });
	});
});
