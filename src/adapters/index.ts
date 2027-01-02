/**
 * The adapter registry. Adding a backend is one new folder under src/adapters/ and one line here:
 *
 *   myBackend: myBackendEntry,
 *
 * A server in servers.json picks its adapter by name (`"adapter": "t3"`, the default). The core never imports this file's
 * adapters directly: it is handed an Adapter, and only the entry points (daemon, page, tools) read the registry.
 */

import type { Adapter, AdapterEntry, AdapterEnv } from "../core/adapter/adapter.ts";
import type { AdapterCommand } from "../core/adapter/adapter-entry.ts";
import { CONF, STATE } from "../core/config/config.ts";
import { readNamed, thread } from "../core/config/layout.ts";
import { homeServer, parseServers, readServers, type ServerEntry } from "../core/config/servers.ts";
import { SCHEMA_VERSION } from "../core/store/schema.ts";
import { claudeEntry } from "./claude-code/index.ts";
import { defaultT3Server, t3Entry } from "./t3/index.ts";

const ADAPTERS: Record<string, AdapterEntry> = {
	t3: t3Entry,
	"claude-code": claudeEntry,
};

/** The registered adapter names, for messages. */
export const adapterNames = () => Object.keys(ADAPTERS);

/** The entry for a name, or an error that lists the registered ones. */
export function adapterEntry(name: string): AdapterEntry {
	const e = Object.hasOwn(ADAPTERS, name) ? ADAPTERS[name] : undefined;
	if (!e) throw Error(`unknown adapter "${name}" (registered: ${adapterNames().join(", ")})`);
	return e;
}

/** The entry for a name, or undefined: for a tool that skips a server it knows nothing about. */
export const findEntry = (name: string): AdapterEntry | undefined =>
	Object.hasOwn(ADAPTERS, name) ? ADAPTERS[name] : undefined;

/**
 * The adapter that serves `server` (by name), or with no name the home server. Undefined for a name the server list does not hold.
 * A config that cannot be read counts as "t3", whose tools report it. `doc` is a config.json that failed to parse as a whole:
 * its server list is still read.
 */
export function adapterNameFor(conf?: string): string;
export function adapterNameFor(conf: string, server: string, doc?: Record<string, unknown>): string | undefined;
export function adapterNameFor(conf = CONF, server?: string, doc?: Record<string, unknown>): string | undefined {
	try {
		const servers = doc?.servers
			? parseServers({ schemaVersion: SCHEMA_VERSION, servers: doc.servers })
			: loadServers(conf);
		return (server === undefined ? homeServer(servers) : servers.find((s) => s.name === server))?.adapter;
	} catch {
		return "t3";
	}
}

/** The daemon's worker for `arg`, when an adapter has one. */
export const receiptWorker = (arg: string | undefined) =>
	Object.values(ADAPTERS).find((e) => e.receipts?.workerArg === arg)?.receipts;

/**
 * A backend's own command (`chamberlain peek` ...). With no configured server of that backend it says so and exits 1; a config that
 * cannot be read runs the command, which reports the problem itself.
 */
export async function adapterCommand(command: string, conf = CONF): ReturnType<AdapterCommand> {
	const setup = Object.values(ADAPTERS).find((e) => e.setupCommands?.[command])?.setupCommands?.[command];
	if (setup) return setup();
	const [name, load] =
		Object.entries(ADAPTERS)
			.map(([n, e]) => [n, e.commands?.[command]] as const)
			.find(([, c]) => c) ?? [];
	if (!load) throw Error(`no adapter has a command "${command}"`);
	let configured = true;
	try {
		configured = loadServers(conf).some((s) => s.adapter === name);
	} catch {
		// EMPTY_CATCH_OK: the command reads the same config and says what is wrong with it.
	}
	if (configured) return load();
	return {
		main: () => {
			console.error(`chamberlain ${command}: needs a ${name} server, and config.json lists none`);
			return 1;
		},
	};
}

/** The `servers` list of config.json, or one T3 server named "local" at `t3Origin` (CHAMBERLAIN_T3_ORIGIN) with its token in the `read-token` secret. */
export const loadServers = (conf = CONF): ServerEntry[] => readServers(conf) ?? [defaultT3Server()];

export type EnvParts = {
	conf?: string;
	state?: string;
	store?: AdapterEnv["store"];
	log?: AdapterEnv["log"];
	alarm?: AdapterEnv["alarm"];
	/** The daemon's one frozen read of the fresh-context policy (AdapterEnv.freshContext). */
	freshContext?: AdapterEnv["freshContext"];
};
/** The environment an adapter for `server` runs in: the directories, the Steward's thread, and the private files. */
function adapterEnv(server: ServerEntry, p: EnvParts = {}): AdapterEnv {
	const conf = p.conf ?? CONF;
	const store = p.store;
	return {
		server,
		conf,
		state: p.state ?? STATE,
		...(store ? { store } : {}),
		log: p.log ?? (() => {}),
		alarm: p.alarm ?? (() => {}),
		...(p.freshContext ? { freshContext: p.freshContext } : {}),
		// MAX(gen)'s thread when generations exist; else config.json threads.steward. Shared *.steward names are never read.
		steward: () => store?.steward.current()?.thread ?? thread(conf, "steward"),
		readPrivate: (name) => readGenPrivate(conf, store, name),
	};
}

/** Resolve wake-url / compact-url from the current generation's immutable refs when seeded. */
function readGenPrivate(conf: string, store: AdapterEnv["store"] | undefined, name: string): string | undefined {
	if (store && (name === "wake-url" || name === "compact-url")) {
		const g = store.steward.current();
		if (g) {
			const ref = name === "wake-url" ? g.wakeRef : g.compactRef;
			return ref ? readNamed(conf, ref) : undefined;
		}
	}
	return readNamed(conf, name);
}

/** One adapter for one server entry, by the name the entry gives. */
export const makeAdapter = (server: ServerEntry, p: EnvParts = {}): Adapter =>
	adapterEntry(server.adapter).create(adapterEnv(server, p));

/** The server the Steward runs on and its adapter: what wakes, the busy check and `ask` go through. */
export function homeAdapter(p: EnvParts = {}): { server: ServerEntry; adapter: Adapter } {
	const server = homeServer(loadServers(p.conf));
	return { server, adapter: makeAdapter(server, p) };
}
