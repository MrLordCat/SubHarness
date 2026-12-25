
import * as vscode from "vscode";
import { ApiSourceRouter } from "./providers/api-source-router";
import { CursorSourceAdapter } from "./providers/api-source-router";
import { NODIVIDIN_SOURCE_KEY, NodividinSignedOutError, parseApiError } from "./nodividin/api";
import { applyNodividinReasoning } from "./nodividin/reasoning";
import type { NodividinService } from "./nodividin/service";
import { NodividinSourceAdapter } from "./nodividin/source-adapter";
import { detectBalanceError, detectBalanceFailure, ProviderBalanceError } from "./providers/balance-errors";
import { reportBalanceNotice, reportLimitNotice } from "./providers/limit-signal";
import { isHistoryReset } from "./providers/provider-switch";
import { CursorSdkTransport, type CursorSdkDependencies } from "./cursor/sdk-transport";
import { CursorProfileTransport } from "./cursor/profile-transport";
import type { CursorRecordedUsage, CursorLiveTurn } from "./cursor/turn-metrics";
import { modelInformation } from "./providers/model-descriptor";
import { AsyncResourceCache } from "./providers/async-resource-cache";
import { ProbeBackoff } from "./providers/probe-backoff";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
    CancellationToken,
    LanguageModelChatInformation,
    LanguageModelChatMessage,
    LanguageModelChatRequestMessage,
    ProvideLanguageModelChatResponseOptions,
    LanguageModelResponsePart,
    Progress,
} from "vscode";
import { BaseChatModelProvider, DEFAULT_CONTEXT_LENGTH, DEFAULT_MAX_OUTPUT_TOKENS } from "./base-provider";
import {
    CONFIG_SECTION,
    DEFAULT_LOCAL_REASONING_BUDGET,
    DEEPSEEK_CONTEXT_LENGTH,
    DEFAULT_DEEPSEEK_CONTEXT_LIMIT,
    DEEPSEEK_MAX_OUTPUT_TOKENS,
    DEEPSEEK_SERVER_URL,
    DEFAULT_SERVER_URL,
} from "./constants";
import {
    calculateContextBudget,
    DEFAULT_COMPACTION_TARGET_RATIO,
    estimateContextUsage,
    normalizeCompactionTargetRatio,
    selectContextCompaction,
    updateHeuristicCalibration,
} from "./context/context-budget";
import {
    compactMessages,
    compactMessagesDetailed,
    isCompactionSummary,
} from "./context/message-compaction";
import {
    MANUAL_COMPACTION_EXPIRY_MS,
    MANUAL_COMPACTION_TRIGGER,
    normalizeManualCompactionConversationId,
    sanitizeManualCompactionHistory,
} from "./context/manual-compaction";
import {
    ReasoningRepetitionDetector,
    ReasoningRepetitionError,
} from "./context/reasoning-repetition";
import {
    DEEPSEEK_COMPACTION_SUMMARY_MAX_CHARS,
    requestDeepSeekCompactionSummary,
} from "./context/deepseek-compaction-summary";
import { resolveOutputTokenBudget } from "./context/output-budget";
import { ServerTokenCounter } from "./context/server-token-counter";
import {
    buildKnowledgeSystemPrompt,
    formatLocalDate,
    injectKnowledgeSystemPrompt,
    normalizeKnowledgeMode,
} from "./context/system-prompt";
import { summarizeToolResultContent } from "./context/tool-result-summary";
import { calculatePromptCacheUsage, estimateChatTokenUsage, mergeChatTokenUsage, type ChatTokenUsage } from "./context/usage";
import {
    buildCacheDiagnostics,
    conversationMessageKey,
    isSameConversationMessage,
    normalizeSystemDate,
    type CachePrefixTelemetry,
} from "./context/cache-diagnostics";
import {
    calculateOverallHealth,
    type HealthCheckItem,
    type ProviderHealthReport,
    type ProviderHealthSourceReport,
} from "./diagnostics/provider-health";
import { BoundedMap, convertMessages, convertTools, sanitizeFunctionName, stableJsonStringify, stripTerminalControlNoise, validateRequest, type ToolCallingMode, type ToolResultMode } from "./utils";
import { prepareHttpToolHistory } from "./providers/http-tool-history";
import { LlamaLogSink } from "./logger";
import { RepeatedFailureLog } from "./repeated-failure-log";
import { buildMemoryQuery, injectAppendOnlySharedMemoryContext } from "./memory/prompt";
import { getCurrentWorkspaceScopeId } from "./memory/scope";
import type { SharedMemoryContextProvider, SharedMemoryPromptContext } from "./memory/types";
import { setSubagentModelProfiles, subagentProviderForSource } from "./subagent-guidance";
import {
    createModelSources,
    encodeProviderModelId,
    isDeepSeekVisionModel,
    normalizeServerUrl,
    parseProviderModelId,
    resolveModelFamily,
    type ChatModelSource,
    type LlamaCppModelInfo,
} from "./model-sources/source-routing";
import {
    createReasoningConfigurationSchema,
    resolveReasoningBudget,
    resolveRequestThinkingMode,
} from "./reasoning";
import { buildChatCompletionRequest } from "./request/chat-request";
import {
    blockingOpenCodeWindow,
    fetchOpenCodeUsage,
    isOpenCodeBase,
    isOpenCodeGoBase,
    isOpenCodeModelOffered,
    normalizeOpenCodeModelList,
    openCodeHeaders,
    openCodeLimitMatch,
    parseOpenCodeCatalog,
    pickOpenCodeReasoningEffort,
} from "./api-providers/opencode";
import { LimitGate, SubscriptionLimitError, type LimitMatch } from "./providers/limit-errors";
import { SerialRequestQueue, type ChatRequestSlotLease } from "./transport/request-queue";
import {
    detectRepeatedToolCallLoop,
    injectToolLoopGuard,
    TOOL_CALL_CONTINUATION_PROMPT,
    ToolCallValidationError,
    type ToolCallReliabilityMetrics,
} from "./tools/tool-call-reliability";
import { toolResultCharLimit } from "./tools/tool-result-limits";
import {
    getChatCompletionsEndpoint,
    getModelsEndpoint,
    getModelCatalogEntries,
    cloudflareSessionAffinity,
    isCloudflareWorkersAiBase,
    isDeepSeekEndpoint,
    pickModelCatalogId,
    isTransientHttpStatus,
    OpenAIHttpTransport,
    parseRetryAfterMs,
    readHttpErrorText,
} from "./transport/openai-http";
import type { OpenAIChatMessage } from "./types";

type ToolResultModeConfig = "auto" | "tool" | "user";
type ToolCallingModeConfig = "classic" | "apiDirect";

const MAX_CONTEXT_LENGTH = 1048576;
const UNREACHABLE_SOURCE_RETRY_MS = 15_000;
const UNREACHABLE_SOURCE_MAX_RETRY_MS = 60_000;
const RUNTIME_CONTEXT_MISS_RETRY_MS = 30_000;
// Parallel subagents and the chat on one API must not wait for each other; a local llama.cpp server has one slot.
const REMOTE_PARALLEL_REQUESTS = 4;

/** A catalog source failed moments ago; its stale catalog is served without a request. */
class SourceRetryDeferredError extends Error {}

interface RuntimeContextCacheEntry {
    serverUrl: string;
    apiKeyPresent: boolean;
    fetchedAt: number;
    contextLength: number;
}

export interface LlamaChatUsageSegmentMetrics {
    index: number;
    recordedAt: string;
    inputTokens: number;
    cachedInputTokens: number;
    freshInputTokens?: number;
    cacheCreationInputTokens?: number;
    outputTokens: number;
    reasoningOutputTokens: number;
    totalTokens: number;
    cacheHitPercent?: number;
}

export interface LlamaChatTurnStepMetrics {
    id: string;
    index: number;
    kind: "model" | "tool";
    label: string;
    status: "running" | "completed" | "failed" | "timed_out" | "cancelled";
    toolCategory?: "vscode" | "catalog";
    startedAt: string;
    completedAt?: string;
    durationMs?: number;
    inputTokens?: number;
    cachedInputTokens?: number;
    cacheCreationInputTokens?: number;
    outputTokens?: number;
    reasoningOutputTokens?: number;
    totalTokens?: number;
    cacheHitPercent?: number;
}

export interface LlamaChatTurnMetrics {
    requestId: string;
    modelId: string;
    providerKind?: "local" | "deepseek" | "codex" | "claude" | "coco" | "cursor" | "cloudflare" | "openrouter";
    lifecyclePhase?: "running" | "completed" | "timed_out" | "interrupted" | "abandoned" | "failed";
    terminalDetail?: string;
    threadMode?: "new" | "reused" | "tool-resume" | "interrupted-resume" | "rollover";
    sessionMode?: "new" | "warm" | "restored" | "rollover" | "resume-fallback";
    threadReuseMissReason?: string;
    conversationKey?: string;
    durationMs: number;
    /** Epoch ms when the chat handed this turn to the provider. */
    startedAtMs?: number;
    /** Wall-clock pause between this conversation's previous completed turn and this request, measured by the provider. */
    gapSinceLastResponseMs?: number;
    /** Whether the gap led into a tool-continuation round ("tool") or a fresh user turn ("user"). */
    gapKind?: "tool" | "user";
    queueWaitMs: number;
    /** How many host-side token-count RPC calls this request caused (memoised to ~0). */
    hostTokenCountCalls?: number;
    /** Number of messages the chat passed to the provider for this turn. */
    messageCount?: number;
    firstTokenLatencyMs?: number;
    /** Time until the first user-visible assistant text, when distinct from first model activity. */
    firstVisibleLatencyMs?: number;
    emittedParts: number;
    outputChars: number;
    thinkingChars: number;
    estimatedOutputTokens: number;
    outputTokens?: number;
    reasoningOutputTokens?: number;
    tokensPerSecond?: number;
    promptTokens: number;
    cachedPromptTokens?: number;
    cacheWriteInputTokens?: number;
    promptCacheHitPercent?: number;
    initialSegmentCacheHitPercent?: number;
    continuationCacheHitPercent?: number;
    finalSegmentInputTokens?: number;
    finalSegmentCachedInputTokens?: number;
    /** Classified reason when upstream prompt cache missed most of the prefix. */
    cacheMissReason?: string;
    /** Human-readable explanation for the cache miss. */
    cacheMissDetail?: string;
    /** Cursor exposes aggregate run usage, without per-model-call cache or compaction telemetry. */
    cursorCacheDiagnostics?: {
        usageScope: "native-run-aggregate";
        modelCallBreakdown: "unreported";
        compactionStatus: "unreported";
        nativeRunId?: string;
        sessionReason?: string;
        sentTextChars?: number;
        sentMessages?: number;
        sentImages?: number;
        toolCatalogHash?: string;
        toolCatalogChanged?: boolean;
        toolCatalogChangesDuringRun: number;
        uncachedInputTokens?: number;
    };
    /** Classified original error from a rejected Claude durable resume. */
    resumeFailureReason?: string;
    /** Lifecycle stage at which Claude durable resume failed. */
    resumeFailureStage?: string;
    /** Original truncated SDK error before Claude switched to full-input fallback. */
    resumeFailureDetail?: string;
    /** Policy decision made before a Claude full-input resume fallback. */
    resumeFallbackDecision?: string;
    /** Estimated cold replay size, including the advertised tool schema. */
    resumeFallbackEstimatedInputTokens?: number;
    /** Configured maximum estimated replay size for automatic fallback. */
    resumeFallbackMaxInputTokens?: number;
    /** Configured Agent SDK model-segment limit for this outer turn. */
    turnMaxModelSegments?: number;
    /** Configured cumulative processed-input limit for this outer turn. */
    turnMaxCumulativeInputTokens?: number;
    /** Safety guard that stopped an expensive Claude turn. */
    safetyStopReason?: string;
    /** Human-readable safety stop explanation. */
    safetyStopDetail?: string;
    /** Number of leading messages that matched the previous request byte-for-byte. */
    prefixIdenticalMessageCount?: number;
    /** Total message count in the previous request, for comparison. */
    prefixPreviousMessageCount?: number;
    /** Percentage of previous message characters that reappeared in the current prefix. */
    prefixReusableMessagePercent?: number;
    /** Whether static request fields (temperature, model, etc.) matched the previous turn. */
    prefixStaticFieldsMatch?: boolean;
    /** Whether the tool catalog was unchanged from the previous turn. */
    prefixToolsMatch?: boolean;
    /** True when this turn was executed by a subagent rather than the main conversation. */
    isSubagent?: boolean;
    /** Codex input mode for this turn: full / user-turn / tool-result. */
    inputMode?: string;
    /** True when auto-compaction reduced the message count this turn. */
    compacted?: boolean;
    parentRequestId?: string;
    parentToolCallId?: string;
    /** CloudFront/ELB `Via` header — identifies the backend edge node. */
    backendVia?: string;
    /** CloudFront `X-Amz-Cf-Pop` header — geographic edge location. */
    backendCfPop?: string;
    /** DeepSeek `x-ds-trace-id` header — internal request trace. */
    backendTraceId?: string;
    modelTurns: number;
    usageEstimated: boolean;
    retriedAfterOverflow: boolean;
    toolCalls: number;
    delegatedToolCalls?: number;
    catalogToolCalls?: number;
    toolDurationTotalMs?: number;
    averageToolDurationMs?: number;
    maximumToolDurationMs?: number;
    p95ToolDurationMs?: number;
    toolCallBreakdown?: Record<string, number>;
    usageSegments?: LlamaChatUsageSegmentMetrics[];
    usageSegmentsTruncated?: boolean;
    steps?: LlamaChatTurnStepMetrics[];
    metricsSource?: "rollout" | "live";
    repairedToolCalls: number;
    rejectedToolCalls: number;
    schemaRejectedToolCalls: number;
    toolCallRepairRetries: number;
    toolLoopDetected: boolean;
    reasoningLoopDetected?: boolean;
    reasoningLoopRetries?: number;
    /** Tool results whose text indicates the tool failed at execution time. */
    toolExecutionErrors?: number;
    /** Which calls failed (name/command/output head) — shown in the Errors tab. */
    toolExecutionErrorDetails?: Array<{ name?: string; command?: string; head?: string }>;
}

export interface LlamaChatContextUsageMetrics {
    requestId: string;
    modelId: string;
    attemptNo: number;
    contextLength: number;
    inputBudget: number;
    softInputTarget: number;
    hardInputTarget: number;
    messageTokensBeforeCompact: number;
    messageTokensAfterCompact: number;
    /** Configured retained-message budget for the compaction that ran. */
    compactionTargetTokens?: number;
    /** Final message tokens as a percentage of compactionTargetTokens. */
    compactionTargetFillPercent?: number;
    /** Final message tokens as a percentage of the pre-compaction messages. */
    compactionRetainedPercent?: number;
    messageCountBeforeCompact: number;
    messageCountAfterCompact: number;
    toolTokens: number;
    /** Estimated tokens of system-role messages that lead the request. */
    systemTokens?: number;
    /** Context tokens not attributed to compacted messages or tool schemas. */
    otherTokens?: number;
    /** Ordered, mutually exclusive local estimate of the actual outgoing prompt. */
    promptSegments?: LlamaPromptSegment[];
    replyReserveTokens: number;
    cappedTools: number;
    autoCompacted: boolean;
    hardCompacted: boolean;
    estimatedUsedTokens: number;
    estimatedFreeTokens: number;
    estimatedUsagePercent: number;
    tokenCountSource: "server" | "heuristic";
    rawMaxTokens?: number;
    usableMaxTokens?: number;
    categories?: Array<{ name: string; tokens: number }>;
}

export type LlamaPromptSegmentKind =
    | "system"
    | "tools"
    | "shared_memory"
    | "guard"
    | "user"
    | "user_context"
    | "assistant"
    | "reasoning"
    | "tool_calls"
    | "tool_results"
    | "summary"
    | "other";

export interface LlamaPromptSegment {
    kind: LlamaPromptSegmentKind;
    label: string;
    tokens: number;
    messageCount?: number;
}

interface PreparedMessagesForBudget {
    messages: OpenAIChatMessage[];
    initialTokenEstimate: number;
    finalTokenEstimate: number;
    initialMessageCount: number;
    finalMessageCount: number;
    compactionTargetTokens?: number;
    autoCompacted: boolean;
    hardCompacted: boolean;
    hardTarget: number;
    tokenCountSource: "server" | "heuristic";
}

interface CachePrefixSnapshot {
    requestId: string;
    /** Model id that produced the snapshot — a model switch invalidates prefix reuse. */
    modelId: string;
    staticFieldsHash: string;
    toolsHash: string;
    toolsCount: number;
    /** Advertised tool names (sorted) — for a readable diff when toolsMatch fails. */
    toolNames?: string[];
    systemHash?: string;
	/** systemHash with the "Current date: YYYY-MM-DD" line normalized away,
	 *  so a midnight date rollover is distinguishable from a real system change. */
	systemHashNormalized?: string;
    messageParts: string[];
    messageChars: number;
	/** Provider-only memory/guard messages that are sent but excluded from durable alignment. */
	ephemeralHash?: string;
	ephemeralChars?: number;
    /** When this snapshot was stored; optional for files written before per-scope storage. */
    updatedAt?: number;
    migratedFromPrefix?: boolean;
}

/**
 * Context usage as the log stores it: the ordered prompt segments (hundreds of entries in a long chat, about 16 KB a
 * request) are summed per kind. The full list stays in the in-memory event that the Session Quality panel reads.
 */
export function contextUsageForLog<T extends { promptSegments?: LlamaPromptSegment[] }>(usage: T): Omit<T, "promptSegments"> & { promptSegmentTotals?: Record<string, { tokens: number; messages: number; runs: number }> } {
    const { promptSegments, ...rest } = usage;
    if (!promptSegments || promptSegments.length === 0) {
        return rest;
    }
    const promptSegmentTotals: Record<string, { tokens: number; messages: number; runs: number }> = {};
    for (const segment of promptSegments) {
        const total = promptSegmentTotals[segment.kind] ??= { tokens: 0, messages: 0, runs: 0 };
        total.tokens += segment.tokens;
        total.messages += segment.messageCount ?? 0;
        total.runs += 1;
    }
    return { ...rest, promptSegmentTotals };
}

/** Remove provider-only alignment metadata before serializing a message to the API. */
function toWireMessage(message: OpenAIChatMessage): OpenAIChatMessage {
    const wire = { ...message };
    delete wire.ephemeral;
    delete wire.providerOverlay;
    delete wire.sharedMemoryRevisions;
    return wire;
}

interface StableToolCatalogSnapshot {
    tools: NonNullable<ReturnType<typeof convertTools>["tools"]>;
    toolChoice: ReturnType<typeof convertTools>["tool_choice"];
    fingerprint: string;
    updatedAt: number;
    /** apiDirectMaxTools in effect when the snapshot was taken — a user change
     *  to this setting invalidates the retained catalog so the new tool set
     *  actually takes effect (at the cost of one cold prefix). */
    maxToolsAtSnapshot?: number;
}

interface ConversationMessageSnapshot {
    messages: OpenAIChatMessage[];
    tokenCount: number;
    updatedAt: number;
    migratedFromPrefix?: boolean;
}

/** One scope's persisted cache state: `<globalStorage>/session-state/<sha256(scope)>.json`. */
interface SessionScopeStateFile {
    version: 1;
    scope: string;
    updatedAt: number;
    prefixSnapshot?: CachePrefixSnapshot;
    conversation?: ConversationMessageSnapshot;
    toolCatalog?: StableToolCatalogSnapshot;
}

interface SessionStateFileInfo {
    filePath: string;
    mtimeMs: number;
    size: number;
}

/** Overrides used by tests; production always uses the static retention limits. */
interface SessionStateRetentionLimits {
    maxAgeMs?: number;
    maxFiles?: number;
    maxBytes?: number;
}

interface CacheBackendSnapshot {
    via?: string;
    cfPop?: string;
    /** Omitted for multi-segment turns whose accumulated usage is not comparable. */
    promptTokens?: number;
}

const CACHE_CONTROL_MARKER = /"mimeType"\s*:\s*"cache_control"/g;
const CACHE_CONTROL_TEXT_MARKER = /\[data cache_control(?:,[^\]\n]*)?\]/g;

/** Spans of every balanced JSON object in the text, string literals respected. */
function collectJsonObjectSpans(text: string): Array<{ start: number; end: number }> {
    const spans: Array<{ start: number; end: number }> = [];
    const stack: number[] = [];
    let inString = false;
    let escaped = false;
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (inString) {
            if (escaped) {
                escaped = false;
            } else if (code === 92 /* \ */) {
                escaped = true;
            } else if (code === 34 /* " */) {
                inString = false;
            }
            continue;
        }
        if (code === 34 /* " */) {
            inString = true;
        } else if (code === 123 /* { */) {
            stack.push(index);
        } else if (code === 125 /* } */) {
            const start = stack.pop();
            if (start !== undefined) {
                spans.push({ start, end: index + 1 });
            }
        }
    }
    return spans;
}

/**
 * Removes VS Code cache-breakpoint markers from tool result text.
 *
 * VS Code renders these markers in more than one shape (`{"$mid":N,...,"data":"..."}`
 * and `{"type":"data",...,"bytes":N}`) and moves them between messages as the
 * conversation grows. Any marker left behind rewrites historical tool output on
 * a later turn and destroys the upstream prompt-cache prefix, so every shape has
 * to be stripped by locating the innermost object that carries the mime type.
 */
export function stripCacheControlArtifacts(text: string): string {
    if (!text.includes("cache_control")) {
        return text;
    }

    const markers: number[] = [];
    CACHE_CONTROL_MARKER.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CACHE_CONTROL_MARKER.exec(text)) !== null) {
        markers.push(match.index);
    }

    let result = text;
    if (markers.length > 0) {
        const spans = collectJsonObjectSpans(text);
        const chosen: Array<{ start: number; end: number }> = [];
        for (const position of markers) {
            let innermost: { start: number; end: number } | undefined;
            for (const span of spans) {
                if (span.start > position || position >= span.end) {
                    continue;
                }
                if (!innermost || span.end - span.start < innermost.end - innermost.start) {
                    innermost = span;
                }
            }
            if (innermost) {
                chosen.push(innermost);
            }
        }

        if (chosen.length > 0) {
            chosen.sort((left, right) => left.start - right.start);
            const merged: Array<{ start: number; end: number }> = [];
            for (const span of chosen) {
                const last = merged[merged.length - 1];
                if (last && span.start <= last.end) {
                    last.end = Math.max(last.end, span.end);
                } else {
                    merged.push({ ...span });
                }
            }
            let rebuilt = "";
            let cursor = 0;
            for (const span of merged) {
                rebuilt += text.slice(cursor, span.start);
                cursor = span.end;
            }
            result = rebuilt + text.slice(cursor);
        }
    }

    return result.replace(CACHE_CONTROL_TEXT_MARKER, "");
}

/** A 401, 402 or 403 from the DeepSeek summary pauses it for this long; the fallback compaction runs meanwhile. */
export const DEEPSEEK_SUMMARY_BACKOFF_MS = 30 * 60_000;

/**
 * Chat model provider for Llama.cpp servers.
 * Implements the VS Code language model chat provider interface for Llama.cpp compatible APIs.
 * Handles model discovery, chat responses, and streaming from local Llama.cpp instances.
 *
 */
export class LlamaCppChatModelProvider extends BaseChatModelProvider {
    private readonly _onDidChangeLanguageModelChatInformation = new vscode.EventEmitter<void>();
    readonly onDidChangeLanguageModelChatInformation = this._onDidChangeLanguageModelChatInformation.event;
    private readonly _onDidUpdateContextUsage = new vscode.EventEmitter<LlamaChatContextUsageMetrics>();
    readonly onDidUpdateContextUsage = this._onDidUpdateContextUsage.event;
    private readonly _onDidCompleteChatTurn = new vscode.EventEmitter<LlamaChatTurnMetrics>();
    readonly onDidCompleteChatTurn = this._onDidCompleteChatTurn.event;
    private readonly modelListCache = new AsyncResourceCache<LlamaCppModelInfo[]>();
    private readonly catalogCredentials = new Map<string, { key?: string; revision: number }>();
    private readonly runtimeContextCache = new Map<string, RuntimeContextCacheEntry>();
    /**
     * Catalog sources whose model list failed recently. VS Code re-reads the
     * catalog many times a minute while an agent runs; a server that is down
     * is asked again only after this pause (15 s, doubling up to 60 s).
     */
    private readonly unreachableSources = new Map<string, { retryAt: number; delayMs: number }>();
    /**
     * Background probes of the local llama.cpp server while it is off:
     * 15 s, 30 s, 1 min, 2 min, 5 min, then 5 min. Chat requests are never
     * deferred; a successful local request or probe clears the pause.
     */
    /** OpenCode session for requests outside a chat conversation (summaries, probes): stable for this window. */
    private readonly openCodeFallbackSession = randomUUID();
    /** Blocks OpenCode Go requests while a usage window is used up, until it resets. */
    private readonly openCodeLimitGate = new LimitGate();
    private openCodeUsageCheck: { at: number; key: string; limit: LimitMatch | undefined } | undefined;
    private openCodeResetTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly localProbeBackoff = new ProbeBackoff({
        onChange: state => this.log("local.probe.backoff", {
            failures: state.failureCount,
            nextDelayMs: state.delayMs,
            nextProbeAt: state.nextProbeAt === undefined ? undefined : new Date(state.nextProbeAt).toISOString(),
        }),
    });
    /** `/slots` probes that returned nothing, so they are not repeated on every poll. */
    private readonly runtimeContextMisses = new Map<string, number>();
    private readonly cachePrefixSnapshots = new BoundedMap<string, CachePrefixSnapshot>(32);
    private readonly stableToolCatalogs = new BoundedMap<string, StableToolCatalogSnapshot>(32);
    /** Count of tool results that indicated execution failures in the current turn. */
    private lastToolExecutionErrorCount = 0;
    private diagUserPartsLoggedRequestId: string | undefined;
    private lastToolExecutionErrorDetails: Array<{ name?: string; command?: string; head?: string }> = [];
    private readonly conversationMessageSnapshots = new BoundedMap<string, ConversationMessageSnapshot>(4);
    /** Chats whose server rejected tool-role results; later requests start in user mode so the user-format snapshot still aligns. */
    private readonly userToolResultScopes = new Set<string>();
    /** Conversation scopes already served since this provider instance started. */
    private readonly scopesSeenSinceStartup = new Set<string>();
    /**
     * Subagent run scopes, oldest first. A run is short-lived and is never
     * resumed after a restart, so its state stays in memory and only the most
     * recent runs keep it: otherwise every run would take a slot that a chat's
     * persisted cache state needs.
     */
    private readonly ephemeralScopes = new Set<string>();
    private static readonly MAX_EPHEMERAL_SCOPES = 8;
    private static readonly EPHEMERAL_SCOPE_TAG = "\0subagent\0";
    private readonly chatRequestQueues = new Map<string, SerialRequestQueue>();
    private reasoningMapLoaded = false;
    private readonly httpTransport = new OpenAIHttpTransport();
    private readonly serverTokenCounter = new ServerTokenCounter(
        (url, init, timeoutMs, cancellation) => this.httpTransport.request(url, init, timeoutMs, cancellation)
    );
    /**
     * Running calibration factor for the heuristic token counter.
     * Updated after every turn with server-reported prompt_tokens so the
     * heuristic converges toward the actual tokenizer even for tool-heavy
     * conversations where chars/4 is inaccurate.
     * 1.0 = no correction; <1.0 = heuristic over-estimates; >1.0 = under-estimates.
     */
    private heuristicCalibration = 1.0;

    /**
     * When a turn was sent with a compacted history, records when that request
     * left this extension. DeepSeek materializes the new disk-cache prefix
     * asynchronously, so the immediately following tool-result round may miss
     * even with an identical prefix. The grace wait lets the write land first.
     */
    private readonly lastCompactionSentAtByScope = new Map<string, number>();
    private readonly lastTurnCompactedByScope = new Map<string, boolean>();
    /** Last server cache counters and route, scoped to one model conversation. */
    private readonly lastCacheBackendByScope = new BoundedMap<string, CacheBackendSnapshot>(32);
    private readonly lastResponseEndedAtByScope = new Map<string, number>();
    /**
     * Shared-memory prompt selected for the active genuine user turn.
     *
     * Tool-result rounds are continuations of that turn. Re-running retrieval
     * on every such round can change the injected message in the middle of the
     * prompt and invalidate the entire cached assistant/tool suffix after it.
     * A null value records that retrieval legitimately selected no memory, so
     * a tool round does not retry retrieval and destabilize the prompt.
     */
    private readonly frozenSharedMemoryByScope =
        new BoundedMap<string, SharedMemoryPromptContext | null>(32);
    /**
     * VS Code counts tokens one message at a time over the whole conversation
     * before every agent round. Each call is a separate RPC, so the aggregate is
     * reported with the next request to show how much of the inter-turn gap the
     * host spends here.
     */
    private tokenCountCalls = 0;
    private tokenCountChars = 0;
    private tokenCountMs = 0;
    private deepSeekBalance: { summary: string; fetchedAt: number } | undefined;
    private deepSeekBalanceInflight: Promise<string | undefined> | undefined;

    private readonly pendingManualCompactions = new Map<string, number>();

    /**
     * Creates a new Llama.cpp chat model provider.
     * Initializes the provider with secret storage and user agent for API requests.
     *
     * @param secrets - VS Code secret storage for storing server URL and API key.
     * @param userAgent - User agent string to include in HTTP requests.
     */
    private readonly sourceRouter: ApiSourceRouter;
    private readonly cursorSdk: CursorSdkTransport;
    private readonly cursorUsage = new vscode.EventEmitter<CursorRecordedUsage>();
    readonly onDidRecordCursorUsage = this.cursorUsage.event;
    private readonly cursorLive = new vscode.EventEmitter<CursorLiveTurn>();
    readonly onDidUpdateCursorTurn = this.cursorLive.event;

    constructor(
        secrets: vscode.SecretStorage,
        private readonly userAgent: string,
        private readonly logger?: LlamaLogSink,
        private readonly sharedMemory?: SharedMemoryContextProvider,
        private readonly globalState?: vscode.Memento,
        private readonly storagePath?: string,
        private readonly getApiModelSources?: () => Promise<readonly ChatModelSource[]>,
        private readonly onApiContextMaximum?: (sourceKey: string, maximum: number, reported: boolean) => void,
        cursorDependencies: CursorSdkDependencies = {}
    ) {
        super(secrets);
        this.cursorSdk = new CursorSdkTransport(cursorDependencies);
        this.cursorSdk.onDidRecordUsage(usage => this.cursorUsage.fire(usage));
        this.cursorSdk.onDidUpdateLiveTurn(update => this.cursorLive.fire(update));
        this.sourceRouter = new ApiSourceRouter([
            new CursorSourceAdapter(new CursorProfileTransport(undefined, this.cursorSdk)),
            new NodividinSourceAdapter(() => this.nodividin, (model, source) => this.mapModelInfo(model, source)),
        ]);
        this.scheduleSessionStateMaintenance();
    }

    private nodividin: NodividinService | undefined;

    /** The built-in nodividin source: listed while its sign-in exists, answered through its own waiting rules. */
    attachNodividin(service: NodividinService): vscode.Disposable {
        this.nodividin = service;
        return service.onDidChangeModels(() => this.notifyModelLimitsChanged());
    }

    /** Whether OpenCode Go refuses requests right now, with its reset; feeds the subagent list. */
    openCodeLimit(): LimitMatch | undefined {
        return this.openCodeLimitGate.blocked("opencode") ? this.openCodeLimitGate.get("opencode") : undefined;
    }

    /** The used-up Go window, read from the usage meters; one refusal reads them once (10 s cache). */
    private async openCodeBlockingLimit(apiKey: string | undefined): Promise<LimitMatch | undefined> {
        if (!apiKey) {
            return undefined;
        }
        const key = this.shortHash(apiKey);
        const cached = this.openCodeUsageCheck;
        if (cached && cached.key === key && Date.now() - cached.at < 10_000) {
            return cached.limit;
        }
        const usage = await fetchOpenCodeUsage(apiKey, this.userAgent);
        if (!usage.ok) {
            this.log("opencode.usage.failed", { status: usage.status, message: usage.message });
            return undefined;
        }
        const blocking = blockingOpenCodeWindow(usage.windows);
        const limit = blocking ? openCodeLimitMatch(blocking) : undefined;
        this.log("opencode.usage.checked", {
            windows: usage.windows.map(window => ({ id: window.id, usedPercent: window.usedPercent, limited: window.limited, resetAt: window.resetAt })),
            blocking: blocking?.id,
        });
        this.openCodeUsageCheck = { at: Date.now(), key, limit };
        return limit;
    }

    private noteOpenCodeLimit(limit: LimitMatch): void {
        this.openCodeLimitGate.note("opencode", limit);
        // Subagent profiles show the model as used up until the reset, then they are published again.
        if (this.openCodeResetTimer) {
            clearTimeout(this.openCodeResetTimer);
            this.openCodeResetTimer = undefined;
        }
        const resetAt = limit.resetAt?.getTime();
        if (resetAt !== undefined) {
            this.openCodeResetTimer = setTimeout(() => {
                this.openCodeResetTimer = undefined;
                this.notifyModelLimitsChanged();
            }, Math.min(Math.max(0, resetAt - Date.now()) + 5_000, 2_000_000_000));
            this.openCodeResetTimer.unref?.();
        }
        this.notifyModelLimitsChanged();
    }

    /** Refuses a request at once while a Go window is known to be used up; the meters are read again every two minutes. */
    private async assertOpenCodeNotLimited(apiKey: string | undefined): Promise<void> {
        if (!this.openCodeLimitGate.blocked("opencode")) {
            return;
        }
        if (this.openCodeLimitGate.shouldRecheck("opencode")) {
            const limit = await this.openCodeBlockingLimit(apiKey);
            if (!limit) {
                this.openCodeLimitGate.clear("opencode");
                this.notifyModelLimitsChanged();
                return;
            }
            this.openCodeLimitGate.note("opencode", limit);
        }
        throw new SubscriptionLimitError("opencode", this.openCodeLimitGate.get("opencode"));
    }

