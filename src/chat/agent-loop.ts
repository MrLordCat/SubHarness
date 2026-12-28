import * as vscode from "vscode";
import { LIMIT_SIGNAL_OPTION, parseLimitSignal, type LimitSignal } from "../providers/limit-signal";
import { parsePromptCacheSignal, PROMPT_CACHE_OPTION } from "../providers/prompt-cache-signal";
import { HISTORY_RESET_OPTION } from "../providers/provider-switch";
import { historyResetPending, toLanguageModelMessages } from "./lm-messages";
import { appendChatText, type ChatMessage, type ChatPart, type ChatPromptCache, type ChatStructuredPart, type ChatTextKind, type ChatToolImage, type ChatUsage, type ChatUsageTotals } from "./shared/protocol";
import { SUBAGENT_TOOL_NAME } from "./tools/subagent-tool";
import type { ParallelToolDefinition } from "./tools/types";

export interface AgentTurnSink {
	text(kind: ChatTextKind, text: string): void;
	part(part: ChatStructuredPart): void;
	usage(usage: ChatUsage, totals: ChatUsageTotals): void;
	/** Cache counters of a provider prompt that reports them apart from context usage. */
	promptCache?(cache: ChatPromptCache, totals: ChatUsageTotals): void;
	/** Runs right before each request, e.g. to snapshot what a failed request may add. */
	roundStart?(): void;
	/** Runs before a request is sent again after a transient network error, once its partial parts are removed. */
	roundRetry?(info: AgentTurnRetryInfo): void;
}

/** One repeated request after a transient network error. */
export interface AgentTurnRetryInfo {
	/** 1-based retry attempt. */
	attempt: number;
	/** How many retries this request allows. */
	of: number;
	delayMs: number;
	/** The error's message. */
	message: string;
}

export interface ChatToolExecutor {
	readonly tools: readonly vscode.LanguageModelChatTool[];
	invoke(name: string, input: unknown, token: vscode.CancellationToken, callId?: string): Promise<{ text: string; isError: boolean; images?: ChatToolImage[] }>;
}

export interface AgentTurnRequest {
	backend: Pick<vscode.LanguageModelChatProvider, "provideLanguageModelChatResponse">;
	model: vscode.LanguageModelChatInformation;
	history: readonly ChatMessage[];
	conversationId: string;
	turn: number;
	tools: ChatToolExecutor;
	sink: AgentTurnSink;
	token: vscode.CancellationToken;
	maxRounds?: number;
	modelOptions?: Record<string, unknown>;
	/**
	 * The thinking level for the next request, read before every request: a level the user picks while a long turn
	 * runs applies from its next tool round. Wins over `modelOptions.reasoningEffort`; undefined keeps that one.
	 */
	reasoningEffort?: () => string | undefined;
	/** System message text sent before the history. */
	system?: string;
	/** Parts the turn's assistant message already holds, e.g. a compaction made before the first request. */
	initialParts?: readonly ChatPart[];
	/** True when the user queued a message; the turn ends after the current tool round. */
	shouldYield?: () => boolean;
	/**
	 * Runs before every tool round after the first, e.g. to clean a context that grew past its ceiling. The parts it
	 * returns were already added to the turn's stored message and go into the next request.
	 */
	beforeRound?: (round: number) => Promise<readonly ChatPart[]>;
	/**
	 * The turn's assistant message as the chat stores it. A part beforeRound adds can cut that message by part index,
	 * so from then on the requests render it instead of the loop's own copy, which leaves out the subagent cards.
	 */
	message?: () => ChatMessage;
	/** Extra attempts of one request after a transient network error; 0 (default) keeps a failed request failed. */
	transientRetries?: number;
	/** Delays before the retries, in ms; TRANSIENT_RETRY_DELAYS_MS when absent. */
	retryDelays?: readonly number[];
}

export const MAX_TOOL_RESULT_CHARS = 200_000;

/** Delays before each repeated request after a transient network error. */
export const TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 20_000];

/** A chat turn runs until the model stops calling tools or the user presses Stop. */
const DEFAULT_MAX_ROUNDS = Number.POSITIVE_INFINITY;
const TRUNCATION_NOTE = "\n\n[Tool result truncated.]";
const TRANSIENT_NETWORK_ERROR = /\bterminated\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed|other side closed|UND_ERR_|network error|\b50[234]\b|overloaded/i;
/** Auth, payment, limit and context-length errors fail fast: repeating them only hides the real error. */
const PERMANENT_FAILURE = /limit|quota|balance|payment|\b40[123]\b|unauthori[sz]ed|forbidden|context length|too long/i;

