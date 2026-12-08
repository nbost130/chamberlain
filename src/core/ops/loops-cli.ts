/**
 * Steward open-loops CLI (stored in `items` with source "loop", mode "silenced"):
 *   chamberlain loops list [--json]
 *   chamberlain loops set <key> "<summary>" [--rounds <n>] [--owner <who>]
 *   chamberlain loops close <key> ["<how>"]
 *   chamberlain loops cutover
 *
 * Canonical keys: pr:<owner/repo#n> | rollup:<owner/repo#n> | followup:<slug>.
 */

import { selfCommand } from "../config/config.ts";
import { startup } from "../config/migrate.ts";
import { defaultStore } from "../store/default-store.ts";
import type { Store } from "../store/store.ts";
import { closeLoop, FIX_ROUND_LIMIT, formatLoopLine, loopsOpen, recordLoopsCutover, setLoop } from "./loops.ts";

type CliOut = { exit: number; out?: string; err?: string };

const usage = (): string => {
	const cmd = selfCommand("loops");
	return [
		`usage: ${cmd} list [--json]`,
		`       ${cmd} set <pr:owner/repo#n|rollup:owner/repo#n|followup:slug> "<summary>" [--rounds <n>] [--owner <who>]`,
		`       ${cmd} close <key> ["<how>"]`,
		`       ${cmd} cutover [--empty]`,
	].join("\n");
};

function parseRounds(v: string | undefined): number {
	if (v === undefined || !/^\d+$/.test(v)) throw Error("loops: --rounds requires a non-negative integer");
	return Number(v);
}

function parseSetArgs(rest: string[]): { key: string; summary: string; rounds?: number; owner?: string } {
	const pos: string[] = [];
	const opts: { rounds?: number; owner?: string } = {};
	const it = rest.values();
	for (const a of it) {
		if (a === "--") {
			pos.push(...it);
			break;
		}
		if (a === "--rounds") opts.rounds = parseRounds(it.next().value);
		else if (a === "--owner") {
			const v = it.next().value;
			if (v === undefined) throw Error("loops: --owner requires a value");
			opts.owner = v;
		} else if (a.startsWith("--")) throw Error(`loops: unknown flag ${a}`);
		else pos.push(a);
	}
	if (pos.length !== 2) throw Error(usage());
	return { key: pos[0] as string, summary: pos[1] as string, ...opts };
}

function runList(store: Store, rest: string[]): CliOut {
	if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--json")) return { exit: 2, err: usage() };
	const open = loopsOpen(store);
	if (rest[0] === "--json") return { exit: 0, out: JSON.stringify(open) };
	return { exit: 0, out: open.length ? open.map(formatLoopLine).join("\n") : "none" };
}

function runSet(store: Store, rest: string[], now: Date): CliOut {
	const { loop, action } = setLoop(store, parseSetArgs(rest), now);
	const rounds = loop.rounds !== undefined ? ` rounds=${loop.rounds}` : "";
	const atLimit = loop.kind === "pr" && loop.rounds !== undefined && loop.rounds >= FIX_ROUND_LIMIT;
	return {
		exit: 0,
		out: `${loop.key} (${action})${rounds}${atLimit ? ` (at ${FIX_ROUND_LIMIT}-round stop limit)` : ""}`,
	};
}

function runClose(store: Store, rest: string[], now: Date): CliOut {
	if (rest.length < 1 || rest.length > 2) return { exit: 2, err: usage() };
	const closed = closeLoop(store, rest[0] as string, rest[1], now);
	return { exit: 0, out: closed ? `closed ${closed.key}` : `no open loop ${rest[0]}` };
}

function runCutover(store: Store, rest: string[], now: Date): CliOut {
	if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--empty")) return { exit: 2, err: usage() };
	const emptyAck = rest[0] === "--empty";
	const n = loopsOpen(store).length;
	if (!emptyAck && n === 0)
		return {
			exit: 2,
			err: "loops: refused cutover with 0 open loops; migrate loops with `loops set` first, or pass --empty to acknowledge an empty ledger",
		};
	if (emptyAck && n > 0)
		return {
			exit: 2,
			err: `loops: --empty refused because ${n} open loop${n === 1 ? " is" : "s are"} recorded; run \`cutover\` without --empty`,
		};
	recordLoopsCutover(store, now, emptyAck ? "empty" : "migrated");
	return {
		exit: 0,
		out: emptyAck
			? "cutover recorded (empty ledger acknowledged)"
			: `cutover recorded (${n} open loop${n === 1 ? "" : "s"})`,
	};
}

/** Run `loops` against a given store and return `{ exit, out, err }` (seam for unit tests and `main`). */
export function runLoops(store: Store, argv: string[], now = new Date()): CliOut {
	const [sub, ...rest] = argv;
	try {
		if (sub === "list") return runList(store, rest);
		if (sub === "set") return runSet(store, rest, now);
		if (sub === "close") return runClose(store, rest, now);
		if (sub === "cutover") return runCutover(store, rest, now);
		return { exit: 2, err: usage() };
	} catch (e) {
		return { exit: 2, err: e instanceof Error ? e.message : String(e) };
	}
}

export function main(argv: string[] = process.argv.slice(2)) {
	startup();
	const r = runLoops(defaultStore(), argv);
	if (r.out !== undefined) console.log(r.out);
	if (r.err !== undefined) console.error(r.err);
	process.exit(r.exit);
}

if (import.meta.main) main();