    /** OpenCode explains a refusal (a region its privacy settings block, a missing subscription) in the error body. */
    private openCodeErrorDetail(openCode: boolean, errorText: string): string {
        if (!openCode) {
            return "";
        }
        const message = /"message"\s*:\s*"((?:[^"\\]|\\.){1,400})"/.exec(errorText)?.[1];
        return message ? ` (OpenCode: ${message.replace(/\\"/g, "\"")})` : "";
    }

    refreshLanguageModelChatInformation(): void {
    this.sourceRouter.refresh();
        this.modelListCache.clear();
        this.runtimeContextCache.clear();
        this.unreachableSources.clear();
        this.runtimeContextMisses.clear();
        this.localProbeBackoff.reset();
        this.serverTokenCounter.clear();
        this.log("models.refresh.requested");
        this._onDidChangeLanguageModelChatInformation.fire();
    }

    /** Re-advertises limits (e.g. the shared context) without dropping catalogs or active runs. */
    notifyModelLimitsChanged(): void {
        this._onDidChangeLanguageModelChatInformation.fire();
    }

    disposeCursorTransport(): void { this.sourceRouter.dispose(); this.cursorUsage.dispose(); this.cursorLive.dispose(); }
    cancelCursorConversation(conversationId: unknown): void { this.sourceRouter.cancelConversation(conversationId); }
    async usesConversationHistory(model: vscode.LanguageModelChatInformation): Promise<boolean> {
        return this.sourceRouter.usesConversationHistory((await this.resolveSourceForModel(model)).source);
    }

    /**
     * Arms one provider-owned manual compaction for a conversation.
     * The following internal control turn consumes the flag. Requiring both a
     * known snapshot for a conversation used in this host and a short expiry
     * prevents an ordinary user prompt from accidentally entering recovery mode.
     */
    armManualCompaction(conversationId: unknown): boolean {
        const normalized = normalizeManualCompactionConversationId(conversationId);
        if (!normalized) {
            return false;
        }
        const suffix = `\0${normalized}`;
        const hasSnapshot = [...this.conversationMessageSnapshots.keys()].some(scope => scope.endsWith(suffix));
        if (!hasSnapshot) {
            return false;
        }
        this.pendingManualCompactions.set(normalized, Date.now() + MANUAL_COMPACTION_EXPIRY_MS);
        return true;
    }

    /** Most recent conversation used in this host (in-memory snapshots only). */
    getMostRecentConversationId(): string | undefined {
        let latest: { conversationId: string; updatedAt: number } | undefined;
        for (const [scope, snapshot] of this.conversationMessageSnapshots) {
            const separator = scope.lastIndexOf("\0");
            if (separator < 0) {
                continue;
            }
            const conversationId = normalizeManualCompactionConversationId(scope.slice(separator + 1));
            if (conversationId && (!latest || snapshot.updatedAt > latest.updatedAt)) {
                latest = { conversationId, updatedAt: snapshot.updatedAt };
            }
        }
        return latest?.conversationId;
    }

    private consumeManualCompaction(
        conversationId: unknown,
        messages: readonly LanguageModelChatMessage[]
    ): boolean {
        const normalized = normalizeManualCompactionConversationId(conversationId);
        if (!normalized) {
            return false;
        }
        const expiresAt = this.pendingManualCompactions.get(normalized);
        if (expiresAt === undefined || expiresAt < Date.now()) {
            this.pendingManualCompactions.delete(normalized);
            return false;
        }
        const latest = messages.at(-1);
        const hasTrigger = latest?.content.some(part =>
            part instanceof vscode.LanguageModelTextPart && part.value.includes(MANUAL_COMPACTION_TRIGGER)
        ) === true;
        if (!hasTrigger) {
            return false;
        }
        this.pendingManualCompactions.delete(normalized);
        return true;
    }

    async runHealthCheck(extensionVersion: string, token: CancellationToken): Promise<ProviderHealthReport> {
        // An explicit health check must probe the local server even while its
        // background pause is active.
        this.localProbeBackoff.reset();
        const cfg = this.getConfig();
        const configurationChecks: HealthCheckItem[] = [
            {
                id: "tool-call-repair",
                label: "Tool-call repair",
                status: cfg.get<boolean>("toolCallRepairEnabled", true) !== false ? "pass" : "warning",
                detail: cfg.get<boolean>("toolCallRepairEnabled", true) !== false
                    ? "Bounded deterministic repair and one correction retry are enabled."
                    : "Disabled; malformed model tool calls can fail the turn.",
            },
            {
                id: "tool-schema-validation",
                label: "Tool schema validation",
                status: cfg.get<boolean>("validateToolCallSchema", true) !== false ? "pass" : "warning",
                detail: cfg.get<boolean>("validateToolCallSchema", true) !== false
                    ? "Tool arguments are checked against the advertised schema before execution."
                    : "Disabled; extra or missing arguments may reach VS Code tools.",
            },
            {
                id: "tool-loop-protection",
                label: "Tool loop protection",
                status: cfg.get<boolean>("toolLoopProtection", true) !== false ? "pass" : "warning",
                detail: cfg.get<boolean>("toolLoopProtection", true) !== false
                    ? "Repeated identical calls are detected from conversation history."
                    : "Disabled.",
            },
            {
                id: "api-direct",
                label: "API Direct",
                status: String(cfg.get("toolCallingMode", "apiDirect")) === "apiDirect" ? "pass" : "warning",
                detail: `Mode: ${String(cfg.get("toolCallingMode", "apiDirect"))}.`,
            },
            {
                id: "knowledge-policy",
                label: "Knowledge verification",
                status: String(cfg.get("knowledgeMode", "adaptive")) === "off" ? "warning" : "pass",
                detail: `Mode: ${String(cfg.get("knowledgeMode", "adaptive"))}.`,
            },
            {
                id: "memory",
                label: "Scoped shared memory",
                status: cfg.get<boolean>("memoryEnabled", true) !== false ? "pass" : "info",
                detail: cfg.get<boolean>("memoryEnabled", true) !== false
                    ? "Enabled with scope, provenance, expiry, and hybrid retrieval."
                    : "Disabled by configuration.",
            },
        ];

        const sources = await this.getModelSources();
        const sourceReports = await Promise.all(sources.map(async source => {
            const checks: HealthCheckItem[] = [];
            let models: LlamaCppModelInfo[] = [];
            try {
                models = await this.fetchModels(source.serverUrl, source.apiKey);
                if (this.isLocalServerSource(source)) {
                    this.localProbeBackoff.succeeded();
                }
                checks.push({
                    id: "model-discovery",
                    label: "Model discovery",
                    status: models.length > 0 ? "pass" : "fail",
                    detail: models.length > 0 ? `${models.length} model(s) returned.` : "The endpoint returned no models.",
                });
            } catch (error) {
                if (this.isLocalServerSource(source)) {
                    this.localProbeBackoff.failed();
                }
                checks.push({
                    id: "model-discovery",
                    label: "Model discovery",
                    status: "fail",
                    detail: error instanceof Error ? error.message : String(error),
                });
            }

            const deprecatedAliases = models
                .map(model => model.id)
                .filter(id => id === "deepseek-chat" || id === "deepseek-reasoner");
            if (deprecatedAliases.length > 0) {
                checks.push({
                    id: "deprecated-model-alias",
                    label: "DeepSeek model aliases",
                    status: "warning",
                    detail: `${deprecatedAliases.join(", ")} are deprecated; select deepseek-flash or deepseek-v4-pro.`,
                });
            }

            if (isDeepSeekEndpoint(source.serverUrl)) {
                checks.push(
                    {
                        id: "deepseek-cache",
                        label: "Prompt cache",
                        status: "info",
                        detail: "DeepSeek disk context caching is automatic; hit/miss tokens are read from usage.",
                    },
                    {
                        id: "deepseek-tokenizer",
                        label: "Exact preflight tokenizer",
                        status: "info",
                        detail: "DeepSeek does not expose llama.cpp /apply-template and /tokenize; conservative preflight estimation is expected.",
                    }
                );
            } else if (models.length > 0 && source.protocol === "llamacpp") {
                const runtimeContext = await this.fetchRuntimeContextLength(source, source.apiKey);
                checks.push({
                    id: "runtime-context",
                    label: "Runtime context",
                    status: runtimeContext === undefined ? "warning" : "pass",
                    detail: runtimeContext === undefined
                        ? "The /slots runtime context probe is unavailable; configured/model fallback will be used."
                        : `${runtimeContext} tokens reported by /slots.`,
                });

                const headers: Record<string, string> = {
                    "User-Agent": this.userAgent,
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                };
                if (source.apiKey) {
                    headers.Authorization = `Bearer ${source.apiKey}`;
                }
                const tokenCount = await this.serverTokenCounter.countChatPrompt({
                    serverUrl: source.serverUrl,
                    model: models[0].id,
                    headers,
                    messages: [{ role: "user", content: "health check" }],
                    timeoutMs: this.clampInt(cfg.get("tokenizerTimeoutMs", 10000), 1000, 30000, 10000),
                    cancellation: token,
                });
                checks.push({
                    id: "exact-tokenizer",
                    label: "Exact prompt tokenizer",
                    status: tokenCount === undefined ? "warning" : "pass",
                    detail: tokenCount === undefined
                        ? "/apply-template or /tokenize is unavailable; heuristic fallback will be used."
                        : `Template and tokenizer probe succeeded (${tokenCount} tokens).`,
                });
                checks.push({
                    id: "local-prompt-cache",
                    label: "Local prompt cache",
                    status: cfg.get<boolean>("cachePrompt", true) !== false ? "pass" : "warning",
                    detail: cfg.get<boolean>("cachePrompt", true) !== false
                        ? "cache_prompt is enabled for local chat requests."
                        : "cache_prompt is disabled.",
                });
            }

            return {
                key: source.key,
                label: source.label,
                serverUrl: source.serverUrl,
                modelIds: models.map(model => model.id),
                checks,
            } satisfies ProviderHealthSourceReport;
        }));

        const allChecks = [...configurationChecks, ...sourceReports.flatMap(source => source.checks)];
        const report: ProviderHealthReport = {
            generatedAt: new Date().toISOString(),
            extensionVersion,
            vscodeVersion: vscode.version,
            overallStatus: calculateOverallHealth(allChecks),
            configurationChecks,
            sources: sourceReports,
        };
        this.log("diagnostics.health.complete", {
            overallStatus: report.overallStatus,
            sourceCount: report.sources.length,
            checks: allChecks.map(check => ({ id: check.id, status: check.status })),
        });
        return report;
    }

    private getConfig(): vscode.WorkspaceConfiguration {
        return vscode.workspace.getConfiguration(CONFIG_SECTION);
    }

    private log(event: string, data?: unknown): void {
        this.logger?.log(event, data);
    }

    private logError(event: string, error: unknown, data?: unknown): void {
        this.logger?.logError(event, error, data);
    }

    private cloneForLog(value: unknown): unknown {
        // JSON.stringify(undefined) returns undefined, and JSON.parse(undefined)
        // then throws and reported the literal string "undefined" in the log,
        // making it look like a bogus field was sent to the server.
        if (value === undefined) {
            return undefined;
        }
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return String(value);
        }
    }

    private summarizeContentForLog(content: OpenAIChatMessage["content"]): {
        kind: "empty" | "text" | "parts";
        textChars: number;
        partCount?: number;
        imageParts?: number;
    } {
        if (typeof content === "string") {
            return { kind: "text", textChars: content.length };
        }

        if (Array.isArray(content)) {
            let textChars = 0;
            let imageParts = 0;
            for (const part of content) {
                if (part.type === "text" && typeof part.text === "string") {
                    textChars += part.text.length;
                } else if (part.type === "image_url") {
                    imageParts += 1;
                }
            }
            return {
                kind: "parts",
                textChars,
                partCount: content.length,
                imageParts,
            };
        }

        return { kind: "empty", textChars: 0 };
    }

    private summarizeMessagesForLog(messages: unknown): Record<string, unknown> {
        if (!Array.isArray(messages)) {
            return { count: 0 };
        }

        const roles: Record<string, number> = {};
        let textChars = 0;
        let contentParts = 0;
        let imageParts = 0;
        let toolCallCount = 0;
        let toolResultCount = 0;
        const tailRoles: string[] = [];

        for (const item of messages) {
            if (!item || typeof item !== "object") {
                continue;
            }
            const msg = item as OpenAIChatMessage;
            const role = typeof msg.role === "string" ? msg.role : "unknown";
            roles[role] = (roles[role] ?? 0) + 1;
            tailRoles.push(role);
            if (tailRoles.length > 8) {
                tailRoles.shift();
            }

            const contentSummary = this.summarizeContentForLog(msg.content);
            textChars += contentSummary.textChars;
            contentParts += contentSummary.partCount ?? 0;
            imageParts += contentSummary.imageParts ?? 0;

            if (Array.isArray(msg.tool_calls)) {
                toolCallCount += msg.tool_calls.length;
            }
            if (role === "tool" || typeof msg.tool_call_id === "string") {
                toolResultCount += 1;
            }
        }

        return {
            count: messages.length,
            roles,
            tailRoles,
            textChars,
            contentParts,
            imageParts,
            toolCallCount,
            toolResultCount,
        };
    }

    private summarizeToolsForLog(tools: unknown): Record<string, unknown> {
        if (!Array.isArray(tools)) {
            return { count: 0 };
        }

        const names = tools
            .map(tool => {
                if (!tool || typeof tool !== "object") {
                    return undefined;
                }
                const fn = (tool as Record<string, unknown>)["function"];
                if (!fn || typeof fn !== "object") {
                    return undefined;
                }
                const name = (fn as Record<string, unknown>)["name"];
                return typeof name === "string" ? name : undefined;
            })
            .filter((name): name is string => typeof name === "string");

        return {
            count: tools.length,
            names: names.slice(0, 32),
            omittedNames: Math.max(0, names.length - 32),
            fingerprint: this.shortHash(stableJsonStringify(tools)),
        };
    }

    private shortHash(value: string): string {
        return createHash("sha256").update(value).digest("hex").slice(0, 16);
    }

    private describeMessageShape(
        messages: readonly vscode.LanguageModelChatRequestMessage[]
    ): {
        messageCount: number;
        byRole: Record<string, number>;
        totalChars: number;
        toolCalls: number;
        toolResults: number;
        headRoles: string[];
        tailRoles: string[];
        largestChars: number;
    } {
        const byRole: Record<string, number> = {};
        let totalChars = 0;
        let toolCalls = 0;
        let toolResults = 0;
        let largestChars = 0;
        for (const message of messages) {
            const role = message.role === vscode.LanguageModelChatMessageRole.User
                ? "user"
                : message.role === vscode.LanguageModelChatMessageRole.Assistant
                    ? "assistant"
                    : "system";
            byRole[role] = (byRole[role] ?? 0) + 1;
            let chars = 0;
            for (const part of message.content) {
                if (part instanceof vscode.LanguageModelTextPart) {
                    chars += part.value.length;
                } else if (part instanceof vscode.LanguageModelToolCallPart) {
                    toolCalls += 1;
                    const rawInput = (part as unknown as { input?: unknown }).input;
                    chars += (part.name ?? "").length + (typeof rawInput === "string" ? rawInput.length : 0);
                } else if (part instanceof vscode.LanguageModelToolResultPart) {
                    toolResults += 1;
                }
            }
            totalChars += chars;
            largestChars = Math.max(largestChars, chars);
        }
        const roles = messages.map(message =>
            message.role === vscode.LanguageModelChatMessageRole.User
                ? "u"
                : message.role === vscode.LanguageModelChatMessageRole.Assistant
                    ? "a"
                    : "s"
        );
        return {
            messageCount: messages.length,
            byRole,
            totalChars,
            toolCalls,
            toolResults,
            headRoles: roles.slice(0, 8),
            tailRoles: roles.slice(-8),
            largestChars,
        };
    }

    private providerKindLabel(serverUrl: string): "local" | "deepseek" | "cloudflare" | "openrouter" {
        if (isDeepSeekEndpoint(serverUrl)) {
            return "deepseek";
        }
        if (isCloudflareWorkersAiBase(serverUrl)) {
            return "cloudflare";
        }
        if (new URL(serverUrl).hostname === "openrouter.ai" || new URL(serverUrl).hostname.endsWith(".openrouter.ai")) {
            return "openrouter";
        }
        return "local";
    }

    private cachePrefixScope(
        modelId: string,
        options: ProvideLanguageModelChatResponseOptions
    ): string | undefined {
        const modelOptions = options.modelOptions as Record<string, unknown> | undefined;
        // A subagent run never shares its parent's conversation; its own id keys
        // the run's requests together so their prefix can be compared and kept stable.
        const subagentId = typeof modelOptions?._subagentInvocationId === "string"
            ? modelOptions._subagentInvocationId.trim()
            : "";
        if (subagentId) {
            return `${modelId}${LlamaCppChatModelProvider.EPHEMERAL_SCOPE_TAG}${subagentId}`;
        }
        const conversationId = typeof modelOptions?._conversationId === "string"
            ? modelOptions._conversationId.trim()
            : "";
        if (conversationId) {
            return [modelId, conversationId].join("\0");
        }
        const trace = modelOptions?._otelTraceContext;
        const traceRecord = trace && typeof trace === "object"
            ? trace as Record<string, unknown>
            : undefined;
        const traceId = typeof traceRecord?.traceId === "string" ? traceRecord.traceId : "";
        const spanId = typeof traceRecord?.spanId === "string" ? traceRecord.spanId : "";
        if (!traceId && !spanId) {
            return undefined;
        }
        return [modelId, traceId, spanId].join("\0");
    }

    /** True for a subagent run's scope, whose state is never written to disk. */
    private isEphemeralScope(scope: string | undefined): boolean {
        return scope !== undefined && scope.includes(LlamaCppChatModelProvider.EPHEMERAL_SCOPE_TAG);
    }

    /** Marks a subagent scope as recent and drops the state of runs beyond the limit. */
    private touchEphemeralScope(scope: string | undefined): void {
        if (!scope || !this.isEphemeralScope(scope)) {
            return;
        }
        this.ephemeralScopes.delete(scope);
        this.ephemeralScopes.add(scope);
        while (this.ephemeralScopes.size > LlamaCppChatModelProvider.MAX_EPHEMERAL_SCOPES) {
            const oldest = this.ephemeralScopes.values().next().value as string | undefined;
            if (oldest === undefined) {
                break;
            }
            this.ephemeralScopes.delete(oldest);
            this.forgetScope(oldest);
        }
    }

    private forgetScope(scope: string): void {
        this.cachePrefixSnapshots.delete(scope);
        this.stableToolCatalogs.delete(scope);
        this.lastCacheBackendByScope.delete(scope);
        this.lastTurnCompactedByScope.delete(scope);
        this.lastResponseEndedAtByScope.delete(scope);
        this.lastCompactionSentAtByScope.delete(scope);
        this.frozenSharedMemoryByScope.delete(scope);
        this.userToolResultScopes.delete(scope);
        this.scopesSeenSinceStartup.delete(scope);
        this.loadedSessionScopes.delete(scope);
    }

    private stabilizeToolCatalog(
        modelId: string,
        options: ProvideLanguageModelChatResponseOptions,
        config: ReturnType<typeof convertTools>,
        messages: readonly OpenAIChatMessage[],
        requestId: string
    ): ReturnType<typeof convertTools> {
        const scope = this.cachePrefixScope(modelId, options);
        if (
            !scope
            || options.toolMode === vscode.LanguageModelChatToolMode.Required
            || !Array.isArray(config.tools)
        ) {
            return config;
        }
        this.ensureSessionScopeLoaded(scope);

        // Sort tools by name for stable fingerprinting — VS Code can change
        // enumeration order between restarts.
        const availableNames = new Set((options.tools ?? []).map(tool => tool.name));
        const sortedTools = Array.isArray(config.tools)
            ? [...config.tools].sort((a, b) => {
                const na = a.function?.name ?? "";
                const nb = b.function?.name ?? "";
                return na < nb ? -1 : na > nb ? 1 : 0;
            })
            : config.tools;
        const currentFingerprint = this.shortHash(stableJsonStringify(sortedTools));
        const previous = this.stableToolCatalogs.get(scope)
            ?? this.pendingToolCatalogSnapshots.get(scope);
        const recentActivation = messages.slice(-8).some(message =>
            message.role === "assistant"
            && message.tool_calls?.some(call => call.function.name.startsWith("activate_"))
        );
        // A user-visible config change (tool count cap) means the retained
        // catalog is intentionally stale — apply the new set once instead of
        // pinning the old one forever. Patch upgrades are deliberately NOT a
        // reason: they happen often and each one would throw away a perfectly
        // warm catalog (and the upstream prompt cache) for no user-visible gain.
        const configMaxTools = vscode.workspace.getConfiguration("llamacpp")
            .get<number>("apiDirectMaxTools", 100);
        const configChanged = previous
            && typeof previous.maxToolsAtSnapshot === "number"
            && previous.maxToolsAtSnapshot !== configMaxTools;
        if (configChanged) {
            this.log("chat.tools.catalog_config_changed", {
                requestId,
                modelId,
                previousToolCount: previous?.tools.length ?? 0,
                currentToolCount: sortedTools.length,
                previousMaxTools: previous?.maxToolsAtSnapshot,
                currentMaxTools: configMaxTools,
            });
        }

        // Keep the previous catalog verbatim when the tool count is unchanged:
        // MCP servers (chrome-devtools) register a different tool *set* between
        // restarts while keeping the same count, and any catalog rewrite burns
        // the whole upstream prefix. As long as the count matches, reuse the
        // exact previous list so the prompt stays byte-identical. The one
        // exception: the extension's OWN built-in tools (llamacpp_*) — a newly
        // registered built-in (e.g. llamacpp_search_memory) or a removed
        // one must be visible to the model even when the count did not change,
        // so a same-count built-in swap forces a rebuild.
        const countUnchanged = previous
            && Array.isArray(config.tools)
            && previous.tools.length === config.tools.length;
        const builtInChanged = previous
            && Array.isArray(config.tools)
            && [...previous.tools]
                .map(tool => tool.function.name)
                .filter(name => name.startsWith("llamacpp_"))
                .sort()
                .join("\0")
            !== config.tools
                .map(tool => tool.function?.name ?? "")
                .filter(name => name.startsWith("llamacpp_"))
                .sort()
                .join("\0");
        const isDynamicTool = (name: string): boolean =>
            name.startsWith("mcp_") || name.startsWith("github-");
        // Only dynamic tools may linger for the cache; any other retained tool that is gone would still be offered and checked.
        const offeredNames = new Set((options.tools ?? []).map(tool => sanitizeFunctionName(tool.name)));
        const removedTools = (previous?.tools ?? [])
            .map(tool => tool.function.name)
            .filter(name => !isDynamicTool(name) && !offeredNames.has(name))
            .sort();
        // A retained definition with an outdated schema makes the model send arguments the tool no longer accepts.
        const currentSchemas = new Map(sortedTools.map(tool => [tool.function?.name ?? "", stableJsonStringify(tool.function?.parameters ?? {})]));
        const schemaChanged = (previous?.tools ?? [])
            .filter(tool => {
                const current = currentSchemas.get(tool.function.name);
                return current !== undefined && current !== stableJsonStringify(tool.function.parameters ?? {});
            })
            .map(tool => tool.function.name)
            .sort();
        if (countUnchanged && !builtInChanged && removedTools.length === 0 && schemaChanged.length === 0 && !recentActivation && !configChanged) {
            this.stableToolCatalogs.delete(scope);
            this.stableToolCatalogs.set(scope, previous);
            this.markToolCatalogPending(scope, previous);
            if (previous.fingerprint !== currentFingerprint) {
                this.log("chat.tools.catalog_stabilized", {
                    requestId,
                    modelId,
                    retainedToolCount: previous.tools.length,
                    currentToolCount: config.tools.length,
                    retainedFingerprint: previous.fingerprint,
                    currentFingerprint,
                    reason: "count-match",
                });
            }
            return {
                ...config,
                tools: previous.tools,
                tool_choice: previous.toolChoice,
            };
        }

        // Count changed, but only in "dynamic" tools (MCP servers and GitHub
        // PR helpers register an unstable set — chrome-devtools swapped 8 tools
        // and dropped 2 while the stable core stayed identical). If the stable
        // core (non-dynamic tools) is unchanged, keep the previous list too —
        // drop tools that are no longer available and append the new dynamic
        // ones at the end. The stable prefix stays byte-identical, only the
        // tail rewrites.
        if (previous && !recentActivation && !configChanged && schemaChanged.length === 0 && Array.isArray(config.tools)) {
            const previousNames = new Set(previous.tools.map(tool => tool.function.name));
            const currentNames = new Set(sortedTools.map(tool => tool.function.name));
            const previousStable = [...previousNames].filter(name => !isDynamicTool(name)).sort();
            const currentStable = [...currentNames].filter(name => !isDynamicTool(name)).sort();
            const stableCoreUnchanged = previousStable.length === currentStable.length
                && previousStable.every((name, index) => name === currentStable[index]);
            if (stableCoreUnchanged) {
                const stillAvailable = previous.tools.filter(tool =>
                    availableNames.has(tool.function.name)
                );
                const retainedNames = new Set(stillAvailable.map(tool => tool.function.name));
                const appended = (sortedTools ?? []).filter(tool =>
                    !retainedNames.has(tool.function.name)
                );
                const merged = [...stillAvailable, ...appended];
                if (merged.length > 0) {
                    const mergedFingerprint = this.shortHash(stableJsonStringify(merged));
                    const next: StableToolCatalogSnapshot = {
                        tools: merged as NonNullable<ReturnType<typeof convertTools>["tools"]>,
                        toolChoice: config.tool_choice,
                        fingerprint: mergedFingerprint,
                        updatedAt: Date.now(),
                        maxToolsAtSnapshot: configMaxTools,
                    };
                    this.stableToolCatalogs.delete(scope);
                    this.stableToolCatalogs.set(scope, next);
                    this.markToolCatalogPending(scope, next);
                    this.log("chat.tools.catalog_stabilized", {
                        requestId,
                        modelId,
                        retainedToolCount: stillAvailable.length,
                        currentToolCount: sortedTools.length,
                        retainedFingerprint: previous.fingerprint,
                        currentFingerprint: mergedFingerprint,
                        reason: "stable-core-match",
                        removedTools: previous.tools
                            .filter(tool => !availableNames.has(tool.function.name))
                            .map(tool => tool.function.name)
                            .sort(),
                        appendedTools: appended.map(tool => tool.function.name).sort(),
                    });
                    return {
                        ...config,
                        tools: merged as NonNullable<ReturnType<typeof convertTools>["tools"]>,
                        tool_choice: config.tool_choice,
                    };
                }
            }
        }

        const next: StableToolCatalogSnapshot = {
            tools: (sortedTools ?? []) as NonNullable<ReturnType<typeof convertTools>["tools"]>,
            toolChoice: config.tool_choice,
            fingerprint: currentFingerprint,
            updatedAt: Date.now(),
            maxToolsAtSnapshot: configMaxTools,
        };
        this.stableToolCatalogs.set(scope, next);
        this.markToolCatalogPending(scope, next);
        if (previous) {
            const previousNames = new Set(previous.tools.map(tool => tool.function.name));
            const currentNames = new Set(sortedTools.map(tool => tool.function.name));
            this.log("chat.tools.catalog_refreshed", {
                requestId,
                modelId,
                reason: recentActivation ? "activation" : schemaChanged.length > 0 ? "schema-changed" : "tool-unavailable",
                schemaChangedTools: schemaChanged,
                retainedRemovedTools: removedTools,
                previousToolCount: previous.tools.length,
                currentToolCount: sortedTools.length,
                removedTools: [...previousNames].filter(name => !currentNames.has(name)).sort(),
                addedTools: [...currentNames].filter(name => !previousNames.has(name)).sort(),
                previousFingerprint: previous.fingerprint,
                currentFingerprint,
            });
        } else {
            this.log("chat.tools.catalog_snapshot", {
                requestId,
                modelId,
                toolCount: sortedTools.length,
                fingerprint: currentFingerprint,
            });
        }
        return config;
    }

    /**
     * Pins the common prefix of consecutive requests so the upstream prompt cache
     * stays warm even when VS Code rewrites historical message content between
     * turns.
     *
     * Messages are aligned position by position. A message is replaced by its
     * previously sent rendering when it is byte-identical, or when it is
     * provably the *same* message re-rendered by the host: identical tool call
     * ids, or identical text once host-regenerated context blocks (workspace
     * tree, terminals, attachments) are masked out. Alignment stops at the
     * first message that cannot be proven identical, and the tail is always
     * taken fresh, so a rewritten history no longer discards the whole cache
     * and a new turn is never replaced by a stale one.
     *
     * Also stores the current snapshot so the next turn can compare against it,
     * and returns prefix telemetry for cache diagnostics.
     */
    private stabilizeMessagePrefix(
        requestId: string,
        modelId: string,
        scope: string | undefined,
        messages: OpenAIChatMessage[],
        staticFieldsHash: string,
        toolsHash: string,
        toolsCount: number,
        toolNames: string[],
    ): { messages: OpenAIChatMessage[]; stabilized: boolean; prefix: Record<string, unknown> } {
        if (!scope) {
            return { messages, stabilized: false, prefix: { scope: "unavailable" } };
        }
        this.ensureSessionScopeLoaded(scope);

        // Ephemeral provider injections (nudges, loop guards, repair prompts)
        // are not part of the host history, so they must not pollute the
        // snapshot: a later turn compares against the host history, which never
        // contains them.
        const durableMessages = messages.filter(message => !message.ephemeral);
        const ephemeralMessages = messages.filter(message => message.ephemeral);
        const messageParts = durableMessages.map(message => stableJsonStringify(toWireMessage(message)));
        const messageChars = messageParts.reduce((total, part) => total + part.length, 0);
        const ephemeralParts = ephemeralMessages.map(message => stableJsonStringify(toWireMessage(message)));
        const ephemeralChars = ephemeralParts.reduce((total, part) => total + part.length, 0);
        const ephemeralHash = ephemeralParts.length > 0
            ? this.shortHash(stableJsonStringify(ephemeralParts))
            : undefined;
        const systemHash = durableMessages[0]?.role === "system" ? this.shortHash(messageParts[0] ?? "") : undefined;
        const systemHashNormalized = durableMessages[0]?.role === "system"
            ? this.shortHash(normalizeSystemDate(messageParts[0] ?? ""))
            : undefined;

        // --- Store current snapshot for next turn's comparison ---
        const current: CachePrefixSnapshot = {
            requestId,
            modelId,
            staticFieldsHash,
            toolsHash,
            toolsCount,
            toolNames,
            systemHash,
            systemHashNormalized,
            messageParts,
            messageChars,
            ephemeralHash,
            ephemeralChars,
            updatedAt: Date.now(),
        };
        const previous = this.cachePrefixSnapshots.get(scope)
            ?? this.pendingPrefixSnapshots.get(scope);
        const storeSnapshot = (snapshot: CachePrefixSnapshot): void => {
            this.cachePrefixSnapshots.set(scope, snapshot);
            this.markPrefixSnapshotPending(scope, snapshot);
            this.persistPrefixSnapshots();
        };

        // --- Compute prefix telemetry (for cache diagnostics) ---
        let identicalMessagePrefix = 0;
        let sharedMessagePrefixChars = 0;
        if (previous) {
            const comparable = Math.min(previous.messageParts.length, messageParts.length);
            while (
                identicalMessagePrefix < comparable
                && previous.messageParts[identicalMessagePrefix] === messageParts[identicalMessagePrefix]
            ) {
                sharedMessagePrefixChars += messageParts[identicalMessagePrefix].length;
                identicalMessagePrefix += 1;
            }
            if (identicalMessagePrefix < comparable) {
                const left = previous.messageParts[identicalMessagePrefix];
                const right = messageParts[identicalMessagePrefix];
                const partialLimit = Math.min(left.length, right.length);
                let partialChars = 0;
                while (partialChars < partialLimit && left.charCodeAt(partialChars) === right.charCodeAt(partialChars)) {
                    partialChars += 1;
                }
                sharedMessagePrefixChars += partialChars;
            }
        }

        const modelChanged = previous !== undefined && previous.modelId !== modelId;
        const staticFieldsMatch = previous?.staticFieldsHash === staticFieldsHash;
        const toolsMatch = previous?.toolsHash === toolsHash;
        const previousToolNames = previous?.toolNames;
        const removedTools = toolsMatch || !Array.isArray(previousToolNames)
            ? []
            : previousToolNames.filter(name => !toolNames.includes(name)).sort();
        const addedTools = toolsMatch || !Array.isArray(previousToolNames)
            ? []
            : toolNames.filter(name => !previousToolNames.includes(name)).sort();
        const reusableMessagePercent = previous && !modelChanged && staticFieldsMatch && toolsMatch && previous.messageChars > 0
            ? Number(((sharedMessagePrefixChars / previous.messageChars) * 100).toFixed(1))
            : previous ? 0 : undefined;
        const prefix = {
            scope: this.shortHash(scope),
            modelChanged,
            staticFieldsHash,
            toolsHash,
            toolsCount,
            previousToolsCount: previous?.toolsCount,
            removedTools,
            addedTools,
            systemHash: durableMessages[0]?.role === "system" ? this.shortHash(messageParts[0] ?? "") : undefined,
            systemHashNormalized: durableMessages[0]?.role === "system"
                ? this.shortHash(normalizeSystemDate(messageParts[0] ?? ""))
                : undefined,
            previousSystemHashNormalized: previous?.systemHashNormalized,
            systemChanged: previous !== undefined
                && (previous.systemHash ?? undefined) !== systemHash,
            firstDivergence: previous !== undefined
                && identicalMessagePrefix < Math.min(previous.messageParts.length, messageParts.length)
                ? this.describeMessageDivergence(
                    previous.messageParts[identicalMessagePrefix] ?? "",
                    messageParts[identicalMessagePrefix] ?? "",
                    identicalMessagePrefix
                )
                : undefined,
            messageCount: messageParts.length,
            messageChars,
            previousRequestId: previous?.requestId,
            previousMessageCount: previous?.messageParts.length,
            previousMessageChars: previous?.messageChars,
            staticFieldsMatch,
            toolsMatch,
            identicalMessagePrefix,
            sharedMessagePrefixChars,
            reusableMessagePercent,
            ephemeralHash,
            previousEphemeralHash: previous?.ephemeralHash,
            ephemeralChanged: previous?.ephemeralHash !== undefined
                ? previous.ephemeralHash !== ephemeralHash
                : undefined,
            ephemeralChars,
            previousEphemeralChars: previous?.ephemeralChars,
        };

        // --- Stabilization: reuse previous snapshot when possible ---
        if (!previous || previous.staticFieldsHash !== staticFieldsHash || previous.toolsHash !== toolsHash) {
            if (previous && (previous.staticFieldsHash !== staticFieldsHash || previous.toolsHash !== toolsHash)) {
                this.log("chat.cache.prefix_hash_mismatch", {
                    scope: this.shortHash(scope),
                    staticFieldsMatch: previous.staticFieldsHash === staticFieldsHash,
                    toolsMatch: previous.toolsHash === toolsHash,
                });
            }
            storeSnapshot(current);
            return { messages, stabilized: false, prefix };
        }

        // The final message carries this turn's new input and is never replaced.
        const alignable = Math.min(
            previous.messageParts.length,
            messageParts.length,
            Math.max(0, durableMessages.length - 1)
        );
        let reuseCount = 0;
        let restoredCount = 0;
        while (reuseCount < alignable) {
            const previousPart = previous.messageParts[reuseCount];
            if (previousPart === messageParts[reuseCount]) {
                reuseCount += 1;
                continue;
            }
            if (!this.isHostRerenderOfSameMessage(previousPart, messageParts[reuseCount])) {
                break;
            }
            reuseCount += 1;
            restoredCount += 1;
        }

        if (restoredCount === 0) {
            storeSnapshot(current);
            return { messages, stabilized: false, prefix };
        }

        const stabilizedDurable: OpenAIChatMessage[] = [];
        for (let index = 0; index < reuseCount; index += 1) {
            try {
                stabilizedDurable.push(
                    durableMessages[index].providerOverlay
                        ? durableMessages[index]
                        : JSON.parse(previous.messageParts[index]) as OpenAIChatMessage
                );
            } catch {
                stabilizedDurable.push(durableMessages[index]);
            }
        }
        for (let index = reuseCount; index < durableMessages.length; index += 1) {
            stabilizedDurable.push(durableMessages[index]);
        }

        // The serialized prefix intentionally excludes provider-only messages,
        // but the live request still needs its current memory/guard injections.
        // Reinsert each ephemeral message at the same durable offset instead of
        // indexing the filtered snapshot against the unfiltered request.
        const stabilized: OpenAIChatMessage[] = [];
        let durableIndex = 0;
        for (const message of messages) {
            if (message.ephemeral) {
                stabilized.push(message);
                continue;
            }
            stabilized.push(stabilizedDurable[durableIndex] ?? message);
            durableIndex += 1;
        }

        // Persist and report the durable prefix that is actually sent. Keeping
        // the pre-stabilized host rendering here makes the next request restore
        // that opposite version, producing a reasoning_content flip-flop and a
        // real cache-prefix rewrite on every turn.
        const stabilizedParts = stabilizedDurable.map(message => stableJsonStringify(toWireMessage(message)));
        const stabilizedChars = stabilizedParts.reduce((total, part) => total + part.length, 0);
        const stabilizedSystemHash = stabilizedDurable[0]?.role === "system"
            ? this.shortHash(stabilizedParts[0] ?? "")
            : undefined;
        const stabilizedSystemHashNormalized = stabilizedDurable[0]?.role === "system"
            ? this.shortHash(normalizeSystemDate(stabilizedParts[0] ?? ""))
            : undefined;
        storeSnapshot({
            requestId,
            modelId,
            staticFieldsHash,
            toolsHash,
            toolsCount,
            toolNames,
            systemHash: stabilizedSystemHash,
            systemHashNormalized: stabilizedSystemHashNormalized,
            messageParts: stabilizedParts,
            messageChars: stabilizedChars,
            ephemeralHash,
            ephemeralChars,
            updatedAt: Date.now(),
        });

        let stabilizedIdenticalPrefix = 0;
        let stabilizedSharedPrefixChars = 0;
        const stabilizedComparable = Math.min(previous.messageParts.length, stabilizedParts.length);
        while (
            stabilizedIdenticalPrefix < stabilizedComparable
            && previous.messageParts[stabilizedIdenticalPrefix] === stabilizedParts[stabilizedIdenticalPrefix]
        ) {
            stabilizedSharedPrefixChars += stabilizedParts[stabilizedIdenticalPrefix].length;
            stabilizedIdenticalPrefix += 1;
        }
        if (stabilizedIdenticalPrefix < stabilizedComparable) {
            const left = previous.messageParts[stabilizedIdenticalPrefix];
            const right = stabilizedParts[stabilizedIdenticalPrefix];
            const partialLimit = Math.min(left.length, right.length);
            let partialChars = 0;
            while (partialChars < partialLimit && left.charCodeAt(partialChars) === right.charCodeAt(partialChars)) {
                partialChars += 1;
            }
            stabilizedSharedPrefixChars += partialChars;
        }
        const stabilizedReusablePercent = previous.messageChars > 0
            ? Number(((stabilizedSharedPrefixChars / previous.messageChars) * 100).toFixed(1))
            : undefined;
        const stabilizedPrefix = {
            ...prefix,
            systemHash: stabilizedSystemHash,
            systemHashNormalized: stabilizedSystemHashNormalized,
            systemChanged: (previous.systemHash ?? undefined) !== stabilizedSystemHash,
            firstDivergence: stabilizedIdenticalPrefix < stabilizedComparable
                ? this.describeMessageDivergence(
                    previous.messageParts[stabilizedIdenticalPrefix] ?? "",
                    stabilizedParts[stabilizedIdenticalPrefix] ?? "",
                    stabilizedIdenticalPrefix
                )
                : undefined,
            messageCount: stabilizedParts.length,
            messageChars: stabilizedChars,
            identicalMessagePrefix: stabilizedIdenticalPrefix,
            sharedMessagePrefixChars: stabilizedSharedPrefixChars,
            reusableMessagePercent: stabilizedReusablePercent,
        };

        this.log("chat.cache.prefix_stabilized", {
            scope: this.shortHash(scope),
            strategy: "aligned",
            match: stabilizedIdenticalPrefix,
            incomingMatch: identicalMessagePrefix,
            restoredCount,
            reuseCount,
            previousMessageCount: previous.messageParts.length,
            currentMessageCount: durableMessages.length,
            stabilizedMessageCount: stabilized.length,
        });
        return { messages: stabilized, stabilized: true, prefix: stabilizedPrefix };
    }

    /** Offset and surrounding text of the first difference, to identify what rewrote a message. */
    private describeTextDivergence(previous: string, current: string): Record<string, unknown> {
        const limit = Math.min(previous.length, current.length);
        let index = 0;
        while (index < limit && previous.charCodeAt(index) === current.charCodeAt(index)) {
            index += 1;
        }
        return {
            index,
            previous: previous.slice(index, index + 120),
            current: current.slice(index, index + 120),
        };
    }

    /** Who the diverging messages are (role, call ids, sizes) so the cause of a prefix break is visible. */
    private describeMessageDivergence(
        previousPart: string,
        currentPart: string,
        messageIndex: number
    ): Record<string, unknown> {
        const describe = (part: string): Record<string, unknown> => {
            try {
                const message = JSON.parse(part) as OpenAIChatMessage;
                return {
                    role: message.role,
                    toolCallId: message.tool_call_id,
                    callIds: (message.tool_calls ?? []).map(call => call.id),
                    hasReasoning: message.reasoning_content !== undefined,
                    contentLen: typeof message.content === "string" ? message.content.length : undefined,
                };
            } catch {
                return { parseFailed: true };
            }
        };
        return {
            messageIndex,
            ...describe(previousPart),
            ...this.describeTextDivergence(previousPart, currentPart),
            currentMessage: describe(currentPart),
        };
    }

    /** True when two serialized snapshots describe the same re-rendered entry. */
    private isHostRerenderOfSameMessage(previousPart: string, currentPart: string): boolean {
        let previousMessage: OpenAIChatMessage;
        let currentMessage: OpenAIChatMessage;
        try {
            previousMessage = JSON.parse(previousPart) as OpenAIChatMessage;
            currentMessage = JSON.parse(currentPart) as OpenAIChatMessage;
        } catch {
            return false;
        }
        return isSameConversationMessage(previousMessage, currentMessage);
    }

    private summarizeRequestBodyForLog(requestBody: Record<string, unknown>): Record<string, unknown> {
        return {
            model: requestBody.model,
            stream: requestBody.stream,
            max_tokens: requestBody.max_tokens,
            temperature: requestBody.temperature,
            top_p: requestBody.top_p,
            top_k: requestBody.top_k,
            cache_prompt: requestBody.cache_prompt,
            tool_choice: requestBody.tool_choice,
            thinking: requestBody.thinking,
            reasoning_effort: requestBody.reasoning_effort,
            reasoning_budget: requestBody.reasoning_budget,
            reasoning: requestBody.reasoning,
            thinking_budget_tokens: requestBody.thinking_budget_tokens,
            chat_template_kwargs: this.cloneForLog(requestBody.chat_template_kwargs),
            min_p: requestBody.min_p,
            presence_penalty: requestBody.presence_penalty,
            messages: this.summarizeMessagesForLog(requestBody.messages),
            tools: this.summarizeToolsForLog(requestBody.tools),
        };
    }

    private redactHeaders(headers: Record<string, string>): Record<string, string> {
        const sensitive = new Set(["authorization", "proxy-authorization", "api-key", "x-api-key", "x-goog-api-key", "cookie"]);
        const next: Record<string, string> = {};
        for (const [key, value] of Object.entries(headers)) {
            next[key] = sensitive.has(key.toLowerCase()) ? "[redacted]" : value;
        }
        return next;
    }

    private clampNumber(value: unknown, min: number, max: number, fallback: number): number {
        const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
        return Math.min(max, Math.max(min, n));
    }

    private clampInt(value: unknown, min: number, max: number, fallback: number): number {
        const n = Number.isInteger(value) ? (value as number) : fallback;
        return Math.min(max, Math.max(min, n));
    }

    private normalizeServerUrl(url: string): string {
        return normalizeServerUrl(url);
    }

    private getExplicitConfiguredServerUrl(): string | undefined {
        const inspected = this.getConfig().inspect<string>("serverUrl");
        const candidates = [
            inspected?.workspaceFolderValue,
            inspected?.workspaceValue,
            inspected?.globalValue,
        ];

        for (const candidate of candidates) {
            if (typeof candidate === "string" && candidate.trim().length > 0) {
                return this.normalizeServerUrl(candidate);
            }
        }

        return undefined;
    }

    private getExplicitConfiguredContextLength(): number | undefined {
        const inspected = this.getConfig().inspect<number>("contextLength");
        const candidates = [
            inspected?.workspaceFolderValue,
            inspected?.workspaceValue,
            inspected?.globalValue,
        ];

        for (const candidate of candidates) {
            if (typeof candidate !== "number" || !Number.isFinite(candidate)) {
                continue;
            }
            return this.clampInt(candidate, 4096, MAX_CONTEXT_LENGTH, DEFAULT_CONTEXT_LENGTH);
        }

        return undefined;
    }

    private getConfiguredLocalServerUrl(): string {
        return this.normalizeServerUrl(
            String(this.getConfig().get("localServerUrl", DEFAULT_SERVER_URL) || DEFAULT_SERVER_URL)
        );
    }

    private getConfiguredLocalContextLength(): number {
        return this.clampInt(
            this.getConfig().get("localContextLength", DEFAULT_CONTEXT_LENGTH),
            4096,
            MAX_CONTEXT_LENGTH,
            DEFAULT_CONTEXT_LENGTH
        );
    }

    private getConfiguredDeepSeekContextLength(): number {
        return this.clampInt(
            this.getConfig().get("deepSeekContextLength", DEFAULT_DEEPSEEK_CONTEXT_LIMIT),
            32768,
            DEEPSEEK_CONTEXT_LENGTH,
            DEFAULT_DEEPSEEK_CONTEXT_LIMIT
        );
    }

    private getSourceCacheKey(sourceKey: string, serverUrl: string, apiKeyPresent: boolean): string {
        return `${sourceKey}|${this.normalizeServerUrl(serverUrl)}|key=${apiKeyPresent ? "1" : "0"}`;
    }

    private getCatalogCacheKey(source: ChatModelSource): string {
        const previous = this.catalogCredentials.get(source.key);
        if (!previous || previous.key !== source.apiKey) {
            this.catalogCredentials.set(source.key, { key: source.apiKey, revision: (previous?.revision ?? 0) + 1 });
        }
        return `${source.key}|${this.normalizeServerUrl(source.serverUrl)}|revision=${this.catalogCredentials.get(source.key)!.revision}`;
    }

    private parsePositiveInt(value: unknown): number | undefined {
        if (typeof value === "number" && Number.isFinite(value) && value > 0) {
            return Math.floor(value);
        }
        if (typeof value === "string") {
            const parsed = Number(value.trim());
            if (Number.isFinite(parsed) && parsed > 0) {
                return Math.floor(parsed);
            }
        }
        return undefined;
    }

    private getServerReportedModelContextLength(model: LlamaCppModelInfo, maximum = MAX_CONTEXT_LENGTH): number | undefined {
        const meta = model.meta;
        const candidates: unknown[] = [
            model.contextLength,
            meta?.["n_ctx_runtime"],
            meta?.["n_ctx"],
            meta?.["num_ctx"],
            meta?.["context_length"],
            meta?.["max_context_length"],
            meta?.n_ctx_train,
        ];

        for (const candidate of candidates) {
            const parsed = this.parsePositiveInt(candidate);
            if (parsed !== undefined) {
                return this.clampInt(parsed, 4096, maximum, DEFAULT_CONTEXT_LENGTH);
            }
        }

        return undefined;
    }

    private publishApiContextMaximum(models: readonly LlamaCppModelInfo[], source: ChatModelSource, runtime?: number): void {
        if (!source.key.startsWith("api-") || models.length === 0) { return; }
        const maximum = Math.max(...models.map(model => this.resolveMaximumModelContextLength(model, runtime, source)));
        const reported = runtime !== undefined || models.every(model => this.getServerReportedModelContextLength(model) !== undefined);
        this.onApiContextMaximum?.(source.key, maximum, reported);
    }

    private resolveModelContextLength(model: LlamaCppModelInfo, runtime?: number, source?: ChatModelSource): number {
        const maximum = this.resolveMaximumModelContextLength(model, runtime, source);
        return source?.workingContextLength === undefined ? maximum
            : Math.min(maximum, this.clampInt(source.workingContextLength, 4096, maximum, maximum));
    }

    private resolveMaximumModelContextLength(
        model: LlamaCppModelInfo,
        runtimeContextLength?: number,
        source?: ChatModelSource
    ): number {
        if (source?.contextLengthOverride !== undefined) {
            return this.clampInt(source.contextLengthOverride, 4096, MAX_CONTEXT_LENGTH, DEFAULT_CONTEXT_LENGTH);
        }

        if (!source) {
            const explicitConfigured = this.getExplicitConfiguredContextLength();
            if (explicitConfigured !== undefined) {
                return explicitConfigured;
            }
        }

        const family = this.resolveModelFamily(model.id, source?.familyOverride);

        // Custom API metadata is authoritative even for a known model family.
        if (source?.key.startsWith("api-")) {
            const reported = runtimeContextLength ?? this.getServerReportedModelContextLength(model, Number.MAX_SAFE_INTEGER);
            if (reported !== undefined) { return this.clampInt(reported, 4096, Number.MAX_SAFE_INTEGER, DEFAULT_CONTEXT_LENGTH); }
        }

        if (family === "deepseek") {
            const deepseekCandidates: number[] = [];

            if (runtimeContextLength !== undefined) {
                deepseekCandidates.push(runtimeContextLength);
            }

            const serverReported = this.getServerReportedModelContextLength(model);
            if (serverReported !== undefined) {
                deepseekCandidates.push(serverReported);
            }

            // DeepSeek V4 models expose 1M context in official docs; keep a 1M floor
            // when endpoint metadata is missing or reports a lower compatibility value.
            deepseekCandidates.push(DEEPSEEK_CONTEXT_LENGTH);

            return this.clampInt(
                Math.max(...deepseekCandidates),
                4096,
                MAX_CONTEXT_LENGTH,
                DEFAULT_CONTEXT_LENGTH
            );
        }

        if (runtimeContextLength !== undefined) {
            return this.clampInt(runtimeContextLength, 4096, MAX_CONTEXT_LENGTH, DEFAULT_CONTEXT_LENGTH);
        }

        const serverReported = this.getServerReportedModelContextLength(model);
        if (serverReported !== undefined) {
            return serverReported;
        }

        if (source?.contextLengthFallback !== undefined) {
            return this.clampInt(source.contextLengthFallback, 4096, MAX_CONTEXT_LENGTH, DEFAULT_CONTEXT_LENGTH);
        }

        return this.getConfiguredContextLength();
    }

    private resolveRuntimeContextLengthForRequest(
        model: LanguageModelChatInformation,
        runtimeContextLength?: number,
        source?: ChatModelSource
    ): number {
        if (source?.key.startsWith("api-")) {
            const maximum = runtimeContextLength ?? this.parsePositiveInt(model.maxInputTokens + model.maxOutputTokens) ?? DEFAULT_CONTEXT_LENGTH;
            return source.workingContextLength === undefined ? maximum
                : this.clampInt(source.workingContextLength, 4096, maximum, maximum);
        }
        if (source?.workingContextLength !== undefined) {
            const maximum = runtimeContextLength ?? this.parsePositiveInt(model.maxInputTokens + model.maxOutputTokens) ?? DEFAULT_CONTEXT_LENGTH;
            return Math.min(maximum, this.clampInt(source.workingContextLength, 4096, MAX_CONTEXT_LENGTH, maximum));
        }
        if (source?.contextLengthOverride !== undefined) {
            return this.clampInt(source.contextLengthOverride, 4096, MAX_CONTEXT_LENGTH, DEFAULT_CONTEXT_LENGTH);
        }

        if (!source) {
            const explicitConfigured = this.getExplicitConfiguredContextLength();
            if (explicitConfigured !== undefined) {
                return explicitConfigured;
            }
        }

        if (runtimeContextLength !== undefined) {
            return this.clampInt(runtimeContextLength, 4096, MAX_CONTEXT_LENGTH, DEFAULT_CONTEXT_LENGTH);
        }

        const advertisedContext = this.parsePositiveInt(model.maxInputTokens + model.maxOutputTokens);
        if (advertisedContext !== undefined) {
            return this.clampInt(advertisedContext, 4096, MAX_CONTEXT_LENGTH, DEFAULT_CONTEXT_LENGTH);
        }

        if (source?.contextLengthFallback !== undefined) {
            return this.clampInt(source.contextLengthFallback, 4096, MAX_CONTEXT_LENGTH, DEFAULT_CONTEXT_LENGTH);
        }

        return this.getConfiguredContextLength();
    }

    private getConfiguredContextLength(): number {
        return this.clampInt(this.getConfig().get("contextLength", DEFAULT_CONTEXT_LENGTH), 4096, MAX_CONTEXT_LENGTH, DEFAULT_CONTEXT_LENGTH);
    }

    private getConfiguredMaxOutputTokens(): number {
        return this.clampInt(
            this.getConfig().get("maxOutputTokensCap", DEFAULT_MAX_OUTPUT_TOKENS),
            128,
            393216,
            DEFAULT_MAX_OUTPUT_TOKENS
        );
    }

    private resolveAdvertisedMaxOutputTokens(
        family: string,
        contextLength: number,
        configuredOutputCap: number
    ): number {
        const contextBound = Math.max(128, contextLength - 1024);

        if (family === "deepseek") {
            // The configured hard cap (maxOutputTokensCap) can be as high as
            // 393216 — advertising that value may reserve 75%+
            // of the context window for output and aggressively truncate input
            // history, destroying the upstream prompt-cache prefix every turn.
            // Use deepSeekDefaultMaxOutputTokens (65 536 by default) for the
            // model catalog to provide a 12.5% output reservation
            // while the full hard cap still applies to actual API requests.
            const advertisedCap = this.clampInt(
                this.getConfig().get("deepSeekDefaultMaxOutputTokens", 70000),
                1024,
                393216,
                131072
            );
            return Math.min(advertisedCap, configuredOutputCap, contextBound);
        }

        const localContextShareCap = Math.max(2048, Math.floor(contextLength * 0.25));
        const localDefaultCap = Math.min(32768, localContextShareCap);
        return Math.min(configuredOutputCap, contextBound, localDefaultCap);
    }

    private getModelListCacheTtlMs(): number {
        return this.clampInt(this.getConfig().get("modelListCacheTtlMs", 30000), 0, 600000, 30000);
    }

    private getModelDiscoveryTimeoutMs(): number {
        return this.clampInt(this.getConfig().get("modelDiscoveryTimeoutMs", 20000), 3000, 120000, 20000);
    }

    private getCachePromptEnabled(): boolean {
        return this.getConfig().get<boolean>("cachePrompt", true) !== false;
    }

    private getRequestQueueTimeoutMs(): number {
        return this.clampInt(this.getConfig().get("requestQueueTimeoutMs", 1200000), 0, 1200000, 1200000);
    }

    /** Characters of one tool result this provider forwards uncut; undefined when it does not cut (0). */
    toolResultCharLimit(): number | undefined {
        const max = this.getMaxToolResultChars();
        return max > 0 ? max : undefined;
    }

    private getMaxToolResultChars(): number {
        return this.clampInt(this.getConfig().get("maxToolResultChars", 24000), 0, 1000000, 24000);
    }

    private getSummarizeLargeToolResults(): boolean {
        return this.getConfig().get<boolean>("summarizeLargeToolResults", true) !== false;
    }

    private getSanitizeToolResultArtifacts(): boolean {
        return this.getConfig().get<boolean>("sanitizeToolResultArtifacts", true) !== false;
    }

    private getMaxLoggedStreamChunkChars(): number {
        return this.clampInt(this.getConfig().get("maxLoggedStreamChunkChars", 4096), 0, 100000, 4096);
    }

    private resolveModelFamily(modelId: string, familyOverride?: string): string {
        const configured = String(this.getConfig().get("modelFamily", "llama") ?? "llama").trim().toLowerCase();
        return resolveModelFamily(modelId, familyOverride, configured);
    }

    private normalizeToolResultMode(value: unknown): ToolResultModeConfig {
        const mode = typeof value === "string" ? value.toLowerCase().trim() : "auto";
        if (mode === "auto" || mode === "tool" || mode === "user") {
            return mode;
        }
        return "auto";
    }

    private normalizeToolCallingMode(value: unknown): ToolCallingModeConfig {
        const mode = typeof value === "string" ? value.toLowerCase().trim() : "classic";
        if (mode === "classic" || mode === "apidirect") {
            return mode === "apidirect" ? "apiDirect" : "classic";
        }
        return "classic";
    }

    private isDeepSeekServer(serverUrl: string): boolean {
        return isDeepSeekEndpoint(serverUrl);
    }

    private getChatCompletionsEndpoint(serverUrl: string): string {
        return getChatCompletionsEndpoint(serverUrl);
    }

    private getModelsEndpoint(serverUrl: string): string {
        return getModelsEndpoint(serverUrl);
    }

    private isThinkingResponsePart(part: unknown): boolean {
        if (!part || typeof part !== "object") {
            return false;
        }
        const ctorName = (part as { constructor?: { name?: string } }).constructor?.name;
        if (ctorName === "LanguageModelThinkingPart") {
            return true;
        }

        const candidate = part as Record<string, unknown>;
        if (typeof candidate["thinking"] === "string") {
            return true;
        }
        if (typeof candidate["text"] === "string" && candidate["metadata"] !== undefined && candidate["mimeType"] === undefined) {
            return true;
        }
        return false;
    }

    private getThinkingPartText(part: unknown): string {
        if (!part || typeof part !== "object") {
            return "";
        }
        const candidate = part as Record<string, unknown>;
        if (typeof candidate["text"] === "string") {
            return candidate["text"];
        }
        if (typeof candidate["thinking"] === "string") {
            return candidate["thinking"];
        }
        if (typeof candidate["value"] === "string" && this.isThinkingResponsePart(part)) {
            return candidate["value"];
        }
        return "";
    }

    private isToolRoleCompatibilityError(status: number, text: string): boolean {
        if (status !== 400 && status !== 422) {
            return false;
        }

        const lower = (text || "").toLowerCase();
        return (
            lower.includes("jinja") ||
            lower.includes("chat template") ||
            lower.includes("must alternate") ||
            (lower.includes("unsupported") && lower.includes("tool")) ||
            (lower.includes("role") && lower.includes("tool")) ||
            (lower.includes("invalid") && lower.includes("tool_call_id"))
        );
    }

    /** First 500 characters of an HTTP error body, whitespace collapsed, for the log. */
    private errorExcerpt(text: string): string | undefined {
        const collapsed = (text || "").replace(/\s+/g, " ").trim();
        return collapsed ? (collapsed.length > 500 ? `${collapsed.slice(0, 500)}…` : collapsed) : undefined;
    }

    /**
     * Rough token estimation for OpenAI-format messages.
     * Handles multimodal (image_url) content with a capped per-image estimate
     * instead of raw base64 length, which would be wildly inflated.
     */
    private estimateOpenAiMessageTokens(messages: OpenAIChatMessage[]): number {
        try {
            let charCount = 0;
            for (const msg of messages) {
                charCount += (msg.role?.length || 0) + (msg.name?.length || 0) + (msg.tool_call_id?.length || 0);
                if (typeof msg.content === "string") {
                    charCount += msg.content.length;
                } else if (Array.isArray(msg.content)) {
                    for (const part of msg.content) {
                        if (part.type === "text" && typeof part.text === "string") {
                            charCount += part.text.length;
                        } else if (part.type === "image_url" && part.image_url?.url) {
                            // Conservative per-image token estimate.
                            // For "auto" detail OpenAI charges ~85 base + resize cost;
                            // DeepSeek converts to visual tokens in a similar range.
                            // We estimate 255 tokens (≈1020 chars) as a safe upper bound.
                            charCount += 1020;
                        }
                    }
                }
                if (typeof msg.reasoning_content === "string") {
                    charCount += msg.reasoning_content.length;
                }
                if (Array.isArray(msg.tool_calls)) {
                    try {
                        charCount += JSON.stringify(msg.tool_calls).length;
                    } catch {
                        // Ignore serialization errors.
                    }
                }
            }
            return Math.max(1, Math.ceil(charCount / 4));
        } catch {
            return 0;
        }
    }

    /**
     * Builds an ordered, mutually exclusive prompt layout for cache diagnostics.
     * Message weights are scaled to the same calibrated estimate used by the
     * context budget, so their sum equals messageTokens exactly; the tool
     * catalog remains a separate block inserted after leading system messages.
     */
    private buildPromptSegments(
        messages: OpenAIChatMessage[],
        toolTokens: number,
        messageTokens: number
    ): LlamaPromptSegment[] {
        type Draft = LlamaPromptSegment & { chars: number };
        const drafts: Draft[] = [];
        const push = (
            kind: LlamaPromptSegmentKind,
            label: string,
            chars: number,
            messageCount?: number
        ): void => {
            if (chars <= 0) {
                return;
            }
            const previous = drafts.at(-1);
            if (previous?.kind === kind && previous.label === label) {
                previous.chars += chars;
                previous.messageCount = (previous.messageCount ?? 0) + (messageCount ?? 0);
                return;
            }
            drafts.push({ kind, label, chars, tokens: 0, ...(messageCount ? { messageCount } : {}) });
        };
        const contentChars = (message: OpenAIChatMessage): number => {
            if (typeof message.content === "string") {
                return message.content.length;
            }
            if (!Array.isArray(message.content)) {
                return 0;
            }
            return message.content.reduce((total, part) => {
                if (part.type === "text" && typeof part.text === "string") {
                    return total + part.text.length;
                }
                return part.type === "image_url" ? total + 1020 : total;
            }, 0);
        };

        for (const message of messages) {
            const baseChars =
                (message.role?.length ?? 0)
                + (message.name?.length ?? 0)
                + (message.tool_call_id?.length ?? 0);
            const bodyChars = contentChars(message);
            if (message.providerOverlay === "shared-memory") {
                const isDelta = typeof message.content === "string"
                    && message.content.includes("Append-only shared memory update:");
                push("shared_memory", isDelta ? "Memory delta" : "Shared memory", baseChars + bodyChars, 1);
                continue;
            }
            if (message.ephemeral) {
                push("guard", "Guards / nudges", baseChars + bodyChars, 1);
                continue;
            }
            if (message.role === "system") {
                push("system", "System", baseChars + bodyChars, 1);
                continue;
            }
            if (message.role === "tool") {
                push("tool_results", "Tool results", baseChars + bodyChars, 1);
                continue;
            }
            if (
                message.role === "user"
                && typeof message.content === "string"
                && message.content.startsWith("Conversation summary (")
            ) {
                push("summary", "Compaction summary", baseChars + bodyChars, 1);
                continue;
            }
            if (message.role === "user") {
                const hasContext = typeof message.content === "string"
                    && /<(?:workspace_info|environment_info|context|attachments)>/.test(message.content);
                push(
                    hasContext ? "user_context" : "user",
                    hasContext ? "User + host context" : "User",
                    baseChars + bodyChars,
                    1
                );
                continue;
            }
            if (message.role === "assistant") {
                push("assistant", "Assistant", baseChars + bodyChars, 1);
                if (typeof message.reasoning_content === "string") {
                    push("reasoning", "Reasoning", message.reasoning_content.length);
                }
                if (message.tool_calls?.length) {
                    push("tool_calls", "Tool calls", stableJsonStringify(message.tool_calls).length);
                }
                continue;
            }
            push("other", "Other messages", baseChars + bodyChars, 1);
        }

        const totalChars = drafts.reduce((sum, draft) => sum + draft.chars, 0);
        let allocated = 0;
        for (let index = 0; index < drafts.length; index += 1) {
            const tokens = index === drafts.length - 1
                ? Math.max(0, messageTokens - allocated)
                : Math.max(0, Math.floor(messageTokens * drafts[index].chars / Math.max(1, totalChars)));
            drafts[index].tokens = tokens;
            allocated += tokens;
        }

        const segments: LlamaPromptSegment[] = drafts
            .filter(draft => draft.tokens > 0)
            .map(({ chars: _chars, ...segment }) => segment);
        if (toolTokens > 0) {
            const firstNonSystem = segments.findIndex(segment => segment.kind !== "system");
            const insertAt = firstNonSystem >= 0 ? firstNonSystem : segments.length;
            segments.splice(insertAt, 0, {
                kind: "tools",
                label: "Tool catalog",
                tokens: toolTokens,
            });
        }
        return segments;
    }

    /**
     * Save user-attached images to temporary files and return modified messages
     * with text instructions pointing to the saved files.
     * Used when the model provider doesn't support inline image_url content blocks.
     */
    private saveUserImagesToTemp(
        messages: readonly LanguageModelChatMessage[],
        requestId: string
    ): LanguageModelChatMessage[] {
        const tempDir = path.join(os.tmpdir(), "llama-vscode-chat", requestId);
        fs.mkdirSync(tempDir, { recursive: true });

        let imageIndex = 0;
        return messages.map(msg => {
            if (msg.role !== vscode.LanguageModelChatMessageRole.User) {
                return msg;
            }

            let hasImages = false;
            const newContent: (vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart | vscode.LanguageModelToolResultPart | vscode.LanguageModelDataPart)[] = [];

            for (const part of msg.content ?? []) {
                if (part instanceof vscode.LanguageModelDataPart && part.mimeType.startsWith("image/")) {
                    hasImages = true;
                    const ext = part.mimeType.split("/")[1] || "png";
                    imageIndex += 1;
                    const filename = `attached-image-${String(imageIndex).padStart(3, "0")}.${ext}`;
                    const filePath = path.join(tempDir, filename);
                    try {
                        fs.writeFileSync(filePath, part.data);
                        this.log("chat.image.saved_to_temp", {
                            requestId,
                            filePath,
                            mimeType: part.mimeType,
                            byteLength: part.data.byteLength,
                        });
                        newContent.push(new vscode.LanguageModelTextPart(
                            `[Attached image #${imageIndex} saved to: ${filePath} — use the view_image tool to examine this image]`
                        ));
                    } catch (err) {
                        this.logError("chat.image.save_failed", err, {
                            requestId,
                            filePath,
                            mimeType: part.mimeType,
                        });
                        newContent.push(new vscode.LanguageModelTextPart(
                            `[Attached image #${imageIndex} (${part.mimeType}, ${(part.data.byteLength / 1024).toFixed(1)} KB) — could not save to temp, use view_image tool if available]`
                        ));
                    }
                } else {
                    newContent.push(part);
                }
            }

            if (hasImages) {
                return {
                    ...msg,
                    content: newContent,
                } as LanguageModelChatMessage;
            }
            return msg;
        });
    }

    private truncateToolResultContent(content: string, maxChars: number): { content: string; truncatedChars: number } {
        if (maxChars <= 0 || content.length <= maxChars) {
            return { content, truncatedChars: 0 };
        }

        const truncatedChars = content.length - maxChars;
        if (this.getSummarizeLargeToolResults()) {
            return {
                content: summarizeToolResultContent(content, Math.min(maxChars, 1600)),
                truncatedChars,
            };
        }

        return {
            content: `${content.slice(0, maxChars)}\n\n[tool result truncated: ${truncatedChars} chars omitted]`,
            truncatedChars,
        };
    }

    private truncateToolResultMessages(
        messages: OpenAIChatMessage[],
        maxChars: number,
        requestId: string
    ): OpenAIChatMessage[] {
        if (maxChars <= 0) {
            return messages;
        }

        let sanitizedMessages = 0;
        let truncatedMessages = 0;
        let omittedChars = 0;
        // Tool EXECUTION errors (not schema rejects): VS Code returns the
        // failure as text in the tool result (tracebacks, "Command exited with
        // code 1", edit mismatch messages). They previously passed silently —
        // surface them so the Errors tab can show editing/terminal failures.
        // Patterns are deliberately narrow:
        // - edit mismatches are explicit phrases only;
        // - "Command exited with code N" is only real when it ENDS the tool
        //   result (terminal output) — inside a read_file result it is just
        //   source code that happens to contain that phrase;
        // - exit code 1 is the conventional "nothing found" status of
        //   grep/rg/find and floods the report with false positives, so it
        //   only counts when the output also shows a real failure signal
        //   (compiler/test errors, tracebacks, explicit failure words).
        const TOOL_EDIT_ERROR = /(replacement failed|replacement not found|could not find matching text to replace|did not find the|no such text|edit mismatch)/i;
        const TOOL_COMMAND_ERROR_END = /command exited with code [2-9]\d*\s*$/i;
        const TOOL_COMMAND_ERROR_ONE = /command exited with code 1\s*$/i;
        // Word-boundary anchors keep camelCase identifiers like
        // `lastToolExecutionErrorCount` from matching "error" as a failure
        // signal — the exit-code-1 gate exists for real compiler/test output.
        const TOOL_FAILURE_SIGNAL = /(\berror\b|\bfailed\b|\bfailure\b|\bexception\b|\btraceback\b|\bcannot\b|\bunable\b|syntaxerror|referenceerror|typeerror|rangeerror)/i;
        const TOOL_COMMAND_ERROR_MID = /(tool execution failed|failed with exit code|process exited with code [2-9]\d*)/i;
        const TOOL_TRACEBACK = /(Traceback \(most recent call last\)|ReferenceError:|TypeError:|SyntaxError:|RangeError:|ERR_|EPERM|EACCES|ENOENT)/i;
        const TOOL_RESULT_MARKER = "[tool_result";
        // Map tool call ids back to the calls that produced them, so the
        // report can show exactly which command failed instead of only the
        // output tail.
        const toolCallById = new Map<string, { name?: string; command?: string }>();
        for (const message of messages) {
            if (message.role !== "assistant" || !Array.isArray(message.tool_calls)) {
                continue;
            }
            for (const call of message.tool_calls) {
                if (typeof call?.id !== "string" || !call.id) {
                    continue;
                }
                let command: string | undefined;
                if (typeof call.function?.arguments === "string") {
                    try {
                        const args = JSON.parse(call.function.arguments) as Record<string, unknown>;
                        if (typeof args?.command === "string") {
                            command = args.command;
                        } else if (typeof args?.query === "string") {
                            command = `${call.function?.name ?? "tool"} query=${args.query}`;
                        }
                    } catch {
                        // Unparseable arguments — fall back to the name only.
                    }
                }
                toolCallById.set(call.id, { name: call.function?.name, command });
            }
        }
        // The last user query (no tool-result text) marks where THIS turn's
        // fresh messages start. VS Code mutates and reorders history between
        // turns, and injected system/memory messages shift indexes, so neither
        // snapshot positions nor call-id sets are reliable — but every tool
        // result this turn always sits AFTER the query that started the turn,
        // and historical results always sit BEFORE it.
        let lastUserQueryIndex = -1;
        messages.forEach((message, index) => {
            if (
                message.role === "user"
                && typeof message.content === "string"
                && !message.content.includes(TOOL_RESULT_MARKER)
                && !message.content.includes("Conversation summary")
            ) {
                lastUserQueryIndex = index;
            }
        });
        let toolExecutionErrors = 0;
        const errorDetails: Array<{ name?: string; command?: string; head: string }> = [];
        const truncatedTools = new Set<string>();
        const errorTools = new Set<string>();
        const nextMessages = messages.map((message, index) => {
            const content = message.content;
            if (typeof content !== "string") {
                return message;
            }
            const callName = typeof message.tool_call_id === "string"
                ? toolCallById.get(message.tool_call_id)?.name
                : undefined;

            // Count only tool results produced after this turn's query: older
            // results were already counted in their own turn, and counting
            // them again would make the error count grow monotonically with
            // every turn of a long conversation.
            const isFresh = lastUserQueryIndex >= 0 && index > lastUserQueryIndex;
            const isToolResult = message.role === "tool" || (message.role === "user" && content.includes(TOOL_RESULT_MARKER));
            if (isFresh && isToolResult && !content.includes("successfully edited")
                && !content.startsWith("The following files were successfully")) {
                const head = content.slice(0, 500);
                const tail = content.slice(-120);
                // Count a message once even if several patterns match.
                const commandFailed = TOOL_COMMAND_ERROR_END.test(tail)
                    || TOOL_COMMAND_ERROR_MID.test(head)
                    || (TOOL_COMMAND_ERROR_ONE.test(tail) && TOOL_FAILURE_SIGNAL.test(head));
                if (TOOL_EDIT_ERROR.test(head) || commandFailed || TOOL_TRACEBACK.test(head)) {
                    toolExecutionErrors += 1;
                    const callInfo = typeof message.tool_call_id === "string"
                        ? toolCallById.get(message.tool_call_id)
                        : undefined;
                    if (callInfo?.name) {
                        errorTools.add(callInfo.name);
                    }
                    if (errorDetails.length < 5) {
                        errorDetails.push({
                            name: callInfo?.name,
                            command: callInfo?.command,
                            head: head.slice(0, 140),
                        });
                    }
                }
            }

            let nextContent = content;
            if (this.getSanitizeToolResultArtifacts()) {
                // Remove transient transport metadata sometimes appended to tool output text.
                const cleaned = stripTerminalControlNoise(stripCacheControlArtifacts(nextContent))
                    .replace(/\n{3,}/g, "\n\n")
                    .trimEnd();
                if (cleaned !== nextContent) {
                    nextContent = cleaned;
                    sanitizedMessages += 1;
                }
            }

            // Only tool output may be summarized away. A large system prompt is
            // instructions, not a tool result: rewriting it changes behaviour and
            // invalidates the whole cached prefix behind it.
            // A subagent report cannot be fetched again: it gets a higher limit.
            const resultLimit = isToolResult ? toolResultCharLimit(callName, maxChars) : maxChars;
            if (resultLimit <= 0 || !isToolResult || nextContent.length <= resultLimit) {
                if (nextContent !== content) {
                    return { ...message, content: nextContent };
                }
                return message;
            }

            const truncated = this.truncateToolResultContent(nextContent, resultLimit);
            truncatedMessages += 1;
            truncatedTools.add(callName ?? "unknown");
            omittedChars += truncated.truncatedChars;
            return { ...message, content: truncated.content };
        });

        if (sanitizedMessages > 0) {
            this.log("chat.tool_results.sanitized", {
                requestId,
                sanitizedMessages,
            });
        }

        if (toolExecutionErrors > 0) {
            this.log("chat.tool_results.execution_errors", {
                requestId,
                toolExecutionErrors,
                tools: [...errorTools],
                firstErrors: errorDetails.map(detail => ({ name: detail.name, head: detail.head.slice(0, 100) })),
            });
        }
        this.lastToolExecutionErrorCount = toolExecutionErrors;
        this.lastToolExecutionErrorDetails = errorDetails;

        if (truncatedMessages > 0) {
            this.log("chat.tool_results.truncated", {
                requestId,
                maxChars,
                truncatedMessages,
                omittedChars,
                tools: [...truncatedTools],
            });
        }

        return nextMessages;
    }

    /** Legacy globalState keys: read once, migrated to scope files, then cleared. */
    private static readonly REASONING_MAP_STATE_KEY = "llamacpp.deepseek_reasoning_map";
    private static readonly PREFIX_STATE_KEY = "llamacpp.prefix_snapshots";
    private static readonly PREFIX_STATE_VERSION_KEY = "llamacpp.prefix_snapshots.version";
    private static readonly CONTINUATION_STATE_KEY = "llamacpp.continuation_snapshots.v1";
    private static readonly SESSION_STATE_PERSIST_THROTTLE_MS = 2_000;
    /** Each scope is its own file under `<globalStorage>/session-state/`. */
    private static readonly SESSION_STATE_FILE_VERSION = 1;
    /** A scope file untouched for this long is pruned unless this host used it. */
    private static readonly SESSION_STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
    private static readonly SESSION_STATE_MAX_FILES = 24;
    private static readonly SESSION_STATE_MAX_BYTES = 48 * 1024 * 1024;
    /** Background migration + retention scan, kept out of the startup period. */
    private static readonly SESSION_STATE_BACKGROUND_DELAY_MS = 60_000;
    /** Mirrors BaseChatModelProvider.MAX_REASONING_SCOPE_CHARS (private there): a serialized scope stays within it. */
    private static readonly REASONING_MAP_MAX_SCOPE_CHARS = 2_000_000;
    private lastSessionStatePersistAt = 0;
    /** One-time lazy open: the version check and legacy migrations run on first use, not at activation. */
    private sessionStateOpened = false;
    private sessionStateRetentionScheduled = false;
    /** Scopes this host has read or written; retention never deletes their files. */
    private readonly loadedSessionScopes = new Set<string>();
    /** Snapshots changed in this host and not yet written; an explicit undefined records a deletion. */
    private readonly pendingPrefixSnapshots = new Map<string, CachePrefixSnapshot | undefined>();
    private readonly pendingConversationSnapshots = new Map<string, ConversationMessageSnapshot | undefined>();
    private readonly pendingToolCatalogSnapshots = new Map<string, StableToolCatalogSnapshot | undefined>();
    /** Serializes scope writes so two flushes never race on the same file. */
    private sessionStateWrite: Promise<void> = Promise.resolve();
    private lastReasoningMapPersistAt = 0;
    private reasoningMapPersistTimer: ReturnType<typeof setTimeout> | undefined;
    private pendingReasoningMapPayload: string | undefined;
    /** Payload already written to the file; an unchanged map is not written again. */
    private reasoningMapPersisted = "";
    /** The legacy globalState key is cleared only after its data reached the file. */
    private reasoningMapLegacyKeyPendingClear = false;
    /** Serializes writes so two throttled flushes never race on the same tmp file. */
    private reasoningMapWrite: Promise<void> = Promise.resolve();
    /** Model discovery polls an unreachable server again and again with the same error. */
    private readonly failureLog = new RepeatedFailureLog();

    /**
     * DeepSeek reasoning lives in its own file next to session-state.json. The
     * map used to be a globalState key that grew to several megabytes, so VS
     * Code serialized and warned about it on every turn; a file is written
     * outside state.vscdb, only when the map changed, and off the turn's path.
     */
    private reasoningMapFilePath(): string | undefined {
        if (!this.storagePath) {
            return undefined;
        }
        try {
            return path.join(this.storagePath, "deepseek-reasoning-map.json");
        } catch {
            return undefined;
        }
    }

    private loadPersistedReasoningMap(): void {
        if (this.reasoningMapLoaded) {
            return;
        }
        this.reasoningMapLoaded = true;
        let restored = 0;
        let fileExists = false;
        const filePath = this.reasoningMapFilePath();
        if (filePath) {
            let raw: string | undefined;
            try {
                raw = fs.readFileSync(filePath, "utf8");
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                    this.logError("chat.reasoning.map_restore_failed", error);
                    this.reasoningMapLoaded = false; // retry next turn
                    return;
                }
            }
            if (typeof raw === "string") {
                fileExists = true;
                try {
                    restored += this.restoreReasoningPayload(JSON.parse(raw));
                    this.reasoningMapPersisted = raw;
                } catch (error) {
                    this.logError("chat.reasoning.map_restore_failed", error);
                }
            }
        }

        // One-time migration from the old globalState key: restore, write the
        // file, then clear the key (a failed write keeps the key for the next
        // turn). After the migration the key is never written again.
        if (!fileExists && this.globalState) {
            try {
                const stored = this.globalState.get<Record<string, unknown>>(
                    LlamaCppChatModelProvider.REASONING_MAP_STATE_KEY
                );
                if (stored && typeof stored === "object") {
                    const migrated = this.restoreReasoningPayload(stored);
                    restored += migrated;
                    if (migrated > 0 && filePath) {
                        this.reasoningMapLegacyKeyPendingClear = true;
                        this.log("chat.reasoning.map_migrated_from_vscdb", { restoredEntries: migrated });
                        this.persistReasoningMap(true);
                    } else if (migrated === 0) {
                        void this.globalState.update(
                            LlamaCppChatModelProvider.REASONING_MAP_STATE_KEY,
                            undefined
                        );
                    }
                    // Without a global storage path there is no file to move the
                    // data to: keep it in memory and leave the key for later.
                }
            } catch (error) {
                this.logError("chat.reasoning.map_restore_failed", error);
                this.reasoningMapLoaded = false; // retry next turn
                return;
            }
        }

        if (restored > 0) {
            this.log("chat.reasoning.map_restored", { restoredEntries: restored, source: fileExists ? "file" : "vscdb" });
        }
    }

    /** Reads both persisted shapes: scoped `{ scope: { callId: reasoning } }` and the legacy flat `{ callId: reasoning }`. */
    private restoreReasoningPayload(stored: unknown): number {
        if (!stored || typeof stored !== "object") {
            return 0;
        }
        let restored = 0;
        for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
            if (typeof value === "string") {
                // Legacy flat shape written before conversation scoping: { callId: reasoning }.
                if (key && value) {
                    this.restoreReasoningEntry(key, value);
                    restored += 1;
                }
                continue;
            }
            if (!value || typeof value !== "object") {
                continue;
            }
            for (const [callId, reasoning] of Object.entries(value as Record<string, unknown>)) {
                if (typeof reasoning === "string" && callId && reasoning) {
                    this.restoreReasoningEntry(callId, reasoning, key);
                    restored += 1;
                }
            }
        }
        return restored;
    }

    private persistReasoningMap(force = false): void {
        try {
            const filePath = this.reasoningMapFilePath();
            if (!filePath) {
                return; // No global storage (tests): keep the map in memory only.
            }
            const serializable = this.serializeReasoningMap();
            if (Object.keys(serializable).length === 0 && this.reasoningMapPersisted === "") {
                return; // Nothing to store yet.
            }
            const payload = JSON.stringify(serializable);
            if (!this.reasoningMapLegacyKeyPendingClear && payload === this.reasoningMapPersisted) {
                return; // The map did not change; do not touch the file.
            }
            this.pendingReasoningMapPayload = payload;
            if (this.reasoningMapPersistTimer) {
                if (!force) {
                    return;
                }
                clearTimeout(this.reasoningMapPersistTimer);
                this.reasoningMapPersistTimer = undefined;
            }
            const waitMs = force
                ? 0
                : Math.max(0, LlamaCppChatModelProvider.SESSION_STATE_PERSIST_THROTTLE_MS - (Date.now() - this.lastReasoningMapPersistAt));
            if (waitMs > 0) {
                this.reasoningMapPersistTimer = setTimeout(() => {
                    this.reasoningMapPersistTimer = undefined;
                    this.flushReasoningMap();
                }, waitMs);
                this.reasoningMapPersistTimer.unref?.();
                return;
            }
            this.flushReasoningMap();
        } catch (error) {
            this.logError("chat.reasoning.map_persist_failed", error);
        }
    }

    private flushReasoningMap(): void {
        const payload = this.pendingReasoningMapPayload;
        if (payload === undefined) {
            return;
        }
        this.pendingReasoningMapPayload = undefined;
        this.lastReasoningMapPersistAt = Date.now();
        this.reasoningMapWrite = this.reasoningMapWrite
            .then(() => this.writeReasoningMapFile(payload))
            .catch(error => this.logError("chat.reasoning.map_persist_failed", error));
    }

    private async writeReasoningMapFile(payload: string): Promise<void> {
        const filePath = this.reasoningMapFilePath();
        if (!filePath) {
            return;
        }
        const tmpPath = filePath + ".tmp";
        try {
            await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
            await fs.promises.writeFile(tmpPath, payload, "utf8");
            await this.renameWithRetry(tmpPath, filePath);
            this.reasoningMapPersisted = payload;
            if (this.reasoningMapLegacyKeyPendingClear && this.globalState) {
                this.reasoningMapLegacyKeyPendingClear = false;
                void this.globalState.update(
                    LlamaCppChatModelProvider.REASONING_MAP_STATE_KEY,
                    undefined
                );
            }
        } catch (error) {
            this.logError("chat.reasoning.map_persist_failed", error);
            try {
                await fs.promises.rm(tmpPath, { force: true });
            } catch {
                // The next write replaces it anyway.
            }
        }
    }

    /** Applies the in-memory size bounds while serializing, so a legacy oversized map cannot grow the file. */
    private serializeReasoningMap(): Record<string, Record<string, string>> {
        const serializable: Record<string, Record<string, string>> = {};
        for (const [scope, entries] of this.exportReasoningScopes()) {
            const bucket: Record<string, string> = {};
            const kept: Array<[string, string]> = [];
            let chars = 0;
            // The map keeps the newest entries last; serialize newest first and
            // drop the oldest once the per-scope character budget is reached.
            for (let index = entries.length - 1; index >= 0; index--) {
                const [callId, reasoning] = entries[index];
                if (!callId || !reasoning) {
                    continue;
                }
                if (kept.length > 0 && chars + reasoning.length > LlamaCppChatModelProvider.REASONING_MAP_MAX_SCOPE_CHARS) {
                    break;
                }
                kept.push([callId, reasoning]);
                chars += reasoning.length;
            }
            for (let index = kept.length - 1; index >= 0; index--) {
                bucket[kept[index][0]] = kept[index][1];
            }
            serializable[scope] = bucket;
        }
        return serializable;
    }

    /**
     * Loads a scope's file the first time this host touches it. Prefix
     * stabilization, tool-catalog stabilization and continuation reuse all ask
     * for the previous state, so the read happens right before the first use
     * of the scope rather than at activation.
     */
    private ensureSessionScopeLoaded(scope: string | undefined): void {
        if (!scope || !this.globalState || !this.storagePath || this.isEphemeralScope(scope)) {
            return;
        }
        if (this.loadedSessionScopes.has(scope)) {
            return;
        }
        this.openSessionStateStore();
        this.loadedSessionScopes.add(scope);
        const filePath = this.sessionScopeFilePath(scope);
        if (!filePath) {
            return;
        }
        const state = this.readSessionScopeFile(filePath);
        if (state && state.scope === scope) {
            this.applySessionScopeState(state);
        }
    }

    /**
     * Session state (prefix snapshots, continuation snapshots and tool catalogs)
     * lives in one file per scope under globalStorageUri, not in
     * globalState/state.vscdb: individual snapshots of large chats reach
     * multiple megabytes, VS Code warns above ~10 MB of extension state, and a
     * single shared file made every turn read and rewrite all of it.
     */
    private sessionStateDirectory(): string | undefined {
        if (!this.storagePath) {
            return undefined;
        }
        try {
            return path.join(this.storagePath, "session-state");
        } catch {
            return undefined;
        }
    }

    /** The monolithic file written before per-scope storage; read once for migration. */
    private legacySessionStateFilePath(): string | undefined {
        if (!this.storagePath) {
            return undefined;
        }
        try {
            return path.join(this.storagePath, "session-state.json");
        } catch {
            return undefined;
        }
    }

    private sessionScopeFilePath(scope: string): string | undefined {
        const directory = this.sessionStateDirectory();
        if (!directory) {
            return undefined;
        }
        // Scopes contain \0 and model ids; only a hash is safe in a file name.
        const name = createHash("sha256").update(scope, "utf8").digest("hex").slice(0, 32);
        return path.join(directory, `${name}.json`);
    }

    /**
     * One-time lazy open. The version marker, the legacy monolithic file and
     * the legacy globalState keys are handled on the first scope access (or
     * the first background preload), never in the constructor.
     */
    private openSessionStateStore(): void {
        if (this.sessionStateOpened) {
            return;
        }
        this.sessionStateOpened = true;
        if (!this.globalState || !this.storagePath) {
            return;
        }
        try {
            if (!this.ensureSessionStateVersion()) {
                return; // The old store was discarded; start empty in this host.
            }
            this.migrateLegacySessionStateFile();
            this.migrateLegacySessionStateKeys();
        } catch (error) {
            this.logError("chat.cache.prefix_snapshots_load_failed", error);
        }
    }

    /** Returns false when the stored minor version differs and the store was discarded, as before. */
    private ensureSessionStateVersion(): boolean {
        if (!this.globalState) {
            return false;
        }
        const extVersion = vscode.extensions.getExtension("mrlordcat.llama-vscode-chat")
            ?.packageJSON?.version as string | undefined;
        const savedVersion = this.globalState.get<string>(
            LlamaCppChatModelProvider.PREFIX_STATE_VERSION_KEY
        );
        const savedMinor = savedVersion?.split(".").slice(0, 2).join(".") ?? "";
        const extMinor = extVersion?.split(".").slice(0, 2).join(".") ?? "";
        if (savedMinor === extMinor) {
            return true;
        }
        const reason = !savedVersion ? "first_install" : "minor_version_changed";
        this.log("chat.cache.prefix_snapshots_version_changed", {
            reason,
            savedVersion: savedVersion ?? "none",
            currentVersion: extVersion ?? "unknown",
        });
        this.removeSessionStateStore();
        if (extVersion) {
            void this.globalState.update(
                LlamaCppChatModelProvider.PREFIX_STATE_VERSION_KEY,
                extVersion
            );
        }
        return false;
    }

    private removeSessionStateStore(): void {
        const directory = this.sessionStateDirectory();
        if (directory) {
            try {
                fs.rmSync(directory, { recursive: true, force: true });
            } catch (error) {
                this.logError("chat.cache.prefix_snapshots_load_failed", error);
            }
        }
        const legacyFilePath = this.legacySessionStateFilePath();
        if (legacyFilePath) {
            try {
                fs.rmSync(legacyFilePath, { force: true });
            } catch (error) {
                this.logError("chat.cache.prefix_snapshots_load_failed", error);
            }
        }
    }

    /** Splits the pre-2.1.2 monolithic file into scope files, then deletes it. */
    private migrateLegacySessionStateFile(): void {
        const legacyFilePath = this.legacySessionStateFilePath();
        if (!legacyFilePath) {
            return;
        }
        let raw: string;
        try {
            raw = fs.readFileSync(legacyFilePath, "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                this.logError("chat.cache.session_state_file_read_failed", error);
            }
            return;
        }
        let parsed: {
            prefixSnapshots?: Record<string, CachePrefixSnapshot>;
            conversations?: Record<string, ConversationMessageSnapshot>;
            toolCatalogs?: Record<string, StableToolCatalogSnapshot>;
        } | undefined;
        try {
            parsed = raw ? JSON.parse(raw) as typeof parsed : undefined;
        } catch (error) {
            this.logError("chat.cache.session_state_file_read_failed", error);
            return;
        }
        if (!parsed || typeof parsed !== "object") {
            fs.rmSync(legacyFilePath, { force: true });
            return;
        }
        const stats = this.splitSessionStateIntoScopeFiles(
            "session-state.json",
            parsed.prefixSnapshots,
            parsed.conversations,
            parsed.toolCatalogs
        );
        if (!stats) {
            return; // Keep the old file for the next attempt.
        }
        try {
            fs.rmSync(legacyFilePath, { force: true });
        } catch (error) {
            this.logError("chat.cache.session_state_migrate_failed", error);
        }
    }

    /** Moves the old globalState-backed snapshots into scope files and clears the large keys. */
    private migrateLegacySessionStateKeys(): void {
        if (!this.globalState) {
            return;
        }
        const legacyPrefix = this.globalState.get<Record<string, CachePrefixSnapshot>>(
            LlamaCppChatModelProvider.PREFIX_STATE_KEY
        );
        const legacyContinuation = this.globalState.get<{
            conversations?: Record<string, ConversationMessageSnapshot>;
            toolCatalogs?: Record<string, StableToolCatalogSnapshot>;
        }>(LlamaCppChatModelProvider.CONTINUATION_STATE_KEY);
        if (!legacyPrefix && !legacyContinuation) {
            return;
        }
        if (this.sessionStateFileCount() > 0) {
            return; // A scope store already exists and is newer than the old keys.
        }
        const stats = this.splitSessionStateIntoScopeFiles(
            "vscdb",
            legacyPrefix ?? {},
            legacyContinuation?.conversations ?? {},
            legacyContinuation?.toolCatalogs ?? {}
        );
        if (!stats) {
            return;
        }
        void this.globalState.update(LlamaCppChatModelProvider.PREFIX_STATE_KEY, undefined);
        void this.globalState.update(LlamaCppChatModelProvider.CONTINUATION_STATE_KEY, undefined);
        this.log("chat.cache.session_state_migrated_from_vscdb", {
            prefixEntries: Object.keys(legacyPrefix ?? {}).length,
            continuationEntries: Object.keys(legacyContinuation ?? {}).length,
        });
    }

    private sessionStateFileCount(): number {
        const directory = this.sessionStateDirectory();
        if (!directory) {
            return 0;
        }
        try {
            return fs.readdirSync(directory).filter(name => name.endsWith(".json")).length;
        } catch {
            return 0;
        }
    }

    /**
     * Writes a migrated snapshot set as one file per scope. Prefix snapshots
     * have no timestamp of their own unless written by this version, so a
     * prefix-only scope is dropped: there is no evidence it is still current.
     */
    private splitSessionStateIntoScopeFiles(
        source: "session-state.json" | "vscdb",
        prefixSnapshots: Record<string, CachePrefixSnapshot> | undefined,
        conversations: Record<string, ConversationMessageSnapshot> | undefined,
        toolCatalogs: Record<string, StableToolCatalogSnapshot> | undefined
    ): { written: number; bytes: number } | undefined {
        const directory = this.sessionStateDirectory();
        if (!directory) {
            return undefined;
        }
        const now = Date.now();
        const migratedConversations: Record<string, ConversationMessageSnapshot> = {};
        for (const [scope, snapshot] of Object.entries(conversations ?? {})) {
            if (scope && this.isValidConversationSnapshot(snapshot)) {
                migratedConversations[scope] = snapshot;
            }
        }
        const scopes = new Set<string>([
            ...Object.keys(prefixSnapshots ?? {}),
            ...Object.keys(migratedConversations),
            ...Object.keys(toolCatalogs ?? {}),
        ]);
        const entries: Array<{ state: SessionScopeStateFile; payload: string; updatedAt: number }> = [];
        let droppedByAge = 0;
        let droppedWithoutTimestamp = 0;
        for (const scope of scopes) {
            const rawPrefix = prefixSnapshots?.[scope];
            const prefix = rawPrefix && typeof rawPrefix.staticFieldsHash === "string" ? rawPrefix : undefined;
            const conversation = migratedConversations[scope];
            const rawCatalog = toolCatalogs?.[scope];
            const catalog = rawCatalog
                && Array.isArray(rawCatalog.tools)
                && rawCatalog.tools.every(tool => typeof tool?.function?.name === "string")
                && typeof rawCatalog.fingerprint === "string"
                ? rawCatalog
                : undefined;
            const times: number[] = [];
            const prefixTime = typeof prefix?.updatedAt === "number" && Number.isFinite(prefix.updatedAt)
                ? prefix.updatedAt
                : undefined;
            if (prefixTime !== undefined) {
                times.push(prefixTime);
            }
            if (conversation) {
                times.push(Number.isFinite(conversation.updatedAt) ? conversation.updatedAt : now);
            }
            if (catalog) {
                times.push(Number.isFinite(catalog.updatedAt) ? catalog.updatedAt : now);
            }
            if (times.length === 0) {
                droppedWithoutTimestamp += 1;
                continue; // Prefix-only scope without a timestamp to retain it by.
            }
            const updatedAt = Math.max(...times);
            if (updatedAt < now - LlamaCppChatModelProvider.SESSION_STATE_MAX_AGE_MS) {
                droppedByAge += 1;
                continue;
            }
            const state: SessionScopeStateFile = {
                version: LlamaCppChatModelProvider.SESSION_STATE_FILE_VERSION,
                scope,
                updatedAt,
                ...(prefix ? { prefixSnapshot: prefix } : {}),
                ...(conversation ? { conversation } : {}),
                ...(catalog ? { toolCatalog: catalog } : {}),
            };
            entries.push({ state, payload: JSON.stringify(state), updatedAt });
        }
        entries.sort((left, right) => right.updatedAt - left.updatedAt);
        // A window still running the old version can recreate session-state.json
        // after this version wrote newer scope files. Never overwrite a scope
        // file that already exists; the later retention pass accounts for it.
        let skippedExisting = 0;
        const candidates: typeof entries = [];
        for (const entry of entries) {
            const filePath = this.sessionScopeFilePath(entry.state.scope);
            if (filePath && fs.existsSync(filePath)) {
                skippedExisting += 1;
                continue;
            }
            candidates.push(entry);
        }
        const kept = candidates.slice(0, LlamaCppChatModelProvider.SESSION_STATE_MAX_FILES);
        const droppedByCount = candidates.length - kept.length;
        let totalBytes = kept.reduce((total, entry) => total + Buffer.byteLength(entry.payload, "utf8"), 0);
        let droppedBySize = 0;
        while (totalBytes > LlamaCppChatModelProvider.SESSION_STATE_MAX_BYTES && kept.length > 1) {
            const removed = kept.pop();
            if (!removed) {
                break;
            }
            totalBytes -= Buffer.byteLength(removed.payload, "utf8");
            droppedBySize += 1;
        }
        let written = 0;
        let writtenBytes = 0;
        try {
            fs.mkdirSync(directory, { recursive: true });
            for (const entry of kept) {
                const filePath = this.sessionScopeFilePath(entry.state.scope);
                if (!filePath) {
                    continue;
                }
                if (fs.existsSync(filePath)) {
                    // Appeared between selection and write (another window migrated).
                    skippedExisting += 1;
                    continue;
                }
                const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
                fs.writeFileSync(tmpPath, entry.payload, "utf8");
                fs.renameSync(tmpPath, filePath);
                written += 1;
                writtenBytes += Buffer.byteLength(entry.payload, "utf8");
            }
        } catch (error) {
            this.logError("chat.cache.session_state_migrate_failed", error);
            return undefined;
        }
        this.log("chat.cache.session_state_migrated", {
            source,
            scopesTotal: scopes.size,
            scopesWritten: written,
            skippedExisting,
            droppedByAge,
            droppedWithoutTimestamp,
            droppedByCount,
            droppedBySize,
            bytesWritten: writtenBytes,
        });
        return { written, bytes: writtenBytes };
    }

    private isValidConversationSnapshot(
        snapshot: ConversationMessageSnapshot | undefined
    ): snapshot is ConversationMessageSnapshot {
        return Boolean(
            snapshot
            && Array.isArray(snapshot.messages)
            && snapshot.messages.length > 0
            && snapshot.messages.every(message => this.isOpenAIChatMessage(message))
        );
    }

    private readSessionScopeFile(filePath: string): SessionScopeStateFile | undefined {
        let raw: string;
        try {
            raw = fs.readFileSync(filePath, "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                this.logError("chat.cache.session_state_file_read_failed", error);
            }
            return undefined;
        }
        try {
            const parsed = raw ? JSON.parse(raw) as SessionScopeStateFile : undefined;
            if (
                !parsed
                || typeof parsed !== "object"
                || parsed.version !== LlamaCppChatModelProvider.SESSION_STATE_FILE_VERSION
                || typeof parsed.scope !== "string"
            ) {
                return undefined;
            }
            return parsed;
        } catch (error) {
            this.logError("chat.cache.session_state_file_read_failed", error);
            return undefined;
        }
    }

    /** Inserts the loaded scope last, so it is the newest entry in the bounded maps and cannot evict itself. */
    private applySessionScopeState(state: SessionScopeStateFile): {
        prefixes: number;
        conversations: number;
        toolCatalogs: number;
    } {
        let prefixes = 0;
        let conversations = 0;
        let toolCatalogs = 0;
        // A pending change made in this host is fresher than the file and must
        // not be replaced by a late lazy load of the same scope.
        if (
            state.prefixSnapshot
            && typeof state.prefixSnapshot.staticFieldsHash === "string"
            && !this.pendingPrefixSnapshots.has(state.scope)
        ) {
            this.cachePrefixSnapshots.set(state.scope, state.prefixSnapshot);
            prefixes += 1;
        }
        const conversation = state.conversation;
        if (this.isValidConversationSnapshot(conversation) && !this.pendingConversationSnapshots.has(state.scope)) {
            this.conversationMessageSnapshots.set(state.scope, {
                messages: conversation.messages,
                tokenCount: Number.isFinite(conversation.tokenCount) ? Math.max(0, conversation.tokenCount) : 0,
                updatedAt: Number.isFinite(conversation.updatedAt) ? conversation.updatedAt : Date.now(),
                ...(conversation.migratedFromPrefix ? { migratedFromPrefix: true } : {}),
            });
            conversations += 1;
        }
        const catalog = state.toolCatalog;
        if (
            catalog
            && Array.isArray(catalog.tools)
            && catalog.tools.every(tool => typeof tool?.function?.name === "string")
            && typeof catalog.fingerprint === "string"
            && !this.pendingToolCatalogSnapshots.has(state.scope)
        ) {
            this.stableToolCatalogs.set(state.scope, {
                ...catalog,
                updatedAt: Number.isFinite(catalog.updatedAt) ? catalog.updatedAt : Date.now(),
            });
            toolCatalogs += 1;
        }
        return { prefixes, conversations, toolCatalogs };
    }

    /**
     * Opens the store (running the one-time migration) and applies retention
     * 60 s after activation, outside the startup period. A first chat turn runs
     * the same work earlier through persistSessionState.
     */
    private scheduleSessionStateMaintenance(): void {
        if (!this.globalState || !this.storagePath) {
            return;
        }
        const timer = setTimeout(() => {
            this.sessionStateRetentionScheduled = true;
            void this.pruneSessionState()
                .catch(error => this.logError("chat.cache.session_state_prune_failed", error));
        }, LlamaCppChatModelProvider.SESSION_STATE_BACKGROUND_DELAY_MS);
        timer.unref?.();
    }

    private async sessionStateFilesByMtime(): Promise<SessionStateFileInfo[]> {
        const directory = this.sessionStateDirectory();
        if (!directory) {
            return [];
        }
        let names: string[];
        try {
            names = await fs.promises.readdir(directory);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                this.logError("chat.cache.session_state_prune_failed", error);
            }
            return [];
        }
        const files: SessionStateFileInfo[] = [];
        await Promise.all(names.filter(name => name.endsWith(".json")).map(async name => {
            const filePath = path.join(directory, name);
            try {
                const stat = await fs.promises.stat(filePath);
                if (stat.isFile()) {
                    files.push({ filePath, mtimeMs: stat.mtimeMs, size: stat.size });
                }
            } catch {
                // Another window removed it between read and stat.
            }
        }));
        return files.sort((left, right) => right.mtimeMs - left.mtimeMs);
    }

    /**
     * Retention: newer than 7 days, at most 24 files, and at most 48 MB. Runs
     * off the activation path (first flush or 60 s after activation) and never
     * touches a scope used in this host.
     */
    async pruneSessionState(limits: SessionStateRetentionLimits = {}): Promise<void> {
        if (!this.globalState || !this.storagePath) {
            return;
        }
        this.openSessionStateStore();
        try {
            const maxAgeMs = limits.maxAgeMs ?? LlamaCppChatModelProvider.SESSION_STATE_MAX_AGE_MS;
            const maxFiles = Math.max(1, limits.maxFiles ?? LlamaCppChatModelProvider.SESSION_STATE_MAX_FILES);
            const maxBytes = Math.max(0, limits.maxBytes ?? LlamaCppChatModelProvider.SESSION_STATE_MAX_BYTES);
            const files = await this.sessionStateFilesByMtime();
            if (files.length === 0) {
                return;
            }
            const protectedNames = new Set<string>();
            // Scopes with a pending write count as in use even before the
            // write queue reaches them; retention must not delete their file.
            const scopesInUse = new Set<string>(this.loadedSessionScopes);
            for (const scope of this.pendingPrefixSnapshots.keys()) {
                scopesInUse.add(scope);
            }
            for (const scope of this.pendingConversationSnapshots.keys()) {
                scopesInUse.add(scope);
            }
            for (const scope of this.pendingToolCatalogSnapshots.keys()) {
                scopesInUse.add(scope);
            }
            for (const scope of scopesInUse) {
                const filePath = this.sessionScopeFilePath(scope);
                if (filePath) {
                    protectedNames.add(path.basename(filePath));
                }
            }
            const isProtected = (file: SessionStateFileInfo): boolean =>
                protectedNames.has(path.basename(file.filePath));
            const kept: SessionStateFileInfo[] = [];
            const now = Date.now();
            let deletedByAge = 0;
            let deletedByCount = 0;
            let deletedBySize = 0;
            let bytesRemoved = 0;
            const remove = async (file: SessionStateFileInfo): Promise<boolean> => {
                try {
                    await fs.promises.rm(file.filePath, { force: true });
                    bytesRemoved += file.size;
                    return true;
                } catch (error) {
                    this.logError("chat.cache.session_state_prune_failed", error);
                    return false;
                }
            };
            for (const file of files) {
                if (!isProtected(file) && now - file.mtimeMs > maxAgeMs) {
                    if (await remove(file)) {
                        deletedByAge += 1;
                    }
                    continue;
                }
                kept.push(file);
            }
            const oldestKept = (): SessionStateFileInfo | undefined => {
                for (let index = kept.length - 1; index >= 0; index--) {
                    if (!isProtected(kept[index])) {
                        return kept[index];
                    }
                }
                return undefined;
            };
            while (kept.length > maxFiles) {
                const candidate = oldestKept();
                if (!candidate || !(await remove(candidate))) {
                    break;
                }
                kept.splice(kept.indexOf(candidate), 1);
                deletedByCount += 1;
            }
            let totalBytes = kept.reduce((total, file) => total + file.size, 0);
            while (totalBytes > maxBytes) {
                const candidate = oldestKept();
                if (!candidate || !(await remove(candidate))) {
                    break;
                }
                kept.splice(kept.indexOf(candidate), 1);
                totalBytes -= candidate.size;
                deletedBySize += 1;
            }
            if (deletedByAge + deletedByCount + deletedBySize > 0) {
                this.log("chat.cache.session_state_pruned", {
                    deletedByAge,
                    deletedByCount,
                    deletedBySize,
                    bytesRemoved,
                    filesRemaining: kept.length,
                    bytesRemaining: totalBytes,
                });
            }
        } catch (error) {
            this.logError("chat.cache.session_state_prune_failed", error);
        }
    }

    private markPrefixSnapshotPending(scope: string, snapshot: CachePrefixSnapshot | undefined): void {
        if (!this.globalState || !this.storagePath || this.isEphemeralScope(scope)) {
            return; // No store (tests) or a subagent run: keep it in memory only.
        }
        this.pendingPrefixSnapshots.set(scope, snapshot);
    }

    private markConversationSnapshotPending(
        scope: string,
        snapshot: ConversationMessageSnapshot | undefined
    ): void {
        if (!this.globalState || !this.storagePath || this.isEphemeralScope(scope)) {
            return;
        }
        this.pendingConversationSnapshots.set(scope, snapshot);
    }

    private markToolCatalogPending(scope: string, snapshot: StableToolCatalogSnapshot): void {
        if (!this.globalState || !this.storagePath || this.isEphemeralScope(scope)) {
            return;
        }
        this.pendingToolCatalogSnapshots.set(scope, snapshot);
    }

    /**
     * The hot path (prefix stabilization) calls this once per attempt;
     * serializing megabytes of snapshots on every attempt blocks the extension
     * host. Throttle intermediate writes and flush for real at the end of each
     * turn (persistContinuationState). Only scopes changed in this host are
     * written, each into its own file.
     */
    private persistSessionState(force = false): Promise<void> {
        if (!this.globalState || !this.storagePath) {
            return Promise.resolve();
        }
        this.openSessionStateStore();
        const now = Date.now();
        if (!force && now - this.lastSessionStatePersistAt < LlamaCppChatModelProvider.SESSION_STATE_PERSIST_THROTTLE_MS) {
            return Promise.resolve();
        }
        this.lastSessionStatePersistAt = now;
        this.scheduleSessionStateRetention();
        return this.enqueueSessionStateFlush();
    }

    /** Test hook: writes every pending scope and resolves after the write queue drains. */
    flushSessionState(): Promise<void> {
        return this.persistSessionState(true);
    }

    private enqueueSessionStateFlush(): Promise<void> {
        const run = this.sessionStateWrite
            .then(() => this.flushSessionStateNow())
            .catch(error => this.logError("chat.cache.session_state_persist_failed", error));
        this.sessionStateWrite = run;
        return run;
    }

    private async flushSessionStateNow(): Promise<void> {
        if (!this.globalState || !this.storagePath) {
            return;
        }
        this.openSessionStateStore();
        // Capture the pending values: a snapshot set while this flush runs must
        // stay pending for the next one instead of being cleared by this write.
        const pendingPrefix = new Map(this.pendingPrefixSnapshots);
        const pendingConversations = new Map(this.pendingConversationSnapshots);
        const pendingCatalogs = new Map(this.pendingToolCatalogSnapshots);
        const scopes = new Set<string>([
            ...pendingPrefix.keys(),
            ...pendingConversations.keys(),
            ...pendingCatalogs.keys(),
        ]);
        for (const scope of scopes) {
            // A written scope is in use in this host; retention must not race
            // the write by deleting its file.
            this.loadedSessionScopes.add(scope);
            const pending = {
                prefix: { dirty: pendingPrefix.has(scope), value: pendingPrefix.get(scope) },
                conversation: {
                    dirty: pendingConversations.has(scope),
                    value: pendingConversations.get(scope),
                },
                toolCatalog: { dirty: pendingCatalogs.has(scope), value: pendingCatalogs.get(scope) },
            };
            try {
                await this.writeSessionScopeFile(scope, pending);
            } catch (error) {
                this.logError("chat.cache.session_state_persist_failed", error);
                continue; // Leave the flags pending; the next flush retries.
            }
            this.clearPendingSessionScope(scope, pending);
        }
    }

    /**
     * Writes one scope file. A kind that is not pending keeps the value from
     * that scope's existing file: the in-memory bounded maps may already have
     * evicted it (the conversation map holds only 4 entries), and an eviction
     * must not erase it from disk.
     */
    private async writeSessionScopeFile(
        scope: string,
        pending: {
            prefix: { dirty: boolean; value: CachePrefixSnapshot | undefined };
            conversation: { dirty: boolean; value: ConversationMessageSnapshot | undefined };
            toolCatalog: { dirty: boolean; value: StableToolCatalogSnapshot | undefined };
        }
    ): Promise<void> {
        const filePath = this.sessionScopeFilePath(scope);
        if (!filePath) {
            return;
        }
        let existing: SessionScopeStateFile | undefined;
        // Nothing has to be kept from the file when every kind is pending.
        if (!pending.prefix.dirty || !pending.conversation.dirty || !pending.toolCatalog.dirty) {
            let existingRaw: string | undefined;
            try {
                existingRaw = await fs.promises.readFile(filePath, "utf8");
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                    this.logError("chat.cache.session_state_file_read_failed", error);
                }
            }
            if (existingRaw) {
                try {
                    const parsed = JSON.parse(existingRaw) as SessionScopeStateFile;
                    if (parsed && typeof parsed === "object" && parsed.scope === scope) {
                        existing = parsed;
                    }
                } catch (error) {
                    this.logError("chat.cache.session_state_file_read_failed", error);
                }
            }
        }
        const now = Date.now();
        let prefix = pending.prefix.dirty ? pending.prefix.value : existing?.prefixSnapshot;
        if (pending.prefix.dirty && prefix && !Number.isFinite(prefix.updatedAt)) {
            prefix = { ...prefix, updatedAt: now };
        }
        const conversation = pending.conversation.dirty
            ? pending.conversation.value
            : existing?.conversation;
        const toolCatalog = pending.toolCatalog.dirty
            ? pending.toolCatalog.value
            : existing?.toolCatalog;
        if (!prefix && !conversation && !toolCatalog) {
            // Every kind was explicitly deleted; force makes this a no-op
            // when the file does not exist.
            await fs.promises.rm(filePath, { force: true });
            return;
        }
        const state: SessionScopeStateFile = {
            version: LlamaCppChatModelProvider.SESSION_STATE_FILE_VERSION,
            scope,
            updatedAt: Math.max(
                existing?.updatedAt ?? 0,
                prefix?.updatedAt ?? 0,
                conversation?.updatedAt ?? 0,
                toolCatalog?.updatedAt ?? 0,
                now
            ),
            ...(prefix ? { prefixSnapshot: prefix } : {}),
            ...(conversation ? { conversation } : {}),
            ...(toolCatalog ? { toolCatalog } : {}),
        };
        const payload = JSON.stringify(state);
        const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
        try {
            await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
            await fs.promises.writeFile(tmpPath, payload, "utf8");
            await this.renameWithRetry(tmpPath, filePath);
        } catch (error) {
            try {
                await fs.promises.rm(tmpPath, { force: true });
            } catch {
                // The next write replaces it anyway.
            }
            throw error;
        }
    }

    /** Clears a pending kind only when it still holds the value that was written. */
    private clearPendingSessionScope(
        scope: string,
        written: {
            prefix: { dirty: boolean; value: CachePrefixSnapshot | undefined };
            conversation: { dirty: boolean; value: ConversationMessageSnapshot | undefined };
            toolCatalog: { dirty: boolean; value: StableToolCatalogSnapshot | undefined };
        }
    ): void {
        if (
            written.prefix.dirty
            && this.pendingPrefixSnapshots.has(scope)
            && this.pendingPrefixSnapshots.get(scope) === written.prefix.value
        ) {
            this.pendingPrefixSnapshots.delete(scope);
        }
        if (
            written.conversation.dirty
            && this.pendingConversationSnapshots.has(scope)
            && this.pendingConversationSnapshots.get(scope) === written.conversation.value
        ) {
            this.pendingConversationSnapshots.delete(scope);
        }
        if (
            written.toolCatalog.dirty
            && this.pendingToolCatalogSnapshots.has(scope)
            && this.pendingToolCatalogSnapshots.get(scope) === written.toolCatalog.value
        ) {
            this.pendingToolCatalogSnapshots.delete(scope);
        }
    }

    private scheduleSessionStateRetention(): void {
        if (this.sessionStateRetentionScheduled) {
            return;
        }
        this.sessionStateRetentionScheduled = true;
        void this.pruneSessionState();
    }

    /** Windows briefly locks a file another window or a virus scanner is reading; retry the replace before giving up. */
    private async renameWithRetry(from: string, to: string): Promise<void> {
        const delays = [50, 100, 200];
        for (let attempt = 0; ; attempt++) {
            try {
                fs.renameSync(from, to);
                return;
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (attempt >= delays.length || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) {
                    throw error;
                }
                await new Promise(resolve => setTimeout(resolve, delays[attempt]));
            }
        }
    }

    /** Logs a failure when it starts or changes, and now and then with the count of skipped repeats while it lasts. */
    private logRepeatedFailure(key: string, event: string, error: unknown, context: Record<string, unknown>): boolean {
        const repeats = this.failureLog.report(key, error);
        if (repeats === undefined) {
            return false;
        }
        this.logError(event, error, repeats > 0 ? { ...context, repeats } : context);
        return true;
    }

    private async persistPrefixSnapshots(): Promise<void> {
        await this.persistSessionState(false);
    }

    private isOpenAIChatMessage(value: unknown): value is OpenAIChatMessage {
        if (!value || typeof value !== "object") {
            return false;
        }
        const role = (value as { role?: unknown }).role;
        return role === "system" || role === "user" || role === "assistant" || role === "tool";
    }

    private getConversationMessageSnapshot(scope: string | undefined): ConversationMessageSnapshot | undefined {
        // A subagent run sends its whole history each round; chaining it onto a
        // snapshot would only take one of the four slots the chats need.
        if (!scope || this.isEphemeralScope(scope)) {
            return undefined;
        }
        this.ensureSessionScopeLoaded(scope);
        let snapshot = this.conversationMessageSnapshots.get(scope);
        if (!snapshot) {
            // The 4-entry map may have evicted a snapshot this turn; the
            // pending value is still the freshest one for the scope.
            snapshot = this.pendingConversationSnapshots.get(scope);
            if (snapshot) {
                this.conversationMessageSnapshots.set(scope, snapshot);
            }
        }
        if (snapshot) {
            this.conversationMessageSnapshots.delete(scope);
            this.conversationMessageSnapshots.set(scope, snapshot);
        }
        return snapshot;
    }

    private setConversationMessageSnapshot(
        scope: string | undefined,
        messages: OpenAIChatMessage[],
        tokenCount: number
    ): void {
        if (!scope || messages.length === 0 || this.isEphemeralScope(scope)) {
            return;
        }
        const snapshot: ConversationMessageSnapshot = {
            messages: [...messages],
            tokenCount: Math.max(0, Math.floor(tokenCount)),
            updatedAt: Date.now(),
        };
        this.conversationMessageSnapshots.set(scope, snapshot);
        this.markConversationSnapshotPending(scope, snapshot);
    }

    private deleteConversationMessageSnapshot(scope: string | undefined): void {
        if (scope) {
            this.conversationMessageSnapshots.delete(scope);
            // Keep the deletion visible to this scope's file: a stale entry
            // there would be loaded by the next window and misalign its prefix.
            this.markConversationSnapshotPending(scope, undefined);
        }
    }

    private async persistContinuationState(): Promise<void> {
        // End-of-turn flush: write immediately even if the throttle skipped
        // intermediate prefix snapshots.
        await this.persistSessionState(true);
    }

    protected async processStreamingResponse(
        responseBody: ReadableStream<Uint8Array>,
        progress: vscode.Progress<vscode.LanguageModelResponsePart>,
        token: vscode.CancellationToken,
        thinkingTextInspector?: (text: string) => void
    ): Promise<ChatTokenUsage | undefined> {
        // Restore persisted reasoning entries before streaming adds new ones,
        // so persistReasoningMap writes a merged set rather than overwriting.
        this.loadPersistedReasoningMap();
        const result = await super.processStreamingResponse(responseBody, progress, token, thinkingTextInspector);
        this.persistReasoningMap();
        // Persist both the exact sent-message continuation and tool catalog.
        // A fresh Extension Host can then resume the same prompt instead of
        // compacting VS Code's much larger raw history on its first request.
        await Promise.all([
            this.persistPrefixSnapshots(),
            this.persistContinuationState(),
        ]);
        return result;
    }

    /**
     * Injects accumulated reasoning content from the previous turn into assistant
     * messages that carry tool calls but lack a reasoning_content field.
     *
     * DeepSeek (and other thinking-mode APIs) require reasoning_content to be
     * passed back on follow-up requests when tool calls were involved.  Without it,
     * the API returns a 400 error.
     *
    * VS Code may render LanguageModelThinkingPart while omitting it from the next
    * provider history. During streaming the same reasoning text is therefore also
    * retained in BaseProvider._currentTurnReasoningContent; this method restores
    * the provider-specific field before the next request is sent.
     */
    private injectStoredReasoningContent(messages: OpenAIChatMessage[]): OpenAIChatMessage[] {
        this.loadPersistedReasoningMap();
        let fallbackIndex = -1;
        const currentReasoning = this.getCurrentTurnReasoningContent();
        for (let index = messages.length - 1; index >= 0; index--) {
            const message = messages[index];
            if (
                message.role === "assistant"
                && message.tool_calls?.length
                && !message.reasoning_content
            ) {
                fallbackIndex = index;
                break;
            }
        }

        // Bind reasoning to the call ids emitted with that response.
        return messages.map((message, index) => {
            if (
                message.role !== "assistant"
                || !message.tool_calls?.length
                || message.reasoning_content
            ) {
                return message;
            }
            const exactReasoning = message.tool_calls
                .map(call => this.getReasoningForToolCall(call.id))
                .find((value): value is string => Boolean(value));
            if (exactReasoning) {
                return { ...message, reasoning_content: exactReasoning };
            }
            if (index !== fallbackIndex || !currentReasoning) {
                return message;
            }
            // Bind the positional fallback to the actual call ids so the next turn
            // resolves this message by identity. Without it the fallback target
            // moves forward every turn and the previous target silently loses
            // reasoning_content, which breaks the cached prompt prefix.
            for (const call of message.tool_calls) {
                this.rememberReasoningValueForToolCall(call.id, currentReasoning);
            }
            return { ...message, reasoning_content: currentReasoning };
        });
    }

    /**
     * Removes reasoning text from assistant message content when the host
     * already serialized it into the visible text. Serialized ThinkingParts
     * cross the extension-host boundary as plain objects that are
     * indistinguishable from text parts, so convertMessages places them into
     * `content` while injectStoredReasoningContent restores the same text into
     * `reasoning_content` — keeping both would double the prompt size on
     * every follow-up tool call.
     */
    private stripReasoningDuplicatesFromContent(messages: OpenAIChatMessage[]): OpenAIChatMessage[] {
        return messages.map(message => {
            if (
                message.role !== "assistant"
                || !message.reasoning_content
                || typeof message.content !== "string"
            ) {
                return message;
            }
            const reasoning = message.reasoning_content;
            const content = message.content;
            const maxCommon = Math.min(content.length, reasoning.length);
            let common = 0;
            while (common < maxCommon && content.charCodeAt(common) === reasoning.charCodeAt(common)) {
                common += 1;
            }
            // Require a substantial prefix match: at least 100 characters, or
            // the full reasoning when it is shorter. Real answers that merely
            // start similarly are never touched.
            const required = Math.min(100, reasoning.length);
            if (common < required) {
                return message;
            }
            const stripped = content.slice(common);
            return stripped === content ? message : { ...message, content: stripped };
        });
    }

    /**
     * Restores reasoning_content on assistant tool-call messages that lost it
     * when the host rewrote the history between turns: a rewritten message is
     * taken from the source instead of the snapshot, and the per-call-id map
     * may no longer cover its (possibly regenerated) call ids. The snapshot
     * holds the reasoning these messages were sent with, so carrying it over
     * by call id keeps the prompt weight stable across turns instead of
     * saw-toothing by a few thousand tokens. Unknown call ids never receive
     * foreign reasoning.
     */
    private restoreReasoningFromSnapshot(
        messages: OpenAIChatMessage[],
        snapshot: OpenAIChatMessage[]
    ): OpenAIChatMessage[] {
        if (!snapshot.length) {
            return messages;
        }
        const snapshotCallIds = new Map<string, string>();
        for (const message of snapshot) {
            if (
                message.role !== "assistant"
                || typeof message.reasoning_content !== "string"
                || !message.reasoning_content
                || !message.tool_calls?.length
            ) {
                continue;
            }
            for (const call of message.tool_calls) {
                if (call.id) {
                    snapshotCallIds.set(call.id, message.reasoning_content);
                }
            }
        }
        if (!snapshotCallIds.size) {
            return messages;
        }
        return messages.map(message => {
            if (
                message.role !== "assistant"
                || !message.tool_calls?.length
                || message.reasoning_content
            ) {
                return message;
            }
            const reasoning = message.tool_calls
                .map(call => snapshotCallIds.get(call.id))
                .find((value): value is string => Boolean(value));
            if (!reasoning) {
                return message;
            }
            return { ...message, reasoning_content: reasoning };
        });
    }

    /**
     * Replaces rewritten tail messages with the snapshot versions the host
     * already saw. When VS Code rewrites the history between turns (truncated
     * tool results, regenerated attachments), findSnapshotAlignment moves the
     * pivot back and the tail would come from the source in its rewritten
     * form — changing already-sent content, which makes the upstream prompt
     * weight and the cache prefix jump. Messages identified by call id as
     * already sent are restored to their snapshot version; genuinely new
     * messages (unknown call ids) stay as the host provided them.
     */
    private stabilizeTailFromSnapshot(
        tail: OpenAIChatMessage[],
        snapshotPrefix: OpenAIChatMessage[]
    ): OpenAIChatMessage[] {
        const snapshotById = new Map<string, OpenAIChatMessage>();
        for (const message of snapshotPrefix) {
            if (message.role === "tool" && message.tool_call_id) {
                snapshotById.set(message.tool_call_id, message);
            }
            for (const call of message.tool_calls ?? []) {
                if (call.id) {
                    snapshotById.set(call.id, message);
                }
            }
        }
        if (!snapshotById.size) {
            return tail;
        }
        return tail.map(message => {
            if (message.role === "tool" && message.tool_call_id) {
                return snapshotById.get(message.tool_call_id) ?? message;
            }
            if (message.role === "assistant" && message.tool_calls?.length) {
                const snapshotVersion = snapshotById.get(message.tool_calls[0].id);
                if (snapshotVersion && message.tool_calls.every(call => snapshotById.has(call.id))) {
                    return snapshotVersion;
                }
            }
            return message;
        });
    }

    /**
     * Find messages in `source` that were added after `snapshot` was taken.
     * Uses the last non-system message of the snapshot as a pivot to locate
     * the cut point in the source.  If the pivot cannot be found the snapshot
     * is considered stale and the entire source is returned.
     */
    /**
     * Number of trailing snapshot messages that must appear contiguously in
     * the source before we treat the snapshot as the stable prefix.
     *
     * After a VS Code restart the conversation history is rebuilt: early and
     * middle messages can change (attachments materialize, content becomes
     * complete), but the trailing messages that were actually sent on the last
     * request usually survive byte-identical. A single-message pivot breaks on
     * the first rewritten tail message and we fall back to the full source
     * (history "inflates" and the upstream cache misses). Requiring a short
     * contiguous run (a K-gram) keeps the snapshot usable when only a few tail
     * messages were rewritten.
     */
    private static readonly SNAPSHOT_PIVOT_GRAM = 3;

    /** How far back the pivot may move when the host drops its own trailing messages. */
    private static readonly SNAPSHOT_PIVOT_MAX_REWIND = 24;

    private findSnapshotAlignment(
        source: OpenAIChatMessage[],
        snapshot: OpenAIChatMessage[]
    ): { snapshotPrefix: number; newMessages: OpenAIChatMessage[] } | undefined {
        // Shared-memory overlays exist only in the provider snapshot. Match the
        // host-owned projection, but map a successful pivot back to the full
        // snapshot index so every earlier overlay keeps its exact position.
        const sourceHost = source
            .map((message, originalIndex) => ({ message, originalIndex }))
            .filter(entry => entry.message.providerOverlay === undefined);
        const snapshotHost = snapshot
            .map((message, originalIndex) => ({ message, originalIndex }))
            .filter(entry => entry.message.providerOverlay === undefined);

        // Walk backwards through the host projection to find a non-system pivot tail.
        let pivotTailEnd = snapshotHost.length;
        while (pivotTailEnd > 0 && snapshotHost[pivotTailEnd - 1].message.role === "system") {
            pivotTailEnd--;
        }
        if (pivotTailEnd === 0) {
            return undefined;
        }

        const gram = Math.min(LlamaCppChatModelProvider.SNAPSHOT_PIVOT_GRAM, pivotTailEnd);
        const sourceKeys = sourceHost.map((entry, index) => conversationMessageKey(entry.message, index));
        const snapshotKeys = snapshotHost.map((entry, index) => conversationMessageKey(entry.message, index));
        const sourcePositions = new Map<string, number[]>();
        sourceKeys.forEach((key, index) => {
            const positions = sourcePositions.get(key);
            if (positions) {
                positions.push(index);
            } else {
                sourcePositions.set(key, [index]);
            }
        });

        // The host drops trailing messages of its own accord (an interrupted
        // answer, a trimmed window), so the snapshot tail may no longer exist in
        // the source. Walk the pivot backwards a bounded distance to find the
        // deepest still-shared point instead of discarding the whole snapshot.
        const earliestEnd = Math.max(gram, pivotTailEnd - LlamaCppChatModelProvider.SNAPSHOT_PIVOT_MAX_REWIND);
        for (let end = pivotTailEnd; end >= earliestEnd; end -= 1) {
            const gramStart = end - gram;
            const candidates = sourcePositions.get(snapshotKeys[end - 1]) ?? [];
            for (let candidate = candidates.length - 1; candidate >= 0; candidate -= 1) {
                const srcIdx = candidates[candidate] - (gram - 1);
                if (srcIdx < 0) {
                    continue;
                }
                let matched = true;
                for (let k = 0; k < gram; k += 1) {
                    if (sourceKeys[srcIdx + k] !== snapshotKeys[gramStart + k]) {
                        matched = false;
                        break;
                    }
                }
                if (matched) {
                    const snapshotPrefix = snapshotHost[end - 1].originalIndex + 1;
                    const sourceCut = sourceHost[srcIdx + gram - 1].originalIndex + 1;
                    return { snapshotPrefix, newMessages: source.slice(sourceCut) };
                }
            }
        }

        return undefined;
    }

    /** True when the tail re-sends a tool call the snapshot already contains. */
    private tailRepeatsSnapshotCalls(
        snapshot: readonly OpenAIChatMessage[],
        tail: readonly OpenAIChatMessage[]
    ): boolean {
        const known = new Set<string>();
        for (const message of snapshot) {
            if (message.tool_call_id) {
                known.add(message.tool_call_id);
            }
            for (const call of message.tool_calls ?? []) {
                known.add(call.id);
            }
        }
        return tail.some(message =>
            (message.tool_call_id !== undefined && known.has(message.tool_call_id))
            || (message.tool_calls ?? []).some(call => known.has(call.id))
        );
    }

    /** A 401, 402 or 403 from the paid summary pauses it until this time (epoch ms). */
    private deepSeekSummaryPausedUntil: number | undefined;

    private async compactOpenAiMessagesWithSemanticSummary(
        messages: OpenAIChatMessage[],
        tokenBudget: number,
        keepLastCount: number,
        label: string,
        maxToolResultChars: number | undefined,
        maxReasoningChars: number | undefined,
        requestId: string,
        cause: "auto-compact" | "overflow-retry" | "manual" | "reasoning-loop" | "force-compact",
        token: CancellationToken,
        forceKeepLastTurnOnly = false
    ): Promise<OpenAIChatMessage[]> {
        const estimateTokens = (candidate: OpenAIChatMessage[]): number => Math.max(
            1,
            Math.round(this.estimateOpenAiMessageTokens(candidate) * this.heuristicCalibration)
        );
        const baseOptions = {
            tokenBudget,
            keepLastCount,
            label,
            maxToolResultChars,
            maxReasoningChars,
            forceKeepLastTurnOnly,
            // Use the same calibrated estimate as the compaction trigger and the
            // context-usage metrics. Without calibration the raw heuristic often
            // stays under the budget while the calibrated count is already over
            // it, so the fast path returns the messages unchanged and records a
            // no-op "micro-compaction" on every turn.
            estimateTokens,
        };
        const fallback = compactMessagesDetailed(messages, baseOptions);
        const useDeepSeekSummary = this.getConfig().get<boolean>("deepSeekCompactionSummary", false) === true;
        if (!useDeepSeekSummary || !fallback.didCompact) {
            return fallback.messages;
        }
        // An auth or payment failure pauses the paid summary: every request would fail the same way, and the
        // fallback compaction needs no API call.
        if (this.deepSeekSummaryPausedUntil !== undefined) {
            if (Date.now() < this.deepSeekSummaryPausedUntil) {
                return fallback.messages;
            }
            this.deepSeekSummaryPausedUntil = undefined;
        }

        // At aggressive targets a fixed 16K-character summary can consume most
        // of a small working budget. Keep the durable handoff within roughly
        // 15% of the token target (using four chars/token), with a 4K floor and
        // the global 16K quality ceiling.
        const semanticSummaryMaxChars = Math.max(
            4_000,
            Math.min(DEEPSEEK_COMPACTION_SUMMARY_MAX_CHARS, Math.floor(tokenBudget * 0.6))
        );
        // Reserve the full allowed semantic-summary size before choosing the
        // dropped prefix. This keeps one paid request sufficient: replacing the
        // placeholder with the real summary cannot silently drop additional
        // unsummarized turns.
        const planned = compactMessagesDetailed(messages, {
            ...baseOptions,
            summaryContent: "x".repeat(semanticSummaryMaxChars),
        });
        const meaningfulDroppedMessages = planned.droppedMessages.filter(message =>
            message.providerOverlay !== "shared-memory" && message.ephemeral !== true
        );
        if (meaningfulDroppedMessages.length === 0) {
            return fallback.messages;
        }

        const apiKey = await this.getCompactionDeepSeekApiKey();
        if (!apiKey) {
            this.log("chat.compaction.deepseek_summary.fallback", {
                requestId,
                cause,
                reason: "api-key-missing",
            });
            return fallback.messages;
        }

        const startedAt = Date.now();
        this.log("chat.compaction.deepseek_summary.start", {
            requestId,
            cause,
            droppedMessages: meaningfulDroppedMessages.length,
            previousSummary: Boolean(planned.previousSummary),
        });
        try {
            const generated = await requestDeepSeekCompactionSummary({
                apiKey,
                userAgent: this.userAgent,
                previousSummary: planned.previousSummary,
                droppedMessages: meaningfulDroppedMessages,
                maxSummaryChars: semanticSummaryMaxChars,
                cancellation: token,
            });
            const semantic = compactMessagesDetailed(messages, {
                ...baseOptions,
                summaryContent: generated.content,
            });
            this.log("chat.compaction.deepseek_summary.complete", {
                requestId,
                cause,
                durationMs: Date.now() - startedAt,
                inputChars: generated.inputChars,
                outputChars: generated.content.length,
                promptTokens: generated.usage?.promptTokens,
                completionTokens: generated.usage?.completionTokens,
                totalTokens: generated.usage?.totalTokens,
                droppedMessages: semantic.droppedMessages.length,
                plannedDroppedMessages: meaningfulDroppedMessages.length,
                summaryMaxChars: semanticSummaryMaxChars,
                inputTotalTurns: generated.inputDiagnostics?.totalTurns,
                inputSelectedTurns: generated.inputDiagnostics?.selectedTurns,
                inputOmittedTurns: generated.inputDiagnostics?.omittedTurns,
                inputSelectedReasonCounts: generated.inputDiagnostics?.selectedReasonCounts,
                inputRejectedApproachTurns: generated.inputDiagnostics?.rejectedApproachTurns,
                inputSelectedRejectedApproachTurns: generated.inputDiagnostics?.selectedRejectedApproachTurns,
                summarySectionChars: generated.summaryDiagnostics?.sectionChars,
                summaryEmptySections: generated.summaryDiagnostics?.emptySections,
                summaryDuplicateLines: generated.summaryDiagnostics?.duplicateLines,
            });
            return semantic.messages;
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            const failed = /\bDeepSeek compaction request failed \((401|402|403)\b/.exec(reason);
            if (failed) {
                const now = Date.now();
                if (this.deepSeekSummaryPausedUntil === undefined || now >= this.deepSeekSummaryPausedUntil) {
                    const until = now + DEEPSEEK_SUMMARY_BACKOFF_MS;
                    this.deepSeekSummaryPausedUntil = until;
                    this.log("chat.compaction.deepseek_summary.paused", {
                        requestId,
                        cause,
                        status: Number(failed[1]),
                        until: new Date(until).toISOString(),
                    });
                }
            }
            this.log("chat.compaction.deepseek_summary.fallback", {
                requestId,
                cause,
                durationMs: Date.now() - startedAt,
                reason,
            });
            return fallback.messages;
        }
    }

    private messageChars(messages: OpenAIChatMessage[]): number {
        let total = 0;
        for (const message of messages) {
            if (typeof message.content === "string") {
                total += message.content.length;
            }
        }
        return total;
    }

    /**
     * Best-effort diagnostics: persists a JSON snapshot of every compaction
     * (auto-compact and overflow retry) into <globalStorage>/compactions/ so
     * the summary quality and the retained tail can be inspected afterwards.
     * Rotation keeps only the newest 20 snapshots. Never throws.
     */
    private async saveCompactionSnapshot(input: {
        requestId: string;
        cause: string;
        targetTokens: number;
        before: { messageCount: number; tokenEstimate: number; chars: number };
        after: { messageCount: number; tokenEstimate: number; chars: number };
        messages: OpenAIChatMessage[];
    }): Promise<void> {
        try {
            if (!this.storagePath) {
                return;
            }
            const dir = path.join(this.storagePath, "compactions");
            await fs.promises.mkdir(dir, { recursive: true });
            const summary = input.messages.find(
                message => typeof message.content === "string" && message.content.includes("Conversation summary")
            );
            const tail = input.messages.slice(-2).map(message => ({
                role: message.role,
                sample: typeof message.content === "string"
                    ? message.content.slice(0, 300)
                    : "(non-string content)",
            }));
            const truncatedToolResults = input.messages.filter(
                message =>
                    typeof message.content === "string"
                    && message.content.includes("[tool result truncated during compaction")
            ).length;
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            const fileName = `compaction-${stamp}-${input.requestId.slice(0, 8)}.json`;
            await fs.promises.writeFile(
                path.join(dir, fileName),
                JSON.stringify(
                    {
                        ts: new Date().toISOString(),
                        requestId: input.requestId,
                        cause: input.cause,
                        targetTokens: input.targetTokens,
                        before: input.before,
                        after: input.after,
                        keptMessageCount: input.after.messageCount,
                        truncatedToolResults,
                        summarySample: typeof summary?.content === "string"
                            ? summary.content.slice(0, 400)
                            : undefined,
                        tail,
                    },
                    null,
                    2
                ),
                "utf8"
            );
            // Rotation: keep only the newest 20 snapshots.
            const entries = await fs.promises.readdir(dir, { withFileTypes: true });
            const files = entries
                .filter(entry => entry.isFile() && entry.name.startsWith("compaction-") && entry.name.endsWith(".json"))
                .map(entry => entry.name)
                .sort();
            while (files.length > 20) {
                const oldest = files.shift();
                if (oldest) {
                    await fs.promises.unlink(path.join(dir, oldest)).catch(() => undefined);
                }
            }
        } catch {
            // Snapshot persistence is best-effort diagnostics; never fail a chat.
        }
    }

    private isContextOverflowError(status: number, text: string): boolean {
        if (status !== 400 && status !== 413) {
            return false;
        }

        const lower = (text || "").toLowerCase();
        return (
            lower.includes("context") ||
            lower.includes("token") ||
            lower.includes("too long") ||
            lower.includes("exceed")
        );
    }

    private async sendChatCompletion(
        serverUrl: string,
        headers: Record<string, string>,
        requestBody: Record<string, unknown>,
        timeoutMs: number,
        token: CancellationToken
    ): Promise<Response> {
        return this.httpTransport.postChatCompletion(serverUrl, headers, requestBody, timeoutMs, token);
    }

    private chatRequestQueue(laneKey: string, maxActive: number): SerialRequestQueue {
        let queue = this.chatRequestQueues.get(laneKey);
        if (!queue) {
            queue = new SerialRequestQueue(event => {
                const { type, ...data } = event;
                this.log(`chat.queue.${type}`, data);
            }, { maxActive, lane: laneKey });
            this.chatRequestQueues.set(laneKey, queue);
        }
        return queue;
    }

    private acquireChatRequestSlot(
        requestId: string,
        queueTimeoutMs: number,
        token: CancellationToken,
        lane?: { key: string; maxActive: number }
    ): Promise<ChatRequestSlotLease> {
        return this.chatRequestQueue(lane?.key ?? "local", lane?.maxActive ?? 1).acquire(
            requestId,
            queueTimeoutMs,
            token,
            () => new vscode.CancellationError()
        );
    }

    private async captureRawStream(
        stream: ReadableStream<Uint8Array>,
        requestId: string,
        token: CancellationToken,
        stopToken?: CancellationToken
    ): Promise<void> {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        let chunkIndex = 0;
        const maxLoggedStreamChunkChars = this.getMaxLoggedStreamChunkChars();
        let userCancellationSubscription: vscode.Disposable | undefined;
        let stopSubscription: vscode.Disposable | undefined;
        const cancellationSignal = new Promise<"cancelled">(resolve => {
            userCancellationSubscription = token.onCancellationRequested(() => resolve("cancelled"));
            stopSubscription = stopToken?.onCancellationRequested(() => resolve("cancelled"));
            if (token.isCancellationRequested || stopToken?.isCancellationRequested) {
                resolve("cancelled");
            }
        });

        try {
            while (!token.isCancellationRequested && !stopToken?.isCancellationRequested) {
                const outcome = await Promise.race([
                    reader.read().then(result => ({ type: "read" as const, result })),
                    cancellationSignal.then(() => ({ type: "cancelled" as const })),
                ]);
                if (outcome.type === "cancelled") {
                    await reader.cancel("Raw stream capture stopped").catch(() => undefined);
                    break;
                }
                const { done, value } = outcome.result;
                if (done) {
                    break;
                }
                const text = decoder.decode(value, { stream: true });
                const truncated = maxLoggedStreamChunkChars > 0 && text.length > maxLoggedStreamChunkChars;
                this.log("chat.stream.chunk", {
                    requestId,
                    chunkIndex,
                    byteLength: value.byteLength,
                    textLength: text.length,
                    truncated,
                    text: maxLoggedStreamChunkChars > 0
                        ? text.slice(0, maxLoggedStreamChunkChars)
                        : undefined,
                });
                chunkIndex += 1;
            }

            const tail = decoder.decode();
            if (tail) {
                const truncated = maxLoggedStreamChunkChars > 0 && tail.length > maxLoggedStreamChunkChars;
                this.log("chat.stream.chunk", {
                    requestId,
                    chunkIndex,
                    byteLength: 0,
                    textLength: tail.length,
                    truncated,
                    text: maxLoggedStreamChunkChars > 0
                        ? tail.slice(0, maxLoggedStreamChunkChars)
                        : undefined,
                    tail: true,
                });
            }

            this.log("chat.stream.end", {
                requestId,
                chunkCount: chunkIndex,
                cancelled: token.isCancellationRequested || stopToken?.isCancellationRequested === true,
            });
        } catch (error) {
            this.logError("chat.stream.capture_failed", error, { requestId, chunkIndex });
        } finally {
            userCancellationSubscription?.dispose();
            stopSubscription?.dispose();
            reader.releaseLock();
        }
    }

    private isCacheStillValid(
        cached: { serverUrl: string; apiKeyPresent: boolean },
        serverUrl: string,
        apiKeyPresent: boolean
    ): boolean {
        return cached.serverUrl === serverUrl && cached.apiKeyPresent === apiKeyPresent;
    }

    private getFreshCachedModels(source: ChatModelSource, apiKeyPresent: boolean, ttlMs: number): LlamaCppModelInfo[] | undefined {
        void apiKeyPresent;
        return this.modelListCache.peek(this.getCatalogCacheKey(source), ttlMs);
    }

    private getAnyCachedModels(source: ChatModelSource, apiKeyPresent: boolean): LlamaCppModelInfo[] | undefined {
        void apiKeyPresent;
        return this.modelListCache.peek(this.getCatalogCacheKey(source));
    }

    private getFreshCachedRuntimeContextLength(
        source: ChatModelSource,
        apiKeyPresent: boolean,
        ttlMs: number
    ): number | undefined {
        const cached = this.runtimeContextCache.get(this.getSourceCacheKey(source.key, source.serverUrl, apiKeyPresent));
        if (ttlMs <= 0 || !cached || !this.isCacheStillValid(cached, source.serverUrl, apiKeyPresent)) {
            return undefined;
        }

        if (Date.now() - cached.fetchedAt > ttlMs) {
            return undefined;
        }

        return cached.contextLength;
    }

    private cacheRuntimeContextLength(source: ChatModelSource, apiKeyPresent: boolean, contextLength: number): void {
        this.runtimeContextCache.set(this.getSourceCacheKey(source.key, source.serverUrl, apiKeyPresent), {
            serverUrl: source.serverUrl,
            apiKeyPresent,
            fetchedAt: Date.now(),
            contextLength: this.clampInt(contextLength, 4096, MAX_CONTEXT_LENGTH, DEFAULT_CONTEXT_LENGTH),
        });
    }

    private async fetchRuntimeContextLength(source: ChatModelSource, apiKey?: string): Promise<number | undefined> {
        const serverUrl = source.serverUrl;
        if (source.protocol !== "llamacpp" || !this.shouldProbeRuntimeSlots(serverUrl)) {
            this.log("models.runtime_context.slots_skipped", {
                endpoint: `${serverUrl}/slots`,
                reason: "provider_not_llamacpp",
            });
            return undefined;
        }

        const headers: Record<string, string> = {
            "User-Agent": this.userAgent,
        };
        if (apiKey) {
            headers["Authorization"] = `Bearer ${apiKey}`;
        }

        try {
            const response = await this.fetchWithTimeout(
                `${serverUrl}/slots`,
                {
                method: "GET",
                headers,
                },
                this.getModelDiscoveryTimeoutMs()
            );
            if (this.isLocalServerSource(source)) {
                // Any HTTP answer means the server is up, even when it has no usable /slots.
                this.localProbeBackoff.succeeded();
            }
            this.failureLog.clear(`runtime_context:${serverUrl}`);

            if (!response.ok) {
                this.log("models.runtime_context.slots_unavailable", {
                    endpoint: `${serverUrl}/slots`,
                    status: response.status,
                    statusText: response.statusText,
                });
                return undefined;
            }

            const body = (await response.json()) as unknown;
            const slotCandidates: number[] = [];

            if (Array.isArray(body)) {
                for (const slot of body) {
                    if (!slot || typeof slot !== "object") {
                        continue;
                    }
                    const slotObj = slot as Record<string, unknown>;
                    const direct = this.parsePositiveInt(slotObj["n_ctx"]);
                    if (direct !== undefined) {
                        slotCandidates.push(direct);
                    }
                    const params = slotObj["params"];
                    if (params && typeof params === "object") {
                        const nested = this.parsePositiveInt((params as Record<string, unknown>)["n_ctx"]);
                        if (nested !== undefined) {
                            slotCandidates.push(nested);
                        }
                    }
                }
            } else if (body && typeof body === "object") {
                const obj = body as Record<string, unknown>;
                const direct = this.parsePositiveInt(obj["n_ctx"]);
                if (direct !== undefined) {
                    slotCandidates.push(direct);
                }
            }

            if (slotCandidates.length === 0) {
                return undefined;
            }

            const runtimeContextLength = this.clampInt(
                Math.max(...slotCandidates),
                4096,
                MAX_CONTEXT_LENGTH,
                DEFAULT_CONTEXT_LENGTH
            );
            this.log("models.runtime_context.detected", {
                source: "slots",
                contextLength: runtimeContextLength,
            });
            return runtimeContextLength;
        } catch (error) {
            if (this.isLocalServerSource(source)) {
                // No answer at all: the local server is off, so /slots backs off with the catalog.
                this.localProbeBackoff.failed();
            }
            this.logRepeatedFailure(`runtime_context:${serverUrl}`, "models.runtime_context.failed", error, {
                endpoint: `${serverUrl}/slots`,
            });
            return undefined;
        }
    }

    private async getRuntimeContextLengthWithCache(
        source: ChatModelSource,
        apiKey: string | undefined,
        apiKeyPresent: boolean,
        ttlMs: number,
        probeDespiteBackoff = false
    ): Promise<number | undefined> {
        const cached = this.getFreshCachedRuntimeContextLength(source, apiKeyPresent, ttlMs);
        if (cached !== undefined) {
            return cached;
        }
        if (!probeDespiteBackoff && this.isLocalServerSource(source) && !this.localProbeBackoff.canProbe()) {
            // The local server is off: background catalog polling and /slots share one pause.
            return undefined;
        }
        const missKey = this.getSourceCacheKey(source.key, source.serverUrl, apiKeyPresent);
        const missedAt = this.runtimeContextMisses.get(missKey);
        if (missedAt !== undefined && Date.now() - missedAt < RUNTIME_CONTEXT_MISS_RETRY_MS) {
            return undefined;
        }

        const runtimeContextLength = await this.fetchRuntimeContextLength(source, apiKey);
        if (runtimeContextLength !== undefined) {
            this.runtimeContextMisses.delete(missKey);
            this.cacheRuntimeContextLength(source, apiKeyPresent, runtimeContextLength);
        } else {
            this.runtimeContextMisses.set(missKey, Date.now());
        }
        return runtimeContextLength;
    }

    /**
     * The dedicated `local` source, or the `primary` source when it points at
     * `llamacpp.localServerUrl`. With the default settings both URLs are
     * `http://localhost:8000` and the created sources deduplicate to `primary`,
     * so the backoff must cover that name too.
     */
    private isLocalServerSource(source: ChatModelSource): boolean {
        if (source.key === "local") {
            return true;
        }
        const cfg = this.getConfig();
        if (cfg.get<boolean>("enableLocalServer", true) === false) {
            return false;
        }
        return this.normalizeServerUrl(source.serverUrl) === this.getConfiguredLocalServerUrl();
    }

    private isSourceRetryDeferred(source: ChatModelSource): boolean {
        if (this.isLocalServerSource(source)) {
            return !this.localProbeBackoff.canProbe();
        }
        const entry = this.unreachableSources.get(this.getCatalogCacheKey(source));
        return entry !== undefined && Date.now() < entry.retryAt;
    }

    private recordSourceFailure(source: ChatModelSource): void {
        if (this.isLocalServerSource(source)) {
            this.localProbeBackoff.failed();
            return;
        }
        const cacheKey = this.getCatalogCacheKey(source);
        const previous = this.unreachableSources.get(cacheKey);
        if (previous && Date.now() < previous.retryAt) {
            // Concurrent callers of one failed load count as one failure.
            return;
        }
        const delayMs = previous
            ? Math.min(previous.delayMs * 2, UNREACHABLE_SOURCE_MAX_RETRY_MS)
            : UNREACHABLE_SOURCE_RETRY_MS;
        this.unreachableSources.set(cacheKey, { retryAt: Date.now() + delayMs, delayMs });
    }

    private recordSourceSuccess(source: ChatModelSource): void {
        this.unreachableSources.delete(this.getCatalogCacheKey(source));
        if (this.isLocalServerSource(source)) {
            this.localProbeBackoff.succeeded();
        }
    }

    private async fetchModelsWithInflightCache(
        source: ChatModelSource,
        apiKey: string | undefined,
        apiKeyPresent: boolean
    ): Promise<LlamaCppModelInfo[]> {
        void apiKeyPresent;
        const cacheKey = this.getCatalogCacheKey(source);
        if (this.isSourceRetryDeferred(source)) {
            throw new SourceRetryDeferredError(`${source.label} was unreachable; the next attempt is deferred.`);
        }
        let models: LlamaCppModelInfo[] | undefined;
        try {
            models = await this.modelListCache.get(cacheKey, () => this.fetchModels(source.serverUrl, apiKey), { ttlMs: 0 });
        } catch (error) {
            if (!(error instanceof vscode.CancellationError)) {
                this.recordSourceFailure(source);
            }
            throw error;
        }
        if (!models) { throw new vscode.CancellationError(); }
        this.recordSourceSuccess(source);
        return models;
    }

    private async getModelSources(): Promise<ChatModelSource[]> {
        const cfg = this.getConfig();
        const configuredServerUrl = await this.getServerUrl();
        const apiKey = await this.getPrimaryApiKeyForServerUrl(configuredServerUrl);
        const deepSeekApiKey = await this.getDeepSeekApiKey();
        const configuredApiSources = await this.getApiModelSources?.() ?? [];
        const nodividinSource = this.nodividin?.source();
        const apiSources = nodividinSource ? [...configuredApiSources, nodividinSource] : configuredApiSources;
        return createModelSources({
            primaryServerUrl: configuredServerUrl,
            primaryApiKey: apiKey,
            deepSeekApiKey,
            localEnabled: cfg.get<boolean>("enableLocalServer", true) !== false,
            localServerUrl: this.getConfiguredLocalServerUrl(),
            localContextLength: this.getConfiguredLocalContextLength(),
            deepSeekEnabled: cfg.get<boolean>("enableDeepSeek", true) !== false,
            deepSeekContextLength: this.getConfiguredDeepSeekContextLength(),
            apiSources,
        });
    }

    private async resolveSourceForModel(model: LanguageModelChatInformation): Promise<{
        source: ChatModelSource;
        modelId: string;
    }> {
        const parsed = parseProviderModelId(model.id);
        const sources = await this.getModelSources();
        const source = parsed.sourceKey
            ? sources.find(candidate => candidate.key === parsed.sourceKey)
            : undefined;

        if (source) {
            return { source, modelId: parsed.modelId };
        }
		if (parsed.sourceKey?.startsWith("api-")) { throw new Error("This API profile is disabled or removed. Select a model from an enabled profile."); }
        // A nodividin model needs its sign-in; it never falls back to the primary server.
        if (parsed.sourceKey === NODIVIDIN_SOURCE_KEY) { throw new NodividinSignedOutError(); }

        const legacyServerUrl = await this.getServerUrl();
        return {
            source: {
                key: this.isDeepSeekServer(legacyServerUrl) ? "deepseek" : "primary",
                label: this.isDeepSeekServer(legacyServerUrl) ? "DeepSeek" : "Primary",
                serverUrl: legacyServerUrl,
                apiKey: this.isDeepSeekServer(legacyServerUrl)
                    ? await this.getDeepSeekApiKey()
                    : await this.getPrimaryApiKeyForServerUrl(legacyServerUrl),
                familyOverride: this.isDeepSeekServer(legacyServerUrl) ? "deepseek" : undefined,
                contextLengthOverride: this.isDeepSeekServer(legacyServerUrl)
                    ? this.getConfiguredDeepSeekContextLength()
                    : undefined,
                protocol: this.isDeepSeekServer(legacyServerUrl) ? "deepseek" : "llamacpp",
            },
            modelId: parsed.modelId,
        };
    }

    private mapModelInfo(
        model: LlamaCppModelInfo,
        source: ChatModelSource,
        runtimeContextLength?: number
    ): LanguageModelChatInformation {
        const contextLength = this.resolveModelContextLength(model, runtimeContextLength, source);
        const family = this.resolveModelFamily(model.id, source.familyOverride);
        const configuredOutputCap = this.getConfiguredMaxOutputTokens();
        const maxOutputTokens = Math.min(
            this.resolveAdvertisedMaxOutputTokens(family, contextLength, configuredOutputCap),
            model.maxOutputTokens ?? Number.MAX_SAFE_INTEGER
        );
        const maxTools = this.clampInt(this.getConfig().get("maxToolsPerRequest", 128), 0, 128, 128);

        // DeepSeek's /models endpoint returns only {id, object, owned_by}, so
        // vision must be derived from the model id. The Flash family accepts
        // image_url blocks; Pro, chat, and reasoner do not. Verified 2026-09-15
        // against https://api-docs.deepseek.com/quick_start/pricing and
        // https://api-docs.deepseek.com/guides/vision (JPEG/PNG/GIF/WebP,
        // base64 data URLs or public URLs). Non-vision DeepSeek models still
        // reject image blocks with 400, so the flag stays generic.
        const archMeta = model.meta as Record<string, unknown> | undefined;
        const inputModalities = (archMeta?.architecture as Record<string, unknown> | undefined)
            ?.input_modalities as string[] | undefined;
        const metaModalities = archMeta?.modalities as Record<string, unknown> | undefined;
        const metaCapabilities = Array.isArray(archMeta?.capabilities)
            ? archMeta.capabilities.filter((value): value is string => typeof value === "string")
            : [];
        const capabilities = [...(model.capabilities ?? []), ...metaCapabilities]
            .map(value => value.toLowerCase());
        const imageInput =
            model.modalities?.vision === true ||
            metaModalities?.vision === true ||
            (Array.isArray(inputModalities) && inputModalities.includes("image")) ||
            capabilities.includes("vision") ||
            capabilities.includes("multimodal") ||
            (family === "deepseek" && isDeepSeekVisionModel(model.id));

        const info = modelInformation({
            id: encodeProviderModelId(source.key, model.id),
            name: `${model.displayName ?? model.id} (${source.label})`,
            tooltip: `Model: ${model.id}\nSource: ${source.label}\nServer: ${source.serverUrl}\nContext: ${contextLength} tokens`,
            detail: `${source.label} / ${family} / ctx ${contextLength}`,
            family,
            version: "1.0.0",
            contextWindowTokens: contextLength,
            outputTokens: maxOutputTokens,
            contextOrigin: runtimeContextLength !== undefined ? "observed" : this.getServerReportedModelContextLength(model) === undefined ? "fallback" : "reported",
            capabilities: {
                toolCalling: maxTools > 0,
                imageInput,
            },
        });

        // Some model pickers (for example Copilot's BYOK picker pipeline) check these non-typed flags.
        info.isUserSelectable = true;
        info.multiplierNumeric = 0;
        info.model_picker_enabled = true;
        info.configurationSchema = createReasoningConfigurationSchema(family);

        return info;
    }

    /**
     * Provides information about available Llama.cpp models.
     * Fetches model list from the configured server and returns model information.
     *
     * @param options - Options for the request, including error suppression.
     * @param token - Cancellation token to abort the operation.
     * @returns Promise resolving to an array of available models.
     */
    async provideLanguageModelChatInformation(
        options: { silent: boolean },
        token: CancellationToken
    ): Promise<LanguageModelChatInformation[]> {
        const sources = await this.getModelSources();
        const modelListCacheTtlMs = this.getModelListCacheTtlMs();
        const allEntries: LanguageModelChatInformation[] = [];

        await Promise.all(sources.map(async source => this.sourceRouter.discover(source, {
            token, version: this.userAgent, recordMaximum: this.onApiContextMaximum,
            report: entries => { allEntries.push(...entries); },
        }, async () => {
            const apiKeyPresent = Boolean(source.apiKey);
            const runtimeContextLength = await this.getRuntimeContextLengthWithCache(
                source,
                source.apiKey,
                apiKeyPresent,
                modelListCacheTtlMs
            );

            const cachedModels = this.getFreshCachedModels(source, apiKeyPresent, modelListCacheTtlMs);
            if (cachedModels) {
                this.publishApiContextMaximum(cachedModels, source, runtimeContextLength);
                const entries = cachedModels.map(model => this.mapModelInfo(model, source, runtimeContextLength));
                allEntries.push(...entries);
                this.log("models.request.cache_hit", {
                    source: source.key,
                    serverUrl: source.serverUrl,
                    count: entries.length,
                    modelListCacheTtlMs,
                    runtimeContextLength,
                    models: entries.map(model => ({
                        id: model.id,
                        family: model.family,
                        maxInputTokens: model.maxInputTokens,
                        maxOutputTokens: model.maxOutputTokens,
                    })),
                });
                return;
            }

            const retryDeferred = this.isSourceRetryDeferred(source);
            if (!retryDeferred) {
                this.log("models.request.start", {
                    source: source.key,
                    serverUrl: source.serverUrl,
                    hasApiKey: apiKeyPresent,
                    silent: options.silent,
                    cancelled: token.isCancellationRequested,
                    modelListCacheTtlMs,
                });
            }

            try {
                const models = await this.fetchModelsWithInflightCache(source, source.apiKey, apiKeyPresent);
                this.publishApiContextMaximum(models, source, runtimeContextLength);
                const entries = models.map(model => this.mapModelInfo(model, source, runtimeContextLength));
                allEntries.push(...entries);
                this.failureLog.clear(`models_request:${source.key}`);
                this.log("models.request.success", {
                    source: source.key,
                    serverUrl: source.serverUrl,
                    count: models.length,
                    runtimeContextLength,
                    models: entries.map(model => ({
                        id: model.id,
                        family: model.family,
                        maxInputTokens: model.maxInputTokens,
                        maxOutputTokens: model.maxOutputTokens,
                        capabilities: model.capabilities,
                    })),
                });
            } catch (err) {
                // A new or changed failure; its repeats on the next polls stay out of the log and the console.
                const logged = !(err instanceof SourceRetryDeferredError) && this.logRepeatedFailure(
                    `models_request:${source.key}`,
                    "models.request.failed",
                    err,
                    { source: source.key, serverUrl: source.serverUrl, silent: options.silent }
                );
                const staleModels = this.getAnyCachedModels(source, apiKeyPresent);
                if (staleModels) {
                    this.publishApiContextMaximum(staleModels, source, runtimeContextLength);
                    const entries = staleModels.map(model => this.mapModelInfo(model, source, runtimeContextLength));
                    allEntries.push(...entries);
                    if (!retryDeferred) {
                        this.log("models.request.stale_cache_fallback", {
                            source: source.key,
                            serverUrl: source.serverUrl,
                            count: entries.length,
                        });
                    }
                    return;
                }
                if (!options.silent && !retryDeferred && logged) {
                    console.error(`[Llama.cpp Provider] Failed to fetch models from ${source.label}`, err);
                }
            }
        }).catch(error => { this.logError("models.source.fetch_error", error, { source: source.key }); })));

        const sortedEntries = allEntries.sort((a, b) => a.name.localeCompare(b.name));
        // Attribute every discovered model to the profile it came from: a Cursor
        // or gateway model is billed per use and must not be advertised as local.
        const sourceByKey = new Map(sources.map(source => [source.key, source] as const));
        const classifiedEntries = sortedEntries.map(entry => {
            const parsed = parseProviderModelId(entry.id);
            const source = parsed.sourceKey ? sourceByKey.get(parsed.sourceKey) : undefined;
            const provider: "local" | "deepseek" | "api" = source
                ? subagentProviderForSource(source)
                : parsed.modelId.toLowerCase().includes("deepseek")
                    ? "deepseek"
                    : "local";
            return { entry, parsed, provider, source };
        });
        const localProfiles = classifiedEntries
            .filter(({ provider }) => provider === "local")
            .map(({ entry, parsed }) => ({
                id: entry.id,
                label: entry.name,
                provider: "local" as const,
                availability: "available" as const,
                availabilityReason: "Model was discovered from the configured local endpoint",
                availabilityCheckedAt: Date.now(),
                useWhen: parsed.modelId.toLowerCase().includes("qwen")
                    ? "Prefer for narrow, inexpensive, independently verifiable tasks"
                    : "Use for focused local work when subscription budget should be preserved",
            }));
        const deepSeekProfiles = classifiedEntries
            .filter(({ provider }) => provider === "deepseek")
            .map(({ entry }) => ({
                id: entry.id,
                label: entry.name,
                provider: "deepseek" as const,
                defaultEffort: "high",
                availability: "available" as const,
                availabilityReason: "Model was discovered from the configured DeepSeek endpoint",
                availabilityCheckedAt: Date.now(),
                useWhen: entry.id.toLowerCase().includes("v4")
                    ? "Preferred DeepSeek V4 Pro profile for focused complex tasks"
                    : "Use for focused complex tasks that need more reasoning than Qwen",
            }));
        const apiProfiles = classifiedEntries
            .filter(({ provider }) => provider === "api")
            .map(({ entry, source }) => {
                if (source?.key === NODIVIDIN_SOURCE_KEY) {
                    return {
                        id: entry.id,
                        label: entry.name,
                        provider: "api" as const,
                        availability: "available" as const,
                        availabilityReason: "The shared nodividin model is running",
                        availabilityCheckedAt: Date.now(),
                        // Shared with other people, one request per window: off the list until the user adds it.
                        defaultEnabled: false,
                        useWhen: "Shared nodividin model (no charge per call, one request at a time, shared with other users); use only when the user names it",
                    };
                }
                if (!source || !isOpenCodeGoBase(source.serverUrl)) {
                    return {
                        id: entry.id,
                        label: entry.name,
                        provider: "api" as const,
                        availability: "available" as const,
                        availabilityReason: "Model was discovered from a configured API profile",
                        availabilityCheckedAt: Date.now(),
                        // Billed per call: off the subagent list until the user adds it on the Subagents page.
                        defaultEnabled: false,
                        useWhen: "Paid API model, billed per use; use only when the user names it or no cheaper tier fits",
                    };
                }
                // OpenCode Go is a flat subscription: no charge per call while its windows have room.
                const limit = this.openCodeLimit();
                return {
                    id: entry.id,
                    label: entry.name,
                    provider: "api" as const,
                    defaultEffort: "high",
                    availability: limit ? "unavailable" as const : "available" as const,
                    availabilityReason: limit
                        ? `OpenCode Go ${limit.window ?? ""} limit is used up`.replace(/\s+/g, " ")
                        : "Model was discovered from the OpenCode Go profile",
                    availabilityCheckedAt: Date.now(),
                    ...(limit?.resetAt ? { unavailableUntil: limit.resetAt.toISOString() } : {}),
                    useWhen: "Included in the OpenCode Go subscription (5-hour and weekly limits, no charge per call): use for focused steps such as edits in a few files, code searches, routine checks and test runs",
                };
            });
        setSubagentModelProfiles("local", localProfiles);
        setSubagentModelProfiles("deepseek", deepSeekProfiles);
        setSubagentModelProfiles("api", apiProfiles);
        return sortedEntries;
    }

    override async provideTokenCount(
        model: LanguageModelChatInformation,
        text: string | LanguageModelChatRequestMessage,
        token: CancellationToken
    ): Promise<number> {
        const startedAt = Date.now();
        try {
            return await this.sourceRouter.countTokens(model, () => super.provideTokenCount(model, text, token));
        } finally {
            this.tokenCountCalls += 1;
            this.tokenCountMs += Date.now() - startedAt;
            this.tokenCountChars += typeof text === "string" ? text.length : 0;
        }
    }

    /**
     * Provides a chat response from the Llama.cpp model.
     * Sends a chat completion request to the server and processes the streaming response.
     *
     * @param model - Information about the selected model.
     * @param messages - Array of chat messages for the conversation.
     * @param options - Options for the response generation.
     * @param progress - Progress callback to report response parts.
     * @param token - Cancellation token to abort the operation.
     * @returns Promise that resolves when the response is complete.
     */
    async provideLanguageModelChatResponse(
        model: LanguageModelChatInformation,
        messages: readonly LanguageModelChatMessage[],
        options: ProvideLanguageModelChatResponseOptions,
        progress: Progress<LanguageModelResponsePart>,
        token: CancellationToken
    ): Promise<void> {
        // One provider serves the chat and parallel subagents at once; each request needs its own stream state.
        return this.runWithResponseContext(async () => {
            const { source, modelId: requestModelId } = await this.resolveSourceForModel(model);
            return this.sourceRouter.respond(source, { modelId: requestModelId, model, messages, options, progress, token },
                () => this.respondHttp(source, requestModelId, model, messages, options, progress, token));
        });
    }

    private async respondHttp(source: ChatModelSource, requestModelId: string, model: LanguageModelChatInformation,
        messages: readonly LanguageModelChatMessage[], options: ProvideLanguageModelChatResponseOptions,
        progress: Progress<LanguageModelResponsePart>, token: CancellationToken): Promise<void> {
        const serverUrl = source.serverUrl;
        const apiKey = source.apiKey;
        const apiKeyPresent = Boolean(apiKey);
        const cfg = this.getConfig();
        const requestId = randomUUID();
        const turnStartedAt = Date.now();
        const resolvedFamily = this.resolveModelFamily(requestModelId, source.familyOverride);
        // Reasoning must be looked up and stored per conversation so a parallel chat
        // cannot evict entries that this conversation's cached prefix depends on.
        const conversationScope = this.cachePrefixScope(requestModelId, options);
        this.touchEphemeralScope(conversationScope);
        // The chat compacted or cleaned its history: a snapshot of the old one must not be chained onto it.
        if (conversationScope && isHistoryReset(options.modelOptions as Record<string, unknown> | undefined)
            && this.getConversationMessageSnapshot(conversationScope)) {
            this.deleteConversationMessageSnapshot(conversationScope);
            this.log("chat.messages.snapshot_reset", { requestId, reason: "history_reset" });
        }
        const manualCompactionRequested = this.consumeManualCompaction(
            (options.modelOptions as Record<string, unknown> | undefined)?._conversationId,
            messages
        );
        // Subagent runs keep their reasoning in the shared bucket, keyed by unique
        // call ids, so a run never evicts a chat's persisted reasoning scope.
        this.setReasoningScope(this.isEphemeralScope(conversationScope) ? undefined : conversationScope);
        const isFirstRequestForScope = conversationScope !== undefined
            ? !this.scopesSeenSinceStartup.has(conversationScope)
            : false;
        if (conversationScope) {
            this.scopesSeenSinceStartup.add(conversationScope);
        }
        // Large chats hand the provider hundreds of messages per request. The gap
        // since this conversation's last completed response measures how much
        // time VS Code (chat view rendering + request plumbing) adds between
        // model steps — the usual suspect behind "each step gets slower".
        const lastResponseEndedAt = conversationScope
            ? this.lastResponseEndedAtByScope.get(conversationScope)
            : undefined;
        let gapSinceLastResponseMs: number | undefined;
        const isToolRound = messages.length > 0
            && messages[messages.length - 1].content.some(
                part => part instanceof vscode.LanguageModelToolResultPart
            );
        if (lastResponseEndedAt !== undefined) {
            gapSinceLastResponseMs = Date.now() - lastResponseEndedAt;
            this.log("chat.request.arrived", {
                requestId,
                messageCount: messages.length,
                gapSinceLastResponseMs,
                gapKind: isToolRound ? "tool" : "user",
                toolResultRound: isToolRound,
                hostTokenCounting: {
                    calls: this.tokenCountCalls,
                    busyMs: this.tokenCountMs,
                    chars: this.tokenCountChars,
                },
            });
        }
        const hostTokenCountCalls = this.tokenCountCalls;
        this.tokenCountCalls = 0;
        this.tokenCountMs = 0;
        this.tokenCountChars = 0;
        // Shape of the incoming conversation — which roles, how much text and how
        // many tool calls. A "history" cap can silently stop working when the chat
        // starts feeding the prompt from a different source, and this log makes
        // that visible without a profiler.
        const shape = this.describeMessageShape(messages);
        this.log("chat.request.shape", { requestId, ...shape });
        const imageInputSupported = model.capabilities?.imageInput === true;
        const toolHistory = prepareHttpToolHistory(messages);
        if (toolHistory.interruptedCalls || toolHistory.detachedResults) {
            this.log("chat.request.tool_history_normalized", {
                requestId, interruptedCalls: toolHistory.interruptedCalls, detachedResults: toolHistory.detachedResults,
            });
        }
        const processedMessages = imageInputSupported
            ? toolHistory.messages
            : this.saveUserImagesToTemp(toolHistory.messages, requestId);

        validateRequest(processedMessages);
        const inspectionMessages = convertMessages(processedMessages, {
            toolResultMode: "user",
            supportsImageInput: imageInputSupported,
        });
        // Loop detection needs the assistant tool_calls. The "user" inspection
        // conversion strips them (stripAllToolCalls), so convert a separate
        // copy in "tool" mode — this matches what the server actually sees.
        const loopInspectionMessages = convertMessages(processedMessages, {
            toolResultMode: "tool",
            supportsImageInput: imageInputSupported,
        });

        let firstOutputAt: number | undefined;
        let emittedParts = 0;
        let outputChars = 0;
        let thinkingChars = 0;
        let emittedToolCallParts = 0;

        const runtimeContextLength = await this.getRuntimeContextLengthWithCache(
            source,
            apiKey,
            apiKeyPresent,
            this.getModelListCacheTtlMs(),
            true
        );
        const contextLength = this.resolveRuntimeContextLengthForRequest(model, runtimeContextLength, source);
        const contextUtil = this.clampNumber(cfg.get("contextUtilization", 0.94), 0.5, 0.95, 0.94);
        const hardContextUtil = this.clampNumber(cfg.get("hardContextUtilization", 0.72), 0.4, 0.9, 0.72);
        const keepLastTurns = this.clampInt(cfg.get("compactKeepLastTurns", 12), 2, 64, 12);
        const compactMaxReasoningChars = this.clampInt(
            cfg.get("compactMaxReasoningChars", 24_000),
            0,
            200_000,
            24_000
        );
        const maxOutputCap = this.getConfiguredMaxOutputTokens();
        const minReplyReserve = this.clampInt(cfg.get("minReplyReserveTokens", 1536), 256, 32768, 1536);
        const replyReservePercent = this.clampNumber(cfg.get("replyReservePercent", 0.07), 0.03, 0.25, 0.07);
        const maxTools = this.clampInt(cfg.get("maxToolsPerRequest", 128), 0, 128, 128);
        const requestTimeoutMs = this.clampInt(cfg.get("requestTimeoutMs", 1200000), 10000, 1200000, 1200000);
        const requestQueueTimeoutMs = this.getRequestQueueTimeoutMs();
        const transientRetryMaxAttempts = this.clampInt(cfg.get("transientRetryMaxAttempts", 2), 0, 3, 2);
        const transientRetryBaseDelayMs = this.clampInt(cfg.get("transientRetryBaseDelayMs", 500), 100, 10000, 500);
        const cacheWriteGraceMs = this.clampInt(
            cfg.get("deepSeekCacheWriteGraceMs", 60_000),
            0,
            600_000,
            60_000
        );
        const cachePrompt = this.getCachePromptEnabled();
        const maxToolResultChars = this.getMaxToolResultChars();
        const compactMaxToolResultChars = this.clampInt(
            cfg.get("compactMaxToolResultChars", 8000),
            1000,
            Math.max(1000, maxToolResultChars),
            8000
        );
        const autoCompact = cfg.get<boolean>("autoCompact", false) !== false;
            const compactionTargetRatio = normalizeCompactionTargetRatio(
                cfg.get("compactionTargetRatio", DEFAULT_COMPACTION_TARGET_RATIO)
            );
        const deepSeekCompactionSummary = cfg.get<boolean>("deepSeekCompactionSummary", false) === true;
        const accurateTokenCounting = cfg.get<boolean>("accurateTokenCounting", true) !== false;
        const tokenizerTimeoutMs = this.clampInt(cfg.get("tokenizerTimeoutMs", 10000), 1000, 30000, 10000);
        const retryOnOverflow = cfg.get<boolean>("retryOnContextOverflow", true) !== false;
        const emptyResponseAutoRetry = cfg.get<boolean>("emptyResponseAutoRetry", true) !== false;
        const emptyResponseAutoRetryMaxAttempts = this.clampInt(
            cfg.get("emptyResponseAutoRetryMaxAttempts", 1),
            0,
            3,
            1
        );
        const toolCallOnlyAutoretry = cfg.get<boolean>("toolCallOnlyAutoretry", true) !== false;
        const toolCallOnlyAutoretryThreshold = this.clampInt(
            cfg.get("toolCallOnlyAutoretryThreshold", 3),
            2,
            10,
            3
        );
        const toolCallRepairEnabled = cfg.get<boolean>("toolCallRepairEnabled", true) !== false;
        const validateToolCallSchema = cfg.get<boolean>("validateToolCallSchema", true) !== false;
        const toolCallRepairMaxAttempts = this.clampInt(cfg.get("toolCallRepairMaxAttempts", 1), 0, 2, 1);
        const toolLoopProtection = cfg.get<boolean>("toolLoopProtection", true) !== false;
        const toolLoopDetectionThreshold = this.clampInt(cfg.get("toolLoopDetectionThreshold", 3), 2, 10, 3);
        const reasoningLoopProtection = cfg.get<boolean>("reasoningLoopProtection", true) !== false;
        const reasoningLoopMinChars = this.clampInt(cfg.get("reasoningLoopMinChars", 4096), 2048, 32768, 4096);
        const reasoningLoopRetryMaxAttempts = this.clampInt(
            cfg.get("reasoningLoopRetryMaxAttempts", 1),
            0,
            2,
            1
        );
        const maxModelTurnsPerRequest = this.clampInt(cfg.get("maxModelTurnsPerRequest", 6), 2, 20, 6);
        const configuredContinuationPrompt = String(
            cfg.get(
                "emptyResponseContinuationPrompt",
                "Continue from your previous response and complete the answer. Do not repeat already completed parts."
            ) ?? ""
        ).trim();
        const emptyResponseContinuationPrompt =
            configuredContinuationPrompt.length > 0
                ? configuredContinuationPrompt
                : "Continue from your previous response and complete the answer. Do not repeat already completed parts.";
        const requestedThinkingMode = resolveRequestThinkingMode(
            cfg.get("thinkingMode", "auto"),
            options.modelOptions
        );
        const thinkingMode = requestedThinkingMode;
        const configuredReasoningBudget = this.clampInt(
            cfg.get("reasoningBudget", DEFAULT_LOCAL_REASONING_BUDGET),
            256,
            65536,
            DEFAULT_LOCAL_REASONING_BUDGET
        );
        const reasoningBudget = resolveReasoningBudget(thinkingMode, configuredReasoningBudget);
        const preserveThinking = resolvedFamily === "qwen"
            && /qwen3[._-]?6/i.test(requestModelId)
            && cfg.get<boolean>("preserveThinking", true) !== false;
        const toolResultModeConfig = this.normalizeToolResultMode(cfg.get("toolResultMode", "auto"));
        const toolCallingModeConfig = this.normalizeToolCallingMode(cfg.get("toolCallingMode", "apiDirect"));
        const apiDirectMaxTools = this.clampInt(cfg.get("apiDirectMaxTools", 100), 1, 128, 100);
        const apiDirectIncludeAllTools = cfg.get<boolean>("apiDirectIncludeAllTools", false) === true;
        const apiDirectToolTokenBudget = this.clampInt(cfg.get("apiDirectToolTokenBudget", 12000), 256, 65536, 12000);
        const knowledgeMode = normalizeKnowledgeMode(cfg.get("knowledgeMode", "adaptive"));
        const customSystemPrompt = String(cfg.get("customSystemPrompt", "") ?? "").trim().slice(0, 12000);
        const knowledgeSystemPrompt = buildKnowledgeSystemPrompt({
            mode: knowledgeMode,
            currentDate: formatLocalDate(new Date()),
            customPrompt: customSystemPrompt,
        });
        const sharedMemoryEnabled = cfg.get<boolean>("memoryEnabled", true) !== false;
        const sharedMemoryAutoInject = cfg.get<boolean>("memoryAutoInject", true) !== false;
        const sharedMemoryMaxTokens = this.clampInt(cfg.get("memoryMaxTokens", 4096), 128, 32768, 4096);

        this.log("chat.turn.start", {
            requestId,
            modelId: requestModelId,
            providerModelId: model.id,
            source: source.key,
            serverUrl,
            messageCount: messages.length,
            // How many tools VS Code actually advertised vs how many survived
            // our catalog build — answers "I see 109 tools, why only 79?".
            advertisedToolCount: Array.isArray(options.tools) ? options.tools.length : 0,
            requestedModelOptions: this.cloneForLog(options.modelOptions),
            settings: {
                contextLength,
                contextUtil,
                hardContextUtil,
                keepLastTurns,
                maxOutputCap,
                minReplyReserve,
                maxTools,
                requestTimeoutMs,
                requestQueueTimeoutMs,
                transientRetryMaxAttempts,
                transientRetryBaseDelayMs,
                cachePrompt,
                cacheWriteGraceMs,
                maxToolResultChars,
                compactMaxToolResultChars,
                runtimeContextLength,
                autoCompact,
                    compactionTargetRatio,
                deepSeekCompactionSummary,
                accurateTokenCounting,
                tokenizerTimeoutMs,
                retryOnOverflow,
                emptyResponseAutoRetry,
                emptyResponseAutoRetryMaxAttempts,
                toolCallOnlyAutoretry,
                toolCallOnlyAutoretryThreshold,
                toolCallRepairEnabled,
                validateToolCallSchema,
                toolCallRepairMaxAttempts,
                toolLoopProtection,
                toolLoopDetectionThreshold,
                reasoningLoopProtection,
                reasoningLoopMinChars,
                reasoningLoopRetryMaxAttempts,
                maxModelTurnsPerRequest,
                emptyResponseContinuationPrompt,
                requestedThinkingMode,
                thinkingMode,
                configuredReasoningBudget,
                reasoningBudget,
                preserveThinking,
                toolResultModeConfig,
                toolCallingModeConfig,
                apiDirectMaxTools,
                apiDirectIncludeAllTools,
                apiDirectToolTokenBudget,
                knowledgeMode,
                knowledgeSystemPromptChars: knowledgeSystemPrompt?.length ?? 0,
                customSystemPromptChars: customSystemPrompt.length,
                sharedMemoryEnabled,
                sharedMemoryAutoInject,
                sharedMemoryMaxTokens,
            },
        });
        const toolOptions: vscode.ProvideLanguageModelChatResponseOptions = {
            ...options,
            tools: options.tools ?? [],
        };
        const convertedToolConfig = convertTools(toolOptions, {
            mode: toolCallingModeConfig as ToolCallingMode,
            apiDirectMaxTools,
            apiDirectIncludeAllTools,
            apiDirectToolTokenBudget,
        });
        if (Array.isArray(convertedToolConfig.tools)) {
            this.log("chat.tools.catalog_converted", {
                requestId,
                modelId: requestModelId,
                advertised: Array.isArray(options.tools) ? options.tools.length : 0,
                converted: convertedToolConfig.tools.length,
                tokenEstimate: this.estimateToolTokens(convertedToolConfig.tools),
                builtInInjected: (toolOptions.tools?.length ?? 0) - (options.tools?.length ?? 0),
                builtInTools: (toolOptions.tools ?? []).filter(tool => tool.name.startsWith("llamacpp_")).map(tool => tool.name).sort(),
            });
        }
        const toolConfig = this.stabilizeToolCatalog(
            requestModelId,
            toolOptions,
            convertedToolConfig,
            inspectionMessages,
            requestId
        );
        const toolLoopDetection = toolLoopProtection
            ? detectRepeatedToolCallLoop(loopInspectionMessages, toolLoopDetectionThreshold)
            : undefined;
        if (toolLoopDetection) {
            this.log("chat.tools.loop_detected", { requestId, ...toolLoopDetection });
        }

        let sharedMemoryContext: SharedMemoryPromptContext | undefined;
        const skipSharedMemory = options.modelOptions?._aabSkipSharedMemory === true;
        if (sharedMemoryEnabled && sharedMemoryAutoInject && this.sharedMemory && !skipSharedMemory) {
            try {
                const frozen = conversationScope
                    ? this.frozenSharedMemoryByScope.get(conversationScope)
                    : undefined;
                const persistedOverlayToolContext = Boolean(
                    isToolRound
                    && frozen === undefined
                    && conversationScope
                    && this.getConversationMessageSnapshot(conversationScope)?.messages.some(
                        message => message.providerOverlay === "shared-memory"
                    )
                );
                const reuseFrozenToolContext = isToolRound && frozen !== undefined;
                if (persistedOverlayToolContext) {
                    // The exact memory text is already carried by the persisted
                    // sent-message snapshot. Do not retrieve a possibly changed
                    // selection in the middle of the resumed agent turn.
                    sharedMemoryContext = undefined;
                    if (conversationScope) {
                        this.frozenSharedMemoryByScope.set(conversationScope, null);
                    }
                } else if (reuseFrozenToolContext) {
                    sharedMemoryContext = frozen ?? undefined;
                } else {
                    // Query the genuine user messages only: the "tool" conversion keeps tool
                    // results out of the user role. Results change every round, and a query
                    // built from them reorders the block. Without a scope nothing freezes it,
                    // so that would break the cache right after the task on every round.
                    sharedMemoryContext = await this.sharedMemory.buildPromptContext(
                        buildMemoryQuery(loopInspectionMessages),
                        sharedMemoryMaxTokens,
                        {
                            workspaceId: getCurrentWorkspaceScopeId(),
                            modelId: requestModelId,
                        }
                    );
                    if (conversationScope) {
                        this.frozenSharedMemoryByScope.set(
                            conversationScope,
                            sharedMemoryContext ?? null
                        );
                    }
                }
                this.log("chat.memory.context", {
                    requestId,
                    enabled: true,
                    source: persistedOverlayToolContext
                        ? "persisted-overlay-tool-turn"
                        : reuseFrozenToolContext
                            ? "frozen-tool-turn"
                            : "retrieved-user-turn",
                    entryCount: sharedMemoryContext?.entryCount ?? 0,
                    entryIds: sharedMemoryContext?.entryIds ?? [],
                    scopeCounts: sharedMemoryContext?.scopeCounts ?? {},
                    estimatedTokens: sharedMemoryContext?.estimatedTokens ?? 0,
                    expiredEntryCount: sharedMemoryContext?.expiredEntryCount ?? 0,
                });
            } catch (error) {
                this.logError("chat.memory.context_error", error, { requestId });
            }
        } else if (skipSharedMemory) {
            // The caller already put memory into the history; an overlay would duplicate it.
            if (conversationScope) {
                this.frozenSharedMemoryByScope.delete(conversationScope);
            }
            this.log("chat.memory.context", { requestId, enabled: sharedMemoryEnabled, source: "skipped-by-caller" });
        } else if (conversationScope) {
            // A later settings change must not revive a block selected before
            // memory injection was disabled.
            this.frozenSharedMemoryByScope.delete(conversationScope);
        }

        const convertForMode = (mode: ToolResultMode): OpenAIChatMessage[] => {
            // TEMP diagnostics: inspect the raw parts of the last user message
            // to find why its text sometimes vanishes on the first turn call.
            if (this.diagUserPartsLoggedRequestId !== requestId) {
                this.diagUserPartsLoggedRequestId = requestId;
                const lastUser = [...processedMessages].reverse().find(m => m.role === vscode.LanguageModelChatMessageRole.User);
                if (lastUser) {
                    const parts = (lastUser.content ?? []).map((part, i) => {
                        const p = part as { constructor?: { name?: string }; value?: unknown; text?: unknown };
                        const ctor = p?.constructor?.name ?? "?";
                        const value = p?.value !== undefined ? String(p.value) : p?.text !== undefined ? String(p.text) : "";
                        return { i, ctor, chars: value.length, head: value.slice(0, 80) };
                    });
                    this.log("chat.diag.user_parts", {
                        requestId,
                        partCount: parts.length,
                        parts: parts.slice(-6),
                    });
                }
            }
            const converted = convertMessages(processedMessages, {
                toolResultMode: mode,
                supportsImageInput: imageInputSupported,
                // In user mode results are plain user messages, so the server
                // sees assistant tool_calls with no tool-role responses at all
                // and rejects them (DeepSeek 400). Strip them; the results stay
                // in the transcript as user text.
                stripAllToolCalls: mode === "user",
            });
            const withReasoning = this.injectStoredReasoningContent(converted);
            const withKnowledge = injectKnowledgeSystemPrompt(withReasoning, knowledgeSystemPrompt);
            const withLoopGuard = injectToolLoopGuard(withKnowledge, toolLoopDetection);
            return this.truncateToolResultMessages(
                withLoopGuard,
                maxToolResultChars,
                requestId
            );
        };

        const rememberedUserMode = toolResultModeConfig === "auto"
            && conversationScope !== undefined
            && this.userToolResultScopes.has(conversationScope);
        const initialToolResultMode: ToolResultMode = toolResultModeConfig === "user" || rememberedUserMode
            ? "user"
            : "tool";
        if (rememberedUserMode) {
            this.log("chat.tool_result_mode.remembered", { requestId, mode: "user" });
        }
        let activeToolResultMode: ToolResultMode = initialToolResultMode;

        // apiDirect mode already caps tools inside convertTools via apiDirectMaxTools.
        // Classic mode applies the request-level maxToolsPerRequest cap here.
        const cappedToolConfig: ReturnType<typeof convertTools> = {
            ...toolConfig,
            tools: toolCallingModeConfig === "apiDirect"
                ? toolConfig.tools
                : Array.isArray(toolConfig.tools) && maxTools > 0
                    ? toolConfig.tools.slice(0, maxTools)
                    : toolConfig.tools,
            tool_choice: toolConfig.tool_choice,
        };

        if (
            Array.isArray(toolConfig.tools) &&
            toolCallingModeConfig !== "apiDirect" &&
            toolConfig.tools.length > maxTools
        ) {
            console.warn(`[Llama.cpp Provider] Truncating tools from ${toolConfig.tools.length} to ${maxTools}`);
            this.log("chat.tools.truncated", {
                requestId,
                originalTools: toolConfig.tools.length,
                allowedTools: maxTools,
            });
        }

        const outputBudget = resolveOutputTokenBudget({
            family: resolvedFamily,
            requestedMaxTokens: typeof options.modelOptions?.max_tokens === "number"
                ? options.modelOptions.max_tokens
                : undefined,
            modelMaxOutputTokens: model.maxOutputTokens,
            hardCap: maxOutputCap,
            localDefault: this.clampInt(cfg.get("localDefaultMaxOutputTokens", 32768), 1024, 131072, 32768),
            deepSeekDefault: this.clampInt(cfg.get("deepSeekDefaultMaxOutputTokens", 70000), 1024, 393216, 70000),
            deepSeekMaximum: DEEPSEEK_MAX_OUTPUT_TOKENS,
        });
        const { defaultMaxTokens: defaultMaxOutputTokens, requestedMaxTokens } = outputBudget;
        const maxTokens = outputBudget.maxTokens;
        const temperatureDefault = resolvedFamily === "deepseek" ? 1.0 : resolvedFamily === "qwen" ? 0.6 : 0.7;
        const temperature = this.clampNumber(options.modelOptions?.temperature ?? temperatureDefault, 0, 2, temperatureDefault);
        const rawModelOptions = options.modelOptions as Record<string, unknown> | undefined;
        const qwenTopP = resolvedFamily === "qwen" ? 0.95 : undefined;
        const qwenTopK = resolvedFamily === "qwen" ? 20 : undefined;
        const qwenMinP = resolvedFamily === "qwen" ? 0 : undefined;
        const toolTokenCount = this.estimateToolTokens(cappedToolConfig.tools);
        const contextBudget = calculateContextBudget({
            contextLength,
            contextUtilization: contextUtil,
            hardContextUtilization: hardContextUtil,
            maxOutputTokens: maxTokens,
            minReplyReserveTokens: minReplyReserve,
            replyReservePercent,
            toolTokens: toolTokenCount,
        });
        const {
            modelInputLimit,
            inputBudget,
            replyReserveTokens: replyReserve,
            softInputTarget,
            hardInputTarget,
            forceInputTarget,
        } = contextBudget;

        this.log("chat.turn.budget", {
            requestId,
            modelInputLimit,
            inputBudget,
            toolTokenCount,
            replyReserve,
            softInputTarget,
            maxTokens,
            requestedMaxTokens,
            defaultMaxOutputTokens,
            requestProvidedOutputLimit: outputBudget.requestProvidedLimit,
            requestKind: "chat",
            cappedTools: Array.isArray(cappedToolConfig.tools) ? cappedToolConfig.tools.length : 0,
        });

        const requestBody = buildChatCompletionRequest({
            model: requestModelId,
            family: resolvedFamily,
            protocol: source.protocol,
            llamaCppCompat: source.llamaCppCompat,
            maxTokens,
            temperature,
            cachePrompt,
            thinkingMode,
            reasoningBudget,
            topP: typeof options.modelOptions?.top_p === "number"
                ? this.clampNumber(options.modelOptions.top_p, 0, 1, 1)
                : qwenTopP,
            topK: typeof options.modelOptions?.top_k === "number"
                ? this.clampInt(options.modelOptions.top_k, 0, 1000, 40)
                : qwenTopK,
            minP: typeof rawModelOptions?.min_p === "number"
                ? this.clampNumber(rawModelOptions.min_p, 0, 1, qwenMinP ?? 0)
                : qwenMinP,
            presencePenalty: typeof rawModelOptions?.presence_penalty === "number"
                ? this.clampNumber(rawModelOptions.presence_penalty, -2, 2, 0)
                : resolvedFamily === "qwen" ? 0 : undefined,
            preserveThinking,
            tools: cappedToolConfig.tools,
            toolChoice: cappedToolConfig.tool_choice,
        });
        const openCode = isOpenCodeBase(serverUrl);
        const nodividin = this.nodividin?.ownsSource(source) ? this.nodividin : undefined;
        if (nodividin) {
            // Each nodividin template takes its own reasoning_effort values; an unknown one fails the request.
            applyNodividinReasoning(requestBody, requestModelId, thinkingMode);
        }
        // Only Go has usage windows; pay-as-you-go credits are not gated by Go's meters.
        const openCodeGo = openCode && isOpenCodeGoBase(serverUrl);
        if (openCode) {
            // OpenCode lists each model's reasoning levels; the OpenAI-compatible request names one of them.
            const catalogModel = this.getAnyCachedModels(source, Boolean(apiKey))?.find(candidate => candidate.id === requestModelId);
            const requestOptions = options.modelOptions as Record<string, unknown> | undefined;
            // A subagent names no level; its focused steps run at "high" like the other subagent profiles, not the chat's setting.
            const subagentRun = typeof requestOptions?._subagentInvocationId === "string";
            const reasoningEffort = pickOpenCodeReasoningEffort(
                requestOptions?.reasoningEffort ?? (subagentRun ? "high" : undefined),
                thinkingMode,
                catalogModel?.reasoningEfforts
            );
            if (reasoningEffort) {
                requestBody.reasoning_effort = reasoningEffort;
            }
        }

        const headers: Record<string, string> = {
            "Content-Type": "application/json",
            "User-Agent": this.userAgent,
        };
        if (apiKey) {
            headers["Authorization"] = `Bearer ${apiKey}`;
        }
        // Cloudflare Workers AI prefix caching only hits when the request
        // reaches the same model instance that computed the prefix; the
        // x-session-affinity header pins a conversation to one instance.
        if (isCloudflareWorkersAiBase(serverUrl)) {
            const affinity = cloudflareSessionAffinity(
                typeof (options.modelOptions as Record<string, unknown> | undefined)?._conversationId === "string"
                    ? String((options.modelOptions as Record<string, unknown>)._conversationId)
                    : undefined
            );
            if (affinity) {
                headers["x-session-affinity"] = affinity;
            }
        }
        // OpenCode Go asks other agents for their own User-Agent and a stable
        // x-opencode-session per conversation; it routes and caches by it.
        if (openCode) {
            // A chat has its conversation id; a subagent run has none (it must not share the parent's), so its invocation id is its session.
            const requestOptions = options.modelOptions as Record<string, unknown> | undefined;
            const session = [requestOptions?._conversationId, requestOptions?._subagentInvocationId]
                .find((value): value is string => typeof value === "string" && value.trim().length > 0);
            Object.assign(headers, openCodeHeaders(this.userAgent, session ?? this.openCodeFallbackSession));
        }

        const waitForRetry = (delayMs: number): Promise<void> => new Promise((resolve, reject) => {
            if (token.isCancellationRequested) {
                reject(new vscode.CancellationError());
                return;
            }
            const retryState: { timeoutHandle?: ReturnType<typeof setTimeout> } = {};
            const cancellationSubscription = token.onCancellationRequested(() => {
                if (retryState.timeoutHandle) {
                    clearTimeout(retryState.timeoutHandle);
                }
                cancellationSubscription.dispose();
                reject(new vscode.CancellationError());
            });
            retryState.timeoutHandle = setTimeout(() => {
                cancellationSubscription.dispose();
                resolve();
            }, delayMs);
        });

        const sendWithTransientRetry = async (stage: string): Promise<Response> => {
            if (nodividin) {
                // nodividin's waits (a starting model, a full queue) follow its Retry-After in the client;
                // a stopped model or a refused start must reach the user at once, not after blind retries.
                const response = await nodividin.postChatCompletion(headers, requestBody, token, requestTimeoutMs);
                // Only a context overflow comes back as a response, for the compaction below; once that
                // cannot help, it ends the turn with nodividin's own message instead of the raw body.
                if (!response.ok && (stage === "overflow" || !retryOnOverflow)) {
                    throw parseApiError(response.status, await readHttpErrorText(response), response.headers.get("retry-after"));
                }
                return response;
            }
            const totalAttempts = transientRetryMaxAttempts + 1;
            for (let transportAttempt = 1; transportAttempt <= totalAttempts; transportAttempt += 1) {
                try {
                    const response = await this.sendChatCompletion(serverUrl, headers, requestBody, requestTimeoutMs, token);
                    if (!isTransientHttpStatus(response.status) || transportAttempt >= totalAttempts) {
                        return response;
                    }
                    // Retrying a used-up Go window only waits; hand the refusal on at once.
                    if (openCodeGo && response.status === 429 && await this.openCodeBlockingLimit(apiKey)) {
                        return response;
                    }

                    await readHttpErrorText(response);
                    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
                    const exponentialDelay = transientRetryBaseDelayMs * (2 ** (transportAttempt - 1));
                    const delayMs = Math.min(30_000, retryAfterMs ?? Math.round(exponentialDelay + Math.random() * transientRetryBaseDelayMs * 0.25));
                    this.log("chat.request.transient_retry", {
                        requestId,
                        stage,
                        transportAttempt,
                        status: response.status,
                        statusText: response.statusText,
                        delayMs,
                    });
                    await waitForRetry(delayMs);
                } catch (error) {
                    const errorName = error instanceof Error ? error.name : "";
                    if (
                        token.isCancellationRequested
                        || errorName === "AbortError"
                        || errorName === "CancellationError"
                        || transportAttempt >= totalAttempts
                    ) {
                        throw error;
                    }

                    const exponentialDelay = transientRetryBaseDelayMs * (2 ** (transportAttempt - 1));
                    const delayMs = Math.min(30_000, Math.round(exponentialDelay + Math.random() * transientRetryBaseDelayMs * 0.25));
                    this.logError("chat.request.transient_transport_retry", error, {
                        requestId,
                        stage,
                        transportAttempt,
                        delayMs,
                    });
                    await waitForRetry(delayMs);
                }
            }
            throw new Error("Transient retry loop exhausted unexpectedly");
        };

        const countMessages = async (
            candidate: OpenAIChatMessage[]
        ): Promise<{ tokens: number; source: "server" | "heuristic"; promptTokens?: number }> => {
            const rawHeuristicTokens = this.estimateOpenAiMessageTokens(candidate);
            const heuristicTokens = Math.max(1, Math.round(rawHeuristicTokens * this.heuristicCalibration));
            // DeepSeek, OpenCode and nodividin have no llama.cpp /apply-template; probing would upload the whole prompt for a 404.
            if (!accurateTokenCounting || this.isDeepSeekServer(serverUrl) || openCode || nodividin) {
                return { tokens: heuristicTokens, source: "heuristic" };
            }

            const startedAt = Date.now();
            const promptTokens = await this.serverTokenCounter.countChatPrompt({
                serverUrl,
                model: requestModelId,
                headers,
                messages: candidate,
                tools: cappedToolConfig.tools,
                chatTemplateKwargs: requestBody.chat_template_kwargs as Record<string, unknown> | undefined,
                timeoutMs: tokenizerTimeoutMs,
                cancellation: token,
            });
            const source = promptTokens === undefined ? "heuristic" : "server";
            this.log("chat.tokens.count", {
                requestId,
                source,
                messageCount: candidate.length,
                promptTokens,
                heuristicMessageTokens: heuristicTokens,
                toolTokenEstimate: toolTokenCount,
                durationMs: Date.now() - startedAt,
            });
            if (promptTokens === undefined) {
                return { tokens: heuristicTokens, source };
            }

            return {
                tokens: Math.max(1, promptTokens - toolTokenCount),
                source,
                promptTokens,
            };
        };

        const compactWithCurrentMemory = async (
            sourceMessages: OpenAIChatMessage[],
            targetTokens: number,
            label: string,
            cause: "auto-compact" | "overflow-retry" | "manual" | "reasoning-loop" | "force-compact",
            forceKeepLastTurnOnly = false
        ): Promise<{
            messages: OpenAIChatMessage[];
            counted: { tokens: number; source: "server" | "heuristic"; promptTokens?: number };
            correctionRounds: number;
        }> => {
            // Shared memory is a live provider overlay. Remove every historical
            // checkpoint from the compaction source, reserve room for the current
            // selection, then inject one fresh checkpoint after the cache boundary.
            // This prevents memory text from polluting summaries and from pushing
            // the post-injection request back above the target.
            const historyWithoutMemory = sourceMessages.filter(message => message.providerOverlay !== "shared-memory");
            const withoutMemory = forceKeepLastTurnOnly
                ? sanitizeManualCompactionHistory(historyWithoutMemory)
                : historyWithoutMemory;
            const memoryReserveTokens = sharedMemoryContext?.text
                ? Math.max(256, Math.ceil(sharedMemoryContext.text.length / 4 * this.heuristicCalibration) + 256)
                : 0;
            let conversationBudget = Math.max(1, targetTokens - memoryReserveTokens);
            let compacted = await this.compactOpenAiMessagesWithSemanticSummary(
                withoutMemory,
                conversationBudget,
                keepLastTurns,
                label,
                compactMaxToolResultChars,
                compactMaxReasoningChars,
                requestId,
                cause,
                token,
                forceKeepLastTurnOnly
            );
            let withMemory = injectAppendOnlySharedMemoryContext(compacted, sharedMemoryContext);
            let counted = await countMessages(withMemory);
            let correctionRounds = 0;
            while (counted.tokens > targetTokens && correctionRounds < 3) {
                correctionRounds += 1;
                const overshoot = counted.tokens - targetTokens;
                conversationBudget = Math.max(1, conversationBudget - overshoot - 128);
                const existingSummary = compacted.find(isCompactionSummary);
                compacted = compactMessages(withoutMemory, {
                    tokenBudget: conversationBudget,
                    keepLastCount: keepLastTurns,
                    label,
                    maxToolResultChars: compactMaxToolResultChars,
                    maxReasoningChars: compactMaxReasoningChars,
                    summaryContent: typeof existingSummary?.content === "string" ? existingSummary.content : undefined,
                    forceKeepLastTurnOnly,
                    estimateTokens: candidate => Math.max(
                        1,
                        Math.round(this.estimateOpenAiMessageTokens(candidate) * this.heuristicCalibration)
                    ),
                });
                withMemory = injectAppendOnlySharedMemoryContext(compacted, sharedMemoryContext);
                counted = await countMessages(withMemory);
            }
            if (correctionRounds > 0) {
                this.log("chat.compaction.post_overlay_correction", {
                    requestId,
                    cause,
                    targetTokens,
                    finalTokens: counted.tokens,
                    memoryReserveTokens,
                    correctionRounds,
                });
            }
            return { messages: withMemory, counted, correctionRounds };
        };

        const prepareMessagesForBudget = async (sourceMessages: OpenAIChatMessage[]): Promise<PreparedMessagesForBudget> => {
            let autoCompacted = false;
            let compactionTargetTokens: number | undefined;
            const hardCompacted = false;
            const hardTarget = hardInputTarget;

            // Build the effective message set for token counting.
            // Instead of counting the full VS Code source (which always grows
            // and forces unnecessary re-compaction), we chain new messages onto
            // the last successful compaction snapshot.  This means auto-compact
            // only fires when the *actual* context usage approaches the limit,
            // not when the raw source history is large.
            let effectiveMessages: OpenAIChatMessage[];
            let snapshotStale = false;
            let snapshotRebuildReason: string | undefined;
            const conversationSnapshot = this.getConversationMessageSnapshot(conversationScope);
            const snapshotMessages = conversationSnapshot?.messages;
            // After a VS Code restart the conversation id may be regenerated, so
            // the persisted snapshot is not found and the full source history
            // would be counted. Skipping the proactive compaction on the very
            // first request of a scope avoids rewriting a still-valid upstream
            // cache prefix right after a restart; the overflow path still
            // protects us if the server actually rejects the request.
            const rebuildOverCompactedMigration = Boolean(
                conversationSnapshot?.migratedFromPrefix
                && snapshotMessages
                && sourceMessages.length > snapshotMessages.length * 2
                && conversationSnapshot.tokenCount < softInputTarget * 0.6
            );
            if (rebuildOverCompactedMigration) {
                this.deleteConversationMessageSnapshot(conversationScope);
                effectiveMessages = sourceMessages;
                snapshotRebuildReason = "migrated-from-prefix";
                this.log("chat.messages.snapshot_migration_rebuild", {
                    requestId,
                    migratedMessages: snapshotMessages?.length ?? 0,
                    migratedTokenEstimate: conversationSnapshot?.tokenCount ?? 0,
                    sourceMessages: sourceMessages.length,
                    softInputTarget,
                });
            } else if (snapshotMessages && snapshotMessages.length > 0) {
                const alignment = this.findSnapshotAlignment(sourceMessages, snapshotMessages);
                const reusedSnapshot = alignment
                    ? snapshotMessages.slice(0, alignment.snapshotPrefix)
                    : snapshotMessages;
                const newMessages = alignment?.newMessages ?? sourceMessages;
                // When no shared pivot exists the snapshot is stale — for example
                // a subagent injected tool messages between turns and reshuffled
                // the history.  Discard the snapshot so we avoid double-counting
                // messages and triggering an unnecessary compaction.
                // Additionally, when the tail repeats tool calls the snapshot
                // already holds, chaining it would duplicate history — treat the
                // snapshot as stale and use the raw source instead. A snapshot
                // that is merely LONGER than the source is not a duplicate: the
                // host trims its own history window between turns, and dropping
                // the snapshot for that reason rewrites a still-valid prefix.
                const effectiveIfChained = reusedSnapshot.length + newMessages.length;
                const rewrittenHistory = alignment !== undefined
                    && this.tailRepeatsSnapshotCalls(reusedSnapshot, newMessages);
                if (rewrittenHistory) {
                    this.log("chat.messages.snapshot_stale", {
                        requestId,
                        reason: "rewritten_history_would_duplicate",
                        snapshotMessages: snapshotMessages.length,
                        sourceMessages: sourceMessages.length,
                        newMessages: newMessages.length,
                        effectiveIfChained,
                    });
                }
                if (alignment === undefined || rewrittenHistory) {
                    this.deleteConversationMessageSnapshot(conversationScope);
                    effectiveMessages = sourceMessages;
                    snapshotRebuildReason = alignment === undefined
                        ? "alignment-not-found"
                        : "rewritten-history-would-duplicate";
                    // When the snapshot is stale we cannot trust the heuristic
                    // token count — counting all source messages always
                    // over-estimates.  Defer compaction until the server
                    // actually reports an overflow.
                    snapshotStale = true;
                } else {
                    if (alignment.snapshotPrefix < snapshotMessages.length) {
                        this.log("chat.messages.snapshot_rewound", {
                            requestId,
                            snapshotMessages: snapshotMessages.length,
                            reusedSnapshot: reusedSnapshot.length,
                            newMessages: newMessages.length,
                            pivotIndex: alignment.snapshotPrefix,
                            rewoundCount: snapshotMessages.length - alignment.snapshotPrefix,
                        });
                    }
                    effectiveMessages = [
                        ...reusedSnapshot,
                        ...this.stabilizeTailFromSnapshot(newMessages, reusedSnapshot),
                    ];
                }
            } else {
                effectiveMessages = sourceMessages;
            }

            // Restore reasoning_content on assistant tool-call messages that the
            // host rewrote between turns (the per-call-id map may no longer
            // cover a rewritten call id). The snapshot holds the reasoning they
            // were sent with, so carrying it over keeps the prompt weight
            // stable instead of saw-toothing. Runs before stripping so content
            // duplicates are removed after restoration too.
            effectiveMessages = this.restoreReasoningFromSnapshot(
                effectiveMessages,
                snapshotMessages ?? []
            );
            // Reasoning text that the host serialized into assistant content is
            // stripped here as well: snapshot-reused messages bypass
            // convertForMode, so without this pass duplicates that predate the
            // fix would be re-sent and re-persisted forever.
            effectiveMessages = this.stripReasoningDuplicatesFromContent(effectiveMessages);

            // Shared memory is live request context, not durable conversation
            // history. Inject it only after snapshot alignment: on tool rounds
            // its insertion point can be far before the alignment pivot, so an
            // earlier injection would be silently omitted from newMessages.
            effectiveMessages = injectAppendOnlySharedMemoryContext(
                effectiveMessages,
                sharedMemoryContext
            );

            let preparedMessages = effectiveMessages;
            let counted = await countMessages(preparedMessages);
            let messageTokenCount = counted.tokens;
            const initialMessageCount = sourceMessages.length;
            const initialTokenEstimate = messageTokenCount;

            // Diagnostics for reasoning weight: reasoning_content is restored
            // per tool-call id and can fluctuate when the host rewrites the
            // history between turns (re-sent without the field when the map
            // does not cover a rewritten call id). These counters make that
            // visible on every request.
            let reasoningMsgCount = 0;
            let reasoningChars = 0;
            let ephemeralMsgCount = 0;
            let ephemeralChars = 0;
            let sharedMemoryMsgCount = 0;
            let sharedMemoryChars = 0;
            for (const budgetMessage of preparedMessages) {
                if (budgetMessage.providerOverlay === "shared-memory") {
                    sharedMemoryMsgCount += 1;
                    if (typeof budgetMessage.content === "string") {
                        sharedMemoryChars += budgetMessage.content.length;
                    }
                }
                if (budgetMessage.ephemeral) {
                    ephemeralMsgCount += 1;
                    if (typeof budgetMessage.content === "string") {
                        ephemeralChars += budgetMessage.content.length;
                    }
                }
                if (
                    typeof budgetMessage.reasoning_content === "string"
                    && budgetMessage.reasoning_content.length > 0
                ) {
                    reasoningMsgCount += 1;
                    reasoningChars += budgetMessage.reasoning_content.length;
                }
            }

            this.log("chat.messages.initial", {
                requestId,
                tokenEstimate: messageTokenCount,
                tokenCountSource: counted.source,
                promptTokens: counted.promptTokens,
                messageCount: preparedMessages.length,
                sourceMessageCount: sourceMessages.length,
                reasoningMsgCount,
                reasoningChars,
                ephemeralMsgCount,
                ephemeralChars,
                sharedMemoryMsgCount,
                sharedMemoryChars,
                sharedMemoryExpected: Boolean(sharedMemoryContext?.text),
            });

            const compactionDecision = manualCompactionRequested
                ? {
                    kind: "auto" as const,
                    target: Math.max(1, Math.floor(messageTokenCount * compactionTargetRatio)),
                    reason: "manual" as const,
                }
                : selectContextCompaction({
                    messageTokens: messageTokenCount,
                    autoCompact: autoCompact && !snapshotStale && !(isFirstRequestForScope && !snapshotMessages?.length),
                    softInputTarget,
                    forceInputTarget,
                    overflowRetry: false,
                    targetRatio: compactionTargetRatio,
                });
            if (compactionDecision.kind === "auto") {
                compactionTargetTokens = compactionDecision.target;
                const compactStartedAt = Date.now();
                const beforeCompactionCount = preparedMessages.length;
                const beforeCompactionTokens = messageTokenCount;
                const beforeCompactionChars = this.messageChars(preparedMessages);
                const compactionReason = compactionDecision.reason;
                const compactionCause = manualCompactionRequested
                    ? ("manual" as const)
                    : compactionReason === "force"
                        ? ("force-compact" as const)
                        : ("auto-compact" as const);
                const compactionLabel = manualCompactionRequested
                    ? "Conversation summary (manual compact)"
                    : compactionReason === "force"
                        ? "Conversation summary (context limit reached)"
                        : "Conversation summary (auto-compact)";
                const compacted = await compactWithCurrentMemory(
                    preparedMessages,
                    compactionDecision.target,
                    compactionLabel,
                    compactionCause,
                    manualCompactionRequested
                );
                preparedMessages = compacted.messages;
                counted = compacted.counted;
                messageTokenCount = counted.tokens;
                autoCompacted = true;
                // Reasoning weight after compaction: stale chain-of-thought is a
                // large part of what compaction removes (bounded by
                // compactMaxReasoningChars), so record what actually survived.
                let reasoningAfterMsgCount = 0;
                let reasoningAfterChars = 0;
                for (const budgetMessage of preparedMessages) {
                    if (
                        typeof budgetMessage.reasoning_content === "string"
                        && budgetMessage.reasoning_content.length > 0
                    ) {
                        reasoningAfterMsgCount += 1;
                        reasoningAfterChars += budgetMessage.reasoning_content.length;
                    }
                }
                this.log(manualCompactionRequested ? "chat.messages.manual_compact" : "chat.messages.auto_compact", {
                    requestId,
                    reason: compactionReason,
                    reasoningMsgCountAfter: reasoningAfterMsgCount,
                    reasoningCharsAfter: reasoningAfterChars,
                    maxReasoningChars: compactMaxReasoningChars,
                    tokenEstimate: messageTokenCount,
                    tokenCountSource: counted.source,
                    promptTokens: counted.promptTokens,
                    messageCount: preparedMessages.length,
                    target: compactionDecision.target,
                    targetFillPercent: Number(((messageTokenCount / compactionDecision.target) * 100).toFixed(1)),
                    retainedPercent: Number(((messageTokenCount / beforeCompactionTokens) * 100).toFixed(1)),
                    compactDurationMs: Date.now() - compactStartedAt,
                });
                void this.saveCompactionSnapshot({
                    requestId,
                    cause: compactionCause,
                    targetTokens: compactionDecision.target,
                    before: {
                        messageCount: beforeCompactionCount,
                        tokenEstimate: beforeCompactionTokens,
                        chars: beforeCompactionChars,
                    },
                    after: {
                        messageCount: preparedMessages.length,
                        tokenEstimate: messageTokenCount,
                        chars: this.messageChars(preparedMessages),
                    },
                    messages: preparedMessages,
                });
            } else if (snapshotStale) {
                // Snapshot was stale — rebuild it from the current messages so
                // the next turn can use incremental counting instead of falling
                // back to the full source again. The full host history becomes
                // the new prefix immediately: it is sent as-is and the next
                // turn's stabilization pins it against DeepSeek's cache.
                this.log("chat.messages.snapshot_rebuilt", {
                    requestId,
                    reason: snapshotRebuildReason ?? "unknown",
                    snapshotMessages: snapshotMessages?.length,
                    sourceMessages: sourceMessages.length,
                    messageCount: preparedMessages.length,
                    tokenEstimate: messageTokenCount,
                });
            }

            return {
                messages: preparedMessages,
                initialTokenEstimate,
                finalTokenEstimate: messageTokenCount,
                initialMessageCount,
                finalMessageCount: preparedMessages.length,
                compactionTargetTokens,
                autoCompacted,
                hardCompacted,
                hardTarget,
                tokenCountSource: counted.source,
            };
        };

        type AttemptResult =
            | { ok: true; response: Response; retriedAfterOverflow: boolean; attemptNo: number }
            | {
                  ok: false;
                  status: number;
                  statusText: string;
                  errorText: string;
                  retriedAfterOverflow: boolean;
                  attemptNo: number;
              };

        let attemptCounter = 0;
        let latestContextUsage: LlamaChatContextUsageMetrics | undefined;
        let latestCachePrefix: CachePrefixTelemetry | undefined;
        let latestAutoCompacted = false;
        let latestBackendVia: string | undefined;
        let latestBackendCfPop: string | undefined;
        let latestBackendTraceId: string | undefined;
        const attemptRequest = async (sourceMessages: OpenAIChatMessage[]): Promise<AttemptResult> => {
            attemptCounter += 1;
            const attemptNo = attemptCounter;
            const prepared = await prepareMessagesForBudget(sourceMessages);
            latestAutoCompacted = prepared.autoCompacted;

            // Stabilise the prefix against the previous request of the same
            // conversation so DeepSeek can serve it from its disk cache.  Without
            // this VS Code's own history trimming (which drops varying numbers of
            // middle messages between turns) would rewrite the prompt body and
            // invalidate the entire upstream prefix every time.
            const staticFields = Object.fromEntries(
                Object.entries(requestBody).filter(([key]) => key !== "messages" && key !== "tools")
            );
            const staticFieldsHash = this.shortHash(stableJsonStringify(staticFields));
            // Sort tools by name so the hash is order-independent — VS Code may
            // change tool enumeration order between restarts, which would
            // otherwise break the toolsHash match and skip prefix stabilization.
            const toolsForHash = Array.isArray(requestBody.tools)
                ? [...(requestBody.tools as Array<{ function?: { name?: string } }>)].sort(
                    (a, b) => {
                        const na = a.function?.name ?? "";
                        const nb = b.function?.name ?? "";
                        return na < nb ? -1 : na > nb ? 1 : 0;
                    }
                )
                : (requestBody.tools ?? []);
            const toolsHash = this.shortHash(stableJsonStringify(toolsForHash));
            const stabilized = this.stabilizeMessagePrefix(
                requestId, requestModelId, conversationScope, prepared.messages, staticFieldsHash, toolsHash,
                Array.isArray(cappedToolConfig.tools) ? cappedToolConfig.tools.length : 0,
                Array.isArray(cappedToolConfig.tools)
                    ? (cappedToolConfig.tools as Array<{ function?: { name?: string } }>)
                        .map(tool => tool.function?.name ?? "")
                        .filter(Boolean)
                    : []
            );
            requestBody.messages = stabilized.messages.map(toWireMessage);
            this.setConversationMessageSnapshot(
                conversationScope,
                stabilized.messages.filter(message => !message.ephemeral),
                prepared.finalTokenEstimate
            );
            latestCachePrefix = stabilized.prefix as CachePrefixTelemetry;

            const cappedTools = Array.isArray(cappedToolConfig.tools) ? cappedToolConfig.tools.length : 0;
            const {
                estimatedUsedTokens,
                estimatedFreeTokens,
                estimatedUsagePercent,
            } = estimateContextUsage(
                modelInputLimit,
                prepared.finalTokenEstimate,
                toolTokenCount,
                replyReserve
            );

            // System-role messages (knowledge prompt, custom prompt) lead the
            // request. Split them out so the live report can show the input
            // structure (system → tools → messages) and where the cache break
            // actually lands.
            let systemTokensEstimate = 0;
            for (const budgetMessage of prepared.messages) {
                if (budgetMessage.role === "system" && typeof budgetMessage.content === "string") {
                    systemTokensEstimate += Math.ceil(budgetMessage.content.length / 4);
                }
            }
            latestContextUsage = {
                requestId,
                modelId: model.id,
                attemptNo,
                contextLength: modelInputLimit,
                inputBudget,
                softInputTarget,
                hardInputTarget: prepared.hardTarget,
                messageTokensBeforeCompact: prepared.initialTokenEstimate,
                messageTokensAfterCompact: prepared.finalTokenEstimate,
                compactionTargetTokens: prepared.compactionTargetTokens,
                compactionTargetFillPercent: prepared.compactionTargetTokens
                    ? Number(((prepared.finalTokenEstimate / prepared.compactionTargetTokens) * 100).toFixed(1))
                    : undefined,
                compactionRetainedPercent: prepared.autoCompacted && prepared.initialTokenEstimate > 0
                    ? Number(((prepared.finalTokenEstimate / prepared.initialTokenEstimate) * 100).toFixed(1))
                    : undefined,
                messageCountBeforeCompact: prepared.initialMessageCount,
                messageCountAfterCompact: prepared.finalMessageCount,
                toolTokens: toolTokenCount,
                systemTokens: systemTokensEstimate || undefined,
                promptSegments: this.buildPromptSegments(
                    stabilized.messages,
                    toolTokenCount,
                    prepared.finalTokenEstimate
                ),
                replyReserveTokens: replyReserve,
                cappedTools,
                autoCompacted: prepared.autoCompacted,
                hardCompacted: prepared.hardCompacted,
                estimatedUsedTokens,
                estimatedFreeTokens,
                estimatedUsagePercent,
                tokenCountSource: prepared.tokenCountSource,
            };
            this.log("chat.context.usage", contextUsageForLog(latestContextUsage));
            this._onDidUpdateContextUsage.fire(latestContextUsage);

            if (manualCompactionRequested) {
                await this.persistSessionState(true);
                const confirmation = [
                    "Provider context compacted and cleaned.",
                    `Messages: ${prepared.initialMessageCount} → ${prepared.finalMessageCount}.`,
                    `Estimated message tokens: ${prepared.initialTokenEstimate} → ${prepared.finalTokenEstimate}.`,
                    "Historical reasoning and raw tool chatter were replaced by the compaction summary. Send the next message to continue from the clean snapshot.",
                ].join(" ");
                const stream = [
                    `data: ${JSON.stringify({ choices: [{ delta: { content: confirmation } }] })}`,
                    `data: ${JSON.stringify({
                        choices: [{ delta: {}, finish_reason: "stop" }],
                        usage: { prompt_tokens: 0, completion_tokens: Math.max(1, Math.ceil(confirmation.length / 4)), total_tokens: Math.max(1, Math.ceil(confirmation.length / 4)) },
                    })}`,
                    "data: [DONE]",
                    "",
                ].join("\n\n");
                this.log("chat.compaction.manual.complete", {
                    requestId,
                    conversationKey: typeof (options.modelOptions as Record<string, unknown> | undefined)?._conversationId === "string"
                        ? this.shortHash(String((options.modelOptions as Record<string, unknown>)._conversationId))
                        : undefined,
                    beforeMessages: prepared.initialMessageCount,
                    afterMessages: prepared.finalMessageCount,
                    beforeTokens: prepared.initialTokenEstimate,
                    afterTokens: prepared.finalTokenEstimate,
                });
                return {
                    ok: true,
                    response: new Response(stream, {
                        status: 200,
                        headers: { "content-type": "text/event-stream" },
                    }),
                    retriedAfterOverflow: false,
                    attemptNo,
                };
            }

            this.log("chat.request.send", {
                requestId,
                attemptNo,
                endpoint: this.getChatCompletionsEndpoint(serverUrl),
                timeoutMs: requestTimeoutMs,
                toolResultMode: activeToolResultMode,
                headers: this.redactHeaders(headers),
                requestBody: this.summarizeRequestBodyForLog(requestBody),
                cachePrefix: latestCachePrefix,
            });

            let response: Response;
            const requestStartedAt = Date.now();
            if ((prepared.autoCompacted || prepared.hardCompacted) && conversationScope) {
                // The upstream disk-cache write for a freshly compacted prefix is
                // asynchronous. Remember when this request left so the next round
                // can wait for the write to become readable.
                this.lastCompactionSentAtByScope.set(conversationScope, requestStartedAt);
            }
            try {
                response = await sendWithTransientRetry("initial");
            } catch (error) {
                this.logError("chat.request.transport_error", error, {
                    requestId,
                    attemptNo,
                    timeoutMs: requestTimeoutMs,
                    cancelled: token.isCancellationRequested,
                });
                throw error;
            }

            this.log("chat.request.response", {
                requestId,
                attemptNo,
                status: response.status,
                statusText: response.statusText,
                durationMs: Date.now() - requestStartedAt,
                backendVia: response.headers.get("via") ?? undefined,
                backendCfPop: response.headers.get("x-amz-cf-pop") ?? undefined,
                backendTraceId: response.headers.get("x-ds-trace-id") ?? undefined,
            });

            // Capture backend-identifying headers for session-quality diagnostics.
            latestBackendVia = response.headers.get("via") ?? undefined;
            latestBackendCfPop = response.headers.get("x-amz-cf-pop") ?? undefined;
            latestBackendTraceId = response.headers.get("x-ds-trace-id") ?? undefined;

            let retriedAfterOverflow = false;

            if (!response.ok && retryOnOverflow) {
                const errText = await readHttpErrorText(response);
                this.log("chat.request.error", {
                    requestId,
                    attemptNo,
                    status: response.status,
                    statusText: response.statusText,
                    errorExcerpt: this.errorExcerpt(errText),
                });
                if (this.isContextOverflowError(response.status, errText)) {
                    const overflowCompaction = selectContextCompaction({
                        messageTokens: prepared.finalTokenEstimate,
                        autoCompact,
                        softInputTarget,
                        forceInputTarget,
                        overflowRetry: true,
                        targetRatio: compactionTargetRatio,
                    });
                    // Single compaction scheme: an overflow retry uses the same
                        // configured target as proactive compaction — no separate
                        // hard tier.
                    const overflowTarget = overflowCompaction.kind === "none"
                            ? Math.max(1, Math.floor(prepared.finalTokenEstimate * compactionTargetRatio))
                        : overflowCompaction.target;
                    const compactStartedAt = Date.now();
                    const overflowCompacted = await compactWithCurrentMemory(
                        prepared.messages,
                        overflowTarget,
                        "Conversation summary (overflow retry)",
                        "overflow-retry"
                    );
                    const overflowMessages = overflowCompacted.messages;
                    requestBody.messages = overflowMessages.map(toWireMessage);

                    const overflowCount = overflowCompacted.counted;
                    const overflowMessageTokens = overflowCount.tokens;
                    this.setConversationMessageSnapshot(
                        conversationScope,
                        overflowMessages.filter(message => !message.ephemeral),
                        overflowMessageTokens
                    );
                    void this.saveCompactionSnapshot({
                        requestId,
                        cause: "overflow-retry",
                        targetTokens: overflowTarget,
                        before: {
                            messageCount: prepared.messages.length,
                            tokenEstimate: prepared.finalTokenEstimate,
                            chars: this.messageChars(prepared.messages),
                        },
                        after: {
                            messageCount: overflowMessages.length,
                            tokenEstimate: overflowMessageTokens,
                            chars: this.messageChars(overflowMessages),
                        },
                        messages: overflowMessages,
                    });
                    const {
                        estimatedUsedTokens: overflowEstimatedUsedTokens,
                        estimatedFreeTokens: overflowEstimatedFreeTokens,
                        estimatedUsagePercent: overflowEstimatedUsagePercent,
                    } = estimateContextUsage(
                        modelInputLimit,
                        overflowMessageTokens,
                        toolTokenCount,
                        replyReserve
                    );

                    if (latestContextUsage) {
                        latestContextUsage = {
                            ...latestContextUsage,
                            messageTokensAfterCompact: overflowMessageTokens,
                            messageCountAfterCompact: overflowMessages.length,
                            hardInputTarget: overflowTarget,
                            hardCompacted: true,
                            estimatedUsedTokens: overflowEstimatedUsedTokens,
                            estimatedFreeTokens: overflowEstimatedFreeTokens,
                            estimatedUsagePercent: overflowEstimatedUsagePercent,
                            tokenCountSource: overflowCount.source,
                        };
                        this.log("chat.context.usage", contextUsageForLog(latestContextUsage));
                        this._onDidUpdateContextUsage.fire(latestContextUsage);
                    }

                    this.log("chat.request.overflow_retry", {
                        requestId,
                        attemptNo,
                        overflowTarget,
                        compactDurationMs: Date.now() - compactStartedAt,
                        retryMessageCount: Array.isArray(requestBody.messages)
                            ? requestBody.messages.length
                            : undefined,
                        requestBody: this.summarizeRequestBodyForLog(requestBody),
                    });

                    const retryStartedAt = Date.now();
                    try {
                        response = await sendWithTransientRetry("overflow");
                    } catch (error) {
                        this.logError("chat.request.overflow_retry_transport_error", error, {
                            requestId,
                            attemptNo,
                            timeoutMs: requestTimeoutMs,
                            cancelled: token.isCancellationRequested,
                        });
                        throw error;
                    }

                    this.log("chat.request.overflow_retry_response", {
                        requestId,
                        attemptNo,
                        status: response.status,
                        statusText: response.statusText,
                        durationMs: Date.now() - retryStartedAt,
                    });
                    retriedAfterOverflow = true;
                } else {
                    return {
                        ok: false,
                        status: response.status,
                        statusText: response.statusText,
                        errorText: errText,
                        retriedAfterOverflow,
                        attemptNo,
                    };
                }
            }

            if (!response.ok) {
                const errorText = await readHttpErrorText(response);
                this.log("chat.request.final_error", {
                    requestId,
                    attemptNo,
                    status: response.status,
                    statusText: response.statusText,
                    retriedAfterOverflow,
                    errorExcerpt: this.errorExcerpt(errorText),
                });
                return {
                    ok: false,
                    status: response.status,
                    statusText: response.statusText,
                    errorText,
                    retriedAfterOverflow,
                    attemptNo,
                };
            }

            this.log("chat.request.success", {
                requestId,
                attemptNo,
                retriedAfterOverflow,
            });

            return { ok: true, response, retriedAfterOverflow, attemptNo };
        };

        let chatSlot: ChatRequestSlotLease | undefined;
        try {
            chatSlot = await this.acquireChatRequestSlot(requestId, requestQueueTimeoutMs, token, {
                key: source.key,
                // nodividin serves one request per window at a time; the shared queue holds the rest.
                maxActive: subagentProviderForSource(source) === "local" || nodividin ? 1 : REMOTE_PARALLEL_REQUESTS,
            });
        } catch (error) {
            const cancelled = token.isCancellationRequested || error instanceof vscode.CancellationError;
            if (cancelled) {
                this.log("chat.queue.cancelled", {
                    requestId,
                    requestQueueTimeoutMs,
                });
            } else {
                this.logError("chat.queue.failed", error, { requestId, requestQueueTimeoutMs });
            }
            throw error;
        }
        try {
            if (openCodeGo) {
                await this.assertOpenCodeNotLimited(apiKey);
            }
            // DeepSeek materializes a compacted prefix's disk-cache asynchronously.
            // The first continuation round after a compaction would otherwise miss
            // twice (history rewrite + write not yet readable). Wait out the
            // remaining grace window so the tool-result round reuses the prefix.
            const isToolResultRound = processedMessages.length > 0
                && processedMessages[processedMessages.length - 1].content.some(
                    part => part instanceof vscode.LanguageModelToolResultPart
                );
            if (
                cacheWriteGraceMs > 0
                && cachePrompt
                && isDeepSeekEndpoint(serverUrl)
                && isToolResultRound
                && conversationScope
            ) {
                const compactionSentAt = this.lastCompactionSentAtByScope.get(conversationScope);
                if (compactionSentAt !== undefined) {
                    this.lastCompactionSentAtByScope.delete(conversationScope);
                    const remaining = cacheWriteGraceMs - (Date.now() - compactionSentAt);
                    if (remaining > 0) {
                        this.log("chat.request.cache_write_grace", {
                            requestId,
                            waitMs: remaining,
                            compactionAgeMs: Date.now() - compactionSentAt,
                        });
                        await waitForRetry(remaining);
                    }
                }
            }

            const runAttemptWithToolCompatibility = async (
                sourceMessages: OpenAIChatMessage[]
            ): Promise<{ attempt: Extract<AttemptResult, { ok: true }>; usedMessages: OpenAIChatMessage[] }> => {
                let attempt = await attemptRequest(sourceMessages);
                let usedMessages = sourceMessages;

                if (
                    !attempt.ok &&
                    toolResultModeConfig === "auto" &&
                    activeToolResultMode === "tool" &&
                    this.isToolRoleCompatibilityError(attempt.status, attempt.errorText)
                ) {
                    console.warn("[Llama.cpp Provider] Falling back to user-style tool results for compatibility");
                    this.log("chat.tool_result_mode.fallback", {
                        requestId,
                        from: "tool",
                        to: "user",
                        status: attempt.status,
                        statusText: attempt.statusText,
                        errorExcerpt: this.errorExcerpt(attempt.errorText),
                    });
                    if (conversationScope) {
                        this.userToolResultScopes.delete(conversationScope);
                        this.userToolResultScopes.add(conversationScope);
                        if (this.userToolResultScopes.size > 256) {
                            const oldest = this.userToolResultScopes.values().next().value;
                            if (oldest !== undefined) {
                                this.userToolResultScopes.delete(oldest);
                            }
                        }
                    }
                    activeToolResultMode = "user";
                    usedMessages = convertForMode(activeToolResultMode);
                    attempt = await attemptRequest(usedMessages);
                }

                if (!attempt.ok) {
                    const retryHint = attempt.retriedAfterOverflow
                        ? "\nRetry after automatic compaction did not fit context."
                        : "";
                    // An empty balance rejects every attempt: report it instead of retrying.
                    const balance = detectBalanceFailure(
                        attempt.status,
                        attempt.errorText,
                        source.label ?? this.providerKindLabel(serverUrl)
                    );
                    if (balance) {
                        throw new ProviderBalanceError(balance);
                    }
                    // A used-up Go window refuses every request until it resets; the usage meters say which one.
                    if (openCodeGo && (attempt.status === 429 || (attempt.status === 403 && /limit|usage|quota/i.test(attempt.errorText)))) {
                        const limit = await this.openCodeBlockingLimit(apiKey);
                        if (limit) {
                            this.noteOpenCodeLimit(limit);
                            throw new SubscriptionLimitError("opencode", limit);
                        }
                    }
                    throw new Error(`Llama.cpp API error: ${attempt.status} ${attempt.statusText}${retryHint}${this.openCodeErrorDetail(openCode, attempt.errorText)}`);
                }

                return { attempt, usedMessages };
            };

            let continuationRetryCount = 0;
            let consecutiveToolCallOnlyTurns = 0;
            let toolCallRepairRetryCount = 0;
            let reasoningLoopRetryCount = 0;
            let reasoningLoopDetected = false;
            // Reset per-turn counters — they must reflect only THIS turn's
            // activity, not the accumulated history.
            this.lastToolExecutionErrorCount = 0;
            this.lastToolExecutionErrorDetails = [];
            const reliabilityMetrics: ToolCallReliabilityMetrics = {
                accepted: 0,
                repaired: 0,
                rejected: 0,
                unknownTool: 0,
                schemaRejected: 0,
                loopDetected: Boolean(toolLoopDetection),
            };
            const mergeReliabilityMetrics = (metrics: ToolCallReliabilityMetrics): void => {
                reliabilityMetrics.accepted += metrics.accepted;
                reliabilityMetrics.repaired += metrics.repaired;
                reliabilityMetrics.rejected += metrics.rejected;
                reliabilityMetrics.unknownTool += metrics.unknownTool;
                reliabilityMetrics.schemaRejected += metrics.schemaRejected;
                reliabilityMetrics.loopDetected ||= metrics.loopDetected;
            };
            let sourceMessages = convertForMode(activeToolResultMode);
            let finalAttempt: Extract<AttemptResult, { ok: true }> | undefined;
            let accumulatedServerUsage: ChatTokenUsage | undefined;
            let modelTurns = 0;

            while (true) {
                const { attempt, usedMessages } = await runAttemptWithToolCompatibility(sourceMessages);
                modelTurns += 1;
                sourceMessages = usedMessages;

                if (!attempt.response.body) {
                    throw new Error("No response body from Llama.cpp API");
                }

                let roundOutputChars = 0;
                let roundThinkingChars = 0;
                let roundToolCallParts = 0;
                const reasoningRepetitionDetector = reasoningLoopProtection
                    ? new ReasoningRepetitionDetector({
                        minTotalChars: reasoningLoopMinChars,
                        minRepeatedChars: Math.max(1024, Math.floor(reasoningLoopMinChars * 0.75)),
                    })
                    : undefined;

                let responseBody = attempt.response.body;
                let streamLogTask: Promise<void> | undefined;
                let streamCaptureStop: vscode.CancellationTokenSource | undefined;
                if (this.logger?.shouldLogStreamChunks()) {
                    const [processingStream, loggingStream] = responseBody.tee();
                    responseBody = processingStream;
                    streamCaptureStop = new vscode.CancellationTokenSource();
                    streamLogTask = this.captureRawStream(loggingStream, requestId, token, streamCaptureStop.token);
                    this.log("chat.stream.capture_started", {
                        requestId,
                        attemptNo: attempt.attemptNo,
                    });
                }

                const measuredProgress: Progress<LanguageModelResponsePart> = {
                    report: part => {
                        emittedParts += 1;
                        const emittedThinkingText = this.getEmittedThinkingText(part);
                        if (emittedThinkingText !== undefined) {
                            thinkingChars += emittedThinkingText.length;
                            roundThinkingChars += emittedThinkingText.length;
                            if (emittedThinkingText.length > 0 && firstOutputAt === undefined) {
                                firstOutputAt = Date.now();
                            }
                        } else if (part instanceof vscode.LanguageModelTextPart) {
                            outputChars += part.value.length;
                            roundOutputChars += part.value.length;
                            if (part.value.length > 0 && firstOutputAt === undefined) {
                                firstOutputAt = Date.now();
                            }
                        } else if (part instanceof vscode.LanguageModelToolCallPart) {
                            emittedToolCallParts += 1;
                            roundToolCallParts += 1;
                        } else if (this.isThinkingResponsePart(part)) {
                            const thinkingText = this.getThinkingPartText(part);
                            thinkingChars += thinkingText.length;
                            roundThinkingChars += thinkingText.length;
                            if (thinkingText.length > 0 && firstOutputAt === undefined) {
                                firstOutputAt = Date.now();
                            }
                        }
                        progress.report(part);
                    },
                };

                // Hard safety net: never let one request run more than
                // maxModelTurnsPerRequest model rounds, even when every retry
                // path (repair, empty-retry, tool-call nudge) keeps continuing.
                const stopAfterMaxTurns = (): boolean => {
                    if (modelTurns <= maxModelTurnsPerRequest) {
                        return false;
                    }
                    finalAttempt = attempt;
                    const stopText = `[agent loop guard] Stopped after ${maxModelTurnsPerRequest} model rounds without a final text answer; see the latest log for details.`;
                    measuredProgress.report(new vscode.LanguageModelTextPart(stopText));
                    this.log("chat.response.max_turns_stop", {
                        requestId,
                        attemptNo: attempt.attemptNo,
                        toolResultMode: activeToolResultMode,
                        maxModelTurnsPerRequest,
                        modelTurns,
                        emittedParts,
                        emittedToolCallParts,
                        outputChars,
                        thinkingChars,
                    });
                    return true;
                };

                this.configureToolCallReliability(cappedToolConfig.tools, {
                    repairEnabled: toolCallRepairEnabled,
                    validateSchema: validateToolCallSchema,
                });
                let roundServerUsage: ChatTokenUsage | undefined;
                try {
                    // Tell the base stream handler which setting actually lifts
                    // max_tokens so its stop hint does not mislead the user.
                    this.outputLimitHintSetting = resolvedFamily === "deepseek"
                        ? "llamacpp.deepSeekDefaultMaxOutputTokens"
                        : "llamacpp.maxOutputTokensCap";
                    roundServerUsage = await this.processStreamingResponse(
                        responseBody,
                        measuredProgress,
                        token,
                        text => {
                            const detection = reasoningRepetitionDetector?.append(text);
                            if (detection) {
                                throw new ReasoningRepetitionError(detection);
                            }
                        }
                    );
                    await streamLogTask;
                    streamCaptureStop?.dispose();
                    mergeReliabilityMetrics(this.consumeToolCallReliabilityMetrics());
                } catch (error) {
                    streamCaptureStop?.cancel();
                    await streamLogTask;
                    streamCaptureStop?.dispose();
                    mergeReliabilityMetrics(this.consumeToolCallReliabilityMetrics());
                    if (error instanceof ReasoningRepetitionError) {
                        reasoningLoopDetected = true;
                        const canRetryReasoning =
                            reasoningLoopRetryCount < reasoningLoopRetryMaxAttempts
                            && roundOutputChars === 0
                            && roundToolCallParts === 0
                            && !token.isCancellationRequested;
                        this.log("chat.reasoning.repetition_detected", {
                            requestId,
                            attemptNo: attempt.attemptNo,
                            totalChars: error.detection.totalChars,
                            repeatedChars: error.detection.repeatedChars,
                            unitChars: error.detection.unitChars,
                            repetitions: error.detection.repetitions,
                            roundOutputChars,
                            roundThinkingChars,
                            roundToolCallParts,
                            retryCount: reasoningLoopRetryCount,
                            retryLimit: reasoningLoopRetryMaxAttempts,
                            willRetry: canRetryReasoning,
                        });

                        if (!canRetryReasoning) {
                            finalAttempt = attempt;
                            measuredProgress.report(new vscode.LanguageModelTextPart(
                                "[reasoning loop guard] Repetitive private reasoning was stopped before it could consume the remaining output budget. Run Compact Conversation or retry from the last verified state."
                            ));
                            this.log("chat.reasoning.repetition_stopped", {
                                requestId,
                                attemptNo: attempt.attemptNo,
                                retryCount: reasoningLoopRetryCount,
                                retryLimit: reasoningLoopRetryMaxAttempts,
                            });
                            break;
                        }

                        reasoningLoopRetryCount += 1;
                        const recoveryPrompt: OpenAIChatMessage = {
                            role: "user",
                            ephemeral: true,
                            content: [
                                "An internal reasoning repetition loop was detected and stopped.",
                                "Continue from the compacted verified state and complete the next concrete step.",
                                "Do not reproduce the previous private reasoning or discuss the loop unless it blocks the task.",
                            ].join("\n"),
                        };
                        const recoverySource = [...sourceMessages, recoveryPrompt];
                        const recoveryBefore = await countMessages(recoverySource);
                        const recoveryTarget = Math.max(1, Math.min(softInputTarget, recoveryBefore.tokens));
                        const recoveryCompacted = await compactWithCurrentMemory(
                            recoverySource,
                            recoveryTarget,
                            "Conversation summary (reasoning-loop recovery)",
                            "reasoning-loop",
                            true
                        );
                        sourceMessages = recoveryCompacted.messages;
                        void this.saveCompactionSnapshot({
                            requestId,
                            cause: "reasoning-loop",
                            targetTokens: recoveryTarget,
                            before: {
                                messageCount: recoverySource.length,
                                tokenEstimate: recoveryBefore.tokens,
                                chars: this.messageChars(recoverySource),
                            },
                            after: {
                                messageCount: sourceMessages.length,
                                tokenEstimate: recoveryCompacted.counted.tokens,
                                chars: this.messageChars(sourceMessages),
                            },
                            messages: sourceMessages,
                        });
                        this.log("chat.reasoning.repetition_retry", {
                            requestId,
                            attemptNo: attempt.attemptNo,
                            retryCount: reasoningLoopRetryCount,
                            beforeMessages: recoverySource.length,
                            afterMessages: sourceMessages.length,
                            beforeTokens: recoveryBefore.tokens,
                            afterTokens: recoveryCompacted.counted.tokens,
                        });
                        if (stopAfterMaxTurns()) {
                            break;
                        }
                        continue;
                    }
                    const canRetryToolCall =
                        error instanceof ToolCallValidationError &&
                        toolCallRepairEnabled &&
                        toolCallRepairRetryCount < toolCallRepairMaxAttempts &&
                        roundToolCallParts === 0 &&
                        !token.isCancellationRequested;
                    if (!canRetryToolCall) {
                        if (error instanceof ToolCallValidationError) {
                            this.log("chat.tools.validation_unrecoverable", {
                                requestId,
                                attemptNo: attempt.attemptNo,
                                kind: error.kind,
                                toolName: error.toolName,
                                reason: error.message,
                                roundOutputChars,
                                roundToolCallParts,
                                retryCount: toolCallRepairRetryCount,
                                retryLimit: toolCallRepairMaxAttempts,
                                repairEnabled: toolCallRepairEnabled,
                                cancelled: token.isCancellationRequested,
                            });
                            // Other calls of this round already reached the caller, so the request cannot be
                            // repeated. Keep the turn: those calls run, and the model reads why this one did not.
                            if (roundToolCallParts > 0 && !token.isCancellationRequested) {
                                measuredProgress.report(new vscode.LanguageModelTextPart(
                                    `\n[tool call guard] The ${error.toolName ?? "tool"} call was not run: ${error.message}. Call it again with arguments that follow its schema.`
                                ));
                                this.log("chat.tools.validation_skipped", {
                                    requestId,
                                    attemptNo: attempt.attemptNo,
                                    kind: error.kind,
                                    toolName: error.toolName,
                                    reason: error.message,
                                    roundToolCallParts,
                                });
                                finalAttempt = attempt;
                                break;
                            }
                        }
                        throw error;
                    }

                    toolCallRepairRetryCount += 1;
                    const allowedNames = (cappedToolConfig.tools ?? [])
                        .map(tool => tool.function.name)
                        .slice(0, 32)
                        .join(", ");
                    this.log("chat.tools.validation_retry", {
                        requestId,
                        attemptNo: attempt.attemptNo,
                        retry: toolCallRepairRetryCount,
                        kind: error.kind,
                        toolName: error.toolName,
                        reason: error.message,
                        roundOutputChars,
                        roundToolCallParts,
                    });
                    sourceMessages = [
                        ...sourceMessages,
                        {
                            role: "user",
                            ephemeral: true,
                            content: [
                                "Your previous tool call was rejected before execution.",
                                `Reason: ${error.message}`,
                                `Available tools: ${allowedNames || "none"}.`,
                                "Some partial text may already have been streamed; do not repeat it.",
                                "Retry once with only the corrected tool call: use an exact available tool name and a valid JSON object that follows its schema. Do not repeat the malformed call.",
                            ].join("\n"),
                        },
                    ];
                    if (stopAfterMaxTurns()) {
                        break;
                    }
                    continue;
                }

                if (roundServerUsage) {
                    accumulatedServerUsage = accumulatedServerUsage
                        ? mergeChatTokenUsage(accumulatedServerUsage, roundServerUsage)
                        : roundServerUsage;
                }

                if (
                    roundOutputChars === 0 &&
                    roundToolCallParts === 0 &&
                    !token.isCancellationRequested &&
                    emptyResponseAutoRetry &&
                    continuationRetryCount < emptyResponseAutoRetryMaxAttempts
                ) {
                    continuationRetryCount += 1;
                    this.log("chat.response.empty_output_autoretry", {
                        requestId,
                        attemptNo: attempt.attemptNo,
                        toolResultMode: activeToolResultMode,
                        continuationRetryCount,
                        emptyResponseAutoRetryMaxAttempts,
                        emittedParts,
                        emittedToolCallParts,
                        thinkingChars,
                    });

                    sourceMessages = [
                        ...sourceMessages,
                        {
                            role: "user",
                            ephemeral: true,
                            content: emptyResponseContinuationPrompt,
                        },
                    ];
                    if (stopAfterMaxTurns()) {
                        break;
                    }
                    continue;
                }

                if (roundOutputChars === 0 && roundToolCallParts === 0 && !token.isCancellationRequested) {
                    const fallbackText =
                        "No text response was produced by the model for this turn. See the latest log for details.";
                    measuredProgress.report(new vscode.LanguageModelTextPart(fallbackText));
                    this.log("chat.response.empty_output_fallback", {
                        requestId,
                        attemptNo: attempt.attemptNo,
                        toolResultMode: activeToolResultMode,
                        continuationRetryCount,
                        emittedParts,
                        emittedToolCallParts,
                        thinkingChars,
                    });
                } else if (roundOutputChars === 0 && roundToolCallParts > 0) {
                    consecutiveToolCallOnlyTurns += 1;
                    const shouldContinue =
                        toolCallOnlyAutoretry &&
                        consecutiveToolCallOnlyTurns >= toolCallOnlyAutoretryThreshold &&
                        !token.isCancellationRequested;

                    this.log("chat.response.empty_output_with_tool_calls", {
                        requestId,
                        attemptNo: attempt.attemptNo,
                        toolResultMode: activeToolResultMode,
                        continuationRetryCount,
                        emittedParts,
                        emittedToolCallParts,
                        thinkingChars,
                        roundThinkingChars,
                        consecutiveToolCallOnlyTurns,
                        toolCallOnlyContinuation: shouldContinue,
                    });

                    if (shouldContinue) {
                        consecutiveToolCallOnlyTurns = 0;
                        this.log("chat.response.tool_call_only_continue", {
                            requestId,
                            attemptNo: attempt.attemptNo,
                            toolResultMode: activeToolResultMode,
                            emittedParts,
                            emittedToolCallParts,
                        });
                        sourceMessages = [
                            ...sourceMessages,
                            {
                                role: "user",
                                ephemeral: true,
                                content: TOOL_CALL_CONTINUATION_PROMPT,
                            },
                        ];
                        if (stopAfterMaxTurns()) {
                            break;
                        }
                        continue;
                    }
                } else {
                    // Text was produced; reset the tool-call-only counter.
                    consecutiveToolCallOnlyTurns = 0;
                }

                finalAttempt = attempt;
                break;
            }

            if (!finalAttempt) {
                throw new Error("No final chat attempt result available");
            }

            const finishedAt = Date.now();
            const firstTokenLatencyMs = firstOutputAt === undefined ? undefined : firstOutputAt - turnStartedAt;
            const generationMs = firstOutputAt === undefined ? 0 : Math.max(1, finishedAt - firstOutputAt);
            const estimatedOutputTokens = Math.ceil(Math.max(0, outputChars) / 4);
            const tokensPerSecond = generationMs > 0 ? Number((estimatedOutputTokens / (generationMs / 1000)).toFixed(2)) : undefined;
            const queueWaitMs = chatSlot.waitMs;
            const estimatedPromptTokens = (latestContextUsage?.messageTokensAfterCompact ?? 0) +
                (latestContextUsage?.toolTokens ?? 0);
            const reportedUsage = accumulatedServerUsage ?? estimateChatTokenUsage(
                estimatedPromptTokens,
                outputChars + thinkingChars
            );
            const usageSource = accumulatedServerUsage ? "server" : "estimate";
            const promptCacheUsage = calculatePromptCacheUsage(reportedUsage);

            // Self-calibrate the heuristic token counter using server-reported
            // prompt_tokens.  An exponential moving average (α=0.3) keeps the
            // factor stable across turns while adapting to conversation drift.
            if (accumulatedServerUsage && reportedUsage.prompt_tokens > 0) {
                const messageTokens = latestContextUsage?.messageTokensAfterCompact ?? 0;
                if (messageTokens > 0) {
                    const toolTokens = latestContextUsage?.toolTokens ?? 0;
                    const serverMessageTokens = Math.max(1, reportedUsage.prompt_tokens - toolTokens);
                    const ratio = serverMessageTokens / Math.max(1, messageTokens);
                    const previousFactor = this.heuristicCalibration;
                    const observedFactorTarget = Math.max(0.2, Math.min(3.0, previousFactor * ratio));
                    this.heuristicCalibration = updateHeuristicCalibration(previousFactor, ratio);
                    this.log("chat.heuristic.calibrate", {
                        requestId,
                        previousFactor: +previousFactor.toFixed(3),
                        newFactor: +this.heuristicCalibration.toFixed(3),
                        ratio: +ratio.toFixed(3),
                        observedFactorTarget: +observedFactorTarget.toFixed(3),
                        serverTokens: reportedUsage.prompt_tokens,
                        messageEstimate: messageTokens,
                    });
                }
            }

            progress.report(vscode.LanguageModelDataPart.text(JSON.stringify(reportedUsage), "usage"));
            this.log("chat.response.usage", {
                requestId,
                attemptNo: finalAttempt.attemptNo,
                source: usageSource,
                usage: reportedUsage,
                promptCache: promptCacheUsage,
            });

            const previousTurnCompacted = conversationScope
                ? this.lastTurnCompactedByScope.get(conversationScope) ?? false
                : false;
            if (conversationScope) {
                this.lastTurnCompactedByScope.set(conversationScope, latestAutoCompacted);
            }
            const previousCacheBackend = conversationScope
                ? this.lastCacheBackendByScope.get(conversationScope)
                : undefined;
            const cacheDiagnostics = usageSource === "server"
                ? buildCacheDiagnostics({
                    provider: isDeepSeekEndpoint(serverUrl)
                        ? "deepseek"
                        : isCloudflareWorkersAiBase(serverUrl)
                            ? "cloudflare"
                            : isOpenCodeBase(serverUrl)
                                ? "opencode"
                                : "local",
                    modelId: requestModelId,
                    requestId,
                    usage: promptCacheUsage,
                    prefix: latestCachePrefix,
                    autoCompacted: latestAutoCompacted,
                    previousTurnCompacted,
                    firstRequestSinceStartup: isFirstRequestForScope,
                    backend: {
                        currentVia: latestBackendVia,
                        previousVia: previousCacheBackend?.via,
                        currentCfPop: latestBackendCfPop,
                        previousCfPop: previousCacheBackend?.cfPop,
                        // Accumulated usage from an internal retry/continuation is
                        // not comparable with a single previous request.
                        previousPromptTokens: modelTurns === 1
                            ? previousCacheBackend?.promptTokens
                            : undefined,
                    },
                })
                : undefined;

            if (conversationScope && usageSource === "server") {
                this.lastCacheBackendByScope.set(conversationScope, {
                    via: latestBackendVia,
                    cfPop: latestBackendCfPop,
                    promptTokens: modelTurns === 1 ? reportedUsage.prompt_tokens : undefined,
                });
            }

            if (cacheDiagnostics) {
                this.log("chat.cache.report", cacheDiagnostics);
            }

            const metrics: LlamaChatTurnMetrics = {
                requestId,
                modelId: model.id,
                providerKind: this.providerKindLabel(serverUrl),
                lifecyclePhase: "completed",
                conversationKey: typeof options.modelOptions?._conversationId === "string"
                    ? this.shortHash(options.modelOptions._conversationId)
                    : undefined,
                durationMs: finishedAt - turnStartedAt,
                startedAtMs: turnStartedAt,
                gapSinceLastResponseMs,
                hostTokenCountCalls,
                messageCount: messages.length,
                queueWaitMs,
                gapKind: gapSinceLastResponseMs !== undefined
                    ? (isToolRound ? "tool" : "user")
                    : undefined,
                firstTokenLatencyMs,
                emittedParts,
                outputChars,
                thinkingChars,
                estimatedOutputTokens,
                outputTokens: reportedUsage.completion_tokens,
                tokensPerSecond,
                promptTokens: reportedUsage.prompt_tokens,
                cachedPromptTokens: promptCacheUsage?.cachedTokens,
                promptCacheHitPercent: promptCacheUsage?.hitPercent,
                cacheMissReason: cacheDiagnostics?.reason,
                cacheMissDetail: cacheDiagnostics?.detail,
                prefixIdenticalMessageCount: latestCachePrefix?.identicalMessagePrefix,
                prefixPreviousMessageCount: latestCachePrefix?.previousMessageCount,
                prefixReusableMessagePercent: latestCachePrefix?.reusableMessagePercent,
                prefixStaticFieldsMatch: latestCachePrefix?.staticFieldsMatch,
                prefixToolsMatch: latestCachePrefix?.toolsMatch,
                backendVia: latestBackendVia ?? undefined,
                backendCfPop: latestBackendCfPop ?? undefined,
                backendTraceId: latestBackendTraceId ?? undefined,
                modelTurns,
                usageEstimated: !accumulatedServerUsage,
                retriedAfterOverflow: finalAttempt.retriedAfterOverflow,
                toolCalls: emittedToolCallParts,
                repairedToolCalls: reliabilityMetrics.repaired,
                rejectedToolCalls: reliabilityMetrics.rejected,
                schemaRejectedToolCalls: reliabilityMetrics.schemaRejected,
                toolCallRepairRetries: toolCallRepairRetryCount,
                toolLoopDetected: reliabilityMetrics.loopDetected,
                reasoningLoopDetected,
                reasoningLoopRetries: reasoningLoopRetryCount,
                toolExecutionErrors: this.lastToolExecutionErrorCount,
                toolExecutionErrorDetails: this.lastToolExecutionErrorDetails.length > 0
                    ? this.lastToolExecutionErrorDetails
                    : undefined,
            };

            this.log("chat.turn.complete", {
                requestId,
                attemptNo: finalAttempt.attemptNo,
                retriedAfterOverflow: finalAttempt.retriedAfterOverflow,
                continuationRetryCount,
                toolCallReliability: reliabilityMetrics,
                toolCallRepairRetryCount,
                toolResultMode: activeToolResultMode,
                // A gateway's own accounting: OpenCode reports the charge and, on Go, the share of the monthly allowance.
                costUsd: accumulatedServerUsage?.cost_usd,
                allowanceUsd: accumulatedServerUsage?.allowance_usd,
                // chat.context.usage of the same request already logged the context; only its totals are repeated here.
                contextUsage: latestContextUsage
                    ? {
                        estimatedUsedTokens: latestContextUsage.estimatedUsedTokens,
                        estimatedUsagePercent: latestContextUsage.estimatedUsagePercent,
                        messageTokensAfterCompact: latestContextUsage.messageTokensAfterCompact,
                        autoCompacted: latestContextUsage.autoCompacted,
                        hardCompacted: latestContextUsage.hardCompacted,
                        tokenCountSource: latestContextUsage.tokenCountSource,
                    }
                    : undefined,
                metrics,
            });

            if (this.isLocalServerSource(source)) {
                // A served request is the strongest proof the server is back.
                this.localProbeBackoff.succeeded();
            }
            this._onDidCompleteChatTurn.fire(metrics);
            if (metrics.providerKind === "deepseek") {
                // The balance moved with this billable turn; the refresh has its own TTL guard.
                void this.refreshDeepSeekBalance();
            }
            if (conversationScope) {
                this.lastResponseEndedAtByScope.set(conversationScope, Date.now());
            }
        } catch (err) {
            const cancelled = token.isCancellationRequested || err instanceof vscode.CancellationError;
            if (cancelled) {
                this.log("chat.turn.cancelled", {
                    requestId,
                    durationMs: Date.now() - turnStartedAt,
                    emittedParts,
                    outputChars,
                    thinkingChars,
                });
            } else if (detectBalanceError(err, source.label ?? this.providerKindLabel(serverUrl))) {
                // Empty balance: answering completes the request, so the host does not retry
                // a call that cannot succeed until the account is topped up.
                const balance = detectBalanceError(err, source.label ?? this.providerKindLabel(serverUrl))!;
                this.log("chat.turn.balance_exhausted", {
                    requestId,
                    provider: balance.providerLabel,
                    status: balance.status,
                    modelId: model.id,
                });
                reportBalanceNotice(progress, balance);
                // The account is out of balance right now: update the cached value at once.
                void this.refreshDeepSeekBalance(true);
                return;
            } else if (err instanceof SubscriptionLimitError) {
                // A used-up subscription window: the notice and its signal let the chat wait for the reset.
                this.log("chat.turn.limit_reached", {
                    requestId,
                    provider: err.provider,
                    window: err.match?.window,
                    resetAt: err.match?.resetAt?.toISOString(),
                    modelId: model.id,
                });
                reportLimitNotice(progress, err.provider, err.match, err.message);
                return;
            } else {
                this.logError("chat.turn.failed", err, { requestId });
                console.error("[Llama.cpp Provider] Chat request failed", err);
                // Surface the failure to the session report / live panel: failed
                // turns were previously invisible there, so tool/API problems
                // "quietly passed" without a trace in the dashboard.
                const failedMetrics: LlamaChatTurnMetrics = {
                    requestId,
                    modelId: model.id,
                    providerKind: this.providerKindLabel(serverUrl),
                    lifecyclePhase: "failed",
                    terminalDetail: err instanceof Error ? err.message : String(err),
                    conversationKey: typeof options.modelOptions?._conversationId === "string"
                        ? this.shortHash(options.modelOptions._conversationId)
                        : undefined,
                    durationMs: Date.now() - turnStartedAt,
                    startedAtMs: turnStartedAt,
                    queueWaitMs: chatSlot?.waitMs ?? 0,
                    emittedParts: 0,
                    outputChars: 0,
                    thinkingChars: 0,
                    estimatedOutputTokens: 0,
                    outputTokens: 0,
                    promptTokens: 0,
                    cachedPromptTokens: 0,
                    repairedToolCalls: 0,
                    rejectedToolCalls: 0,
                    schemaRejectedToolCalls: 0,
                    toolCallRepairRetries: 0,
                    toolLoopDetected: false,
                    toolCalls: 0,
                    delegatedToolCalls: 0,
                    catalogToolCalls: 0,
                    usageEstimated: true,
                    retriedAfterOverflow: false,
                    modelTurns: 1,
                };
                this._onDidCompleteChatTurn.fire(failedMetrics);
            }
            throw err;
        } finally {
            chatSlot?.release();
        }
    }

    /**
     * Retrieves the configured server URL from secrets.
     * Falls back to default localhost URL if not configured.
     *
     * @returns Promise resolving to the server URL.
     */
    private async getServerUrl(): Promise<string> {
        const configuredUrl = this.getExplicitConfiguredServerUrl();
        if (configuredUrl) {
            return configuredUrl;
        }

        const secretUrl = (await this.secrets.get("llamacpp.serverUrl")) || "";
        return this.normalizeServerUrl(secretUrl || DEFAULT_SERVER_URL);
    }

    /**
     * Retrieves the optional API key from secrets.
     * Returns undefined if no API key is configured.
     *
     * @returns Promise resolving to the API key or undefined.
     */
    private async getApiKey(): Promise<string | undefined> {
        return await this.secrets.get("llamacpp.apiKey");
    }

    /** A workspace URL may override the primary endpoint, but it cannot redirect its global key. */
    private async getPrimaryApiKeyForServerUrl(serverUrl: string): Promise<string | undefined> {
        const globalUrl = this.getConfig().inspect<string>("serverUrl")?.globalValue;
        const trustedUrl = typeof globalUrl === "string" && globalUrl.trim()
            ? globalUrl
            : (await this.secrets.get("llamacpp.serverUrl")) || DEFAULT_SERVER_URL;
        const credentialScope = (value: string): string | undefined => {
            try {
                const url = new URL(value);
                if ((url.protocol !== "http:" && url.protocol !== "https:")
                    || url.username || url.password || url.search || url.hash) {
                    return undefined;
                }
                return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
            } catch {
                return undefined;
            }
        };
        const trustedScope = credentialScope(trustedUrl);
        return trustedScope && credentialScope(serverUrl) === trustedScope
            ? this.getApiKey()
            : undefined;
    }

    private async getDeepSeekApiKey(): Promise<string | undefined> {
        const dedicated = await this.secrets.get("llamacpp.deepSeekApiKey");
        if (dedicated) {
            return dedicated;
        }
        const serverUrl = await this.getServerUrl();
        return this.isDeepSeekServer(serverUrl)
            ? this.getPrimaryApiKeyForServerUrl(serverUrl)
            : undefined;
    }

    /** Resolves the credential used for summaries sent to the official DeepSeek API. */
    async getCompactionDeepSeekApiKey(): Promise<string | undefined> {
        return (await this.getDeepSeekApiKey())?.trim() || undefined;
    }

    /**
     * Live DeepSeek account balance from the official `GET /user/balance`
     * endpoint. Cached for 60 seconds; fails silently when no API key is
     * configured or the endpoint is unreachable.
     */
    get deepSeekBalanceSummary(): string | undefined {
        return this.deepSeekBalance?.summary;
    }

    async refreshDeepSeekBalance(force = false): Promise<string | undefined> {
        if (
            !force
            && this.deepSeekBalance
            && Date.now() - this.deepSeekBalance.fetchedAt < 60_000
        ) {
            return this.deepSeekBalance.summary;
        }
        if (this.deepSeekBalanceInflight) {
            return this.deepSeekBalanceInflight;
        }
        this.deepSeekBalanceInflight = (async () => {
            const configuredUrl = await this.getServerUrl();
            const serverUrl = isDeepSeekEndpoint(configuredUrl) ? configuredUrl : DEEPSEEK_SERVER_URL;
            const apiKey = await this.getDeepSeekApiKey();
            if (!apiKey) {
                return undefined;
            }
            try {
                const endpoint = `${serverUrl}/user/balance`;
                const response = await this.httpTransport.request(endpoint, {
                    method: "GET",
                    headers: {
                        "User-Agent": this.userAgent,
                        "Accept": "application/json",
                        "Authorization": `Bearer ${apiKey}`,
                    },
                }, 10_000);
                if (!response.ok) {
                    return undefined;
                }
                const body = await response.json() as {
                    is_available?: boolean;
                    balance_infos?: Array<{
                        currency?: string;
                        total_balance?: string;
                        granted_balance?: string;
                        topped_up_balance?: string;
                    }>;
                };
                const infos = Array.isArray(body.balance_infos) ? body.balance_infos : [];
                if (infos.length === 0) {
                    return undefined;
                }
                const summary = infos
                    .map(info => `${info.total_balance ?? "0"} ${info.currency ?? ""}`.trim())
                    .filter(Boolean)
                    .join(" · ");
                this.deepSeekBalance = { summary, fetchedAt: Date.now() };
                this.log("deepseek.balance.refreshed", { summary });
                return summary;
            } catch (error) {
                this.log("deepseek.balance.failed", {
                    error: error instanceof Error ? error.message : String(error),
                });
                return undefined;
            } finally {
                this.deepSeekBalanceInflight = undefined;
            }
        })();
        return this.deepSeekBalanceInflight;
    }

    /**
     * Fetches the list of available models from the Llama.cpp server.
      * Makes a GET request to the provider model-list endpoint.
     *
     * @param serverUrl - The base URL of the Llama.cpp server.
     * @param apiKey - Optional API key for authentication.
     * @returns Promise resolving to an array of model objects.
     */
    private async fetchModels(serverUrl: string, apiKey?: string): Promise<LlamaCppModelInfo[]> {
        const headers: Record<string, string> = {
              "User-Agent": isOpenCodeBase(serverUrl) ? openCodeHeaders(this.userAgent, undefined)["User-Agent"] : this.userAgent,
              "Accept": "application/json",
        };
        if (apiKey) {
            headers["Authorization"] = `Bearer ${apiKey}`;
        }

        const endpoint = this.getModelsEndpoint(serverUrl);

        this.log("models.http.send", {
            endpoint,
            headers: this.redactHeaders(headers),
        });

        const response = await this.fetchWithTimeout(
            endpoint,
            {
                method: "GET",
                headers,
            },
            this.getModelDiscoveryTimeoutMs()
        );

        this.log("models.http.response", {
            status: response.status,
            statusText: response.statusText,
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch models: ${response.status} ${response.statusText}`);
        }

        const data = (await response.json()) as { data?: unknown[]; models?: unknown[]; result?: unknown[]; items?: unknown[] };
        if (isOpenCodeBase(serverUrl)) {
            // OpenCode's list carries limits, reasoning levels and input kinds per model; it has no /props.
            const offered = normalizeOpenCodeModelList(this.getConfig().get("openCodeModels"));
            return parseOpenCodeCatalog(getModelCatalogEntries(data))
                .filter(model => isOpenCodeModelOffered(model.id, offered));
        }
        const descriptors = Array.isArray(data.models)
            ? data.models.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
            : [];
        const serverModalities = await this.fetchServerModalities(serverUrl, headers);
        // Cloudflare Workers AI returns its catalog under the REST envelope
        // key `result` (GET /ai/models/search), OpenAI and llama.cpp use `data`.
        const rawModels = getModelCatalogEntries(data);

        return rawModels.flatMap(item => {
            if (!item || typeof item !== "object") {
                return [];
            }

            const obj = item as Record<string, unknown>;
            const modelMeta = obj.meta && typeof obj.meta === "object" ? (obj.meta as Record<string, unknown>) : undefined;
            const id = pickModelCatalogId(obj, serverUrl);

            if (!id || id.trim().length === 0) {
                return [];
            }

            const normalizedId = id.trim();
            const descriptor = descriptors.find(candidate => {
                const candidateId =
                    typeof candidate.id === "string"
                        ? candidate.id
                        : typeof candidate.model === "string"
                          ? candidate.model
                          : typeof candidate.name === "string"
                            ? candidate.name
                            : undefined;
                return candidateId?.trim() === normalizedId;
            });

            const aliases = Array.isArray(obj.aliases)
                ? obj.aliases.filter((alias): alias is string => typeof alias === "string")
                : undefined;
            const contextLengthCandidates: unknown[] = [
                obj["n_ctx_runtime"],
                obj["n_ctx"],
                obj["num_ctx"],
                obj["context_length"],
                obj["context_window"],
                obj["contextWindow"],
                obj["contextLength"],
                obj["max_context_window"],
                obj["max_context_tokens"],
                obj["top_provider"] && typeof obj["top_provider"] === "object"
                    ? (obj["top_provider"] as Record<string, unknown>)["context_length"] : undefined,
                obj["max_context_length"],
                obj["n_ctx_train"],
                modelMeta?.["n_ctx_runtime"],
                modelMeta?.["n_ctx"],
                modelMeta?.["num_ctx"],
                modelMeta?.["context_length"],
                modelMeta?.["context_window"],
                modelMeta?.["max_context_length"],
                modelMeta?.["n_ctx_train"],
            ];

            let contextLength: number | undefined;
            for (const candidate of contextLengthCandidates) {
                const parsed = this.parsePositiveInt(candidate);
                if (parsed !== undefined) {
                    contextLength = this.clampInt(parsed, 4096, Number.MAX_SAFE_INTEGER, DEFAULT_CONTEXT_LENGTH);
                    break;
                }
            }

            const meta = modelMeta as LlamaCppModelInfo["meta"] | undefined;

            const rawCapabilities = Array.isArray(obj.capabilities)
                ? obj.capabilities
                : Array.isArray(descriptor?.capabilities)
                  ? descriptor.capabilities
                  : [];
            const capabilities = rawCapabilities.filter((value): value is string => typeof value === "string");
            const rawModalities =
                obj.modalities && typeof obj.modalities === "object"
                    ? obj.modalities as Record<string, unknown>
                    : descriptor?.modalities && typeof descriptor.modalities === "object"
                      ? descriptor.modalities as Record<string, unknown>
                      : undefined;
            const modalities = {
                vision: rawModalities?.vision === true || serverModalities?.vision === true,
                audio: rawModalities?.audio === true || serverModalities?.audio === true,
            };

            return [{ id: normalizedId, aliases, contextLength, capabilities, modalities, meta }];
        });
    }

    private async fetchServerModalities(
        serverUrl: string,
        headers: Record<string, string>
    ): Promise<LlamaCppModelInfo["modalities"] | undefined> {
        if (this.isDeepSeekServer(serverUrl)) {
            return undefined;
        }

        const endpoint = `${serverUrl}/props`;
        try {
            const response = await this.fetchWithTimeout(
                endpoint,
                { method: "GET", headers },
                this.getModelDiscoveryTimeoutMs()
            );
            if (!response.ok) {
                this.log("models.modalities.props_unavailable", {
                    endpoint,
                    status: response.status,
                    statusText: response.statusText,
                });
                return undefined;
            }

            const body = await response.json() as Record<string, unknown>;
            const rawModalities = body.modalities;
            if (!rawModalities || typeof rawModalities !== "object") {
                return undefined;
            }

            const modalities = rawModalities as Record<string, unknown>;
            const result = {
                vision: modalities.vision === true,
                audio: modalities.audio === true,
            };
            this.log("models.modalities.detected", { endpoint, ...result });
            return result;
        } catch (error) {
            this.logError("models.modalities.props_failed", error, { endpoint });
            return undefined;
        }
    }

    private shouldProbeRuntimeSlots(serverUrl: string): boolean {
        return !this.isDeepSeekServer(serverUrl);
    }

    private async fetchWithTimeout(
        url: string,
        init: RequestInit,
        timeoutMs: number
    ): Promise<Response> {
        return this.httpTransport.request(url, init, timeoutMs);
    }
}
