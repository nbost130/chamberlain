/** Connection events kept out of the main registry file so that file stays under its size cap. */
import { ERR, e, SRV } from "./registry-spec.ts";

export const AUTH_EVENTS = {
	/** A 401 or 403 from the ticket endpoint. One outage row, state `auth-refused`, until `connected`. */
	"auth-refused": e("warn", { server: SRV, err: ERR }, undefined, {
		enters: { family: "server", state: "auth-refused", name: "server" },
	}),
};
