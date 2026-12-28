/**
 * The phone dock's held answer once it is sent (#246, Sol review): one answer in flight at a time with every control held until its reply,
 * progress that counts only an answer the server recorded, a refusal shown with the item left to answer again, and Back that waits for the
 * send before it reads the page. While the answer is still held, nothing else on the page acts.
 */
import { describe, expect, test } from "bun:test";
import { phoneItem, phonePage } from "../testing/web-phone-dock-fixtures.ts";

describe("a held answer that has been sent: one in flight, and nothing counted until it lands (Sol review)", () => {
	const leave = (p: Awaited<ReturnType<typeof phonePage>>) => {
		p.document.visibilityState = "hidden";
		p.on["doc:visibilitychange"]?.({});
	};
	const back = (p: Awaited<ReturnType<typeof phonePage>>) => {
		p.document.visibilityState = "visible";
		p.on["doc:visibilitychange"]?.({});
	};
	const tapsEnabled = (html: string) => (html.match(/data-tap="\d"(?! disabled)/g) ?? []).length;

	test("coming back while the leaving send is in flight: no read, every control held, and a second tap sends nothing", async () => {
		const p = await phonePage([phoneItem()]);
		const release = p.gate("POST");
		await p.tap({ tap: "0" });
		leave(p);
		await p.settle();
		const before = p.sent.length;
		back(p);
		await p.settle();
		expect(p.sent.length, "the return reads nothing while the answer is in flight").toBe(before);
		expect(tapsEnabled(p.app.innerHTML)).toBe(0);
		await p.tap({ tap: "1" });
		await p.pass(5000);
		await release();
		expect(p.answers()).toHaveLength(1);
		expect(p.answers()[0]!.body.choice).toBe(0);
	});

	test("hidden and then pagehide on one hold send it once", async () => {
		const p = await phonePage([phoneItem()]);
		await p.tap({ tap: "1" });
		leave(p);
		p.on["win:pagehide"]?.({});
		await p.settle();
		await p.pass(5000);
		expect(p.answers()).toHaveLength(1);
	});

	test("a refused leaving send is shown, progress does not count it, and the item stays there to answer again", async () => {
		const p = await phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
		const release = p.gate("POST", { status: 400, json: { error: "a ruling needs its wording" } });
		await p.tap({ tap: "0" });
		leave(p);
		await release();
		expect(p.answers()).toHaveLength(1);
		expect(p.toast.textContent).toBe("a ruling needs its wording");
		expect(p.toast.className).toContain("err");
		expect(p.app.innerHTML).not.toMatch(/<span class="done">/);
		expect(tapsEnabled(p.app.innerHTML)).toBe(2);
		expect(p.app.innerHTML).toContain("Squash-merge the checkout PRs?");
	});

	test("Back with an answer held sends it, waits for its reply, then goes back; the answered item is gone", async () => {
		const p = await phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
		await p.tap({ tap: "0" });
		const release = p.gate("POST");
		await p.tap({ nav: "/" });
		const at = p.sent.length;
		expect(p.sent[at - 1]!.path).toBe("/api/items/Q-dock1/answer");
		await p.settle();
		expect(p.sent.length, "no read goes out before the answer's reply").toBe(at);
		await release();
		expect(p.location.pathname).toBe("/");
		expect(p.app.innerHTML).not.toContain("Squash-merge the checkout PRs?");
		expect(p.answers()).toHaveLength(1);
	});

	test("browser Back with an answer held sends it before the page reads the new address", async () => {
		const p = await phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
		await p.tap({ tap: "1" });
		const from = p.sent.length;
		p.location.pathname = "/";
		p.on["win:popstate"]?.({});
		await p.settle();
		await p.settle();
		expect(p.sent.slice(from).map((s) => `${s.method} ${s.path}`)[0]).toBe("POST /api/items/Q-dock1/answer");
		expect(p.held()).toBe(0);
		expect(p.app.innerHTML).not.toContain("Squash-merge the checkout PRs?");
	});

	test("an older read that comes back last is dropped: it never puts an answered item back", async () => {
		const p = await phonePage([phoneItem(), phoneItem({ id: "Q-dock2", title: "Next one" })]);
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

describe("while an answer is held, nothing else acts (Sol review)", () => {
	test("H, Enter, a digit and S do nothing during the hold; the held answer is the only request", async () => {
		const p = await phonePage([phoneItem()]);
		await p.tap({ tap: "1" });
		for (const k of ["h", "Enter", "1", "s"]) await p.key(k);
		expect(p.sent.filter((s) => s.method === "POST")).toHaveLength(0);
		await p.pass(5000);
		expect(p.sent.filter((s) => s.method === "POST").map((s) => s.path)).toEqual(["/api/items/Q-dock1/answer"]);
		expect(p.answers()[0]!.body).toMatchObject({ choice: 1, saveRuling: false });
	});

	test("the header's More is held with the dock, and a tap on it sends nothing", async () => {
		const p = await phonePage([phoneItem()]);
		await p.tap({ tap: "0" });
		expect(p.app.innerHTML).toMatch(/class="more" data-act="more"[^>]*disabled/);
		await p.tap({ act: "more", in: "mtop" });
		expect(p.sheet()).toBe("");
		expect(p.answers()).toHaveLength(0);
	});

	test("the countdown bar is placed through the style API, never a style attribute the CSP would refuse", async () => {
		const p = await phonePage([phoneItem()]);
		await p.tap({ tap: "0" });
		expect(p.app.innerHTML).toContain('<i class="undo-bar"></i>');
		expect(p.el(".undo-bar").style.animationDelay).toMatch(/^-\d+ms$/);
	});
});
