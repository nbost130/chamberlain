/**
 * The randomized model of the fresh-wake delivery machine (#156). The real relay and a real SQLite outbox are driven through random schedules:
 * wakes and news arriving, crashes at each step of an attempt, a reply lost, a timeout on any attempt (the last included), the Steward idle or busy,
 * the daemon restarting, T3's record unreadable for a while. After EVERY step, and at the end of each schedule, what really reached the fake T3
 * (the rig's truth) is checked against a tiny reference model that does not read the relay's own bookkeeping:
 *
 *   (a) a wake is dead-lettered only after a send really started in EACH counted attempt, and never when it landed
 *       (so counted attempts minus started sends is 0 or 1, and a dead letter has at least `max` started sends and none that landed);
 *   (b) a news item reaches T3 at most once, and at the end of the schedule every news item is delivered exactly once (but for the news already
 *       bound into a dead-lettered digest, which waits for the operator);
 *   (c) a wake stuck behind an unreadable T3 record raises exactly ONE alarm, across restarts, while other wakes deliver normally.
 *
 * Seeded. A failure names its seed, the step and the schedule so far: `CHAMBERLAIN_MODEL_SEED=<seed> CHAMBERLAIN_MODEL_SCHEDULES=1 bun test <this file>`.
 */
import { expect, test } from "bun:test";
import type { CrashStep } from "../../core/crash.ts";
import { type FreshRig, freshRig, type RpcPlan, type WebPlan } from "../../testing/fresh-relay-rig.ts";

const SCHEDULES = Number(process.env.CHAMBERLAIN_MODEL_SCHEDULES ?? 300);
const BASE_SEED = Number(process.env.CHAMBERLAIN_MODEL_SEED ?? 156_000);
const STEPS = 60;
const STEP_MS = 30_001;
const CRASH_STEPS: CrashStep[] = ["attempt-begun", "attempt-counted", "accepted", "delivered", "composed"];

/** A small seeded generator (mulberry32). */
function prng(seed: number) {
	let a = seed >>> 0;
	const next = () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return {
		next,
		int: (n: number) => Math.floor(next() * n),
		pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T,
		weighted: <T>(xs: readonly (readonly [T, number])[]): T => {
			const total = xs.reduce((n, [, w]) => n + w, 0);
			let x = next() * total;
			for (const [v, w] of xs) {
				x -= w;
				if (x < 0) return v;
			}
			return (xs.at(-1) as readonly [T, number])[0];
		},
	};
}

const rpcPlans: readonly (readonly [RpcPlan, number])[] = [
	["ok", 35],
	["lost", 20],
	["timeout", 15],
	["refused", 14],
	["unsent", 10],
	["crash-before", 6],
	["crash-after", 6],
];
const webPlans: readonly (readonly [WebPlan, number])[] = [
	["ok", 70],
	["fail", 40],
];

/**
 * The wakes (distinct delivery ids) whose text reached T3 with this news. The webhook is at-least-once under a STABLE id (a crash after it accepted
 * a post sends the same post again; the Steward answers a repeat of one id once), so the same id twice is one delivery. The harm the machine must
 * prevent is the same news in two DIFFERENT wakes, which the Steward cannot tell are one.
 */
const has = (text: string, news: string) => new RegExp(`news text ${news}(?![0-9])`).test(text);
const carriers = (r: FreshRig, news: string): string[] => [
	...new Set([
		...r.truth.rpc.filter((m) => has(m.text, news)).map((m) => m.id),
		...r.truth.web.filter((m) => has(m.text, news)).map((m) => m.id),
	]),
];

/** The reference model's checks. They read the outbox and the rig's truth, never the relay's ledger. */
function check(r: FreshRig, wakes: string[], news: string[], final: boolean): void {
	const MAX = r.max;
	const dead = r.store.wakes.rows("dead_letter");
	for (const id of wakes) {
		const row = r.row(id);
		if (!row) continue;
		const started = r.truth.started.get(id) ?? 0;
		const paid = row.attempts - started;
		if (paid < 0 || paid > 1)
			throw new Error(`(a) ${id}: ${row.attempts} counted attempts but ${started} started sends`);
		if (row.status === "dead_letter") {
			if (started < MAX) throw new Error(`(a) ${id} dead-lettered after only ${started} started sends (max ${MAX})`);
			// An RPC dispatch can be settled against T3's own record, so one that landed is never dead-lettered. A webhook post cannot: a crash after it
			// accepted the post and before the commit is documented at-least-once, and at the cap the wake is dead-lettered with its post delivered.
			if (r.truth.rpc.some((m) => m.id === id)) throw new Error(`(a) ${id} dead-lettered although its RPC reached T3`);
		}
		if (final && row.status === "pending") throw new Error(`${id} still pending after the drain`);
	}
	const inDead = new Set(dead.flatMap((row) => row.members.map((m) => m.deliveryId)));
	for (const id of news) {
		const by = carriers(r, id);
		const n = by.length;
		if (n > 1) throw new Error(`(b) news ${id} reached T3 in ${n} different wakes: ${by.join(", ")}`);
		if (final && !inDead.has(id) && !(r.store.wakes.isDelivered(id) && n === 1))
			throw new Error(`(b) news ${id}: delivered=${r.store.wakes.isDelivered(id)}, reached ${n} times at the end`);
	}
	const alarmed = r.alarms.filter((k) => k.startsWith("wake-held:")).map((k) => k.slice("wake-held:".length));
	for (const id of alarmed)
		if ((r.truth.started.get(id) ?? 0) === 0) throw new Error(`(c) an alarm for ${id}, which never had a send started`);
}

