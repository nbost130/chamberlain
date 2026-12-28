/**
 * The randomized model of the fresh lane (#151, #155). The REAL relay and a real SQLite outbox are driven through random schedules: wakes and news
 * arriving, T3 accepting, rejecting, refusing or timing out on any try, a reply lost, the daemon killed at each step of a try, restarts (with the policy
 * turned off now and then), the operator's cancel and retry, a Steward switch, a wake that kills the daemon every time. After EVERY step, and at the
 * end of each schedule, what really reached the fake T3 (the rig's receipts and messages) is checked against a reference model that does not read the
 * relay's own bookkeeping:
 *
 *   I1  a wake has at most one command without a result, and it is its newest;
 *   I2  a news id is claimed by at most one command that has no result or landed;
 *   I3  a delivered wake has exactly one landed command (or, with the policy off, went by the webhook after every command was proven rejected), and
 *       exactly that command's news is delivered;
 *   I4  no row is ever updated: every command row and every result, once seen, reads the same for ever;
 *   G   the daemon never runs off while a command has no answer, and a restart in another mode that the guard refuses leaves the old mode up;
 *   M1  a news item is in at most ONE message T3 holds, and a wake in at most one (T3 drops a replay);
 *   M2  the webhook never gets a wake with a command that has no result or landed;
 *   A1  one external alert per alarm key, whatever the restarts; a poison wake raises exactly one;
 *   F   at the end every wake is delivered, cancelled, or dead-lettered, and every news item is delivered, or claimed by the command of a wake that is
 *       dead-lettered or cancelled (a cancel names it in an alarm, whatever the policy), or reserved by an unconfirmed webhook attempt (an alarm names it).
 *
 * Seeded. A failure names its seed, the step and the schedule so far: `FRESH_MODEL_SEED=<seed> FRESH_MODEL_SCHEDULES=1 bun test <this file>`.
 */
import { expect, test } from "bun:test";
import { type FreshRig, freshRig } from "../../testing/fresh-relay-rig.ts";
import { prng } from "../../testing/prng.ts";
import type { CrashStep } from "../crash.ts";
import { commandSeed } from "./deliver.ts";

const SCHEDULES = Number(process.env.FRESH_MODEL_SCHEDULES ?? 600);
const BASE_SEED = Number(process.env.FRESH_MODEL_SEED ?? 151_000);
const STEPS = 60;
const CRASH_STEPS: CrashStep[] = ["attempt-begun", "attempt-counted", "accepted", "delivered"];

const T3_PLANS = [
	["ok", 34],
	["lost", 20],
	["reject", 10],
	["error", 8],
	["down", 10],
	["crash-before", 6],
	["crash-after", 7],
] as const;

type Snapshot = Map<string, string>;
const newsIn = (text: string, id: string) => new RegExp(`news text ${id}(?![0-9])`).test(text);

