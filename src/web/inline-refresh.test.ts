/**
 * The inline Decisions view when the queue is re-read while Nathan is part-way through a card (#182): a revised declaration redraws the card, and
 * what he typed and picked on it stays; two cards flagged between refreshes land in the server's order.
 */
import { describe, expect, test } from "bun:test";
import { riskView } from "../risk/index.ts";
import { type El, run, settle } from "../testing/inline-dom.ts";
import { declaration } from "../testing/risk-fixtures.ts";

const SRC = "http://queue.test/inline.js?view=decisions&k=k";
const card = (id: string, over: Record<string, unknown> = {}) => ({
	id,
	kind: "product",
	title: `Title ${id}`,
	context: "pick",
	options: [{ label: "Ship it" }, { label: "Wait" }, { label: "Cancel" }],
	recommended: 1,
	status: "open",
	createdAt: new Date().toISOString(),
	...over,
});
const flagged = (id: string, risk = declaration({ undo: "high" })) => card(id, { risk, riskView: riskView(risk) });

async function refresh(dq: El) {
	for (const fn of dq.all((e) => e.tag === "button" && e.textContent === "Refresh")[0]!.listeners.click ?? [])
		await fn();
	await settle();
}
const tap = async (e: El) => {
	for (const fn of e.listeners.click ?? []) await fn();
};
const optRow = (dq: El, label: string) =>
	dq.all(
		(e) => e.className.split(" ").includes("dq-opt") && e.all((x) => x.className === "dq-l")[0]?.textContent === label,
	)[0]!;
const chosen = (dq: El) =>
	dq
		.all((e) => e.className.split(" ").includes("dq-opt") && e.className.split(" ").includes("sel"))
		.map((r) => r.all((x) => x.className === "dq-l")[0]!.textContent);
const note = (dq: El) =>
	dq.all((e) => e.tag === "textarea" && e.attrs["aria-label"] === "Direction for the thread")[0]!;
const dirBox = (dq: El) => dq.all((e) => e.className === "dq-dir")[0]!;
const button = (dq: El, text: string) => dq.all((e) => e.tag === "button" && e.textContent === text)[0]!;

describe("a card redrawn after its declaration was revised", () => {
	const revised = flagged("Q-a", declaration({ deps: "high", undo: "high" }));
	test("keeps the direction he typed, with its field open, and the option he picked", async () => {
		let items: unknown[] = [flagged("Q-a")];
		const dq = run(() => ({ items }), { src: SRC });
		await settle();
		await tap(optRow(dq, "Cancel"));
		await tap(button(dq, "Direction"));
		note(dq).value = "Wait until Friday's release is out";
		items = [revised];
		await refresh(dq);
		expect(dq.all((e) => e.className === "dq-risk-list")[0]!.textContent).toContain("deps is high");
		expect(note(dq).value).toBe("Wait until Friday's release is out");
		expect(dirBox(dq).style.display).toBe("");
		expect(chosen(dq)).toEqual(["Cancel"]);
	});
	test("a card he did not touch still starts on the recommended option with the field closed", async () => {
		let items: unknown[] = [flagged("Q-a")];
		const dq = run(() => ({ items }), { src: SRC });
		await settle();
		items = [revised];
		await refresh(dq);
		expect(chosen(dq)).toEqual(["Wait"]);
		expect(note(dq).value).toBe("");
		expect(dirBox(dq).style.display).toBe("none");
	});
	test("keeps the ruling offer he ticked and worded", async () => {
		let items: unknown[] = [flagged("Q-a")];
		const dq = run(() => ({ items }), { src: SRC });
		await settle();
		const tick = dq.all((e) => e.className === "dq-tick")[0]!;
		tick.checked = true;
		await tap(tick);
		dq.all((e) => e.className === "dq-wording")[0]!.value = "Always wait for a release";
		items = [revised];
		await refresh(dq);
		expect(dq.all((e) => e.className === "dq-tick")[0]!.checked).toBe(true);
		expect(dq.all((e) => e.className === "dq-wording")[0]!.value).toBe("Always wait for a release");
		expect(dq.all((e) => e.className === "dq-offer-more")[0]!.style.display).toBe("");
	});
	test("another card's typing is left where it is", async () => {
		let items: unknown[] = [flagged("Q-a"), card("Q-b")];
		const dq = run(() => ({ items }), { src: SRC });
		await settle();
		const second = dq.all((e) => e.className === "dq-card")[1]!;
		await tap(second.all((e) => e.tag === "button" && e.textContent === "Direction")[0]!);
		second.all((e) => e.tag === "textarea")[0]!.value = "for the second";
		items = [revised, card("Q-b")];
		await refresh(dq);
		const again = dq.all((e) => e.className === "dq-card");
		expect(again[0]!.all((e) => e.tag === "textarea")[0]!.value).toBe("");
		expect(again[1]!.all((e) => e.tag === "textarea")[0]!.value).toBe("for the second");
	});
});

describe("two cards flagged before one refresh", () => {
	const titles = (dq: El) =>
		dq
			.all((e) => e.className === "dq-card")
			.map((c) => ["Q-x", "Q-y", "Q-z"].find((id) => c.textContent.includes(`Title ${id}`)));
	test("land in the server's order: flagged first, in its ranking, then the rest", async () => {
		let items: unknown[] = [card("Q-x"), card("Q-y"), card("Q-z")];
		const dq = run(() => ({ items }), { src: SRC });
		await settle();
		items = [flagged("Q-y"), flagged("Q-z"), card("Q-x")];
		await refresh(dq);
		expect(titles(dq)).toEqual(["Q-y", "Q-z", "Q-x"]);
	});
	test("an unchanged card the server ranked differently moves too", async () => {
		let items: unknown[] = [card("Q-x"), card("Q-y"), card("Q-z")];
		const dq = run(() => ({ items }), { src: SRC });
		await settle();
		items = [card("Q-z"), card("Q-x"), card("Q-y")];
		await refresh(dq);
		expect(titles(dq)).toEqual(["Q-z", "Q-x", "Q-y"]);
	});
});
