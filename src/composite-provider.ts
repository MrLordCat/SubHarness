import * as vscode from "vscode";

import type { ClaudeChatModelProvider } from "./claude/claude-provider";
import type { CocoChatModelProvider } from "./coco/coco-provider";
import { ProviderRegistry, ownsHttpModel, providerSourceId, type ChatProviderRegistration } from "./providers/provider-registry";
import type { ConversationHistory } from "./providers/conversation-history";
import { detectLimitError, formatLimitNotice, type LimitProvider, type LimitMatch } from "./providers/limit-errors";
import { detectBalanceError, formatBalanceNotice } from "./providers/balance-errors";
import { balanceSignal, isLimitSignalPart, LIMIT_SIGNAL_OPTION, limitSignal, limitSignalPart } from "./providers/limit-signal";
import { isPromptCacheSignalPart, PROMPT_CACHE_OPTION } from "./providers/prompt-cache-signal";
import { PROVIDER_SWITCH_OPTION } from "./providers/provider-switch";
import { ChatMarkdownLinkStream } from "./providers/markdown-links";

interface CompositeProviderOptions {
	providers: readonly ChatProviderRegistration[];
	history: ConversationHistory;
	log?: (event: string, data: Record<string, unknown>) => void;
}
/** Maps an escaped provider error to a subscription limit, using the model id as the provider hint. */
function resolveLimit(modelId: string, error: unknown): LimitMatch | undefined {
	const hint: LimitProvider | undefined = modelId.startsWith("claude::") ? "claude" : modelId.startsWith("codex::") ? "codex" : undefined;
	return detectLimitError(error, hint);
}

function providerLabelForModel(modelId: string): string {
	const prefix = modelId.includes("::") ? modelId.slice(0, modelId.indexOf("::")) : "";
	return prefix === "deepseek" ? "DeepSeek"
		: prefix === "claude" ? "Claude"
			: prefix === "codex" ? "Codex"
				: prefix === "coco" ? "Coco"
					: prefix === "api" ? "Provider"
						: prefix && prefix !== "local" ? prefix.charAt(0).toUpperCase() + prefix.slice(1) : "Provider";
}
/** Combines independent transports under the existing picker-compatible vendor. */
export class CompositeChatModelProvider implements vscode.LanguageModelChatProvider, vscode.Disposable {
	readonly registry: ProviderRegistry;
	readonly onDidChangeLanguageModelChatInformation: vscode.Event<void>;
	private readonly history?: ConversationHistory;
	private historyWarningShown = false;
	private warnHistory(): void {
				if (!this.historyWarningShown) { console.warn("SubHarness: local handoff journal is unavailable; providers without native handoff continue with Chat-supplied messages."); this.historyWarningShown = true; }
	}

	constructor(
		providers: vscode.LanguageModelChatProvider | readonly ChatProviderRegistration[] | CompositeProviderOptions,
		codexProvider?: vscode.LanguageModelChatProvider,
		claudeProvider?: ClaudeChatModelProvider,
		cocoProvider?: CocoChatModelProvider,
	) {
		const configured = !Array.isArray(providers) && "providers" in providers ? providers as CompositeProviderOptions : undefined;
		this.history = configured?.history;
		const registrations: readonly ChatProviderRegistration[] = configured?.providers ?? (Array.isArray(providers) ? providers : [
			{ id: "http", provider: providers as vscode.LanguageModelChatProvider, ownsModel: ownsHttpModel },
			...(codexProvider ? [{ id: "codex", provider: codexProvider, ownsModel: (id: string) => providerSourceId(id) === "codex" }] : []),
			...(claudeProvider ? [{ id: "claude", provider: claudeProvider, ownsModel: (id: string) => providerSourceId(id) === "claude", onForeignRequest: () => claudeProvider.refreshSubscriptionUsage() }] : []),
			...(cocoProvider ? [{ id: "coco", provider: cocoProvider, ownsModel: (id: string) => providerSourceId(id) === "coco", onForeignRequest: (id?: unknown) => cocoProvider.onForeignRequest(id) }] : []),
		]);
		this.registry = new ProviderRegistry(registrations, { log: configured?.log });
		this.onDidChangeLanguageModelChatInformation = this.registry.onDidChange;
	}

	async provideLanguageModelChatInformation(
		options: { silent: boolean },
		token: vscode.CancellationToken
	): Promise<vscode.LanguageModelChatInformation[]> {
		return this.registry.models(options, token);
	}

