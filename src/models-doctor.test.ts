import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { configureThread } from "./adapters/t3/model.ts";
import { modelServer } from "./testing/model-server.ts";

const servers: ReturnType<typeof modelServer>[] = [];
const desks = new WeakMap<ReturnType<typeof modelServer>, { home: string; db: string }>();
afterEach(() => {
	for (const s of servers.splice(0)) s.close();
});
function installDesk(s: ReturnType<typeof modelServer>) {
	const home = `${s.conf}/hook-home`;
	const root = `${s.conf}/desk-root`;
	mkdirSync(`${home}/.claude`, { recursive: true });
	mkdirSync(`${root}/.claude`, { recursive: true });
	const repo = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
	writeFileSync(
		`${root}/.claude/settings.json`,
		JSON.stringify({
			hooks: {
				PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `bun ${repo}/src/desk-allowlist.ts hook` }] }],
			},
		}),
	);
	const db = `${s.conf}/t3.sqlite`;
	const sqlite = new Database(db);
	sqlite.run("create table orchestration_v2_projection_threads (thread_id text, payload_json text)");
	sqlite.run("create table projection_projects (project_id text, workspace_root text)");
	sqlite.run("insert into orchestration_v2_projection_threads values ('desk-id', ?)", [
		JSON.stringify({ projectId: "pr" }),
	]);
	sqlite.run("insert into projection_projects values ('pr', ?)", [root]);
	sqlite.close();
	return { home, db };
}
function setup() {
	const s = modelServer();
	servers.push(s);
	desks.set(s, installDesk(s));
	return s;
}
async function runModels(s: ReturnType<typeof modelServer>, args: string[]) {
	const desk = desks.get(s)!;
	const child = Bun.spawn(["bun", new URL("./models.ts", import.meta.url).pathname, ...args], {
		env: { ...process.env, CHAMBERLAIN_CONF: s.conf, HOME: desk.home, CHAMBERLAIN_T3_STATE_DB: desk.db },
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		code: await child.exited,
		stdout: await new Response(child.stdout).text(),
		stderr: await new Response(child.stderr).text(),
	};
}
function save(s: ReturnType<typeof modelServer>, over: object) {
	writeFileSync(`${s.conf}/config.json`, JSON.stringify({ ...s.config, ...over }), { mode: 0o600 });
}
function leaks(text: string) {
	expect(text).not.toContain("https://");
	expect(text).not.toContain("http://");
	expect(text).not.toContain("sk-live-");
	expect(text).not.toContain("ghp_");
	expect(text).not.toContain("fixture-account");
}

test("mixed-format config still uses a legacy web.json operate grant", async () => {
	const s = setup();
	const { web, ...rest } = s.config;
	writeFileSync(`${s.conf}/config.json`, JSON.stringify(rest), { mode: 0o600 });
	writeFileSync(`${s.conf}/web.json`, JSON.stringify(web), { mode: 0o600 });
	await configureThread(s.conf, "decisions");
	expect((await runModels(s, ["doctor"])).code).toBe(0);
});

test("model connection and doctor reject unrelated config errors and a newer schema", async () => {
	const unrelated = setup();
	save(unrelated, { unknownKey: true });
	await expect(configureThread(unrelated.conf, "decisions")).rejects.toThrow("model configuration is invalid");
	expect((await runModels(unrelated, ["doctor"])).code).toBe(1);
	const newer = setup();
	save(newer, {
		schemaVersion: 2,
		models: {
			...newer.config.models,
			classifier: { adapter: "claude-cli", model: "reader", command: "bun", timeoutMs: 1000 },
		},
	});
	const result = await runModels(newer, ["doctor"]);
	expect(result.code).toBe(1);
	const body = JSON.parse(result.stdout) as { roles: { role: string; ready: boolean }[] };
	expect(body.roles.some((row) => row.role === "classifier" && row.ready)).toBe(false);
});

test("doctor fails a Steward without a thread pin, a builder host without its read grant, and a project override", async () => {
	const unpinned = setup();
	save(unpinned, { threads: { decisions: "decisions-id", desk: "desk-id" } });
	const pin = await runModels(unpinned, ["doctor"]);
	expect(pin.code).toBe(1);
	expect(JSON.parse(pin.stdout).roles.find((row: { role: string }) => row.role === "steward")).toMatchObject({
		ready: false,
		reason: "config",
	});

	const builder = setup();
	save(builder, {
		servers: [{ ...builder.config.servers[0], tokenFile: "missing-read" }],
		models: { ...builder.config.models, worker: { profile: "build" } },
		builderProfiles: {
			build: { hosts: [{ server: "test", candidates: [{ instanceId: "other-provider", model: "chosen-model" }] }] },
		},
	});
	const grant = await runModels(builder, ["doctor"]);
	expect(grant.code).toBe(1);
	expect(JSON.parse(grant.stdout).roles.find((row: { role: string }) => row.role === "worker")).toMatchObject({
		ready: false,
		reason: "auth",
		checks: { secretFiles: "fail" },
	});

	const overridden = setup();
	overridden.state.builderOverrides = { project: { providerInstances: { "other-provider": { enabled: false } } } };
	const project = await runModels(overridden, ["doctor"]);
	expect(project.code).toBe(1);
	expect(JSON.parse(project.stdout).roles.find((row: { role: string }) => row.role === "steward")).toMatchObject({
		ready: false,
		reason: "config",
	});
});

test("status, doctor and catalog redact URL model names and credential-like identifiers", async () => {
	const s = setup();
	save(s, {
		models: {
			...s.config.models,
			steward: { ...s.config.models.steward, model: "https://model.test-only.example/secret" },
			decisions: { ...s.config.models.decisions, instanceId: "sk-live-not-a-provider" },
		},
	});
	const status = await runModels(s, ["status"]);
	leaks(status.stdout);
	expect(status.stdout).toContain("[redacted]");
	const doctor = await runModels(s, ["doctor"]);
	leaks(doctor.stdout);
	s.config.servers[0]!.name = "ghp_notaserver";
	s.config.models.steward.server = "ghp_notaserver";
	s.config.models.decisions.server = "ghp_notaserver";
	s.config.models.desk.server = "ghp_notaserver";
	s.save();
	const catalog = await runModels(s, ["catalog", "ghp_notaserver"]);
	expect(catalog.stdout).not.toContain("ghp_notaserver");
	expect(catalog.stdout).toContain("[redacted]");
});

test("doctor keeps checks that already ran when a desk hook or builder candidate fails", async () => {
	const desk = setup();
	writeFileSync(`${desk.conf}/desk-root/.claude/settings.json`, JSON.stringify({ hooks: {} }));
	const hooked = await runModels(desk, ["doctor"]);
	expect(JSON.parse(hooked.stdout).roles.find((row: { role: string }) => row.role === "desk")?.checks).toMatchObject({
		deskPolicy: "fail",
		options: "ok",
		quota: "ok",
	});

	const builder = setup();
	save(builder, {
		models: { ...builder.config.models, worker: { profile: "build" } },
		builderProfiles: {
			build: {
				hosts: [{ server: "test", candidates: [{ instanceId: "other-provider", model: "missing-model" }] }],
			},
		},
	});
	const failed = await runModels(builder, ["doctor"]);
	expect(JSON.parse(failed.stdout).roles.find((row: { role: string }) => row.role === "worker")?.checks).toMatchObject({
		secretFiles: "ok",
		catalog: "fail",
	});
});
