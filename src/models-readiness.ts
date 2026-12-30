/** Read-only role readiness for `models status` and `models doctor`. Never dispatches or mutates a thread. */
import { deskProjectHook } from "./adapters/t3/desk-record.ts";
import { modelConnection, resolveThreadModel, threadModelIssue } from "./adapters/t3/model.ts";
import { type Catalog, readModelCatalog } from "./adapters/t3/model-catalog.ts";
import { preflightFailure } from "./adapters/t3/model-preflight.ts";
import { openWithin } from "./adapters/t3/ping.ts";
import { connect } from "./adapters/t3/rpc.ts";
import { t3StateDbPath } from "./adapters/t3/settings.ts";
import { readSecret } from "./core/config/layout.ts";
import { readConfigJson } from "./core/config/layout-read.ts";
import { isObject } from "./core/config/layout-schema.ts";
import type { PrepareReason } from "./core/delivery/preflight.ts";
import { parseBuilderProfiles } from "./core/llm/builder-routing.ts";
import {
	isLaunchRole,
	MODEL_ROLES,
	type ModelRole,
	parseModels,
	type ReaderModel,
	type ThreadModel,
} from "./core/llm/selection.ts";

const CHECKS = ["catalog", "signIn", "quota", "options", "secretFiles", "deskPolicy"] as const;
export type CheckName = (typeof CHECKS)[number];
export type Check = "ok" | "fail" | "skip";
export type RoleReport = {
	role: string;
	adapter?: string;
	provider?: string;
	model?: string;
	profile?: string;
	fallbacks: { instanceId: string; model: string }[];
	ready: boolean;
	reason?: PrepareReason;
	checks: Record<CheckName, Check>;
};
export type SafeCatalog = {
	server: string;
	providers: {
		instanceId: string;
		driver?: string;
		enabled: boolean;
		installed: boolean;
		availability?: string;
		authStatus?: string;
		models: { slug: string; options: { id: string; type: string; values: string[] }[] }[];
	}[];
};

type Catalogs = { conf: string; byServer: Map<string, Promise<Catalog>> };
type Probe = { catalog: Catalog } | { reason: PrepareReason; checks: Partial<Record<CheckName, Check>> };
type Verdict = { ready: boolean; reason?: PrepareReason; checks: Record<CheckName, Check> };
const skipChecks = (): Record<CheckName, Check> =>
	Object.fromEntries(CHECKS.map((name) => [name, "skip"])) as Record<CheckName, Check>;
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,79}$/;
const AUTH = ["authenticated", "unauthenticated", "unknown"] as const;
const AVAIL = ["available", "unavailable"] as const;
const OPTION_TYPES = ["select", "boolean"] as const;
const safe = (v: unknown) => (typeof v === "string" && SAFE.test(v) && !v.includes("://") ? v : "[redacted]");
const oneOf = (v: unknown, allowed: readonly string[]) =>
	typeof v === "string" && allowed.includes(v) ? v : "[redacted]";
const configRow = (role: string): RoleReport => ({
	role,
	fallbacks: [],
	ready: false,
	reason: "config",
	checks: { ...skipChecks(), catalog: "fail" },
});
const rawDoc = (conf: string): Record<string, unknown> => {
	const raw = readConfigJson(conf);
	return isObject(raw) ? raw : {};
};
const rawCfg = (conf: string, key: string): unknown => {
	const value = rawDoc(conf)[key];
	return value === null ? undefined : value;
};
async function readServerCatalog(conf: string, server: string): Promise<Catalog> {
	const { origin, token } = modelConnection(conf, server);
	const rpc = await openWithin(connect, origin, token, 15_000);
	try {
		return await readModelCatalog(rpc);
	} finally {
		rpc.ws.close();
	}
}

function catalogOf(catalogs: Catalogs, server: string): Promise<Catalog> {
	const hit = catalogs.byServer.get(server);
	if (hit) return hit;
	const pending = readServerCatalog(catalogs.conf, server);
	catalogs.byServer.set(server, pending);
	return pending;
}