function errorTexts(error: unknown, depth = 0): string[] {
	if (error === undefined || error === null || depth > 5) {
		return [];
	}
	if (typeof error === "string") {
		return [error];
	}
	if (typeof error !== "object") {
		return [String(error)];
	}
	const record = error as { message?: unknown; code?: unknown; cause?: unknown };
	const texts: string[] = [];
	if (typeof record.message === "string" && record.message) {
		texts.push(record.message);
	}
	if (typeof record.code === "string" && record.code) {
		texts.push(record.code);
	}
	if (record.cause !== undefined) {
		texts.push(...errorTexts(record.cause, depth + 1));
	}
	return texts.length > 0 ? texts : [String(error)];
}

/** True for a dropped connection, a reset or an overloaded server; false for cancellation, limits and auth errors. */
export function isTransientNetworkError(error: unknown): boolean {
	const text = errorTexts(error).join(" | ");
	return TRANSIENT_NETWORK_ERROR.test(text) && !PERMANENT_FAILURE.test(text);
}

function isCancellation(error: unknown): boolean {
	return error instanceof vscode.CancellationError || (error instanceof Error && error.name === "CancellationError");
}

function waitForRetry(delayMs: number, token: vscode.CancellationToken): Promise<void> {
	if (token.isCancellationRequested) {
		return Promise.reject(new vscode.CancellationError());
	}
	if (!(delayMs > 0)) {
		return Promise.resolve();
	}
	return new Promise<void>((resolve, reject) => {
		let subscription: vscode.Disposable | undefined;
		const timer = setTimeout(() => {
			subscription?.dispose();
			subscription = undefined;
			resolve();
		}, delayMs);
		subscription = token.onCancellationRequested(() => {
			clearTimeout(timer);
			subscription?.dispose();
			subscription = undefined;
			reject(new vscode.CancellationError());
		});
	});
}
const THINKING_PART = (vscode as unknown as Record<string, unknown>)["LanguageModelThinkingPart"] as
	(new (value: string | string[], id?: string) => vscode.LanguageModelResponsePart) | undefined;

function parseUsage(part: vscode.LanguageModelDataPart): ChatUsage | undefined {
	if (part.mimeType !== "usage") {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(part.data));
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") {
		return undefined;
	}
	const record = parsed as Record<string, unknown>;
	const details = typeof record.prompt_tokens_details === "object" && record.prompt_tokens_details !== null
		? record.prompt_tokens_details as Record<string, unknown>
		: undefined;
	const usage: ChatUsage = {};
	if (typeof record.prompt_tokens === "number") {
		usage.promptTokens = record.prompt_tokens;
	}
	if (typeof record.completion_tokens === "number") {
		usage.completionTokens = record.completion_tokens;
	}
	if (typeof record.total_tokens === "number") {
		usage.totalTokens = record.total_tokens;
	}
	if (typeof details?.cached_tokens === "number") {
		usage.cachedTokens = details.cached_tokens;
	}
	return Object.keys(usage).length > 0 ? usage : undefined;
}

function limitNotice(signal: LimitSignal): ChatStructuredPart {
	return {
		kind: "notice",
		level: "warning",
		text: signal.text,
		limit: {
			kind: signal.kind,
			provider: signal.provider,
			...(signal.window ? { window: signal.window } : {}),
			...(signal.resetAt !== undefined ? { resetAt: signal.resetAt } : {}),
		},
	};
}

function addUsage(totals: ChatUsageTotals, usage: ChatUsage): void {
	if (usage.promptTokens === undefined) {
		return;
	}
	totals.requests += 1;
	totals.promptTokens += usage.promptTokens;
	totals.completionTokens += usage.completionTokens ?? 0;
	if (usage.cachedTokens !== undefined) {
		totals.cachedTokens += usage.cachedTokens;
		totals.cacheReported += 1;
		totals.cachedPromptTokens = (totals.cachedPromptTokens ?? 0) + usage.promptTokens;
	}
}

function addPromptCache(totals: ChatUsageTotals, cache: ChatPromptCache): void {
	totals.requests += cache.requests;
	totals.promptTokens += cache.promptTokens;
	totals.completionTokens += cache.completionTokens;
	if (cache.cachedTokens !== undefined) {
		totals.cachedTokens += cache.cachedTokens;
		totals.cacheReported += cache.requests;
		totals.cachedPromptTokens = (totals.cachedPromptTokens ?? 0) + cache.promptTokens;
	}
}

function thinkingText(part: vscode.LanguageModelResponsePart): string {
	const value = (part as { value?: unknown }).value;
	if (typeof value === "string") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.filter((item): item is string => typeof item === "string").join("");
	}
	return "";
}

