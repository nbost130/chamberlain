/** Read-only role readiness for `models status` and `models doctor`. Never dispatches or mutates a thread. */
import { deskProjectHook } from "./adapters/t3/desk-record.ts";
import { resolveThreadModel, threadModelIssue } from "./adapters/t3/model.ts";
import type { Catalog } from "./adapters/t3/model-catalog.ts";
import { ModelPreparationError, preflightFailure } from "./adapters/t3/model-preflight.ts";
import { t3StateDbPath } from "./adapters/t3/settings.ts";
import { readSecret } from "./core/config/layout.ts";
import { readConfigJson } from "./core/config/layout-read.ts";
import { isObject, parseConfigEnvelope, parseConfigRemainder } from "./core/config/layout-schema.ts";
import type { PrepareReason } from "./core/delivery/preflight.ts";
import { parseBuilderProfiles } from "./core/llm/builder-routing.ts";
import {
	isLaunchRole,
	MODEL_ROLES,
	type ModelRole,
	type ModelSelections,
	parseModels,
	type ReaderModel,
	type ThreadModel,
} from "./core/llm/selection.ts";
import {
	configRow,
	projectCatalog,
	type RoleReport,
	type SafeCatalog,
	safeReport,
	skipChecks,
} from "./models-output.ts";
import {
	type Catalogs,
	catalogOf,
	hostReadGrant,
	isThreadKey,
	pinnedThread,
	probe,
	section,
	threadProjectId,
} from "./models-probe.ts";

export type { Check, CheckName, RoleReport, SafeCatalog } from "./models-output.ts";

type Verdict = { ready: boolean; reason?: PrepareReason; checks: RoleReport["checks"] };

