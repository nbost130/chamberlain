import { describe, expect, test } from "bun:test";
import { ev, feed, min, rig } from "../../testing/core-alert-desk-fixtures.ts";
import { ALERT_DESK } from "./alert-desk-config.ts";

describe("a critical event is outside the daily cap", () => {
	const crit = (at: number, family: string, title = family) => ({ at, family, title, severity: "critical" as const });
	const warn = (at: number, family: string, title = family) => ({ at, family, title });
	const alerts = (r: ReturnType<typeof rig>) => r.wakes().filter((id) => /^desk(-crit)?:/.test(id));

	test("it wakes while the cap is full of warnings, and nothing is deferred for it", () => {
		const r = rig({ morningHour: 23, dailyCap: 1 });
		feed(r, [warn(min(0), "W"), crit(min(1), "C")]);
		expect(alerts(r).map((id) => id.split(":")[0])).toEqual(["desk", "desk-crit"]);
		expect(r.store.items.get(ALERT_DESK, "C#pending!critical")).toBeUndefined();
		expect(r.messages().some((m) => m.includes("daily cap reached"))).toBe(false);
	});
	test("its wakes do not use up the cap of the others", () => {
		const r = rig({ morningHour: 23, dailyCap: 1 });
		feed(r, [crit(min(0), "C"), crit(min(1), "D"), warn(min(2), "W")]);
		expect(alerts(r).map((id) => id.split(":")[0])).toEqual(["desk-crit", "desk-crit", "desk"]);
	});
	test("a warning's open window in the same family does not delay it", () => {
		const r = rig();
		feed(r, [warn(min(0), "F", "disk at 80%"), crit(min(1), "F", "server lost")]);
		expect(r.messages()[1]).toContain("server lost");
	});
	test("one waiting for its own window is not replaced or cancelled by a warning of the same family", () => {
		const r = rig();
		feed(r, [
			crit(min(0), "F", "lost alpha"),
			crit(min(1), "F", "lost beta"),
			warn(min(2), "F", "disk at 80%"),
			warn(min(3), "F", "disk at 90% and more"),
		]);
		r.pass(min(15));
		expect(r.messages().filter((m) => m.includes("lost beta"))).toHaveLength(1);
	});
	test("a family whose name ends like a critical slot shares nothing with the critical one", () => {
		const r = rig({ morningHour: 23, dailyCap: 0 });
		feed(r, [warn(min(0), "F#critical"), crit(min(1), "F"), warn(min(2), "F#critical")]);
		expect(r.messages().some((m) => m.includes("alert family F (new)"))).toBe(true);
	});
	/** A critical event parked by the version before this one, in the family's ordinary slot. */
	const parkedBefore = (r: ReturnType<typeof rig>, reason: "changed" | "repeat") =>
		r.store.items.observe({
			source: ALERT_DESK,
			kind: "pending",
			dedupKey: "F#pending",
			mode: "silenced",
			payload: { event: ev(crit(min(0), "F", "lost before")), sig: "before", reason },
			now: min(0),
		});
	const pendingLeft = (r: ReturnType<typeof rig>) =>
		r.store.items.list({ source: ALERT_DESK, kind: "pending", status: "triggered" });
	test("one parked before the upgrade gives way to a newer one, which wakes at once", () => {
		const r = rig();
		parkedBefore(r, "changed");
		feed(r, [crit(min(1), "F", "lost now")]);
		r.pass(min(16));
		expect(r.messages().filter((m) => m.includes("lost now"))).toHaveLength(1);
		expect(r.messages().some((m) => m.includes("lost before"))).toBe(false);
		expect(pendingLeft(r)).toEqual([]);
	});
	test("a 24 hour repeat parked before the upgrade goes once, not every window", () => {
		const r = rig();
		parkedBefore(r, "repeat");
		for (const at of [1, 17, 33, 49]) r.pass(min(at));
		expect(r.messages().filter((m) => m.includes("lost before"))).toHaveLength(1);
		expect(pendingLeft(r)).toEqual([]);
	});
	test("an unchanged one is still folded for 24 hours", () => {
		const r = rig({ morningHour: 23, dailyCap: 1 });
		feed(r, [crit(min(0), "C"), crit(min(20), "C"), crit(min(600), "C")]);
		expect(alerts(r)).toHaveLength(1);
	});
});
