/**
 * The ruling auto-offer's edges (#178 review): the settled check matches the rule's own words, not the offer's boilerplate; a long note is
 * offered whole or not at all; a billed failure counts against the day; and the offer and the idle classifier never spend one budget at once.
 */
import { describe, expect, test } from "bun:test";
import { cfg, deps, fakeProvider, thread } from "../../testing/core-classifier-classify-fixtures.ts";
import { answered } from "../../testing/core-settled-fixtures.ts";
import { memStore } from "../../testing/store.ts";
import { classifyIdle } from "../classifier/classify.ts";
import { USAGE_KEY } from "../classifier/classify-budget.ts";
import { ProviderError } from "../classifier/providers.ts";
import { askQuestion, questionStates } from "../items/questions.ts";
import { claimWake, pageClaim } from "../items/questions-claim.ts";
import { plainAnswer } from "../items/questions-wake.ts";
import type { Store } from "../store/store.ts";
import { type Heard, hearWords, offerQuestion, offerRulingsPass } from "./ruling-offer.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const heard = (words: string, t = NOW): Heard => ({ t, words, from: "answer-note", item: "Q-src1" });
const offers = (store: Store) => [...questionStates(store).values()].filter((q) => q.kind === "ruling");

function live(store: Store, provider = fakeProvider(() => ({ lasting_rule: 0.95 })).provider, classifier = cfg()) {
	return offerRulingsPass({
		store,
		conf: "/x",
		log: () => {},
		now: NOW,
		mode: "live",
		classifier,
		provider: () => provider,
	});
}

describe("the settled check", () => {
	test("two distinct short rules: settling one does not suppress the other", async () => {
		const store = memStore();
		answered(store, "Q-old1", offerQuestion(heard("Use Bun"), NOW).title, { label: "No, only that case" });
		hearWords(store, "live", heard("Prefer tabs"));
		const out = await live(store);
		expect(out.verdicts[0]?.outcome).toBe("filed");
		expect(offers(store).map((q) => q.proposedRuling)).toEqual(["Prefer tabs"]);
	});

	/** A real offer of `words`, filed and then declined (its No) or dismissed. */
	function closedOffer(store: Store, words: string, how: "declined" | "dismissed") {
		const o = offerQuestion(heard(words), NOW, "Q-old1");
		if (how === "declined") return answered(store, o.id, o.title, { ...o, label: "No, only that case" });
		askQuestion(store, o, NOW);
		claimWake(store, pageClaim(o, plainAnswer("dismissed", o.id, undefined, new Date(NOW).toISOString())));
	}

	for (const how of ["declined", "dismissed"] as const)
		test(`a ${how} offer stays ${how}: the same rule's words are not offered again, and an unrelated short rule still is`, async () => {
			const store = memStore();
			closedOffer(store, "Use Bun", how);
			hearWords(store, "live", heard("use  bun"));
			hearWords(store, "live", heard("Prefer tabs"));
			const out = await live(store);
			expect(out.verdicts.map((v) => [v.outcome, v.why])).toEqual([
				["skipped", `already ${how} on Q-old1`],
				["filed", undefined],
			]);
			expect(
				offers(store)
					.filter((q) => q.status === "open")
					.map((q) => q.proposedRuling),
			).toEqual(["Prefer tabs"]);
		});
});

describe("long words", () => {
	test("a 4,000-character note is offered whole; longer words are not heard at all (never cut)", async () => {
		const store = memStore();
		const long = `Always squash in acme/site, ${"unless the branch carries a migration ".repeat(100)}`.slice(0, 4000);
		expect(hearWords(store, "live", heard(long))).toBe(true);
		await live(store);
		expect(offers(store)[0]?.proposedRuling).toBe(long.trim());
		expect(hearWords(memStore(), "live", heard(`${long}x`.padEnd(4001, "x")))).toBe(false);
	});
});

describe("the budget", () => {
	test("a failed call that was billed counts its cost against the day", async () => {
		const store = memStore();
		hearWords(store, "live", heard("Always squash"));
		const failing = fakeProvider(() => new ProviderError("bad reply", { costUsd: 0.2 })).provider;
		await live(store, failing);
		expect(store.state.get<{ calls: number; usd: number }>(USAGE_KEY)).toMatchObject({ calls: 1, usd: 0.2 });
		expect(offers(store)).toEqual([]);
	});

	test("the offer and the idle classifier competing for the day's last call: only one call is made", async () => {
		const store = memStore();
		const c = cfg();
		const one = { ...c, budget: { ...c.budget, maxCallsPerDay: 1 } };
		hearWords(store, "live", heard("Always squash"));
		const slow = (p: ReturnType<typeof fakeProvider>) => ({
			...p.provider,
			classify: async (...a: Parameters<typeof p.provider.classify>) => {
				await new Promise((r) => setTimeout(r, 20));
				return p.provider.classify(...a);
			},
		});
		const offerFake = fakeProvider(() => ({ lasting_rule: 0.95 }));
		const idleFake = fakeProvider();
		const { d } = deps(store, slow(idleFake), { now: NOW });
		await Promise.all([live(store, slow(offerFake), one), classifyIdle([thread("a")], one, d)]);
		expect(offerFake.sent.length + idleFake.sent.length).toBe(1);
	});
});
