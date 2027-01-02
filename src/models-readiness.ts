/** Read-only role readiness for `models status` and `models doctor`. Never dispatches or mutates a thread. */
import { adapterNameFor, findEntry } from "./adapters/index.ts";
import type { ThreadModelTools } from "./core/adapter/adapter-models.ts";
import { readSecret } from "./core/config/layout.ts";
import { readConfigJson } from "./core/config/layout-read.ts";
import { isObject, parseConfigEnvelope, parseConfigRemainder } from "./core/config/layout-schema.ts";
import { parseBuilderProfiles } from "./core/llm/builder-routing.ts";
import {
	configRow,
	doneReport,
	failReport,
	type HostVerdict,
	type Inspection,
	type RoleReport,
	type SafeCatalog,
	safeReport,
	section,
	skipChecks,
} from "./core/llm/model-report.ts";
import {
	isLaunchRole,
	MODEL_ROLES,
	type ModelRole,
	type ModelSelections,
	parseModels,
	type ReaderModel,
	type ThreadModel,
} from "./core/llm/selection.ts";

export type { Check, CheckName, RoleReport, SafeCatalog } from "./core/llm/model-report.ts";

/** The thread-model tools of the adapter serving `server`, or why there are none. */
export function threadModelsFor(conf: string, server: string, doc?: Inspection["doc"]) {
	const adapter = adapterNameFor(conf, server, doc);
	if (adapter === undefined) return { missing: `config.json lists no server "${server}"`, reason: "config" as const };
	const tools: ThreadModelTools | undefined = findEntry(adapter)?.threadModels;
	return (
		tools ?? {
			missing: `server "${server}" uses the ${adapter} adapter, which has no thread models`,
			reason: "unsupported" as const,
		}
	);
}

async function inspectProfile(inspection: Inspection, role: string, profileName: string): Promise<RoleReport> {
	const report: RoleReport = { role, profile: profileName, fallbacks: [], ready: false, checks: skipChecks() };
	const profile = parseBuilderProfiles(section(inspection.doc, "builderProfiles")).get(profileName);
	if (!profile) return failReport(report, "config", { catalog: "fail" });
	let failed: Extract<HostVerdict, { ready: false }> = { ready: false, reason: "config", checks: { catalog: "fail" } };
	for (const host of profile.hosts) {
		const tools = threadModelsFor(inspection.conf, host.server, inspection.doc);
		if ("missing" in tools) {
			failed = { ready: false, reason: tools.reason, checks: { catalog: "fail" } };
			continue;
		}
		const v = await tools.inspectHost(inspection, host.server, host.candidates);
		if (v.ready) return doneReport(report, v);
		failed = v;
	}
	return failReport(report, failed.reason, failed.checks);
}

async function inspectThread(inspection: Inspection, role: string, model: ThreadModel): Promise<RoleReport> {
	const tools = threadModelsFor(inspection.conf, model.server, inspection.doc);
	if (!("missing" in tools)) return tools.inspectRole(inspection, role, model);
	const report: RoleReport = {
		role,
		adapter: model.adapter,
		provider: model.instanceId,
		model: model.model,
		fallbacks: [],
		ready: false,
		checks: skipChecks(),
	};
	return failReport(report, tools.reason, { catalog: "fail" });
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
		return failReport(report, "config", { catalog: "fail" });
	if (!model.keyFile) return report;
	try {
		if (readSecret(conf, model.keyFile)?.trim()) return { ...report, checks: { ...report.checks, secretFiles: "ok" } };
	} catch {}
	return failReport(report, "auth", { secretFiles: "fail" });
}

async function inspectRole(inspection: Inspection, role: ModelRole, selected: unknown): Promise<RoleReport> {
	if (selected && typeof selected === "object" && "profile" in selected)
		return inspectProfile(inspection, role, String((selected as { profile: string }).profile));
	if (isLaunchRole(role)) return inspectThread(inspection, role, selected as ThreadModel);
	return inspectReader(inspection.conf, role, selected as ReaderModel);
}

async function inspectRoles(conf: string, doc: Record<string, unknown>): Promise<RoleReport[]> {
	const raw = section(doc, "models");
	if (raw === undefined || raw === null) {
		parseConfigRemainder(doc, {});
		return [];
	}
	const inspection: Inspection = { conf, doc, cache: new Map() };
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
				roles.push(await inspectRole(inspection, role, selected));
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
export async function readSafeCatalog(tools: ThreadModelTools, conf: string, server: string): Promise<SafeCatalog> {
	return tools.catalog({ conf, doc: undefined, cache: new Map() }, server);
}
