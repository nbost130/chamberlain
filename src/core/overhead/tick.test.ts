import { describe, expect, test } from "bun:test";
import { NO_PRIVATE_NAMES, privateNamesPattern } from "../../../scripts/private-names.ts";
import { cfgWith, HOUR, MODEL, NOW, wake } from "../../testing/overhead-fixtures.ts";
import {
	crossing,
	fakeT3,
	heldOf,
	inv,
	noop,
	rig,
	rows,
	stateOf,
	testOverheadTicker,
} from "../../testing/overhead-tick-rig.ts";
import { memStore } from "../../testing/store.ts";
import { closeInvestigation, readOverheadState } from "./trigger.ts";

describe("a crossing opens an investigator", () => {
	test("reserves, launches one thread with a titled brief, and records it open with its thread", async () => {
		const r = rig();
		await r.tick();
		expect(r.t3.launched).toHaveLength(1);
		const rec = stateOf(r).investigations[0];
		expect(rec?.status === "open").toBe(true);
		expect(rec?.threadId === `thread-${rec?.id}`).toBe(true);
		expect(rec?.openedAt === NOW).toBe(true);
		expect(rec?.brief === undefined).toBe(true);
		expect(rec?.crossings[0]?.includes("no-op wake rate 40.0%") === true).toBe(true);
		expect(r.t3.launched[0]?.seed === rec?.id).toBe(true);
		expect(r.t3.launched[0]?.title === `Overhead investigation 2026-11-18 ${rec?.id}`).toBe(true);
		expect(r.logs.map((l) => l.event)).toEqual(["overhead-checked", "overhead-investigation"]);
	});

	test("keeps the numbers for the Decisions view, crossing or not", async () => {
		const r = rig({ cfg: cfgWith({ enabled: true, investigator: inv }) });
		await r.tick();
		expect(r.t3.launched).toEqual([]);
		const last = stateOf(r).last;
		expect(last?.noopRate).toBeCloseTo(0.4, 6);
		expect(last?.crossings.length === 0).toBe(true);
		expect(last?.windowLabel === "24 h").toBe(true);
	});

	test("measures once per interval: a second tick inside it does not measure again", async () => {
		const r = rig();
		await r.tick();
		r.advance(2 * HOUR);
		await r.tick();
		expect(r.logs.filter((l) => l.event === "overhead-checked")).toHaveLength(1);
		expect(r.t3.launched).toHaveLength(1);
	});

	test("the interval is the operator's", async () => {
		const r = rig({ cfg: crossing({ checkEveryHours: 1 }) });
		await r.tick();
		r.advance(2 * HOUR);
		await r.tick();
		expect(r.logs.filter((l) => l.event === "overhead-checked")).toHaveLength(2);
	});
});

