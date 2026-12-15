/**
 * Runs a program with a deadline that holds. `spawn`'s own `timeout` signals only the direct child, and its `close` waits for every holder of
 * the pipes, so a check whose grandchild hangs never settled. Here the program leads a process group of its own; at the deadline the promise
 * rejects on its own timer and the whole group is sent SIGTERM, then SIGKILL after a short grace, so no grandchild outlives the call.
 */
import { spawn } from "node:child_process";

/** How long a timed-out group has between SIGTERM and SIGKILL. */
const GRACE_MS = 1000;

export type Ran = { stdout: string; stderr: string; code: number | null };

/** Signals every process in the group `pid` leads; one that is already gone is no fault. */
function killGroup(pid: number | undefined, signal: NodeJS.Signals) {
	if (pid === undefined) return;
	try {
		process.kill(-pid, signal);
	} catch {
		/* the group has already exited */
	}
}

/** Runs `cmd` to its close, or rejects `${cmd} timed out after ${ms}ms` at `ms` and kills its process group. */
export function spawnBounded(
	cmd: string,
	args: string[],
	o: { ms: number; input?: string; cwd?: string },
): Promise<Ran> {
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args, { cwd: o.cwd, stdio: ["pipe", "pipe", "pipe"], detached: true });
		let stdout = "";
		let stderr = "";
		let settled = false;
		const settle = (f: () => void) => {
			clearTimeout(timer);
			if (settled) return;
			settled = true;
			f();
		};
		const timer = setTimeout(() => {
			settle(() => reject(Error(`${cmd} timed out after ${o.ms}ms`)));
			killGroup(p.pid, "SIGTERM");
			setTimeout(() => killGroup(p.pid, "SIGKILL"), GRACE_MS).unref();
		}, o.ms);
		p.stdout.on("data", (d) => (stdout += d));
		p.stderr.on("data", (d) => (stderr += d));
		p.on("error", (e) => settle(() => reject(e)));
		p.on("close", (code) => settle(() => resolve({ stdout, stderr, code })));
		// A program that exits without reading its input closes the pipe first: that is not a failure of the call.
		p.stdin.on("error", () => {});
		p.stdin.end(o.input ?? "");
	});
}
