import { describe, expect, test } from "bun:test";
import { facts, fakeGh, hold, machine, NOW, run, whats } from "../../testing/core-hold-reconcile-fixtures.ts";
import { memStore } from "../../testing/store.ts";
import { obsFor } from "../log.ts";
import { closeLoop, LOOPS, loopsOpen, setLoop } from "../ops/loops.ts";
import type { GhRead } from "./hold-lookup.ts";
import { BACKOFF_MS, REF_PASS_MS } from "./hold-reconcile.ts";

describe("ref reconciler: PR-bearing open loops", () => {
	test("merged and closed PRs auto-close pr: and rollup: loops; open PRs and followup: loops stay open", async () => {
		const store = memStore();
		const t = new Date(NOW);
		setLoop(store, { key: "pr:o/r#1", summary: "fix round 2", rounds: 2 }, t);
		setLoop(store, { key: "rollup:o/r#2", summary: "in next rollup" }, t);
		setLoop(store, { key: "pr:o/r#3", summary: "still open" }, t);
		setLoop(store, { key: "followup:post-merge-check", summary: "verify deploy after merge" }, t);

		const { gh, calls } = fakeGh({
			"repos/o/r/pulls/1": { state: "closed", merged_at: "2026-12-07T12:00:00Z" },
			"repos/o/r/pulls/2": { state: "closed", merged_at: null, closed_at: "2026-12-07T12:05:00Z" },
			"repos/o/r/pulls/3": { state: "open", merged_at: null },
		});
		const r = await run(store, gh, async () => [machine("m", { "th-1": facts({ settled: true }) })]);
		expect(r).toMatchObject({ ran: true, closed: 0, loopsClosed: 2, lookups: 3, requests: 3, errors: 0 });
		expect(calls.sort()).toEqual(["repos/o/r/pulls/1", "repos/o/r/pulls/2", "repos/o/r/pulls/3"]);
		expect(loopsOpen(store).map((l) => l.key)).toEqual(["pr:o/r#3", "followup:post-merge-check"]);
		expect((store.items.get(LOOPS, "pr:o/r#1")?.payload as { how?: string } | undefined)?.how).toContain(
			"PR o/r#1 merged 2026-12-07T12:00Z; closed by the daemon's ref reconciler.",
		);
	});

	test("shares one GitHub lookup when both a hold and a loop reference the same PR", async () => {
		const store = memStore();
		hold(store, { thread: "Deploy", what: "deploy gate", ref: { pr: "o/r#9" } });
		setLoop(store, { key: "pr:o/r#9", summary: "review fixes", rounds: 1 }, new Date(NOW));
		setLoop(store, { key: "rollup:o/r#9", summary: "bundled in rollup" }, new Date(NOW));
		const { gh, calls } = fakeGh({
			"repos/o/r/pulls/9": { state: "closed", merged_at: "2026-12-07T13:00:00Z" },
		});
		const r = await run(store, gh);
		expect(calls).toEqual(["repos/o/r/pulls/9"]);
		expect(r).toMatchObject({ ran: true, closed: 1, loopsClosed: 2, lookups: 1, requests: 1, errors: 0 });
		expect(loopsOpen(store)).toEqual([]);
	});

	test("occurrence guard: a loop closed and reopened while a lookup is in flight is NOT closed by that lookup", async () => {
		const store = memStore();
		const t = new Date(NOW);
		setLoop(store, { key: "pr:o/r#55", summary: "first occurrence", rounds: 1 }, t);

		// Simulate close + reopen at the exact same millisecond while the GitHub request is in flight.
		const gh: GhRead = async () => {
			closeLoop(store, "pr:o/r#55", "closed manually", t);
			setLoop(store, { key: "pr:o/r#55", summary: "reopened occurrence", rounds: 1 }, t);
			return { state: "closed", merged_at: "2026-12-07T14:00:00Z" };
		};
		const r = await run(store, gh);
		expect(r.loopsClosed).toBeUndefined();
		const open = loopsOpen(store);
		expect(open).toHaveLength(1);
		expect(open[0]).toMatchObject({ key: "pr:o/r#55", summary: "reopened occurrence", occurrence: 2 });
	});

	test("lookup errors and rate limits fail closed and share backoff with holds", async () => {
		const store = memStore();
		setLoop(store, { key: "pr:o/r#77", summary: "flaky check" }, new Date(NOW));
		const errGh: GhRead = async () => {
			throw Error("HTTP 429 rate limit exceeded");
		};
		const first = await run(store, errGh, undefined, NOW);
		expect(first).toMatchObject({ ran: true, closed: 0, errors: 1, backoff: true });
		expect(first.loopsClosed).toBeUndefined();
		expect(loopsOpen(store).map((l) => l.key)).toEqual(["pr:o/r#77"]);

		const { gh: okGh, calls } = fakeGh({
			"repos/o/r/pulls/77": { state: "closed", merged_at: "2026-12-07T15:00:00Z" },
		});
		// During backoff window, no GitHub request is made.
		await run(store, okGh, undefined, NOW + REF_PASS_MS + 1);
		expect(calls).toEqual([]);
		expect(loopsOpen(store).map((l) => l.key)).toEqual(["pr:o/r#77"]);

		// Once backoff expires, the loop closes.
		const after = await run(store, okGh, undefined, NOW + BACKOFF_MS + 1);
		expect(after).toMatchObject({ ran: true, loopsClosed: 1, lookups: 1 });
		expect(loopsOpen(store)).toEqual([]);
	});

	test("a hold created while a loop-only lookup is in flight is NOT closed by that lookup", async () => {
		const store = memStore();
		setLoop(store, { key: "pr:o/r#66", summary: "fix round 1", rounds: 1 }, new Date(NOW));
		const gh: GhRead = async () => {
			// New hold arrives on the same PR after the pass captured open holds.
			hold(store, { thread: "Deploy", what: "post-merge gate", ref: { pr: "o/r#66" } });
			return { state: "closed", merged_at: "2026-12-07T14:30:00Z" };
		};
		const r = await run(store, gh);
		expect(r).toMatchObject({ ran: true, closed: 0, loopsClosed: 1 });
		expect(loopsOpen(store)).toEqual([]);
		expect(whats(store)).toEqual(["Deploy"]);
	});

	test("telemetry registry persists loopsClosed on held-reconciled events", async () => {
		const store = memStore();
		setLoop(store, { key: "pr:o/r#81", summary: "review fixes", rounds: 1 }, new Date(NOW));
		const { gh } = fakeGh({ "repos/o/r/pulls/81": { state: "closed", merged_at: "2026-12-07T16:00:00Z" } });
		const r = await run(store, gh);
		const obs = obsFor(store);
		expect(obs.record("info", "held-reconciled", { ...r }, { ctx: { mod: "reconcile" } })).toBe("stored");
		const rows = obs.handle?.query("SELECT data FROM events WHERE event = 'held-reconciled'").all() as {
			data: string;
		}[];
		expect(rows).toHaveLength(1);
		expect(JSON.parse(rows[0]!.data)).toMatchObject({ closed: 0, loopsClosed: 1, errors: 0, ran: true });
	});
});
