/**
 * Fresh-context wakes (#151). The Steward is one long T3 thread, and every later model call re-reads the whole conversation, so a wake can
 * be sent with `freshContext`: a new provider session on the same thread, without the earlier conversation. What a fresh start still needs
 * lives outside the conversation: the rights and rulings (they ride in the wake, see relay-send.ts), open loops in `chamberlain.db`
 * (`chamberlain loops list`), and one small prose file in the state directory:
 *
 *   steward-recent-conversation.md the operator's last few direct messages and the Steward's replies (about 20 lines), updated after each exchange
 *
 * The policy (`freshContext` in config.json, CHAMBERLAIN_FRESH_CONTEXT):
 *   off         (default) no wake is sent fresh: the webhook path as it was before #151, and the rollback.
 *   every-wake            every Chamberlain wake starts fresh. The operator's own messages are not wakes, so they continue the session.
 *   threshold             a wake starts fresh only when the session's context is at or over `freshContextTokens` (default 120000).
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { selfCommand } from "../config/config.ts";
import { looksSecret } from "../obs/scrub.ts";
import { hasLoopsCutover } from "../ops/loops.ts";
import type { Store } from "../store/store.ts";

export type FreshPolicy = "every-wake" | "threshold" | "off";
export const FRESH_POLICIES: readonly FreshPolicy[] = ["every-wake", "threshold", "off"];
export const DEFAULT_FRESH_POLICY: FreshPolicy = "off";
export const DEFAULT_FRESH_TOKENS = 120_000;

/** What the relay needs to decide a wake: the policy, the threshold and the state directory the continuity file lives in. */
export type FreshConfig = { policy: FreshPolicy; thresholdTokens: number; state: string };

/** Pure: the policy a setting names. An unset value is the default; a value that is none of the three is the default too, and is returned in `unknown` so the daemon can say so. */
export function parseFreshPolicy(raw: string | undefined): { policy: FreshPolicy; unknown?: string } {
	const v = raw?.trim().toLowerCase();
	if (!v) return { policy: DEFAULT_FRESH_POLICY };
	const found = FRESH_POLICIES.find((p) => p === v);
	return found ? { policy: found } : { policy: DEFAULT_FRESH_POLICY, unknown: raw as string };
}

/** Legacy file path kept untouched as a rollback copy once cut over to DB-backed loops. */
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

const LEGACY_OPEN_LOOPS_STARTER =
	"# Steward open loops\n\nNot written yet. One line per loop still open: what, who owns the next step, and the next step.\n";
const RECENT_CONVERSATION_STARTER =
	"# Recent conversation with the operator\n\nNot written yet. The operator's last few direct messages and your replies, about 20 lines.\n";
const RECENT_CONVERSATION_CAP = 4 * 1024;

