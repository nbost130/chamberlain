import { afterEach, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { modelServer } from "./testing/model-server.ts";

const servers: ReturnType<typeof modelServer>[] = [];
afterEach(() => {
	for (const s of servers.splice(0)) s.close();
});
function setup() {
	const s = modelServer();
	servers.push(s);
	return s;
}

async function runModels(conf: string, args: string[]) {
	const child = Bun.spawn(["bun", new URL("./models.ts", import.meta.url).pathname, ...args], {
		env: { ...process.env, CHAMBERLAIN_CONF: conf },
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

test("status, doctor and catalog print a whitelist and never dispatch or mutate a thread", async () => {
	const s = setup();
	const origin = s.config.servers[0]!.origin;
	const before = s.selection();
	for (const args of [["status"], ["doctor"], ["catalog", "test"]] as const) {
		const result = await runModels(s.conf, [...args]);
		expect(result.code).toBe(0);
		expect(result.stderr).toBe("");
		leaks(result.stdout, origin);
		leaks(result.stderr, origin);
	}
	expect(s.sent()).toBe("");
	expect(s.posts).toEqual([]);
	expect(dispatched(s)).toEqual([]);
	expect(s.selection()).toEqual(before);
	expect(s.requests.every((r) => r.tag === "subscribeServerConfig")).toBe(true);
});

test("status names each configured role, its provider, model, fallbacks and typed unreadiness", async () => {
	const s = setup();
	writeFileSync(
		`${s.conf}/config.json`,
		JSON.stringify({
			...s.config,
			models: {
				...s.config.models,
				steward: {
					...s.config.models.steward,
					fallbacks: [{ instanceId: "backup", model: "backup-model" }],
				},
			},
		}),
		{ mode: 0o600 },
	);
	s.state.unauthenticated = true;
	const result = await runModels(s.conf, ["status"]);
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
	const result = await runModels(s.conf, ["doctor"]);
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
	const result = await runModels(s.conf, ["doctor"]);
	expect(result.code).toBe(1);
	const body = JSON.parse(result.stdout) as { roles: { ready: boolean; checks: { secretFiles: string } }[] };
	expect(body.roles.every((row) => !row.ready && row.checks.secretFiles === "fail")).toBe(true);
	leaks(`${result.stdout}${result.stderr}`, s.config.servers[0]!.origin);
});

test("catalog lists providers, models and options and drops account fields", async () => {
	const s = setup();
	const result = await runModels(s.conf, ["catalog", "test"]);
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
