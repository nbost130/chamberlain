/** #172: a parked run the operator is already asked about is told once per gate state, driven through the real tick. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memStore } from "../../testing/store.ts";
import { askQuestion, QUEUE, type Question } from "../items/questions.ts";
import { appendHeld, closeHeld, noteHeld } from "../ops/afk-held.ts";
import { createPreparePr } from "./engine-prepare-pr.ts";

const RUN = "01TESTRUN0000000000000001";
const OTHER = "01TESTRUN0000000000000002";
const MINUTE = 60_000;

function harness(parkedFor?: () => string) {
	const conf = mkdtempSync(join(tmpdir(), "prep-pr-quiet-"));
	const preparePr = {
		enabled: true,
		intervalMinutes: 1,
		oneWayMode: "live",
		otherMode: "live",
		repos: [{ name: "my-repo", path: "/tmp/example" }],
	};
	writeFileSync(join(conf, "config.json"), JSON.stringify({ schemaVersion: 1, sweep: { preparePr } }), {
		mode: 0o600,
	});
	const store = memStore();
	const gate = { step: "gate.review.one-way-door", status: "awaiting_approval", head: "abc12345" };
	const settled = new Set<string>();
	const runs = [RUN];
	const wakes: string[] = [];
	let now = 1_000_000;
	const prep = createPreparePr({
		store,
		log: () => {},
		outbox: {
			commit: (decide: () => { message: string } | readonly { message: string }[] | undefined) => {
				const draft = store.tx(decide);
				for (const w of draft === undefined ? [] : [draft].flat()) wakes.push(w.message);
			},
		} as never,
		conf,
		listRunning: () => runs,
		parkedSinceOf: () => new Map(),
		settledThreadIds: () => settled,
		now: () => now,
		exec: async (cmd) => ({
			code: 0,
			stdout: cmd.includes("status")
				? `other_branch_run:\n  id: "${cmd.at(-1)}"\n  branch: feat/x\n  status: running\n  awaiting_agent: parked ${parkedFor?.() ?? "5m0s"}\n  head: ${gate.head}\ngate:\n  step: ${gate.step}\n  status: ${gate.status}\n`
				: "daemon: running\n",
		}),
	});
	/** Runs `n` one-minute ticks and returns how many of them woke the Steward. */
	const ticks = async (n = 1) => {
		const before = wakes.length;
		for (let i = 0; i < n; i++) {
			now += MINUTE;
			await prep.tick();
		}
		return wakes.length - before;
	};
	return { store, gate, settled, runs, wakes, ticks };
}

const question = (over: Partial<Question> = {}): Question => ({
	id: "Q-test0001",
	kind: "only-you",
	title: "Approve the change?",
	context: "A review step waits for you.",
	options: [{ label: "Approve" }],
	thread: "builder",
	server: "home",
	createdAt: new Date(0).toISOString(),
	...over,
});

const dismiss = (h: ReturnType<typeof harness>, id = "Q-test0001") => h.store.items.resolve(QUEUE, id, Date.now());

