import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { WakeResult, WakeSendOptions, WakeTransport } from "../../core/delivery/deliver.ts";
import { freshWake, LANDING_GRACE_MS, type TransportRecord, type Transports } from "./fresh-wake.ts";
import { createRpcWakeSend, messageCommand, type WakeSend } from "./ping.ts";
import { RpcFailure } from "./rpc.ts";

const TEMPLATE = "/steward-wake\n\nhook\n\n{{body.message}}\n\nDelivery id: {{body.deliveryId}}\n";
const FRESH = { freshContext: true, thread: "gen-thread" } satisfies WakeSendOptions;
type Step = { outcome: WakeSend["outcome"]; dispatches?: boolean };

/** A transport pair over ONE set of persisted records, so a "restart" is a second `make()` over the same `transports`. */
function world(
	over: { rpc?: Step[]; web?: WakeResult[]; landed?: ("yes" | "no" | "unknown")[]; transports?: Transports } = {},
) {
	const webSends: { id: string; message: string; opts?: unknown }[] = [];
	const rpcSends: { thread: string; text: string; seed: string; fresh: boolean }[] = [];
	const events: string[] = [];
	const clock = { t: 1_000_000 };
	let memory: Record<string, TransportRecord> = {};
	const transports: Transports = over.transports ?? { read: () => memory, write: (a) => (memory = a) };
	const rpc = [...(over.rpc ?? [])];
	const web = [...(over.web ?? [])];
	const landed = [...(over.landed ?? [])];
	/** What the records said at the moment each send began: the choice must already be on disk. */
	const seenAtSend: (TransportRecord | undefined)[] = [];
	const inner: WakeTransport = {
		ready: () => true,
		send: async (id, message, opts) => {
			seenAtSend.push(transports.read()[id]);
			webSends.push({ id, message, opts });
			return web.shift() ?? { ok: true, status: 202 };
		},
	};
	const make = () =>
		freshWake(inner, {
			template: () => TEMPLATE,
			steward: () => "steward-thread",
			send: async (thread, text, seed, o) => {
				seenAtSend.push(transports.read()[seed]);
				rpcSends.push({ thread, text, seed, fresh: o.fresh });
				const step = rpc.shift() ?? { outcome: "sent" };
				if (step.dispatches ?? step.outcome !== "unsent") o.onDispatch();
				return { outcome: step.outcome, detail: step.outcome };
			},
			landed: () => landed.shift() ?? "no",
			transports,
			now: () => clock.t,
			log: (e) => events.push(e),
		});
	return { wake: make(), make, webSends, rpcSends, events, clock, transports, seenAtSend };
}

describe("the fresh wake transport", () => {
	test("it says it can start fresh", () => {
		expect(world().wake.fresh).toBe(true);
	});

	test("a wake that does not ask for a fresh start goes through the webhook, untouched, and its transport is on record first", async () => {
		const w = world();
		const res = await w.wake.send("d1", "hello", { target: "https://hook" });
		expect(res.ok).toBe(true);
		expect(w.rpcSends).toEqual([]);
		expect(w.webSends).toEqual([{ id: "d1", message: "hello", opts: { target: "https://hook" } }]);
		expect(w.seenAtSend[0]).toMatchObject({ via: "webhook" });
	});

	test("a fresh wake is one RPC send of the rendered prompt, to the snapshot's thread, seeded by its delivery id; the choice is on record before the send", async () => {
		const w = world();
		const res = await w.wake.send("d1", "hello", { ...FRESH, target: "https://hook" });
		expect(res.ok).toBe(true);
		expect(w.webSends).toEqual([]);
		expect(w.rpcSends).toHaveLength(1);
		expect(w.rpcSends[0]).toMatchObject({ thread: "gen-thread", seed: "d1", fresh: true });
		expect(w.rpcSends[0]!.text).toContain("hello");
		expect(w.seenAtSend[0]).toMatchObject({ via: "rpc" });
		expect(w.seenAtSend[0]?.dispatchedAt).toBeUndefined();
		expect(w.transports.read().d1?.dispatchedAt).toBeDefined();
	});

	test("with no thread in the send, the Steward's own thread is used", async () => {
		const w = world();
		await w.wake.send("d1", "hello", { freshContext: true });
		expect(w.rpcSends[0]!.thread).toBe("steward-thread");
	});

	test("nothing was ever dispatched, or T3 refused: the wake moves to the webhook, once, and stays there on every retry", async () => {
		for (const outcome of ["unsent", "refused"] as const) {
			const w = world({ rpc: [{ outcome }] });
			expect((await w.wake.send("d1", "hello", { ...FRESH, target: "https://hook" })).ok).toBe(true);
			expect(w.webSends).toEqual([{ id: "d1", message: "hello", opts: { target: "https://hook" } }]);
			expect(w.transports.read().d1).toMatchObject({ via: "webhook" });
			await w.wake.send("d1", "hello", FRESH);
			expect(w.rpcSends).toHaveLength(1);
			expect(w.webSends).toHaveLength(2);
		}
	});
});

