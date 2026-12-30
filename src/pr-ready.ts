/**
 * Print ready-to-land findings as JSON for `sweep.checks`: `bun src/pr-ready.ts --repo owner/name`.
 * Uses `gh api`, so a long open-PR list is not truncated the way an AXI body is.
 */
import { ghRead } from "./core/gh.ts";
import { SAFE_REPO } from "./core/overhead/config-names.ts";
import { readyFindings, readyPrs } from "./core/pr-ready/ready.ts";

const usage = () => "usage: bun src/pr-ready.ts --repo owner/name";

function repoOf(argv: string[]): string {
	const i = argv.indexOf("--repo");
	const repo = i >= 0 ? argv[i + 1] : argv[0];
	if (!repo || !SAFE_REPO.test(repo)) throw Error(usage());
	return repo;
}

export async function main(argv: string[]): Promise<void> {
	try {
		const findings = readyFindings(await readyPrs(repoOf(argv), ghRead));
		process.stdout.write(`${JSON.stringify(findings)}\n`);
	} catch (e) {
		console.error(
			`pr-ready: ${String((e as Error)?.message ?? e)
				.replace(/\s+/g, " ")
				.slice(0, 300)}`,
		);
		process.exitCode = 1;
	}
}

if (import.meta.main) await main(process.argv.slice(2));