describe("the guards against a feedback loop", () => {
	test("none while one is held: a crossing the next day is logged as skipped, nothing launches", async () => {
		const r = rig();
		await r.tick();
		r.advance(25 * HOUR);
		await r.tick();
		expect(r.t3.launched).toHaveLength(1);
		const checked = r.logs.filter((l) => l.event === "overhead-checked");
		expect(checked[1]?.fields.opened === false).toBe(true);
		expect(checked[1]?.fields.skipped === "open-investigation").toBe(true);
	});

	test("once closed, still not inside the cooldown; after it, a new one opens", async () => {
		const r = rig({ cfg: crossing({ checkEveryHours: 1 }) });
		await r.tick();
		closeInvestigation(r.store, stateOf(r).investigations[0]?.id as string, { by: "investigator", now: r.at() });
		r.advance(2 * HOUR);
		await r.tick();
		expect(r.t3.launched).toHaveLength(1);
		expect(r.logs.at(-1)?.fields.skipped === "cooldown").toBe(true);
		r.advance(23 * HOUR);
		await r.tick();
		expect(r.t3.launched).toHaveLength(2);
		expect(stateOf(r).investigations.map((i) => i.status)).toEqual(["closed", "open"]);
	});

	test("a real forward jump of the wall clock cannot be told from time passing, so it ends the cooldown: accepted and documented", async () => {
		const r = rig({ cfg: crossing({ checkEveryHours: 1 }) });
		await r.tick();
		closeInvestigation(r.store, stateOf(r).investigations[0]?.id as string, { by: "investigator", now: r.at() });
		r.advance(2 * HOUR);
		r.jump(40 * HOUR);
		await r.tick();
		expect(r.t3.launched).toHaveLength(2);
	});

	test("disabled (monitor on, investigator off): the numbers are kept and nothing launches", async () => {
		const r = rig({ cfg: cfgWith({ enabled: true, triggers: { noopRate: noop } }) });
		await r.tick();
		expect(r.t3.launched).toEqual([]);
		expect(r.logs[0]?.fields.crossings === 1).toBe(true);
		expect(r.logs[0]?.fields.opened === false).toBe(true);
		expect(r.logs[0]?.fields.skipped === "disabled").toBe(true);
	});

	test("at maxOpen 2 and many failed launches, the live reservations are all still tracked and still block a third", async () => {
		const r = rig({ cfg: crossing({ checkEveryHours: 1, investigator: { ...inv, maxOpen: 2, cooldownHours: 0 } }) });
		r.t3.refuse = true;
		for (let i = 0; i < 24; i++) {
			await r.tick();
			r.advance(2 * HOUR);
		}
		expect(stateOf(r).investigations.every((i) => i.closedBy === "launch-failed")).toBe(true);
		expect(stateOf(r).investigations.length).toBeLessThanOrEqual(20);
		r.t3.refuse = false;
		for (let i = 0; i < 4; i++) {
			await r.tick();
			r.advance(2 * HOUR);
		}
		expect(heldOf(r)).toHaveLength(2);
		expect(r.t3.threads.size).toBe(2);
	});
});

describe("fails closed", () => {
	const q = async () => ({ total: 0, incomplete: false, items: [] });
	const run = async (
		section: Record<string, unknown>,
		extra: { query?: () => Promise<string>; gh?: () => Promise<unknown> },
	) => {
		const store = memStore();
		store.usage.upsert(rows());
		const t3 = fakeT3();
		await testOverheadTicker({
			store,
			cfg: cfgWith({ enabled: true, investigator: inv, ...section }),
			model: MODEL,
			gh: extra.gh ?? q,
			...(extra.query ? { query: extra.query } : {}),
			investigator: t3.investigator,
			commands: { note: "n", close: "c", overhead: "o" },
			now: () => NOW,
			log: () => {},
		})();
		return { t3, store };
	};

	test("the cost limit is not judged when GitHub cannot be read: no investigator from it", async () => {
		const { t3, store } = await run(
			{ triggers: { costPerPr: { mode: "trigger", fixedUsd: 0.01 } } },
			{ gh: () => Promise.reject(Error("GitHub read failed")) },
		);
		expect(t3.launched).toEqual([]);
		expect(readOverheadState(store).last?.unavailable.join(" ").includes("merged PRs") === true).toBe(true);
		expect(readOverheadState(store).investigations).toHaveLength(0);
	});

	test("the share is not judged when the fleet total cannot be read: no investigator from it", async () => {
		const { t3, store } = await run(
			{ fleet: { source: "lifeos" }, triggers: { spendShare: { mode: "trigger", threshold: 0.0001 } } },
			{ query: () => Promise.reject(Error("LifeOS query failed")) },
		);
		expect(t3.launched).toEqual([]);
		expect(readOverheadState(store).last?.fleetStatus === "unavailable").toBe(true);
	});

	test("a configured host with no fleet rows makes the share unavailable, so it cannot trigger", async () => {
		const { t3, store } = await run(
			{
				fleet: { source: "lifeos", hosts: ["h1", "h2"] },
				triggers: { spendShare: { mode: "trigger", threshold: 0.0001 } },
			},
			{ query: async () => "k,name,micros\nfleet,h1,400000000" },
		);
		expect(t3.launched).toEqual([]);
		expect(readOverheadState(store).last?.fleetStatus === "unavailable").toBe(true);
	});
});

const PRIVATE = privateNamesPattern(process.env);
const OWN_INSTRUCTIONS = "Lease a worktree with the team tool first.";

/** The brief of an investigator whose operator added instructions of their own. */
async function briefWithInstructions(): Promise<string> {
	const r = rig({ cfg: crossing({ investigator: { ...inv, instructions: OWN_INSTRUCTIONS } }) });
	await r.tick();
	return r.t3.launched[0]?.brief ?? "";
}

