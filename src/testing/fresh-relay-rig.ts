/**
 * The real relay and a real SQLite outbox around the fresh transport (fresh-wake.ts), with a fake T3 that remembers what REALLY reached it. Used
 * by the findings' tests and by the randomized model test: both drive the same machine and judge it by the ground truth kept here, never by what
 * the code under test says about itself.
 *
 * A process is an `Instance`. `kill()` makes it dead: every call it makes into the store throws, and its sends never answer, so nothing it does
 * afterwards can reach the database or T3, as after a SIGKILL. `restart()` kills the current one and starts a new one over the same database.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { freshWake } from "../adapters/t3/fresh-wake.ts";
import { wakeTransports } from "../adapters/t3/index.ts";
import type { CrashStep } from "../core/crash.ts";
import { setCrashHook } from "../core/crash.ts";
import { openLoopsPath, recentConversationPath } from "../core/steward/fresh-context.ts";
import { rightsEpoch } from "../core/steward/rights-sent.ts";
import type { Store } from "../core/store/store.ts";
import { testRelay } from "./relay.ts";
import { memStore } from "./store.ts";

export type RpcPlan = "ok" | "lost" | "timeout" | "refused" | "unsent" | "crash-before" | "crash-after";
export type WebPlan = "ok" | "lost" | "fail";

class Killed extends Error {}

/** Wraps a store so a dead instance can write nothing: every function it calls throws. */
function guard<T extends object>(target: T, dead: () => boolean): T {
	return new Proxy(target, {
		get(t, key) {
			const v = Reflect.get(t, key) as unknown;
			if (typeof v === "function")
				return (...args: unknown[]) => {
					if (dead()) throw new Killed();
					return (v as (...a: unknown[]) => unknown).apply(t, args);
				};
			return v && typeof v === "object" ? guard(v as object, dead) : v;
		},
	});
}

type Truth = {
	/** Sends that really started (the transport's request was begun), by wake id. */
	started: Map<string, number>;
	/** Messages that reached T3 over RPC, by thread and wake id (T3 drops a repeat of the same id). */
	rpc: { thread: string; id: string; text: string }[];
	/** Messages that reached the webhook. */
	web: { id: string; text: string }[];
};

