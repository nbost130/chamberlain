/** The standing wake rules (#166) ride the decision-rights block, not each wake. See engine.stalled-thread-recovery-end.test.ts for the rights lifecycle. */
import { describe, expect, test } from "bun:test";
import { useCoreEngineExtraFixtures } from "../../testing/core-engine-extra-fixtures.ts";
import { wakeRules } from "../steward/wake-rules.ts";
import { createEngine } from "./engine.ts";

const { rig, waitingOn } = useCoreEngineExtraFixtures(createEngine);

describe("the standing wake rules", () => {
	test("the standing wake rules ride the full block once, not the pointer wakes after it (#166)", async () => {
		const r = rig({ steward: "steward-1" });
		r.fake.probe = { readable: true, contextTokens: 1000 };
		waitingOn(r, "t1", "req-1");
		await r.until("the first wake", () => r.fake.wakes.length === 1);
		expect(r.fake.wakes[0]!.message).toContain(wakeRules());
		r.fake.probe = { readable: true, contextTokens: 2000 };
		waitingOn(r, "t2", "req-2");
		await r.until("the second wake", () => r.fake.wakes.length === 2);
		expect(r.fake.wakes[1]!.message).not.toContain("Wake rules (standing");
		expect(r.fake.wakes[1]!.message).not.toContain("cannot de-duplicate");
	});

	test("when the rights cannot be read the wake still carries the standing wake rules (#166)", async () => {
		const r = rig({ steward: "steward-1" });
		r.priv("decision-rights.md", "");
		waitingOn(r, "t1", "req-1");
		await r.until("the wakes", () => r.fake.wakes.length >= 1);
		await r.quiet();
		const text = r.fake.wakes.map((w) => w.message).join("\n");
		expect(text).toContain("could not read them on this wake");
		expect(text).toContain(wakeRules());
	});
});