describe("what the investigator is told and what is kept", () => {
	test("the brief carries what crossed, the numbers, the no-op wakes by kind with example keys, the dearest turns and how to report back", async () => {
		const withKinds = [
			...Array.from({ length: 4 }, (_, i) => ({
				...wake({ hoursAgo: 1 + i, usd: 2 + i, tools: 0, kind: "turn_ended" }),
				deliveryId: `d-ended-${i}`,
			})),
			...Array.from({ length: 2 }, (_, i) => ({
				...wake({ hoursAgo: 6 + i, usd: 1, tools: 0, kind: "stalled" }),
				deliveryId: `d-stalled-${i}`,
			})),
			...Array.from({ length: 6 }, (_, i) => wake({ hoursAgo: 9 + i, usd: 30, tools: 3 })),
		];
		const r = rig({ rows: withKinds });
		await r.tick();
		const brief = r.t3.launched[0]?.brief ?? "";
		const id = r.t3.launched[0]?.seed as string;
		const wanted = [
			`Overhead investigation ${id}`,
			"CROSSED",
			"THE NUMBERS (the same output as `chamberlain overhead`)",
			"- turn_ended: 4 wakes, $14.00",
			"- stalled: 2 wakes, $2.00",
			"d-ended-3",
			`chamberlain note --from "Overhead investigator"`,
			`chamberlain overhead close ${id}`,
			"Do not deploy",
		];
		// One true or false per wanted text, never the brief: a failure is printed in a public CI log.
		expect(wanted.map((w) => brief.includes(w))).toEqual(wanted.map(() => true));
		expect(/DEAREST TURNS[\s\S]*\$30\.00/.test(brief)).toBe(true);
	});

	test("carries the operator's own instructions at the end, and nothing else operator-specific", async () => {
		const brief = await briefWithInstructions();
		expect(brief.trimEnd().endsWith(OWN_INSTRUCTIONS)).toBe(true);
		expect(/nbost|treehouse|~\/dev/i.test(brief)).toBe(false);
	});

	test.skipIf(!PRIVATE)(
		PRIVATE ? "the brief names nothing on the private list" : `private names in the brief: ${NO_PRIVATE_NAMES}`,
		async () => {
			const brief = await briefWithInstructions();
			expect(brief.length).toBeGreaterThan(0);
			// true or false only: a failure is printed in a public CI log, which must not show the pattern.
			expect(PRIVATE!.test(brief)).toBe(false);
		},
	);

	test("without a price for the Steward's model the brief ranks and shows tokens, not dollars", async () => {
		const store = memStore();
		store.usage.upsert(rows().map((r) => ({ ...r, model: "unpriced-model" })));
		const t3 = fakeT3();
		await testOverheadTicker({
			store,
			cfg: crossing(),
			model: "unpriced-model",
			gh: async () => ({ total: 0, incomplete: false, items: [] }),
			investigator: t3.investigator,
			commands: { note: "n", close: "c", overhead: "o" },
			now: () => NOW,
			log: () => {},
		})();
		expect(/k tokens/.test(t3.launched.at(-1)?.brief ?? "")).toBe(true);
	});

	test("a failed read's own text never reaches the report, the stored numbers, the brief or the logs: a dummy credential is redacted", async () => {
		const dummy = `${"gh"}p_${"X".repeat(36)}`;
		const r = rig({
			gh: async () => Promise.reject(Error(`HTTP 401 Bad credentials: Authorization: token ${dummy}`)),
		});
		await r.tick();
		const everything = JSON.stringify({
			state: stateOf(r),
			logs: r.logs.map((l) => ({ ...l, fields: { ...l.fields, error: undefined } })),
			launched: r.t3.launched.map((l) => [l.seed, l.title, l.brief]),
		});
		expect(everything.includes(dummy)).toBe(false);
		expect(everything.includes("Bad credentials")).toBe(false);
		expect(stateOf(r).last?.unavailable.join(" ").includes("merged PRs: unavailable (http-4xx)") === true).toBe(true);
		expect(r.t3.launched[0]?.brief.includes("UNAVAILABLE: merged PRs: unavailable (http-4xx)")).toBe(true);
	});
});
