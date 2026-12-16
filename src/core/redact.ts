/**
 * Defence in depth for transport and compaction error strings: replace every URL-shaped run with `<url>` before any
 * truncation, log, or store. The transport boundary must discard exception text entirely; this catches other adapters
 * and paths that still hand a string through. The legacy logger also redacts every string of an old-style line, nested
 * ones and an Error's message included, before it is queued for the events table or verbose stdout.
 */

/** A `scheme://…` run, or the same form percent-encoded (`scheme%3A%2F%2F…`). */
const URL_RUN = /[a-zA-Z][a-zA-Z0-9+.-]*(?::\/\/|%3A%2F%2F)[^\s"'<>]*/gi;

/** Every URL-shaped substring becomes `<url>`. Call before any `.slice` that might cut a secret token mid-way. */
export function redactUrls(s: string): string {
	return s.replace(URL_RUN, "<url>");
}

/** How deep `redactUrlFields` follows nested lists and objects; anything deeper is replaced, not passed through unread. */
const MAX_DEPTH = 6;

/** An Error as one redacted line: `Name: message`, with its `code` (ECONNREFUSED) kept for the log's error class. A serialised Error is `{}`, or carries a fetch's URL in `path`. */
function errorLine(e: Error): string {
	const code = (e as { code?: unknown }).code;
	return redactUrls(`${String(e)}${typeof code === "string" || typeof code === "number" ? ` (${code})` : ""}`);
}

/** One object's own fields (a class instance, a Map: what JSON would write), or what its `toJSON` gives (a Date, a URL), redacted. */
function redactObject(v: object, depth: number, seen: WeakSet<object>): unknown {
	if (v instanceof Error) return errorLine(v);
	if (seen.has(v)) return "[cycle]";
	if (depth >= MAX_DEPTH) return "[too deep]";
	seen.add(v);
	try {
		if (Array.isArray(v)) return v.map((x) => redactValue(x, depth + 1, seen));
		const toJSON = (v as { toJSON?: unknown }).toJSON;
		if (typeof toJSON === "function") return redactValue(toJSON.call(v), depth + 1, seen);
		const out: Record<string, unknown> = {};
		for (const [k, x] of Object.entries(v)) out[k] = redactValue(x, depth + 1, seen);
		return out;
	} finally {
		seen.delete(v);
	}
}

/** Pure: one value with every string at any depth redacted; numbers, booleans, null and undefined as they are. */
function redactValue(v: unknown, depth: number, seen: WeakSet<object>): unknown {
	if (typeof v === "string") return redactUrls(v);
	if (v === null || typeof v !== "object") return v;
	try {
		return redactObject(v, depth, seen);
	} catch {
		return "[unreadable]"; // a getter, a toJSON or a toString that throws: nothing from it is logged
	}
}

/** The fields of a legacy log line or its data, with every URL-shaped run replaced in strings at any depth and each Error made a redacted line. Never throws. */
export function redactUrlFields(fields: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	const seen = new WeakSet<object>([fields]);
	for (const [k, v] of Object.entries(fields)) out[k] = redactValue(v, 0, seen);
	return out;
}
