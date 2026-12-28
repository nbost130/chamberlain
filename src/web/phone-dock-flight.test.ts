/**
 * The phone dock's answers on their way (#257, Sol review of c76d111). Undo puts the item back on screen before any read. An answer sent and
 * not yet replied to stays out of every list, and out of Accept all, and every control holds until the last reply. A held answer goes as
 * tapped, whatever a later read says of its item. Progress counts by the item's own list, and focus follows the screen.
 */
import { describe, expect, test } from "bun:test";
import { phoneItem, phonePage } from "../testing/web-phone-dock-fixtures.ts";

const A = phoneItem();
const B = phoneItem({ id: "Q-dock2", title: "Second one" });
const C = phoneItem({ id: "Q-dock3", title: "Third one" });
const IDEA = phoneItem({ id: "Q-idea1", kind: "idea", title: "An idea", batchable: false });
const h1 = (title: string) => `<h1 tabindex="-1">${title}</h1>`;
const tapsEnabled = (html: string) => (html.match(/data-tap="\d"(?! disabled)/g) ?? []).length;
const ticks = (html: string) => (html.match(/<span class="done">/g) ?? []).length;

describe("Undo, and answers in flight", () => {
	test("a held answer's reply never unlocks the page under an action still in flight, whichever replies first (Sol, #261)", async () => {
		for (const first of ["send", "action"]) {
			const p = await phonePage([A, B, C]);
			const action = p.gate("POST");
			const send = first === "action" ? p.gate("POST") : undefined;
			await p.tap({ tap: "0" });
			await p.tap({ act: "not-now" });
			await p.pass(5000);
			expect(
				p.sent.filter((s) => s.method === "POST").map((s) => s.path),
				first,
			).toEqual(["/api/items/Q-dock2/not-now", "/api/items/Q-dock1/answer"]);
			if (first === "action") await action();
			expect(tapsEnabled(p.app.innerHTML), `${first} replied, the other has not: still held`).toBe(0);
			await (first === "action" ? send!() : action());
			expect(tapsEnabled(p.app.innerHTML), first).toBeGreaterThan(0);
		}
	});

	test("Undo shows the item before the queue is read again: a tap in the meantime answers the item on screen", async () => {
		const p = await phonePage([A, B]);
		await p.tap({ tap: "0" });
		expect(p.app.innerHTML).toContain(h1("Second one"));
		const read = p.gate("GET");
		await p.tap({ act: "undo" });
		expect(p.location.pathname).toBe("/item/Q-dock1");
		expect(p.app.innerHTML).toContain(h1(A.title));
		expect(p.app.innerHTML).not.toContain(h1("Second one"));
		await p.tap({ tap: "1" });
		await read();
		await p.pass(5000);
		expect(p.answers().map((a) => [a.path, a.body.choice])).toEqual([["/api/items/Q-dock1/answer", 1]]);
	});

	test("an answer in flight stays out of the lists: with A sent and B held, the screen is C, every control holds until the last reply, and B is sent once", async () => {
		const p = await phonePage([A, B, C]);
		const sentA = p.gate("POST");
		await p.tap({ tap: "0" });
		await p.tap({ tap: "0" });
		expect(p.app.innerHTML).toContain(h1("Third one"));
		expect(p.app.innerHTML).toContain('aria-pressed="true">Waiting 1</button>');
		expect(tapsEnabled(p.app.innerHTML)).toBe(0);
		await p.pass(5000);
		expect(p.answers().map((a) => a.path)).toEqual(["/api/items/Q-dock1/answer", "/api/items/Q-dock2/answer"]);
		expect(tapsEnabled(p.app.innerHTML), "B replied, A has not: still held").toBe(0);
		await sentA();
		expect(p.answers()).toHaveLength(2);
		expect(p.app.innerHTML).toContain(h1("Third one"));
		expect(tapsEnabled(p.app.innerHTML)).toBeGreaterThan(0);
	});

	test("a refused answer is back in its list, and the item on screen stays the one on screen", async () => {
		const p = await phonePage([A, B, C]);
		const refused = p.gate("POST", { status: 400, json: { error: "a ruling needs its wording" } });
		await p.tap({ tap: "0" });
		await p.pass(5000);
		await refused();
		expect(p.toast.textContent).toBe("a ruling needs its wording");
		expect(p.location.pathname).toBe("/item/Q-dock2");
		expect(p.app.innerHTML).toContain(h1("Second one"));
		expect(p.app.innerHTML).toContain(A.title);
	});

	test("Accept all never takes the answer held in the dock: it sends the others at once, and the held one still goes on its own", async () => {
		const p = await phonePage([A, B, C]);
		const batch = p.gate("POST", { status: 200, json: { answered: ["Q-dock2", "Q-dock3"], skipped: [] } });
		await p.tap({ tap: "1" });
		await p.tap({ act: "accept-all" });
		await batch();
		expect(p.sent.filter((s) => s.path === "/api/accept-all").map((s) => s.body.ids)).toEqual([["Q-dock2", "Q-dock3"]]);
		await p.pass(5000);
		expect(p.answers().map((x) => [x.path, x.body.choice])).toEqual([["/api/items/Q-dock1/answer", 1]]);
	});
});

describe("what a held answer sends, and what it counts", () => {
	test("it goes as tapped, ruling and all, even when a read meanwhile has moved its item off the list", async () => {
		const p = await phonePage([A, B]);
		await p.tap({ act: "rule-toggle" });
		await p.tap({ tap: "0" });
		p.setQueue([B]);
		p.document.visibilityState = "visible";
		p.on["doc:visibilitychange"]?.({});
		await p.settle();
		await p.pass(5000);
		expect(p.answers().map((a) => a.body)).toEqual([
			{ choice: 0, saveRuling: true, rulingWording: A.proposedRuling, rulingScope: expect.any(String) },
		]);
	});

	test("progress counts by the item's own list, whichever tab is open when the reply lands", async () => {
		const p = await phonePage([A, B, IDEA]);
		await p.tap({ tap: "0" });
		await p.tap({ list: "ideas" });
		await p.pass(5000);
		await p.tap({ list: "waiting" });
		expect(ticks(p.app.innerHTML), "a Waiting answer sent from the Ideas tab counts").toBe(1);
		await p.tap({ list: "ideas" });
		await p.tap({ tap: "0" });
		await p.tap({ list: "waiting" });
		await p.pass(5000);
		expect(ticks(p.app.innerHTML), "an idea sent from the Waiting tab does not").toBe(1);
	});
});

describe("focus and the toast follow the screen", () => {
	test("focus goes to the next item's heading after a tap, back to the item's on Undo, and to the toast when nothing is left", async () => {
		const p = await phonePage([A, B]);
		await p.tap({ tap: "0" });
		expect(p.focused.at(-1)).toBe(".detail h1");
		const n = p.focused.length;
		await p.tap({ act: "undo" });
		expect(p.focused.length).toBe(n + 1);
		expect(p.focused.at(-1)).toBe(".detail h1");
		await p.tap({ tap: "0" });
		await p.tap({ tap: "0" });
		expect(p.location.pathname).toBe("/");
		expect(p.focused.at(-1)).toBe(".held");
	});

	test("a redraw while the toast slides in carries the slide on instead of starting it again", async () => {
		const p = await phonePage([A, B]);
		await p.tap({ tap: "0" });
		expect(p.el(".held").style.animationDelay).toMatch(/^-\d+ms$/);
	});
});
