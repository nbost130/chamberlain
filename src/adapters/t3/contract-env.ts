/**
 * What the live T3 contract tests (command-contract.test.ts, internals-contract.test.ts; docs/COMPATIBILITY.md "Moving the tested range") check
 * before they touch a server: the token file is private, and every thread they may send to is a scratch thread by its title. A check that only
 * failed one test would leave the others free to send, so each sender awaits `allowed()` first and it throws.
 */
import { readFileSync, statSync } from "node:fs";
import { isPrivateFile } from "../../core/private.ts";
import { fetchShellSnapshot } from "./rpc.ts";

/** A scratch thread's title contains this word (the procedure names them so). Nothing else is ever sent to. */
const SCRATCH_WORD = "throwaway";

/** The token in a file that only its owner can read; any other mode is refused, as everywhere else in Chamberlain. */
export function readTokenFile(path: string): string {
	if (!path) return "";
	if (!isPrivateFile(statSync(path))) throw new Error(`${path} is not a private file (mode exactly 0600)`);
	return readFileSync(path, "utf8").trim();
}

/** Throws, naming the problem, unless every target is a distinct thread of that server whose title says it is a scratch thread. */
export async function assertScratchThreads(
	origin: string,
	token: string,
	targets: string[],
	snapshot: typeof fetchShellSnapshot = fetchShellSnapshot,
): Promise<void> {
	const named = targets.filter((t) => t !== "");
	if (named.length === 0) throw new Error("no scratch thread named");
	if (new Set(named).size !== named.length) throw new Error("the scratch threads must be different threads");
	const steward = process.env.CHAMBERLAIN_STEWARD_THREAD ?? "";
	if (steward && named.includes(steward)) throw new Error("a target is the Steward's thread");
	const { threads } = await snapshot(origin, token);
	for (const id of named) {
		const found = threads.find((t) => t.id === id);
		if (!found) throw new Error(`thread ${id} is not on ${origin}`);
		if (
			!String(found.title ?? "")
				.toLowerCase()
				.includes(SCRATCH_WORD)
		)
			throw new Error(`thread ${id} is not a scratch thread: its title does not contain "${SCRATCH_WORD}"`);
	}
}

/** The check, run once: every sender awaits this and none sends if it threw. */
export const scratchGuard = (origin: string, token: string, targets: string[]): (() => Promise<void>) => {
	let once: Promise<void> | undefined;
	return () => {
		once ??= assertScratchThreads(origin, token, targets);
		return once;
	};
};
