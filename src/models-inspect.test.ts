import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { modelServer } from "./testing/model-server.ts";

const servers: ReturnType<typeof modelServer>[] = [];
const desks = new WeakMap<ReturnType<typeof modelServer>, { home: string; db: string }>();
afterEach(() => {
	for (const s of servers.splice(0)) s.close();
});
function installDesk(s: ReturnType<typeof modelServer>, hooked: boolean) {
	const home = `${s.conf}/hook-home`;
	const root = `${s.conf}/desk-root`;
	mkdirSync(`${home}/.claude`, { recursive: true });
	mkdirSync(`${root}/.claude`, { recursive: true });
	if (hooked) {
		const repo = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
		writeFileSync(
			`${root}/.claude/settings.json`,
			JSON.stringify({
				hooks: {
					PreToolUse: [
						{ matcher: "*", hooks: [{ type: "command", command: `bun ${repo}/src/desk-allowlist.ts hook` }] },
					],
				},
			}),
		);
	}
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
function setup(hooked = true) {
	const s = modelServer();
	servers.push(s);
	desks.set(s, installDesk(s, hooked));
	return s;
}

async function runModels(s: ReturnType<typeof modelServer>, args: string[]) {
	const desk = desks.get(s)!;
	const child = Bun.spawn(["bun", new URL("./models.ts", import.meta.url).pathname, ...args], {
		env: { ...process.env, CHAMBERLAIN_CONF: s.conf, HOME: desk.home, CHAMBERLAIN_T3_STATE_DB: desk.db },
		stdout: "pipe",
		stderr: "pipe",
	});
	const stdout = await new Response(child.stdout).text();
	const stderr = await new Response(child.stderr).text();
	return { code: await child.exited, stdout, stderr };
}

function leaks(text: string, origin: string) {
	expect(text).not.toContain("test-only");
	expect(text).not.toContain(origin);
	expect(text).not.toContain("http://");
	expect(text).not.toContain("https://");
	expect(text).not.toContain("fixture-account");
	expect(text).not.toContain("operator@example.test");
}

function dispatched(s: ReturnType<typeof modelServer>) {
	return s.requests.filter(
		(r) =>
			r.tag === "orchestration.dispatchCommand" ||
			r.payload?.type === "thread.model-selection.set" ||
			r.payload?.type === "message.dispatch",
	);
}

function save(s: ReturnType<typeof modelServer>, over: object) {
	writeFileSync(`${s.conf}/config.json`, JSON.stringify({ ...s.config, ...over }), { mode: 0o600 });
}

test("status, doctor and catalog print a whitelist and never dispatch or mutate a thread", async () => {
	const s = setup();
	const origin = s.config.servers[0]!.origin;
	const before = s.selection();
	for (const args of [["status"], ["doctor"], ["catalog", "test"]] as const) {
		const result = await runModels(s, [...args]);
		expect(result.code).toBe(0);
		expect(result.stderr).toBe("");
		leaks(result.stdout, origin);
		leaks(result.stderr, origin);
	}
	expect(s.sent()).toBe("");
	expect(s.posts).toEqual([]);
	expect(dispatched(s)).toEqual([]);
	expect(s.selection()).toEqual(before);
	expect(
		s.requests.every((r) => r.tag === "subscribeServerConfig" || r.tag === "orchestration.getThreadProjection"),
	).toBe(true);
});

test("status names each configured role, its provider, model, fallbacks and typed unreadiness", async () => {
	const s = setup();
	save(s, {
		models: {
			...s.config.models,
			steward: { ...s.config.models.steward, fallbacks: [{ instanceId: "backup", model: "backup-model" }] },
		},
	});
	s.state.unauthenticated = true;
	const result = await runModels(s, ["status"]);
	expect(result.code).toBe(0);
	const body = JSON.parse(result.stdout) as {
		roles: { role: string; provider?: string; model?: string; fallbacks: unknown[]; ready: boolean; reason?: string }[];
	};
	expect(body.roles.map((row) => row.role)).toEqual(["steward", "decisions", "desk"]);
	expect(body.roles[0]).toMatchObject({
		role: "steward",
		provider: "other-provider",
		model: "chosen-model",
		fallbacks: [{ instanceId: "backup", model: "backup-model" }],
		ready: false,
		reason: "auth",
	});
	leaks(result.stdout, s.config.servers[0]!.origin);
});

test("doctor reports every configured role before exiting 1 when one cannot run", async () => {
	const s = setup();
	s.state.driver = "other-driver";
	const result = await runModels(s, ["doctor"]);
	expect(result.code).toBe(1);
	const body = JSON.parse(result.stdout) as {
		roles: { role: string; ready: boolean; reason?: string; checks: Record<string, string> }[];
	};
	expect(body.roles.map((row) => row.role)).toEqual(["steward", "decisions", "desk"]);
	expect(body.roles.find((row) => row.role === "steward")?.ready).toBe(true);
	expect(body.roles.find((row) => row.role === "desk")).toMatchObject({
		ready: false,
		reason: "unsupported",
		checks: { deskPolicy: "fail" },
	});
	expect(s.sent()).toBe("");
	leaks(result.stdout, s.config.servers[0]!.origin);
});

test("doctor fails a secret file whose mode is not 0600 without printing the token", async () => {
	const s = setup();
	chmodSync(`${s.conf}/secrets/test-token`, 0o644);
	const result = await runModels(s, ["doctor"]);
	expect(result.code).toBe(1);
	const body = JSON.parse(result.stdout) as { roles: { ready: boolean; checks: { secretFiles: string } }[] };
	expect(body.roles.every((row) => !row.ready && row.checks.secretFiles === "fail")).toBe(true);
	leaks(`${result.stdout}${result.stderr}`, s.config.servers[0]!.origin);
});

test("catalog lists providers, models and options and drops account fields", async () => {
	const s = setup();
	const result = await runModels(s, ["catalog", "test"]);
	expect(result.code).toBe(0);
	const body = JSON.parse(result.stdout) as {
		server: string;
		providers: { instanceId: string; models: { slug: string; options: { id: string }[] }[] }[];
	};
	expect(body.server).toBe("test");
	expect(body.providers.map((p) => p.instanceId).sort()).toEqual(["backup", "other-provider"]);
	expect(body.providers.find((p) => p.instanceId === "other-provider")?.models[0]).toMatchObject({
		slug: "chosen-model",
		options: [{ id: "reasoningEffort" }],
	});
	expect(result.stdout).not.toContain("accountName");
	leaks(result.stdout, s.config.servers[0]!.origin);
});

test("secret or URL strings in authStatus, an option value, and an RPC failure stay off stdout and stderr", async () => {
	const s = setup();
	s.state.authStatus = "https://token.test-only.example/secret";
	s.state.optionValue = "https://option.test-only.example/secret";
	const catalog = await runModels(s, ["catalog", "test"]);
	leaks(`${catalog.stdout}${catalog.stderr}`, s.config.servers[0]!.origin);
	expect(catalog.stdout).toContain("[redacted]");
	s.state.catalogCause = "rpc failed for test-only at https://rpc.test-only.example/secret";
	const failed = await runModels(s, ["catalog", "test"]);
	expect(failed.code).toBe(1);
	expect(failed.stdout).toBe("");
	leaks(`${failed.stdout}${failed.stderr}`, s.config.servers[0]!.origin);
});

test("a builder profile with a blocked first candidate and an eligible second candidate is ready", async () => {
	const s = setup();
	save(s, {
		models: { ...s.config.models, worker: { profile: "build" } },
		builderProfiles: {
			build: {
				hosts: [
					{
						server: "test",
						candidates: [
							{ instanceId: "other-provider", model: "missing-model" },
							{ instanceId: "other-provider", model: "chosen-model", options: { reasoningEffort: "high" } },
						],
					},
				],
			},
		},
	});
	const result = await runModels(s, ["doctor"]);
	expect(result.code).toBe(0);
	const body = JSON.parse(result.stdout) as { roles: { role: string; ready: boolean }[] };
	expect(body.roles.find((row) => row.role === "worker")).toMatchObject({ ready: true });
});

test("a missing reader command and an empty mode-0600 key file each exit 1", async () => {
	const missing = setup();
	save(missing, {
		models: {
			...missing.config.models,
			classifier: { adapter: "claude-cli", model: "reader", command: "chamberlain-missing-reader", timeoutMs: 1000 },
		},
	});
	expect((await runModels(missing, ["doctor"])).code).toBe(1);
	const empty = setup();
	writeFileSync(`${empty.conf}/secrets/reader-key`, "  \n", { mode: 0o600 });
	save(empty, {
		models: {
			...empty.config.models,
			classifier: {
				adapter: "openai-chat",
				model: "reader",
				endpoint: "https://reader.example.test",
				keyFile: "reader-key",
				timeoutMs: 1000,
			},
		},
	});
	const result = await runModels(empty, ["doctor"]);
	expect(result.code).toBe(1);
	const body = JSON.parse(result.stdout) as { roles: { role: string; ready: boolean; reason?: string }[] };
	expect(body.roles.find((row) => row.role === "classifier")).toMatchObject({ ready: false, reason: "auth" });
});

test("a signed-out provider shows options and quota as skip", async () => {
	const s = setup();
	s.state.unauthenticated = true;
	const result = await runModels(s, ["doctor"]);
	const body = JSON.parse(result.stdout) as { roles: { role: string; checks: Record<string, string> }[] };
	expect(body.roles.find((row) => row.role === "steward")?.checks).toMatchObject({
		signIn: "fail",
		options: "skip",
		quota: "skip",
	});
});

test("one malformed role still lists all valid configured roles", async () => {
	const s = setup();
	save(s, { models: { ...s.config.models, steward: { adapter: "t3", server: "test" } } });
	const result = await runModels(s, ["status"]);
	const body = JSON.parse(result.stdout) as { roles: { role: string; ready: boolean; reason?: string }[] };
	expect(body.roles.map((row) => row.role)).toEqual(["steward", "decisions", "desk"]);
	expect(body.roles.find((row) => row.role === "steward")).toMatchObject({ ready: false, reason: "config" });
	expect(body.roles.find((row) => row.role === "decisions")?.ready).toBe(true);
});

test("an unknown server reports config", async () => {
	const s = setup();
	save(s, { models: { ...s.config.models, steward: { ...s.config.models.steward, server: "missing" } } });
	const result = await runModels(s, ["doctor"]);
	const body = JSON.parse(result.stdout) as { roles: { role: string; reason?: string }[] };
	expect(body.roles.find((row) => row.role === "steward")).toMatchObject({ reason: "config" });
});

test("an unhooked Alert Desk thread reports policy", async () => {
	const s = setup(false);
	const result = await runModels(s, ["doctor"]);
	expect(result.code).toBe(1);
	const body = JSON.parse(result.stdout) as { roles: { role: string; ready: boolean; reason?: string }[] };
	expect(body.roles.find((row) => row.role === "desk")).toMatchObject({ ready: false, reason: "policy" });
});
