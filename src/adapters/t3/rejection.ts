/** What T3 said to one fresh wake command: `accepted` (a first delivery or a replay of one it accepted), `rejected` (its receipt PROVES it never landed), or `failed` (anything else: nothing is proven). */
export type CommandAnswer = { kind: "accepted" } | { kind: "rejected" } | { kind: "failed"; detail: string };

const DISPATCH_ERROR = "OrchestrationV2DispatchCommandError";
const PREVIOUSLY_REJECTED = "OrchestratorCommandPreviouslyRejectedError";

/**
 * Pure: whether the failure exit T3 sent PROVES that this command was rejected before and never will be. T3 wraps a refusal of a dispatch command in
 * `OrchestrationV2DispatchCommandError` (commandId, commandType, message, cause) and its cause encoder keeps only `{name, message}` of the original error. So the proof is
 * structural and exact: a dispatch error for THIS command id and type whose cause is named `OrchestratorCommandPreviouslyRejectedError`, found anywhere in the exit. Text that merely
 * contains those words (a message, a thread title, an error about another command) is no proof, and neither is any other refusal, a conflict included.
 */
export function previouslyRejected(exit: unknown, commandId: string, commandType: string): boolean {
	const seen = new Set<unknown>();
	const walk = (v: unknown): boolean => {
		if (typeof v !== "object" || v === null || seen.has(v)) return false;
		seen.add(v);
		const o = v as Record<string, unknown>;
		if (o._tag === DISPATCH_ERROR && o.commandId === commandId && o.commandType === commandType) {
			const cause = o.cause as Record<string, unknown> | null | undefined;
			if (
				typeof cause === "object" &&
				cause !== null &&
				(cause.name === PREVIOUSLY_REJECTED || cause._tag === PREVIOUSLY_REJECTED)
			)
				return true;
		}
		return Object.values(o).some(walk);
	};
	return walk(exit);
}
