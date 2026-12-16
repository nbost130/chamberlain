/**
 * The adapter side of the fresh lane (#151): the proof of a rejection is structural and exact, a command is built only in ping.ts and carries the ids its
 * seed fixes, and the transport only does what the relay's lane asks (fresh-send.ts).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { commandSeed, type WakeSendOptions, type WakeTransport } from "../../core/delivery/deliver.ts";
import { createRpcCommandSend } from "./command-send.ts";
import { commandWake } from "./fresh-send.ts";
import { stableId } from "./ping.ts";
import { previouslyRejected as proof } from "./rejection.ts";

/** The proof for a message dispatch, which is the only command the lane sends. */
const previouslyRejected = (exit: unknown, id: string) => proof(exit, id, "message.dispatch");

import { rpcWakeMessageIds } from "./receipts.ts";
import { RpcFailure } from "./rpc.ts";

const REJECTED = "OrchestratorCommandPreviouslyRejectedError";
/** T3's wire answer for a refused `message.dispatch` (src/orchestration-v2 `OrchestrationV2DispatchCommandError`; its cause is encoded as `{name, message}`). */
const exitOf = (cause: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
	_tag: "Failure",
	cause: [
		{
			_tag: "Fail",
			error: {
				_tag: "OrchestrationV2DispatchCommandError",
				commandId: "C1",
				commandType: "message.dispatch",
				message: "Failed to dispatch orchestration V2 command",
				cause,
				...over,
			},
		},
	],
});

describe("previouslyRejected: the only proof that a command never landed", () => {
	test("a dispatch error for THIS command whose cause is the receipt's rejection", () => {
		expect(previouslyRejected(exitOf({ name: REJECTED, message: "Command C1 was previously rejected: x" }), "C1")).toBe(
			true,
		);
	});

	test("nothing else is proof: another command, another type, another cause, a conflict, or the words in a message", () => {
		const rejected = { name: REJECTED, message: "m" };
		expect(previouslyRejected(exitOf(rejected), "C2")).toBe(false);
		expect(previouslyRejected(exitOf(rejected, { commandType: "thread.create" }), "C1")).toBe(false);
		expect(previouslyRejected(exitOf({ name: "OrchestratorCommandIdConflictError", message: "m" }), "C1")).toBe(false);
		expect(previouslyRejected(exitOf({ name: "OrchestratorCommandRejectedError", message: "m" }), "C1")).toBe(false);
		expect(previouslyRejected(exitOf({ name: "Error", message: `${REJECTED} C1 was previously rejected` }), "C1")).toBe(
			false,
		);
		expect(
			previouslyRejected(exitOf({ name: "Error", message: "m" }, { message: REJECTED, detail: REJECTED }), "C1"),
		).toBe(false);
		expect(previouslyRejected(exitOf(rejected, { _tag: "SomeOtherError" }), "C1")).toBe(false);
		expect(previouslyRejected(undefined, "C1")).toBe(false);
		expect(previouslyRejected("rpc failure: previously rejected", "C1")).toBe(false);
		expect(previouslyRejected({ _tag: "Failure", cause: [] }, "C1")).toBe(false);
	});
});

