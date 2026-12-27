/** The read-token age alarm stats the token where it lives now: `secrets/<name>`, after a migration that kept its date. */
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { WatchSink } from "../../core/adapter/adapter.ts";
import { migrateLayout } from "../../core/config/config-migrate.ts";
import { resetLayout } from "../../core/config/layout-legacy.ts";
import type { renewReadToken } from "./renew-token.ts";
import { TicketRefused } from "./rpc.ts";
import { type T3Server, t3Server } from "./server.ts";
import { WatchToken } from "./watch-token.ts";

const dirs: string[] = [];
const sink: WatchSink = { connected() {}, event() {}, log() {} };
const signal = new AbortController().signal;
afterEach(() => {
	setSystemTime();
	resetLayout();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const aged = (days: number, options: Partial<T3Server> = {}, renew?: typeof renewReadToken) => {
	const root = mkdtempSync(`${tmpdir()}/chamberlain-age-`);
	dirs.push(root);
	const conf = `${root}/conf`;
	mkdirSync(conf, { mode: 0o700 });
	writeFileSync(`${conf}/laptop-token`, "fake-token\n", { mode: 0o600 });
	const t = new Date(Date.now() - days * 86_400_000);
	utimesSync(`${conf}/laptop-token`, t, t);
	const alarms: { key: string; title: string; summary: string }[] = [];
	const env = {
		conf,
		alarm: (key: string, title: string, summary: string) => alarms.push({ key, title, summary }),
	};
	const srv = {
		name: "laptop",
		adapter: "t3",
		origin: "http://127.0.0.1:1",
		tokenFile: "laptop-token",
		...options,
	};
	const token = new WatchToken(env, srv, renew);
	return { conf, alarms, srv, token, check: () => token.checkAge(sink, signal) };
};

test("a token in secrets/ older than 30 days fires the alarm, naming secrets/<name>", async () => {
	const w = aged(31);
	migrateLayout(w.conf); // a servers list is needed for the name to be a token file; the fixed pattern *-token is enough
	await w.check();
	expect(w.alarms).toHaveLength(1);
	expect(w.alarms[0]!.key).toBe("token:laptop");
	expect(w.alarms[0]!.summary).toContain("31 days old");
	expect(w.alarms[0]!.summary).toContain("Mint a new one into secrets/laptop-token");
});
test("a young token does not alarm, and one never migrated is checked where it is, by its old name", async () => {
	const young = aged(3);
	migrateLayout(young.conf);
	await young.check();
	expect(young.alarms).toEqual([]);
	const old = aged(40);
	await old.check(); // not migrated: the old place
	expect(old.alarms[0]!.summary).toContain("Mint a new one into laptop-token");
	expect(old.alarms[0]!.summary).not.toContain("secrets/");
});
test("the date survives the move, so a rename cannot hide an old token", async () => {
	const w = aged(26);
	migrateLayout(w.conf);
	await w.check();
	expect(w.alarms).toHaveLength(1); // 26 days > the 25-day threshold, in secrets/
});

test("a configured threshold replaces the 25-day heuristic, and zero disables age checks", async () => {
	const young = aged(30, { tokenMaxAgeDays: 3645 });
	const old = aged(3646, { tokenMaxAgeDays: 3645 });
	const disabled = aged(4000, { tokenMaxAgeDays: 0 });
	for (const w of [young, old, disabled]) await w.check();
	expect([young.alarms.length, old.alarms.length, disabled.alarms.length]).toEqual([0, 1, 0]);
	expect(() => t3Server({ ...young.srv, tokenMaxAgeDays: "25" })).toThrow("tokenMaxAgeDays");
	expect(() => t3Server({ ...young.srv, autoRenewTokens: "true" })).toThrow("autoRenewTokens");
});

test("only opted-in watchers renew on age or a ticket HTTP 401, and those triggers share issuance", async () => {
	let attempts = 0;
	const pending = Promise.withResolvers<void>();
	const mint = () => {
		attempts++;
		return pending.promise;
	};
	const off = aged(26, {}, mint);
	await off.check();
	await off.token.sessionFailed(new TicketRefused(401), sink, signal);
	const on = aged(3646, { autoRenewTokens: true }, mint);
	await on.token.sessionFailed(new TicketRefused(403), sink, signal);
	expect(attempts).toBe(0);
	const age = on.check();
	const refused = on.token.sessionFailed(new TicketRefused(401), sink, signal);
	expect(attempts).toBe(1);
	pending.resolve();
	expect(await age).toBe(true);
	await refused;
	expect(on.alarms).toBeEmpty();
});

test("401 renewal backs off to an hour even when issuance succeeds but tickets keep returning 401", async () => {
	let attempts = 0;
	const w = aged(0, { autoRenewTokens: true, tokenMaxAgeDays: 0 }, async () => {
		if (++attempts === 1) throw Error("temporary failure");
	});
	const refuse = () => w.token.sessionFailed(new TicketRefused(401), sink, signal);
	let now = Date.now();
	setSystemTime(now);
	await refuse();
	for (const [i, minutes] of [1, 2, 4, 8, 16, 32, 60, 60].entries()) {
		now += minutes * 60_000;
		setSystemTime(now - 1);
		await refuse();
		expect(attempts).toBe(i + 1);
		setSystemTime(now);
		await refuse();
		expect(attempts).toBe(i + 2);
	}
});
