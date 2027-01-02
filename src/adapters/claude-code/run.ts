/** Runs one command for the adapter: input on stdin, nothing read back but the exit code. Tests give the adapter their own. */

import { envWithout } from "../../core/config/config.ts";

export type RunOptions = { stdin: string; cwd?: string; timeoutMs: number };
/** `code` is null when a signal or the deadline ended the command. Rejects when it cannot be started. */
export type Run = (argv: string[], opts: RunOptions) => Promise<{ code: number | null }>;

export const runProcess: Run = async (argv, { stdin, cwd, timeoutMs }) => {
	const p = Bun.spawn(argv, {
		stdin: "pipe",
		stdout: "ignore",
		stderr: "ignore",
		timeout: timeoutMs,
		// A daemon started from inside Claude Code must not make the `claude` it runs look nested.
		env: envWithout("CLAUDECODE"),
		...(cwd ? { cwd } : {}),
	});
	try {
		p.stdin.write(stdin);
		await p.stdin.end();
	} catch {
		// EMPTY_CATCH_OK: the command ended without reading its input; its exit code says how it went.
	}
	const code = await p.exited;
	return { code: p.signalCode ? null : code };
};
