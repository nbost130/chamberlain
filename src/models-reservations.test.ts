import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuilderReservations, PENDING_LOAD_MS } from "./core/llm/builder-reservations.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("models reservations lists open claims without their launch arguments and releases a pending one by request ID", async () => {
	const dir = mkdtempSync(join(tmpdir(), "chamberlain-reservations-"));
	dirs.push(dir);
	const run = async (...args: string[]) => {
		const child = Bun.spawn(
			[process.execPath, new URL("./models.ts", import.meta.url).pathname, "reservations", ...args],
			{
				env: { ...process.env, CHAMBERLAIN_CONF: dir, CHAMBERLAIN_STATE: dir },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		return { code, stdout, stderr };
	};
	expect(await run()).toEqual({ code: 0, stdout: "[]\n", stderr: "" });

	const binding = JSON.stringify(["worker", "Chamberlain"]);
	const choose = () => ({ plan: { server: "mac", adapter: "t3", launch: { environmentId: "env" } }, scope: "mac" });
	const reserve = (id: string, at = Date.now()) =>
		new BuilderReservations(dir, () => at).reserve(id, binding, choose).reservation.attemptId;
	const old = reserve("old-job", Date.now() - PENDING_LOAD_MS - 60_000);
	const fresh = reserve("fresh-job");
	const done = reserve("done-job");
	new BuilderReservations(dir).complete("done-job", done, "thread");

	const base = { role: "worker", project: "Chamberlain", server: "mac" };
	expect(JSON.parse((await run()).stdout)).toEqual([
		{ ...base, requestId: "old-job", attemptId: old, status: "pending", ageMinutes: 31, countsAsLoad: false },
		{ ...base, requestId: "fresh-job", attemptId: fresh, status: "pending", ageMinutes: 0, countsAsLoad: true },
		{
			...base,
			requestId: "done-job",
			attemptId: done,
			status: "confirmed",
			threadId: "thread",
			ageMinutes: 0,
			countsAsLoad: true,
		},
	]);

	expect(await run("release", "old-job")).toEqual({
		code: 0,
		stdout: "Released builder reservation old-job on mac\n",
		stderr: "",
	});
	for (const [id, why] of [
		["old-job", "no outstanding builder reservation"],
		["done-job", "no matching unconfirmed launch reservation"],
	] as const) {
		const refused = await run("release", id);
		expect(refused.code).toBe(1);
		expect(refused.stderr).toContain(why);
	}
	expect((await run("drop", "fresh-job")).stderr).toContain("usage: models reservations");
	expect(new BuilderReservations(dir).outstanding().map((row) => row.requestId)).toEqual(["fresh-job", "done-job"]);
}, 20_000);
