/** The words of the fresh lane's alarms (relay-fresh-lane.ts). Each is raised ONCE per episode, and an episode is a wake, or a wake and one command. */
import { selfCommand } from "../config/config.ts";
import type { AlarmText } from "../messages.ts";

const list = (ids: string[]) => `${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", ..." : ""}`;

export const freshAlarms = {
	crashing: (id: string, max: number): AlarmText => ({
		title: "chamberlain stopped sending a wake that keeps crashing it",
		summary: `The wake ${id} was in flight when the daemon died ${max} times. It is kept as a dead letter and its command is NOT lost: it may have reached the Steward. The news it carries stays claimed by it, so nothing is sent twice. "${selfCommand("wakes")} retry ${id}" sends the very same command again (T3 drops it if it landed); "${selfCommand("wakes")} cancel ${id}" gives it up, and the news it carries is then never sent.`,
	}),
	rejected: (id: string, max: number): AlarmText => ({
		title: "T3 rejected a fresh wake every time",
		summary: `T3 refused the commands of the wake ${id} ${max} times (its receipts say they never landed). The wake and the news it carries are kept. "${selfCommand("wakes")} retry ${id}" tries again with a new command (${max} more tries at most); "${selfCommand("wakes")} cancel ${id}" gives it up.`,
	}),
	unresolved: (id: string, seq: number, minutes: number): AlarmText => ({
		title: "a fresh wake has been waiting for T3 for a long time",
		summary: `The command ${seq} of the wake ${id} was sent more than ${minutes} minutes ago and T3 has not said whether it landed. It is sent again, unchanged, every few minutes (T3 drops a repeat), and nothing else waits behind it. Is the T3 server up, and is its operate token valid?`,
	}),
	newsCancelled: (id: string, seq: number, news: string[]): AlarmText => ({
		title: "cancelled wake held news that may never be sent",
		summary: `The wake ${id} was cancelled while its command ${seq} had no answer from T3. It may have landed, so the news it carried stays claimed by it and is NOT sent again (at most once): ${list(news)}. If the Steward never saw it, send it by hand.`,
	}),
	newsUnconfirmed: (id: string, status: string, news: string[]): AlarmText => ({
		title: "a wake ended without confirming the held news it carried",
		summary: `The wake ${id} is ${status}, but one of its webhook attempts carried held news and nothing proved what became of that attempt (a timeout, a lost connection, a server error, or the daemon died in it). The news may have reached the Steward, so it stays reserved and is NOT sent again (at most once), by a retry of the wake either: ${list(news)}. If the Steward never saw it, send it by hand. "${selfCommand("wakes")} list" names every reserved item.`,
	}),
	unavailable: (): AlarmText => ({
		title: "chamberlain cannot send a fresh wake command",
		summary:
			"A wake has a fresh command T3 has not answered, and this transport cannot send commands, so the wake waits (it is never sent by the webhook, which could send it twice).",
	}),
};
