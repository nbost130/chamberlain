import { describe, expect, test } from "bun:test";
import { checkEntries, requiredVerdict } from "./checks.ts";

const verdict = (nodes: unknown[], appId: number | null = null) =>
	requiredVerdict([{ context: "ci", appId }], checkEntries({ contexts: { pageInfo: { hasNextPage: false }, nodes } }));

/** A verdict must not depend on the order GitHub lists contexts in. */
const bothOrders = (nodes: unknown[], appId: number | null = null) => [
	verdict(nodes, appId),
	verdict([...nodes].reverse(), appId),
];

const run = (over: Record<string, unknown> = {}) => ({
	name: "ci",
	databaseId: 1,
	status: "COMPLETED",
	conclusion: "SUCCESS",
	startedAt: "2026-01-01T00:05:00Z",
	checkSuite: { createdAt: "2026-01-01T00:00:00Z", app: { databaseId: 42 } },
	...over,
});

const queuedRun = run({ databaseId: 2, status: "QUEUED", conclusion: null, startedAt: null });

const status = (state: string, over: Record<string, unknown> = {}) => ({
	context: "ci",
	state,
	createdAt: "2026-01-01T00:00:00Z",
	...over,
});

const byApp = (id: number) => ({
	creator: { __typename: "Bot" },
	avatarUrl: `https://avatars.githubusercontent.com/in/${id}?s=40&v=4`,
});

const byUser = {
	creator: { __typename: "User" },
	avatarUrl: "https://avatars.githubusercontent.com/u/42?s=40&v=4",
};

describe("pr-batch check-run order", () => {
	test("a queued rerun in the same suite beats the older run that started after the suite", () => {
		expect(bothOrders([run(), queuedRun])).toEqual(["pending", "pending"]);
		const noIds = [run({ databaseId: undefined }), { ...queuedRun, databaseId: undefined }];
		expect(bothOrders(noIds)).toEqual(["pending", "pending"]);
	});

	test("a newer failure with no start time beats an older dated success", () => {
		const failed = run({ databaseId: 2, conclusion: "STARTUP_FAILURE", startedAt: null });
		expect(bothOrders([run(), failed])).toEqual(["failed", "failed"]);
	});

	test("a later run that passed replaces an earlier failure", () => {
		expect(bothOrders([run({ conclusion: "FAILURE" }), run({ databaseId: 2 })])).toEqual(["green", "green"]);
	});
});

describe("pr-batch check runs and statuses under one name", () => {
	test("a newer passing check run does not hide a failing status", () => {
		const older = status("FAILURE", { createdAt: "2025-01-01T00:00:00Z" });
		expect(bothOrders([older, run()])).toEqual(["failed", "failed"]);
	});

	test("a pending status holds a passing check run", () => {
		expect(bothOrders([status("PENDING"), run()])).toEqual(["pending", "pending"]);
	});

	test("a failing check run is not hidden by a passing status", () => {
		expect(bothOrders([status("SUCCESS"), run({ conclusion: "FAILURE" })])).toEqual(["failed", "failed"]);
	});
});

describe("pr-batch app-scoped commit status", () => {
	test("a status from the required app passes or fails the check", () => {
		expect(verdict([status("SUCCESS", byApp(42))], 42)).toBe("green");
		expect(verdict([status("FAILURE", byApp(42))], 42)).toBe("failed");
	});

	test("a status from another app is ignored", () => {
		expect(verdict([status("SUCCESS", byApp(7))], 42)).toBe("pending");
		expect(bothOrders([status("FAILURE", byApp(7)), run()], 42)).toEqual(["green", "green"]);
	});

	test("a status that names no app never satisfies the check", () => {
		const unnamed = [{}, byUser, { ...byApp(42), creator: { __typename: "User" } }, { creator: byApp(42).creator }];
		for (const who of unnamed) expect(verdict([status("SUCCESS", who)], 42)).toBe("pending");
	});

	test("a status that names no app holds a passing check run unless it is green", () => {
		expect(verdict([status("FAILURE", byUser), run()], 42)).toBe("pending");
		expect(verdict([status("PENDING"), run()], 42)).toBe("pending");
		expect(verdict([status("SUCCESS", byUser), run()], 42)).toBe("green");
	});
});
