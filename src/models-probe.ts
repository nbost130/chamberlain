/** Catalog, grant and projection reads used by models diagnostics. */
import { diagnosticModelConnection, diagnosticServers } from "./adapters/t3/model.ts";
import { type Catalog, readModelCatalog } from "./adapters/t3/model-catalog.ts";
import { preflightFailure } from "./adapters/t3/model-preflight.ts";
import { openWithin } from "./adapters/t3/ping.ts";
import { connect } from "./adapters/t3/rpc.ts";
import { readSecret } from "./core/config/layout.ts";
import { legacyThread } from "./core/config/layout-legacy.ts";
import { isObject, THREADS, type ThreadKey } from "./core/config/layout-schema.ts";
import type { PrepareReason } from "./core/delivery/preflight.ts";
import { within } from "./core/within.ts";
import type { Check, CheckName } from "./models-output.ts";

export type Doc = Record<string, unknown> | undefined;
export type Catalogs = { conf: string; doc: Doc; byServer: Map<string, Promise<Catalog>> };
export type Probe = { catalog: Catalog } | { reason: PrepareReason; checks: Partial<Record<CheckName, Check>> };

export const section = (doc: Doc, key: string): unknown => {
	const value = doc?.[key];
	return value === null ? undefined : value;
};
export const isThreadKey = (role: string): role is ThreadKey => (THREADS as readonly string[]).includes(role);

export function pinnedThread(conf: string, doc: Doc, role: ThreadKey): string | undefined {
	const threads = section(doc, "threads");
	if (doc && Object.hasOwn(doc, "threads") && doc.threads === null) return undefined;
	if (isObject(threads) && Object.hasOwn(threads, role))
		return typeof threads[role] === "string" ? (threads[role] as string) : undefined;
	return legacyThread(conf, role);
}

export function hostReadGrant(conf: string, doc: Doc, server: string): boolean {
	const entry = diagnosticServers(conf, doc)?.find((s) => s.name === server);
	const file =
		typeof entry?.builderReadTokenFile === "string"
			? entry.builderReadTokenFile
			: typeof entry?.tokenFile === "string"
				? entry.tokenFile
				: undefined;
	if (!file) return false;
	try {
		return Boolean(readSecret(conf, file)?.trim());
	} catch {
		return false;
	}
}

async function readServerCatalog(conf: string, doc: Doc, server: string): Promise<Catalog> {
	const { origin, token } = diagnosticModelConnection(conf, server, doc);
	const rpc = await openWithin(connect, origin, token, 15_000);
	try {
		return await readModelCatalog(rpc);
	} finally {
		rpc.ws.close();
	}
}

export function catalogOf(catalogs: Catalogs, server: string): Promise<Catalog> {
	const hit = catalogs.byServer.get(server);
	if (hit) return hit;
	const pending = readServerCatalog(catalogs.conf, catalogs.doc, server);
	catalogs.byServer.set(server, pending);
	return pending;
}

export async function probe(catalogs: Catalogs, server: string): Promise<Probe> {
	try {
		diagnosticModelConnection(catalogs.conf, server, catalogs.doc);
	} catch (error) {
		const reason = preflightFailure(error).reason;
		return { reason, checks: reason === "auth" ? { secretFiles: "fail" } : { catalog: "fail" } };
	}
	try {
		return { catalog: await catalogOf(catalogs, server) };
	} catch (error) {
		const reason = preflightFailure(error).reason;
		return { reason, checks: { secretFiles: "ok", ...(reason === "auth" ? { signIn: "fail" } : { catalog: "fail" }) } };
	}
}

export async function threadProjectId(
	catalogs: Catalogs,
	server: string,
	threadId: string,
): Promise<string | undefined> {
	const { origin, token } = diagnosticModelConnection(catalogs.conf, server, catalogs.doc);
	const rpc = await openWithin(connect, origin, token, 15_000);
	try {
		const projection = (await within(
			rpc.request("orchestration.getThreadProjection", { threadId }),
			15_000,
			"projection",
		)) as { thread?: { projectId?: string } };
		return typeof projection.thread?.projectId === "string" ? projection.thread.projectId : undefined;
	} finally {
		rpc.ws.close();
	}
}
