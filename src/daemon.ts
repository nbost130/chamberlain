import { execFileSync } from "node:child_process";
/**
 * Chamberlain's daemon: the engine (src/core/engine/engine.ts) wired to the real world. Every server in servers.json is served
 * by the adapter it names (src/adapters/index.ts); the Steward's own server's adapter wakes the Steward.
 * Config dir: ~/.config/chamberlain/ (CHAMBERLAIN_CONF), state dir: ~/.local/state/chamberlain/ (CHAMBERLAIN_STATE).
 * It is the one relay that sends wakes (core/delivery/relay.ts), so one daemon runs per state directory: a second exits 5 (core/delivery/singleton.ts).
 */

import { adapterNames, loadServers, makeAdapter } from "./adapters/index.ts";
import { investigatorFor } from "./adapters/t3/investigator.ts";
import { prefetchReceipts, RECEIPT_WORKER_ARG, runReceiptWorker } from "./adapters/t3/receipts-async.ts";
import { t3StateDbPath } from "./adapters/t3/settings.ts";
import { postQuestion } from "./ask.ts";
import { parseActiveHold } from "./core/config/active-hold-config.ts";
import { alertCommand, CONF, STATE, selfArgv, selfCommand } from "./core/config/config.ts";
import { cfg, setting } from "./core/config/layout.ts";
import { startup } from "./core/config/migrate.ts";
import { DEFAULT_WAKE_DEBOUNCE_MS } from "./core/decide/hold.ts";
import { checkFreshStart, recordFreshStart } from "./core/delivery/fresh-start.ts";
import {
	holdRelayLock,
	RelayDatabaseLinkedError,
	type RelayLock,
	RelayRunningError,
} from "./core/delivery/singleton.ts";
import { readOperator } from "./core/desk/alert-desk-prompt.ts";
import { createEngine } from "./core/engine/engine.ts";
import { preparePrConfig } from "./core/engine/engine-prepare-pr.ts";
import { networkFilesystem, RelayLockUnavailableError } from "./core/flock.ts";
import { ghRead } from "./core/gh.ts";
import { type Logger, logFor } from "./core/log.ts";
import { startReconciler } from "./core/obs/ledger.ts";
import { maintain } from "./core/ops/maintain.ts";
import { overheadSettings, ownThreads } from "./core/overhead/settings.ts";
import { overheadTicker } from "./core/overhead/tick.ts";
import {
	DEFAULT_FRESH_TOKENS,
	ensureFreshFiles,
	type FreshConfig,
	parseFreshPolicy,
} from "./core/steward/fresh-context.ts";
import { evidenceCandidates, evidencePass } from "./core/steward/steward-evidence.ts";
import { checkSwitchNotice } from "./core/steward/steward-notice.ts";
import { recoverSteward, recoveryReceiptCandidates } from "./core/steward/steward-recover.ts";
import { transferPass } from "./core/steward/steward-transfer.ts";
import { defaultStore } from "./core/store/default-store.ts";
import { checkTool } from "./desk-allowlist.ts";
import { SWEEP_PROMPT_FILE } from "./embedded.ts";
import { startModules } from "./modules/index.ts";
import { listRunningRunIdsFromStateDb, parkedSinceFromStateDb } from "./prepare-pr-nm-state.ts";

/** Runs the daemon until it is stopped, or serves one internal receipt request over stdin. */
export async function main(argv: string[] = process.argv.slice(2)) {
	if (argv[0] === RECEIPT_WORKER_ARG) return runReceiptWorker();
	const store = defaultStore();
	const log = logFor(store);
	const lock = takeRelayLock(store, log);
	const netfs = networkFilesystem(STATE);
	if (netfs) {
		console.error(
			`chamberlain: warning: the state directory is on a network filesystem (${netfs}). SQLite and the one-relay lock are not reliable there; this is unsupported. Use a local directory (CHAMBERLAIN_STATE).`,
		);
		log("state-on-network-filesystem", { fs: netfs });
	}
	// Refuse a file from a newer Chamberlain, and upgrade older ones, before anything reads them.
	startup({ migrate: true, log });
	const fresh = startFreshContext(store, log);
	/** Bound once the engine exists; recovery/notice before that no-ops until raise is wired. */
	let raise: (key: string, title: string, summary: string) => void = () => {};
	await startStewardRecovery(store, log, (k, t, s) => raise(k, t, s));
	// The optional modules whose section of config.json turns them on (none by default: a module that is off starts nothing and makes no file).
	const modules = startModules({ conf: CONF, state: STATE, log });
	process.on("exit", () => modules.stop());
	maintain(store);
	// The ledger's events: one pass soon after start (the backfill, the first time) and one an hour, from a read-only open of chamberlain.db.
	startReconciler(store);
	setInterval(() => {
		try {
			maintain(store);
		} catch (e) {
			log("maintain-error", { error: String(e).slice(0, 200) });
		}
	}, 24 * 3600_000);

	const servers = makeServers(store, log, fresh, (k, t, s) => raise(k, t, s));

	const engine = createEngine(engineDeps({ store, log, lock, servers, fresh }));
	raise = engine.alarm;
	log("adapters", { registered: adapterNames(), serving: servers.map((x) => `${x.server.name}:${x.server.adapter}`) });
	await engine.start();
}

