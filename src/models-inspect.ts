/** CLI printers for the read-only `models status`, `models doctor` and `models catalog` commands. */
import { inspectConfiguredRoles, readSafeCatalog, threadModelsFor } from "./models-readiness.ts";

/** Print each configured role's selection and readiness. Exit 0 even when a role is not ready. */
export async function printModelsStatus(conf: string): Promise<number> {
	const roles = (await inspectConfiguredRoles(conf)).map(({ checks: _checks, ...row }) => row);
	console.log(JSON.stringify({ roles }, null, 2));
	return 0;
}

/** Print every configured role's checks, then exit 1 when any configured role cannot run. */
export async function printModelsDoctor(conf: string): Promise<number> {
	const roles = await inspectConfiguredRoles(conf);
	console.log(JSON.stringify({ roles }, null, 2));
	return roles.some((role) => !role.ready) ? 1 : 0;
}

/** Print the named server's providers, models and options. */
export async function printModelsCatalog(conf: string, server: string): Promise<number> {
	const tools = threadModelsFor(conf, server);
	if ("missing" in tools) {
		console.error(`models catalog: ${tools.missing}`);
		return 1;
	}
	try {
		console.log(JSON.stringify(await readSafeCatalog(tools, conf, server), null, 2));
		return 0;
	} catch (error) {
		console.error(tools.failure(error).detail);
		return 1;
	}
}
