/**
 * Issue 167: `wakes cancel` of a wake whose fresh command T3 never answered. The command stays unresolved for good (only the lane records an answer, and
 * it resends only while the wake is pending), so the off guard must not count it, or `freshContext` off is refused forever. The guard counts only the
 * unanswered commands whose wake the webhook could still send: pending, or dead-lettered (a retry makes it pending). A cancelled wake is a tombstone:
 * no transport sends it again, on or off. The news its command carried stays claimed while the lane runs; a relay started off does not read the
 * claim, so it composes that news and sends it by the webhook.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { useFreshRig } from "../../testing/fresh-lane-fixtures.ts";
import type { FreshRig } from "../../testing/fresh-relay-rig.ts";
import { testRelay } from "../../testing/relay.ts";
import { memStore } from "../../testing/store.ts";
import { openStore } from "../store/sqlite-store.ts";
import type { Store } from "../store/store.ts";
import { checkFreshStart, recordFreshStart } from "./fresh-start.ts";
import { runWakesCli } from "./wakes-cli.ts";

const { make, drain, alarmCount } = useFreshRig();

/** A wake with one fresh command T3 has not answered, carrying `news`, and one attempt behind it, as the lane leaves it after a lost reply. */
function unanswered(s: Store, id: string, news: string[] = []): void {
	for (const n of news) s.wakes.hold({ deliveryId: n, message: `news text ${n}`, queuedAt: 1, kind: "turn_ended" });
	s.wakes.enqueue({ deliveryId: id, message: `text of ${id}`, queuedAt: 2, kind: "needs_input" });
	s.wakes.beginAttempt(s.wakes.find(id)?.id as number, 3);
	s.fresh.mint({
		commandId: `${id}#1`,
		deliveryId: id,
		seq: 1,
		threadId: "steward-1",
		gen: 1,
		text: `command text of ${id}`,
		newsIds: news,
		createdAt: 3,
	});
}

const cli = (s: Store, argv: string[]) => {
	const lines: string[] = [];
	const code = runWakesCli(s, argv, (l) => lines.push(l));
	return { code, text: lines.join("\n") };
};

/** Everything the database holds that a start could change, the state keys apart. */
const tables = (r: FreshRig) =>
	JSON.stringify({
		outbox: r.store.wakes.rows("all"),
		held: r.store.wakes.held(),
		commands: r.store.wakes.rows("all").flatMap((w) => r.store.fresh.commands(w.deliveryId)),
		unresolved: r.store.fresh.unresolved(),
		items: r.store.items.list(),
	});
const state = (r: FreshRig) => r.store.state.keys("").map((k) => [k, r.store.state.get(k)]);

describe("the off guard after a cancel (Q1, Q2)", () => {
	test("a cancelled wake's unanswered command no longer refuses off: the check passes and `wakes fresh-check off` exits 0", () => {
		const s = memStore();
		unanswered(s, "w1");
		expect(checkFreshStart(s, "off")).toBeDefined();
		expect(cli(s, ["cancel", "w1"]).code).toBe(0);
		expect(checkFreshStart(s, "off")).toBeUndefined();
		const check = cli(s, ["fresh-check", "off"]);
		expect(check.code).toBe(0);
		expect(check.text).toBe("ok: the daemon can start with freshContext off");
		// the command itself is untouched: still unresolved, never given an answer it did not get
		expect(s.fresh.unresolved().map((c) => c.commandId)).toEqual(["w1#1"]);
		s.close();
	});

	test("a pending wake's unanswered command still refuses", () => {
		const s = memStore();
		unanswered(s, "w1");
		expect(checkFreshStart(s, "off")?.summary).toContain("w1");
		expect(cli(s, ["fresh-check", "off"]).code).toBe(1);
		s.close();
	});

	test("a dead-lettered wake's unanswered command still refuses: a retry would make it pending and the webhook would send it", () => {
		const s = memStore();
		unanswered(s, "w1");
		expect(s.wakes.finish(s.wakes.find("w1")?.id as number, "dead_letter", 4)).toBe(true);
		expect(checkFreshStart(s, "off")?.summary).toContain("w1");
		expect(cli(s, ["fresh-check", "off"]).code).toBe(1);
		s.close();
	});

	test("a cancelled one beside a pending one refuses, and names only the pending one", () => {
		const s = memStore();
		unanswered(s, "gone");
		unanswered(s, "live");
		s.wakes.cancel("gone", 4);
		const why = checkFreshStart(s, "off");
		expect(why?.summary).toContain("live");
		expect(why?.summary).not.toContain("gone");
		expect(why?.summary).toMatch(/^1 fresh wake command has no answer/);
		s.close();
	});

	test("once retention prunes the cancelled row, the guard still lets off start, and the command is kept, unresolved, for good (Q7)", () => {
		const s = memStore();
		unanswered(s, "w1", ["n1"]);
		s.wakes.cancel("w1", 4);
		expect(s.wakes.prune(Number.MAX_SAFE_INTEGER)).toBe(1);
		expect(s.wakes.find("w1")).toBeUndefined();
		expect(checkFreshStart(s, "off")).toBeUndefined();
		// PRUNABLE leaves a wake's commands while any of them has no result: this one never gets one, so it is kept deliberately
		expect(s.fresh.prune(Number.MAX_SAFE_INTEGER)).toBe(0);
		expect(s.fresh.commands("w1").map((c) => c.commandId)).toEqual(["w1#1"]);
		s.close();
	});
});

