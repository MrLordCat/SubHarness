/**
 * Set by the composite provider when a different model served the chat last. The
 * receiving provider must start from the shared transcript: its own live or saved
 * session predates the other model's work and any compaction it did.
 */
export const PROVIDER_SWITCH_OPTION = "_aabProviderSwitched";

/**
 * Set by the chat on the first request after it compacted or cleaned its history. A native session still
 * holds the history from before, so the provider starts from the chat's history, as after a switch.
 */
export const HISTORY_RESET_OPTION = "_aabHistoryReset";

/** The provider must start from the chat's history: another model served the chat last, or the chat rewrote it. */
export function isProviderSwitch(modelOptions: Readonly<Record<string, unknown>> | undefined): boolean {
	return typeof modelOptions?.[PROVIDER_SWITCH_OPTION] === "string" || isHistoryReset(modelOptions);
}

/**
 * The chat cleaned its own history and the same model goes on with it. The chat already brought the history to its
 * target size, so the new session gets all of it; the takeover limit is for a chat another model served last.
 */
export function isCleanedHistory(modelOptions: Readonly<Record<string, unknown>> | undefined): boolean {
	return isHistoryReset(modelOptions) && typeof modelOptions?.[PROVIDER_SWITCH_OPTION] !== "string";
}

export function isHistoryReset(modelOptions: Readonly<Record<string, unknown>> | undefined): boolean {
	return modelOptions?.[HISTORY_RESET_OPTION] === true;
}

/** Set by the chat on every request of a subagent run, which the composite keeps apart from the parent chat. */
export const SUBAGENT_INVOCATION_OPTION = "_subagentInvocationId";

/**
 * A subagent run: nothing resumes its native session after a reload, so providers keep it in memory only and
 * it does not show up in the history of Codex or Claude Code.
 */
export function isSubagentRun(modelOptions: Readonly<Record<string, unknown>> | undefined): boolean {
	const value = modelOptions?.[SUBAGENT_INVOCATION_OPTION];
	return typeof value === "string" && value.trim() !== "";
}
