/** Mint a T3 read session on its host. Keep the captured token off stdout, stderr and error messages. */
import { execFile } from "node:child_process";
import { writeSecret } from "../../core/config/layout.ts";
import { shellQuote } from "../../core/sweep/sweep.ts";
import type { T3Server } from "./server.ts";
import { t3BaseDir } from "./settings.ts";

export const READ_TOKEN_TTL_DAYS = 3650;
const sessionArgs = ["--scope", "orchestration:read", "--ttl", `${READ_TOKEN_TTL_DAYS}d`, "--token-only"];

// A managed T3 service can run a versioned binary even when there is no t3 on PATH.
// Use the active version, never the newest file in versions/ (that may be a staged update).
const issue = String.raw`
base=$1
shift
version=$(sed -n 's/^[[:space:]]*"activeVersion"[[:space:]]*:[[:space:]]*"\([0-9][A-Za-z0-9.+-]*\)".*/\1/p' "$base/runtime/service-state.json" 2>/dev/null)
binary="$base/runtime/versions/$version/t3"
if [ -z "$version" ] || [ ! -x "$binary" ]; then binary=t3; fi
exec "$binary" auth session issue --base-dir "$base" "$@"
`;

export async function renewReadToken(conf: string, server: T3Server, signal?: AbortSignal): Promise<void> {
	const { sshHost, name, origin, environmentId, tokenFile } = server;
	if (sshHost !== undefined && (typeof sshHost !== "string" || !sshHost || /[\s]|^-/.test(sshHost)))
		throw Error(`${name}: sshHost must be an SSH destination`);
	if (!sshHost && (environmentId || !["127.0.0.1", "[::1]", "localhost"].includes(new URL(origin).hostname)))
		throw Error(`${name}: read-token renewal for a remote server needs sshHost`);
	const program = sshHost ? "ssh" : "sh";
	const args = sshHost
		? [
				"-T",
				"-o",
				"BatchMode=yes",
				"-o",
				"ConnectTimeout=5",
				"--",
				sshHost,
				"sh",
				"-c",
				shellQuote(issue),
				"chamberlain-token",
				'"$HOME/.t3"',
				...sessionArgs,
			]
		: ["-c", issue, "chamberlain-token", t3BaseDir(conf), ...sessionArgs];
	const token = await new Promise<string>((resolve, reject) => {
		const child = execFile(
			program,
			args,
			{ signal, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 16_384 },
			(error, stdout) => {
				if (error) reject(Error(`${name}: T3 read-token issuance failed; check t3 and SSH access on the server`));
				else resolve(stdout.trim());
			},
		);
		child.stdin?.end();
	});
	signal?.throwIfAborted();
	if (!token || !/^[A-Za-z0-9._~+/=-]+$/.test(token)) throw Error(`${name}: T3 did not return a bearer token`);
	writeSecret(conf, tokenFile, token);
}
