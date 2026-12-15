/**
 * A failed watch session. A 401 or 403 from the ticket endpoint is an auth refusal and stays one until a session
 * connects, or until the ticket is accepted and only the socket fails. A later unreachable attempt is not "offline".
 * The response body is never logged.
 */
import type { WatchSink } from "../../core/adapter/adapter.ts";
import { RpcDisconnected, TicketRefused } from "./rpc.ts";

function authRefusal(e: unknown): 401 | 403 | undefined {
	if (e instanceof TicketRefused && (e.status === 401 || e.status === 403)) return e.status;
	return undefined;
}

/**
 * Reports `e` and returns the refusal still in force. `prior` is the status from an earlier attempt that has not connected since.
 * A refusal calls `sink.connected(false, { lastError })` so the heartbeat can name it. Anything else is `session-error`.
 */
export function reportSessionFailure(
	sink: WatchSink,
	server: string,
	e: unknown,
	prior: 401 | 403 | undefined,
): 401 | 403 | undefined {
	// The ticket was accepted and the socket then failed: this attempt is not a refusal.
	if (e instanceof RpcDisconnected) {
		sink.connected(false);
		sink.log("session-error", { server, error: e.message });
		return undefined;
	}
	const refused = authRefusal(e) ?? prior;
	if (refused) {
		sink.connected(false, { authRefused: true, lastError: `ticket ${refused}` });
		sink.log("auth-refused", { server, error: `HTTP ${refused}` });
		return refused;
	}
	const error = e instanceof Error ? e.message : String(e);
	sink.log("session-error", { server, error });
	return undefined;
}
