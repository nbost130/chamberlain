/** One-time adoption of the pinned threads' existing selections; config.json owns them thereafter. */

import { parseArgs } from "node:util";
import { loadServers } from "./adapters/index.ts";
import { type BuilderPlan, planBuilder, reservedPlan } from "./builder-selection.ts";
import { CONF, STATE } from "./core/config/config.ts";
import { importThreadModels, migrateLayout } from "./core/config/config-migrate.ts";
import { thread } from "./core/config/layout.ts";
import { readConfigFile } from "./core/config/layout-read.ts";
import { THREADS } from "./core/config/layout-schema.ts";
import { homeServer } from "./core/config/servers.ts";
import { BuilderReservations } from "./core/llm/builder-reservations.ts";
import { parseBuilderProfiles } from "./core/llm/builder-routing.ts";
import {
	isLaunchRole,
	LAUNCH_ROLES,
	type LaunchRole,
	type ModelSelections,
	parseModels,
} from "./core/llm/selection.ts";
import { printModelsCatalog, printModelsDoctor, printModelsStatus } from "./models-inspect.ts";
import { threadModelsFor } from "./models-readiness.ts";

/** The server's thread-model tools, or a refusal that says which adapter it uses. */
function requireThreadModels(conf: string, server: string, command: string) {
	const tools = threadModelsFor(conf, server);
	if ("missing" in tools) throw Error(`${command}: ${tools.missing}`);
	return tools;
}

/** The server a role's selection names; undefined when none does, so the home server is asked. */
function roleServer(conf: string, role: LaunchRole): string | undefined {
	let models: ModelSelections = {};
	try {
		models = parseModels(readConfigFile(conf)?.models);
	} catch {
		// EMPTY_CATCH_OK: the backend reads the same section and reports what is wrong with it.
	}
	const selected = models[role];
	return selected && "server" in selected ? selected.server : undefined;
}

function launchFor(conf: string, role: LaunchRole) {
	const server = roleServer(conf, role) ?? homeServer(loadServers(conf)).name;
	return requireThreadModels(conf, server, "models selection").launchSelection(conf, role);
}

export async function adoptThreadModels(conf: string, server: string, dryRun = false): Promise<string[]> {
	const current = readConfigFile(conf)?.models;
	if (current === null) return [];
	const tools = requireThreadModels(conf, server, "models import");
	const wanted = THREADS.flatMap((role) => {
		if (current && Object.hasOwn(current, role)) return [];
		const threadId = thread(conf, role);
		return threadId ? [{ role, threadId }] : [];
	});
	const found = await tools.readSelections(conf, server, wanted);
	const migration = migrateLayout(conf, { dryRun });
	if (migration.skipped || migration.plan.problems.length)
		throw Error("configuration migration needs attention; no thread models imported");
	return dryRun ? Object.keys(found) : importThreadModels(conf, found);
}

function builderFlags(args: string[]) {
	const { values } = parseArgs({
		args,
		options: {
			"t3-environment": { type: "string", multiple: true },
			project: { type: "string" },
			"request-id": { type: "string" },
			explain: { type: "boolean" },
		},
	});
	const project = values.project?.trim();
	const requestId = values["request-id"]?.trim();
	if (values["request-id"] !== undefined && (!requestId || requestId.length > 256))
		throw Error("--request-id must contain 1 to 256 characters");
	if (values.explain && requestId) throw Error("use --explain for preview or --request-id for launch");
	if (requestId && !project) throw Error("a builder request needs --project");
	return { project, requestId, explain: values.explain, t3Environments: values["t3-environment"] };
}