describe("one transport per delivery id (fix round 2)", () => {
	test("case A: RPC accepts, the daemon restarts before the commit, the retry's connection fails: still no webhook", async () => {
		const first = world({ rpc: [{ outcome: "sent" }] });
		expect((await first.wake.send("d1", "hello", FRESH)).ok).toBe(true);
		// restart: a new transport over the same persisted records; the relay never committed, so it sends the same row again
		const after = world({
			rpc: [{ outcome: "unsent" }, { outcome: "unsent" }],
			transports: first.transports,
			landed: ["no", "no"],
		});
		after.clock.t = first.clock.t + 30_000;
		const early = await after.wake.send("d1", "hello", FRESH);
		expect(early.ok).toBe(false);
		after.clock.t = first.clock.t + LANDING_GRACE_MS + 1;
		const late = await after.wake.send("d1", "hello", FRESH);
		expect(late.ok).toBe(false);
		expect(after.webSends).toEqual([]);
		expect(first.webSends).toEqual([]);
	});

	test("case A, and the accepted wake is in T3's record: it is settled as delivered with nothing sent again", async () => {
		const first = world({ rpc: [{ outcome: "sent" }] });
		await first.wake.send("d1", "hello", FRESH);
		const after = world({ transports: first.transports, landed: ["yes"] });
		expect((await after.wake.send("d1", "hello", FRESH)).ok).toBe(true);
		expect(after.rpcSends).toEqual([]);
		expect(after.webSends).toEqual([]);
	});

	test("case B: the webhook is accepted but its reply is lost, RPC has recovered: the retry still goes by the webhook, never RPC", async () => {
		const first = world({ web: [{ ok: false, error: "timeout" }] });
		expect((await first.wake.send("d1", "hello", { target: "https://hook" })).ok).toBe(false);
		const after = world({ transports: first.transports });
		await after.wake.send("d1", "hello", { ...FRESH, target: "https://hook" });
		expect(after.rpcSends).toEqual([]);
		expect(after.webSends).toHaveLength(1);
	});

	test("case B through a fallback: a wake that moved to the webhook on a refusal stays there after a restart, whatever the relay asks", async () => {
		const first = world({ rpc: [{ outcome: "refused" }], web: [{ ok: false, error: "timeout" }] });
		expect((await first.wake.send("d1", "hello", FRESH)).ok).toBe(false);
		const after = world({ transports: first.transports });
		expect((await after.wake.send("d1", "hello", FRESH)).ok).toBe(true);
		expect(after.rpcSends).toEqual([]);
	});

	test("an unconfirmed RPC send waits for T3's projection, then goes again over RPC, never by webhook, as the relay's current attempt asks", async () => {
		const w = world({ rpc: [{ outcome: "unknown" }], landed: ["no", "no"] });
		await w.wake.send("d1", "hello", FRESH);
		expect((await w.wake.send("d1", "hello", FRESH)).ok).toBe(false);
		expect(w.rpcSends).toHaveLength(1);
		w.clock.t += LANDING_GRACE_MS;
		expect((await w.wake.send("d1", "hello", {})).ok).toBe(true);
		expect(w.rpcSends).toHaveLength(2);
		expect(w.rpcSends[1]).toMatchObject({ seed: "d1", fresh: false });
		expect(w.webSends).toEqual([]);
	});

	test("an unreadable T3 record holds the wake back rather than guessing", async () => {
		const w = world({ rpc: [{ outcome: "unknown" }], landed: ["unknown", "yes"] });
		await w.wake.send("d1", "hello", FRESH);
		expect((await w.wake.send("d1", "hello", FRESH)).ok).toBe(false);
		expect((await w.wake.send("d1", "hello", FRESH)).ok).toBe(true);
		expect(w.webSends).toEqual([]);
	});

	test("a record is written before the first send: a webhook send that throws leaves the choice on disk", async () => {
		const w = world();
		const boom = freshWake(
			{
				ready: () => true,
				send: async () => {
					throw new Error("socket");
				},
			},
			{
				template: () => TEMPLATE,
				steward: () => "t",
				send: async () => ({ outcome: "sent", detail: "" }),
				landed: () => "no",
				transports: w.transports,
			},
		);
		await expect(boom.send("d9", "x", {})).rejects.toThrow("socket");
		expect(w.transports.read().d9).toMatchObject({ via: "webhook" });
	});
});

describe("what the RPC send says about its own outcome", () => {
	const root = mkdtempSync(`${tmpdir()}/fresh-wake-`);
	writeFileSync(`${root}/op-token`, "OPSECRET", { mode: 0o600 });
	afterAll(() => rmSync(root, { recursive: true, force: true }));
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
	});

	test("onDispatch runs after the connection opens and before the request, and not at all when nothing could be dispatched", async () => {
		const order: string[] = [];
		const make = (connect: () => Promise<unknown>, token = "op-token") =>
			createRpcWakeSend({ server: { ...server, operateTokenFile: token }, conf: root, connect: connect as never })(
				"t1",
				"text",
				"d1",
				{ onDispatch: () => order.push("onDispatch"), fresh: false },
			);
		await make(async () => {
			order.push("connect");
			return {
				ws: { close() {} },
				request: async (_m: string, p: unknown) => {
					order.push(`request:${(p as { freshContext?: boolean }).freshContext === undefined ? "plain" : "fresh"}`);
					return {};
				},
			};
		});
		expect(order).toEqual(["connect", "onDispatch", "request:plain"]);
		order.length = 0;
		await make(async () => {
			throw new Error("ECONNREFUSED");
		});
		await make(async () => ({ ws: { close() {} }, request: async () => ({}) }), "missing");
		expect(order).toEqual([]);
	});
});
