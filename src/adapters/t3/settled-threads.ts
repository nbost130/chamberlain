/** Which of a set of threads a T3 server says are settled, from one shell snapshot. */
import { readSecret } from "../../core/config/layout.ts";
import type { ServerEntry } from "../../core/config/servers.ts";
import { connect } from "./rpc.ts";
import { t3Server } from "./server.ts";
import { isThreadSettled } from "./state.ts";

function collectSettledFromSnapshot(
	threads: readonly { id?: unknown; settledAt?: unknown; unsettledAt?: unknown }[],
	want: ReadonlySet<string>,
	into: Set<string>,
): void {
	for (const x of threads) {
		const id = typeof x.id === "string" ? x.id : "";
		if (!want.has(id)) continue;
		if (isThreadSettled(x.settledAt, x.unsettledAt)) into.add(id);
	}
}

/** One server's shell snapshot → settled ids among `want` (best-effort). */
async function probeServerSettled(
	origin: string,
	token: string,
	want: ReadonlySet<string>,
	into: Set<string>,
): Promise<void> {
	const rpc = await connect(origin, token);
	try {
		await new Promise<void>((resolve) => {
			const t = setTimeout(() => resolve(), 8_000);
			const done = () => {
				clearTimeout(t);
				resolve();
			};
			rpc
				.call("orchestration.subscribeShell", {}, (v) => {
					if (v.kind !== "snapshot") return;
					collectSettledFromSnapshot(v.snapshot.threads ?? [], want, into);
					done();
				})
				.catch(done);
		});
	} finally {
		rpc.ws.close();
	}
}

/** A malformed entry throws; a server without a token, or offline, contributes nothing. */
export async function t3SettledThreads(
	conf: string,
	server: ServerEntry,
	want: ReadonlySet<string>,
): Promise<ReadonlySet<string>> {
	const settled = new Set<string>();
	const srv = t3Server(server);
	const token = readSecret(conf, srv.tokenFile);
	if (!token) return settled;
	try {
		await probeServerSettled(srv.origin, token, want, settled);
	} catch {
		/* offline: skip */
	}
	return settled;
}
