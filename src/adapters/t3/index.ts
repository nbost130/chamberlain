/**
 * The T3 Code adapter: everything Chamberlain knows about T3 lives in this folder. It watches T3's shell stream with a
 * read-only token, wakes the Steward through a webhook bound to its thread, reads whether the Steward is busy from T3's
 * state database (read-only), posts questions to the configured Decisions model with T3 RPC, and, where the page has been
 * granted an operate token, answers cards and renames the Decisions thread through T3's own commands.
 */
import { existsSync, readFileSync } from "node:fs";
import type {
	Adapter,
	AdapterEntry,
	AdapterEnv,
	AdapterFactory,
	OptionalCapability,
} from "../../core/adapter/adapter.ts";
import type { Inspector } from "../../core/adapter/adapter-inspect.ts";
import { setting } from "../../core/config/layout.ts";
import type { ServerEntry } from "../../core/config/servers.ts";
import type { Gate } from "../../core/decide/hold.ts";
import { parseFreshPolicy } from "../../core/steward/fresh-context.ts";
import { WAKE_PROMPT_FILE } from "../../embedded.ts";
import { t3Brief } from "./brief.ts";
import { probeT3Builder } from "./builder-probe.ts";
import { guardDesk, guardDeskAnswer } from "./desk-policy.ts";
import { deskProjectHook, deskTurns } from "./desk-record.ts";
import { freshWake, type TransportRecord, type Transports } from "./fresh-wake.ts";
import { historyGet } from "./history.ts";
import { t3Linker } from "./links.ts";
import { t3Meter } from "./meter.ts";
import { modelWake } from "./model-wake.ts";
import { createRpcPing, createRpcWakeSend } from "./ping.ts";
import { t3Post } from "./post.ts";
import { countPrincipalMessages } from "./principal.ts";
import { queueGate, readStewardQueue } from "./queue.ts";
import { rpcWakeLanded } from "./receipts.ts";
import { type T3Server, t3Server } from "./server.ts";
import { t3BaseDir, t3StateDbPath } from "./settings.ts";
import { t3Probe } from "./steward.ts";
import { t3TitleSetter } from "./title.ts";
import { t3Transcript } from "./transcript.ts";
import { createT3Waiting } from "./waiting.ts";
import { webhookWake } from "./wake.ts";
import { T3Link } from "./watch.ts";

/** The wake's server line: how the woken thread reaches this server with the ordinary t3_* tools. */
export const t3ServerLine = (srv: { name: string; environmentId?: string }): string =>
	srv.environmentId
		? `server: ${srv.name} (linked: pass environmentId ${srv.environmentId} to the t3_* tools)`
		: `server: ${srv.name} (this server)`;

/** The server a wake says it is about when there is no servers.json: one T3 server named "local". */
export const defaultT3Server = (): ServerEntry => ({
	name: "local",
	adapter: "t3",
	origin: setting("t3Origin") ?? "http://127.0.0.1:3773",
	tokenFile: "read-token",
});

/** Every optional capability the T3 adapter implements. */
const T3_CAPABILITIES: readonly OptionalCapability[] = [
	"answer",
	"listWaiting",
	"setTitle",
	"transcriptPath",
	"inspect",
	"send",
	"stewardProbe",
	"stewardMeter",
	"compact",
	"snapshot",
	"alertDesk",
	"handoffInstruction",
	"probeBuilder",
	"threadLinks",
];

/** Idle when no thread id is known yet; otherwise what the thread's queue in T3's state database says. */
const threadGate = (id: string | undefined): Gate => (id ? queueGate(readStewardQueue(t3StateDbPath(), id)) : "idle");

function t3Inspector(link: T3Link, srv: T3Server, env: AdapterEnv): Inspector {
	return {
		...link.inspector,
		countPrincipalMessages: async (threadId, span) => {
			const { hostname } = new URL(srv.origin);
			if (!["127.0.0.1", "[::1]", "localhost"].includes(hostname))
				throw Error("operator history requires a local T3 server");
			const get = historyGet(srv.origin, () => env.readPrivate(srv.tokenFile), "error");
			return countPrincipalMessages(threadId, get, span);
		},
	};
}

const stewardProbeFor =
	(env: AdapterEnv): NonNullable<Adapter["stewardProbe"]> =>
	(threadId, limit) => {
		const id = threadId ?? env.steward();
		return id ? t3Probe(t3StateDbPath(), id, Date.now(), { base: t3BaseDir(), limit }) : { readable: true };
	};

function stewardReads(env: AdapterEnv): Pick<Adapter, "stewardProbe" | "stewardMeter" | "transcriptPath"> {
	return {
		stewardProbe: stewardProbeFor(env),
		stewardMeter: (id, since, quality) => t3Meter(t3StateDbPath(), id, since, quality),
		transcriptPath: () => t3Transcript({ dbPath: t3StateDbPath(), conf: env.conf }),
	};
}

/**
 * Which transport each wake's delivery id uses: one record per wake in the database under this adapter's own keys (a restart must not forget
 * it), or in memory without a store.
 *
 * Before #154 ALL the records lived in ONE entry, `t3:wake-transport`. A database upgraded in place still has it, so a lookup reads both shapes:
 * the wake's own key first, then the old entry. A record found only there is used as it is (one with no thread is "unknown", see fresh-wake.ts).
 * It moves to its own key the next time it is written, and the old entry is emptied as its records go.
 */