/** The reference model's checks: they read the outbox, the command rows and the rig's truth, never the relay's own state. */
function check(r: FreshRig, m: Model, final: boolean): void {
	const { wakes, news, seen } = m;
	if (
		r.running() === "off" &&
		r.store.fresh.unresolved().some((c) => r.store.wakes.status(c.deliveryId) !== "cancelled")
	)
		throw new Error("G the daemon runs with freshContext off while a command has no answer");
	const claimed = new Map<string, number>();
	for (const id of wakes) {
		const cmds = r.store.fresh.commands(id);
		const open = cmds.filter((c) => !c.result);
		if (open.length > 1 || (open.length === 1 && open[0]?.seq !== cmds.at(-1)?.seq))
			throw new Error(`I1 ${id}: ${open.length} commands without a result`);
		for (const c of cmds) {
			const json = JSON.stringify(c);
			const was = seen.get(c.commandId);
			// I4: a command never changes; its result appears once and never changes
			if (was !== undefined) {
				const before = JSON.parse(was);
				const { result: _a, ...a } = before;
				const { result: _b, ...b } = c;
				if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`I4 ${c.commandId} changed`);
				if (before.result && JSON.stringify(before.result) !== JSON.stringify(c.result))
					throw new Error(`I4 the result of ${c.commandId} changed`);
			}
			seen.set(c.commandId, json);
			if (!c.result || c.result.outcome === "landed")
				for (const n of c.newsIds) claimed.set(n, (claimed.get(n) ?? 0) + 1);
		}
		const landed = cmds.filter((c) => c.result?.outcome === "landed");
		if (r.row(id)?.status === "delivered" && cmds.length) {
			// Delivered by its command, or, with the policy turned off, by the webhook AFTER T3's receipts proved every command rejected.
			const byWebhook = r.truth.web.some((w) => w.id === id) && cmds.every((c) => c.result?.outcome === "rejected");
			if (landed.length !== 1 && !byWebhook)
				throw new Error(`I3 ${id} delivered with ${landed.length} landed commands`);
			for (const n of landed[0]?.newsIds ?? [])
				if (!r.store.wakes.isDelivered(n)) throw new Error(`I3 news ${n} of ${id} not delivered`);
		}
		if (landed.length > 1) throw new Error(`I3 ${id} has ${landed.length} landed commands`);
		const held = new Set(r.store.wakes.held().map((h) => h.deliveryId));
		for (const c of cmds)
			if (!c.result)
				for (const n of c.newsIds) if (held.has(n)) throw new Error(`I2 claimed news ${n} is visible as held`);
		const accepted = r.truth.messages.filter((m) => cmds.some((c) => commandSeed(id, c.seq) === m.seed));
		if (accepted.length > 1) throw new Error(`M1 wake ${id} is ${accepted.length} messages in T3`);
	}
	for (const [n, k] of claimed) if (k > 1) throw new Error(`I2 news ${n} is claimed ${k} times`);
	for (const id of news) {
		const webCarriers = new Set(r.truth.web.filter((m) => newsIn(m.text, id)).map((m) => m.id));
		const n = r.truth.messages.filter((m) => newsIn(m.text, id)).length + webCarriers.size;
		if (n > 1) throw new Error(`M1 news ${id} is in ${n} messages in T3`);
	}
	for (const w of r.truth.web) {
		const cmds = r.store.fresh.commands(w.id);
		if (cmds.some((c) => !c.result || c.result.outcome === "landed"))
			throw new Error(`M2 ${w.id} went by the webhook with a live command`);
	}
	const counts = new Map<string, number>();
	// The lane's own alarms (the webhook path's preflight alarms repeat per outage, as they always did).
	for (const k of r.alerts.filter((k) =>
		/^wake-(crashing|rejected|unresolved|news-cancelled|news-unconfirmed)/.test(k),
	))
		counts.set(k, (counts.get(k) ?? 0) + 1);
	for (const [k, n] of counts) if (n > 1) throw new Error(`A1 the alert ${k} ran ${n} times`);
	if (final) checkEnd(r, wakes, news);
}

function checkEnd(r: FreshRig, wakes: string[], news: string[]): void {
	for (const row of r.store.wakes.rows("pending"))
		throw new Error(`F ${row.deliveryId} is still pending after the drain`);
	for (const id of wakes) {
		const row = r.row(id);
		const cmds = r.store.fresh.commands(id);
		if (row?.status === "dead_letter" && cmds.some((c) => !c.result) && !r.alerts.includes(`wake-crashing:${id}`))
			throw new Error(`A1 poison wake ${id} raised no alarm`);
	}
	// Kept for the operator, never lost: claimed by a command T3 has not answered, or bound into a row that was dead-lettered or cancelled.
	const kept = new Set([
		...r.store.fresh.webhookClaims().map(({ item }) => item),
		...r.store.fresh
			.unresolved()
			.filter((c) => r.row(c.deliveryId)?.status !== "delivered")
			.flatMap((c) => c.newsIds),
		...[...r.store.wakes.rows("dead_letter"), ...r.store.wakes.rows("cancelled")].flatMap((row) =>
			row.members.map((m) => m.deliveryId),
		),
	]);
	for (const n of news)
		if (!r.store.wakes.isDelivered(n) && !kept.has(n))
			throw new Error(`F news ${n} is neither delivered nor kept for the operator`);
	for (const c of r.store.fresh.unresolved()) {
		const w = r.row(c.deliveryId)?.status;
		if (w === "cancelled" && c.newsIds.length && !r.alerts.includes(`wake-news-cancelled:${c.deliveryId}:${c.seq}`))
			throw new Error(`F the cancel of ${c.deliveryId} named its news in no alarm`);
	}
	for (const { item, wake } of r.store.fresh.webhookClaims())
		if (!r.alerts.some((k) => k.startsWith(`wake-news-unconfirmed:${wake}:`)))
			throw new Error(`F ${item} is reserved by the ended webhook wake ${wake} and named in no alarm`);
}

