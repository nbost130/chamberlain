/**
 * Fresh-context wakes (#151): the policy decides at the send gate, and a fresh wake carries the rights in full plus the
 * live DB loops CLI pointer and the recent-conversation file pointer. Every wake that cannot carry them goes as before.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { useCoreRelayFixtures } from "../../testing/core-relay-fixtures.ts";
import { inlineWorldOf } from "../../testing/core-rights-inline-fixtures.ts";
import { freshRig } from "../../testing/fresh-relay-rig.ts";
import { rightsInlineHead } from "../messages.ts";
import { loopsOpen, recordLoopsCutover, setLoop } from "../ops/loops.ts";
import {
	DEFAULT_FRESH_POLICY,
	ensureFreshFiles,
	type FreshConfig,
	loopsCommand,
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

/** A state directory whose recent-conversation file the Steward has written. */
function stateDir(over: { recent?: string; legacyLoops?: string } = {}): string {
	const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
	dirs.push(d);
	if (over.legacyLoops !== undefined) writeFileSync(openLoopsPath(d), over.legacyLoops);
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
/** `inlineWorld` with explicit loops cutover recorded (the ready steady state). */
function readyWorld(o: Parameters<typeof inlineWorld>[0] = {}) {
	const r = inlineWorld(o);
	recordLoopsCutover(r.store);
	return r;
}

describe("fresh-context wakes", () => {
	test("off by default: with the default policy no wake is sent fresh, no pointer is added and the rights record is left alone", async () => {
		expect(DEFAULT_FRESH_POLICY).toBe("off");
		const r = readyWorld({ freshContext: cfg({ policy: DEFAULT_FRESH_POLICY }) });
		r.pointer("w1");
		r.pointer("w2");
		await r.relay().pass();
		await r.relay().pass();
		expect(r.posts.every((p) => p.opts === undefined)).toBe(true);
		expect(r.posts.some((p) => p.message.includes(loopsCommand(STATE)))).toBe(false);
		expect(r.events.some((e) => e.event.startsWith("wake-fresh"))).toBe(false);
	});

	test("every-wake sends a fresh wake with full rights, live loops CLI pointer, recent-conversation pointer, and delivery id last", async () => {
		const r = readyWorld({ freshContext: cfg() });
		r.pointer("w1");
		await r.relay().pass();
		const sent = r.posts[0]!.message;
		expect(r.posts[0]!.opts).toMatchObject({ freshContext: true });
		expect(r.events.find((e) => e.event === "wake-fresh")?.data).toMatchObject({
			deliveryId: "w1",
			policy: "every-wake",
		});
		expect(sent).toContain(rightsInlineHead);
		expect(sent).toContain(BLOCK);
		expect(sent).toContain(`${loopsCommand(STATE)} list`);
		expect(sent).toContain(recentConversationPath(STATE));
		expect(sent.indexOf(BLOCK)).toBeLessThan(sent.indexOf(loopsCommand(STATE)));
		expect(sent.endsWith(DELIVERY_ID_LINE("w1"))).toBe(true);
		expect(r.store.wakes.find("w1")).toMatchObject({ message: "text of w1", status: "delivered" });
	});

	test("every wake is fresh and carries the rights again, not only the first", async () => {
		const r = readyWorld({ freshContext: cfg() });
		r.pointer("w1");
		await r.relay().pass();
		r.pointer("w2");
		await r.relay().pass();
		expect(r.posts.map((p) => p.opts?.freshContext)).toEqual([true, true]);
		expect(r.posts[1]!.message).toContain(BLOCK);
		expect(r.posts[1]!.message).toContain(`${loopsCommand(STATE)} list`);
	});

	test("off and unconfigured policies keep the old behaviour", async () => {
		for (const freshContext of [cfg({ policy: "off" }), undefined]) {
			const r = readyWorld({ freshContext });
			r.pointer("w1");
			r.pointer("w2");
			await r.relay().pass();
			await r.relay().pass();
			expect(r.posts.every((p) => p.opts === undefined)).toBe(true);
			expect(r.posts[1]!.message).toBe(`text of w2\n${DELIVERY_ID_LINE("w2")}`);
		}
	});

	test("threshold: below-threshold updates survive in DB and are live when the next wake crosses threshold", async () => {
		const r = readyWorld({ freshContext: cfg({ policy: "threshold" }) });
		r.st.used = 119_999;
		r.pointer("w1");
		await r.relay().pass();
		expect(r.posts[0]!.opts).toBeUndefined();
		expect(r.posts[0]!.message).not.toContain(loopsCommand(STATE));
		expect(r.events.find((e) => e.event === "wake-fresh-skipped")?.data).toMatchObject({
			deliveryId: "w1",
			contextTokens: 119_999,
			thresholdTokens: 120_000,
		});
		// Steward records a loop update during the non-fresh wake.
		setLoop(r.store, { key: "pr:o/r#42", summary: "round 2 lint fix", rounds: 2 });

		// Next wake crosses threshold and starts fresh with a live pointer; the DB holds the update.
		r.st.used = 120_000;
		r.pointer("w2");
		await r.relay().pass();
		expect(r.posts[1]!.opts).toMatchObject({ freshContext: true });
		expect(r.posts[1]!.message).toContain(`${loopsCommand(STATE)} list`);
		expect(loopsOpen(r.store)).toMatchObject([{ key: "pr:o/r#42", summary: "round 2 lint fix", rounds: 2 }]);
	});

	test("threshold with an unreadable size, no fresh transport, rightsInline off, handoff/transfer digests, and unreadable rights stay non-fresh", async () => {
		const unread = readyWorld({ freshContext: cfg({ policy: "threshold" }) });
		delete unread.st.used;
		unread.pointer("w1");
		await unread.relay().pass();
		expect(unread.posts[0]!.opts).toBeUndefined();

		const noFresh = readyWorld({ freshContext: cfg(), canFresh: false });
		noFresh.pointer("w1");
		await noFresh.relay().pass();
		expect(noFresh.posts[0]!.opts).toBeUndefined();

		const noInline = readyWorld({ freshContext: cfg(), inline: false });
		noInline.pointer("w1");
		await noInline.relay().pass();
		expect(noInline.posts.every((p) => p.opts === undefined)).toBe(true);

		const handoff = readyWorld({ freshContext: cfg() });
		handoff.outbox.deliver("text of h1", "h1", { kind: "handoff" });
		await handoff.relay().pass();
		expect(handoff.posts[0]!.opts).toBeUndefined();

		const broken = readyWorld({ freshContext: cfg() });
		broken.st.broken = true;
		broken.pointer("w1");
		await broken.relay().pass();
		expect(broken.posts[0]!.opts).toBeUndefined();

		for (const kinds of [
			["transfer", "transfer"],
			["needs_input", "handoff"],
			["rights", "turn_ended"],
		]) {
			const dig = readyWorld({ freshContext: cfg() });
			kinds.forEach((kind, i) => {
				dig.store.wakes.hold({ deliveryId: `m${i}:g3`, message: `text of m${i}`, queuedAt: dig.clock.t, kind });
			});
			await dig.relay().pass();
			expect(dig.posts[0]!.opts).toBeUndefined();
		}
	});

	test("a digest of ordinary held wakes is fresh like any other wake", async () => {
		const r = readyWorld({ freshContext: cfg() });
		for (const [i, kind] of ["turn_ended", "note"].entries())
			r.store.wakes.hold({ deliveryId: `o${i}`, message: `text of o${i}`, queuedAt: r.clock.t, kind });
		await r.relay().pass();
		expect(r.store.wakes.rows("all").find((w) => w.members.length === 2)?.kind).toBe("digest");
		expect(r.posts[0]!.opts).toMatchObject({ freshContext: true });
	});

	describe("continuity, cutover, and immutable retry safety", () => {
		test("blocks fresh reset until cutover is recorded, preserving legacy steward-open-loops.md as rollback copy", async () => {
			const d = stateDir({ legacyLoops: "- PR #152 round 2\n" });
			const r = inlineWorld({ freshContext: cfg({ state: d }) });
			r.pointer("w1");
			await r.relay().pass();
			expect(r.posts[0]!.opts).toBeUndefined();
			expect(r.posts[0]!.message).toContain("continuity is not ready");
			expect(r.posts[0]!.message).toContain("legacy steward-open-loops.md");
			expect(r.posts[0]!.message).toContain("do not run `cutover` without the operator's approval");
			expect(r.posts[0]!.message).toContain(`export CHAMBERLAIN_STATE=${d}`);
			expect(r.posts[0]!.message).toContain("cutover --empty");
			expect(r.events.find((e) => e.event === "wake-fresh-skipped")?.data?.reason).toContain("not ready");
			expect(r.record()).toMatchObject({ steward: "steward-1" });

			// Steward migrates the loop, leaves the legacy file intact, and records cutover.
			setLoop(r.store, { key: "pr:o/r#152", summary: "migrated", rounds: 2 });
			recordLoopsCutover(r.store);
			r.pointer("w2");
			await r.relay().pass();
			expect(r.posts[1]!.opts).toMatchObject({ freshContext: true });
			expect(readFileSync(openLoopsPath(d), "utf8")).toBe("- PR #152 round 2\n");
			expect(loopsOpen(r.store)).toMatchObject([{ key: "pr:o/r#152", summary: "migrated", rounds: 2 }]);
		});

		test("fresh install without cutover or written recent-conversation file stays non-fresh until both are ready", async () => {
			const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-`);
			dirs.push(d);
			ensureFreshFiles(d);
			const r = inlineWorld({ freshContext: cfg({ state: d }) });
			r.pointer("w1");
			await r.relay().pass();
			expect(r.posts[0]!.opts).toBeUndefined();
			expect(r.posts[0]!.message).toContain("database cutover not recorded yet");
			expect(r.posts[0]!.message).toContain("steward-recent-conversation.md: not written yet");

			writeFileSync(recentConversationPath(d), "Operator: hold. Steward: held.\n");
			recordLoopsCutover(r.store);
			r.pointer("w2");
			await r.relay().pass();
			expect(r.posts.map((p) => p.opts?.freshContext)).toEqual([undefined, true]);
		});

		test("retried wake command stays immutable while live DB read reflects loop changes made after mint", async () => {
			const r = freshRig({ policy: "every-wake" });
			try {
				setLoop(r.store, { key: "pr:o/r#88", summary: "round 1", rounds: 1 });
				r.plan.t3.push("down", "ok");
				r.enqueue("w1");
				await r.pass();
				// Loop changes while the minted immutable wake_command is awaiting retry.
				setLoop(r.store, { key: "pr:o/r#88", summary: "round 2 after review", rounds: 2 });
				r.advance(60_000);
				await r.pass();
				expect(r.truth.requests).toHaveLength(2);
				expect(r.truth.requests[1]!.text).toBe(r.truth.requests[0]!.text);
				expect(r.truth.requests[1]!.text).not.toContain("round 1");
				expect(r.truth.requests[1]!.text).toContain(`${loopsCommand(r.root)} list`);
				expect(loopsOpen(r.store)).toMatchObject([{ key: "pr:o/r#88", summary: "round 2 after review", rounds: 2 }]);
			} finally {
				r.close();
			}
		});

		test("secret-bearing or empty recent-conversation file blocks fresh starts without leaking content", async () => {
			const secret = `ghp_${"a1b2c3d4e5".repeat(4)}`;
			const r = readyWorld({ freshContext: cfg({ state: stateDir({ recent: `pasted ${secret}\n` }) }) });
			r.pointer("w1");
			await r.relay().pass();
			expect(r.posts[0]!.opts).toBeUndefined();
			expect(r.posts[0]!.message).toContain("holds credential-shaped text");
			expect(JSON.stringify([r.posts, r.events])).not.toContain(secret);
		});
	});
});
