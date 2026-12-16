/** The fresh lane's one send of a command over RPC (#151). The command itself is built only in ping.ts (`messageCommand`). */
import {
	CALL_TIMEOUT_MS,
	closePing,
	messageCommand,
	openWithin,
	type RpcPingDeps,
	readToken,
	redact,
	within,
} from "./ping.ts";
import { type CommandAnswer, previouslyRejected, refusalReason } from "./rejection.ts";
import { connect, RpcFailure } from "./rpc.ts";

/**
 * The fresh lane's send (src/core/delivery/relay-fresh-lane.ts): one daemon-signed dispatch command with `freshContext`, queued after whatever is
 * running, whose command and message ids are fixed by `seed`. The same seed is the same command, and T3 answers a repeat from its receipt: success
 * again when it was accepted (no second message), "previously rejected" when it never will be. A wake, not a recovery: it asks nothing of the thread's last run.
 */
export function createRpcCommandSend(
	d: Pick<RpcPingDeps, "server" | "conf" | "connect" | "timeoutMs">,
): (c: { seed: string; threadId: string; text: string }) => Promise<CommandAnswer> {
	const conn = d.connect ?? (connect as unknown as NonNullable<RpcPingDeps["connect"]>);
	const ms = d.timeoutMs ?? CALL_TIMEOUT_MS;
	return async ({ seed, threadId, text }) => {
		const token = readToken(d.conf, d.server.operateTokenFile);
		if (!token) return { kind: "failed", detail: `${d.server.name} has no operate token here` };
		const command = messageCommand({ threadId, text, seed, identity: "daemon", freshContext: true });
		try {
			const rpc = await openWithin(conn, d.server.origin, token, ms);
			try {
				await within(rpc.request("orchestration.dispatchCommand", command), ms, "send");
				return { kind: "accepted" };
			} finally {
				closePing(rpc);
			}
		} catch (e) {
			const [id, type] = [command.commandId as string, command.type as string];
			if (e instanceof RpcFailure && previouslyRejected(e.exit, id, type)) return { kind: "rejected" };
			const why = e instanceof RpcFailure ? refusalReason(e.exit, id, type) : undefined;
			return { kind: "failed", detail: redact(why ? `T3 refused: ${why}` : String(e), [token]).slice(0, 200) };
		}
	};
}
