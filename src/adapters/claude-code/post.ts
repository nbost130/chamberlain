/**
 * A decision-queue question on a backend with nowhere to show it: the queue page is where it is answered. The operator's own alert command,
 * when there is one, gets a notice that it is waiting.
 */
import type { PostResult } from "../../core/adapter/adapter.ts";
import { cardTag, type Question } from "../../core/items/questions.ts";
import type { Run } from "./run.ts";

const NOTICE_TIMEOUT_MS = 30_000;

export type PostDeps = { run: Run; alertCommand(): string | undefined };

export async function postNotice(item: Question, d: PostDeps): Promise<PostResult> {
	const command = d.alertCommand();
	if (!command) return { ok: true, detail: "on the queue page; no alert command is set", where: "page" };
	const title = item.title.replace(/\s+/g, " ").trim();
	const argv = [command, "warning", "Chamberlain: a decision is waiting", `${cardTag(item.id)} ${title}`];
	const code = await d.run(argv, { stdin: "", timeoutMs: NOTICE_TIMEOUT_MS }).then(
		(r) => r.code,
		() => null,
	);
	return code === 0
		? { ok: true, detail: "the alert command was told", where: "notice" }
		: { ok: false, detail: "the alert command failed", where: "notice" };
}
