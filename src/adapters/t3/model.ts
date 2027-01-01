/** Apply the operator's pinned-thread selection through T3's own provider-switch contract. */
import { cfg, readSecret, thread } from "../../core/config/layout.ts";
import { legacyValue } from "../../core/config/layout-legacy.ts";
import type { ThreadKey } from "../../core/config/layout-schema.ts";
import { parseServers, readServers, type ServerEntry } from "../../core/config/servers.ts";
import type { PrepareReason } from "../../core/delivery/preflight.ts";
import type { BuilderCandidate, BuilderCandidateStatus } from "../../core/llm/builder-routing.ts";
import { type LaunchRole, parseModels, type ThreadModel } from "../../core/llm/selection.ts";
import { SCHEMA_VERSION } from "../../core/store/schema.ts";
import { within } from "../../core/within.ts";
import { type Catalog, readModelCatalog } from "./model-catalog.ts";
import { ModelPreparationError, preflightFailure } from "./model-preflight.ts";
import { modelQuotaExhausted } from "./model-quota.ts";
import { activeRunOf, createRpcPing, NOT_SENT, openWithin, type PingResult } from "./ping.ts";
import { connect, type Rpc } from "./rpc.ts";
import { verifyWebhook } from "./webhook-binding.ts";

type Projection = {
	thread?: {
		projectId?: string;
		modelSelection?: { instanceId: string; model: string; options?: { id: string; value: string | boolean }[] };
	};
	runs?: { id?: string; status?: string }[];
};
type Client = Pick<Rpc, "request" | "call">;

type ModelIssue = {
	status: Exclude<BuilderCandidateStatus, "eligible" | "project-override">;
	reason: PrepareReason;
	message: string;
};
const validOption = (descriptor: { type: string; options?: { id: string }[] }, value: string | boolean) =>
	descriptor.type === "boolean" ? typeof value === "boolean" : descriptor.options?.some((o) => o.id === value);

export function threadModelIssue(
	c: BuilderCandidate,
	catalog: Catalog,
	desk = false,
	enabled?: boolean,
): ModelIssue | undefined {
	const provider = catalog.providers.find((p) => p.instanceId === c.instanceId);
	if (!provider || !(enabled ?? provider.enabled) || !provider.installed)
		return { status: "provider-unavailable", reason: "config", message: "configured provider is unavailable" };
	if (provider.auth?.status === "unauthenticated")
		return { status: "provider-unavailable", reason: "auth", message: "configured provider needs authentication" };
	if (provider.availability === "unavailable" || provider.status === "error")
		return { status: "provider-unavailable", reason: "unknown", message: "configured provider is unavailable" };
	if (desk && provider.driver !== "claudeAgent")
		return {
			status: "provider-unavailable",
			reason: "unsupported",
			message: "Alert Desk requires an adapter enforcing its tool allowlist; this provider is unsupported",
		};
	const model = provider.models.find((m) => m.slug === c.model);
	if (!model)
		return {
			status: "model-unavailable",
			reason: "config",
			message: "configured model is not in the provider catalog",
		};
	for (const [id, value] of Object.entries(c.options)) {
		const d = model.capabilities?.optionDescriptors?.find((o) => o.id === id);
		if (!d || !validOption(d, value))
			return {
				status: "unsupported-option",
				reason: "unsupported",
				message: "configured model does not support an option",
			};
	}
	if (modelQuotaExhausted(provider, c.model))
		return { status: "quota-exhausted", reason: "quota", message: "configured provider quota is exhausted" };
}

export function validateThreadModel(c: ThreadModel, catalog: Catalog, desk = false): void {
	const issue = threadModelIssue(c, catalog, desk);
	if (issue) throw new ModelPreparationError(issue.reason, issue.message, issue.status);
}

