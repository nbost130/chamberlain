import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { WakeSendOptions, WakeTransport } from "../../core/delivery/deliver.ts";
import { type Attempted, freshWake, LANDING_GRACE_MS } from "./fresh-wake.ts";
import { createRpcWakeSend, messageCommand, type WakeSend } from "./ping.ts";
import { RpcFailure } from "./rpc.ts";

const TEMPLATE = "/steward-wake\n\nhook\n\n{{body.message}}\n\nDelivery id: {{body.deliveryId}}\n";
const FRESH = { freshContext: true, thread: "gen-thread" } satisfies WakeSendOptions;

function world(
	over: {
		sends?: WakeSend[];
		landed?: ("yes" | "no" | "unknown")[];
		attempted?: Attempted;
		steward?: string | undefined;
	} = {},
) {
	const web: { id: string; message: string; opts?: unknown }[] = [];
	const events: string[] = [];
	const sends: { thread: string; text: string; seed: string }[] = [];
	const clock = { t: 1_000_000 };
	let memory: Record<string, number> = {};
	const attempted: Attempted = over.attempted ?? { read: () => memory, write: (a) => (memory = a) };
	const queue = [...(over.sends ?? [])];
	const landed = [...(over.landed ?? [])];
	const inner: WakeTransport = {
		ready: () => true,
		send: async (id, message, opts) => {
			web.push({ id, message, opts });
			return { ok: true, status: 202 };
		},
	};
	const make = () =>
		freshWake(inner, {
			template: () => TEMPLATE,
			steward: () => ("steward" in over ? over.steward : "steward-thread"),
			send: async (thread, text, seed) => {
				sends.push({ thread, text, seed });
				return queue.shift() ?? { outcome: "sent", detail: "sent" };
			},
			landed: () => landed.shift() ?? "no",
			attempted,
			now: () => clock.t,
			log: (e) => events.push(e),
		});
	return { wake: make(), make, web, sends, events, clock, attempted };
}

describe("the fresh wake transport", () => {
	test("it says it can start fresh", () => {
		expect(world().wake.fresh).toBe(true);
	});

	test("a wake that does not ask for a fresh start goes through the webhook, untouched", async () => {
		const w = world();
		const res = await w.wake.send("d1", "hello", { target: "https://hook" });
		expect(res.ok).toBe(true);
		expect(w.sends).toEqual([]);
		expect(w.web).toEqual([{ id: "d1", message: "hello", opts: { target: "https://hook" } }]);
	});

	test("a fresh wake is one RPC send of the rendered wake prompt, to the snapshot's thread, seeded by its delivery id", async () => {
		const w = world();
		const res = await w.wake.send("d1", "hello", { ...FRESH, target: "https://hook" });
		expect(res.ok).toBe(true);
		expect(w.web).toEqual([]);
		expect(w.sends).toHaveLength(1);
		expect(w.sends[0]).toMatchObject({ thread: "gen-thread", seed: "d1" });
		expect(w.sends[0]!.text).toContain("hello");
		expect(w.sends[0]!.text).not.toContain("{{");
	});

	test("with no thread in the send, the Steward's own thread is used", async () => {
		const w = world();
		await w.wake.send("d1", "hello", { freshContext: true });
		expect(w.sends[0]!.thread).toBe("steward-thread");
	});

	test("a first fresh send that nothing dispatched, or T3 refused, falls back to the webhook without the fresh flags", async () => {
		for (const outcome of ["unsent", "refused"] as const) {
			const w = world({ sends: [{ outcome, detail: "x" }] });
			const res = await w.wake.send("d1", "hello", { ...FRESH, target: "https://hook" });
			expect(res.ok).toBe(true);
			expect(w.web).toEqual([{ id: "d1", message: "hello", opts: { target: "https://hook" } }]);
			expect(w.events).toContain("wake-fresh-fallback");
		}
	});

	test("double delivery: accepted with the reply lost, then a connection error on the next attempt, never falls back to the webhook", async () => {
		const w = world({
			sends: [
				{ outcome: "unknown", detail: "timed out" },
				{ outcome: "unsent", detail: "ECONNREFUSED" },
			],
		});
		expect((await w.wake.send("d1", "hello", FRESH)).ok).toBe(false);
		w.clock.t += LANDING_GRACE_MS + 1;
		const second = await w.wake.send("d1", "hello", FRESH);
		expect(second.ok).toBe(false);
		expect(w.web).toEqual([]);
	});

	test("an unknown outcome that T3's own record shows landed is delivered, with nothing sent again", async () => {
		const w = world({ sends: [{ outcome: "unknown", detail: "timed out" }], landed: ["yes"] });
		await w.wake.send("d1", "hello", FRESH);
		const second = await w.wake.send("d1", "hello", FRESH);
		expect(second.ok).toBe(true);
		expect(w.sends).toHaveLength(1);
		expect(w.web).toEqual([]);
	});

	test("an unknown outcome waits for T3's projection, then is sent again over RPC (never by webhook) once it is shown absent", async () => {
		const w = world({ sends: [{ outcome: "unknown", detail: "timed out" }], landed: ["no", "no"] });
		await w.wake.send("d1", "hello", FRESH);
		const early = await w.wake.send("d1", "hello", FRESH);
		expect(early.ok).toBe(false);
		expect(w.sends).toHaveLength(1);
		w.clock.t += LANDING_GRACE_MS;
		const later = await w.wake.send("d1", "hello", FRESH);
		expect(later.ok).toBe(true);
		expect(w.sends).toHaveLength(2);
		expect(w.sends[1]!.seed).toBe("d1");
		expect(w.web).toEqual([]);
	});

	test("a later attempt that is no longer fresh (the policy changed) is still held back while an earlier fresh send is unconfirmed", async () => {
		const w = world({ sends: [{ outcome: "unknown", detail: "timed out" }], landed: ["unknown", "yes"] });
		await w.wake.send("d1", "hello", FRESH);
		expect((await w.wake.send("d1", "hello", {})).ok).toBe(false);
		expect(w.web).toEqual([]);
		expect((await w.wake.send("d1", "hello", {})).ok).toBe(true);
		expect(w.web).toEqual([]);
	});

	test("the record of an unanswered send survives a restart: a new transport over the same record does not fall back either", async () => {
		const a = world({ sends: [{ outcome: "unknown", detail: "timed out" }] });
		await a.wake.send("d1", "hello", FRESH);
		const b = world({ sends: [{ outcome: "unsent", detail: "ECONNREFUSED" }], attempted: a.attempted });
		b.clock.t = a.clock.t + LANDING_GRACE_MS + 1;
		const res = await b.wake.send("d1", "hello", FRESH);
		expect(res.ok).toBe(false);
		expect(b.web).toEqual([]);
	});
});

