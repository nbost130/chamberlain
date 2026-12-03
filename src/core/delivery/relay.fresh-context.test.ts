/**
 * Fresh-context wakes (#151): the policy decides at the send gate, and a fresh wake carries the rights in full and the pointer to the
 * open-loops and recent-conversation files. Every wake that cannot carry them goes as it always did.
 */
import { describe, expect, test } from "bun:test";
import { useCoreRelayFixtures } from "../../testing/core-relay-fixtures.ts";
import { inlineWorldOf } from "../../testing/core-rights-inline-fixtures.ts";
import { rightsInlineHead } from "../messages.ts";
import {
	DEFAULT_FRESH_POLICY,
	type FreshConfig,
	openLoopsPath,
	recentConversationPath,
} from "../steward/fresh-context.ts";
import { DELIVERY_ID_LINE } from "./deliver.ts";
import { createRelay } from "./relay.ts";

const fx = useCoreRelayFixtures(createRelay);
const { BLOCK } = fx;
const inlineWorld = inlineWorldOf(fx);
const STATE = "/state/chamberlain";
const cfg = (o: Partial<FreshConfig> = {}): FreshConfig => ({
	policy: DEFAULT_FRESH_POLICY,
	thresholdTokens: 120_000,
	state: STATE,
	...o,
});

describe("fresh-context wakes", () => {
	test("on by default: the default policy is every-wake, and a wake goes with freshContext", async () => {
		expect(DEFAULT_FRESH_POLICY).toBe("every-wake");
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
});
