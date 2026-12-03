/**
 * Fresh-context wakes (#151). The Steward is one long T3 thread, and every later model call re-reads the whole conversation, so a wake can
 * be sent with `freshContext`: a new provider session on the same thread, without the earlier conversation. What a fresh start still needs
 * is on disk: the rights and rulings (they ride in the wake, see relay-send.ts) and two small files the Steward keeps in the state directory.
 *
 *   steward-open-loops.md          every loop still open; the Steward rewrites it before each wake ends
 *   steward-recent-conversation.md the operator's last few direct messages and the Steward's replies (about 20 lines), updated after each exchange
 *
 * The policy (`freshContext` in config.json, CHAMBERLAIN_FRESH_CONTEXT):
 *   every-wake  (default) every Chamberlain wake starts fresh. The operator's own messages are not wakes, so they continue the session.
 *   threshold             a wake starts fresh only when the session's context is at or over `freshContextTokens` (default 120000).
 *   off                   no wake is sent fresh: the old behaviour, and the rollback.
 */
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from "node:fs";

export type FreshPolicy = "every-wake" | "threshold" | "off";
export const FRESH_POLICIES: readonly FreshPolicy[] = ["every-wake", "threshold", "off"];
export const DEFAULT_FRESH_POLICY: FreshPolicy = "every-wake";
export const DEFAULT_FRESH_TOKENS = 120_000;

/** What the relay needs to decide a wake: the policy, the threshold and the state directory the two files live in. */
export type FreshConfig = { policy: FreshPolicy; thresholdTokens: number; state: string };

/** Pure: the policy a setting names. An unset value is the default; a value that is none of the three is the default too, and is returned in `unknown` so the daemon can say so. */
export function parseFreshPolicy(raw: string | undefined): { policy: FreshPolicy; unknown?: string } {
	const v = raw?.trim().toLowerCase();
	if (!v) return { policy: DEFAULT_FRESH_POLICY };
	const found = FRESH_POLICIES.find((p) => p === v);
	return found ? { policy: found } : { policy: DEFAULT_FRESH_POLICY, unknown: raw as string };
}

export const openLoopsPath = (state: string): string => `${state}/steward-open-loops.md`;
export const recentConversationPath = (state: string): string => `${state}/steward-recent-conversation.md`;

/** The outcome of the policy for one wake. `tokens` is the Steward's context size when it was read. */
export type FreshDecision = { fresh: boolean; reason: string; tokens?: number };

/**
 * Pure: whether this wake starts on a fresh context. `threshold` with an unreadable size does NOT reset: a reset that nothing measured is a
 * guess, and the next wake reads again. `every-wake` needs no reading.
 */
export function freshDecision(c: FreshConfig, tokens: number | undefined): FreshDecision {
	const known = tokens !== undefined ? { tokens } : {};
	if (c.policy === "off") return { fresh: false, reason: "policy off" };
	if (c.policy === "every-wake") return { fresh: true, reason: "every wake", ...known };
	if (tokens === undefined) return { fresh: false, reason: "context size unreadable", ...known };
	return tokens >= c.thresholdTokens
		? { fresh: true, reason: `context ${tokens} is at or over ${c.thresholdTokens}`, ...known }
		: { fresh: false, reason: `context ${tokens} is under ${c.thresholdTokens}`, ...known };
}

const STARTER: Record<string, string> = {
	"steward-open-loops.md":
		"# Steward open loops\n\nOne line per loop still open: what, who owns the next step, and the next step. Rewritten by the Steward before each wake ends.\n",
	"steward-recent-conversation.md":
		"# Recent conversation with the operator\n\nThe operator's last few direct messages and your replies, about 20 lines. Updated after each exchange.\n",
};

/** Creates either file that is missing, with a header; never touches a file that exists. Mode 0600. Returns the names it created. */
export function ensureFreshFiles(state: string): string[] {
	mkdirSync(state, { recursive: true, mode: 0o700 });
	const made: string[] = [];
	for (const [name, text] of Object.entries(STARTER)) {
		const path = `${state}/${name}`;
		if (existsSync(path)) continue;
		try {
			const fd = openSync(path, "wx", 0o600);
			try {
				writeSync(fd, text);
			} finally {
				closeSync(fd);
			}
			made.push(name);
		} catch (e) {
			// A concurrent creator won the race (EEXIST): fine. Any other failure leaves the pointer valid, and the Steward writes the file itself.
			if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
		}
	}
	return made;
}

/** Pure: the block a fresh wake carries, after the rights: where the two files are and the two rules that keep them current. */
export function freshPointer(state: string): string {
	return [
		"[chamberlain] fresh context: this wake starts a new session, so nothing of the earlier conversation is in your context.",
		"Read both files FIRST, before anything else in this wake:",
		`- open loops: ${openLoopsPath(state)}`,
		`- recent conversation: ${recentConversationPath(state)}`,
		"Before this wake ends, rewrite the open-loops file with every loop still open. After each exchange with the operator, update the recent-conversation file (their last few messages and your replies, about 20 lines).",
	].join("\n");
}
