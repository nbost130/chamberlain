/**
 * The real relay and a real SQLite outbox around the fresh lane, with a fake T3 that implements T3's receipt rules (a command id is looked up before
 * anything else: an accepted one replays as success with no second message, a rejected one answers "previously rejected", an accepted one for another
 * thread is a conflict) and remembers what REALLY reached it. The randomized model and the findings' tests judge the machine by that ground truth, never
 * by what the code under test says about itself.
 *
 * A process is an `Instance`. `kill()` makes it dead: every call it makes into the store throws, so nothing it does afterwards can reach the database
 * or T3, as after a SIGKILL. `restart()` kills the current one and starts a new one over the same database.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { type CrashStep, setCrashHook } from "../core/crash.ts";
import { commandSeed, type WakeResult } from "../core/delivery/deliver.ts";
import { checkFreshStart, recordFreshStart } from "../core/delivery/fresh-start.ts";
import { type PrepareReason, preparationFailed } from "../core/delivery/preflight.ts";
import type { Relay } from "../core/delivery/relay.ts";
import { repeatEvery } from "../core/items/notification.ts";
import { recordLoopsCutover } from "../core/ops/loops.ts";
import { type FreshPolicy, recentConversationPath } from "../core/steward/fresh-context.ts";
import { rightsEpoch } from "../core/steward/rights-sent.ts";
import type { Store } from "../core/store/store.ts";
import { guard, Killed, type T3Plan, type Truth, type WebPlan } from "./fresh-rig-parts.ts";
import { testRelay } from "./relay.ts";
import { memStore } from "./store.ts";

export function freshRig(o: { max?: number; policy?: FreshPolicy } = {}) {
	let t = 10_000;
	const root = mkdtempSync(`${tmpdir()}/chamberlain-fresh-rig-`);
	writeFileSync(recentConversationPath(root), "The Steward is handling the test queue.");
	const store = memStore();
	recordLoopsCutover(store);
	store.tx(() => store.steward.insertGen({ gen: 1, thread: "steward-1", wakeRef: "steward-gen-wake", createdAt: 1 }));
	const truth: Truth = { receipts: new Map(), messages: [], requests: [], web: [] };
	const plan = { t3: [] as T3Plan[], web: [] as WebPlan[] };
	/**
	 * `notReady`: wakes (by id) whose preflight fails for the reason named. `crashOn`: wakes whose every command send kills the daemon (a wake that
	 * crashes it each time). `noCommands`: the transport cannot render a command (no operate token or template).
	 */
	const world = {
		/** The policy the NEXT process asks to start with: turning freshContext on or off is a restart, and the guard may refuse it (`refusals`). */
		policy: o.policy ?? ("every-wake" as FreshPolicy),
		busy: false,
		/** Whether the webhook has a URL (the relay's readiness for the wakes that go by it). */
		webhookUp: true,
		noCommands: false,
		notReady: new Map<string, PrepareReason>(),
		crashOn: new Set<string>(),
		/** Runs when T3 has committed a command and before its reply goes back: a race with the operator, or a restart. */
		beforeReply: undefined as undefined | (() => void),
	};
	const events: { e: string; id: unknown; data?: Record<string, unknown> }[] = [];
	/** Alarms as the engine raises them: the item row is written in the caller's transaction, the external alert runs after the commit. */
	const alerts: string[] = [];
	const max = o.max ?? 3;
	let crashAt: { step: CrashStep; nth: number } | undefined;
	/** Kills the process right after the `at`-th outermost transaction it commits: a probe of every gap between two committed writes. */
	let commitKill: { at: number; seen: number } | undefined;
	let seen = 0;
	const hang = new Promise<never>(() => {});

	type Instance = { dead: boolean; relay: Relay; store: Store };
	let inst!: Instance;

	function start(): Instance {
		const me = { dead: false } as Instance;
		let depth = 0;
		const guarded = guard(
			store,
			() => me.dead,
			<R>(run: () => R): R => {
				depth++;
				let out: R;
				try {
					out = run();
				} finally {
					depth--;
				}
				if (depth === 0 && commitKill && ++commitKill.seen >= commitKill.at) {
					commitKill = undefined;
					me.dead = true;
					throw new Killed();
				}
				return out;
			},
		);
		const kill = () => {
			me.dead = true;
		};
		const wake = {
			ready: () => world.webhookUp,
			fresh: true as const,
			prepare: async (_thread?: string, _target?: string, id?: string) => {
				const why = id ? world.notReady.get(id) : undefined;
				return why ? preparationFailed(why) : { ok: true as const };
			},
			render: (message: string) => (world.noCommands ? undefined : message),
			send: async (
				id: string,
				text: string,
				opts?: { thread?: string; command?: { seed: string } },
			): Promise<WakeResult> => {
				if (!opts?.command) {
					const p = plan.web.shift() ?? "ok";
					if (p === "ok") truth.web.push({ id, text });
					if (p === "refused") return { ok: false, status: 503, unsent: true, counted: true };
					return { ok: p === "ok", ...(p === "ok" ? { status: 202 } : {}) };
				}
				return dispatch({ id, text, thread: opts.thread as string, seed: opts.command.seed }, kill);
			},
		};
		const { relay } = testRelay(guarded, wake, {
			gate: () => (world.busy ? "busy" : "idle"),
			freshContext: { policy: world.policy, thresholdTokens: 120_000, state: root },
			rightsInline: true,
			rightsNow: async () => ({
				steward: "steward-1",
				session: "s1",
				hash: "h",
				wake: (id: string) => ({ message: `rights for ${id}`, text: "Rights for this fixture.", stamp: stamp() }),
			}),
			log: (e, data) => events.push({ e, id: data?.deliveryId, ...(data ? { data } : {}) }),
			alarm: (key) => {
				const { notify } = guarded.items.observe({
					source: "alarm",
					kind: "alarm",
					dedupKey: key,
					repeat: repeatEvery(6 * 3_600_000),
					now: t,
				});
				if (notify) guarded.afterCommit(() => alerts.push(key));
			},
			now: () => t,
			retryAfterMs: () => 1,
			maxAttempts: max,
		});
		Object.assign(me, { relay, store: guarded });
		return me;
	}

	/** T3's dispatch: the receipt first, then what the plan says. */
	async function dispatch(
		c: { id: string; text: string; thread: string; seed: string },
		kill: () => void,
	): Promise<WakeResult> {
		truth.requests.push({ thread: c.thread, seed: c.seed, text: c.text });
		const known = truth.receipts.get(c.seed);
		if (known?.status === "rejected") return { ok: false, rejected: true, error: "previously rejected" };
		if (known) {
			if (known.thread !== c.thread) return { ok: false, error: "conflict: another thread" };
			return { ok: true };
		}
		if (world.crashOn.has(c.id)) {
			kill();
			return hang;
		}
		const p = plan.t3.shift() ?? "ok";
		if (p === "down") return { ok: false, error: "connection failed" };
		if (p === "crash-before") {
			kill();
			return hang;
		}
		if (p === "error") return { ok: false, error: "T3 refused it, with no receipt" };
		if (p === "reject") {
			truth.receipts.set(c.seed, { thread: c.thread, status: "rejected" });
			return { ok: false, error: "T3 rejected it" };
		}
		truth.receipts.set(c.seed, { thread: c.thread, status: "accepted" });
		truth.messages.push({ thread: c.thread, seed: c.seed, text: c.text });
		world.beforeReply?.();
		if (p === "crash-after") {
			kill();
			return hang;
		}
		return p === "lost" ? { ok: false, error: "timed out waiting for the reply" } : { ok: true };
	}

	setCrashHook((step) => {
		if (!inst || inst.dead || !crashAt || crashAt.step !== step) return;
		if (++seen < crashAt.nth) return;
		crashAt = undefined;
		inst.dead = true;
		throw new Killed();
	});

	const stamp = () => ({
		steward: "steward-1",
		session: "s1",
		hash: "h",
		at: "now",
		full: true as const,
		epoch: rightsEpoch(store),
	});
	/** The policy of the process that is up. */
	let running: FreshPolicy = world.policy;
	/** The reasons the guard refused a start, as the daemon would have refused it. */
	const refusals: string[] = [];
	/**
	 * A start as the daemon makes it: the guard (fresh-start.ts) first. Refused, nothing is written and the old mode stays (an operator turning the setting back,
	 * or settling the wakes it names); otherwise the mode is recorded and the process starts.
	 */
	function boot(): Instance {
		const refusal = checkFreshStart(store, world.policy);
		if (refusal) {
			refusals.push(refusal.title);
			events.push({ e: "fresh-start-refused", id: undefined });
			world.policy = running;
		} else {
			recordFreshStart(store, world.policy);
			running = world.policy;
		}
		return start();
	}
	inst = boot();
	const row = (id: string) => store.wakes.find(id);

	return {
		store,
		truth,
		plan,
		world,
		events,
		alerts,
		max,
		root,
		get inst() {
			return inst;
		},
		now: () => t,
		advance: (by: number) => {
			t += by;
		},
		row,
		/** A wake, immediate unless it is held news. */
		enqueue: (id: string, kind = "needs_input") =>
			store.wakes.enqueue({
				deliveryId: id,
				message: `text of ${id}`,
				queuedAt: t,
				kind,
				rights: [{ ...stamp(), full: undefined }],
			}),
		/** The operator's cancel and retry of a wake, as the CLI does them. */
		cancel: (id: string) => store.wakes.cancel(id, t),
		retry: (id: string) => store.wakes.retry(id),
		/** A held news item, carried by the next immediate wake. */
		hold: (id: string) =>
			store.wakes.hold({ deliveryId: id, message: `news text ${id}`, queuedAt: t, kind: "turn_ended" }),
		/** A Steward switch: a new generation on another thread. */
		switchSteward: (thread: string) => {
			const gen = store.steward.maxGen() + 1;
			store.tx(() => store.steward.insertGen({ gen, thread, wakeRef: "steward-gen-wake", createdAt: t }));
		},
		/** The command T3 holds for a wake, by seq. */
		seed: (id: string, seq = 1) => commandSeed(id, seq),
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
		/** Kills the process at the nth time it reaches `step`. */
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
			inst = boot();
		},
		refusals,
		/** Kills the process right after the nth transaction the relay commits from now on, whichever step it belongs to. */
		killAfterCommit(n: number) {
			commitKill = { at: n, seen: 0 };
		},
		/** The policy of the process that is up (a refused start leaves the old one). */
		running: () => running,
		close() {
			setCrashHook(undefined);
			rmSync(root, { recursive: true, force: true });
		},
	};
}
export type FreshRig = ReturnType<typeof freshRig>;