/** What the schedules actually exercised: a model that never reaches a state proves nothing about it. */
const coverage = new Map<string, number>();
const hit = (k: string) => coverage.set(k, (coverage.get(k) ?? 0) + 1);
function tally(r: FreshRig): void {
	for (const e of r.events) hit(e.e);
	for (const k of r.alerts) hit(`alert:${k.split(":")[0]}`);
	for (const row of r.store.wakes.rows("all")) hit(`status:${row.status}`);
	for (const c of r.store.fresh.unresolved()) hit(c.newsIds.length ? "unresolved-with-news" : "unresolved");
}
const MUST_REACH = [
	"wake-command-minted",
	"wake-command-landed",
	"wake-command-rejected",
	"wake-command-failed",
	"fresh-start-refused",
	"alert:wake-crashing",
	"alert:wake-rejected",
	"alert:wake-news-cancelled",
	"alert:wake-news-unconfirmed",
	"status:delivered",
	"status:dead_letter",
	"status:cancelled",
	"unresolved-with-news",
];

async function schedule(seed: number): Promise<void> {
	const g = prng(seed);
	const r = freshRig({ max: 1 + g.int(3) });
	r.world.busy = true;
	const trace: string[] = [];
	const wakes: string[] = [];
	const news: string[] = [];
	const say = (s: string) => trace.push(s);
	const m: Model = { wakes, news, seen: new Map(), say };
	try {
		for (let i = 0; i < STEPS; i++) {
			step(r, g, m);
			await r.pass();
			if (r.inst.dead) r.restart();
			check(r, m, false);
		}
		say("heal and drain");
		r.world.busy = false;
		r.world.notReady.clear();
		r.world.crashOn.clear();
		r.plan.t3.length = 0;
		r.plan.web.length = 0;
		r.world.beforeReply = undefined;
		r.restart();
		for (let i = 0; i < 60; i++) {
			await r.pass();
			if (r.inst.dead) r.restart();
			r.advance(16 * 60_000);
			if (!r.store.wakes.rows("pending").length && !r.store.wakes.held().length) break;
		}
		// The pass after the last wake ends is the one that names what it left reserved.
		await r.pass();
		check(r, m, true);
		tally(r);
	} catch (e) {
		throw new Error(
			`model seed=${seed} failed: ${(e as Error).message}\nschedule so far:\n  ${trace.join("\n  ")}\nalerts: ${r.alerts.join(", ")}\ncommands: ${JSON.stringify(wakes.map((id) => [id, r.row(id)?.status, r.row(id)?.attempts, r.store.fresh.commands(id).map((c) => [c.seq, c.result?.outcome ?? "open"])]))}\nwebhook: ${r.truth.web.map((w) => w.id).join(", ")}\nevents: ${r.events
				.slice(-40)
				.map((x) => `${x.e}:${String(x.id)}`)
				.join(" ")}`,
		);
	} finally {
		r.close();
	}
}

type G = ReturnType<typeof prng>;
type Model = { wakes: string[]; news: string[]; seen: Snapshot; say: (s: string) => void };