async function startStewardRecovery(
	store: ReturnType<typeof defaultStore>,
	log: Logger,
	raise: (key: string, title: string, summary: string) => void,
): Promise<void> {
	// Steward switch recovery (§2.7): seed, clear attempt_gen, adopt, mirror, evidence, transfer — before modules/engine.
	const t3db = t3StateDbPath();
	const transferMaxAgeMs = setting("stewardTransferMaxAgeMs", CONF);
	const findStartupReceipt = await prefetchReceipts(t3db, [...recoveryReceiptCandidates(store)]);
	recoverSteward({
		store,
		conf: CONF,
		log,
		findReceipt: (c) => findStartupReceipt({ ...c, threads: undefined }),
		alarm: raise,
		transferMaxAgeMs,
	});
	let evidenceRunning = false;
	setInterval(async () => {
		if (evidenceRunning) return;
		evidenceRunning = true;
		try {
			const find = await prefetchReceipts(t3db, [...evidenceCandidates(store)]);
			evidencePass(store, find);
			const { expired } = transferPass(store, Date.now(), transferMaxAgeMs);
			if (expired) log("steward-transfer-expired", { expired });
			checkSwitchNotice(store, raise);
		} catch (e) {
			log("steward-pass-error", { error: String(e).slice(0, 200) });
		} finally {
			evidenceRunning = false;
		}
	}, 30_000);
}

/** The adapters, made before the engine that raises their alarms, so the alarm is bound once the engine exists; each gets the one frozen freshContext. */
function makeServers(
	store: ReturnType<typeof defaultStore>,
	log: Logger,
	fresh: Readonly<FreshConfig>,
	alarm: (key: string, title: string, summary: string) => void,
) {
	return loadServers(CONF).map((server) => ({
		server,
		adapter: makeAdapter(server, { conf: CONF, state: STATE, store, log, alarm, freshContext: fresh }),
	}));
}

/** The relay's flock on the state directory, held for this process's life: the operating system lets one process hold it, and frees it when this one dies. A refusal is logged and exits. */
function takeRelayLock(store: ReturnType<typeof defaultStore>, log: Logger): RelayLock {
	try {
		return holdRelayLock(store.path);
	} catch (e) {
		if (e instanceof RelayLockUnavailableError) {
			console.error(`chamberlain: ${e.message}`);
			log("relay-lock-unavailable", { error: e.message.slice(0, 200) });
			process.exit(1);
		}
		if (e instanceof RelayDatabaseLinkedError) {
			console.error(`chamberlain: ${e.message}`);
			log("relay-database-linked", { db: e.db, links: e.links });
			process.exit(1);
		}
		if (!(e instanceof RelayRunningError)) throw e;
		console.error(`chamberlain: ${e.message}`);
		log("relay-refused", { lock: e.lock });
		process.exit(5);
	}
}

/** The overhead monitor's tick, or none when `overhead.enabled` is not true: the section's limits, the Steward's model from `models.steward`, GitHub and the LifeOS database as read-only inputs, and the T3 launch for the investigator when it is configured (model and project). */
function overheadTick(store: ReturnType<typeof defaultStore>, log: Logger) {
	const { cfg, model } = overheadSettings(CONF);
	if (!cfg.enabled) return undefined;
	const { model: selection, projectId } = cfg.investigator;
	return overheadTicker({
		store,
		cfg,
		...(model ? { model } : {}),
		gh: ghRead,
		own: () => ownThreads(CONF, store),
		...(selection && projectId ? { investigator: investigatorFor(CONF, { model: selection, projectId }) } : {}),
		commands: {
			note: selfCommand("note"),
			close: `${selfCommand("overhead")} close`,
			overhead: selfCommand("overhead"),
		},
		log: (event, fields) => log(event, fields),
	});
}

/**
 * The fresh-context policy (`freshContext`: every-wake, threshold or off; default off) with its threshold (`freshContextTokens`, default 120000),
 * and the two files a fresh start reads, made if missing. See src/core/steward/fresh-context.ts.
 */
function freshContextConfig(log: Logger): Readonly<FreshConfig> {
	const { policy, unknown } = parseFreshPolicy(setting("freshContext", CONF));
	if (unknown !== undefined) log("fresh-context-unknown-policy", { value: unknown.slice(0, 40), using: policy });
	return Object.freeze({
		policy,
		thresholdTokens: setting("freshContextTokens", CONF) ?? DEFAULT_FRESH_TOKENS,
		state: STATE,
	});
}

/**
 * freshContext is read ONCE, into one frozen value that builds the adapter, the relay and the wake. A start whose mode does not match what is in flight is
 * refused before anything is written (src/core/delivery/fresh-start.ts); there is no mode switch while running.
 */