function fail(report: RoleReport, reason: PrepareReason, patch: Partial<RoleReport["checks"]>): RoleReport {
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

function readyChecks(candidate: ThreadModel, catalog: Catalog): RoleReport["checks"] {
	const checks = skipChecks();
	const provider = catalog.providers.find((p) => p.instanceId === candidate.instanceId);
	checks.catalog = checks.signIn = checks.options = "ok";
	checks.quota = provider?.usageLimits && !provider.usageLimits.unavailable ? "ok" : "skip";
	return checks;
}

function issueChecks(status: string | undefined, reason: PrepareReason, desk: boolean): RoleReport["checks"] {
	const checks = skipChecks();
	if (status === "quota-exhausted" || reason === "quota") {
		checks.catalog = checks.signIn = checks.options = "ok";
		checks.quota = "fail";
	} else if (status === "unsupported-option") {
		checks.catalog = checks.signIn = "ok";
		checks.options = "fail";
	} else if (reason === "auth") {
		checks.catalog = "ok";
		checks.signIn = "fail";
	} else if (desk && reason === "unsupported") {
		checks.catalog = checks.signIn = "ok";
		checks.deskPolicy = "fail";
	} else checks.catalog = "fail";
	return checks;
}

function verdict(candidate: ThreadModel, catalog: Catalog, desk: boolean): Verdict {
	const issue = threadModelIssue(candidate, catalog, desk);
	if (!issue) return { ready: true, checks: readyChecks(candidate, catalog) };
	return { ready: false, reason: issue.reason, checks: issueChecks(issue.status, issue.reason, desk) };
}

function failedVerdict(error: unknown, desk: boolean): Verdict {
	const reason = preflightFailure(error).reason;
	const status = error instanceof ModelPreparationError ? error.status : undefined;
	return { ready: false, reason, checks: issueChecks(status, reason, desk) };
}

function applyDeskHook(conf: string, catalogs: Catalogs, desk: boolean, v: Verdict): Verdict {
	if (!desk || v.checks.deskPolicy === "fail" || v.checks.signIn !== "ok") return v;
	const deskId = pinnedThread(conf, catalogs.doc, "desk");
	if (deskProjectHook(t3StateDbPath(), deskId) !== undefined)
		return { ...v, checks: { ...v.checks, deskPolicy: "ok" } };
	return { ready: false, reason: "policy", checks: { ...v.checks, deskPolicy: "fail" } };
}

async function inspectThread(catalogs: Catalogs, role: string, model: ThreadModel): Promise<RoleReport> {
	const report = threadReport(role, model);
	const desk = role === "desk";
	const alertDesk = section(catalogs.doc, "alertDesk");
	if (desk && isObject(alertDesk) && alertDesk.gatherer) return fail(report, "unsupported", { deskPolicy: "fail" });
	let threadId: string | undefined;
	if (isThreadKey(role)) {
		threadId = pinnedThread(catalogs.conf, catalogs.doc, role);
		if (!threadId) return fail(report, "config", { catalog: "fail" });
	}
	const probed = await probe(catalogs, model.server);
	if (!("catalog" in probed)) return fail(report, probed.reason, probed.checks);
	let projectId: string | undefined;
	if (threadId) {
		try {
			projectId = await threadProjectId(catalogs, model.server, threadId);
		} catch (error) {
			return fail(report, preflightFailure(error).reason, { secretFiles: "ok", catalog: "fail" });
		}
	}
	try {
		const selected = resolveThreadModel(model, probed.catalog, desk, projectId);
		const ready = { ready: true as const, checks: readyChecks(selected, probed.catalog) };
		const v = applyDeskHook(catalogs.conf, catalogs, desk, ready);
		return done(report, { ...v, checks: { ...v.checks, secretFiles: "ok" } });
	} catch (error) {
		const v = applyDeskHook(catalogs.conf, catalogs, desk, failedVerdict(error, desk));
		return done(report, { ...v, checks: { ...v.checks, secretFiles: "ok" } });
	}
}

async function inspectProfile(catalogs: Catalogs, role: string, profileName: string): Promise<RoleReport> {
	const report: RoleReport = { role, profile: profileName, fallbacks: [], ready: false, checks: skipChecks() };
	const profile = parseBuilderProfiles(section(catalogs.doc, "builderProfiles")).get(profileName);
	if (!profile) return fail(report, "config", { catalog: "fail" });
	let failed: { reason: PrepareReason; checks: Partial<RoleReport["checks"]> } = {
		reason: "config",
		checks: { catalog: "fail" },
	};
	for (const host of profile.hosts) {
		const probed = await probe(catalogs, host.server);
		if (!("catalog" in probed)) {
			failed = probed;
			continue;
		}
		if (!hostReadGrant(catalogs.conf, catalogs.doc, host.server)) {
			failed = { reason: "auth", checks: { secretFiles: "fail" } };
			continue;
		}
		for (const candidate of host.candidates) {
			const selected = { ...candidate, adapter: "t3" as const, server: host.server };
			const v = verdict(selected, probed.catalog, false);
			if (v.ready) return done(report, { ...v, checks: { ...v.checks, secretFiles: "ok" } });
			failed = { reason: v.reason ?? "config", checks: { ...v.checks, secretFiles: "ok" } };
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

async function inspectRoles(conf: string, doc: Record<string, unknown>): Promise<RoleReport[]> {
	const raw = section(doc, "models");
	if (raw === undefined || raw === null) {
		parseConfigRemainder(doc, {});
		return [];
	}
	const catalogs: Catalogs = { conf, doc, byServer: new Map() };
	const roles: RoleReport[] = [];
	const parsed: ModelSelections = {};
	if (!isObject(raw) || Object.keys(raw).some((key) => !(MODEL_ROLES as readonly string[]).includes(key)))
		roles.push(configRow("models"));
	if (!isObject(raw)) {
		parseConfigRemainder(doc, parsed);
		return roles;
	}
	for (const role of MODEL_ROLES) {
		if (!Object.hasOwn(raw, role) || raw[role] === null) continue;
		try {
			const selected = parseModels({ [role]: raw[role] })[role];
			if (selected) {
				parsed[role] = selected as never;
				roles.push(await inspectRole(catalogs, role, selected));
			}
		} catch {
			roles.push(configRow(role));
		}
	}
	parseConfigRemainder(doc, parsed);
	return roles;
}

/** Every configured role, in schema order. Parse failure is one unreadiness, never a thrown diagnostic. */
export async function inspectConfiguredRoles(conf: string): Promise<RoleReport[]> {
	try {
		const raw = readConfigJson(conf);
		if (raw === undefined) return [];
		return (await inspectRoles(conf, parseConfigEnvelope(raw))).map(safeReport);
	} catch {
		return [configRow("models")];
	}
}

/** Providers, models and option ids the named server offers. Extra catalog fields are dropped. */
export async function readSafeCatalog(conf: string, server: string): Promise<SafeCatalog> {
	return projectCatalog(server, await catalogOf({ conf, doc: undefined, byServer: new Map() }, server));
}