export const shellArg = (s: string): string => (/^[\w./:@+-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

/** The loops CLI command bound explicitly to `state` so the Steward reads and writes the daemon's own database. */
export const loopsCommand = (state: string, o?: { repo?: string }): string =>
	`CHAMBERLAIN_STATE=${shellArg(state)} ${selfCommand("loops", o)}`;

/** The reported-ledger CLI command bound explicitly to `state` so the Steward checks what was already surfaced. */
const reportedCommand = (state: string, o?: { repo?: string }): string =>
	`CHAMBERLAIN_STATE=${shellArg(state)} ${selfCommand("reported", o)}`;

/** True when a legacy `steward-open-loops.md` exists with real content (neither empty nor the old starter placeholder). */
function hasLegacyOpenLoops(state: string): boolean {
	const path = openLoopsPath(state);
	try {
		const text = readFileSync(path, "utf8").trim();
		return text !== "" && text !== LEGACY_OPEN_LOOPS_STARTER.trim();
	} catch {
		return false;
	}
}

/**
 * Whether a fresh start may rely on continuity: `steward-recent-conversation.md` is written, within its 4 KiB cap, and free of
 * credential-shaped text, AND explicit cutover to the database-backed loops ledger (`chamberlain loops cutover`) has been recorded.
 * Nothing of the file's CONTENT ever reaches a wake, a log or an alarm from here: only the verdict.
 */
export function continuityProblems(state: string, store?: Store): string[] {
	const problems: string[] = [];
	if (!store || !hasLoopsCutover(store)) {
		problems.push(
			hasLegacyOpenLoops(state)
				? "open loops: legacy steward-open-loops.md has not been cut over to the database (migrate loops with loops set, then run loops cutover)"
				: "open loops: database cutover not recorded yet (record any loops held only in conversation with loops set, then run loops cutover)",
		);
	}
	const name = "steward-recent-conversation.md";
	const path = recentConversationPath(state);
	let text: string;
	try {
		if (statSync(path).size > RECENT_CONVERSATION_CAP * 4) {
			problems.push(`${name}: over its ${RECENT_CONVERSATION_CAP} byte cap`);
			return problems;
		}
		text = readFileSync(path, "utf8");
	} catch {
		problems.push(`${name}: missing`);
		return problems;
	}
	if (text.trim() === "") problems.push(`${name}: empty`);
	else if (text.trim() === RECENT_CONVERSATION_STARTER.trim()) problems.push(`${name}: not written yet`);
	else if (Buffer.byteLength(text, "utf8") > RECENT_CONVERSATION_CAP)
		problems.push(`${name}: over its ${RECENT_CONVERSATION_CAP} byte cap`);
	else if (looksSecret(text)) problems.push(`${name}: holds credential-shaped text`);
	return problems;
}

/** Creates `steward-recent-conversation.md` if missing, with a header; never touches existing files (including legacy open-loops). Mode 0600. */
export function ensureFreshFiles(state: string): string[] {
	mkdirSync(state, { recursive: true, mode: 0o700 });
	const name = "steward-recent-conversation.md";
	const path = recentConversationPath(state);
	if (existsSync(path)) return [];
	try {
		const fd = openSync(path, "wx", 0o600);
		try {
			writeSync(fd, RECENT_CONVERSATION_STARTER);
		} finally {
			closeSync(fd);
		}
		return [name];
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "EEXIST") return [];
		return [];
	}
}

const LOOPS_ARE =
	"every loop only the conversation holds: each pull request's fix-round count (`pr:<owner/repo#n>`), pull requests gathered for the next rollup and what they wait on (`rollup:<owner/repo#n>`), and follow-ups you promised (`followup:<slug>`); keep operator waits in `ask` + `afk hold`";

/** Pure: the block a fresh wake carries, after the rights: live DB read pointer and recent-conversation file. */
export function freshPointer(state: string): string {
	const loops = loopsCommand(state);
	const reported = reportedCommand(state);
	const cmd = selfCommand("loops");
	return [
		"[chamberlain] fresh context: this wake starts a new session, so nothing of the earlier conversation is in your context.",
		"Read these FIRST, before anything else in this wake:",
		`- open loops (live DB): run \`${loops} list\``,
		`- recently reported to the operator: run \`${reported} list --since 24h\``,
		`- recent conversation: ${recentConversationPath(state)} (at most ${RECENT_CONVERSATION_CAP} bytes)`,
		`Update open loops as you act (use \`export CHAMBERLAIN_STATE=${shellArg(state)}\` and chain \`${cmd} set <key> "<summary>" [--rounds <n>] [--owner <who>]\` / \`${cmd} close <key> ["<how>"]\` with \`&&\`) for ${LOOPS_ARE}. After each exchange with the operator, update the recent-conversation file (about 20 lines). Never put a token, password, key or credential URL in either.`,
	].join("\n");
}

/** Pure: what a wake carries while continuity is not ready: continues the session and names only the steps needed for the listed problems. */
export function continuityNote(state: string, problems: string[]): string {
	const cmd = selfCommand("loops");
	const exp = `export CHAMBERLAIN_STATE=${shellArg(state)}`;
	const needsCutover = problems.some((p) => p.startsWith("open loops:"));
	const needsRecent = problems.some((p) => p.startsWith("steward-recent-conversation.md:"));
	const steps: string[] = [];
	if (needsCutover) {
		steps.push(
			`Open-loops cutover is pending: do not run \`cutover\` without the operator's approval. Run \`${exp}\` and record ${LOOPS_ARE} with \`${cmd} set <key> "<summary>" [--rounds <n>] [--owner <who>]\` (migrating any entries from ${openLoopsPath(state)} if present, leaving that file intact as a rollback copy), then tell the operator so they can run \`${cmd} cutover\` (or \`${cmd} cutover --empty\` if no loops are open).`,
		);
	}
	if (needsRecent) {
		steps.push(
			`Write the operator's last few messages with your replies to ${recentConversationPath(state)} (about 20 lines, at most ${RECENT_CONVERSATION_CAP} bytes).`,
		);
	}
	return [
		"[chamberlain] fresh-context wakes are on, but this wake continues your current session: continuity is not ready.",
		...problems.map((p) => `- ${p}`),
		...steps,
		"Never put a token, password, key or credential URL in either. Wakes start fresh once every problem above is cleared.",
	].join("\n");
}