function startFreshContext(store: ReturnType<typeof defaultStore>, log: Logger): Readonly<FreshConfig> {
	const fresh = freshContextConfig(log);
	const refusal = checkFreshStart(store, fresh.policy);
	if (refusal) refuseFreshStart(refusal, log);
	recordFreshStart(store, fresh.policy);
	if (fresh.policy !== "off") ensureFreshFiles(STATE);
	return fresh;
}

/** A start the fresh-lane guard refuses (src/core/delivery/fresh-start.ts): the reason on stderr, in the log and to the operator's alert command, and exit 6. Nothing was written. */
function refuseFreshStart(refusal: { title: string; summary: string }, log: Logger): never {
	console.error(`chamberlain: ${refusal.title}\n${refusal.summary}`);
	log("fresh-start-refused", { title: refusal.title });
	const cmd = alertCommand();
	if (cmd) {
		try {
			execFileSync(cmd, ["warning", refusal.title, refusal.summary], { timeout: 30_000, stdio: "ignore" });
		} catch {
			// EMPTY_CATCH_OK: the reason is already on stderr and in the log; an alert command that fails changes nothing about the refusal.
		}
	}
	process.exit(6);
}

/** What the engine is made of: the real config, the lock, the store and the servers, and the daemon's own settings and hooks. */
function engineDeps(ctx: {
	store: ReturnType<typeof defaultStore>;
	log: Logger;
	lock: RelayLock;
	servers: Parameters<typeof createEngine>[0]["servers"];
	fresh: Readonly<FreshConfig>;
}): Parameters<typeof createEngine>[0] {
	const { store, log, lock, servers, fresh } = ctx;
	return {
		conf: CONF,
		lock,
		store,
		servers,
		dry: process.env.CHAMBERLAIN_DRY === "1",
		// Stalled-thread recovery is OFF until `recover` (CHAMBERLAIN_RECOVER=1 or config.json, src/core/ops/recover.ts): merging it changes nothing until it is turned on.
		recover: setting("recover", CONF) === true,
		// The Steward's token usage per wake is OFF until `stewardTokens` (CHAMBERLAIN_STEWARD_TOKENS=1 or config.json, src/core/steward/steward-tokens.ts).
		stewardTokens: setting("stewardTokens", CONF) === true,
		exclude: setting("exclude", CONF) ?? [],
		// The overhead monitor: measures once a day, and opens one investigator thread when a threshold is crossed (src/core/overhead/tick.ts).
		overheadTick: overheadTick(store, log),
		// Fewer Steward turns, never fewer decisions: the full rights ride inside the next wake instead of a wake of their own (`rightsInline`),
		// and idle turn ends, notes and sweeps wait `wakeDebounceMs` for company so they go as one digest. Each is off with false / 0.
		relay: {
			rightsInline: setting("rightsInline", CONF) !== false,
			// The same frozen value the adapter was built from: the relay and the Steward's wake can never disagree about the mode.
			freshContext: fresh,
			...(setting("rightsNoticeRetries", CONF) !== undefined
				? { noticeRetries: setting("rightsNoticeRetries", CONF) as number }
				: {}),
			debounceMs: setting("wakeDebounceMs", CONF) ?? DEFAULT_WAKE_DEBOUNCE_MS,
			preflightAlarmAfterMs: setting("preflightAlarmAfterMs", CONF),
		},
		// What the Alert Desk ran is replayed through the same allowlist its hook runs, with the operator's settings read again for each pass.
		// A record does not say which directory a call ran in, so the replay does not judge where git ran (the hook did, live).
		deskCheck: (env) => {
			const operator = readOperator(CONF);
			return ({ tool, input }) => checkTool(tool, input, { env, operator, replay: true }).ok;
		},
		// A question card in a thread the principal is writing in waits `activeHold.windowMinutes` for them before it wakes the Steward (on by default).
		activeHold: parseActiveHold(cfg(CONF, "activeHold")),
		log,
		// A snoozed urgent question that returns is shown where the operator reads, in the pinned view like a new one (ask.ts).
		post: postQuestion,
		sweepPromptFile: SWEEP_PROMPT_FILE,
		// The held ledger closes holds whose PR, issue or branch is done (src/core/decide/hold-reconcile.ts).
		gh: ghRead,
		// prepare-pr reads no-mistakes state.sqlite outside core (bun:sqlite boundary); stateDb from sweep.preparePr.
		preparePrNm: {
			listRunning: (workingPath) => listRunningRunIdsFromStateDb(preparePrConfig(CONF).stateDb, workingPath),
			parkedSinceOf: (runIds) => parkedSinceFromStateDb(preparePrConfig(CONF).stateDb, runIds),
		},
		// The Steward-health hand-off question goes through ask.ts like any other, asked only when the adapter cannot start the hand-off itself.
		// A live alarm recurs by nature, so it is never "already settled": the daemon says so, and the question records it.
		ask: async (raw) => {
			const child = Bun.spawn(
				[...selfArgv("ask"), JSON.stringify({ notSettled: "raised by the daemon: a live system alarm", ...raw })],
				{ stdout: "ignore", stderr: "ignore" },
			);
			if ((await child.exited) !== 0) throw Error("steward-health ask failed; queue checked again on retry");
		},
	};
}

if (import.meta.main) await main();
