import { describe, expect, test } from "bun:test";
import { checkEntries, requiredContexts, requiredVerdict } from "./checks.ts";

const entriesOf = (nodes: unknown[]) => checkEntries({ contexts: { pageInfo: { hasNextPage: false }, nodes } });

const verdict = (nodes: unknown[], appId: number | null = null) =>
	requiredVerdict([{ context: "ci", appId }], entriesOf(nodes));

const allVerdict = (nodes: unknown[]) => requiredVerdict([], entriesOf(nodes));

/** A verdict must not depend on the order GitHub lists contexts in. */
const bothOrders = (nodes: unknown[], appId: number | null = null) => [
	verdict(nodes, appId),
	verdict([...nodes].reverse(), appId),
];

const bothOrdersAll = (nodes: unknown[]) => [allVerdict(nodes), allVerdict([...nodes].reverse())];

const run = (over: Record<string, unknown> = {}) => ({
	name: "ci",
	databaseId: 1,
	status: "COMPLETED",
	conclusion: "SUCCESS",
	checkSuite: { id: "s1", app: { databaseId: 42 } },
	...over,
});

const queuedRun = run({ databaseId: 2, status: "QUEUED", conclusion: null });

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
		const failed = run({ databaseId: 2, conclusion: "STARTUP_FAILURE" });
		expect(bothOrders([run(), failed])).toEqual(["failed", "failed"]);
	});

	test("a later run that passed replaces an earlier failure", () => {
		expect(bothOrders([run({ conclusion: "FAILURE" }), run({ databaseId: 2 })])).toEqual(["green", "green"]);
	});
});

describe("pr-batch check-suite streams", () => {
	test("two suites with the same name both have to pass", () => {
		const failedThenPassed = [
			run({ databaseId: 1, conclusion: "FAILURE", checkSuite: { id: "s1", app: { databaseId: 42 } } }),
			run({ databaseId: 2, checkSuite: { id: "s2", app: { databaseId: 42 } } }),
		];
		expect(bothOrders(failedThenPassed)).toEqual(["failed", "failed"]);
		expect(bothOrdersAll(failedThenPassed)).toEqual(["failed", "failed"]);
		const greenThenQueued = [
			run({ databaseId: 1, checkSuite: { id: "s1", app: { databaseId: 42 } } }),
			run({
				databaseId: 2,
				status: "QUEUED",
				conclusion: null,
				checkSuite: { id: "s2", app: { databaseId: 42 } },
			}),
		];
		expect(bothOrders(greenThenQueued)).toEqual(["pending", "pending"]);
	});

	test("a newer failure in the same suite beats an older cancelled or queued run", () => {
		expect(
			bothOrders([run({ databaseId: 1, conclusion: "CANCELLED" }), run({ databaseId: 2, conclusion: "FAILURE" })]),
		).toEqual(["failed", "failed"]);
		expect(
			bothOrders([
				run({ databaseId: 1, status: "QUEUED", conclusion: null }),
				run({ databaseId: 2, conclusion: "FAILURE" }),
			]),
		).toEqual(["failed", "failed"]);
	});

	test("a run missing databaseId or checkSuite.id never hides another run", () => {
		const bare = (over: Record<string, unknown> = {}) => ({
			name: "ci",
			status: "COMPLETED",
			conclusion: "SUCCESS",
			...over,
		});
		expect(bothOrders([bare({ conclusion: "CANCELLED" }), bare({ conclusion: "FAILURE" })])).toEqual([
			"failed",
			"failed",
		]);
		expect(bothOrders([bare({ status: "QUEUED", conclusion: null }), bare({ conclusion: "FAILURE" })])).toEqual([
			"failed",
			"failed",
		]);
		expect(bothOrders([bare(), bare({ status: "QUEUED", conclusion: null })])).toEqual(["pending", "pending"]);
	});

	test("equal run ids keep the failure whether or not it names the app", () => {
		const failed = run({ conclusion: "FAILURE" });
		const unnamed = run({ checkSuite: { id: "s1", app: null } });
		expect(bothOrders([failed, unnamed])).toEqual(["failed", "failed"]);
		expect(bothOrders([failed, unnamed], 42)).toEqual(["failed", "failed"]);
	});

	test("a tied failure that names no app keeps the tied row's app past another passing suite", () => {
		const unnamed = run({ conclusion: "FAILURE", checkSuite: { id: "s1", app: null } });
		const other = run({ databaseId: 2, checkSuite: { id: "s2", app: { databaseId: 42 } } });
		expect(bothOrders([run(), unnamed, other], 42)).toEqual(["failed", "failed"]);
		expect(bothOrders([unnamed, run(), other], 42)).toEqual(["failed", "failed"]);
	});

	test("a lone failing or pending run that names no app holds another passing suite", () => {
		const other = run({ databaseId: 2, checkSuite: { id: "s2", app: { databaseId: 42 } } });
		for (const over of [{ conclusion: "FAILURE" }, { status: "QUEUED", conclusion: null }]) {
			const unnamed = run({ ...over, checkSuite: { id: "s1", app: null } });
			expect(bothOrders([unnamed, other], 42)).toEqual(["pending", "pending"]);
		}
	});

	test("equal run ids and verdicts keep the row that names the app", () => {
		const unnamed = run({ checkSuite: { id: "s1", app: null } });
		expect(bothOrders([run(), unnamed], 42)).toEqual(["green", "green"]);
	});

	test("equal createdAt commit statuses keep the worse verdict", () => {
		expect(bothOrders([status("FAILURE"), status("SUCCESS")])).toEqual(["failed", "failed"]);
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

describe("pr-batch classic required checks", () => {
	test("a null requiredStatusChecks falls back to the required context names", () => {
		const required = requiredContexts({
			branchProtectionRule: { requiredStatusChecks: null, requiredStatusCheckContexts: ["ci"] },
		});
		expect(required).toEqual([{ context: "ci", appId: null }]);
		expect(requiredVerdict(required, entriesOf([run({ name: "other" })]))).toBe("pending");
	});
});
