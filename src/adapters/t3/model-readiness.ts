/** Read-only readiness of T3 thread models, for `models status` and `models doctor`. Never dispatches or mutates a thread. */

import { isObject } from "../../core/config/layout-schema.ts";
import type { PrepareReason } from "../../core/delivery/preflight.ts";
import type { BuilderCandidate } from "../../core/llm/builder-routing.ts";
import {
	doneReport,
	failReport,
	type HostVerdict,
	type Inspection,
	isThreadKey,
	pinnedThread,
	type RoleReport,
	section,
	skipChecks,
	type Verdict,
} from "../../core/llm/model-report.ts";
import type { ThreadModel } from "../../core/llm/selection.ts";
import { deskProjectHook } from "./desk-record.ts";
import { resolveThreadModel, threadModelIssue } from "./model.ts";
import type { Catalog } from "./model-catalog.ts";
import { ModelPreparationError, preflightFailure } from "./model-preflight.ts";
import { hostReadGrant, probe, threadProjectId } from "./model-probe.ts";
import { t3StateDbPath } from "./settings.ts";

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

function applyDeskHook(conf: string, catalogs: Inspection, desk: boolean, v: Verdict): Verdict {
	if (!desk || v.checks.deskPolicy === "fail" || v.checks.signIn !== "ok") return v;
	const deskId = pinnedThread(conf, catalogs.doc, "desk");
	if (deskProjectHook(t3StateDbPath(), deskId) !== undefined)
		return { ...v, checks: { ...v.checks, deskPolicy: "ok" } };
	return { ready: false, reason: "policy", checks: { ...v.checks, deskPolicy: "fail" } };
}

export async function inspectThread(catalogs: Inspection, role: string, model: ThreadModel): Promise<RoleReport> {
	const report = threadReport(role, model);
	const desk = role === "desk";
	const alertDesk = section(catalogs.doc, "alertDesk");
	if (desk && isObject(alertDesk) && alertDesk.gatherer)
		return failReport(report, "unsupported", { deskPolicy: "fail" });
	let threadId: string | undefined;
	if (isThreadKey(role)) {
		threadId = pinnedThread(catalogs.conf, catalogs.doc, role);
		if (!threadId) return failReport(report, "config", { catalog: "fail" });
	}
	const probed = await probe(catalogs, model.server);
	if (!("catalog" in probed)) return failReport(report, probed.reason, probed.checks);
	let projectId: string | undefined;
	if (threadId) {
		try {
			projectId = await threadProjectId(catalogs, model.server, threadId);
		} catch (error) {
			return failReport(report, preflightFailure(error).reason, { secretFiles: "ok", catalog: "fail" });
		}
	}
	try {
		const selected = resolveThreadModel(model, probed.catalog, desk, projectId);
		const ready = { ready: true as const, checks: readyChecks(selected, probed.catalog) };
		const v = applyDeskHook(catalogs.conf, catalogs, desk, ready);
		return doneReport(report, { ...v, checks: { ...v.checks, secretFiles: "ok" } });
	} catch (error) {
		const v = applyDeskHook(catalogs.conf, catalogs, desk, failedVerdict(error, desk));
		return doneReport(report, { ...v, checks: { ...v.checks, secretFiles: "ok" } });
	}
}

/** One builder-profile host: its catalog, its read grant, then each candidate in order. */
export async function inspectHost(
	catalogs: Inspection,
	server: string,
	candidates: readonly BuilderCandidate[],
): Promise<HostVerdict> {
	const probed = await probe(catalogs, server);
	if (!("catalog" in probed)) return { ready: false, ...probed };
	if (!hostReadGrant(catalogs.conf, catalogs.doc, server))
		return { ready: false, reason: "auth", checks: { secretFiles: "fail" } };
	let failed: HostVerdict = { ready: false, reason: "config", checks: { catalog: "fail" } };
	for (const candidate of candidates) {
		const selected = { ...candidate, adapter: "t3" as const, server };
		const v = verdict(selected, probed.catalog, false);
		if (v.ready) return { ready: true, checks: { ...v.checks, secretFiles: "ok" } };
		failed = { ready: false, reason: v.reason ?? "config", checks: { ...v.checks, secretFiles: "ok" } };
	}
	return failed;
}
