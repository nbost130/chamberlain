/** The small parts of the fresh-lane test rig (fresh-relay-rig.ts): what a fake T3 can do, a store that a killed process cannot write through, and what really reached T3. */

/**
 * What the fake T3 does with a command it has no receipt for: `ok` accepts it; `lost` accepts it and the reply never comes back; `reject` rejects it
 * (its first answer is an ordinary error, as T3's is, and the receipt then says rejected); `error` answers an error and writes no receipt (a mode
 * ceiling, a typed refusal); `down` is a connection that fails before T3 sees anything; `crash-before` and `crash-after` kill the daemon around T3's commit.
 */
export type T3Plan = "ok" | "lost" | "reject" | "error" | "down" | "crash-before" | "crash-after";
/** What the webhook does with a POST: `ok` takes it, `fail` ends in doubt (a timeout, a 500), `refused` proves it took nothing (a 503). */
export type WebPlan = "ok" | "fail" | "refused";

export class Killed extends Error {}

/** Wraps a store so a dead instance can write nothing: every function it calls throws. */
export function guard<T extends object>(target: T, dead: () => boolean, wrapTx?: <R>(run: () => R) => R): T {
	return new Proxy(target, {
		get(t, key) {
			const v = Reflect.get(t, key) as unknown;
			if (typeof v === "function")
				return (...args: unknown[]) => {
					if (dead()) throw new Killed();
					const call = () => (v as (...a: unknown[]) => unknown).apply(t, args);
					// The store's own `tx`, which is what the relay's transactions go through: the probe kills right after an outermost one commits.
					return key === "tx" && wrapTx ? wrapTx(call) : call();
				};
			return v && typeof v === "object" ? guard(v as object, dead) : v;
		},
	});
}

type Receipt = { thread: string; status: "accepted" | "rejected" };
export type Truth = {
	/** T3's receipts by command seed. */
	receipts: Map<string, Receipt>;
	/** The messages T3 really holds, by thread: one per accepted command (a replay adds none). */
	messages: { thread: string; seed: string; text: string }[];
	/** Every command request that reached T3 (replays included), in order. */
	requests: { thread: string; seed: string; text: string }[];
	/** Posts that reached the webhook. */
	web: { id: string; text: string }[];
};
