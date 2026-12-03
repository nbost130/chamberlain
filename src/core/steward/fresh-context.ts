/**
 * Fresh-context wakes (#151). The Steward is one long T3 thread, and every later model call re-reads the whole conversation, so a wake can
 * be sent with `freshContext`: a new provider session on the same thread, without the earlier conversation. What a fresh start still needs
 * is on disk: the rights and rulings (they ride in the wake, see relay-send.ts) and two small files the Steward keeps in the state directory.
 *
 *   steward-open-loops.md          every loop still open; the Steward rewrites it before each wake ends
 *   steward-recent-conversation.md the operator's last few direct messages and the Steward's replies (about 20 lines), updated after each exchange
 *
 * The policy (`freshContext` in config.json, CHAMBERLAIN_FRESH_CONTEXT):
 *   off         (default) no wake is sent fresh: the webhook path as it was before #151, and the rollback. The default stays here until the
 *                         transport follow-up is reviewed clean and one live fresh wake has gone to a test thread (R117).
 *   every-wake            every Chamberlain wake starts fresh. The operator's own messages are not wakes, so they continue the session.
 *   threshold             a wake starts fresh only when the session's context is at or over `freshContextTokens` (default 120000).
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { RULES } from "../obs/scrub.ts";

export type FreshPolicy = "every-wake" | "threshold" | "off";
export const FRESH_POLICIES: readonly FreshPolicy[] = ["every-wake", "threshold", "off"];
export const DEFAULT_FRESH_POLICY: FreshPolicy = "off";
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
		"# Steward open loops\n\nNot written yet. One line per loop still open: what, who owns the next step, and the next step.\n",
	"steward-recent-conversation.md":
		"# Recent conversation with the operator\n\nNot written yet. The operator's last few direct messages and your replies, about 20 lines.\n",
};

/** The most each file may hold, in bytes: a fresh start reads both first, so their size is a cost every wake pays. */
export const OPEN_LOOPS_CAP = 8 * 1024;
const RECENT_CONVERSATION_CAP = 4 * 1024;
const CAPS: Record<string, number> = {
	"steward-open-loops.md": OPEN_LOOPS_CAP,
	"steward-recent-conversation.md": RECENT_CONVERSATION_CAP,
};

/** Credential shapes, from the log scrubber's own rules (src/core/obs/scrub.ts) plus the ones it has no row for. A file holding one is never relied on. */
const SECRET_RULES = RULES.filter((r) => r.value && ["bearer", "jwt", "sk-key", "github-token"].includes(r.name)).map(
	(r) => r.value as RegExp,
);
/** Credential shapes the scrubber has no row for: a private key block, Slack and AWS keys, and a URL with credentials in its userinfo (`scheme://user:secret@host`, or a bare token before the `@`). */
const MORE_SECRETS = [
	/-----BEGIN [A-Z ]*PRIVATE KEY-----/,
	/\bxox[abprs]-[A-Za-z0-9-]{10,}/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]+@/i,
];
const looksSecret = (text: string): boolean => [...SECRET_RULES, ...MORE_SECRETS].some((re) => re.test(text));

/**
 * Whether a fresh start may rely on the two files: each written by the Steward (not still the starter this daemon made), within its size cap,
 * and free of credential-shaped text. Nothing of either file's CONTENT ever reaches a wake, a log or an alarm from here: only the verdict.
 * An empty list means ready. Otherwise the wake goes on the current session with a note, so a first fresh wake can never lose an open loop
 * the Steward holds only in its conversation, and an oversized or credential-bearing file is fixed before it is relied on.
 */
export function continuityProblems(state: string): string[] {
	const problems: string[] = [];
	for (const [name, starter] of Object.entries(STARTER)) {
		const path = `${state}/${name}`;
		let text: string;
		try {
			if (statSync(path).size > (CAPS[name] ?? 0) * 4) {
				problems.push(`${name}: over its ${CAPS[name]} byte cap`);
				continue;
			}
			text = readFileSync(path, "utf8");
		} catch {
			problems.push(`${name}: missing`);
			continue;
		}
		if (text.trim() === "") problems.push(`${name}: empty`);
		else if (text.trim() === starter.trim()) problems.push(`${name}: not written yet`);
		else if (Buffer.byteLength(text, "utf8") > (CAPS[name] ?? 0))
			problems.push(`${name}: over its ${CAPS[name]} byte cap`);
		else if (looksSecret(text)) problems.push(`${name}: holds credential-shaped text`);
	}
	return problems;
}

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

/** Pure: the block a fresh wake carries, after the rights: where the two files are and the rules that keep them current. */
export function freshPointer(state: string): string {
	return [
		"[chamberlain] fresh context: this wake starts a new session, so nothing of the earlier conversation is in your context.",
		"Read both files FIRST, before anything else in this wake:",
		`- open loops: ${openLoopsPath(state)} (at most ${OPEN_LOOPS_CAP} bytes)`,
		`- recent conversation: ${recentConversationPath(state)} (at most ${RECENT_CONVERSATION_CAP} bytes)`,
		"Before this wake ends, rewrite the open-loops file with every loop still open. After each exchange with the operator, update the recent-conversation file (their last few messages and your replies, about 20 lines). Never put a token, password, key or credential URL in either file.",
	].join("\n");
}

/** Pure: what a wake carries while the files cannot yet be relied on: the wake continues the session, and the Steward is told what to write. No file content, only the verdicts. */
export function continuityNote(state: string, problems: string[]): string {
	return [
		"[chamberlain] fresh-context wakes are on, but this wake continues your current session: the continuity files are not ready.",
		...problems.map((p) => `- ${p}`),
		`Before this wake ends, write every loop you hold to ${openLoopsPath(state)} (at most ${OPEN_LOOPS_CAP} bytes) and the operator's last few messages with your replies to ${recentConversationPath(state)} (about 20 lines, at most ${RECENT_CONVERSATION_CAP} bytes). Never put a token, password, key or credential URL in either. Wakes start fresh once both are written.`,
	].join("\n");
}

/**
 * Which fresh lane a relay is built with, decided ONCE by whoever builds it (the daemon for the relay, the adapter for the Steward's wake: the same
 * inputs, the same answer): "mint" when the policy is on; "drain" when it is off but a command T3 has not answered must still be finished, by that same
 * command and never by the webhook; and undefined for an off policy with nothing unanswered, which is main's own relay and wake, with no fresh or legacy
 * reader reachable from either. This is the only read of the fresh tables an off policy ever makes, and it happens once, before the relay exists.
 */
export function freshLaneMode(
	store: { fresh: { unresolved(): readonly unknown[] } } | undefined,
	policy: FreshPolicy,
): "mint" | "drain" | undefined {
	if (policy !== "off") return "mint";
	return store && store.fresh.unresolved().length > 0 ? "drain" : undefined;
}