async function selection(role: LaunchRole, args: string[]) {
	if (role !== "worker" && role !== "butler") {
		if (args.length) throw Error("builder placement flags require worker or butler");
		return launchFor(CONF, role);
	}
	const { project, requestId, explain, t3Environments } = builderFlags(args);
	const binding = JSON.stringify([role, project]);
	const reservations = new BuilderReservations<BuilderPlan>(STATE);
	const existing = requestId && reservations.get(requestId, binding);
	if (existing && existing.status !== "released") return reservedPlan(existing, false, t3Environments);
	const config = readConfigFile(CONF);
	const models = parseModels(config?.models);
	const selected = models[role];
	if (!selected || !("profile" in selected)) {
		const plan = await launchFor(CONF, role);
		if (t3Environments?.includes(plan.launch.environmentId as string) === false)
			throw Error(`models.${role}: pinned environment is outside the launch session’s eligible environments`);
		return plan;
	}
	if (!project || !(requestId || explain))
		throw Error("builder profile requires --project <project> and either --request-id <stable-id> or --explain");
	const profile = parseBuilderProfiles(config?.builderProfiles).get(selected.profile);
	if (!profile) throw Error("unknown builder profile");
	return planBuilder({ t3Environments, role, conf: CONF, profile, models, project, reservations, binding, requestId });
}

/** The claims still open, or one pending claim released by its request ID alone. */
function reservationsCommand(args: string[]) {
	const store = new BuilderReservations<BuilderPlan>(STATE);
	const rows = store.outstanding();
	const [verb, requestId] = args;
	if (!args.length) {
		const listed = rows.map(({ plan, scope: _scope, reservedAt, binding, ...row }) => {
			const [role, project] = JSON.parse(binding) as string[];
			const ageMinutes = reservedAt === undefined ? null : Math.floor((Date.now() - reservedAt) / 60_000);
			return { ...row, role, project, server: plan.server, ageMinutes };
		});
		console.log(JSON.stringify(listed, null, 2));
		return;
	}
	if (verb !== "release" || !requestId || args.length !== 2)
		throw Error("usage: models reservations [release <request-id>]");
	const row = rows.find((r) => r.requestId === requestId);
	if (!row) throw Error(`no outstanding builder reservation ${requestId}`);
	store.release(requestId, row.attemptId);
	console.log(`Released builder reservation ${requestId} on ${row.plan.server}`);
}

const USAGE = `usage: models import <configured-server> [--dry-run] | models selection <${LAUNCH_ROLES.join("|")}> [--project <project> --request-id <id>|--explain] | models confirm <request-id> <attempt-id> <thread-id> | models release <request-id> <attempt-id> | models reservations [release <request-id>] | models status | models doctor | models catalog <configured-server>`;

async function inspectCommand(action: string | undefined, server: string | undefined, extra: string[]) {
	if (action === "status" || action === "doctor") {
		if (server || extra.length) throw Error(USAGE);
		return action === "status" ? printModelsStatus(CONF) : printModelsDoctor(CONF);
	}
	if (action !== "catalog") return;
	if (!server || extra.length) throw Error(USAGE);
	return printModelsCatalog(CONF, server);
}

export async function main(argv = process.argv.slice(2)) {
	const [action, server, ...extra] = argv;
	const inspected = await inspectCommand(action, server, extra);
	if (inspected !== undefined) return inspected;
	if (action === "selection" && server && isLaunchRole(server)) {
		console.log(JSON.stringify(await selection(server, extra)));
		return;
	}
	if (action === "reservations") {
		reservationsCommand(argv.slice(1));
		return;
	}
	const [attemptId, threadId] = extra;
	if (action === "confirm" && server && attemptId && threadId && extra.length === 2) {
		new BuilderReservations(STATE).complete(server, attemptId, threadId);
		return;
	}
	if (action === "release" && server && attemptId && extra.length === 1) {
		new BuilderReservations(STATE).release(server, attemptId);
		return;
	}
	if (action !== "import" || !server || extra.some((v) => v !== "--dry-run")) throw Error(USAGE);
	const dryRun = extra.includes("--dry-run");
	console.log(
		`${dryRun ? "Would import" : "Imported"} existing thread selections into config.json: ${(await adoptThreadModels(CONF, server, dryRun)).join(", ") || "none (explicit choices preserved)"}`,
	);
}

if (import.meta.main) {
	const code = await main();
	if (typeof code === "number") process.exitCode = code;
}
