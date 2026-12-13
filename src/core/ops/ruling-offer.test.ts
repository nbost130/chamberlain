/**
 * The ruling auto-offer (#178). Off (the default) hears nothing and makes no model call; shadow records verdicts and files nothing; live files
 * a non-urgent `ruling` question for a yes and never saves a ruling. Before filing: words already held or already offered are skipped, then
 * the settled check. It reuses the idle-thread classifier's provider, budget and consent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { cfg, fakeProvider } from "../../testing/core-classifier-classify-fixtures.ts";
import { answered } from "../../testing/core-settled-fixtures.ts";
import { memStore } from "../../testing/store.ts";
import type { AutoOfferMode } from "../config/rulings-config.ts";
import { parseRulingsConfig } from "../config/rulings-config.ts";
import { createRulingsPasses } from "../engine/engine-rulings.ts";
import { askQuestion, questionStates } from "../items/questions.ts";
import type { Store } from "../store/store.ts";
import { HEARD_KEY, type Heard, hearWords, offerQuestion, offerRulingsPass, VERDICTS_KEY } from "./ruling-offer.ts";
import { addInForce, readRulings } from "./rulings.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const RULE = "From now on always squash-merge in acme/site";
const heard = (words = RULE, over: Partial<Heard> = {}): Heard => ({
	t: NOW,
	words,
	from: "answer-note",
	item: "Q-src1",
	repo: "acme/site",
	...over,
});

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function pass(store: Store, mode: AutoOfferMode, p = 0.93, classifier = cfg()) {
	const logs: { event: string; data: Record<string, unknown> }[] = [];
	const fake = fakeProvider(() => ({ lasting_rule: p }));
	const run = () =>
		offerRulingsPass({
			store,
			conf: "/nonexistent",
			log: (event, data = {}) => logs.push({ event, data }),
			now: NOW,
			mode,
			classifier,
			provider: () => fake.provider,
		});
	return { run, sent: fake.sent, logs };
}
const rulingQuestions = (store: Store) => [...questionStates(store).values()].filter((q) => q.kind === "ruling");

describe("off (the default)", () => {
	test("the config defaults to off, and only off, shadow or live parse", () => {
		expect(parseRulingsConfig(undefined).autoOffer.mode).toBe("off");
		expect(parseRulingsConfig({}).autoOffer.mode).toBe("off");
		expect(parseRulingsConfig({ autoOffer: { mode: "live" } }).autoOffer.mode).toBe("live");
		expect(() => parseRulingsConfig({ autoOffer: { mode: "loud" } })).toThrow();
		expect(() => parseRulingsConfig({ autoOffer: { mode: "off", x: 1 } })).toThrow();
	});
	test("hearing writes nothing; the pass makes no model call even with words waiting", async () => {
		const store = memStore();
		expect(hearWords(store, "off", heard())).toBe(false);
		expect(store.state.get(HEARD_KEY)).toBeUndefined();
		store.state.set(HEARD_KEY, [heard()]);
		const p = pass(store, "off");
		expect((await p.run()).asked).toBe(0);
		expect(p.sent).toEqual([]);
	});
	test("the daemon's housekeeping pass with no rulings section in config.json never builds a provider", async () => {
		const conf = mkdtempSync(`${tmpdir()}/chamberlain-offer-conf-`);
		dirs.push(conf);
		writeFileSync(`${conf}/config.json`, JSON.stringify({}), { mode: 0o600 });
		const store = memStore();
		store.state.set(HEARD_KEY, [heard()]);
		let built = 0;
		const passes = createRulingsPasses({
			store,
			conf,
			log: () => {},
			now: () => NOW,
			alarm: () => {},
			clearAlarm: () => {},
			provider: () => {
				built++;
				return fakeProvider().provider;
			},
		});
		await passes.tick();
		expect(built).toBe(0);
		expect(store.state.get<Heard[]>(HEARD_KEY)).toHaveLength(1);
	});
	test("a classifier provider of none is off whatever the mode says", async () => {
		const store = memStore();
		store.state.set(HEARD_KEY, [heard()]);
		const p = pass(store, "live", 0.99, cfg({ provider: "none" }));
		expect((await p.run()).asked).toBe(0);
		expect(p.sent).toEqual([]);
	});
});

describe("shadow", () => {
	test("records the verdict (the probability, never the words) and files nothing", async () => {
		const store = memStore();
		hearWords(store, "shadow", heard());
		const p = pass(store, "shadow");
		const out = await p.run();
		expect(out.verdicts.map((v) => [v.mode, v.outcome, v.rule])).toEqual([["shadow", "recorded", true]]);
		expect(rulingQuestions(store)).toEqual([]);
		expect(readRulings(store)).toEqual([]);
		expect(JSON.stringify(store.state.get(VERDICTS_KEY))).not.toContain("squash");
		expect(store.state.get<Heard[]>(HEARD_KEY)).toEqual([]);
		expect(p.logs.find((l) => l.event === "ruling-offer")?.data).toMatchObject({
			mode: "shadow",
			outcome: "recorded",
			pct: 93,
		});
	});
	test("sends only the words as last_message", async () => {
		const store = memStore();
		hearWords(store, "shadow", heard());
		const p = pass(store, "shadow");
		await p.run();
		expect(p.sent).toHaveLength(1);
		expect(JSON.stringify(p.sent[0])).toContain("squash-merge");
	});
});

describe("live", () => {
	test("a yes files one non-urgent ruling question carrying the words and a scope guess; no ruling is saved", async () => {
		const store = memStore();
		hearWords(store, "live", heard());
		const out = await pass(store, "live").run();
		expect(out.verdicts[0]?.outcome).toBe("filed");
		const [q] = rulingQuestions(store);
		expect([q?.urgent, q?.proposedRuling, q?.proposedScope, q?.repo, q?.recommended]).toEqual([
			false,
			RULE,
			"repo:acme/site",
			"acme/site",
			undefined,
		]);
		expect(q?.details).toContain("Q-src1");
		expect(readRulings(store)).toEqual([]);
	});
	test("a no (a one-off answer) files nothing", async () => {
		const store = memStore();
		hearWords(store, "live", heard("yes, ship it"));
		const out = await pass(store, "live", 0.1).run();
		expect(out.verdicts[0]?.outcome).toBe("one-off");
		expect(rulingQuestions(store)).toEqual([]);
	});
	test("words already held as a ruling, or already offered on an open question, are skipped", async () => {
		const store = memStore();
		addInForce(store, { words: RULE, decides: RULE, source: "chat", how: "stated in chat" }, () => NOW);
		hearWords(store, "live", heard());
		expect((await pass(store, "live").run()).verdicts[0]).toMatchObject({
			outcome: "skipped",
			why: "already held as R1",
		});
		const other = memStore();
		hearWords(other, "live", heard());
		await pass(other, "live").run();
		hearWords(other, "live", heard(RULE, { t: NOW + 1 }));
		expect((await pass(other, "live").run()).verdicts[0]?.why).toMatch(/^already offered on Q-/);
		expect(rulingQuestions(other)).toHaveLength(1);
	});
	test("words the principal already settled (an answered question with the same title) are skipped by the settled check", async () => {
		const store = memStore();
		answered(store, "Q-old1", offerQuestion(heard(), NOW).title, { label: "No, only that case" });
		hearWords(store, "live", heard(RULE, { t: NOW + 5 }));
		const v = (await pass(store, "live").run()).verdicts[0];
		expect(v?.outcome).toBe("skipped");
		expect(v?.why).toMatch(/^settled: /);
	});
	test("a provider error files nothing and drops the words (never offered on a guess)", async () => {
		const store = memStore();
		hearWords(store, "live", heard());
		const fake = fakeProvider(() => Error("HTTP 503"));
		const out = await offerRulingsPass({
			store,
			conf: "/x",
			log: () => {},
			now: NOW,
			mode: "live",
			classifier: cfg(),
			provider: () => fake.provider,
		});
		expect(out.verdicts).toEqual([]);
		expect(rulingQuestions(store)).toEqual([]);
		expect(store.state.get<Heard[]>(HEARD_KEY)).toEqual([]);
	});
	test("the classifier's per-run budget holds the rest for a later pass", async () => {
		const store = memStore();
		for (let i = 0; i < 3; i++) hearWords(store, "live", heard(`${RULE} ${i}`, { t: NOW + i }));
		const c = cfg();
		const out = await pass(store, "live", 0.9, { ...c, budget: { ...c.budget, maxPerRun: 2 } }).run();
		expect(out.asked).toBe(2);
		expect(store.state.get<Heard[]>(HEARD_KEY)).toHaveLength(1);
	});
});

test("askQuestion keeps proposedScope with the item", () => {
	const store = memStore();
	askQuestion(store, {
		id: "Q-scope1",
		kind: "ruling",
		title: "t",
		context: "c",
		options: [{ label: "A" }],
		proposedRuling: "r",
		proposedScope: "everywhere",
		thread: "t",
		server: "s",
		createdAt: new Date(NOW).toISOString(),
	});
	expect(questionStates(store).get("Q-scope1")?.proposedScope).toBe("everywhere");
});
