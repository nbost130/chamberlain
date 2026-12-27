/** A server entry served by the T3 adapter. */
import type { ServerEntry } from "../../core/config/servers.ts";

export type T3Server = ServerEntry & {
	/** The T3 server's origin: "http://127.0.0.1:3773". */
	origin: string;
	/** File in secrets/ holding a read-only (orchestration:read) token. */
	tokenFile: string;
	/** Days before a read token is considered old. Zero disables the age check. */
	tokenMaxAgeDays?: number;
	/** Renew the read token when old or when the ticket endpoint refuses it with 401. */
	autoRenewTokens?: boolean;
};

/** The entry as a T3 server, or an error naming what it lacks. */
export function t3Server(s: ServerEntry): T3Server {
	if (typeof s.origin !== "string" || !s.origin || typeof s.tokenFile !== "string" || !s.tokenFile)
		throw Error(`servers.json: ${s.name}: a t3 server needs origin and tokenFile`);
	const { tokenMaxAgeDays, autoRenewTokens } = s;
	if (
		tokenMaxAgeDays !== undefined &&
		(typeof tokenMaxAgeDays !== "number" || !Number.isFinite(tokenMaxAgeDays) || tokenMaxAgeDays < 0)
	)
		throw Error(`servers.json: ${s.name}: tokenMaxAgeDays must be a nonnegative number`);
	if (autoRenewTokens !== undefined && typeof autoRenewTokens !== "boolean")
		throw Error(`servers.json: ${s.name}: autoRenewTokens must be a boolean`);
	return s as T3Server;
}