/** One random step of the world. */
function step(r: FreshRig, g: G, c: Model): void {
	const kind = g.weighted([
		["wake", 20],
		["handoff", 3],
		["news", 14],
		["plan", 14],
		["advance", 14],
		["restart", 5],
		["busy", 3],
		["crash", 10],
		["cancel", 4],
		["retry", 4],
		["switch", 2],
		["poison", 2],
		["policy", 4],
		["notready", 3],
	] as const);
	if (kind === "wake" || kind === "handoff") {
		const id = `w${c.wakes.length}`;
		c.wakes.push(id);
		r.enqueue(id, kind === "handoff" ? "handoff" : "needs_input");
		c.say(`${kind} ${id}`);
	} else if (kind === "news") {
		const id = `n${c.news.length}`;
		c.news.push(id);
		r.hold(id);
		c.say(`news ${id}`);
	} else if (kind === "plan") {
		const p = g.weighted(T3_PLANS);
		r.plan.t3.push(p);
		if (g.next() < 0.3) r.plan.web.push(g.pick(["fail", "refused"] as const));
		c.say(`t3 plan ${p}`);
	} else if (kind === "advance") {
		const by = g.pick([20_000, 40_000, 90_000, 5 * 60_000, 20 * 60_000]);
		r.advance(by);
		c.say(`advance ${by}`);
	} else if (kind === "restart") {
		r.restart();
		c.say("restart");
	} else if (kind === "busy") {
		r.world.busy = !r.world.busy;
		c.say(`busy ${r.world.busy}`);
	} else if (kind === "crash") {
		const s = g.pick(CRASH_STEPS);
		r.crashAt(s, 1 + g.int(2));
		c.say(`crash armed at ${s}`);
	} else stepOperator(r, g, c, kind);
}

function stepOperator(r: FreshRig, g: G, c: Model, kind: string): void {
	const pick = (status: string) => c.wakes.filter((id) => r.row(id)?.status === status);
	if (kind === "cancel" && pick("pending").length) {
		const id = g.pick(pick("pending"));
		r.cancel(id);
		c.say(`cancel ${id}`);
	} else if (kind === "retry" && pick("dead_letter").length) {
		const id = g.pick(pick("dead_letter"));
		r.retry(id);
		c.say(`retry ${id}`);
	} else if (kind === "switch" && r.store.steward.maxGen() < 3) {
		r.switchSteward(`steward-${r.store.steward.maxGen() + 1}`);
		c.say("steward switch");
	} else if (kind === "poison" && c.wakes.length) {
		const id = g.pick(c.wakes);
		r.world.crashOn.add(id);
		c.say(`poison ${id}`);
	} else if (kind === "policy") {
		r.world.policy = r.world.policy === "off" ? "every-wake" : "off";
		c.say(`policy ${r.world.policy} from the next start`);
	} else if (kind === "notready" && c.wakes.length) {
		const id = g.pick(c.wakes);
		if (r.world.notReady.has(id)) r.world.notReady.delete(id);
		else r.world.notReady.set(id, g.pick(["busy", "auth", "unreachable", "quota"] as const));
		c.say(`preflight ${id}: ${r.world.notReady.get(id) ?? "ready"}`);
	}
}

test(`the fresh lane keeps its invariants over ${SCHEDULES} random schedules (seeds ${BASE_SEED}..${BASE_SEED + SCHEDULES - 1})`, async () => {
	for (let i = 0; i < SCHEDULES; i++) await schedule(BASE_SEED + i);
	console.log(
		`relay-fresh-model: ${SCHEDULES} schedules of ${STEPS} steps passed (seeds ${BASE_SEED}..${BASE_SEED + SCHEDULES - 1})`,
	);
	expect(SCHEDULES).toBeGreaterThan(0);
	if (SCHEDULES >= 300) for (const k of MUST_REACH) expect([k, coverage.get(k) ?? 0]).not.toEqual([k, 0]);
}, 900_000);
