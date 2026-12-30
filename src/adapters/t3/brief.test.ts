import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { renderDeskPrompt } from "../../core/desk/alert-desk-prompt.ts";
import { stewardBrief } from "../../core/steward/brief.ts";
import { measure } from "../../core/steward/steward-health.ts";
import { healthTicker } from "../../core/steward/steward-health-ticker.ts";
import { assistant, degraded, row, session } from "../../testing/core-steward-health-fixtures.ts";
import { memStore } from "../../testing/store.ts";
import { provider, t3Db } from "../../testing/t3-context-fixture.ts";
import { isT3HandoffPrompt, t3Brief, t3DeskPrompt, t3HandoffInstruction } from "./brief.ts";
import { activeDriver } from "./context.ts";

const repo = "fixture";
const brief = {
	repo,
	state: "state",
	principal: "Ada",
	rights: "Rights",
	rulings: "Rulings",
	operatingRules: "",
	afk: undefined,
	environments: [{ name: "local" }],
	predecessor: undefined,
};
const desk = {
	principalName: "Ada",
	serverName: "local",
	allowlistHook: "chamberlain desk-allowlist hook",
	askCommand: "chamberlain ask",
	morning: { commands: [] },
};
const template = await Bun.file(new URL("../../../docs/alert-desk-prompt.md", import.meta.url)).text();

test("an adapter with no wording renders a neutral brief, operator hand-off question and Desk prompt", async () => {
	let context = "";
	const now = () => Date.now();
	await healthTicker({
		store: memStore(),
		collect: degraded(() => session, now),
		ask: async (question) => {
			if ("context" in question && typeof question.context === "string") context = question.context;
		},
	})();
	expect(context).toContain("Recommend the Steward hand-off procedure");
	const prompts = [
		stewardBrief({ ...brief, mode: "test" }),
		context,
		renderDeskPrompt(template, { ...desk, gatherer: "reader" }),
	];
	for (const prompt of prompts)
		expect(prompt).not.toMatch(
			/\b(?:T3|Claude|Codex|Bash|PreToolUse|AskUserQuestion)\b|t3_|\/(?:steward-handoff|steward-wake)\b|Agent tool|Read, Grep|subagent_type/,
		);
});

// Captured from the rendered prompts on origin/main before moving their wording into the adapter.
const bytes = (prompt: string) => new Bun.CryptoHasher("sha256").update(prompt).digest("hex");

test("T3 with its supported provider keeps the Steward and Desk prompt bytes", () => {
	const notes = t3Brief({ repo, driver: "claudeAgent" });
	expect(bytes(stewardBrief({ ...brief, notes, mode: "test" }))).toBe(
		"d4fd407cdf7fa3ea06f939f05a3bbe635becbe6b62277b5429ba1a75b2b862c6",
	);
	expect(bytes(stewardBrief({ ...brief, notes, mode: "live" }))).toBe(
		"85222fc0365984753c67b912eb4dc91f8bd3457fbc3842b94d016ca56c5aadbd",
	);
	expect(bytes(renderDeskPrompt(template, { ...desk, notes: t3DeskPrompt }))).toBe(
		"a043536cae9314fa4d9bbef4e0dcd879ec9bc61d151051432b454ac4fd019411",
	);
	expect(bytes(renderDeskPrompt(template, { ...desk, notes: t3DeskPrompt, gatherer: "reader" }))).toBe(
		"fe15da208a3a8d2fb037bf6c960fa39e9fef2ee8c25bc4703b1def1534b308b9",
	);
});

test("T3 uses the active provider's wording after a switch and when the provider is unknown", () => {
	const path = t3Db();
	try {
		using db = new Database(path);
		const driver = () => activeDriver(path, "th");
		const instruction =
			"Run /steward-handoff now: rebuild the brief, start the fresh Steward thread and retire this one.";
		expect(t3HandoffInstruction(driver())).toBe(instruction);
		expect(t3Brief({ repo, driver: driver() }).questionTool).toBe("AskUserQuestion");
		provider(db, "replacement", "codex");
		db.run("update orchestration_v2_projection_threads set active_provider_thread_id = 'replacement'");
		expect(driver()).toBe("codex");
		for (const other of [driver(), undefined]) {
			expect(stewardBrief({ ...brief, notes: t3Brief({ repo, driver: other }), mode: "test" })).not.toContain(
				"AskUserQuestion",
			);
			expect(t3HandoffInstruction(other)).not.toContain("/steward-handoff");
		}
	} finally {
		rmSync(dirname(path), { recursive: true, force: true });
	}
});

test("the new Steward's brief uses its thread while the preceding Steward is still registered", async () => {
	const path = t3Db();
	const dir = dirname(path);
	try {
		using db = new Database(path);
		provider(db, "incoming-provider", "codex");
		db.run("insert into orchestration_v2_projection_threads values ('incoming', 'incoming-provider')");
		const config = `${dir}/config.json`;
		await Bun.write(config, JSON.stringify({ threads: { steward: "th" } }));
		chmodSync(config, 0o600);
		const run = async (...args: string[]) => {
			const proc = Bun.spawn(
				[process.execPath, new URL("../../brief.ts", import.meta.url).pathname, "steward", ...args],
				{
					env: { ...process.env, CHAMBERLAIN_CONF: dir, CHAMBERLAIN_STATE: dir, CHAMBERLAIN_T3_STATE_DB: path },
					stdout: "pipe",
					stderr: "inherit",
				},
			);
			const output = await new Response(proc.stdout).text();
			expect(await proc.exited).toBe(0);
			return output;
		};
		expect(await run()).toContain("AskUserQuestion");
		expect(await run("--thread", "incoming")).not.toContain("AskUserQuestion");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("legacy T3 hand-off spellings still exempt reads of the Steward's transcript", async () => {
	for (const content of ["/steward-handoff", "Run steward-handoff now"]) {
		const read = { type: "tool_use", id: "read", name: "Read", input: { file_path: `state/${session}.jsonl` } };
		const lines = [row({ type: "user", message: { content } }), assistant(2000, [read])];
		expect((await measure(lines, session)).selfReads).toBe(1);
		expect((await measure(lines, session, Date.now(), { isHandoffPrompt: isT3HandoffPrompt })).selfReads).toBe(0);
	}
});

test("T3's notes give the hand-off its tools: peek, the t3_* tools and t3x", () => {
	const b = stewardBrief({
		mode: "live",
		repo: "/opt/chamberlain",
		principal: "Ada",
		rights: "r",
		rulings: "x",
		operatingRules: "",
		afk: undefined,
		environments: [{ name: "main" }],
		predecessor: undefined,
		notes: t3Brief({ repo: "/opt/chamberlain" }),
	});
	for (const x of [
		"You run Ada's T3 threads",
		"watches every T3 server",
		"bun /opt/chamberlain/src/adapters/t3/peek.ts <server> <threadId>",
		"about a tenth of what `t3_thread_read` costs",
		"`t3_pending_request` stays off it",
		"The ordinary `t3_*` tools act on every machine:",
		"/opt/chamberlain/src/adapters/t3/t3x.ts threads|read|respond|send <server>",
	])
		expect(b).toContain(x);
});
