import { describe, expect, test } from "bun:test";
import type { WakeTransport } from "../../core/delivery/deliver.ts";
import { freshWake, renderWakePrompt } from "./fresh-wake.ts";
import { messageCommand, NOT_SENT, type PingResult } from "./ping.ts";

const TEMPLATE = "/steward-wake\n\nhook\n\n{{body.message}}\n\nDelivery id: {{body.deliveryId}}\n";

function world(send: (thread: string, text: string, seed: string) => Promise<PingResult>) {
	const web: { id: string; message: string; opts?: unknown }[] = [];
	const events: string[] = [];
	const inner: WakeTransport = {
		ready: () => true,
		send: async (id, message, opts) => {
			web.push({ id, message, opts });
			return { ok: true, status: 202 };
		},
	};
	const rpc: { thread: string; text: string; seed: string }[] = [];
	const wake = freshWake(inner, {
		template: () => TEMPLATE,
		steward: () => "steward-thread",
		send: async (thread, text, seed) => {
			rpc.push({ thread, text, seed });
			return send(thread, text, seed);
		},
		log: (e) => events.push(e),
	});
	return { wake, web, rpc, events };
}

describe("the fresh wake transport", () => {
	test("it says it can start fresh", () => {
		expect(world(async () => ({ ok: true, detail: "sent" })).wake.fresh).toBe(true);
	});

	test("a wake that does not ask for a fresh start goes through the webhook, untouched", async () => {
		const w = world(async () => ({ ok: true, detail: "sent" }));
		const res = await w.wake.send("d1", "hello", { target: "https://hook" });
		expect(res.ok).toBe(true);
		expect(w.rpc).toEqual([]);
		expect(w.web).toEqual([{ id: "d1", message: "hello", opts: { target: "https://hook" } }]);
	});

	test("a fresh wake is one RPC send of the rendered wake prompt, to the snapshot's thread, seeded by its delivery id", async () => {
		const w = world(async () => ({ ok: true, detail: "sent" }));
		const res = await w.wake.send("d1", "hello", { freshContext: true, thread: "gen-thread", target: "https://hook" });
		expect(res.ok).toBe(true);
		expect(w.web).toEqual([]);
		expect(w.rpc).toEqual([{ thread: "gen-thread", seed: "d1", text: renderWakePrompt(TEMPLATE, "hello", "d1") }]);
		expect(w.rpc[0]!.text).toContain("hello");
		expect(w.rpc[0]!.text).toContain("Delivery id: d1");
		expect(w.rpc[0]!.text).not.toContain("{{");
	});

	test("with no thread in the send, the Steward's own thread is used", async () => {
		const w = world(async () => ({ ok: true, detail: "sent" }));
		await w.wake.send("d1", "hello", { freshContext: true });
		expect(w.rpc[0]!.thread).toBe("steward-thread");
	});

	test("a fresh send that was certainly not sent falls back to the webhook, without the fresh flag", async () => {
		const w = world(async () => ({ ok: false, detail: `${NOT_SENT}no operate token` }));
		const res = await w.wake.send("d1", "hello", { freshContext: true, thread: "t", target: "https://hook" });
		expect(res.ok).toBe(true);
		expect(w.web).toEqual([{ id: "d1", message: "hello", opts: { thread: "t", target: "https://hook" } }]);
		expect(w.events).toContain("wake-fresh-fallback");
	});

	test("a fresh send of unknown outcome is not repeated through the webhook", async () => {
		const w = world(async () => ({ ok: false, detail: "send timed out" }));
		const res = await w.wake.send("d1", "hello", { freshContext: true, thread: "t" });
		expect(res.ok).toBe(false);
		expect(w.web).toEqual([]);
	});
});

describe("messageCommand with freshContext", () => {
	const base = { threadId: "t", text: "x", identity: "daemon" as const, seed: "d1" };
	test("carries freshContext, queued after the active run, with ids fixed by the seed", () => {
		const a = messageCommand({ ...base, freshContext: true });
		expect(a).toMatchObject({
			freshContext: true,
			dispatchMode: { type: "queue_after_active" },
		});
		expect(messageCommand({ ...base, freshContext: true })).toMatchObject({
			commandId: a.commandId,
			messageId: a.messageId,
		});
	});
	test("without it, the command has no freshContext key", () => {
		expect("freshContext" in messageCommand(base)).toBe(false);
	});
});
