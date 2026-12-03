/**
 * crash, the fresh lane (#151, #155): the real relay in a real process is SIGKILLed at each step of a fresh wake's try, and a poison wake kills it on
 * every start, on both transport paths. The database and the fake T3's receipts are files, so they survive the process; each test then reads what is
 * on disk. See crash.test.ts for the overview of the crash points.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { openStore } from "./core/store/sqlite-store.ts";

const CHILD = new URL("./testing/fresh-crash-child.ts", import.meta.url).pathname;
const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
	const d = mkdtempSync(`${tmpdir()}/chamberlain-fresh-crash-`);
	dirs.push(d);
	return d;
};

/** One run of the child; resolves with how it ended (a signal when it was killed). */
async function run(
	dir: string,
	env: Record<string, string> = {},
): Promise<{ signal: string | null; code: number | null }> {
	const p = Bun.spawn([process.execPath, CHILD], {
		env: { ...process.env, CHAMBERLAIN_TEST_ONLY: "1", NODE_ENV: "test", DIR: dir, ...env },
		stdout: "ignore",
		stderr: "ignore",
	});
	const code = await p.exited;
	return { signal: p.signalCode === null ? null : String(p.signalCode), code };
}
const read = (dir: string, f: string): string[] =>
	existsSync(`${dir}/${f}`) ? readFileSync(`${dir}/${f}`, "utf8").split("\n").filter(Boolean) : [];
const t3 = (dir: string) =>
	JSON.parse(existsSync(`${dir}/t3.json`) ? readFileSync(`${dir}/t3.json`, "utf8") : '{"messages":[]}');
/** The database, read after the process is gone. */
function db<T>(dir: string, f: (s: ReturnType<typeof openStore>) => T): T {
	const s = openStore(`${dir}/chamberlain.db`);
	try {
		return f(s);
	} finally {
		s.close();
	}
}
const killed = (r: { signal: string | null }) => expect(r.signal).toBe("SIGKILL");

describe("a fresh wake: SIGKILL at each step of the try", () => {
	test("inside the transaction that counts the attempt and mints the command: neither exists; the restart goes fresh, once", async () => {
		const dir = scratch();
		killed(await run(dir, { WAKES: "w1", CHAMBERLAIN_CRASH_AT: "attempt-begun" }));
		expect(db(dir, (s) => [s.wakes.find("w1")?.attempts, s.fresh.commands("w1").length])).toEqual([0, 0]);
		expect((await run(dir, { WAKES: "w1" })).code).toBe(0);
		expect(db(dir, (s) => s.wakes.find("w1")?.status)).toBe("delivered");
		expect(t3(dir).messages).toHaveLength(1);
		expect(read(dir, "web.log")).toEqual([]);
	}, 30_000);

	test("between the two writes of the try (the attempt counted, the command not yet inserted): neither is there, the restart goes fresh, once", async () => {
		const dir = scratch();
		killed(await run(dir, { WAKES: "w1", CHAMBERLAIN_CRASH_AT: "command-minting" }));
		expect(db(dir, (s) => [s.wakes.find("w1")?.attempts, s.fresh.commands("w1").length])).toEqual([0, 0]);
		await run(dir, { WAKES: "w1" });
		expect(db(dir, (s) => s.wakes.find("w1")?.status)).toBe("delivered");
		expect(t3(dir).messages).toHaveLength(1);
		expect(read(dir, "web.log")).toEqual([]);
	}, 30_000);

	test("after the commit and before the send: the command exists and the restart sends THAT command", async () => {
		const dir = scratch();
		killed(await run(dir, { WAKES: "w1", CHAMBERLAIN_CRASH_AT: "attempt-counted" }));
		const first = db(dir, (s) => s.fresh.commands("w1")[0]);
		expect(first?.result).toBeUndefined();
		expect(t3(dir).messages).toHaveLength(0);
		await run(dir);
		expect(t3(dir).messages).toHaveLength(1);
		expect(t3(dir).messages[0].text).toBe(first?.text);
		expect(db(dir, (s) => s.wakes.find("w1")?.status)).toBe("delivered");
	}, 30_000);

	test("after T3 committed and before the delivered commit: the restart's resend replays; one message, the news bound once", async () => {
		const dir = scratch();
		killed(await run(dir, { WAKES: "w1", HELD: "n1", CHAMBERLAIN_CRASH_AT: "accepted" }));
		expect(t3(dir).messages).toHaveLength(1);
		expect(db(dir, (s) => s.wakes.find("w1")?.status)).toBe("pending");
		await run(dir);
		expect(t3(dir).messages).toHaveLength(1);
		expect(db(dir, (s) => [s.wakes.find("w1")?.status, s.wakes.isDelivered("n1"), s.wakes.held().length])).toEqual([
			"delivered",
			true,
			0,
		]);
	}, 30_000);
});

describe("a poison wake kills the process on every start", () => {
	test("on the fresh path: a bounded dead letter with exactly one alarm, its command and news kept, healthy wakes delivered", async () => {
		const dir = scratch();
		for (let i = 0; i < 3; i++) killed(await run(dir, { WAKES: "poison,ok-1", HELD: "n1", POISON: "poison" }));
		await run(dir, { WAKES: "poison,ok-1", POISON: "poison" });
		expect(db(dir, (s) => [s.wakes.find("poison")?.status, s.wakes.find("ok-1")?.status])).toEqual([
			"dead_letter",
			"delivered",
		]);
		expect(read(dir, "alerts.log").filter((k) => k.includes("poison"))).toEqual(["wake-crashing:poison"]);
		// read through a connection that runs the lane, the only one that composes news (claimNews)
		expect(
			db(dir, (s) => {
				s.fresh.claimNews();
				return [s.fresh.commands("poison")[0]?.result, s.wakes.held().length];
			}),
		).toEqual([undefined, 0]);
		expect(read(dir, "web.log")).toEqual([]);
	}, 60_000);

	test("on the webhook path: main's bound, dead-lettered at max with one alarm, healthy wakes delivered", async () => {
		const dir = scratch();
		for (let i = 0; i < 3; i++)
			killed(await run(dir, { WAKES: "poison:handoff,ok-1", CHAMBERLAIN_CRASH_AT: "attempt-counted" }));
		await run(dir, { WAKES: "poison:handoff,ok-1" });
		expect(db(dir, (s) => [s.wakes.find("poison")?.status, s.wakes.find("ok-1")?.status])).toEqual([
			"dead_letter",
			"delivered",
		]);
		expect(read(dir, "web.log")).not.toContain("poison");
		expect(read(dir, "alerts.log").filter((k) => k === "wake-dead-letter")).toEqual(["wake-dead-letter"]);
	}, 60_000);
});

describe("SIGKILL between the alarm's commit and its alert", () => {
	test("the alarm row is durable and the dead letter stands; the alert (best effort) is lost, and the restart does not alert twice", async () => {
		const dir = scratch();
		for (let i = 0; i < 3; i++) killed(await run(dir, { WAKES: "poison", POISON: "poison" }));
		killed(await run(dir, { WAKES: "poison", POISON: "poison", KILL_IN_ALERT: "1" }));
		expect(
			db(dir, (s) => [s.wakes.find("poison")?.status, s.items.get("alarm", "wake-crashing:poison")?.status]),
		).toEqual(["dead_letter", "triggered"]);
		expect(read(dir, "alerts.log")).toEqual([]);
		await run(dir, { WAKES: "poison", POISON: "poison" });
		expect(read(dir, "alerts.log")).toEqual([]);
	}, 60_000);
});
