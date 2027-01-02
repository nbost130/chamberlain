/** Catalog, grant and projection reads used by models diagnostics. */
import { readSecret } from "../../core/config/layout.ts";
import type { PrepareReason } from "../../core/delivery/preflight.ts";
import type { Check, CheckName, Inspection } from "../../core/llm/model-report.ts";
import { within } from "../../core/within.ts";
import { diagnosticModelConnection, diagnosticServers } from "./model.ts";
import { type Catalog, readModelCatalog } from "./model-catalog.ts";
import { preflightFailure } from "./model-preflight.ts";
import { openWithin } from "./ping.ts";
import { connect } from "./rpc.ts";

export type Probe = { catalog: Catalog } | { reason: PrepareReason; checks: Partial<Record<CheckName, Check>> };

export function hostReadGrant(conf: string, doc: Inspection["doc"], server: string): boolean {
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

async function readServerCatalog(conf: string, doc: Inspection["doc"], server: string): Promise<Catalog> {
	const { origin, token } = diagnosticModelConnection(conf, server, doc);
	const rpc = await openWithin(connect, origin, token, 15_000);
	try {
		return await readModelCatalog(rpc);
	} finally {
		rpc.ws.close();
	}
}

export function catalogOf(catalogs: Inspection, server: string): Promise<Catalog> {
	const hit = catalogs.cache.get(server);
	if (hit) return hit as Promise<Catalog>;
	const pending = readServerCatalog(catalogs.conf, catalogs.doc, server);
	catalogs.cache.set(server, pending);
	return pending;
}

export async function probe(catalogs: Inspection, server: string): Promise<Probe> {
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
	catalogs: Inspection,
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
