/**
 * The T3 contract the fresh lane rests on (#151, #155), checked against a LIVE test thread over the raw socket, with the adapter's own decoder.
 * Off unless CHAMBERLAIN_T3_CONTRACT=1, because it sends real messages:
 *
 *   CHAMBERLAIN_T3_CONTRACT=1
 *   CHAMBERLAIN_T3_CONTRACT_ORIGIN=http://127.0.0.1:3773              the T3 server
 *   CHAMBERLAIN_T3_CONTRACT_TOKEN_FILE=/path/to/operate-token          a file holding an operate token (mode 0600)
 *   CHAMBERLAIN_T3_CONTRACT_THREAD=<a throwaway test thread>           NEVER the Steward's thread: the test refuses it
 *   CHAMBERLAIN_T3_CONTRACT_THREAD2=<another throwaway thread>         optional: enables the cross-thread conflict case
 *
 * It proves, on the T3 build in use: (1) a command that was accepted answers success again when sent a second time and creates no second message;
 * (2) the text of a replay is ignored (the first text stays); (3) the same command id for another thread is refused and is NOT "previously rejected";
 * (4) a rejected command answers an ordinary error first and "previously rejected" after, and the adapter's decoder reads exactly that.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readTokenFile, scratchGuard } from "./contract-env.ts";
import { messageCommand, stableId } from "./ping.ts";
import { previouslyRejected as proof } from "./rejection.ts";

/** The proof for a message dispatch, which is the only command the lane sends. */
const previouslyRejected = (exit: unknown, id: string) => proof(exit, id, "message.dispatch");

import { connect, RpcFailure } from "./rpc.ts";

const env = process.env;
const on = env.CHAMBERLAIN_T3_CONTRACT === "1";
const origin = env.CHAMBERLAIN_T3_CONTRACT_ORIGIN ?? "http://127.0.0.1:3773";
const thread = env.CHAMBERLAIN_T3_CONTRACT_THREAD ?? "";
const thread2 = env.CHAMBERLAIN_T3_CONTRACT_THREAD2 ?? "";
const tokenFile = env.CHAMBERLAIN_T3_CONTRACT_TOKEN_FILE ?? "";

type Answer = { ok: true } | { ok: false; exit: unknown; error: string };

/** Set once the token is read: throws unless every target thread is a scratch thread of the server. Every send awaits it, so no test sends past a failed check. */
let allowed: () => Promise<void> = () => Promise.reject(new Error("the scratch-thread check has not been set up"));

/** One raw `orchestration.dispatchCommand` of a command, on a socket of its own. */
async function send(token: string, command: Record<string, unknown>): Promise<Answer> {
	await allowed();
	const rpc = await connect(origin, token);
	try {
		await rpc.request("orchestration.dispatchCommand", command);
		return { ok: true };
	} catch (e) {
		return { ok: false, exit: e instanceof RpcFailure ? e.exit : undefined, error: String(e).slice(0, 300) };
	} finally {
		rpc.ws.close();
		rpc.fail();
	}
}

/** The message dispatch as the relay's transport makes it (daemon-signed, fresh, queued). */
const dispatch = (token: string, threadId: string, seed: string, text: string): Promise<Answer> =>
	send(token, messageCommand({ threadId, text, seed, identity: "daemon", freshContext: true }));

/** The messages of a thread whose id is the one a seed fixes. */
async function holds(token: string, threadId: string, seed: string): Promise<{ id: string; text: string }[]> {
	const rpc = await connect(origin, token);
	try {
		const proj = (await rpc.request("orchestration.getThreadProjection", { threadId })) as {
			messages?: { id?: string; messageId?: string; text?: string }[];
		};
		const want = stableId(`msg\0${seed}`);
		return (proj.messages ?? [])
			.filter((m) => (m.id ?? m.messageId) === want)
			.map((m) => ({ id: want, text: m.text ?? "" }));
	} finally {
		rpc.ws.close();
		rpc.fail();
	}
}

/** How many messages of a thread carry a marker in their text, whatever their ids: a duplicate under another id is counted. */
async function carrying(token: string, threadId: string, marker: string): Promise<number> {
	const rpc = await connect(origin, token);
	try {
		const proj = (await rpc.request("orchestration.getThreadProjection", { threadId })) as {
			messages?: { text?: string }[];
		};
		return (proj.messages ?? []).filter((m) => (m.text ?? "").includes(marker)).length;
	} finally {
		rpc.ws.close();
		rpc.fail();
	}
}

