/**
 * The child process of src/crash.fresh.test.ts: the REAL relay on a file-backed SQLite database with a fake T3 whose receipts live in a file, so both
 * survive the process. The test kills it for real (SIGKILL: `CHAMBERLAIN_CRASH_AT` names the step, or `POISON` names a wake whose every send kills it) and
 * starts it again. Environment: DIR (the scratch directory), WAKES (`id:kind,...` enqueued if unknown), HELD (news ids), PASSES.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { WakeResult } from "../core/delivery/deliver.ts";
import { repeatEvery } from "../core/items/notification.ts";
import { hasLoopsCutover, recordLoopsCutover } from "../core/ops/loops.ts";
import { rightsEpoch } from "../core/steward/rights-sent.ts";
import { openStore } from "../core/store/sqlite-store.ts";
import { testRelay } from "./relay.ts";

const env = process.env;
const dir = env.DIR as string;
const store = openStore(`${dir}/chamberlain.db`);
if (store.steward.maxGen() === 0)
	store.tx(() => store.steward.insertGen({ gen: 1, thread: "steward-1", wakeRef: "steward-gen-wake", createdAt: 1 }));
if (!hasLoopsCutover(store)) recordLoopsCutover(store);
if (!existsSync(`${dir}/steward-recent-conversation.md`))
	writeFileSync(`${dir}/steward-recent-conversation.md`, "- steward-recent-conversation.md: written by the Steward");

type T3 = { receipts: Record<string, { thread: string }>; messages: { seed: string; text: string }[] };
const t3Path = `${dir}/t3.json`;
const loadT3 = (): T3 =>
	existsSync(t3Path) ? JSON.parse(readFileSync(t3Path, "utf8")) : { receipts: {}, messages: [] };
const poison = new Set((env.POISON ?? "").split(",").filter(Boolean));
const log = (file: string, line: string) => appendFileSync(`${dir}/${file}`, `${line}\n`);

const stamp = () => ({
	steward: "steward-1",
	session: "s1",
	hash: "h",
	at: "now",
	full: true as const,
	epoch: rightsEpoch(store),
});
const wake = {
	ready: () => true,
	fresh: true as const,
	render: (message: string) => message,
	send: async (
		id: string,
		text: string,
		opts?: { thread?: string; command?: { seed: string } },
	): Promise<WakeResult> => {
		if (!opts?.command) {
			log("web.log", id);
			return { ok: true, status: 202 };
		}
		if (poison.has(id)) process.kill(process.pid, "SIGKILL");
		const t3 = loadT3();
		if (!t3.receipts[opts.command.seed]) {
			// T3 commits the command before it replies
			t3.receipts[opts.command.seed] = { thread: opts.thread as string };
			t3.messages.push({ seed: opts.command.seed, text });
			writeFileSync(t3Path, JSON.stringify(t3));
		}
		return { ok: true };
	},
};

const { relay } = testRelay(store, wake, {
	gate: () => "busy",
	freshContext: { policy: "every-wake", thresholdTokens: 120_000, state: dir },
	rightsInline: true,
	rightsNow: async () => ({
		steward: "steward-1",
		session: "s1",
		hash: "h",
		wake: (id: string) => ({ message: `rights for ${id}`, text: "Rights for this fixture.", stamp: stamp() }),
	}),
	log: () => {},
	// As the engine's alarm: the row in the caller's transaction, the alert once it has committed.
	alarm: (key) => {
		const { notify } = store.items.observe({
			source: "alarm",
			kind: "alarm",
			dedupKey: key,
			repeat: repeatEvery(6 * 3_600_000),
		});
		if (notify)
			store.afterCommit(() => {
				if (env.KILL_IN_ALERT === "1") process.kill(process.pid, "SIGKILL");
				log("alerts.log", key);
			});
	},
	retryAfterMs: () => 0,
	maxAttempts: 3,
});

for (const w of (env.WAKES ?? "").split(",").filter(Boolean)) {
	const [id, kind] = w.split(":");
	store.wakes.enqueue({
		deliveryId: id as string,
		message: `text of ${id}`,
		queuedAt: 1,
		kind: kind ?? "needs_input",
		rights: [{ ...stamp(), full: undefined }],
	});
}
for (const n of (env.HELD ?? "").split(",").filter(Boolean))
	store.wakes.hold({ deliveryId: n, message: `news text ${n}`, queuedAt: 1, kind: "turn_ended" });
for (let i = 0; i < Number(env.PASSES ?? 2); i++) await relay.pass();
store.close();