	async provideLanguageModelChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken
	): Promise<void> {
		const usableId = (value: unknown): value is string => typeof value === "string" && Boolean(value.trim()) && value.length <= 512;
		// A subagent runs under the parent chat's conversation id. Sharing it would
		// cancel the parent's pending tool turn, take over its native session and
		// overwrite its journal, so a subagent run stays ephemeral. An unusable id
		// is dropped too, so no provider keys durable state by it.
		const conversationId: unknown = options.modelOptions?._conversationId;
		if (conversationId !== undefined && (!usableId(conversationId) || usableId(options.modelOptions?._subagentInvocationId))) {
			options = { ...options, modelOptions: Object.fromEntries(Object.entries(options.modelOptions!)
				.filter(([key]) => key !== "_conversationId")) };
		}
		const selected = this.registry.resolve(model.id);
		this.registry.observeRequest(selected, token, options.modelOptions?._conversationId);
		// The chat sends its full history, already compacted. The journal only records the
		// transcript and the last serving model: restoring messages from it would undo that compaction.
		const usesHistory = Boolean(this.history);
		let history: Awaited<ReturnType<ConversationHistory["begin"]>> | undefined;
		try { history = await this.history?.begin(options.modelOptions?._conversationId, messages); }
		catch (error) { if (usesHistory) { throw error; } this.warnHistory(); }
		const emitted: vscode.LanguageModelResponsePart[] = [];
		let failed = false;
		let providerError: unknown;
		// Native sessions predate another model's turns and compactions, so a switch always starts cold.
		const switchedFrom = history?.servedBy && history.servedBy !== model.id ? { [PROVIDER_SWITCH_OPTION]: history.servedBy } : {};
		const responseOptions = usesHistory && history?.transcriptPath
			? { ...options, modelOptions: { ...options.modelOptions, ...switchedFrom, _aabCocoTranscriptPath: history.transcriptPath, _aabTranscriptPath: history.transcriptPath } } : options;
		// Prompts carry attachments as `http://_vscodecontentref_/N` placeholders. A model
		// that quotes one back produces a link the chat view cannot resolve, and Windows or
		// relative paths in a markdown destination open nothing. Rewrite them on the way out.
		const links = new ChatMarkdownLinkStream();
		const emit = (part: vscode.LanguageModelResponsePart): void => {
			if (history) { emitted.push(part); }
			progress.report(part);
		};
		const emitText = (value: string): void => { if (value) { emit(new vscode.LanguageModelTextPart(value)); } };
		// The signal is neither history nor shown text.
		const wantsSignals = options.modelOptions?.[LIMIT_SIGNAL_OPTION] === true;
		const signal = (part: vscode.LanguageModelDataPart): void => { if (wantsSignals) { emitText(links.flush()); progress.report(part); } };
		const wantsPromptCache = options.modelOptions?.[PROMPT_CACHE_OPTION] === true;
		// A non-text part must not jump ahead of buffered prose.
		const report = (part: vscode.LanguageModelResponsePart): void => {
			if (isLimitSignalPart(part)) { signal(part); return; }
			if (isPromptCacheSignalPart(part)) {
				if (wantsPromptCache) { emitText(links.flush()); progress.report(part); }
				return;
			}
			if (part instanceof vscode.LanguageModelTextPart) { emitText(links.push(part.value)); return; }
			emitText(links.flush());
			emit(part);
		};
		try { await selected.provider.provideLanguageModelChatResponse(
			model,
			messages,
			responseOptions,
			{ report },
			token
		); } catch (error) { failed = true; providerError = error; }
			emitText(links.flush());
			if (failed) {
				// A subscription limit or an empty balance escapes as an error only when a provider
				// could not answer itself; the short notice keeps the host from retrying.
				const balance = detectBalanceError(providerError, providerLabelForModel(model.id));
				if (balance) {
					const text = formatBalanceNotice(balance);
					signal(limitSignalPart(balanceSignal(balance, text)));
					emit(new vscode.LanguageModelTextPart(text));
					failed = false;
				}
				const limit = resolveLimit(model.id, providerError);
				if (limit) {
					const text = formatLimitNotice(limit.provider, limit);
					signal(limitSignalPart(limitSignal(limit.provider, limit, text)));
					emit(new vscode.LanguageModelTextPart(text));
					failed = false;
				}
			}
			// A request that failed before any output (an exhausted limit) did not take the chat over.
		try { await history?.complete(emitted, emitted.length > 0 || !failed ? model.id : undefined); }
		catch (error) { if (usesHistory && !failed) { throw new Error("Cannot save the local handoff transcript. Check workspace storage before reloading.", { cause: error }); } this.warnHistory(); }
		if (failed) { throw providerError; }
	}

	/** Characters of one tool result the model's provider forwards uncut; undefined when it does not cut. */
	toolResultCharLimit(modelId: string): number | undefined {
		try {
			const provider = this.registry.resolve(modelId).provider as { toolResultCharLimit?(modelId: string): number | undefined };
			return provider.toolResultCharLimit?.(modelId);
		} catch {
			return undefined;
		}
	}

	/** Releases resources when a chat is left. */
	abandonConversation(conversationId: string): Promise<void> {
		return this.registry.abandonConversation(conversationId);
	}

	provideTokenCount(
		model: vscode.LanguageModelChatInformation,
		value: string | vscode.LanguageModelChatRequestMessage,
		token: vscode.CancellationToken
	): Thenable<number> {
		return this.registry.resolve(model.id).provider.provideTokenCount(model, value, token);
	}

	dispose(): void {
		this.registry.dispose();
	}
}