export async function runAgentTurn(request: AgentTurnRequest): Promise<{ rounds: number; stopReason: "done" | "maxRounds" | "yielded" }> {
	const maxRounds = request.maxRounds ?? DEFAULT_MAX_ROUNDS;
	const parts: ChatPart[] = [...(request.initialParts ?? [])];
	const assistant: ChatMessage = { id: "agent-message", role: "assistant", turn: request.turn, createdAt: Date.now(), parts };
	const completed: ChatUsageTotals = { requests: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, cacheReported: 0, cachedPromptTokens: 0 };
	let roundUsage: ChatUsage | undefined;
	let stored = false;
	const maxRetries = Math.max(0, Math.floor(request.transientRetries ?? 0));
	const retryDelays = request.retryDelays && request.retryDelays.length > 0 ? request.retryDelays : TRANSIENT_RETRY_DELAYS_MS;
	for (let round = 1; round <= maxRounds; round++) {
		if (request.token.isCancellationRequested) {
			throw new vscode.CancellationError();
		}
		if (round > 1 && request.beforeRound) {
			const added = await request.beforeRound(round);
			if (request.token.isCancellationRequested) {
				throw new vscode.CancellationError();
			}
			if (added.length > 0) {
				parts.push(...added);
				stored = request.message !== undefined;
			}
		}
		roundUsage = undefined;
		const roundCache: ChatPromptCache[] = [];
		const calls: Array<{ callId: string; name: string; input: unknown }> = [];
		const roundTotals = (usage = roundUsage): ChatUsageTotals => {
			const totals = { ...completed };
			if (usage) {
				addUsage(totals, usage);
			}
			for (const cache of roundCache) {
				addPromptCache(totals, cache);
			}
			return totals;
		};
		// The notice text that follows a limit signal is already shown by the notice part.
		let signalledText = "";
		const progress: vscode.Progress<vscode.LanguageModelResponsePart> = {
			report: part => {
				if (part instanceof vscode.LanguageModelTextPart) {
					let value = part.value;
					if (signalledText) {
						if (signalledText.startsWith(value)) {
							signalledText = signalledText.slice(value.length);
							return;
						}
						value = value.startsWith(signalledText) ? value.slice(signalledText.length) : value;
						signalledText = "";
					}
					if (!value) {
						return;
					}
					request.sink.text("text", value);
					appendChatText(parts, "text", value);
				} else if (part instanceof vscode.LanguageModelToolCallPart) {
					const call: ChatStructuredPart = { kind: "toolCall", callId: part.callId, name: part.name, input: part.input };
					request.sink.part(call);
					parts.push(call);
					calls.push({ callId: part.callId, name: part.name, input: part.input });
				} else if (part instanceof vscode.LanguageModelDataPart) {
					const signal = parseLimitSignal(part);
					if (signal) {
						const notice = limitNotice(signal);
						request.sink.part(notice);
						parts.push(notice);
						signalledText = signal.text;
						return;
					}
					const cache = parsePromptCacheSignal(part);
					if (cache) {
						roundCache.push(cache);
						request.sink.promptCache?.(cache, roundTotals());
						return;
					}
					const usage = parseUsage(part);
					if (usage) {
						roundUsage = usage;
						request.sink.usage(usage, roundTotals(usage));
					}
				} else if (THINKING_PART && part instanceof THINKING_PART) {
					const text = thinkingText(part);
					if (text) {
						request.sink.text("thinking", text);
						appendChatText(parts, "thinking", text);
					}
				}
			},
		};
		for (let attempt = 0; ; attempt++) {
			if (request.token.isCancellationRequested) {
				throw new vscode.CancellationError();
			}
			request.sink.roundStart?.();
			const partsBefore = parts.length;
			const conversation = [...request.history, stored && request.message ? request.message() : assistant];
			// Until a model answers after the newest compaction, its native session still holds the history from before.
			const reset = historyResetPending(conversation) ? { [HISTORY_RESET_OPTION]: true } : {};
			const effort = request.reasoningEffort?.();
			try {
				await request.backend.provideLanguageModelChatResponse(request.model, toLanguageModelMessages(conversation, { system: request.system, imageInput: request.model.capabilities?.imageInput === true }), {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
					tools: request.tools.tools,
					modelOptions: { ...request.modelOptions, ...(effort ? { reasoningEffort: effort } : {}), ...reset, _conversationId: request.conversationId, _turnIndex: request.turn, [LIMIT_SIGNAL_OPTION]: true, [PROMPT_CACHE_OPTION]: true },
				}, progress, request.token);
				break;
			} catch (error) {
				if (request.token.isCancellationRequested || isCancellation(error) || attempt >= maxRetries || !isTransientNetworkError(error)) {
					throw error;
				}
				const retry = attempt + 1;
				const delayMs = retryDelays[Math.min(retry - 1, retryDelays.length - 1)] ?? 0;
				// The failed attempt's stream is replayed in full: its partial parts must not reach the next request.
				parts.length = partsBefore;
				calls.length = 0;
				roundCache.length = 0;
				roundUsage = undefined;
				signalledText = "";
				request.sink.roundRetry?.({ attempt: retry, of: maxRetries, delayMs, message: error instanceof Error ? error.message : String(error) });
				await waitForRetry(delayMs, request.token);
			}
		}
		if (roundUsage) {
			addUsage(completed, roundUsage);
		}
		for (const cache of roundCache) {
			addPromptCache(completed, cache);
		}
		if (request.token.isCancellationRequested) {
			throw new vscode.CancellationError();
		}
		if (calls.length === 0) {
			return { rounds: round, stopReason: "done" };
		}
		const invoke = async (call: typeof calls[number]): Promise<void> => {
			if (request.token.isCancellationRequested) {
				throw new vscode.CancellationError();
			}
			let outcome: { text: string; isError: boolean; images?: ChatToolImage[] };
			try {
				outcome = await request.tools.invoke(call.name, call.input, request.token, call.callId);
			} catch (error) {
				outcome = { text: error instanceof Error ? error.message : String(error), isError: true };
			}
			const truncated = outcome.text.length > MAX_TOOL_RESULT_CHARS;
			const images = outcome.images && outcome.images.length > 0 ? outcome.images : undefined;
			const result: ChatStructuredPart = {
				kind: "toolResult",
				callId: call.callId,
				text: truncated ? `${outcome.text.slice(0, MAX_TOOL_RESULT_CHARS)}${TRUNCATION_NOTE}` : outcome.text,
				isError: outcome.isError,
				...(truncated ? { truncated: true } : {}),
				...(images ? { images } : {}),
			};
			request.sink.part(result);
			parts.push(result);
		};
		const resultsStart = parts.length;
		const pending: Array<() => Promise<void>> = [];
		const subagents: Promise<void>[] = [];
		let active = 0;
		const pump = (): void => {
			while (active < 3 && pending.length > 0) {
				active++;
				void pending.shift()!().finally(() => { active--; pump(); });
			}
		};
		const parallelNames = new Set(request.tools.tools.filter(tool => (tool as ParallelToolDefinition).parallel === true).map(tool => tool.name));
		try {
			for (let index = 0; index < calls.length;) {
				const call = calls[index];
				if (call.name === SUBAGENT_TOOL_NAME) {
					index++;
					subagents.push(new Promise<void>(resolve => {
						pending.push(async () => { try { await invoke(call); } catch { /* cancellation is checked below */ } finally { resolve(); } });
					}));
					pump();
				} else if (parallelNames.has(call.name)) {
					const batch: typeof calls = [];
					while (index < calls.length && parallelNames.has(calls[index].name) && calls[index].name !== SUBAGENT_TOOL_NAME) {
						batch.push(calls[index++]);
					}
					let next = 0;
					const worker = async (): Promise<void> => {
						while (next < batch.length && !request.token.isCancellationRequested) {
							await invoke(batch[next++]);
						}
					};
					await Promise.all(Array.from({ length: Math.min(5, batch.length) }, worker));
					if (request.token.isCancellationRequested) { throw new vscode.CancellationError(); }
				} else {
					index++;
					await invoke(call);
				}
			}
		} finally {
			await Promise.all(subagents);
		}
		const order = new Map(calls.map((call, index) => [call.callId, index]));
		const resultParts = parts.splice(resultsStart);
		resultParts.sort((a, b) => (a.kind === "toolResult" ? order.get(a.callId) ?? 0 : 0) - (b.kind === "toolResult" ? order.get(b.callId) ?? 0 : 0));
		parts.push(...resultParts);
		if (request.token.isCancellationRequested) {
			throw new vscode.CancellationError();
		}
		if (request.shouldYield?.()) {
			return { rounds: round, stopReason: "yielded" };
		}
	}
	const notice: ChatStructuredPart = { kind: "notice", level: "warning", text: `The turn stopped after ${maxRounds} tool rounds. Continue with a narrower follow-up task, or split the work into smaller steps.` };
	request.sink.part(notice);
	parts.push(notice);
	return { rounds: maxRounds, stopReason: "maxRounds" };
}
