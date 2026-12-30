/** CLI printers for the read-only `models status`, `models doctor` and `models catalog` commands. */
import { PREPARE_REASONS, type PrepareReason } from "./core/delivery/preflight.ts";
import { inspectConfiguredRoles, type RoleReport, readSafeCatalog } from "./models-readiness.ts";

const typed = (reason: PrepareReason | undefined): PrepareReason | undefined =>
	reason && PREPARE_REASONS.includes(reason) ? reason : reason ? "unknown" : undefined;

function statusRow(report: RoleReport) {
	return {
		role: report.role,
		...(report.adapter ? { adapter: report.adapter } : {}),
		...(report.provider ? { provider: report.provider } : {}),
		...(report.model ? { model: report.model } : {}),
		...(report.profile ? { profile: report.profile } : {}),
		fallbacks: report.fallbacks,
		ready: report.ready,
		...(typed(report.reason) ? { reason: typed(report.reason) } : {}),
	};
}

function doctorRow(report: RoleReport) {
	return { ...statusRow(report), checks: report.checks };
}

/** Print each configured role's selection and readiness. Exit 0 even when a role is not ready. */
export async function printModelsStatus(conf: string): Promise<number> {
	console.log(JSON.stringify({ roles: (await inspectConfiguredRoles(conf)).map(statusRow) }, null, 2));
	return 0;
}

/** Print every configured role's checks, then exit 1 when any configured role cannot run. */
export async function printModelsDoctor(conf: string): Promise<number> {
	const roles = await inspectConfiguredRoles(conf);
	console.log(JSON.stringify({ roles: roles.map(doctorRow) }, null, 2));
	return roles.some((role) => !role.ready) ? 1 : 0;
}

/** Print the named server's providers, models and options. */
export async function printModelsCatalog(conf: string, server: string): Promise<number> {
	console.log(JSON.stringify(await readSafeCatalog(conf, server), null, 2));
	return 0;
}
