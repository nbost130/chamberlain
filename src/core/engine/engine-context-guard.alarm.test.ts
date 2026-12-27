/** The unknown-context alarm is keyed by the thread and told once a day, whatever its provider session does. */
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { useCoreEngineFixtures } from "../../testing/core-engine-fixtures.ts";
import { createFakeAdapter } from "../../testing/fake-adapter.ts";
import { createEngine } from "./engine.ts";

const { rig } = useCoreEngineFixtures(createEngine);
const STEWARD = "steward-test";
const NOW = Date.now();
const HOUR = 3600_000;

afterEach(() => setSystemTime());

/** A thread whose last three completed turns carried no context reading, ticked in one provider session at one time. */
function unknownThread() {
	const adapter = createFakeAdapter({ capabilities: ["stewardProbe"] });
	const r = rig({ adapter, steward: STEWARD, housekeeping: true });
	const at = async (contextSession: string, hours: number) => {
		setSystemTime(NOW + hours * HOUR);
		const context = { unknown: "newest turn has no valid context measurement" };
		const turns = { contextTurn: 3, completedTurn: 3, unknownTurns: [3, 2, 1] };
		adapter.probe = { readable: true, context, contextSession, ...turns };
		await r.engine.tick();
	};
	const told = () => r.events.filter((e) => e.event === "alarm").map((e) => e.key);
	return { at, told };
}

test("a rotated provider session raises no second unknown-context alarm until a day has passed", async () => {
	const t = unknownThread();
	await t.at("session-1", 0);
	await t.at("session-2", 7);
	expect(t.told()).toEqual([`context-unknown:${STEWARD}`]);
	await t.at("session-3", 25);
	expect(t.told()).toHaveLength(2);
});

test("a thread that stays unknown in one provider session is told again after a day", async () => {
	const t = unknownThread();
	await t.at("session-1", 0);
	await t.at("session-2", 7);
	await t.at("session-2", 8);
	expect(t.told()).toHaveLength(1);
	await t.at("session-2", 25);
	await t.at("session-2", 26);
	expect(t.told()).toHaveLength(2);
});
