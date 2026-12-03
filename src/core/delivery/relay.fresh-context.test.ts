/**
 * Fresh-context wakes (#151): the policy decides at the send gate, and a fresh wake carries the rights in full and the pointer to the
 * open-loops and recent-conversation files. Every wake that cannot carry them goes as it always did.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { useCoreRelayFixtures } from "../../testing/core-relay-fixtures.ts";
import { inlineWorldOf } from "../../testing/core-rights-inline-fixtures.ts";
import { rightsInlineHead } from "../messages.ts";
import {
	DEFAULT_FRESH_POLICY,
	ensureFreshFiles,
	type FreshConfig,
	OPEN_LOOPS_CAP,
	openLoopsPath,
	recentConversationPath,
} from "../steward/fresh-context.ts";
import { DELIVERY_ID_LINE } from "./deliver.ts";
import { createRelay } from "./relay.ts";

const fx = useCoreRelayFixtures(createRelay);
const { BLOCK } = fx;
const inlineWorld = inlineWorldOf(fx);
const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** A state directory whose two continuity files the Steward has written. */
function stateDir(over: { openLoops?: string; recent?: string } = {}): string {
	const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
	dirs.push(d);
	writeFileSync(openLoopsPath(d), over.openLoops ?? "- merge #5 once green (owner: Steward)\n");
	writeFileSync(recentConversationPath(d), over.recent ?? "Operator asked for the rollup. Steward replied: queued.\n");
	return d;
}
const STATE = stateDir();
const cfg = (o: Partial<FreshConfig> = {}): FreshConfig => ({
	policy: "every-wake",
	thresholdTokens: 120_000,
	state: STATE,
	...o,
});