export function resolveThreadModel(
	selection: ThreadModel,
	catalog: Catalog,
	desk = false,
	projectId?: string,
): ThreadModel {
	const { fallbacks = [], ...primary } = selection;
	const overrides = projectId ? catalog.settings?.projectSettingsOverrides?.[projectId]?.providerInstances : undefined;
	if (overrides?.[primary.instanceId]?.enabled === false)
		throw new ModelPreparationError("config", "configured provider is disabled for this project");
	try {
		validateThreadModel(primary, catalog, desk);
		return primary;
	} catch (error) {
		if (!(error instanceof ModelPreparationError) || error.reason !== "quota" || !fallbacks.length) throw error;
	}
	for (const option of fallbacks) {
		if (overrides?.[option.instanceId]?.enabled === false) continue;
		const candidate = { ...primary, ...option };
		try {
			validateThreadModel(candidate, catalog, desk);
			return candidate;
		} catch {
			// Rejected candidates cannot receive work. Continue only within the approved list.
		}
	}
	throw new ModelPreparationError("quota", "configured provider quota is exhausted and no approved backup is eligible");
}

function matches(p: Projection, c: ThreadModel): boolean {
	const s = p.thread?.modelSelection;
	if (!s || s.instanceId !== c.instanceId || s.model !== c.model) return false;
	const opts = Object.fromEntries((s.options ?? []).map((o) => [o.id, o.value]));
	return (
		Object.keys(opts).length === Object.keys(c.options).length &&
		Object.entries(c.options).every(([k, v]) => opts[k] === v)
	);
}

async function applyThreadModel(rpc: Client, threadId: string, configured: ThreadModel, desk: boolean) {
	const request = (method: string, params: unknown) => within(rpc.request(method, params), 15_000, "model selection");
	const read = async () => (await request("orchestration.getThreadProjection", { threadId })) as Projection;
	const catalog = await readModelCatalog(rpc);
	const before = await read();
	const c = resolveThreadModel(configured, catalog, desk, before.thread?.projectId);
	const selected = { model: c, driver: catalog.providers.find((p) => p.instanceId === c.instanceId)?.driver };
	if (matches(before, c)) return selected;
	if (activeRunOf(before.runs))
		throw new ModelPreparationError("busy", "thread is busy; model switch deferred until it is idle");
	await request("orchestration.dispatchCommand", {
		type: "thread.model-selection.set",
		commandId: crypto.randomUUID(),
		threadId,
		modelSelection: {
			instanceId: c.instanceId,
			model: c.model,
			options: Object.entries(c.options).map(([id, value]) => ({ id, value })),
		},
	});
	if (!matches(await read(), c)) throw Error("thread model selection was not confirmed");
	return selected;
}

type WebGrant = {
	decisionsServer?: { origin: string; operateTokenFile: string };
	answerTokens?: Record<string, string>;
};

function grantConnection(
	conf: string,
	name: string,
	server: ServerEntry | undefined,
	web: unknown,
): { origin: string; token: string; operateTokenFile: string } {
	if (server?.adapter !== "t3" || typeof server.origin !== "string" || !validOrigin(server.origin))
		throw new ModelPreparationError("config", "model server is not configured");
	const grant = web as WebGrant | undefined;
	const file =
		grant?.decisionsServer?.origin === server.origin
			? grant.decisionsServer.operateTokenFile
			: grant?.answerTokens?.[name];
	if (typeof file !== "string" || !file)
		throw new ModelPreparationError("auth", "model selection needs an existing web operate-token grant for its server");
	const token = readOperateToken(conf, file);
	if (!token) throw new ModelPreparationError("auth", "model selection operate token unavailable");
	return { origin: server.origin, token, operateTokenFile: file };
}

function sectionValue(conf: string, doc: Record<string, unknown>, key: "servers" | "web"): unknown {
	if (Object.hasOwn(doc, key)) return doc[key] === null ? undefined : doc[key];
	return legacyValue(conf, key)?.value;
}

/** A configured server uses only its existing operate-token grant; no new credential store. */
export function modelConnection(
	conf: string,
	name: string,
): { origin: string; token: string; operateTokenFile: string } {
	const server = readModelConfig(() => readServers(conf))?.find((s) => s.name === name);
	return grantConnection(conf, name, server, cfg(conf, "web"));
}

