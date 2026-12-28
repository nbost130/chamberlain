/** The T3 adapter's wiring (./index.ts): what it declares, and how each hook behaves when the thread ids or tokens are missing. */
import { describe, expect, test } from "bun:test";
import type { AdapterEnv } from "../../core/adapter/adapter.ts";
import { createT3Adapter, defaultT3Server, t3ServerLine } from "./index.ts";

const env = (over: Partial<AdapterEnv> = {}): AdapterEnv => ({
	server: { name: "mac", adapter: "t3", origin: "http://mac:3773", tokenFile: "read-token" },
	conf: "/nonexistent",
	state: "/nonexistent",
	log: () => {},
	alarm: () => {},
	steward: () => undefined,
	readPrivate: () => undefined,
	...over,
});

describe("createT3Adapter", () => {
	test("with freshContext off the Steward's wake is main's own transport, not the command path (#151)", () => {
		const a = createT3Adapter(env());
		// main's decorator: it settles saved transport records and says whether a send was started; it renders no command and mints none
		expect(typeof a.wake.attempted).toBe("function");
		expect(a.wake.render).toBeUndefined();
		expect(a.compact?.fresh).toBeUndefined();
		expect(a.alertDesk?.wake.fresh).toBeUndefined();
	});

	test("with freshContext on the Steward's wake can start fresh (the relay asks); the compaction and desk wakes still cannot", () => {
		const a = createT3Adapter(
			env({ freshContext: Object.freeze({ policy: "every-wake", thresholdTokens: 1, state: "/x" }) }),
		);
		expect(a.wake.fresh).toBe(true);
		expect(typeof a.wake.render).toBe("function");
		expect(a.wake.attempted).toBeUndefined();
		expect(a.compact?.fresh).toBeUndefined();
		expect(a.alertDesk?.wake.fresh).toBeUndefined();
	});

	test("the adapter never reads the setting itself: only the frozen value the daemon hands it decides (the relay is built from the same one)", () => {
		const before = process.env.CHAMBERLAIN_FRESH_CONTEXT;
		process.env.CHAMBERLAIN_FRESH_CONTEXT = "every-wake";
		try {
			const a = createT3Adapter(env());
			expect(a.wake.fresh).toBe(true);
			expect(typeof a.wake.attempted).toBe("function");
			expect(a.wake.render).toBeUndefined();
			const off = createT3Adapter(
				env({ freshContext: Object.freeze({ policy: "off", thresholdTokens: 1, state: "/x" }) }),
			);
			expect(off.wake.render).toBeUndefined();
		} finally {
			if (before === undefined) delete process.env.CHAMBERLAIN_FRESH_CONTEXT;
			else process.env.CHAMBERLAIN_FRESH_CONTEXT = before;
		}
	});

	test("declares its id and every optional capability it implements, in order", () => {
		const a = createT3Adapter(env());
		expect(a.id).toBe("t3");
		expect(a.capabilities).toEqual([
			"answer",
			"listWaiting",
			"setTitle",
			"transcriptPath",
			"inspect",
			"send",
			"stewardProbe",
			"stewardMeter",
			"compact",
			"snapshot",
			"alertDesk",
			"handoffInstruction",
			"probeBuilder",
			"threadLinks",
		]);
		expect(a.approvalHint).toBe("The t3_pending_request tool cannot answer it.");
		expect(a.handoffInstruction?.()).toContain("Keep this thread until the switch is confirmed");
		expect(a.handoffInstruction?.()).not.toContain("/steward-handoff");
	});

	test("each adapter gets its own capability list", () => {
		const a = createT3Adapter(env());
		const b = createT3Adapter(env());
		expect(a.capabilities).not.toBe(b.capabilities);
	});

	test("with no Steward thread it reads idle and readable, and the desk is idle without a desk thread", () => {
		const a = createT3Adapter(env());
		expect(a.isBusy()).toBe("idle");
		expect(a.stewardProbe?.()).toEqual({ readable: true });
		expect(a.alertDesk?.isBusy()).toBe("idle");
	});

	test("a message or a compaction for the desk's thread is refused unsent when its policy cannot be verified", async () => {
		const a = createT3Adapter(env({ readPrivate: (n) => (n === "desk-thread" ? "desk" : undefined) }));
		expect(await a.send?.("desk", "text", "seed")).toMatchObject({
			ok: false,
			detail: expect.stringContaining("config"),
		});
		expect(await a.compactThread?.("desk", "id")).toMatchObject({
			ok: false,
			detail: expect.stringContaining("config"),
		});
		const card = { threadId: "desk", type: "goal" } as Parameters<NonNullable<typeof a.answer>>[0];
		expect(await a.answer?.(card, 0, "sig")).toMatchObject({
			ok: false,
			kind: "refused",
			error: expect.stringContaining("config"),
			maybeSent: false,
		});
		const other = await a.send?.("another", "text", "seed");
		expect(other?.detail).not.toContain("webhook binding");
	});

	test("the rename reports no-token without the Decisions thread or an operate token", async () => {
		const noThread = createT3Adapter(env());
		expect(await noThread.setTitle?.("x")).toBe("no-token");
		const noToken = createT3Adapter(env({ readPrivate: (n) => (n === "decisions-thread" ? "t1" : undefined) }));
		expect(await noToken.setTitle?.("x")).toBe("no-token");
	});

	test("the server line names the server, and says how a linked one is reached", () => {
		const a = createT3Adapter(env());
		expect(a.serverLine?.()).toBe("server: mac (this server)");
		expect(t3ServerLine({ name: "lap", environmentId: "env-1" })).toBe(
			"server: lap (linked: pass environmentId env-1 to the t3_* tools)",
		);
	});

	test("the default server is the local T3 on its usual port", () => {
		expect(defaultT3Server()).toMatchObject({ name: "local", adapter: "t3", tokenFile: "read-token" });
	});
});