async function schedule(seed: number): Promise<void> {
	const g = prng(seed);
	// The attempt budget is part of the schedule: a small one puts a crash on the last counted attempt within reach of random steps.
	const r = freshRig({ max: 1 + g.int(3) });
	const trace: string[] = [];
	const wakes: string[] = [];
	const news: string[] = [];
	try {
		const say = (s: string) => trace.push(s);
		// (c): a stuck wake, other wakes delivering meanwhile, restarts in the middle
		if (g.next() < 0.35) {
			say("stuck phase");
			r.enqueue("stuck");
			wakes.push("stuck");
			r.plan.rpc.push("lost");
			await r.pass();
			r.world.partitioned = true;
			for (let i = 0; i < 14; i++) {
				r.advance(2 * 60_000);
				if (g.next() < 0.4) r.restart();
				const ok = `ok-${i}`;
				r.enqueue(ok, "sweep");
				wakes.push(ok);
				await r.pass();
			}
			const held = r.alarms.filter((k) => k === "wake-held:stuck");
			if (held.length !== 1) throw new Error(`(c) the stuck wake raised ${held.length} alarms, not one`);
			if (r.alarms.some((k) => k.startsWith("wake-held:ok-"))) throw new Error("(c) a healthy wake raised an alarm");
			if (r.row("ok-13")?.status !== "delivered")
				throw new Error("(c) healthy wakes did not deliver while one was stuck");
			r.world.partitioned = g.next() < 0.5;
			check(r, wakes, news, false);
		}
		for (let i = 0; i < STEPS; i++) {
			const kind = g.weighted([
				["wake", 20],
				["news", 14],
				["rpc", 9],
				["web", 3],
				["advance", 16],
				["pass", 26],
				["restart", 5],
				["busy", 4],
				["partition", 4],
				["crash", 9],
			] as const);
			switch (kind) {
				case "wake": {
					const id = `w${wakes.length}`;
					wakes.push(id);
					r.enqueue(id, g.next() < 0.7 ? "needs_input" : "sweep");
					say(`wake ${id}`);
					break;
				}
				case "news": {
					const id = `n${news.length}`;
					news.push(id);
					r.hold(id);
					say(`news ${id}`);
					break;
				}
				case "rpc": {
					const p = g.weighted(rpcPlans);
					r.plan.rpc.push(p);
					say(`rpc plan ${p}`);
					break;
				}
				case "web": {
					const p = g.weighted(webPlans);
					r.plan.web.push(p);
					say(`web plan ${p}`);
					break;
				}
				case "advance": {
					const by = g.pick([STEP_MS, 2 * STEP_MS, 150_000, 5 * 60_000, 20 * 60_000]);
					r.advance(by);
					say(`advance ${by}`);
					break;
				}
				case "pass":
					say("pass");
					await r.pass();
					break;
				case "restart":
					say("restart");
					r.restart();
					break;
				case "busy":
					r.world.busy = !r.world.busy;
					say(`busy ${r.world.busy}`);
					break;
				case "partition":
					r.world.partitioned = !r.world.partitioned;
					say(`partition ${r.world.partitioned}`);
					break;
				case "crash": {
					const step = g.pick(CRASH_STEPS);
					const nth = 1 + g.int(2);
					r.crashAt(step, nth);
					say(`crash armed at ${step} #${nth}`);
					break;
				}
			}
			check(r, wakes, news, false);
		}
		// heal, then drain: everything that can be settled is
		say("heal and drain");
		r.world.partitioned = false;
		r.world.busy = false;
		r.plan.rpc.length = 0;
		r.plan.web.length = 0;
		r.restart();
		for (let i = 0; i < 80; i++) {
			await r.pass();
			r.advance(3 * 60_000);
			if (!r.store.wakes.rows("pending").length && !r.store.wakes.held().length) break;
		}
		check(r, wakes, news, true);
		if (r.store.wakes.held().length)
			throw new Error(`news still held after the drain: ${r.store.wakes.held().map((h) => h.deliveryId)}`);
	} catch (e) {
		throw new Error(`model seed=${seed} failed: ${(e as Error).message}\nschedule so far:\n  ${trace.join("\n  ")}`);
	} finally {
		r.close();
	}
}

test(`the fresh-wake delivery machine keeps its properties over ${SCHEDULES} random schedules (seed ${BASE_SEED}..${BASE_SEED + SCHEDULES - 1})`, async () => {
	for (let i = 0; i < SCHEDULES; i++) await schedule(BASE_SEED + i);
	console.log(
		`relay-fresh-model: ${SCHEDULES} schedules of ${STEPS} steps passed (seeds ${BASE_SEED}..${BASE_SEED + SCHEDULES - 1})`,
	);
	expect(SCHEDULES).toBeGreaterThan(0);
}, 600_000);