async function probe(catalogs: Catalogs, server: string): Promise<Probe> {
	try {
		modelConnection(catalogs.conf, server);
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

function fail(report: RoleReport, reason: PrepareReason, patch: Partial<Record<CheckName, Check>>): RoleReport {
	return { ...report, ready: false, reason, checks: { ...report.checks, ...patch } };
}

function done(report: RoleReport, v: Verdict): RoleReport {
	return { ...report, ready: v.ready, reason: v.reason, checks: { ...report.checks, ...v.checks } };
}

function threadReport(role: string, model: ThreadModel): RoleReport {
	return {
		role,
		adapter: "t3",
		provider: model.instanceId,
		model: model.model,
		fallbacks: (model.fallbacks ?? []).map(({ instanceId, model: slug }) => ({ instanceId, model: slug })),
		ready: false,
		checks: skipChecks(),
	};
}

function verdict(candidate: ThreadModel, catalog: Catalog, desk: boolean): Verdict {
	const checks = skipChecks();
	const issue = threadModelIssue(candidate, catalog, desk);
	const provider = catalog.providers.find((p) => p.instanceId === candidate.instanceId);
	if (!issue) {
		checks.catalog = checks.signIn = checks.options = "ok";
		checks.quota = provider?.usageLimits && !provider.usageLimits.unavailable ? "ok" : "skip";
		return { ready: true, checks };
	}
	if (issue.status === "quota-exhausted") {
		checks.catalog = checks.signIn = checks.options = "ok";
		checks.quota = "fail";
	} else if (issue.status === "unsupported-option") {
		checks.catalog = checks.signIn = "ok";
		checks.options = "fail";
	} else if (issue.reason === "auth") {
		checks.catalog = "ok";
		checks.signIn = "fail";
	} else if (desk && issue.reason === "unsupported") {
		checks.catalog = checks.signIn = "ok";
		checks.deskPolicy = "fail";
	} else checks.catalog = "fail";
	return { ready: false, reason: issue.reason, checks };
}

function applyDeskHook(conf: string, desk: boolean, v: Verdict): Verdict {
	if (!desk || v.checks.deskPolicy === "fail" || v.checks.signIn !== "ok") return v;
	const threads = rawCfg(conf, "threads");
	const deskId = isObject(threads) && typeof threads.desk === "string" ? threads.desk : undefined;
	if (deskProjectHook(t3StateDbPath(), deskId) !== undefined)
		return { ...v, checks: { ...v.checks, deskPolicy: "ok" } };
	return {
		ready: false,
		reason: "policy",
		checks: { ...v.checks, deskPolicy: "fail", options: "skip", quota: "skip" },
	};
}

async function inspectThread(catalogs: Catalogs, role: string, model: ThreadModel): Promise<RoleReport> {
	const report = threadReport(role, model);
	const desk = role === "desk";
	const alertDesk = rawCfg(catalogs.conf, "alertDesk");
	if (desk && isObject(alertDesk) && alertDesk.gatherer) return fail(report, "unsupported", { deskPolicy: "fail" });
	const probed = await probe(catalogs, model.server);
	if (!("catalog" in probed)) return fail(report, probed.reason, probed.checks);
	let selected = model;
	try {
		selected = resolveThreadModel(model, probed.catalog, desk);
	} catch {}
	const v = applyDeskHook(catalogs.conf, desk, verdict(selected, probed.catalog, desk));
	return done(report, { ...v, checks: { ...v.checks, secretFiles: "ok" } });
}

async function inspectProfile(catalogs: Catalogs, role: string, profileName: string): Promise<RoleReport> {
	const report: RoleReport = { role, profile: profileName, fallbacks: [], ready: false, checks: skipChecks() };
	const profile = parseBuilderProfiles(rawCfg(catalogs.conf, "builderProfiles")).get(profileName);
	if (!profile) return fail(report, "config", { catalog: "fail" });
	let failed: { reason: PrepareReason; checks: Partial<Record<CheckName, Check>> } = {
		reason: "config",
		checks: { catalog: "fail" },
	};
	for (const host of profile.hosts) {
		const probed = await probe(catalogs, host.server);
		if (!("catalog" in probed)) {
			failed = probed;
			continue;
		}
		for (const candidate of host.candidates) {
			const selected = { ...candidate, adapter: "t3" as const, server: host.server };
			const v = verdict(selected, probed.catalog, false);
			if (v.ready) return done(report, { ...v, checks: { ...v.checks, secretFiles: "ok" } });
			failed = { reason: v.reason ?? "config", checks: v.checks };
		}
	}
	return fail(report, failed.reason, failed.checks);
}

function inspectReader(conf: string, role: string, model: ReaderModel): RoleReport {
	const report: RoleReport = {
		role,
		adapter: model.adapter,
		model: model.model,
		fallbacks: [],
		ready: true,
		checks: skipChecks(),
	};
	if (model.adapter === "claude-cli" && (!model.command || !Bun.which(model.command)))
		return fail(report, "config", { catalog: "fail" });
	if (!model.keyFile) return report;
	try {
		if (readSecret(conf, model.keyFile)?.trim()) return { ...report, checks: { ...report.checks, secretFiles: "ok" } };
	} catch {}
	return fail(report, "auth", { secretFiles: "fail" });
}

async function inspectRole(catalogs: Catalogs, role: ModelRole, selected: unknown): Promise<RoleReport> {
	if (selected && typeof selected === "object" && "profile" in selected)
		return inspectProfile(catalogs, role, String((selected as { profile: string }).profile));
	if (isLaunchRole(role)) return inspectThread(catalogs, role, selected as ThreadModel);
	return inspectReader(catalogs.conf, role, selected as ReaderModel);
}

async function inspectRoles(conf: string): Promise<RoleReport[]> {
	const raw = rawCfg(conf, "models");
	if (raw === undefined || raw === null) return [];
	const catalogs: Catalogs = { conf, byServer: new Map() };
	const roles: RoleReport[] = [];
	if (!isObject(raw) || Object.keys(raw).some((key) => !(MODEL_ROLES as readonly string[]).includes(key)))
		roles.push(configRow("models"));
	if (!isObject(raw)) return roles;
	for (const role of MODEL_ROLES) {
		if (!Object.hasOwn(raw, role) || raw[role] === null) continue;
		try {
			const selected = parseModels({ [role]: raw[role] })[role];
			if (selected) roles.push(await inspectRole(catalogs, role, selected));
		} catch {
			roles.push(configRow(role));
		}
	}
	return roles;
}

/** Every configured role, in schema order. Parse failure is one unreadiness, never a thrown diagnostic. */
export async function inspectConfiguredRoles(conf: string): Promise<RoleReport[]> {
	try {
		return await inspectRoles(conf);
	} catch {
		return [configRow("models")];
	}
}

function projectCatalog(server: string, catalog: Catalog): SafeCatalog {
	return {
		server,
		providers: catalog.providers.map((provider) => ({
			instanceId: safe(provider.instanceId),
			...(provider.driver ? { driver: safe(provider.driver) } : {}),
			enabled: provider.enabled === true,
			installed: provider.installed === true,
			...(provider.availability ? { availability: oneOf(provider.availability, AVAIL) } : {}),
			...(provider.auth?.status ? { authStatus: oneOf(provider.auth.status, AUTH) } : {}),
			models: (provider.models ?? []).map((model) => ({
				slug: safe(model.slug),
				options: (model.capabilities?.optionDescriptors ?? []).map((option) => ({
					id: safe(option.id),
					type: oneOf(option.type, OPTION_TYPES),
					values: (option.options ?? []).map((value) => safe(value.id)),
				})),
			})),
		})),
	};
}

/** Providers, models and option ids the named server offers. Extra catalog fields are dropped. */
export async function readSafeCatalog(conf: string, server: string): Promise<SafeCatalog> {
	return projectCatalog(server, await catalogOf({ conf, byServer: new Map() }, server));
}
