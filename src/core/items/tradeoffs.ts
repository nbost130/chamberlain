/**
 * Tradeoff rows on a question's options, and the option-quality rule's mechanical part. An option's `tradeoffs` says how well it serves each
 * concern the choice turns on (privacy, speed to ship, reversibility: an open set, never a closed list), high meaning it serves it best.
 * Every option must be one the owner would seriously consider: it gets something the others do not and gives something up. So two options
 * with one label, or two options whose rows are identical, are refused: one of them is not a real choice.
 */

const TRADEOFF_LEVELS = ["high", "medium", "low"] as const;
type TradeoffLevel = (typeof TRADEOFF_LEVELS)[number];
export type Tradeoffs = Record<string, TradeoffLevel>;
const MIN_CONCERNS = 2;
const MAX_CONCERNS = 5;
const MAX_CONCERN = 40;

/** One option's checked tradeoff row, or undefined when it has none; a malformed row is refused naming the fix. */
export function parseTradeoffRow(raw: unknown, n: number): Tradeoffs | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "object" || Array.isArray(raw))
		throw Error(`ask: option ${n} tradeoffs must be an object of concern to "high"|"medium"|"low"`);
	// No prototype: a concern is data, so even "__proto__" is an ordinary key.
	const row: Tradeoffs = Object.create(null);
	for (const [key, level] of Object.entries(raw as Record<string, unknown>)) {
		const concern = key.trim();
		if (!concern || concern.length > MAX_CONCERN)
			throw Error(`ask: option ${n} has a tradeoff concern that is empty or over ${MAX_CONCERN} characters`);
		if (Object.hasOwn(row, concern)) throw Error(`ask: option ${n} names the concern "${concern}" twice`);
		if (!TRADEOFF_LEVELS.includes(level as TradeoffLevel))
			throw Error(`ask: option ${n} tradeoff "${concern}" must be "high", "medium" or "low" (how well it serves it)`);
		row[concern] = level as TradeoffLevel;
	}
	return row;
}

const sameKeys = (a: string[], b: string[]) => a.length === b.length && a.every((k) => b.includes(k));

/** Every option has a row, and every row has the same 2-5 concerns as the first. */
function checkConcerns(rows: (Tradeoffs | undefined)[]): void {
	const first = rows.find((r) => r !== undefined);
	if (!first) return;
	const keys = Object.keys(first);
	if (keys.length < MIN_CONCERNS || keys.length > MAX_CONCERNS)
		throw Error(
			`ask: tradeoffs need ${MIN_CONCERNS}-${MAX_CONCERNS} concerns, the ones the choice turns on (this has ${keys.length})`,
		);
	rows.forEach((r, i) => {
		if (!r) throw Error(`ask: option ${i + 1} has no tradeoffs; when one option has them, every option needs a row`);
		if (!sameKeys(Object.keys(r), keys))
			throw Error(`ask: option ${i + 1} tradeoffs must name the same concerns as the others: ${keys.join(", ")}`);
	});
}

/** Two options with identical rows are refused: one of them gives up nothing the other does not. */
function checkDistinctRows(rows: Tradeoffs[]): void {
	const seen = new Map<string, number>();
	rows.forEach((r, i) => {
		const sig = Object.keys(r)
			.sort()
			.map((k) => `${k}=${r[k]}`)
			.join("\u0000");
		const twin = seen.get(sig);
		if (twin !== undefined)
			throw Error(
				`ask: options ${twin + 1} and ${i + 1} have identical tradeoff rows, so one is not a real choice: drop it, or say in its row what it gets and gives up`,
			);
		seen.set(sig, i);
	});
}

/** Two options with one label are refused (case and spacing aside). */
function checkDistinctLabels(labels: string[]): void {
	const seen = new Map<string, number>();
	labels.forEach((l, i) => {
		const key = l.replace(/\s+/g, " ").trim().toLowerCase();
		const twin = seen.get(key);
		if (twin !== undefined) throw Error(`ask: options ${twin + 1} and ${i + 1} have the same label; give each its own`);
		seen.set(key, i);
	});
}

/** The option-quality checks over a question's options: distinct labels, and, when any has tradeoffs, complete, matching, distinct rows. */
export function checkOptionQuality(options: { label: string; tradeoffs?: Tradeoffs }[]): void {
	checkDistinctLabels(options.map((o) => o.label));
	const rows = options.map((o) => o.tradeoffs);
	checkConcerns(rows);
	if (rows.every((r) => r !== undefined)) checkDistinctRows(rows as Tradeoffs[]);
}