export function freshRig(o: { max?: number; seedState?: boolean } = {}) {
	let t = 10_000;
	const root = mkdtempSync(`${tmpdir()}/chamberlain-fresh-rig-`);
	writeFileSync(openLoopsPath(root), "- Review the test queue.");
	writeFileSync(recentConversationPath(root), "The Steward is handling the test queue.");
	const store = memStore();
	const truth: Truth = { started: new Map(), rpc: [], web: [] };
	const plan = { rpc: [] as RpcPlan[], web: [] as WebPlan[] };
	const world = { busy: false, partitioned: false, thread: "new", enabled: true };
	const events: { e: string; id: unknown }[] = [];
	const alarms: string[] = [];
	const max = o.max ?? 3;
	let crashAt: { step: CrashStep; nth: number } | undefined;
	/** The send call in progress: one attempt, however many requests it makes (an RPC dispatch and then the webhook), is ONE started send. */
	let call: { began: boolean; via?: "web" | "rpc" } | undefined;
	const began = (id: string) => {
		if (!call || call.began) return;
		call.began = true;
		truth.started.set(id, (truth.started.get(id) ?? 0) + 1);
	};
	let seen = 0;
	const hang = new Promise<never>(() => {});

	type Instance = {
		dead: boolean;
		wake: ReturnType<typeof freshWake>;
		relay: ReturnType<typeof testRelay>["relay"];
		store: Store;
	};
	let inst!: Instance;

	function start(): Instance {
		const me = { dead: false } as Instance;
		const dead = () => me.dead;
		const kill = () => {
			me.dead = true;
		};
		const guarded = guard(store, dead);
		const wake = freshWake(
			{
				ready: () => true,
				prepare: async () => ({ ok: true as const }),
				send: async (id, text) => {
					began(id);
					if (call) call.via = "web";
					const p = plan.web.shift() ?? "ok";
					if (p !== "fail") truth.web.push({ id, text });
					return { ok: p === "ok", ...(p === "ok" ? { status: 202 } : {}) };
				},
			},
			{
				enabled: () => world.enabled,
				template: () => "{{body.message}}",
				steward: () => world.thread,
				send: async (thread, text, id, h) => {
					const p = plan.rpc.shift() ?? "ok";
					if (p === "unsent") return { outcome: "unsent", detail: "no connection" };
					h.onDispatch();
					began(id);
					if (call) call.via = "rpc";
					if (p === "crash-before") {
						kill();
						return hang;
					}
					if (p === "refused") return { outcome: "refused", detail: "T3 refused" };
					if (p === "timeout") return { outcome: "unknown", detail: "timed out" };
					if (!truth.rpc.some((m) => m.thread === thread && m.id === id)) truth.rpc.push({ thread, id, text });
					if (p === "crash-after") {
						kill();
						return hang;
					}
					return p === "lost" ? { outcome: "unknown", detail: "reply lost" } : { outcome: "sent", detail: "sent" };
				},
				landed: (thread, id) =>
					world.partitioned ? "unknown" : truth.rpc.some((m) => m.thread === thread && m.id === id) ? "yes" : "no",
				live: (id) => ["pending", "dead_letter"].includes(store.wakes.find(id)?.status ?? ""),
				earlier: (id) => store.wakes.find(id)?.lastAttemptAt !== undefined,
				transports: wakeTransports(guarded),
				now: () => t,
			},
		);
		const stamp = () => ({
			steward: "new",
			session: "s1",
			hash: "h",
			at: "now",
			full: true as const,
			epoch: rightsEpoch(store),
		});
		const { relay } = testRelay(guarded, wake, {
			gate: () => (world.busy ? "busy" : "idle"),
			freshContext: { policy: "every-wake", thresholdTokens: 120_000, state: root },
			rightsInline: true,
			rightsNow: async () => ({
				steward: "new",
				session: "s1",
				hash: "h",
				wake: (id: string) => ({ message: `rights for ${id}`, text: "Rights for this fixture.", stamp: stamp() }),
			}),
			log: (e, data) => events.push({ e, id: data?.deliveryId }),
			alarm: (key) => alarms.push(key),
			now: () => t,
			retryAfterMs: () => 1,
			maxAttempts: max,
		});
		Object.assign(me, { wake, relay, store: guarded });
		return me;
	}

	setCrashHook((step) => {
		// A new attempt has been counted: one attempt is ONE started send, however many requests it makes (an RPC dispatch and then the webhook).
		if (step === "attempt-counted") call = { began: false };
		if (!inst || inst.dead || !crashAt || crashAt.step !== step) return;
		// The webhook has no receipt: a crash after it accepted a post and before the commit is the documented at-least-once window (docs/DELIVERY.md),
		// which no machine can close, so it is outside the model. After an RPC, the commit's window is exactly what the ledger and the receipt close.
		if (step === "accepted" && call?.via === "web") return;
		if (++seen < crashAt.nth) return;
		crashAt = undefined;
		inst.dead = true;
		throw new Killed();
	});
	inst = start();

	const stamp = () => ({ steward: "new", session: "s1", hash: "h", at: "now", epoch: rightsEpoch(store) });
	const row = (id: string) => store.wakes.find(id);

	return {
		store,
		truth,
		plan,
		world,
		events,
		alarms,
		max,
		root,
		get inst() {
			return inst;
		},
		get wake() {
			return inst.wake;
		},
		now: () => t,
		advance: (by: number) => {
			t += by;
		},
		row,
		/** The real SQLite outbox: a wake, immediate unless it is held news. */
		enqueue: (id: string, kind = "needs_input") =>
			store.wakes.enqueue({ deliveryId: id, message: `text of ${id}`, queuedAt: t, kind, rights: [stamp()] }),
		hold: (id: string) =>
			store.wakes.hold({ deliveryId: id, message: `news text ${id}`, queuedAt: t, kind: "turn_ended" }),
		/** One relay pass; the process may die in it (a crash armed, or a send that kills it), and then the pass is abandoned, as after a SIGKILL. */
		async pass(): Promise<void> {
			const me = inst;
			const gone = new Promise<void>((resolve) => {
				const timer = setInterval(() => {
					if (me.dead) {
						clearInterval(timer);
						resolve();
					}
				}, 0);
			});
			await Promise.race([
				me.relay.pass().then(
					() => undefined,
					() => undefined,
				),
				gone,
			]);
		},
		/** Kills the next process at the nth time it reaches `step`, or at once. */
		crashAt(step: CrashStep, nth = 1) {
			crashAt = { step, nth };
			seen = 0;
		},
		kill() {
			inst.dead = true;
		},
		restart() {
			inst.dead = true;
			crashAt = undefined;
			inst = start();
		},
		close() {
			setCrashHook(undefined);
			rmSync(root, { recursive: true, force: true });
		},
	};
}
export type FreshRig = ReturnType<typeof freshRig>;
