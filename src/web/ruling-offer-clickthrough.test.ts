/**
 * The save-as-ruling offer, clicked through end to end (#178): the inline Decisions view, the full page's answer box and each item of a batch
 * answer, each against a real app. After the click the stored ruling is read back, with its scope, from the store and from /api/rulings.
 */
import { describe, expect, test } from "bun:test";
import { TOKEN_HEADER } from "../core/ops/capability.ts";
import { addInForce, propose, readRulings } from "../core/ops/rulings.ts";
import { retireRuling } from "../core/ops/rulings-change.ts";
import { type El, run, settle } from "../testing/inline-dom.ts";
import { HOST, ORIGIN, realPage, useRulingOfferFixtures } from "../testing/web-ruling-offer-fixtures.ts";

const { setup } = useRulingOfferFixtures();
type S = ReturnType<typeof setup>;

const stored = (s: S) => readRulings(s.store).map((r) => [r.status, r.decides, r.scope]);
async function listed(s: S) {
	const r = await s.app.fetch(
		new Request(`${ORIGIN}/api/rulings`, {
			headers: { host: "127.0.0.1:3791", origin: ORIGIN, [TOKEN_HEADER]: s.page },
		}),
	);
	return ((await r.json()) as { rulings: { decides: string; scope: string }[] }).rulings.map((r) => [
		r.decides,
		r.scope,
	]);
}

/** The card for one question in the inline view, found by its title. */
const cardOf = (dq: El, id: string) =>
	dq.all((e) => e.className.split(" ").includes("dq-card") && e.textContent.includes(`Question ${id}`))[0]!;
const fire = async (e: El, ev: string) => {
	for (const fn of e.listeners[ev] ?? []) await fn();
	await settle();
};

describe("the inline Decisions view (the view key)", () => {
	const open = async (s: S) => {
		const dq = run(() => ({}), {
			src: `${ORIGIN}/inline.js?view=decisions&k=${s.view}`,
			serve: (req) => s.app.fetch(req),
		});
		await settle();
		await settle();
		return dq;
	};

	test("tick, edit the wording, pick this repo, answer: a proposal is stored with that wording and scope, not in force", async () => {
		const s = setup();
		const card = cardOf(await open(s), "Q-repo1");
		expect(card.textContent).toContain("Save as a ruling: “Proposed for Q-repo1”");
		const tick = card.all((e) => e.className === "dq-tick")[0]!;
		tick.checked = true;
		await fire(tick, "change");
		card.all((e) => e.className === "dq-wording")[0]!.value = "Lead with a photo in acme/site";
		const scope = card.all((e) => e.className === "dq-scope")[0]!;
		expect(scope.value).toBe("repo:acme/site");
		expect(scope.children.map((o) => [o.value, o.disabled])).toEqual([
			["steward", false],
			["repo:acme/site", false],
			["everywhere", false],
		]);
		await fire(card.all((e) => e.className.split(" ").includes("dq-confirm"))[0]!, "click");
		await settle();
		expect(card.textContent).toContain("Proposed ruling");
		expect(card.textContent).toContain("confirm it on the full page");
		expect(stored(s)).toEqual([["proposed", "Lead with a photo in acme/site", "repo:acme/site"]]);
		expect(await listed(s)).toEqual([["Lead with a photo in acme/site", "repo:acme/site"]]);
	});

	test("a question proposed for everywhere starts at Everywhere here, saved as a proposal the full page confirms", async () => {
		const s = setup();
		const card = cardOf(await open(s), "Q-wide");
		expect(card.all((e) => e.className === "dq-scope")[0]!.value).toBe("everywhere");
		expect(card.textContent).toContain("confirm it on the full page");
		const tick = card.all((e) => e.className === "dq-tick")[0]!;
		tick.checked = true;
		await fire(tick, "change");
		await fire(card.all((e) => e.className.split(" ").includes("dq-confirm"))[0]!, "click");
		await settle();
		expect(stored(s)).toEqual([["proposed", "Proposed for Q-wide", "everywhere"]]);
	});

	test("Everywhere over identical wording the Steward already holds: filed as a proposal, and the card says so (#183)", async () => {
		const s = setup();
		addInForce(s.store, { words: "A", decides: "Proposed for Q-plain", source: "chat", how: "stated in chat" });
		const card = cardOf(await open(s), "Q-plain");
		const tick = card.all((e) => e.className === "dq-tick")[0]!;
		tick.checked = true;
		await fire(tick, "change");
		card.all((e) => e.className === "dq-scope")[0]!.value = "everywhere";
		await fire(card.all((e) => e.className.split(" ").includes("dq-confirm"))[0]!, "click");
		await settle();
		expect(card.textContent).toContain("Proposed ruling R2 (everywhere): confirm it on the full page");
		expect(stored(s)).toEqual([
			["in-force", "Proposed for Q-plain", "steward"],
			["proposed", "Proposed for Q-plain", "everywhere"],
		]);
		// The history says which credential was used, never who tapped: the view key is copied into the thread.
		const what = readRulings(s.store)[1]?.history?.[0]?.what;
		expect(what).toBe(
			"proposed from the Decisions view (shared key), answering Q-plain: not in force until confirmed on the full page; a wider scope than R1, which stays as it is",
		);
	});

	test("Recent shows a ruling that retired by itself when its issue closed, with a link to that issue", async () => {
		const s = setup();
		const r = addInForce(s.store, {
			words: "hold the release",
			decides: "Hold the release",
			source: "chat",
			how: "stated in chat",
			opts: { untilClosed: "acme/site#12" },
		});
		retireRuling(s.store, r.id, { how: "until-closed", why: "issue acme/site#12 closed 2026-11-30T09:15Z" });
		const dq = await open(s);
		const tab = dq.all((e) => e.tag === "button" && e.textContent === "Recent")[0]!;
		await fire(tab, "click");
		await settle();
		expect(dq.textContent).toContain("Hold the release");
		const link = dq.all((e) => e.className === "dq-link")[0]!;
		expect([link.textContent, link.href]).toEqual(["acme/site#12", "https://github.com/acme/site/issues/12"]);
	});

	test("unticked, the answer saves no ruling", async () => {
		const s = setup();
		const card = cardOf(await open(s), "Q-plain");
		await fire(card.all((e) => e.className.split(" ").includes("dq-confirm"))[0]!, "click");
		await settle();
		expect(card.textContent).toContain("Answered");
		expect(stored(s)).toEqual([]);
	});
});

