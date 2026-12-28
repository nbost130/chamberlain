/**
 * A ruling's scope: who it reaches. `steward` reaches the Steward alone (every ruling recorded before scopes existed is one). `repo:<owner>/<name>`
 * also reaches builder and butler threads working in that repository, and `everywhere` reaches every builder and butler thread. The Steward
 * sees every ruling in force, whatever its scope; `chamberlain rulings --for <repo|everywhere>` gives a builder the ones that reach it.
 *
 * Breadth orders them: steward < repo:<x> < everywhere. A change to a narrower scope (or to the same one) is always allowed. Anything
 * else widens: steward to a repository, one repository to another, or anything to everywhere. Who may widen:
 *   - `owner`: the principal's own act, a tap with the page's key (the full page or a batch answer), or words they said in chat, quoted
 *     (`--stated-in-chat`). May set any scope.
 *   - `steward`: the Steward's own reading. It may propose a scope (a proposal is not in force until the principal confirms it) and may
 *     narrow one, never widen one.
 *   - `view`: a tap in the pinned Decisions view, made with the VIEW key (or the page's key from a null-origin frame). That key rides in a post
 *     that is copied into the thread, so anyone who reads the thread holds it, builders included. For anything in force it is the Steward:
 *     its save is only a proposal, at any scope (src/web/app-answer.ts), and only the full page's Confirm puts that in force.
 */

export type RulingScope = "steward" | "everywhere" | `repo:${string}`;
/** Who asks for a scope, and so how far they may widen one. */
export type ScopeAuthority = "owner" | "view" | "steward";

/** A GitHub owner/name pair, as ask.ts's `repo` and `untilClosed` take it. */
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.+$)[A-Za-z0-9._-]{1,100}$/;

/** Pure: the scope `s` names, checked; throws on anything else. A bare owner/name is read as `repo:owner/name`. */
export function parseScope(s: unknown): RulingScope {
	if (typeof s !== "string") throw Error("scope must be steward, everywhere or repo:<owner>/<name>");
	const v = s.trim();
	if (v === "steward" || v === "everywhere") return v;
	const repo = v.startsWith("repo:") ? v.slice(5) : v;
	if (REPO.test(repo)) return `repo:${repo}`;
	throw Error(`scope must be steward, everywhere or repo:<owner>/<name>, got "${v}"`);
}

/** Pure: how far a scope reaches: 0 the Steward alone, 1 one repository, 2 everywhere. */
const breadth = (s: RulingScope) => (s === "steward" ? 0 : s === "everywhere" ? 2 : 1);

/** Pure: does moving from `from` to `to` widen who the ruling reaches? Same or narrower is no; a different repository is yes. */
export function widens(from: RulingScope, to: RulingScope): boolean {
	if (from.toLowerCase() === to.toLowerCase()) return false;
	const a = breadth(from);
	const b = breadth(to);
	return b > a || (a === 1 && b === 1);
}

/**
 * Pure: does `outer` reach everyone `inner` reaches? Same scope covers itself. A different repository does not: moving between
 * repositories widens, but neither covers the other (#185).
 */
function covers(outer: RulingScope, inner: RulingScope): boolean {
	const a = outer.toLowerCase();
	const b = inner.toLowerCase();
	if (a === b || a === "everywhere") return true;
	return b === "steward" && a !== "steward";
}

/** Pure: does `outer` reach strictly further than `inner`? */
export const strictlyCovers = (outer: RulingScope, inner: RulingScope) =>
	covers(outer, inner) && outer.toLowerCase() !== inner.toLowerCase();

/**
 * Throws, naming why, when `by` may not move a ruling from `from` to `to`; returns `to` otherwise. A new ruling starts from `steward`, so a
 * new ruling in force that reaches further is a widening too. `quoted` is the principal's own words, which an owner act from chat must carry.
 */
export function checkScopeChange(
	from: RulingScope,
	to: RulingScope,
	{ by, quoted }: { by: ScopeAuthority; quoted?: string },
): RulingScope {
	if (!widens(from, to)) return to;
	if (by === "owner") {
		if (quoted !== undefined && !quoted.trim())
			throw Error(`widening to ${to} from chat needs the principal's own words, quoted`);
		return to;
	}
	throw Error(
		`the ${by === "view" ? "Decisions view's key" : "Steward"} may propose a scope but not widen one (${from} to ${to}): the principal widens it on the page, or with --stated-in-chat and their quoted words`,
	);
}

/** Pure: does a ruling with this scope reach a builder working on `target` (an owner/name repository, or `everywhere` for work in none)? */
export function reaches(scope: RulingScope, target: string): boolean {
	if (scope === "everywhere") return true;
	if (scope === "steward" || target === "everywhere") return false;
	return scope.slice(5).toLowerCase() === target.toLowerCase();
}

/** Pure: the `--for` target, checked: `everywhere`, or an owner/name repository (a `repo:` prefix is accepted). */
export function parseTarget(s: string | undefined): string {
	if (!s) throw Error("--for needs a repository (owner/name) or everywhere");
	if (s === "everywhere") return s;
	const scope = parseScope(s);
	if (scope === "steward")
		throw Error("--for takes a repository or everywhere: steward rulings never leave the Steward");
	return scope.slice(5);
}

/** Pure: the short marker a cite line carries for a scope beyond the Steward; empty for `steward`. */
export const scopeMark = (scope: RulingScope | undefined) => (!scope || scope === "steward" ? "" : ` [${scope}]`);

/** An issue or pull request a ruling lasts until: `<owner>/<repo>#<n>`. */
const CLOSED_REF = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.+$)[A-Za-z0-9._-]{1,100})#([1-9]\d{0,9})$/;

/** Pure: an `untilClosed` value, checked and trimmed; throws on anything but `<owner>/<repo>#<n>`. */
export function parseUntilClosed(s: unknown): string {
	const v = typeof s === "string" ? s.trim() : "";
	if (!CLOSED_REF.test(v)) throw Error(`untilClosed takes an issue or PR as <owner>/<repo>#<n>, got "${String(s)}"`);
	return v;
}
