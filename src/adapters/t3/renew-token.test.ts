import { afterEach, expect, test } from "bun:test";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AdapterEnv, WatchSink } from "../../core/adapter/adapter.ts";
import { readSecret, writeConfigFile, writeSecret } from "../../core/config/layout.ts";
import { T3Link } from "./watch.ts";

const oldToken = "fixture-old";
const newToken = "fixture-new";
const tokenFile = "read-token";
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
	const conf = mkdtempSync(`${tmpdir()}/chamberlain-renew-`);
	dirs.push(conf);
	mkdirSync(`${conf}/secrets`, { mode: 0o700 });
	const path = `${conf}/secrets/${tokenFile}`;
	writeFileSync(path, `${oldToken}\n`, { mode: 0o600 });
	const server = { name: "main", adapter: "t3", origin: "http://127.0.0.1:1", tokenFile };
	return { conf, path, server };
}

function cliFixture(sshHost?: string) {
	const f = fixture();
	const base = sshHost ? `${f.conf}/.t3` : `${f.conf}/t3 data`;
	const runtime = `${base}/runtime`;
	const active = `${runtime}/versions/1.2.3-nightly/t3`;
	mkdirSync(`${runtime}/versions/1.2.3-nightly`, { recursive: true });
	writeFileSync(`${runtime}/service-state.json`, JSON.stringify({ activeVersion: "1.2.3-nightly" }, null, 2));
	writeConfigFile(f.conf, { t3Dir: base, servers: [{ ...f.server, sshHost }] });
	writeFileSync(
		`${f.conf}/ssh`,
		`#!/bin/sh
while [ "$1" != -- ] && [ "$#" -gt 0 ]; do shift; done
[ "$2" = operator@example.test ] || exit 3
shift 2
exec /bin/sh -c "$*"
`,
		{ mode: 0o700 },
	);
	const run = (...args: string[]) =>
		Bun.spawnSync([process.execPath, "src/cli.ts", "tokens", ...args], {
			env: {
				...process.env,
				CHAMBERLAIN_CONF: f.conf,
				HOME: f.conf,
				CHAMBERLAIN_T3_DIR: base,
				PATH: `${f.conf}:${process.env.PATH}`,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
	// Do not rely on the interactive machine's PATH or T3 installation.
	writeFileSync(
		active,
		`#!/bin/sh
[ "$1 $2 $3 $4" = 'auth session issue --base-dir' ] || exit 2
[ "$5" = '${base}' ] || exit 2
shift 5
[ "$*" = '--scope orchestration:read --ttl 3650d --token-only' ] || exit 2
printf '%s\n' '${newToken}'
`,
		{ mode: 0o700 },
	);
	return { ...f, active, run };
}

test.each([undefined, "operator@example.test"])(
	"CLI renews the configured read token atomically with SSH destination %s",
	(sshHost) => {
		const f = cliFixture(sshHost);
		const old = openSync(f.path, "r");
		try {
			const run = sshHost ? f.run("renew", "main") : f.run("renew");
			expect(run.exitCode).toBe(0);
			expect(run.stdout.toString()).toBe("Renewed the read token for main.\n");
			expect(run.stderr.length).toBe(0);
			expect(readSecret(f.conf, tokenFile) === newToken).toBe(true);
			expect(readFileSync(old, "utf8").trim() === oldToken).toBe(true);
			expect(statSync(f.path).mode & 0o777).toBe(0o600);
		} finally {
			closeSync(old);
		}
	},
);

test("failed issuance keeps the old token and withholds child output", () => {
	const f = cliFixture();
	writeFileSync(f.active, `#!/bin/sh\nprintf '%s\\n' '${newToken}'\nprintf '%s\\n' '${oldToken}' >&2\nexit 4\n`);
	const run = f.run("renew");
	const output = run.stdout.toString() + run.stderr.toString();
	expect(run.exitCode).toBe(1);
	expect(output.includes(oldToken) || output.includes(newToken)).toBe(false);
	expect(readSecret(f.conf, tokenFile) === oldToken).toBe(true);
});

test("a ticket HTTP 401 renews the on-disk token and the real watcher reconnects with it", async () => {
	const f = fixture();
	const requests: boolean[] = [];
	const listener = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req, server) {
			const path = new URL(req.url).pathname;
			if (path === "/api/auth/websocket-ticket") {
				const renewed = req.headers.get("authorization") === `Bearer ${newToken}`;
				requests.push(renewed);
				return renewed ? Response.json({ ticket: "fixture-ticket" }) : new Response(null, { status: 401 });
			}
			if (path === "/ws" && server.upgrade(req)) return;
			return Response.json({ serverVersion: "0.1.13" });
		},
		websocket: { message() {} },
	});
	const abort = new AbortController();
	const deadline = setTimeout(() => abort.abort(), 4000);
	const env: AdapterEnv = {
		conf: f.conf,
		state: f.conf,
		server: f.server,
		readPrivate: (name) => readSecret(f.conf, name),
		steward: () => undefined,
		log() {},
		alarm() {},
	};
	let connected = false;
	const sink: WatchSink = {
		connected(up) {
			if (up) {
				connected = true;
				abort.abort();
			}
		},
		event() {},
		log() {},
	};
	const link = new T3Link(
		env,
		{ ...f.server, origin: listener.url.origin, autoRenewTokens: true },
		undefined,
		async () => {
			writeSecret(f.conf, tokenFile, newToken);
		},
	);
	try {
		await link.watch(sink, abort.signal);
		expect(connected).toBe(true);
		expect(requests).toEqual([false, true]);
	} finally {
		clearTimeout(deadline);
		listener.stop(true);
	}
});