describe("`wakes cancel` says what becomes of an unanswered command's news", () => {
	test("it names the command and its news, and says a start with freshContext off sends that news by the webhook", () => {
		const s = memStore();
		unanswered(s, "w1", ["n1", "n2"]);
		const out = cli(s, ["cancel", "w1"]);
		expect(out.code).toBe(0);
		expect(out.text).toContain("w1 is cancelled and kept as a tombstone");
		expect(out.text).toContain("w1#1");
		expect(out.text).toContain("n1, n2");
		expect(out.text).toContain("freshContext off");
		expect(out.text).toContain("webhook");
		expect(out.text).toContain("repeat");
		s.close();
	});

	test("a wake without a fresh command prints exactly what it always printed", () => {
		const s = memStore();
		s.wakes.enqueue({ deliveryId: "w1", message: "text of w1", queuedAt: 2, kind: "needs_input" });
		expect(cli(s, ["cancel", "w1"]).text).toBe(
			"cancel: w1 is cancelled and kept as a tombstone; it is not recorded as delivered and nothing will send or queue it again",
		);
		s.close();
	});
});

describe("restarting across the cancel (Q3, Q4, Q6, Q7)", () => {
	test("on, lost reply, cancel, off, on: the cancelled wake is never sent again by either transport and never gets another command", async () => {
		const r = make();
		r.hold("n1");
		r.enqueue("w1");
		r.plan.t3.push("lost");
		await r.pass();
		expect(r.store.fresh.commands("w1").map((c) => c.newsIds)).toEqual([["n1"]]);
		const sends = r.truth.requests.length;
		r.cancel("w1");
		// on: the news stays claimed by the command and one alarm names it (Q4, on)
		await r.pass();
		expect(alarmCount(r, "wake-news-cancelled:w1:1")).toBe(1);
		expect(r.store.wakes.held()).toEqual([]);
		// off is permitted, and that start writes only the mode key (Q6)
		const before = tables(r);
		expect(r.store.state.get("fresh-mode")).toBe("on");
		const was = state(r).filter(([k]) => k !== "fresh-mode");
		r.world.policy = "off";
		r.restart();
		expect(r.refusals).toEqual([]);
		expect(r.running()).toBe("off");
		expect(tables(r)).toBe(before);
		expect(state(r)).toEqual(was);
		// off: no send of w1 by any transport (Q3)
		r.enqueue("w2");
		await drain(r, 4);
		expect(r.truth.web.map((w) => w.id)).not.toContain("w1");
		expect(r.truth.web.map((w) => w.id)).toContain("w2");
		expect(r.truth.requests.length).toBe(sends);
		expect(r.row("w1")?.status).toBe("cancelled");
		// on again: permitted (a cancelled wake is settled), and w1 is neither resent nor given a new command (Q7)
		r.world.policy = "every-wake";
		r.restart();
		expect(r.refusals).toEqual([]);
		expect(r.running()).toBe("every-wake");
		r.enqueue("w3");
		await drain(r, 4);
		expect(r.truth.requests.filter((q) => q.seed === r.seed("w1"))).toHaveLength(1);
		expect(r.store.fresh.commands("w1").map((c) => [c.seq, c.result])).toEqual([[1, undefined]]);
		expect(r.row("w1")?.status).toBe("cancelled");
		expect(r.truth.web.map((w) => w.id)).not.toContain("w1");
	});

	test("off after the cancel, in a new process: the relay does not read the claim, so it sends the held news by the webhook, under the news's own delivery id (Q4, off)", async () => {
		const dir = mkdtempSync(`${tmpdir()}/chamberlain-cancel-off-`);
		try {
			const path = `${dir}/c.db`;
			const on = openStore(path);
			unanswered(on, "w1", ["n1"]);
			on.fresh.claimNews();
			expect(on.wakes.held()).toEqual([]);
			expect(cli(on, ["cancel", "w1"]).code).toBe(0);
			// the lane's connection still sees the news as claimed
			expect(on.wakes.held()).toEqual([]);
			on.close();

			const off = openStore(path);
			expect(checkFreshStart(off, "off")).toBeUndefined();
			recordFreshStart(off, "off");
			const posts: { id: string; text: string }[] = [];
			const wake = {
				ready: () => true,
				send: async (id: string, text: string) => {
					posts.push({ id, text });
					return { ok: true, status: 202 };
				},
			};
			const { drain: drainOff } = testRelay(off, wake, {
				freshContext: { policy: "off", thresholdTokens: 120_000, state: dir },
			});
			await drainOff();
			expect(posts.map((p) => p.id)).toEqual(["n1"]);
			expect(posts[0]?.text).toContain("news text n1");
			expect(off.wakes.isDelivered("n1")).toBe(true);
			expect(off.wakes.find("w1")?.status).toBe("cancelled");
			// the off relay wrote nothing to the fresh tables: the command is as it was
			expect(off.fresh.commands("w1").map((c) => [c.commandId, c.result])).toEqual([["w1#1", undefined]]);
			off.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