describe("parked one-way-door runs already asked about", () => {
	test("an unqueued park wakes after one minute and repeats after two hours", async () => {
		let parkedFor = "59s";
		const h = harness(() => parkedFor);
		expect(await h.ticks()).toBe(0);
		parkedFor = "1m59s";
		expect(await h.ticks()).toBe(1);
		expect(h.wakes[0]).toContain(RUN);
		expect(await h.ticks(119)).toBe(0);
		expect(await h.ticks()).toBe(1);
	});

	test("a question naming the run stops the repeats; closing it while still parked wakes again", async () => {
		const h = harness();
		expect(await h.ticks()).toBe(1);
		askQuestion(h.store, question({ details: `run ${RUN}` }));
		expect(await h.ticks(120)).toBe(0);
		dismiss(h);
		expect(await h.ticks()).toBe(1);
		expect(await h.ticks()).toBe(0);
	});

	test("a hold with --run covers the run until it closes", async () => {
		const h = harness();
		await h.ticks();
		const hold = appendHeld(h.store, { thread: "builder", what: "waits for approval", ref: { runId: RUN } });
		expect(await h.ticks(120)).toBe(0);
		closeHeld(h.store, hold, "done");
		expect(await h.ticks()).toBe(1);
	});

	test("a question on a linked thread covers the run", async () => {
		const h = harness();
		await h.ticks();
		h.store.preparePrLinks.link("thread-1", RUN, "my-repo");
		askQuestion(h.store, question({ threadId: "thread-1" }));
		expect(await h.ticks(120)).toBe(0);
	});

	test("a covered run whose thread settles, resumes and settles again stays quiet", async () => {
		const h = harness();
		h.store.preparePrLinks.link("thread-1", RUN, "my-repo");
		const hold = appendHeld(h.store, { thread: "builder", what: "waits for approval", threadId: "thread-1" });
		expect(await h.ticks()).toBe(1);
		for (let i = 0; i < 2; i++) {
			h.settled.add("thread-1");
			expect(await h.ticks(3)).toBe(0);
			h.settled.clear();
			expect(await h.ticks(3)).toBe(0);
		}
		h.settled.add("thread-1");
		closeHeld(h.store, hold, "done");
		expect(await h.ticks()).toBe(1);
		expect(h.wakes.at(-1)).toContain("is settled");
	});

	test("a run id in a hold's note covers the run", async () => {
		const h = harness();
		await h.ticks();
		const hold = appendHeld(h.store, { thread: "builder", what: "waits for approval" });
		noteHeld(h.store, hold, `this is run ${RUN}`);
		expect(await h.ticks(120)).toBe(0);
	});

	test.each([
		["a hold with --run on a question", { ref: { runId: RUN } }, question({ threadId: "thread-1" })],
		["a question naming a run", undefined, question({ threadId: "thread-1", details: RUN })],
	])("%s leaves the thread's other run repeating", async (_name, hold, q) => {
		const h = harness();
		h.runs.push(OTHER);
		for (const run of h.runs) h.store.preparePrLinks.link("thread-1", run, "my-repo");
		askQuestion(h.store, q);
		if (hold) appendHeld(h.store, { thread: "builder", what: "waits", item: q.id, ...hold });
		await h.ticks();
		expect(await h.ticks(120)).toBe(1);
		expect(h.wakes.at(-1)).toContain(OTHER);
		expect(h.wakes.at(-1)).not.toContain(RUN);
	});

	test("a run covered before the check first sees it is told once", async () => {
		const h = harness();
		askQuestion(h.store, question({ context: `Run ${RUN}.` }));
		expect(await h.ticks(121)).toBe(1);
	});

	test.each([
		["head", "def67890"],
		["step", "gate.ci.one-way-door"],
		["status", "fix_review"],
	] as const)("a covered run whose %s changes is told once more", async (key, value) => {
		const h = harness();
		askQuestion(h.store, question({ details: RUN }));
		await h.ticks(3);
		h.gate[key] = value;
		expect(await h.ticks(121)).toBe(1);
	});

	test.each([
		["an idea", question({ kind: "idea", details: RUN })],
		["a longer word holding the run id", question({ details: `${RUN}X` })],
		["an unrelated question", question({ threadId: "thread-2" })],
	])("%s does not cover", async (_name, q) => {
		const h = harness();
		h.store.preparePrLinks.link("thread-1", RUN, "my-repo");
		askQuestion(h.store, q);
		expect(await h.ticks(121)).toBe(2);
	});

	test("a hold whose question has closed does not cover", async () => {
		const h = harness();
		askQuestion(h.store, question());
		appendHeld(h.store, { thread: "builder", what: "waits", item: "Q-test0001", ref: { runId: RUN } });
		expect(await h.ticks(3)).toBe(1);
		dismiss(h);
		expect(await h.ticks()).toBe(1);
		expect(await h.ticks()).toBe(0);
	});
});
