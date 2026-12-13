/**
 * Retire on task close (#178): a ruling with untilClosed leaves force only on a confirmed close or merge. An open item keeps it; a lookup
 * that fails keeps it in force and raises an alarm naming it, cleared once the reference reads again.
 */
import { describe, expect, test } from "bun:test";
import { fakeGh } from "../../testing/core-hold-reconcile-fixtures.ts";
import { memStore } from "../../testing/store.ts";
import { addInForce, readRulings } from "./rulings.ts";
import { alarmKey, CLOSED_PASS_MS, nextRefs, retireClosedRulings } from "./rulings-closed.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const CLOSED = "2026-11-30T09:15:00Z";

function setup(untilClosed: string) {
	const store = memStore();
	const r = addInForce(
		store,
		{
			words: "hold the release",
			decides: "Hold the release",
			source: "chat",
			how: "stated in chat",
			opts: { untilClosed },
		},
		() => NOW,
	);
	const alarms: Record<string, string> = {};
	const cleared: string[] = [];
	const deps = {
		store,
		now: NOW,
		force: true,
		alarm: (key: string, title: string) => {
			alarms[key] = title;
		},
		clearAlarm: (key: string) => {
			cleared.push(key);
			delete alarms[key];
		},
	};
	return { store, id: r.id, alarms, cleared, deps };
}
const issue = (state: string, closed_at: string | null = null) => ({ state, closed_at, pr: false });