describe.skipIf(!on)("the T3 contract of the fresh lane (live, opt-in)", () => {
	const token = on ? readTokenFile(tokenFile) : "";
	const seed = (what: string) => `contract-${what}-${randomUUID()}`;
	if (on) allowed = scratchGuard(origin, token, [thread, thread2]);

	test("the test is pointed at scratch threads (by title), never the Steward's, and the token file is private", async () => {
		expect(token).not.toBe("");
		await allowed();
	});

	test("an accepted command answers success again, creates no second message, and ignores the text of the replay", async () => {
		const s = seed("replay");
		expect(await dispatch(token, thread, s, `contract ${s}: the first text`)).toEqual({ ok: true });
		expect(await dispatch(token, thread, s, `contract ${s}: the first text`)).toEqual({ ok: true });
		expect(await dispatch(token, thread, s, `contract ${s}: a DIFFERENT text`)).toEqual({ ok: true });
		const held = await holds(token, thread, s);
		expect(held).toHaveLength(1);
		expect(held[0]?.text).toContain("the first text");
		// no second message under any id: everything in the thread that carries this test's unique marker
		expect(await carrying(token, thread, s)).toBe(1);
	});

	test.skipIf(!thread2)(
		"the same command id for another thread is refused, and that refusal is not a proof of rejection",
		async () => {
			const s = seed("conflict");
			expect(await dispatch(token, thread, s, "contract: conflict")).toEqual({ ok: true });
			const other = await dispatch(token, thread2, s, "contract: conflict");
			expect(other.ok).toBe(false);
			if (!other.ok)
				expect(
					previouslyRejected(
						other.exit,
						messageCommand({ threadId: thread2, text: "", seed: s, identity: "daemon" }).commandId as string,
					),
				).toBe(false);
			expect(await holds(token, thread2, s)).toHaveLength(0);
		},
	);

	test("a rejected command answers an ordinary error first and previously rejected after: the decoder reads exactly that", async () => {
		const s = seed("rejected");
		const id = stableId(`cmd\0${s}`);
		// A command T3 refuses AFTER it has loaded the thread: it asks to resume from a run the thread never had. T3 keeps a receipt of that refusal.
		// (A thread that does not exist is not this case on T3 0.1.13: the projection fails to load before any receipt is kept; see the next test.)
		const refused = (text: string) =>
			send(token, {
				...messageCommand({ threadId: thread, text, seed: s, identity: "daemon", freshContext: true }),
				manualContinuationOfRunId: `no-such-run-${s}`,
			});
		const first = await refused("contract: rejected");
		expect(first.ok).toBe(false);
		if (!first.ok) expect(previouslyRejected(first.exit, id)).toBe(false);
		const second = await refused("contract: rejected");
		expect(second.ok).toBe(false);
		if (!second.ok) expect(previouslyRejected(second.exit, id)).toBe(true);
		// and it does not read as proof for any other command id
		if (!second.ok) expect(previouslyRejected(second.exit, stableId(`cmd\0${s}-other`))).toBe(false);
		// the refused command left no message behind
		expect(await holds(token, thread, s)).toHaveLength(0);
	});

	test("a thread that does not exist is refused, and no answer to it is ever read as proof of rejection", async () => {
		const s = seed("missing");
		const id = stableId(`cmd\0${s}`);
		const missing = `contract-missing-${randomUUID()}`;
		// Whether T3 keeps a receipt for this refusal depends on the build (0.1.13 keeps none), so only the safe side is asserted:
		// the first answer is never a proof, and a second one is a proof only when T3 says so in the structure the decoder reads.
		const first = await dispatch(token, missing, s, "contract: missing");
		expect(first.ok).toBe(false);
		if (!first.ok) expect(previouslyRejected(first.exit, id)).toBe(false);
		const second = await dispatch(token, missing, s, "contract: missing");
		expect(second.ok).toBe(false);
		if (!second.ok && previouslyRejected(second.exit, id))
			expect(JSON.stringify(second.exit)).toContain("OrchestratorCommandPreviouslyRejectedError");
	});
});

test("the contract test is opt-in: it sends real messages, so it needs CHAMBERLAIN_T3_CONTRACT=1 and a throwaway thread", () => {
	expect(typeof on).toBe("boolean");
});
