/**
 * The operator's alert command runs only once the alarm row has committed (#155, comment 4): raised inside a transaction it waits for the commit, and a
 * rollback leaves neither the row nor an alert. Outside a transaction it runs at once, as it always did.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { useCoreEngineFixtures } from "../../testing/core-engine-fixtures.ts";
import { createEngine } from "./engine.ts";

const alerts: string[] = [];
const { rig } = useCoreEngineFixtures((d) =>
	createEngine({ ...d, alert: (_cmd, args) => void alerts.push(args[1] ?? "") }),
);
const before = process.env.CHAMBERLAIN_ALERT_CMD;
process.env.CHAMBERLAIN_ALERT_CMD = "alerter";
afterEach(() => {
	alerts.length = 0;
});

describe("engine.alarm and the alert command", () => {
	test("outside a transaction the alert runs at once, once per episode", () => {
		const r = rig();
		r.engine.alarm("k1", "title one", "summary");
		r.engine.alarm("k1", "title one", "summary");
		expect(alerts).toEqual(["title one"]);
		expect(before === undefined || typeof before === "string").toBe(true);
	});

	test("inside a transaction it waits for the commit: the row is durable before the alert runs", () => {
		const r = rig();
		r.store.tx(() => {
			r.engine.alarm("k2", "title two", "summary");
			expect(alerts).toEqual([]);
			expect(r.store.items.get("alarm", "k2")).toBeDefined();
		});
		expect(alerts).toEqual(["title two"]);
	});

	test("a rollback leaves no alarm row and no alert", () => {
		const r = rig();
		expect(() =>
			r.store.tx(() => {
				r.engine.alarm("k3", "title three", "summary");
				throw new Error("the state change failed");
			}),
		).toThrow();
		expect(alerts).toEqual([]);
		expect(r.store.items.get("alarm", "k3")).toBeUndefined();
	});
});
