import { freshWake, type TransportRecord, type Transports } from "../adapters/t3/fresh-wake.ts";
import type { WakeSend } from "../adapters/t3/ping.ts";
import type { WakeResult, WakeSendOptions, WakeTransport } from "../core/delivery/deliver.ts";

export const TEMPLATE = "/steward-wake\n\nhook\n\n{{body.message}}\n\nDelivery id: {{body.deliveryId}}\n";
export const FRESH = { freshContext: true, thread: "gen-thread" } satisfies WakeSendOptions;
export type Step = { outcome: WakeSend["outcome"]; dispatches?: boolean };

/** Per-wake records in a map: what the adapter keeps in the database, one record per delivery id. */
function memTransports(map = new Map<string, TransportRecord>(), writes: { id: string }[] = []): Transports {
	return {
		get: (id) => map.get(id),
		put: (id, rec) => {
			writes.push({ id });
			map.set(id, rec);
		},
		sweep: (drop) => {
			for (const [id, rec] of map) if (drop(id, rec)) map.delete(id);
		},
	};
}

/** A transport pair over ONE set of persisted records, so a "restart" is a second `make()` over the same `transports`. */
export function world(
	over: {
		rpc?: Step[];
		web?: WakeResult[];
		landed?: ("yes" | "no" | "unknown")[];
		transports?: Transports;
		enabled?: boolean;
		live?: (id: string) => boolean;
		earlier?: (id: string) => boolean;
		prepare?: WakeTransport["prepare"];
	} = {},
) {
	const webSends: { id: string; message: string; opts?: unknown }[] = [];
	const rpcSends: { thread: string; text: string; seed: string; fresh: boolean }[] = [];
	const events: string[] = [];
	const clock = { t: 1_000_000 };
	const memory = new Map<string, TransportRecord>();
	const transports: Transports = over.transports ?? memTransports(memory);
	const rpc = [...(over.rpc ?? [])];
	const web = [...(over.web ?? [])];
	const landed = [...(over.landed ?? [])];
	const landedAsked: string[] = [];
	/** What the records said at the moment each send began: the choice must already be on disk. */
	const seenAtSend: (TransportRecord | undefined)[] = [];
	const prepareCalls: (string | undefined)[] = [];
	const inner: WakeTransport = {
		ready: () => true,
		...(over.prepare
			? {
					prepare: async (t, g, id) => {
						prepareCalls.push(id);
						return (over.prepare as NonNullable<WakeTransport["prepare"]>)(t, g, id);
					},
				}
			: {}),
		send: async (id, message, opts) => {
			seenAtSend.push(transports.get(id));
			webSends.push({ id, message, opts });
			return web.shift() ?? { ok: true, status: 202 };
		},
	};
	const make = () =>
		freshWake(inner, {
			template: () => TEMPLATE,
			steward: () => "steward-thread",
			send: async (thread, text, seed, o) => {
				seenAtSend.push(transports.get(seed));
				rpcSends.push({ thread, text, seed, fresh: o.fresh });
				const step = rpc.shift() ?? { outcome: "sent" };
				if (step.dispatches ?? step.outcome !== "unsent") o.onDispatch();
				return { outcome: step.outcome, detail: step.outcome };
			},
			landed: (thread) => {
				landedAsked.push(thread);
				return landed.shift() ?? "no";
			},
			...("enabled" in over ? { enabled: () => over.enabled !== false } : {}),
			...(over.live ? { live: over.live } : {}),
			...(over.earlier ? { earlier: over.earlier } : {}),
			transports,
			now: () => clock.t,
			log: (e) => events.push(e),
		});
	return {
		wake: make(),
		make,
		webSends,
		rpcSends,
		events,
		clock,
		transports,
		memory,
		/** Every record on disk, by delivery id. */
		records: () => Object.fromEntries(memory),
		seenAtSend,
		landedAsked,
		prepareCalls,
	};
}
