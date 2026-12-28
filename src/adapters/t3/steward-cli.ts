/**
 * `chamberlain steward`: the generation-switch CLI, then T3 webhook retirement after a live switch (#216).
 * Core owns prepare/publish/switch; this entry adds the T3 step core must not import.
 */
import { runStewardCli } from "../../core/steward/steward-switch.ts";
import { defaultStore } from "../../core/store/default-store.ts";
import { retirePriorStewardWebhooks } from "./steward-webhooks.ts";

function liveSwitch(argv: string[]): boolean {
	return argv[0] === "switch" && argv.includes("--live") && !argv.includes("--abort");
}

/** Run the steward subcommand; after a successful live switch, retire the previous generation's wake and compact webhooks. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
	const code = runStewardCli(argv);
	if (code !== 0 || !liveSwitch(argv)) return code;
	const store = defaultStore();
	let thread: string | undefined;
	try {
		thread = store.steward.current()?.thread;
	} finally {
		store.close();
	}
	if (thread)
		await retirePriorStewardWebhooks(
			thread,
			(line) => console.log(line),
			(line) => console.error(line),
		);
	return 0;
}

if (import.meta.main) process.exitCode = await main();
