/** The read-token age alarm stats the token where it lives now: `secrets/<name>`, after a migration that kept its date. */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AdapterEnv } from "../../core/adapter/adapter.ts";
import { migrateLayout } from "../../core/config/config-migrate.ts";
import { resetLayout } from "../../core/config/layout-legacy.ts";
import {
	checkServerTokens,
	DAY_MS,
	matchExpiry,
	parseSessionExpiries,
	type SessionExpiry,
	sessionExpiriesFrom,
	tokenDue,
	usesLocalSessions,
} from "./token-age.ts";
import { T3Link } from "./watch.ts";

const dirs: string[] = [];
afterEach(() => {
	resetLayout();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const aged = (days: number, o: { name?: string; tokenFile?: string; operateDays?: number } = {}) => {
	const root = mkdtempSync(`${tmpdir()}/chamberlain-age-`);
	dirs.push(root);
	const conf = `${root}/conf`;
	const name = o.name ?? "laptop";
	const tokenFile = o.tokenFile ?? "laptop-token";
	mkdirSync(conf, { mode: 0o700 });
	const stamp = (file: string, ageDays: number) => {
		writeFileSync(`${conf}/${file}`, "fake-token\n", { mode: 0o600 });
		const t = new Date(Date.now() - ageDays * 86_400_000);
		utimesSync(`${conf}/${file}`, t, t);
	};
	stamp(tokenFile, days);
	if (o.operateDays !== undefined) stamp("operate-token", o.operateDays);
	const alarms: { key: string; title: string; summary: string }[] = [];
	const env = {
		conf,
		alarm: (key: string, title: string, summary: string) => alarms.push({ key, title, summary }),
	} as unknown as AdapterEnv;
	const link = new T3Link(env, {
		name,
		adapter: "t3",
		origin: "http://127.0.0.1:1",
		tokenFile,
		...(o.operateDays !== undefined ? { operateTokenFile: "operate-token" } : {}),
	});
	link.sessionExpiries = () => [];
	return { conf, alarms, link, check: () => (link as unknown as { checkTokenAge(): void }).checkTokenAge() };
};

test("a token in secrets/ older than 30 days fires the alarm, naming secrets/<name>", () => {
	const w = aged(31);
	migrateLayout(w.conf); // a servers list is needed for the name to be a token file; the fixed pattern *-token is enough
	w.check();
	expect(w.alarms).toHaveLength(1);
	expect(w.alarms[0]!.key).toBe("token:laptop");
	expect(w.alarms[0]!.summary).toContain("31 days old");
	expect(w.alarms[0]!.summary).toContain("Mint a new one into secrets/laptop-token");
});
test("a young token does not alarm, and one never migrated is checked where it is, by its old name", () => {
	const young = aged(3);
	migrateLayout(young.conf);
	young.check();
	expect(young.alarms).toEqual([]);
	const old = aged(40);
	old.check(); // not migrated: the old place
	expect(old.alarms[0]!.summary).toContain("Mint a new one into laptop-token");
	expect(old.alarms[0]!.summary).not.toContain("secrets/");
});
test("the date survives the move, so a rename cannot hide an old token", () => {
	const w = aged(26);
	migrateLayout(w.conf);
	w.check();
	expect(w.alarms).toHaveLength(1); // 26 days > the 25-day threshold, in secrets/
});

test("an old operate token alarms on its own key, and a young one does not", () => {
	const both = aged(31, { operateDays: 28 });
	migrateLayout(both.conf);
	both.check();
	expect(both.alarms.map((a) => a.key)).toEqual(["token:laptop", "token:laptop:operate"]);
	expect(both.alarms[1]!.summary).toContain("operate token");
	expect(both.alarms[1]!.summary).toContain("secrets/operate-token");
	const youngOperate = aged(31, { operateDays: 2 });
	migrateLayout(youngOperate.conf);
	youngOperate.check();
	expect(youngOperate.alarms.map((a) => a.key)).toEqual(["token:laptop"]);
});

test("each server is checked from its own token file", () => {
	const laptop = aged(3);
	const other = aged(31, { name: "other", tokenFile: "other-token" });
	migrateLayout(laptop.conf);
	migrateLayout(other.conf);
	laptop.check();
	other.check();
	expect(laptop.alarms).toEqual([]);
	expect(other.alarms[0]!.key).toBe("token:other");
	expect(other.alarms[0]!.summary).toContain("secrets/other-token");
});

const NOW = 1_700_000_000_000;
const readScope = (issuedAtMs: number, expiresAtMs: number): SessionExpiry => ({
	issuedAtMs,
	expiresAtMs,
	scopes: ["orchestration:read"],
});

test("tokenDue warns five days before a known expiry, and after 25 days when expiry is unknown", () => {
	expect(tokenDue(NOW, 0, NOW + 5 * DAY_MS)).toBe(true);
	expect(tokenDue(NOW, 0, NOW + 5 * DAY_MS + 1)).toBe(false);
	expect(tokenDue(NOW, 0, NOW - DAY_MS)).toBe(true);
	expect(tokenDue(NOW, NOW - 25 * DAY_MS, undefined)).toBe(false);
	expect(tokenDue(NOW, NOW - 25 * DAY_MS - 1, undefined)).toBe(true);
});

test("matchExpiry uses the one session in the window, and two sessions are no match", () => {
	const expires = NOW + 10 * DAY_MS;
	const only = readScope(NOW - 1_000, expires);
	const outside = readScope(NOW - 3 * 60_000, NOW + 20 * DAY_MS);
	expect(matchExpiry(NOW, "read", [outside, only, { ...only, scopes: ["orchestration:operate"] }])).toBe(expires);
	expect(matchExpiry(NOW, "operate", [only])).toBeUndefined();
	expect(
		matchExpiry(NOW, "read", [readScope(NOW - 1_000, expires), readScope(NOW + 1_000, expires + 1)]),
	).toBeUndefined();
	expect(matchExpiry(NOW, "read", [outside])).toBeUndefined();
});

test("only a loopback server with no environment id uses the local session list", () => {
	expect(usesLocalSessions({ origin: "http://127.0.0.1:3773" })).toBe(true);
	expect(usesLocalSessions({ origin: "http://localhost:3773" })).toBe(true);
	expect(usesLocalSessions({ origin: "http://[::1]:3773" })).toBe(true);
	expect(usesLocalSessions({ origin: "http://127.0.0.1:3773", environmentId: "laptop-id" })).toBe(false);
	expect(usesLocalSessions({ origin: "http://192.0.2.1:3773" })).toBe(false);
	expect(usesLocalSessions({ origin: "not a url" })).toBe(false);
});

test("parseSessionExpiries keeps issuedAt, expiresAt and scopes, and drops every other field", () => {
	const raw = [
		{
			issuedAt: "2026-12-01T00:00:00.000Z",
			expiresAt: "2026-12-31T00:00:00.000Z",
			scopes: ["orchestration:read", 3],
			sessionId: "s",
			subject: "someone",
			client: "desk",
		},
		{ issuedAt: "not-a-date", expiresAt: "2026-12-31T00:00:00.000Z", scopes: [] },
		null,
	];
	expect(parseSessionExpiries(raw)).toEqual([
		{
			issuedAtMs: Date.parse("2026-12-01T00:00:00.000Z"),
			expiresAtMs: Date.parse("2026-12-31T00:00:00.000Z"),
			scopes: ["orchestration:read"],
		},
	]);
	expect(parseSessionExpiries({ sessions: raw })).toEqual([]);
	expect(sessionExpiriesFrom("not json")).toEqual([]);
});

test("a matched expiry warns before the file is 25 days old, and an unmatched old file still uses its age", () => {
	const soon = aged(1);
	migrateLayout(soon.conf);
	const readAt = statSync(`${soon.conf}/secrets/laptop-token`).mtimeMs;
	const expiresAt = Date.now() + 2 * DAY_MS;
	soon.link.sessionExpiries = () => [readScope(readAt, expiresAt)];
	soon.check();
	expect(soon.alarms).toHaveLength(1);
	expect(soon.alarms[0]!.summary).toContain(new Date(expiresAt).toISOString());
	expect(soon.alarms[0]!.summary).not.toContain("30 days");
	const agedOut = aged(26);
	migrateLayout(agedOut.conf);
	const oldAt = statSync(`${agedOut.conf}/secrets/laptop-token`).mtimeMs;
	agedOut.link.sessionExpiries = () => [readScope(Date.now(), Date.now() + 20 * DAY_MS)];
	expect(Math.abs(oldAt - Date.now())).toBeGreaterThan(2 * 60_000);
	agedOut.check();
	expect(agedOut.alarms[0]!.summary).toContain("days old");
	expect(agedOut.alarms[0]!.summary).toContain("30 days");
});

test("one file is checked once, a missing list uses age, and an operate token matches its own expiry", () => {
	const same = aged(31);
	const once: { key: string }[] = [];
	checkServerTokens(
		{ conf: same.conf, alarm: (key) => once.push({ key }) },
		{ name: "laptop", tokenFile: "laptop-token", operateTokenFile: "laptop-token" },
		null,
	);
	expect(once.map((a) => a.key)).toEqual(["token:laptop"]);

	const operate = aged(1, { operateDays: 1 });
	const operateAt = statSync(`${operate.conf}/operate-token`).mtimeMs;
	const expiresAt = Date.now() - DAY_MS;
	operate.link.sessionExpiries = () => [
		{ issuedAtMs: operateAt, expiresAtMs: expiresAt, scopes: ["orchestration:operate"] },
	];
	operate.check();
	expect(operate.alarms).toHaveLength(1);
	expect(operate.alarms[0]!.key).toBe("token:laptop:operate");
	expect(operate.alarms[0]!.summary).toContain("expired");
	expect(operate.alarms[0]!.summary).not.toContain("before it lapses");

	const remote = aged(1);
	let asked = false;
	remote.link.sessionExpiries = () => {
		asked = true;
		return [readScope(Date.now(), Date.now() + DAY_MS)];
	};
	(remote.link as unknown as { srv: { environmentId: string; origin: string } }).srv.environmentId = "laptop-id";
	(remote.link as unknown as { srv: { origin: string } }).srv.origin = "http://192.0.2.1:3773";
	remote.check();
	expect(asked).toBe(false);
	expect(remote.alarms).toEqual([]);
});