describe("createRpcCommandSend", () => {
	const root = mkdtempSync(`${tmpdir()}/chamberlain-command-`);
	mkdirSync(`${root}/secrets`, { recursive: true });
	writeFileSync(`${root}/secrets/op-token`, "OPSECRET", { mode: 0o600 });
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	const server = { name: "laptop", origin: "http://x", tokenFile: "t", operateTokenFile: "op-token" };
	const seed = commandSeed("wake-1", 1);
	const sent: Record<string, unknown>[] = [];
	const via = (answer: () => Promise<unknown>) =>
		createRpcCommandSend({
			server,
			conf: root,
			connect: async () => ({
				request: async (_tag: string, payload: unknown) => {
					sent.push(payload as Record<string, unknown>);
					return answer();
				},
				ws: { close() {} },
			}),
		});

	test("one daemon-signed fresh dispatch, queued after whatever runs, with the ids the seed fixes (and the receipts read)", async () => {
		sent.length = 0;
		expect(await via(async () => ({ sequence: 5 }))({ seed, threadId: "th", text: "hello" })).toEqual({
			kind: "accepted",
		});
		expect(sent[0]).toMatchObject({
			type: "message.dispatch",
			threadId: "th",
			text: "hello",
			freshContext: true,
			createdBy: "agent",
			creationSource: "server",
			dispatchMode: { type: "queue_after_active" },
			commandId: stableId(`cmd\0${seed}`),
		});
		expect(rpcWakeMessageIds("wake-1")).toContain(sent[0]?.messageId as string);
		// the second command of a wake has other ids, and the receipts know them too
		const two = commandSeed("wake-1", 2);
		expect(stableId(`cmd\0${two}`)).not.toBe(stableId(`cmd\0${seed}`));
		expect(rpcWakeMessageIds("wake-1")).toContain(stableId(`msg\0${two}`));
	});

	test("T3's receipt that says previously rejected is `rejected`; every other failure is only `failed`", async () => {
		const id = stableId(`cmd\0${seed}`);
		const proof = exitOf({ name: REJECTED, message: "m" }, { commandId: id });
		expect(
			await via(() => Promise.reject(new RpcFailure("rpc failure", proof)))({ seed, threadId: "th", text: "x" }),
		).toEqual({
			kind: "rejected",
		});
		const other = exitOf({ name: "OrchestratorCommandIdConflictError", message: "m" }, { commandId: id });
		const conflict = await via(() => Promise.reject(new RpcFailure("rpc failure", other)))({
			seed,
			threadId: "th",
			text: "x",
		});
		expect(conflict.kind).toBe("failed");
		// T3's own reason is what is logged, not the head of the wire envelope (which cut it off)
		const busy =
			"The current session is still running background agents or commands, and a fresh session would end them.";
		const refusal = exitOf({ name: "OrchestratorCommandRejectedError", message: busy }, { commandId: id });
		expect(
			await via(() => Promise.reject(new RpcFailure(`rpc failure: ${JSON.stringify(refusal)}`, refusal)))({
				seed,
				threadId: "th",
				text: "x",
			}),
		).toEqual({ kind: "failed", detail: `T3 refused: ${busy}` });
		// the words in a plain error are no proof
		const words = await via(() => Promise.reject(new RpcFailure(`rpc failure: ${REJECTED}`)))({
			seed,
			threadId: "th",
			text: "x",
		});
		expect(words.kind).toBe("failed");
		const dropped = await via(() => Promise.reject(Error("socket closed")))({ seed, threadId: "th", text: "x" });
		expect(dropped).toMatchObject({ kind: "failed" });
	});

	test("without an operate token nothing is sent", async () => {
		const none = createRpcCommandSend({ server: { ...server, operateTokenFile: "missing" }, conf: root });
		expect((await none({ seed, threadId: "th", text: "x" })).kind).toBe("failed");
	});
});

describe("commandWake: the transport only does what the lane asks", () => {
	const calls: { via: string; opts?: WakeSendOptions; text?: string }[] = [];
	const web = (): WakeTransport => ({
		ready: () => true,
		send: async (_id, text, opts) => {
			calls.push({ via: "webhook", ...(opts ? { opts } : {}), text });
			return { ok: true, status: 202 };
		},
	});
	const make = (can = true, template = "{{body.message}}") =>
		commandWake(web(), {
			template: () => template,
			canSend: () => can,
			send: async (c) => {
				calls.push({ via: "command", text: c.text, opts: { thread: c.threadId, command: { seed: c.seed } } });
				return c.seed === "rejected" ? { kind: "rejected" } : { kind: "accepted" };
			},
		});

	test("a command goes by RPC, to the thread it names, as one dispatch; anything else goes by the webhook", async () => {
		calls.length = 0;
		const w = make();
		expect(await w.send("id", "t", { thread: "th", freshContext: true, command: { seed: "s" } })).toEqual({ ok: true });
		expect(await w.send("id", "plain", { target: "https://hook" })).toMatchObject({ ok: true, status: 202 });
		expect(calls.map((c) => c.via)).toEqual(["command", "webhook"]);
		expect(calls[1]?.opts).toEqual({ target: "https://hook" });
		expect(await w.send("id", "t", { thread: "th", command: { seed: "rejected" } })).toMatchObject({
			ok: false,
			rejected: true,
		});
	});

	test("a command with no thread is never sent; the text is rendered once with the wake's template, and not at all without a template or a token", () => {
		expect(make().render?.("hello", "d1")).toContain("hello");
		expect(make(false).render?.("hello", "d1")).toBeUndefined();
		expect(make(true, "").render?.("hello", "d1")).toBeUndefined();
		expect(make().fresh).toBe(true);
	});
});
