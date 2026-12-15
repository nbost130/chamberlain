/** What T3 said to one fresh wake command: `accepted` (a first delivery or a replay of one it accepted), `rejected` (its receipt PROVES it never landed), or `failed` (anything else: nothing is proven). */
export type CommandAnswer = { kind: "accepted" } | { kind: "rejected" } | { kind: "failed"; detail: string };

const DISPATCH_ERROR = "OrchestrationV2DispatchCommandError";
const PREVIOUSLY_REJECTED = "OrchestratorCommandPreviouslyRejectedError";

/** Pure: every cause of a refusal of THIS dispatch command (id and type), found anywhere in the exit. */
function refusalCauses(exit: unknown, commandId: string, commandType: string): Record<string, unknown>[] {
	const seen = new Set<unknown>();
	const walk = (v: unknown): Record<string, unknown>[] => {
		if (typeof v !== "object" || v === null || seen.has(v)) return [];
		seen.add(v);
		const o = v as Record<string, unknown>;
		const below = Object.values(o).flatMap(walk);
		const mine = o._tag === DISPATCH_ERROR && o.commandId === commandId && o.commandType === commandType;
		return mine && typeof o.cause === "object" && o.cause !== null
			? [o.cause as Record<string, unknown>, ...below]
			: below;
	};
	return walk(exit);
}

/** Pure: T3's own words for why it refused this command, for the log only (never a decision), or undefined when the exit holds none. */
export function refusalReason(exit: unknown, commandId: string, commandType: string): string | undefined {
	for (const c of refusalCauses(exit, commandId, commandType))
		if (typeof c.message === "string" && c.message) return c.message;
	return undefined;
}

/**
 * Pure: whether the failure exit T3 sent PROVES that this command was rejected before and never will be. T3 wraps a refusal of a dispatch command in
 * `OrchestrationV2DispatchCommandError` (commandId, commandType, message, cause) and its cause encoder keeps only `{name, message}` of the original error. So the proof is
 * structural and exact: a dispatch error for THIS command id and type whose cause is named `OrchestratorCommandPreviouslyRejectedError`, found anywhere in the exit. Text that merely
 * contains those words (a message, a thread title, an error about another command) is no proof, and neither is any other refusal, a conflict included.
 */
export function previouslyRejected(exit: unknown, commandId: string, commandType: string): boolean {
	return refusalCauses(exit, commandId, commandType).some(
		(c) => c.name === PREVIOUSLY_REJECTED || c._tag === PREVIOUSLY_REJECTED,
	);
}