describe("the full page (the page's own key)", () => {
	test("the answer box: tick, pick Everywhere, answer: stored everywhere", async () => {
		const s = setup();
		const p = await realPage((req) => s.app.fetch(req), s.page);
		expect(p.html()).toContain('id="scope"');
		await p.change({ id: "save", checked: true });
		await p.change({ id: "scope", value: "everywhere" });
		await p.act("answer");
		const [r] = readRulings(s.store);
		expect([r?.status, r?.scope]).toEqual(["in-force", "everywhere"]);
		expect((await listed(s)).map((x) => x[1])).toEqual(["everywhere"]);
	});

	test("a batch answer: each item offers the save with its scope; only the ticked ones are saved, each with the scope picked", async () => {
		const s = setup();
		const p = await realPage((req) => s.app.fetch(req), s.page);
		await p.act("accept-all");
		const panel = p.html();
		expect(panel).toContain('id="batch"');
		for (const id of ["Q-repo1", "Q-plain", "Q-wide"]) expect(panel).toContain(`data-bsave="${id}"`);
		expect(panel).toContain('<option value="repo:acme/site" selected>');
		await p.change({ dataset: { bsave: "Q-repo1" }, checked: true });
		await p.input({ dataset: { bwording: "Q-repo1" }, value: "Photos lead in acme/site" });
		await p.change({ dataset: { bscope: "Q-wide" }, value: "everywhere" });
		await p.change({ dataset: { bsave: "Q-wide" }, checked: true });
		await p.act("batch-go");
		expect(
			readRulings(s.store)
				.map((r) => [r.decides, r.scope])
				.sort(),
		).toEqual([
			["Photos lead in acme/site", "repo:acme/site"],
			["Proposed for Q-wide", "everywhere"],
		]);
		expect(p.html()).not.toContain('id="batch"');
		expect((await listed(s)).length).toBe(2);
	});

	test("picking a scope never ticks Save: a scope change alone saves no ruling, in the answer box or a batch", async () => {
		const s = setup();
		const p = await realPage((req) => s.app.fetch(req), s.page);
		await p.change({ id: "scope", value: "everywhere" });
		await p.act("answer");
		expect(stored(s)).toEqual([]);
		await p.act("accept-all");
		await p.change({ dataset: { bscope: "Q-wide" }, value: "everywhere" });
		await p.act("batch-go");
		expect(stored(s)).toEqual([]);
	});

	test("a confirm whose scope is sent empty or not as text is refused (400): the proposal waits, never taking its stored scope", async () => {
		const s = setup();
		const p = propose(s.store, { words: "Rebase daily", decides: "Rebase daily", opts: { scope: "everywhere" } });
		for (const scope of ["", "  ", 7, null]) {
			const r = await s.app.fetch(
				new Request(`${ORIGIN}/api/rulings/${p.id}/confirm`, {
					method: "POST",
					headers: {
						host: HOST,
						origin: ORIGIN,
						"content-type": "application/json",
						"x-decision-queue": "1",
						[TOKEN_HEADER]: s.page,
					},
					body: JSON.stringify({ scope }),
				}),
			);
			expect(r.status).toBe(400);
		}
		expect(readRulings(s.store).map((r) => r.status)).toEqual(["proposed"]);
	});

	test("Cancel closes the batch review and sends nothing", async () => {
		const s = setup();
		const p = await realPage((req) => s.app.fetch(req), s.page);
		await p.act("accept-all");
		await p.change({ dataset: { bsave: "Q-plain" }, checked: true });
		await p.act("batch-cancel");
		expect(p.html()).not.toContain('id="batch"');
		expect(stored(s)).toEqual([]);
	});
});