describe("what the RPC send says about its own outcome", () => {
	const root = mkdtempSync(`${tmpdir()}/fresh-wake-`);
	writeFileSync(`${root}/op-token`, "OPSECRET", { mode: 0o600 });
	const server = { name: "laptop", origin: "http://x", tokenFile: "t", operateTokenFile: "op-token" };
	const sendWith = (request: () => Promise<unknown>, connect?: () => Promise<unknown>) =>
		createRpcWakeSend({
			server,
			conf: root,
			connect: (connect ?? (async () => ({ ws: { close() {} }, request }))) as never,
		})("t1", "text", "d1");

	test("accepted is sent; T3's own refusal is refused; a message that merely says 'rpc failure' is not proof of anything", async () => {
		expect((await sendWith(async () => ({}))).outcome).toBe("sent");
		expect(
			(
				await sendWith(async () => {
					throw new RpcFailure("rpc failure: nope");
				})
			).outcome,
		).toBe("refused");
		expect(
			(
				await sendWith(async () => {
					throw new Error("socket closed after rpc failure handshake");
				})
			).outcome,
		).toBe("unknown");
		expect(
			(
				await sendWith(async () => {
					throw new Error("send timed out");
				})
			).outcome,
		).toBe("unknown");
	});

	test("a connection that never opened, or no token, dispatched nothing", async () => {
		const down = await sendWith(
			async () => ({}),
			async () => {
				throw new Error("ECONNREFUSED");
			},
		);
		expect(down.outcome).toBe("unsent");
		const noToken = await createRpcWakeSend({ server: { ...server, operateTokenFile: "missing" }, conf: root })(
			"t1",
			"x",
			"d1",
		);
		expect(noToken.outcome).toBe("unsent");
		expect(down.detail).not.toContain("OPSECRET");
	});

	test("the dispatch carries freshContext, queued, with ids fixed by the delivery id", async () => {
		const sent: Record<string, unknown>[] = [];
		await sendWith(
			async () => ({}),
			async () => ({
				ws: { close() {} },
				request: async (_m: string, p: unknown) => {
					sent.push(p as Record<string, unknown>);
					return {};
				},
			}),
		);
		const again = messageCommand({ threadId: "t1", text: "text", seed: "d1", identity: "daemon", freshContext: true });
		expect(sent[0]).toMatchObject({
			freshContext: true,
			dispatchMode: { type: "queue_after_active" },
			commandId: again.commandId,
			messageId: again.messageId,
		});
		rmSync(root, { recursive: true, force: true });
	});
});
