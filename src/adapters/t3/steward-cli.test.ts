/** #216: only a successful `steward switch --live` retires the previous generation's webhooks. */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { publishSwitchRef, seedGen1 } from "../../core/steward/steward-gens.ts";
import { prepareSwitch } from "../../core/steward/steward-prepare.ts";
import { openStore } from "../../core/store/sqlite-store.ts";
import { dbPath } from "../../core/store/store.ts";
import { modelServer } from "../../testing/model-server.ts";
import { STEWARD_COMPACT_TITLE, STEWARD_WAKE_TITLE } from "./steward-webhooks.ts";

const servers: ReturnType<typeof modelServer>[] = [];
const dirs: string[] = [];
afterEach(() => {
	for (const s of servers.splice(0)) s.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function world() {
	const s = modelServer();
	servers.push(s);
	const state = mkdtempSync(`${tmpdir()}/chamberlain-steward-cli-`);
	dirs.push(state);
	writeFileSync(`${s.conf}/secrets/wake-url`, "http://127.0.0.1/wake\n", { mode: 0o600 });
	s.tasks.push(
		{
			id: "old-wake",
			title: STEWARD_WAKE_TITLE,
			threadId: "steward-id",
			schedule: { type: "webhook" },
		},
		{
			id: "old-compact",
			title: STEWARD_COMPACT_TITLE,
			threadId: "steward-id",
			schedule: { type: "webhook" },
		},
		{
			id: "new-wake",
			title: STEWARD_WAKE_TITLE,
			threadId: "thread-g2",
			schedule: { type: "webhook" },
		},
	);
	const store = openStore(dbPath(state));
	seedGen1(store, s.conf);
	store.close();
	return { s, state };
}

function prepared(s: ReturnType<typeof modelServer>, state: string): string {
	const store = openStore(dbPath(state));
	try {
		const prep = prepareSwitch(store, s.conf, { toThread: "thread-g2", live: true });
		if (!prep.ok) throw Error(prep.error);
		publishSwitchRef(s.conf, prep.id, "wake", "http://127.0.0.1/wake\n");
		publishSwitchRef(s.conf, prep.id, "compact", "http://127.0.0.1/compact\n");
		return prep.id;
	} finally {
		store.close();
	}
}

async function cli(s: ReturnType<typeof modelServer>, state: string, argv: string[]) {
	const child = Bun.spawn([process.execPath, new URL("./steward-cli.ts", import.meta.url).pathname, ...argv], {
		env: { ...process.env, CHAMBERLAIN_CONF: s.conf, CHAMBERLAIN_STATE: state },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exit] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, exit };
}

function deleted(s: ReturnType<typeof modelServer>): string[] {
	return s.requests.filter((r) => r.tag === "scheduledTasks.delete").map((r) => r.payload.id);
}

test("switch --live retires the previous generation's wake and compact webhooks", async () => {
	const { s, state } = world();
	const id = prepared(s, state);
	const r = await cli(s, state, ["switch", id, "--live"]);
	expect(r.exit, r.stderr).toBe(0);
	expect(deleted(s).sort()).toEqual(["old-compact", "old-wake"]);
	expect(s.tasks.map((t) => t.id)).toEqual(["new-wake"]);
});

test("switch --live --abort does not retire webhooks", async () => {
	const { s, state } = world();
	const id = prepared(s, state);
	const r = await cli(s, state, ["switch", id, "--live", "--abort"]);
	expect(r.exit, r.stderr).toBe(0);
	expect(deleted(s)).toEqual([]);
});

test("a non-zero switch does not retire webhooks", async () => {
	const { s, state } = world();
	const r = await cli(s, state, ["switch", "missing-switch", "--live"]);
	expect(r.exit).not.toBe(0);
	expect(deleted(s)).toEqual([]);
});

test("prepare does not retire webhooks", async () => {
	const { s, state } = world();
	const r = await cli(s, state, ["prepare", "thread-g2", "--live"]);
	expect(r.exit, r.stderr).toBe(0);
	expect(deleted(s)).toEqual([]);
});

test("status does not retire webhooks", async () => {
	const { s, state } = world();
	const r = await cli(s, state, ["status"]);
	expect(r.exit, r.stderr).toBe(0);
	expect(deleted(s)).toEqual([]);
});
