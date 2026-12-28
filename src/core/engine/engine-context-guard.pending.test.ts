import { afterEach, expect, setSystemTime, test } from "bun:test";
import { useCoreEngineFixtures } from "../../testing/core-engine-fixtures.ts";
import { createFakeAdapter } from "../../testing/fake-adapter.ts";
import { createEngine } from "./engine.ts";

const { rig } = useCoreEngineFixtures(createEngine);
const NOW = Date.parse("2030-01-01T12:00:00.000Z");
const AT = new Date(NOW).toISOString();
const MIN = 60_000;
afterEach(() => setSystemTime());

test.each(["alarm", "compact"] as const)(
	"a guarded thread with action %s waits for a completed reading",
	async (action) => {
		setSystemTime(NOW);
		const threadId = "guarded";
		const adapter = createFakeAdapter({ capabilities: ["stewardProbe"] });
		const requests: string[] = [];
		adapter.compactThread = async (id) => {
			requests.push(id);
			return { ok: true };
		};
		const r = rig({ adapter, config: { guardedThreads: [{ threadId, action, compactTokens: 130_000 }] } });
		const stateKey = `context-compact:${threadId}`;
		const prior = { thread: threadId, session: "active-session", at: NOW - 31 * MIN, used: 150_000, cleared: true };
		r.store.state.set(stateKey, prior);
		const warnings = () => r.events.filter((e) => e.event === "alarm" && e.key === `context-limit:${threadId}`);
		adapter.probe = {
			readable: true,
			contextSession: prior.session,
			contextPending: true,
			contextTurn: 2,
			completedTurn: 1,
			partialContextHistory: true,
			unknownTurns: [1],
			context: { tokens: 150_000, source: "fixture", at: AT, beforeTurnEffects: true, midTurn: true },
		};
		await r.engine.tick();
		expect(requests).toEqual([]);
		expect(r.store.state.get(stateKey)).toEqual(prior);
		expect(warnings()).toHaveLength(0);

		adapter.probe = {
			...adapter.probe,
			contextPending: false,
			context: { tokens: 150_000, source: "fixture", at: AT },
			contextTokens: 150_000,
			completedTurn: 2,
			unknownTurns: [],
		};
		await r.engine.tick();
		expect(requests).toEqual(action === "compact" ? [threadId] : []);
		expect(warnings()).toHaveLength(action === "alarm" ? 1 : 0);
	},
);
