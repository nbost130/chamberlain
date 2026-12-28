/**
 * The phone dock's held answer (#246, #257, Sol review of #248): the page has moved on while it is held, so the next item is fully usable, a
 * second answer sends the first at once, and Back just goes back. Once sent, one answer is in flight at a time with every control held until
 * its reply, progress counts only an answer the server recorded, and a refusal is shown with the item back in the list to answer again.
 */
import { describe, expect, test } from "bun:test";
import { phoneItem, phonePage } from "../testing/web-phone-dock-fixtures.ts";

const two = () => phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
const leave = (p: Awaited<ReturnType<typeof phonePage>>) => {
	p.document.visibilityState = "hidden";
	p.on["doc:visibilitychange"]?.({});
};
const tapsEnabled = (html: string) => (html.match(/data-tap="\d"(?! disabled)/g) ?? []).length;

describe("while an answer is held, the page has moved on", () => {
	test("the next item is fully usable: H sends its Not now, and the held answer still goes at five seconds", async () => {
		const p = await two();
		await p.tap({ tap: "1" });
		await p.key("h");
		expect(p.sent.filter((s) => s.method === "POST").map((s) => s.path)).toEqual(["/api/items/Q-dock2/not-now"]);
		await p.pass(5000);
		expect(p.answers().map((a) => [a.path, a.body.choice])).toEqual([["/api/items/Q-dock1/answer", 1]]);
	});

	test("answering the next item sends the held one at once and holds the new one: one held at a time", async () => {
		const p = await two();
		await p.tap({ tap: "1" });
		await p.tap({ tap: "0" });
		expect(p.answers().map((a) => a.path)).toEqual(["/api/items/Q-dock1/answer"]);
		expect(p.held()).toBe(1);
		expect(p.app.innerHTML).toContain("Sent “Squash”");
		await p.pass(5000);
		expect(p.answers().map((a) => a.path)).toEqual(["/api/items/Q-dock1/answer", "/api/items/Q-dock2/answer"]);
	});

	test("the page's Back and the browser's Back each send the held answer at once, and only once (#246: Back sends first)", async () => {
		for (const back of ["page", "browser"]) {
			const p = await two();
			await p.tap({ tap: "0" });
			if (back === "page") await p.tap({ nav: "/" });
			else {
				p.location.pathname = "/";
				p.on["win:popstate"]?.({});
				await p.settle();
			}
			expect(p.location.pathname, back).toBe("/");
			expect(p.answers(), back).toHaveLength(1);
			expect(p.held(), back).toBe(0);
			await p.pass(5000);
			expect(p.answers(), back).toHaveLength(1);
		}
	});

	test("the countdown bar is placed through the style API, never a style attribute the CSP would refuse", async () => {
		const p = await two();
		await p.tap({ tap: "0" });
		expect(p.app.innerHTML).toContain('<i class="undo-bar"></i>');
		expect(p.el(".undo-bar").style.animationDelay).toMatch(/^-\d+ms$/);
	});
});