/** Diagnostics may recover one malformed models role; the envelope and unrelated sections still have to be valid. */
export function diagnosticModelConnection(
	conf: string,
	name: string,
	doc: Record<string, unknown> | undefined,
): { origin: string; token: string; operateTokenFile: string } {
	if (!doc) return modelConnection(conf, name);
	const servers = readModelConfig(() => {
		const list = sectionValue(conf, doc, "servers");
		return list === undefined ? undefined : parseServers({ schemaVersion: SCHEMA_VERSION, servers: list });
	});
	return grantConnection(
		conf,
		name,
		servers?.find((s) => s.name === name),
		sectionValue(conf, doc, "web"),
	);
}

export function diagnosticServers(conf: string, doc: Record<string, unknown> | undefined): ServerEntry[] | undefined {
	if (!doc) return readModelConfig(() => readServers(conf));
	return readModelConfig(() => {
		const list = sectionValue(conf, doc, "servers");
		return list === undefined ? undefined : parseServers({ schemaVersion: SCHEMA_VERSION, servers: list });
	});
}

function validOrigin(value: string): boolean {
	const url = URL.parse(value);
	return !!url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
}

function readOperateToken(conf: string, file: string): string | undefined {
	try {
		return readSecret(conf, file);
	} catch {
		throw new ModelPreparationError("auth", "model selection cannot read its operate token");
	}
}

function readModelConfig<T>(read: () => T): T {
	try {
		return read();
	} catch {
		throw new ModelPreparationError("config", "model configuration is invalid or unreadable");
	}
}

/** Whether a gatherer runs the Alert Desk: then Chamberlain selects no model for the desk thread. */
export const deskHasGatherer = (conf: string): boolean =>
	Boolean((cfg(conf, "alertDesk") as { gatherer?: unknown } | undefined)?.gatherer);

export function configuredThreadModel(conf: string, role: LaunchRole): ThreadModel {
	if (role === "desk" && deskHasGatherer(conf))
		throw new ModelPreparationError("unsupported", "Alert Desk gatherer has no centrally configured execution adapter");
	const c = readModelConfig(() => parseModels(cfg(conf, "models")))[role];
	if (c?.adapter !== "t3")
		throw new ModelPreparationError("config", `models.${role}: configure a T3 provider and model`);
	return c;
}

/** Selects the role's model on its thread and returns the connection it used, still open: the caller closes it. */
async function selectOn(conf: string, role: ThreadKey, targetThread?: string, targetUrl?: string) {
	const configured = configuredThreadModel(conf, role);
	const id = targetThread ?? thread(conf, role);
	if (!id) throw new ModelPreparationError("config", `threads.${role}: no thread configured`);
	const { origin, token, operateTokenFile } = modelConnection(conf, configured.server);
	const rpc = await openWithin(connect, origin, token, 15_000);
	try {
		if (targetUrl !== undefined) await verifyWebhook(rpc, origin, id, targetUrl);
		const { model: c, driver } = await applyThreadModel(rpc, id, configured, role === "desk");
		const selected = {
			threadId: id,
			driver,
			modelSelection: {
				instanceId: c.instanceId,
				model: c.model,
				options: Object.entries(c.options).map(([id, value]) => ({ id, value })),
			},
			server: { name: c.server, origin, operateTokenFile, tokenFile: operateTokenFile },
		};
		return { rpc, selected };
	} catch (error) {
		rpc.ws.close();
		throw error;
	}
}

export async function configureThread(conf: string, role: ThreadKey, targetThread?: string, targetUrl?: string) {
	const { rpc, selected } = await selectOn(conf, role, targetThread, targetUrl);
	rpc.ws.close();
	return selected;
}

/** Selection and sending use the same configured server, not whichever CLI is local, over one connection. */
export async function configuredPing(conf: string, role: ThreadKey, text: string): Promise<PingResult> {
	const opened = await selectOn(conf, role).catch(preflightFailure);
	if ("reason" in opened) return { ...opened, detail: `${NOT_SENT}${opened.reason} — ${opened.detail}` };
	const { threadId, server, modelSelection } = opened.selected;
	const ping = createRpcPing({
		conf,
		server,
		modelSelection,
		safeDiagnostics: true,
		connect: async () => opened.rpc,
	});
	try {
		return await ping(threadId, text, crypto.randomUUID());
	} finally {
		opened.rpc.ws.close();
	}
}
