/** Read-only role readiness for `models status` and `models doctor`. Never dispatches or mutates a thread. */
import { deskHasGatherer, modelConnection, resolveThreadModel, threadModelIssue } from "./adapters/t3/model.ts";
import { type Catalog, readModelCatalog } from "./adapters/t3/model-catalog.ts";
import { preflightFailure } from "./adapters/t3/model-preflight.ts";
import { modelQuotaExhausted } from "./adapters/t3/model-quota.ts";
import { openWithin } from "./adapters/t3/ping.ts";
import { connect } from "./adapters/t3/rpc.ts";
import { cfg, isPrivateSecret, secretPath } from "./core/config/layout.ts";
import { PREPARE_REASONS, type PrepareReason } from "./core/delivery/preflight.ts";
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
const skipChecks = (): Record<CheckName, Check> =>
	Object.fromEntries(CHECKS.map((name) => [name, "skip"])) as Record<CheckName, Check>;
const reasonOf = (error: unknown): PrepareReason => {
	const reason = preflightFailure(error).reason;
	return PREPARE_REASONS.includes(reason) ? reason : "unknown";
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

function tokenFileCheck(conf: string, server: string): Check {
	try {
		const path = secretPath(conf, modelConnection(conf, server).operateTokenFile);
		return path && isPrivateSecret(path) ? "ok" : "fail";
	} catch {
		return "fail";
	}
}

function readerSecretCheck(conf: string, keyFile: string | undefined): Check {
	if (!keyFile) return "skip";
	const path = secretPath(conf, keyFile);
	return path && isPrivateSecret(path) ? "ok" : "fail";
}

function applyIssue(report: RoleReport, issue: ReturnType<typeof threadModelIssue>): void {
	report.checks.signIn = "ok";
	report.checks.options = "ok";
	report.checks.quota = "ok";
	report.checks.catalog = "ok";
	if (!issue) return;
	if (issue.reason === "auth") report.checks.signIn = "fail";
	else if (issue.status === "unsupported-option") report.checks.options = "fail";
	else if (issue.status === "quota-exhausted") report.checks.quota = "fail";
	else if (issue.reason === "unsupported") report.checks.deskPolicy = "fail";
	else report.checks.catalog = "fail";
}

function fail(report: RoleReport, reason: PrepareReason, patch: Partial<Record<CheckName, Check>>): RoleReport {
	return { ...report, ready: false, reason, checks: { ...report.checks, ...patch } };
}

function threadReport(role: string, model: ThreadModel): RoleReport {
	return {
		role,
		adapter: "t3",
		provider: model.instanceId,
		model: model.model,
		fallbacks: (model.fallbacks ?? []).map(({ instanceId, model: slug }) => ({ instanceId, model: slug })),
		ready: false,
		checks: { ...skipChecks(), deskPolicy: role === "desk" ? "ok" : "skip" },
	};
}

async function inspectThread(catalogs: Catalogs, role: string, model: ThreadModel): Promise<RoleReport> {
	const report = threadReport(role, model);
	if (role === "desk" && deskHasGatherer(catalogs.conf)) return fail(report, "unsupported", { deskPolicy: "fail" });
	report.checks.secretFiles = tokenFileCheck(catalogs.conf, model.server);
	if (report.checks.secretFiles === "fail") return fail(report, "auth", { signIn: "fail", catalog: "skip" });
	let catalog: Catalog;
	try {
		catalog = await catalogOf(catalogs, model.server);
	} catch (error) {
		return fail(report, reasonOf(error), { catalog: "fail", signIn: "fail" });
	}
	return finishThread(report, model, catalog, role === "desk");
}

function finishThread(report: RoleReport, model: ThreadModel, catalog: Catalog, desk: boolean): RoleReport {
	applyIssue(report, threadModelIssue(model, catalog, desk));
	try {
		const selected = resolveThreadModel(model, catalog, desk);
		const provider = catalog.providers.find((p) => p.instanceId === selected.instanceId);
		report.checks.quota = provider && modelQuotaExhausted(provider, selected.model) ? "fail" : "ok";
		report.ready = report.checks.deskPolicy !== "fail";
		if (!report.ready) report.reason = "unsupported";
		return report;
	} catch (error) {
		report.ready = false;
		report.reason = reasonOf(error);
		return report;
	}
}

async function inspectProfile(catalogs: Catalogs, role: string, profileName: string): Promise<RoleReport> {
	const report: RoleReport = {
		role,
		profile: profileName,
		fallbacks: [],
		ready: false,
		checks: skipChecks(),
	};
	const profile = parseBuilderProfiles(cfg(catalogs.conf, "builderProfiles")).get(profileName);
	if (!profile) return fail(report, "config", { catalog: "fail" });
	let last: PrepareReason = "config";
	for (const host of profile.hosts) {
		report.checks.secretFiles = tokenFileCheck(catalogs.conf, host.server);
		if (report.checks.secretFiles === "fail") {
			last = "auth";
			continue;
		}
		try {
			const catalog = await catalogOf(catalogs, host.server);
			report.checks.catalog = "ok";
			report.checks.signIn = "ok";
			report.checks.options = "ok";
			report.checks.quota = "ok";
			const blocked = host.candidates.map((candidate) => threadModelIssue(candidate, catalog)).find(Boolean);
			if (!blocked) {
				report.ready = true;
				return report;
			}
			last = blocked.reason;
		} catch (error) {
			last = reasonOf(error);
			report.checks.catalog = "fail";
		}
	}
	return fail(report, last, {});
}

function inspectReader(conf: string, role: string, model: ReaderModel): RoleReport {
	const secretFiles = readerSecretCheck(conf, model.keyFile);
	const report: RoleReport = {
		role,
		adapter: model.adapter,
		model: model.model,
		fallbacks: [],
		ready: secretFiles !== "fail",
		checks: { ...skipChecks(), options: "ok", secretFiles, signIn: secretFiles === "skip" ? "skip" : secretFiles },
	};
	if (!report.ready) report.reason = "auth";
	return report;
}

async function inspectRole(catalogs: Catalogs, role: ModelRole, selected: unknown): Promise<RoleReport> {
	if (selected && typeof selected === "object" && "profile" in selected)
		return inspectProfile(catalogs, role, String((selected as { profile: string }).profile));
	if (isLaunchRole(role)) return inspectThread(catalogs, role, selected as ThreadModel);
	return inspectReader(catalogs.conf, role, selected as ReaderModel);
}

/** Every configured role, in schema order. Parse failure is one unreadiness, never a thrown diagnostic. */
export async function inspectConfiguredRoles(conf: string): Promise<RoleReport[]> {
	let models: ReturnType<typeof parseModels>;
	try {
		models = parseModels(cfg(conf, "models"));
	} catch {
		return [
			{
				role: "models",
				fallbacks: [],
				ready: false,
				reason: "config",
				checks: { ...skipChecks(), catalog: "fail" },
			},
		];
	}
	const catalogs: Catalogs = { conf, byServer: new Map() };
	const roles: RoleReport[] = [];
	for (const role of MODEL_ROLES) {
		const selected = models[role];
		if (selected) roles.push(await inspectRole(catalogs, role, selected));
	}
	return roles;
}

function projectCatalog(server: string, catalog: Catalog): SafeCatalog {
	return {
		server,
		providers: catalog.providers.map((provider) => ({
			instanceId: provider.instanceId,
			...(provider.driver ? { driver: provider.driver } : {}),
			enabled: provider.enabled,
			installed: provider.installed,
			...(provider.availability ? { availability: provider.availability } : {}),
			...(provider.auth?.status ? { authStatus: provider.auth.status } : {}),
			models: provider.models.map((model) => ({
				slug: model.slug,
				options: (model.capabilities?.optionDescriptors ?? []).map((option) => ({
					id: option.id,
					type: option.type,
					values: (option.options ?? []).map((value) => value.id),
				})),
			})),
		})),
	};
}

/** Providers, models and option ids the named server offers. Extra catalog fields are dropped. */
export async function readSafeCatalog(conf: string, server: string): Promise<SafeCatalog> {
	return projectCatalog(server, await catalogOf({ conf, byServer: new Map() }, server));
}