describe("untilClosed", () => {
	test("a closed issue retires the ruling as until-closed, with what was seen; the record stays", async () => {
		const s = setup("acme/site#12");
		const { gh } = fakeGh({ "repos/acme/site/issues/12": issue("closed", CLOSED) });
		const out = await retireClosedRulings({ ...s.deps, gh });
		expect(out.retired).toEqual([s.id]);
		const [r] = readRulings(s.store);
		expect([r?.status, r?.retiredHow, r?.retiredWhy]).toEqual([
			"retired",
			"until-closed",
			"issue acme/site#12 closed 2026-11-30T09:15Z",
		]);
		expect(s.cleared).toEqual([alarmKey("acme/site#12")]);
	});

	test("a merged PR retires it (the issue read says it is a PR, so the PR is read)", async () => {
		const s = setup("acme/site#40");
		const { gh, calls } = fakeGh({
			"repos/acme/site/issues/40": { state: "closed", closed_at: CLOSED, pr: true },
			"repos/acme/site/pulls/40": { state: "closed", merged_at: CLOSED, closed_at: CLOSED },
		});
		const out = await retireClosedRulings({ ...s.deps, gh });
		expect(out.retired).toEqual([s.id]);
		expect(calls).toEqual(["repos/acme/site/issues/40", "repos/acme/site/pulls/40"]);
		expect(readRulings(s.store)[0]?.retiredWhy).toBe("PR acme/site#40 merged 2026-11-30T09:15Z");
	});

	test("an open item keeps it in force and raises nothing", async () => {
		const s = setup("acme/site#12");
		const { gh } = fakeGh({ "repos/acme/site/issues/12": issue("open") });
		const out = await retireClosedRulings({ ...s.deps, gh });
		expect([out.retired, out.live]).toEqual([[], [s.id]]);
		expect(readRulings(s.store)[0]?.status).toBe("in-force");
		expect(s.alarms).toEqual({});
	});

	test("a lookup failure keeps it in force and raises an alarm naming it; the next good read clears the alarm", async () => {
		const s = setup("acme/site#12");
		const down = fakeGh({}); // every read: HTTP 502
		const out = await retireClosedRulings({ ...s.deps, gh: down.gh });
		expect(out.failed.map((f) => f.ref)).toEqual(["acme/site#12"]);
		expect(readRulings(s.store)[0]?.status).toBe("in-force");
		expect(s.alarms[alarmKey("acme/site#12")]).toBe(`Ruling ${s.id}: could not read acme/site#12`);
		const up = fakeGh({ "repos/acme/site/issues/12": issue("open") });
		await retireClosedRulings({ ...s.deps, gh: up.gh });
		expect(s.alarms).toEqual({});
		expect(readRulings(s.store)[0]?.status).toBe("in-force");
	});

	test("no GitHub reader at all: in force, alarmed, never retired on a guess", async () => {
		const s = setup("acme/site#12");
		const out = await retireClosedRulings(s.deps);
		expect(out.failed).toHaveLength(1);
		expect(readRulings(s.store)[0]?.status).toBe("in-force");
	});

	test("the pass runs at most every CLOSED_PASS_MS unless forced", async () => {
		const s = setup("acme/site#12");
		const { gh, calls } = fakeGh({ "repos/acme/site/issues/12": issue("open") });
		const d = { ...s.deps, gh, force: false };
		expect((await retireClosedRulings(d)).ran).toBe(true);
		expect((await retireClosedRulings({ ...d, now: NOW + 1000 })).ran).toBe(false);
		expect((await retireClosedRulings({ ...d, now: NOW + CLOSED_PASS_MS })).ran).toBe(true);
		expect(calls).toHaveLength(2);
	});

	test("past 20 references, a later pass reads the 21st: a closed one retires though the first 20 stay open", async () => {
		const store = memStore();
		const ref = (n: number) => `acme/site#${100 + n}`;
		const table: Record<string, unknown> = {};
		for (let n = 1; n <= 21; n++) {
			addInForce(
				store,
				{
					words: `hold ${n}`,
					decides: `Hold ${n}`,
					source: "chat",
					how: "stated in chat",
					opts: { untilClosed: ref(n) },
				},
				() => NOW,
			);
			table[`repos/acme/site/issues/${100 + n}`] = n === 21 ? issue("closed", CLOSED) : issue("open");
		}
		const { gh } = fakeGh(table);
		const d = { store, gh, now: NOW, force: true, alarm: () => {}, clearAlarm: () => {} };
		const first = await retireClosedRulings(d);
		expect([first.live.length, first.retired]).toEqual([20, []]);
		const second = await retireClosedRulings(d);
		expect(second.retired).toHaveLength(1);
		expect(readRulings(store).find((r) => r.untilClosed === ref(21))?.status).toBe("retired");
	});

	test("a retirement that throws raises that reference's alarm and the pass goes on to the next", async () => {
		const s = setup("acme/site#12");
		const other = addInForce(
			s.store,
			{
				words: "freeze",
				decides: "Freeze",
				source: "chat",
				how: "stated in chat",
				opts: { untilClosed: "acme/site#13" },
			},
			() => NOW,
		);
		const save = s.store.rulings.save.bind(s.store.rulings);
		s.store.rulings.save = (r) => {
			if (r.id === s.id) throw Error("disk full");
			save(r);
		};
		const { gh } = fakeGh({
			"repos/acme/site/issues/12": issue("closed", CLOSED),
			"repos/acme/site/issues/13": issue("closed", CLOSED),
		});
		const out = await retireClosedRulings({ ...s.deps, gh });
		expect(out.retired).toEqual([other.id]);
		expect(out.failed.map((f) => f.ref)).toEqual(["acme/site#12"]);
		expect(Object.keys(s.alarms)).toEqual([alarmKey("acme/site#12")]);
		expect(readRulings(s.store).map((r) => [r.id, r.status])).toEqual([
			[s.id, "in-force"],
			[other.id, "retired"],
		]);
	});

	test("nextRefs wraps round after the last one read", () => {
		expect(nextRefs(["c", "a", "b"], undefined, 2)).toEqual(["a", "b"]);
		expect(nextRefs(["c", "a", "b"], "b", 2)).toEqual(["c", "a"]);
		expect(nextRefs(["a", "b"], "z", 5)).toEqual(["a", "b"]);
	});
});