describe("a held answer that has been sent: one in flight, and nothing counted until it lands", () => {
	test("coming back while the leaving send is in flight: no read, every control held, and a tap holds nothing", async () => {
		const p = await two();
		const release = p.gate("POST");
		await p.tap({ tap: "0" });
		leave(p);
		await p.settle();
		const before = p.sent.length;
		p.document.visibilityState = "visible";
		p.on["doc:visibilitychange"]?.({});
		await p.settle();
		expect(p.sent.length, "the return reads nothing while the answer is in flight").toBe(before);
		expect(tapsEnabled(p.app.innerHTML)).toBe(0);
		await p.tap({ tap: "0" });
		expect(p.held()).toBe(0);
		await release();
		expect(p.answers()).toHaveLength(1);
	});

	test("hidden and then pagehide on one hold send it once", async () => {
		const p = await two();
		await p.tap({ tap: "1" });
		leave(p);
		p.on["win:pagehide"]?.({});
		await p.settle();
		await p.pass(5000);
		expect(p.answers()).toHaveLength(1);
	});

	test("a refused send is shown, progress does not count it, and the item is back in the list to answer again", async () => {
		const p = await two();
		const release = p.gate("POST", { status: 400, json: { error: "a ruling needs its wording" } });
		await p.tap({ tap: "0" });
		expect(p.app.innerHTML).not.toContain("Squash-merge the checkout PRs?");
		await p.pass(5000);
		await release();
		expect(p.answers()).toHaveLength(1);
		expect(p.toast.textContent).toBe("a ruling needs its wording");
		expect(p.toast.className).toContain("err");
		expect(p.app.innerHTML).not.toMatch(/<span class="done">/);
		expect(p.app.innerHTML).toContain("Squash-merge the checkout PRs?");
		expect(p.app.innerHTML).not.toContain('class="held"');
	});

	test("an older read that comes back last is dropped: it never puts an answered item back", async () => {
		const p = await two();
		const late = p.gate("GET");
		p.on["win:popstate"]?.({});
		await p.settle();
		await p.tap({ tap: "0" });
		await p.pass(5000);
		await p.settle();
		await late();
		expect(p.answers()).toHaveLength(1);
		expect(p.app.innerHTML).not.toContain("Squash-merge the checkout PRs?");
		expect(p.app.innerHTML).toContain("Next one");
	});

	test("browser Back while a slow answer POST is in flight waits for it and is never clobbered by a delayed queue read", async () => {
		const p = await phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
		await p.tap({ tap: "0" });
		const releasePost = p.gate("POST");
		await p.pass(5000);
		const at = p.sent.length;
		expect(p.sent[at - 1]!.path).toBe("/api/items/Q-dock1/answer");
		expect(p.held()).toBe(0);
		const releaseGet = p.gate("GET");
		p.location.pathname = "/";
		p.on["win:popstate"]?.({});
		await p.settle();
		expect(p.sent.length, "popstate waits for the in-flight POST before reading the queue").toBe(at);
		await releasePost();
		expect(p.location.pathname).toBe("/");
		await releaseGet();
		expect(p.location.pathname).toBe("/");
		expect(p.app.className).not.toContain("on-item");
		expect(p.app.innerHTML).not.toContain("Squash-merge the checkout PRs?");
		expect(p.app.innerHTML).toContain("Next one");
		expect(p.answers()).toHaveLength(1);
	});

	test("browser Back during a delayed post-answer queue read stays on / instead of replacing it with the next item", async () => {
		const p = await phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
		await p.tap({ tap: "0" });
		const releaseAnswerRead = p.gate("GET");
		await p.pass(5000);
		const releaseBackRead = p.gate("GET");
		p.location.pathname = "/";
		p.on["win:popstate"]?.({});
		await p.settle();
		await releaseAnswerRead();
		expect(p.location.pathname).toBe("/");
		await releaseBackRead();
		expect(p.location.pathname).toBe("/");
		expect(p.app.className).not.toContain("on-item");
		expect(p.app.innerHTML).not.toContain("Squash-merge the checkout PRs?");
		expect(p.app.innerHTML).toContain("Next one");
	});

	test("tapping Back while a slow answer POST is in flight waits for it and stays on /", async () => {
		const p = await phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
		await p.tap({ tap: "0" });
		const releasePost = p.gate("POST");
		await p.pass(5000);
		const at = p.sent.length;
		await p.tap({ nav: "/" });
		expect(p.sent.length, "no read goes out before the in-flight answer completes").toBe(at);
		await releasePost();
		expect(p.location.pathname).toBe("/");
		expect(p.app.className).not.toContain("on-item");
		expect(p.app.innerHTML).not.toContain("Squash-merge the checkout PRs?");
		expect(p.app.innerHTML).toContain("Next one");
	});

	test("clicking a decision row while a POST is in flight calls preventDefault so desktop never unloads the page", async () => {
		const p = await phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
		await p.resize(false);
		await p.tap({ nav: "/" });
		const releasePost = p.gate("POST");
		await p.tap({ act: "answer" });
		const at = p.sent.length;
		expect(p.sent[at - 1]!.path).toBe("/api/items/Q-dock1/answer");
		expect(await p.tap({ sel: "1" }), "clicking a decision-row anchor mid-POST must call preventDefault").toBe(true);
		expect(p.location.pathname).toBe("/");
		expect(p.sent.length, "no extra request goes out while the POST is in flight").toBe(at);
		await releasePost();
		expect(p.answers()).toHaveLength(1);
		expect(p.app.innerHTML).not.toContain("Squash-merge the checkout PRs?");
		expect(p.app.innerHTML).toContain("Next one");
	});
});