const WAKE_TRANSPORT_PREFIX = "t3:wake-transport:";
const WAKE_TRANSPORT_OLD = "t3:wake-transport";
export function wakeTransports(store: AdapterEnv["store"]): Transports {
	const memory = new Map<string, TransportRecord>();
	if (!store) {
		return {
			get: (id) => memory.get(id),
			put: (id, rec) => void memory.set(id, rec),
			sweep: (drop) => {
				for (const [id, rec] of memory) if (drop(id, rec)) memory.delete(id);
			},
		};
	}
	const { state } = store;
	const old = () => state.get<Record<string, TransportRecord>>(WAKE_TRANSPORT_OLD);
	/** Rewrites the old entry without the records `gone` names; none left, no entry. */
	const prune = (gone: (id: string, rec: TransportRecord) => boolean) =>
		state.update<Record<string, TransportRecord>>(WAKE_TRANSPORT_OLD, (all) => {
			const kept = Object.entries(all ?? {}).filter(([id, rec]) => !gone(id, rec));
			return kept.length ? Object.fromEntries(kept) : undefined;
		});
	return {
		get: (id) => state.get<TransportRecord>(`${WAKE_TRANSPORT_PREFIX}${id}`) ?? old()?.[id],
		put: (id, rec) => {
			state.set(`${WAKE_TRANSPORT_PREFIX}${id}`, rec);
			if (old()?.[id]) prune((other) => other === id);
		},
		sweep: (drop) => {
			for (const key of state.keys(WAKE_TRANSPORT_PREFIX)) {
				const rec = state.get<TransportRecord>(key);
				if (rec && drop(key.slice(WAKE_TRANSPORT_PREFIX.length), rec)) state.delete(key);
			}
			if (old()) prune(drop);
		},
	};
}

const hooked = (threadId: string | undefined) => deskProjectHook(t3StateDbPath(), threadId) !== undefined;
const deskGuard = (env: AdapterEnv) => ({ conf: env.conf, desk: () => env.readPrivate("desk-thread"), hooked });

/** The Alert Desk's own webhook and thread (desk-wake-url, desk-thread), made by the operator. Without the URL nothing is drained. */
const deskLane = (env: AdapterEnv): NonNullable<Adapter["alertDesk"]> => ({
	wake: modelWake(
		webhookWake(() => env.readPrivate("desk-wake-url")),
		env.conf,
		"desk",
		{ hooked },
	),
	isBusy: (): Gate => threadGate(env.readPrivate("desk-thread")),
	turns: deskTurns(t3StateDbPath(), () => env.readPrivate("desk-thread")),
});

/** The Steward's wake: the webhook, which can also start a wake on a fresh context over RPC when the relay asks (fresh-wake.ts). */
const stewardWake = (env: AdapterEnv, srv: T3Server) =>
	freshWake(
		modelWake(
			webhookWake(() => env.readPrivate("wake-url")),
			env.conf,
			"steward",
		),
		{
			template: () => (existsSync(WAKE_PROMPT_FILE) ? readFileSync(WAKE_PROMPT_FILE, "utf8") : ""),
			steward: env.steward,
			send: createRpcWakeSend({ server: srv, conf: env.conf }),
			landed: (thread, id) => rpcWakeLanded(t3StateDbPath(), thread, id),
			transports: wakeTransports(env.store),
			enabled: () => parseFreshPolicy(setting("freshContext", env.conf)).policy !== "off",
			live: (id) => ["pending", "dead_letter"].includes(env.store?.wakes.find(id)?.status ?? ""),
			earlier: (id) => env.store?.wakes.find(id)?.lastAttemptAt !== undefined,
			log: env.log,
		},
	);

export const createT3Adapter: AdapterFactory = (env: AdapterEnv): Adapter => {
	const srv = t3Server(env.server);
	const link = new T3Link(env, srv);
	const linker = t3Linker(srv);
	const waiting = createT3Waiting({ server: srv, conf: env.conf, log: env.log, linker });
	const compactThread = guardDesk(deskGuard(env), createRpcPing({ server: srv, conf: env.conf, purpose: "compact" }));
	const wake = stewardWake(env, srv);
	const compactWake = modelWake(
		webhookWake(() => env.readPrivate("compact-url")),
		env.conf,
		"steward",
		{ canCompact: (id) => stewardProbeFor(env)(id).canCompact !== false },
	);
	return {
		id: "t3",
		capabilities: [...T3_CAPABILITIES],
		watch: (sink, signal) => link.watch(sink, signal),
		wake,
		isBusy: () => threadGate(env.steward()),
		post: t3Post(env.conf),
		answer: guardDeskAnswer(deskGuard(env), waiting.answer),
		listWaiting: waiting.listWaiting,
		// The rename needs the operate token the page grants (web.json) and the Decisions thread's id; without either it reports why.
		setTitle: async (title) => {
			const thread = env.readPrivate("decisions-thread");
			if (!thread || !srv.operateTokenFile) return "no-token";
			return t3TitleSetter(env.conf, srv.origin, srv.operateTokenFile, thread)(title);
		},
		...stewardReads(env),
		inspect: t3Inspector(link, srv, env),
		snapshot: () => link.snapshot(),
		probeBuilder: (request) => probeT3Builder(env, srv, request),
		send: guardDesk(deskGuard(env), waiting.send),
		compactThread: (id, deliveryId) => compactThread(id, "/compact", deliveryId, "daemon"),
		compact: compactWake,
		handoffInstruction: () =>
			"Run /steward-handoff now: rebuild the brief, start the fresh Steward thread and retire this one.",
		alertDesk: deskLane(env),
		threadLinks: (threadId) => linker.links(threadId),
		serverLine: () => t3ServerLine(srv),
		approvalHint: "The t3_pending_request tool cannot answer it.",
	};
};

/** The registry entry: how to make the adapter, and the lines of the Steward's hand-off that name T3's tools. */
export const t3Entry: AdapterEntry = {
	create: createT3Adapter,
	brief: t3Brief,
};