describe("fresh-context wakes", () => {
	test("off by default: with the default policy no wake is sent fresh, no pointer is added and the rights record is left alone", async () => {
		expect(DEFAULT_FRESH_POLICY).toBe("off");
		const r = inlineWorld({ freshContext: cfg({ policy: DEFAULT_FRESH_POLICY }) });
		r.pointer("w1");
		r.pointer("w2");
		await r.relay().pass();
		await r.relay().pass();
		expect(r.posts.every((p) => p.opts === undefined)).toBe(true);
		expect(r.posts.some((p) => p.message.includes(openLoopsPath(STATE)))).toBe(false);
		expect(r.events.some((e) => e.event.startsWith("wake-fresh"))).toBe(false);
	});

	test("every-wake, when configured, sends a wake with freshContext", async () => {
		const r = inlineWorld({ freshContext: cfg() });
		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts[0]!.opts).toMatchObject({ freshContext: true });
		expect(r.events.find((e) => e.event === "wake-fresh")?.data).toMatchObject({
			deliveryId: "w1",
			policy: "every-wake",
		});
	});

	test("the fresh wake carries the rights in full, the pointer to both files, and the delivery id last", async () => {
		const r = inlineWorld({ freshContext: cfg() });
		r.pointer("w1");
		await r.relay().pass();
		const sent = r.posts[0]!.message;
		expect(sent).toContain(rightsInlineHead);
		expect(sent).toContain(BLOCK);
		expect(sent).toContain(openLoopsPath(STATE));
		expect(sent).toContain(recentConversationPath(STATE));
		expect(sent.indexOf(BLOCK)).toBeLessThan(sent.indexOf(openLoopsPath(STATE)));
		expect(sent.endsWith(DELIVERY_ID_LINE("w1"))).toBe(true);
		// the stored row is never edited
		expect(r.store.wakes.find("w1")).toMatchObject({ message: "text of w1", status: "delivered" });
	});

	test("every wake is fresh and carries the rights again, not only the first", async () => {
		const r = inlineWorld({ freshContext: cfg() });
		r.pointer("w1");
		await r.relay().pass();
		r.pointer("w2");
		await r.relay().pass();
		expect(r.posts.map((p) => p.opts?.freshContext)).toEqual([true, true]);
		expect(r.posts[1]!.message).toContain(BLOCK);
		expect(r.posts[1]!.message).toContain(openLoopsPath(STATE));
	});

	test("off: no wake is fresh, no pointer, and the wake is exactly what it was before", async () => {
		const r = inlineWorld({ freshContext: cfg({ policy: "off" }) });
		r.pointer("w1");
		r.pointer("w2");
		await r.relay().pass();
		await r.relay().pass();
		expect(r.posts.every((p) => p.opts === undefined)).toBe(true);
		expect(r.posts.some((p) => p.message.includes(openLoopsPath(STATE)))).toBe(false);
		expect(r.posts[1]!.message).toBe(`text of w2\n${DELIVERY_ID_LINE("w2")}`);
	});

	test("no policy configured is the old behaviour", async () => {
		const r = inlineWorld();
		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts[0]!.opts).toBeUndefined();
		expect(r.posts[0]!.message).not.toContain(openLoopsPath(STATE));
	});

	test("threshold: under the line the wake continues the session, at or over it the wake starts fresh", async () => {
		const r = inlineWorld({ freshContext: cfg({ policy: "threshold" }) });
		r.st.used = 119_999;
		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts[0]!.opts).toBeUndefined();
		expect(r.posts[0]!.message).not.toContain(openLoopsPath(STATE));
		expect(r.events.find((e) => e.event === "wake-fresh-skipped")?.data).toMatchObject({
			deliveryId: "w1",
			contextTokens: 119_999,
			thresholdTokens: 120_000,
		});
		r.st.used = 120_000;
		r.pointer("w2");
		await r.relay().pass();
		expect(r.posts[1]!.opts).toMatchObject({ freshContext: true });
		expect(r.posts[1]!.message).toContain(BLOCK);
		expect(r.events.find((e) => e.event === "wake-fresh")?.data).toMatchObject({
			deliveryId: "w2",
			contextTokens: 120_000,
		});
	});

	test("threshold with an unreadable size does not reset", async () => {
		const r = inlineWorld({ freshContext: cfg({ policy: "threshold" }) });
		delete r.st.used;
		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts[0]!.opts).toBeUndefined();
	});

	test("a transport that cannot start fresh is never asked", async () => {
		const r = inlineWorld({ freshContext: cfg(), canFresh: false });
		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts[0]!.opts).toBeUndefined();
		expect(r.posts[0]!.message).not.toContain(openLoopsPath(STATE));
	});

	test("rightsInline off: no wake is fresh, because a fresh session could not be given the rights", async () => {
		const r = inlineWorld({ freshContext: cfg(), inline: false });
		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts.every((p) => p.opts === undefined)).toBe(true);
	});

	test("a digest of two transfers, or one carrying a hand-off or a prerequisite, is never fresh (its own kind is `digest`)", async () => {
		for (const kinds of [
			["transfer", "transfer"],
			["needs_input", "handoff"],
			["rights", "turn_ended"],
		]) {
			const r = inlineWorld({ freshContext: cfg() });
			kinds.forEach((kind, i) => {
				r.store.wakes.hold({ deliveryId: `m${i}:g3`, message: `text of m${i}`, queuedAt: r.clock.t, kind });
			});
			await r.relay().pass();
			const row = r.store.wakes.rows("all").find((w) => w.members.length === 2);
			expect(row?.kind).toBe("digest");
			expect(r.posts).toHaveLength(1);
			expect(r.posts[0]!.opts).toBeUndefined();
			expect(r.posts[0]!.message).not.toContain(openLoopsPath(STATE));
		}
	});

	test("a digest of ordinary held wakes is fresh like any other wake", async () => {
		const r = inlineWorld({ freshContext: cfg() });
		for (const [i, kind] of ["turn_ended", "note"].entries())
			r.store.wakes.hold({ deliveryId: `o${i}`, message: `text of o${i}`, queuedAt: r.clock.t, kind });
		await r.relay().pass();
		expect(r.store.wakes.rows("all").find((w) => w.members.length === 2)?.kind).toBe("digest");
		expect(r.posts[0]!.opts).toMatchObject({ freshContext: true });
	});

	test("a hand-off wake keeps the Steward's own conversation", async () => {
		const r = inlineWorld({ freshContext: cfg() });
		r.outbox.deliver("text of h1", "h1", { kind: "handoff" });
		await r.relay().pass();
		expect(r.posts[0]!.opts).toBeUndefined();
		expect(r.posts[0]!.message).not.toContain(openLoopsPath(STATE));
	});

	test("unreadable rights: the wake goes as before, never fresh without the rights", async () => {
		const r = inlineWorld({ freshContext: cfg() });
		r.st.broken = true;
		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts[0]!.opts).toBeUndefined();
		expect(r.posts[0]!.message).not.toContain(openLoopsPath(STATE));
	});

	describe("the continuity files", () => {
		const first = async (state: string) => {
			const r = inlineWorld({ freshContext: cfg({ state }) });
			r.pointer("w1");
			await r.relay().pass();
			return r;
		};

		test("until the Steward has written both files, a wake continues the session with a note, so no open loop is lost", async () => {
			const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
			dirs.push(d);
			ensureFreshFiles(d);
			const r = await first(d);
			expect(r.posts[0]!.opts).toBeUndefined();
			expect(r.posts[0]!.message).toContain("continuity files are not ready");
			expect(r.posts[0]!.message).toContain("steward-open-loops.md: not written yet");
			expect(r.posts[0]!.message).toContain(openLoopsPath(d));
			expect(r.events.find((e) => e.event === "wake-fresh-skipped")?.data?.reason).toContain("not ready");
			// the rights record is untouched: nothing was dropped for a fresh start that did not happen
			expect(r.record()).toMatchObject({ steward: "steward-1" });
		});

		test("once the Steward writes both, the next wake is fresh", async () => {
			const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
			dirs.push(d);
			ensureFreshFiles(d);
			const r = inlineWorld({ freshContext: cfg({ state: d }) });
			r.pointer("w1");
			await r.relay().pass();
			writeFileSync(openLoopsPath(d), "- watch PR #152 (owner: Steward)\n");
			writeFileSync(recentConversationPath(d), "Operator: hold the merge. Steward: held.\n");
			r.pointer("w2");
			await r.relay().pass();
			expect(r.posts.map((p) => p.opts?.freshContext)).toEqual([undefined, true]);
		});

		test("a file over its size cap is not relied on", async () => {
			const r = await first(stateDir({ openLoops: `- loop\n${"x".repeat(OPEN_LOOPS_CAP)}\n` }));
			expect(r.posts[0]!.opts).toBeUndefined();
			expect(r.posts[0]!.message).toContain(`over its ${OPEN_LOOPS_CAP} byte cap`);
		});

		test("an empty file is not relied on, and neither is one holding a URL with credentials in it", async () => {
			const empty = await first(stateDir({ openLoops: "  \n" }));
			expect(empty.posts[0]!.opts).toBeUndefined();
			expect(empty.posts[0]!.message).toContain("steward-open-loops.md: empty");
			const url = `https://${"user"}:${"pa55word"}@example.com/x`;
			const withUrl = await first(stateDir({ recent: `see ${url}\n` }));
			expect(withUrl.posts[0]!.opts).toBeUndefined();
			expect(withUrl.posts[0]!.message).toContain("holds credential-shaped text");
			expect(JSON.stringify([withUrl.posts, withUrl.events])).not.toContain("pa55word");
		});

		test("a file holding credential-shaped text is not relied on, and none of its text reaches the wake or the log", async () => {
			const secret = `ghp_${"a1b2c3d4e5".repeat(4)}`;
			const r = await first(stateDir({ recent: `Operator pasted ${secret} by mistake\n` }));
			expect(r.posts[0]!.opts).toBeUndefined();
			expect(r.posts[0]!.message).toContain("holds credential-shaped text");
			expect(JSON.stringify([r.posts, r.events])).not.toContain(secret);
		});

		test("the pointer states the caps and forbids secrets, and carries no file content", async () => {
			const r = inlineWorld({ freshContext: cfg() });
			r.pointer("w1");
			await r.relay().pass();
			expect(r.posts[0]!.message).toContain(`at most ${OPEN_LOOPS_CAP} bytes`);
			expect(r.posts[0]!.message).toContain("Never put a token, password, key or credential URL");
			expect(r.posts[0]!.message).not.toContain("merge #5 once green");
		});
	});
});
