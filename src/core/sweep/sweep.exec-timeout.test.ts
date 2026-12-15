/** A check's timeout bounds the call: the promise settles at `ms`, and nothing the check started outlives it. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { exec } from "./sweep.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
/** Waits up to `ms` for `pid` to be gone; true when it is. */
async function gone(pid: number, ms = 3000) {
	const end = Date.now() + ms;
	while (alive(pid) && Date.now() < end) await Bun.sleep(20);
	return !alive(pid);
}
/** Runs `script` under /bin/sh with a 500 ms timeout: how long the call took, why it failed, and the pid the script wrote to `$PIDFILE`. */
async function timedOut(script: string) {
	const dir = mkdtempSync(`${tmpdir()}/chamberlain-exec-`);
	dirs.push(dir);
	const pidfile = `${dir}/pid`;
	const t0 = Date.now();
	const e = await exec("/bin/sh", ["-c", script.replaceAll("$PIDFILE", pidfile)], undefined, 500).then(
		() => undefined,
		(x: Error) => x,
	);
	return { took: Date.now() - t0, error: e?.message, pid: Number(readFileSync(pidfile, "utf8").trim()) };
}

describe("exec's timeout", () => {
	test("rejects at its own deadline, saying it timed out, even while a grandchild holds the pipes", async () => {
		const r = await timedOut("sleep 8 & echo $! > $PIDFILE; wait; echo done");
		expect(r.error).toBe("/bin/sh timed out after 500ms");
		expect(r.took).toBeLessThan(1500);
		expect(await gone(r.pid)).toBe(true);
	});

	test("a grandchild that ignores SIGTERM is killed after the grace", async () => {
		const r = await timedOut(`sh -c 'trap "" TERM; exec sleep 8' & echo $! > $PIDFILE; wait`);
		expect(r.error).toBe("/bin/sh timed out after 500ms");
		expect(r.took).toBeLessThan(1500);
		expect(await gone(r.pid, 4000)).toBe(true);
	});

	test("a command that finishes in time still resolves with its output, and a failing one still carries its code", async () => {
		expect(await exec("/bin/sh", ["-c", "cat; echo ok"], "in:", 5000)).toBe("in:ok\n");
		const e = (await exec("/bin/sh", ["-c", "echo bad >&2; exit 3"], undefined, 5000).catch((x) => x)) as Error & {
			code: number;
		};
		expect([e.message, e.code]).toEqual(["/bin/sh exited 3: bad\n", 3]);
	});
});
