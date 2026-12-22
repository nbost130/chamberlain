/** The Decisions view’s health panel names the measured session (#171); see inline-view.test.ts for the overview. */

import { expect, test } from "bun:test";
import { run, settle } from "../testing/inline-dom.ts";

test("health panel names the measured session and when it began, and how many sessions the format count spans", async () => {
	const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
	const reading = (o: object) => ({
		at: ago(3),
		verdict: "OK",
		tokens: 20_000,
		replies: 7,
		breaks: 1,
		selfReads: 0,
		threadRereads: 0,
		elevated: [],
		unknown: [],
		report: "Evidence",
		session: "1a2b3c4d-0000-0000-0000-000000000000",
		sessionStart: ago(14),
		replySessions: 3,
		...o,
	});
	const limits = { context: 200000, compactContext: 350000, selfReads: 3, threadRereads: 4 };
	const dq = run(() => ({ items: [], health: reading({}), healthLimits: limits }));
	await settle();
	expect(dq.textContent).toContain("Measured session 1a2b3c4d · began 14m ago");
	expect(dq.textContent).toContain("recent replies · 3 sessions");
	expect(dq.textContent).not.toContain("No reply samples");

	const old = run(() => ({
		items: [],
		health: reading({ sessionStart: ago(130), replySessions: 1 }),
		healthLimits: limits,
	}));
	await settle();
	expect(old.textContent).toContain("Measured session 1a2b3c4d · began 2h ago");
	expect(old.textContent).not.toContain("sessions");

	const bare = run(() => ({
		items: [],
		health: reading({ session: undefined, sessionStart: undefined, replies: 0, breaks: 0, replySessions: 0 }),
		healthLimits: limits,
	}));
	await settle();
	expect(bare.textContent).not.toContain("Measured session");
	expect(bare.textContent).toContain("No reply samples");

	const noStart = run(() => ({ items: [], health: reading({ sessionStart: undefined }), healthLimits: limits }));
	await settle();
	expect(noStart.textContent).toContain("Measured session 1a2b3c4d");
	expect(noStart.textContent).not.toContain("began");
});

test("a session id with a prefix is shown by its last segment, so sessions can be told apart", async () => {
	const dq = run(() => ({
		items: [],
		health: {
			at: new Date().toISOString(),
			verdict: "OK",
			tokens: 20_000,
			replies: 1,
			breaks: 0,
			selfReads: 0,
			threadRereads: 0,
			elevated: [],
			unknown: [],
			report: "Evidence",
			session: "provider-thread:abcdef0123456789",
		},
		healthLimits: { context: 200000, compactContext: 350000, selfReads: 3, threadRereads: 4 },
	}));
	await settle();
	expect(dq.textContent).toContain("Measured session abcdef01");
	expect(dq.textContent).not.toContain("provider");
});

test("a read count that is missing says why: the first turn has not ended, or this provider has no transcript to read", async () => {
	const reading = (o: object) => ({
		at: new Date().toISOString(),
		verdict: "WATCH",
		contextPending: true,
		replies: 0,
		breaks: 0,
		selfReads: 0,
		threadRereads: 0,
		elevated: [],
		unknown: [],
		report: "Evidence",
		...o,
	});
	const first = run(() => ({ items: [], health: reading({ readingCoverage: { self: false, threads: false } }) }));
	await settle();
	expect(first.textContent).toContain("Reads waiting self · waiting repeat");
	expect(first.textContent).toContain("for the first turn to end");
	expect(first.textContent).toContain("After this turn");

	const later = run(() => ({
		items: [],
		health: reading({ readingCoverage: { self: false, threads: true }, completedTurn: 1, threadRereads: 2 }),
	}));
	await settle();
	expect(later.textContent).toContain("Reads n/a self · 2 repeat");
	expect(later.textContent).toContain("not available on this provider");

	const broken = run(() => ({
		items: [],
		health: reading({ readingCoverage: { self: false, threads: false }, completedTurn: 3 }),
	}));
	await settle();
	expect(broken.textContent).toContain("Reads not measured self · not measured repeat");

	const unread = run(() => ({ items: [], health: reading({ contextPending: false }) }));
	await settle();
	expect(unread.textContent).toContain("Reads not measured self · not measured repeat");
});
