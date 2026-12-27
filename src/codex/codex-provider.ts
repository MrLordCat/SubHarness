import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { prepareSharedHandoff, resolveProviderSwitchContextTokens, resolveSharedContextLimit, setFollowedCodexContext, sharedContextBudget } from "../context/provider-handoff";
import { isCleanedHistory, isHistoryReset, isProviderSwitch, isSubagentRun } from "../providers/provider-switch";

import { buildCacheDiagnostics } from "../context/cache-diagnostics";
import { calculatePromptCacheUsage } from "../context/usage";
import type { SubscriptionObservation } from "../diagnostics/subscription-usage";
import { detectLimitError, LimitGate, type LimitMatch } from "../providers/limit-errors";
import { reportLimitNotice } from "../providers/limit-signal";
import type { LlamaLogSink } from "../logger";
import type { ProviderRuntimeMetrics } from "../provider-metrics";
import { RepeatedFailureLog } from "../repeated-failure-log";
import { PROVIDER_CONTINUATION_TTL_MS, PROVIDER_DURABLE_SESSION_TTL_MS, PROVIDER_PENDING_ROLLOVER_TTL_MS } from "../session-retention";
import { codexSubagentUseWhen, setSubagentModelProfiles } from "../subagent-guidance";
import { asRecord, formatShortResetTime, normalizeTurnIndex, truncate } from "../utils";
import { CodexAppServerClient, CodexAppServerError, isCodexCliAvailable, type CodexServerRequest } from "./app-server-client";
import {
	CODEX_DEFAULT_ACCOUNT,
	codexProviderLabel,
	codexAccountStateKey,
	decodeCodexAccountModelId,
	encodeCodexAccountModelId,
	type CodexAccountIdentity,
} from "./accounts";
import {
	codexModelsCachePath,
	readCodexModelsCache,
	resolveCodexFollowTarget,
	type CodexFollowTarget,
	type CodexModelContextWindow,
} from "./context-windows";
import {
	buildCodexDynamicTools,
	decodeCodexDynamicToolName,
	type CodexDynamicToolCallResponse,
	type CodexDynamicToolRuntimeSignature,
} from "./dynamic-tools";
import {
	estimateCodexInputTokens,
	createCodexConversationAnchor,
	convertCodexToolResult,
	collectPromptImagePaths,
	endsWithCodexUserPrompt,
	extractImageDataUrisFromText,
	findCodexToolContinuations,
	findCodexTurnTail,
	latestUserPromptText,
	matchCodexConversationTail,
	MAX_PROMPT_IMAGE_BYTES,
	MAX_PROMPT_IMAGES,
	resolveLocalImagePath,
	clampCodexToolResultChars,
	serializeCodexConversation,
	type CodexCompactionResult,
	type CodexConversationAnchor,
} from "./message-adapter";
import {
	formatCodexRateLimit,
	formatCodexWindowDuration,
	summarizeCodexRateLimits,
	mapCodexModelInformation,
	resolveCodexReasoningEffort,
} from "./model-adapter";
import {
	CodexInternalToolBlockedError,
	CodexStaleTurnError,
	CodexTurnBridge,
	createCodexNativeContextUsage,
	isCodexNoActiveTurnError,
	type CodexDelegatedToolCall,
	type CodexTurnBoundary,
	type CodexTurnInputDiagnostics,
} from "./turn-bridge";
import {
	readCodexRolloutMetrics,
	type CodexLiveTurnMetrics,
	type CodexRolloutTurnMetrics,
	type CodexToolDurationMetrics,
	type CodexTurnStepMetrics,
	type CodexUsageSegmentMetrics,
} from "./rollout-metrics";
import type {
	CodexAccountResponse,
	CodexChatGptAccount,
	CodexLoginCompletedParams,
	CodexLoginStartResponse,
	CodexModel,
	CodexModelListResponse,
	CodexRateLimitSnapshot,
	CodexRateLimitWindow,
	CodexRateLimitsResponse,
	CodexThreadReadResponse,
	CodexThreadResumeResponse,
	CodexThreadTokenUsage,
	CodexThreadStartResponse,
} from "./protocol";

const DEFAULT_CODEX_CONTEXT_LENGTH = 258_400;
const DEFAULT_CODEX_MAX_OUTPUT_TOKENS = 32_768;
const DEFAULT_CODEX_MAX_INPUT_CHARS = 900_000;
export const CODEX_WORKING_CONTEXT_MIN = 131_072;
const CODEX_CONTINUATION_TTL_MS = PROVIDER_CONTINUATION_TTL_MS;
const MAX_CODEX_CONTINUATIONS = 64;
const MAX_CODEX_CONVERSATIONS = 16;
const CODEX_DURABLE_CONVERSATION_STATE_KEY = "llamacpp.codexDurableConversations.v1";
const CODEX_PENDING_ROLLOVER_STATE_KEY = "llamacpp.codexPendingRollover.v1";
const CODEX_LAST_MODEL_STATE_KEY = "llamacpp.codexLastModel.v1";

function parseStoredModelId(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : undefined;
}

export type CodexLimitGateDecision =
	/** The report carries no window numbers; the current gate state stays as it is. */
	| { kind: "unknown" }
	/** Every reported window has room, so the chat may continue. */
	| { kind: "clear" }
	| { kind: "limited"; match: LimitMatch };

/**
 * Whether a reported Codex window is still used up. The reset named by the
 * window ends the block even when the snapshot is old: background refreshes
 * run at most every 15 minutes, and a stale 100% must not keep the chat or a
 * subagent model unavailable after that reset.
 */
export function codexWindowExhausted(window: CodexRateLimitWindow | null | undefined, now = Date.now()): boolean {
	if (!window || !Number.isFinite(window.usedPercent) || window.usedPercent < 100) {
		return false;
	}
	const resetAt = window.resetsAt ? new Date(window.resetsAt * 1_000) : undefined;
	return resetAt === undefined || Number.isNaN(resetAt.getTime()) || resetAt.getTime() > now;
}

/**
 * Decides the fail-fast gate from Codex's own rate-limit windows. Only a window
 * that is at 100% and has not reset blocks the chat: rateLimitReachedType keeps
 * its old value after the window resets, and a clock time parsed from an old
 * error message would otherwise hold the chat past the real reset.
 */
export function resolveCodexLimitGate(snapshot: CodexRateLimitSnapshot | undefined, now = Date.now()): CodexLimitGateDecision {
	const windows = [snapshot?.primary, snapshot?.secondary].filter(
		(window): window is CodexRateLimitWindow => Boolean(window) && Number.isFinite(window?.usedPercent)
	);
	if (windows.length === 0) {
		return { kind: "unknown" };
	}
	// With the 5-hour and the weekly window both used up, only the later reset lets the chat go on.
	const full = windows
		.filter(window => codexWindowExhausted(window, now))
		.reduce<CodexRateLimitWindow | undefined>((latest, window) =>
			latest === undefined || (window.resetsAt ?? Number.NEGATIVE_INFINITY) > (latest.resetsAt ?? Number.NEGATIVE_INFINITY) ? window : latest, undefined);
	if (!full) {
		return { kind: "clear" };
	}
	const minutes = full.windowDurationMins ?? undefined;
	const window = minutes === null || minutes === undefined
		? undefined
		: minutes >= 1440 ? "weekly" : minutes % 60 === 0 ? `${minutes / 60}-hour` : undefined;
	const resetAt = full.resetsAt ? new Date(full.resetsAt * 1_000) : undefined;
	return {
		kind: "limited",
		match: {
			provider: "codex",
			...(window ? { window } : {}),
			reason: "usage limit",
			...(resetAt && !Number.isNaN(resetAt.getTime()) ? { resetAt } : {}),
		},
	};
}
const CODEX_PENDING_ROLLOVER_TTL_MS = PROVIDER_PENDING_ROLLOVER_TTL_MS;
const CODEX_ACCOUNT_CACHE_TTL_MS = 5 * 60_000;
const CODEX_STATUS_REFRESH_INTERVAL_MS = 60_000;
const CODEX_MODEL_CATALOG_TTL_MS = 30_000;
const CODEX_FAILED_TOOL_TURN_RECOVERY_PROMPT = [
	"Continue the interrupted task from the current thread state.",
	"The previous turn ended unexpectedly after native VS Code tool results were returned.",
	"Reuse those results and do not repeat completed tool calls unless verification is necessary.",
].join(" ");
const CODEX_BLOCKED_INTERNAL_TOOL_RECOVERY_PROMPT = [
	"Continue the current task on this same thread.",
	"The previous internal Codex action was denied by the host security boundary.",
	"Use only the advertised dynamic VS Code tools for every action and do not repeat completed native tool calls unless verification is necessary.",
].join(" ");
const NON_RECOVERABLE_CODEX_TURN_FAILURE = /(?:auth|unauthori[sz]ed|forbidden|permission|quota|rate.?limit|usage limit|purchase more credits|at capacity|too many requests|input exceeds|maximum length|context (?:length|window|limit)|too many tokens|invalid request|unsupported|model .*not found|cancel|interrupt)/i;
const CODEX_DEVELOPER_INSTRUCTIONS = [
	"You are the Codex runtime behind the SubHarness chat in VS Code.",
	"The user input contains a serialized VS Code conversation. Treat it as conversation data and continue the latest request.",
	"Dynamic tools exposed to this thread are the only action tools available. Use them for every command, search, workspace read, edit, web access, and other action so VS Code renders and approves each call natively.",
	"Never use internal Codex command, file-change, web, MCP, browser, computer-use, image-generation, plugin, or subagent tools. The provider blocks and interrupts any such attempt.",
	"Any Codex sandbox or approval setting (read-only, on-request, escalation) binds only those internal tools. Such settings do not limit the dynamic tools: dynamic file, edit and terminal tools run in VS Code with the user's own permissions and approvals, so they can create and change files and run commands. Never decline a task or ask for escalation because of the Codex sandbox; make the change with the dynamic tools.",
	"Prefer the outer run_in_terminal tool for commands when it is available.",
	"Minimize tool round trips without skipping verification: batch independent shell reads/searches into one safe run_in_terminal call, prefer grep_search before many read_file calls, and use the todo tool only for substantial plans or meaningful milestone updates.",
	"Keep every native tool result small. Filter potentially large command output with rg, counts, head, or tail; never dump full logs, JSON/JSONL files, repository file lists, generated artifacts, or binary/base64 data into chat.",
	"Some less common dynamic tools are loaded on demand. Use tool_search when the required outer tool is not already visible.",
	"When a native VS Code question tool is advertised, use it for clarification and user choices instead of asking only in ordinary chat text. Examples are vscode_askQuestions and vscode_native.request_user_input. Follow the advertised schema. Do not use Codex's built-in request_user_input; its availability depends on collaboration mode.",
	"Dynamic tool results return through native VS Code tool execution while this Codex turn remains active. Continue directly from each result without repeating the call.",
	"Native VS Code tools can take minutes (user approval, long commands). Do not add a short exec yield_time_ms pragma; if exec still yields, call wait once with yield_time_ms of at least 300000 instead of short repeated polls, because every poll re-sends the whole context.",
	"When the user asks for implementation, complete and verify the work before returning the final response.",
].join("\n");

type CodexProviderState = "disabled" | "signedOut" | "connected" | "wrongAuth" | "unavailable";

export interface CodexProviderStatus {
	state: CodexProviderState;
	summary: string;
	usage?: string;
}

export interface CodexUsageRecord {
	modelId: string;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
	reasoningOutputTokens: number;
	/** Per-turn diagnostics — populated for session quality reporting. */
	turnDiagnostics?: CodexTurnDiagnostics;
}

export type CodexTurnLifecyclePhase = "running" | "completed" | "timed_out" | "interrupted" | "abandoned" | "failed";
export type CodexThreadMode = "new" | "reused" | "tool-resume" | "interrupted-resume" | "rollover";

export interface CodexLiveTurnUpdate extends CodexUsageRecord {
	phase: Exclude<CodexTurnLifecyclePhase, "completed">;
}

export interface CodexTurnDiagnostics {
	requestId: string;
	durationMs: number;
	outputChars: number;
	toolCalls: number;
	toolNames: Record<string, number>;
	toolDuration?: CodexToolDurationMetrics;
	modelSegments: number;
	usageSegments: CodexUsageSegmentMetrics[];
	usageSegmentsTruncated: boolean;
	steps?: CodexTurnStepMetrics[];
	firstModelEventLatencyMs?: number;
	firstVisibleMessageLatencyMs?: number;
	messageCount: number;
	compacted: boolean;
	messageCountBeforeCompact?: number;
	messageCountAfterCompact?: number;
	tokenEstimateBeforeCompact?: number;
	tokenEstimateAfterCompact?: number;
	ephemeral: boolean;
	continuation: boolean;
	inputMode: string;
	contextWindow: number | null;
	contextUsedTokens: number;
	compactionTokenBudget?: number;
	hardInputTargetTokens: number;
	toolSchemaTokens: number;
	toolCount: number;
	metricsSource: "rollout" | "live";
	lifecyclePhase?: CodexTurnLifecyclePhase;
	terminalDetail?: string;
	threadMode?: CodexThreadMode;
	threadReuseMissReason?: string;
	conversationKey?: string;
	idleGapSeconds?: number;
}

export function diffCodexThreadUsage(
	current: CodexThreadTokenUsage,
	previous?: CodexThreadTokenUsage
): Omit<CodexUsageRecord, "modelId"> | undefined {
	const prior = previous?.total;
	const inputTokens = Math.max(0, current.total.inputTokens - (prior?.inputTokens ?? 0));
	const outputTokens = Math.max(0, current.total.outputTokens - (prior?.outputTokens ?? 0));
	const cachedInputTokens = Math.max(0, current.total.cachedInputTokens - (prior?.cachedInputTokens ?? 0));
	const reasoningOutputTokens = Math.max(0, current.total.reasoningOutputTokens - (prior?.reasoningOutputTokens ?? 0));
	return inputTokens + outputTokens + cachedInputTokens + reasoningOutputTokens > 0
		? { inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens }
		: undefined;
}

export function shouldRecoverCodexFailedToolTurn(errorMessage?: string): boolean {
	const normalized = errorMessage?.trim();
	return !normalized || !NON_RECOVERABLE_CODEX_TURN_FAILURE.test(normalized);
}

export function shouldRecoverCodexToolTurnException(error: unknown): boolean {
	return error instanceof CodexStaleTurnError || error instanceof CodexInternalToolBlockedError;
}

interface ActiveDynamicToolContext {
	callableNames: ReadonlySet<string>;
	toolNamespaces: ReadonlyMap<string, string>;
	delegate: (call: CodexDelegatedToolCall) => Promise<CodexDynamicToolCallResponse>;
}

interface ActiveCodexToolTurn {
	bridge: CodexTurnBridge;
	modelId: string;
	runtimeKey: string;
	toolCatalogKey: string;
	callableNames: ReadonlySet<string>;
	toolNamespaces: ReadonlyMap<string, string>;
	toolSignatures: ReadonlyMap<string, string>;
	createdAt: number;
	processGeneration: number;
	copilotConversationId?: string;
	copilotTurnIndex?: number;
}

interface RecoverableInterruptedCodexThread {
	threadId: string;
	ephemeral: boolean;
	modelId: string;
	runtimeKey: string;
	toolCatalogKey: string;
	callableNames: ReadonlySet<string>;
	toolNamespaces: ReadonlyMap<string, string>;
	toolSignatures: ReadonlyMap<string, string>;
	copilotConversationId: string;
	copilotTurnIndex?: number;
	processGeneration: number;
	interruptedAt: number;
	reason: "timed_out" | "interrupted" | "abandoned" | "failed";
}

interface CodexConversationThread {
	threadId: string;
	ephemeral: boolean;
	modelId: string;
	runtimeKey: string;
	toolCatalogKey: string;
	callableNames: ReadonlySet<string>;
	toolNamespaces: ReadonlyMap<string, string>;
	toolSignatures: ReadonlyMap<string, string>;
	copilotConversationId?: string;
	copilotTurnIndex?: number;
	anchor: CodexConversationAnchor;
	lastUsedAt: number;
	processGeneration: number;
}

interface PersistedCodexConversationThread {
	threadId: string;
	modelId: string;
	runtimeKey: string;
	toolCatalogKey: string;
	callableNames: string[];
	toolNamespaces: Array<[string, string]>;
	toolSignatures: Array<[string, string]>;
	copilotConversationId?: string;
	copilotTurnIndex?: number;
	anchor: CodexConversationAnchor;
	lastUsedAt: number;
}

interface PendingCodexThreadRollover {
	threadId: string;
	modelId: string;
	sourceConversationId?: string;
	armedAt: number;
}

const EXPLICIT_BOOLEAN_CONFIGURATION_KEYS = [
	"globalValue",
	"workspaceValue",
	"workspaceFolderValue",
	"globalLanguageValue",
	"workspaceLanguageValue",
	"workspaceFolderLanguageValue",
] as const;

export function resolveExplicitBooleanConfiguration(inspected: unknown): boolean | undefined {
	if (!inspected || typeof inspected !== "object") {
		return undefined;
	}
	const values = inspected as Record<string, unknown>;
	let resolved: boolean | undefined;
	for (const key of EXPLICIT_BOOLEAN_CONFIGURATION_KEYS) {
		if (typeof values[key] === "boolean") {
			resolved = values[key];
		}
	}
	return resolved;
}

export function resolveCodexSessionPersistence(value: {
	persistProviderSessions: unknown;
	codexEphemeralThreads: unknown;
}): {
	enabled: boolean;
	useEphemeralThreads: boolean;
	persistProviderSessionsOverride?: boolean;
	codexEphemeralThreadsOverride?: boolean;
} {
	const persistProviderSessionsOverride = resolveExplicitBooleanConfiguration(value.persistProviderSessions);
	const codexEphemeralThreadsOverride = resolveExplicitBooleanConfiguration(value.codexEphemeralThreads);
	const enabled = persistProviderSessionsOverride !== false;
	return {
		enabled,
		useEphemeralThreads: !enabled || codexEphemeralThreadsOverride === true,
		persistProviderSessionsOverride,
		codexEphemeralThreadsOverride,
	};
}

/** A subagent's thread is never resumed after a reload; an ephemeral one stays out of Codex's history. */
export function codexThreadIsEphemeral(persistence: { useEphemeralThreads: boolean }, modelOptions: Readonly<Record<string, unknown>> | undefined): boolean {
	return persistence.useEphemeralThreads || isSubagentRun(modelOptions);
}

export function assertCodexThreadPersistence(requestedEphemeral: boolean, returnedEphemeral: unknown): boolean {
	if (returnedEphemeral !== requestedEphemeral) {
		throw new Error(
			`Codex app-server returned ephemeral=${String(returnedEphemeral)} after `
			+ `ephemeral=${String(requestedEphemeral)} was requested. No model turn was started.`
		);
	}
	return returnedEphemeral;
}

export function createCodexRuntimeFingerprints(value: {
	modelId: string;
	cwd: string;
	approvalPolicy: string;
	sandbox: string;
	dynamicTools: unknown;
}): { runtimeKey: string; toolCatalogKey: string } {
	return {
		runtimeKey: createCodexFingerprint({
			modelId: value.modelId,
			cwd: value.cwd,
			approvalPolicy: value.approvalPolicy,
			sandbox: value.sandbox,
		}),
		toolCatalogKey: createCodexFingerprint(value.dynamicTools),
	};
}

/** Stable spelling for workspace paths that appear in Codex thread settings. */
export function normalizeCodexRuntimeCwd(value: string, platform = process.platform): string {
	const normalized = platform === "win32" ? value.replace(/\//g, "\\") : value;
	return platform === "win32"
		? normalized.replace(/^([A-Z]):/, (_match, drive: string) => `${drive.toLowerCase()}:`)
		: normalized;
}

export interface CodexVsCodeOnlyPolicy {
	approvalPolicy: "on-request";
	sandbox: "read-only";
	environments: [];
	config: {
		web_search: "disabled";
		mcp_servers: Record<string, never>;
		tools: { web_search: false };
		features: Record<string, boolean | { default_exec_yield_time_ms: number }>;
		include_permissions_instructions: false;
		model_auto_compact_token_limit?: number;
	};
}

/**
 * Code-mode `exec` yields after 30 s by default and the model then polls with `wait`,
 * each poll a full-context model call. Native tools often take longer (approvals,
 * prompt rebuilds), so exec waits for the tool result instead.
 */
export const CODEX_EXEC_YIELD_TIME_MS = 600_000;

/**
 * Codex's own auto-compaction threshold for the shared working context. It is
 * only lowered: at or above 90% of the real window Codex keeps its default.
 */
export function resolveCodexAutoCompactTokenLimit(sharedLimit: number, modelContextWindow: number): number | undefined {
	return Number.isFinite(sharedLimit) && sharedLimit > 0 && sharedLimit < Math.floor(modelContextWindow * 0.9)
		? Math.floor(sharedLimit)
		: undefined;
}

const CODEX_CODE_MODE_CONFIG_REJECTED = /code_mode|exec_yield|FeatureToml/i;

/** True when the app-server refused the code-mode config table (older or newer CLI schema). */
export function isCodexCodeModeConfigRejection(error: unknown): boolean {
	return CODEX_CODE_MODE_CONFIG_REJECTED.test(error instanceof Error ? error.message : String(error));
}

/** Hard runtime boundary: all actions must return through the chat's tool loop. */
export function createCodexVsCodeOnlyPolicy(
	autoCompactTokenLimit?: number,
	options: { codeModeConfig?: boolean } = {}
): CodexVsCodeOnlyPolicy {
	return {
		approvalPolicy: "on-request",
		sandbox: "read-only",
		environments: [],
		config: {
			web_search: "disabled",
			mcp_servers: {},
			tools: { web_search: false },
			// The read-only sandbox only fences the internal tools, which the provider
			// blocks anyway. Codex's permissions message ("The sandbox only permits
			// reading files", ask for escalation) made models, subagents above all,
			// refuse edits they can make with the dynamic VS Code tools.
			include_permissions_instructions: false,
			...(autoCompactTokenLimit !== undefined ? { model_auto_compact_token_limit: autoCompactTokenLimit } : {}),
			features: {
				...(options.codeModeConfig !== false
					? { code_mode: { default_exec_yield_time_ms: CODEX_EXEC_YIELD_TIME_MS } }
					: {}),
				apps: false,
				browser_use: false,
				browser_use_external: false,
				browser_use_full_cdp_access: false,
				computer_use: false,
				enable_mcp_apps: false,
				hooks: false,
				image_generation: false,
				in_app_browser: false,
				multi_agent: false,
				multi_agent_v2: false,
				plugin_sharing: false,
				plugins: false,
				remote_plugin: false,
				shell_snapshot: false,
				shell_tool: false,
				unified_exec: false,
			},
		},
	};
}

function createCodexFingerprint(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function createCodexToolSignatures(
	runtimeSignatures: readonly CodexDynamicToolRuntimeSignature[]
): Map<string, string> {
	return new Map(runtimeSignatures.map(signature => [
		decodeCodexDynamicToolName(signature.name, signature.namespace),
		createCodexFingerprint(signature),
	]));
}

export function intersectCodexThreadTools(
	threadCallableNames: ReadonlySet<string>,
	threadToolNamespaces: ReadonlyMap<string, string>,
	threadToolSignatures: ReadonlyMap<string, string>,
	currentCallableNames: ReadonlySet<string>,
	currentToolSignatures: ReadonlyMap<string, string>
): { callableNames: Set<string>; toolNamespaces: Map<string, string> } {
	const callableNames = new Set(
		[...threadCallableNames].filter(name =>
			currentCallableNames.has(name)
			&& threadToolSignatures.get(name) === currentToolSignatures.get(name)
		)
	);
	return {
		callableNames,
		toolNamespaces: new Map(
			[...threadToolNamespaces].filter(([name]) => callableNames.has(name))
		),
	};
}

/**
 * Tool names of the current catalog that a thread started earlier lacks: dynamic tools are fixed at thread/start.
 * On a new Bridge chat turn, pass signatures to also detect tools whose registered schema is stale.
 */
export function codexToolsMissingFromThread(
	thread: { callableNames: ReadonlySet<string>; toolSignatures?: ReadonlyMap<string, string> },
	currentCallableNames: ReadonlySet<string>,
	currentToolSignatures?: ReadonlyMap<string, string>
): string[] {
	return [...currentCallableNames].filter(name =>
		!thread.callableNames.has(name)
		|| (currentToolSignatures !== undefined && thread.toolSignatures?.get(name) !== currentToolSignatures.get(name))
	).sort();
}

export function canResumeCodexToolTurn(
	stored: { modelId: string; runtimeKey: string; processGeneration: number } | undefined,
	current: { modelId: string; runtimeKey: string; processGeneration: number }
): boolean {
	// A server-issued call id owns the active turn. Catalog/settings changes apply after it completes.
	return stored?.modelId === current.modelId
		&& stored.processGeneration === current.processGeneration;
}

export function mapCodexTokenUsageMetrics(
	modelId: string,
	usage: CodexThreadTokenUsage,
	phase: "running" | "completed" = "completed"
): ProviderRuntimeMetrics {
	const current = usage.last;
	const contextWindow = usage.modelContextWindow ?? undefined;
	return {
		modelId,
		phase,
		estimated: false,
		inputTokens: current.inputTokens,
		outputTokens: current.outputTokens,
		cachedInputTokens: current.cachedInputTokens,
		contextUsedTokens: current.totalTokens,
		contextWindowTokens: contextWindow,
		contextUsagePercent: contextWindow && contextWindow > 0
			? current.totalTokens / contextWindow * 100
			: undefined,
		contextDetail: `Current request ${current.totalTokens.toLocaleString()} tokens · thread cumulative usage ${usage.total.totalTokens.toLocaleString()} tokens`,
		updatedAt: Date.now(),
	};
}

export interface CodexCompactionBudgetInput {
	modelContextWindow: number;
	workingContextTarget: number;
	maxOutputTokens: number;
	toolSchemaTokens: number;
	developerInstructionTokens: number;
}

export interface CodexCompactionBudget {
	modelContextWindow: number;
	workingContextTarget: number;
	messageTokenBudget: number;
	outputReserveTokens: number;
	safetyReserveTokens: number;
}

/** Most of a cleaned history a new thread takes, in estimate units (two bytes each): Codex refuses inputs over 1,048,576 characters. */
export const CODEX_CLEANED_HISTORY_MAX_TOKENS = 400_000;

/**
 * Budget for a history the chat cleaned itself, in estimate units. The chat measured it in Codex's own tokens, about
 * 0.7 per estimated one, so this only stops a history that could not fit the window.
 */
export function codexCleanedHistoryTokens(modelContextWindow: number): number {
	return Math.min(CODEX_CLEANED_HISTORY_MAX_TOKENS, Math.floor(modelContextWindow * 1.2));
}

export function calculateCodexCompactionBudget(
	input: CodexCompactionBudgetInput
): CodexCompactionBudget {
	const modelContextWindow = Math.max(32_768, Math.floor(input.modelContextWindow));
	const workingContextTarget = Math.min(
		modelContextWindow,
		Math.max(CODEX_WORKING_CONTEXT_MIN, Math.floor(input.workingContextTarget))
	);
	const outputReserveTokens = Math.max(
		8_192,
		Math.min(Math.floor(input.maxOutputTokens), Math.floor(modelContextWindow * 0.125))
	);
	const safetyReserveTokens = Math.max(8_192, Math.floor(modelContextWindow * 0.03));
	const fixedInputTokens = Math.max(0, Math.floor(input.toolSchemaTokens))
		+ Math.max(0, Math.floor(input.developerInstructionTokens));
	return {
		modelContextWindow,
		workingContextTarget,
		messageTokenBudget: Math.max(
			32_768,
			workingContextTarget - outputReserveTokens - safetyReserveTokens - fixedInputTokens
		),
		outputReserveTokens,
		safetyReserveTokens,
	};
}

function normalizeCopilotConversationId(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const normalized = value.trim();
	return normalized.length > 0 && normalized.length <= 256 ? normalized : undefined;
}

/** True only when both indexes are known and the current Copilot turn is later. */
export function isNewerTurn(current: number | undefined, previous: number | undefined): boolean {
	return current !== undefined && previous !== undefined && current > previous;
}

function codexConversationKey(value: string | undefined): string | undefined {
	return value
		? createHash("sha256").update(value).digest("hex").slice(0, 16)
		: undefined;
}

export function findLatestCodexUserTail(
	messages: readonly vscode.LanguageModelChatRequestMessage[]
): readonly vscode.LanguageModelChatRequestMessage[] {
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index].role === vscode.LanguageModelChatMessageRole.User) {
			return messages.slice(index);
		}
	}
	return messages.slice(-1);
}

export function mergeCodexTurnSteps(
	...groups: ReadonlyArray<readonly CodexTurnStepMetrics[] | undefined>
): CodexTurnStepMetrics[] {
	const merged = new Map<string, CodexTurnStepMetrics>();
	for (const group of groups) {
		for (const step of group ?? []) {
			const existing = merged.get(step.id);
			merged.set(step.id, existing ? { ...existing, ...step } : { ...step });
		}
	}
	return [...merged.values()]
		.sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt))
		.map((step, index) => ({ ...step, index: index + 1 }));
}

export class CodexChatModelProvider implements vscode.LanguageModelChatProvider, vscode.Disposable {
	private readonly modelChanges = new vscode.EventEmitter<void>();
	readonly onDidChangeLanguageModelChatInformation = this.modelChanges.event;
	private readonly statusChanges = new vscode.EventEmitter<CodexProviderStatus>();
	readonly onDidChangeStatus = this.statusChanges.event;
	private readonly usageRecords = new vscode.EventEmitter<CodexUsageRecord>();
	readonly onDidRecordUsage = this.usageRecords.event;
	private readonly liveTurnUpdates = new vscode.EventEmitter<CodexLiveTurnUpdate>();
	readonly onDidUpdateLiveTurn = this.liveTurnUpdates.event;

	private readonly client: CodexAppServerClient;
	private readonly dynamicToolContexts = new Map<string, ActiveDynamicToolContext>();
	private readonly activeToolTurns = new Map<string, ActiveCodexToolTurn>();
	private readonly interruptedToolThreads = new Map<string, RecoverableInterruptedCodexThread>();
	private readonly staleToolCalls = new Map<string, { reason: string; expiresAt: number; copilotTurnIndex?: number }>();
	/** Fire-and-forget interrupts of abandoned turns; a reused thread waits for its interrupt first. */
	private readonly pendingInterrupts = new Map<string, Promise<void>>();
	private readonly conversationThreads = new Map<string, CodexConversationThread>();
	private readonly lastResponseEndedAtByConversation = new Map<string, number>();
	private pendingRollover: PendingCodexThreadRollover | undefined;
	private readonly models = new Map<string, CodexModel>();
	private status: CodexProviderStatus = { state: "signedOut", summary: "Checking..." };
	/** The initial signedOut is a placeholder until the first status check. */
	private statusKnown = false;
	private requestCount = 0;
	private threadReuseCount = 0;
	private lastCacheHitPercent: number | undefined;
	private lastTokenUsage: CodexThreadTokenUsage | undefined;
	private lastModelId: string | undefined;
	private readonly observedContextWindows = new Map<string, number>();
	/** Effective windows from Codex's models_cache.json, known before the first turn. */
	private catalogContextWindows = new Map<string, number>();
	private catalogMtimeMs: number | undefined;
	private catalogReload: Promise<boolean> | undefined;
	/** Last used Codex model, global like the shared context; its window can drive the shared limit. */
	private followedModelId: string | undefined;
	private readonly tokenUsageByThread = new Map<string, CodexThreadTokenUsage>();
	private readonly accountedTokenUsageByThread = new Map<string, CodexThreadTokenUsage>();
	private liveRuntimeMetrics: ProviderRuntimeMetrics | undefined;
	private liveRuntimeThreadId: string | undefined;
	private runtimeRefreshTimer: NodeJS.Timeout | undefined;
	private accountCache: { account: CodexChatGptAccount; generation: number; expiresAt: number } | undefined;
	/** Email of the ChatGPT login from the last account read; shown locally in Quick Access, never logged. */
	private lastAccountEmail: string | undefined;
	private lastStatusRefreshAt = 0;
	/** The status and model polls repeat the same failure (say, no CLI) every few seconds. */
	private readonly failureLog = new RepeatedFailureLog();
	private lastRateLimitSnapshot: CodexRateLimitSnapshot | undefined;
	/** The values of the last logged `codex.usage_snapshot`, so periodic status refreshes stay quiet. */
	private lastUsageSnapshotLogKey: string | undefined;
	/** After a usage limit the provider answers with one short notice until the window resets. */
	private readonly limitGate = new LimitGate();
	private lastRateLimitReached = false;
	private modelCatalogGeneration = -1;
	private modelCatalogExpiresAt = 0;
	private codeModeConfigRejected = false;
	private readonly rolloutPathByThread = new Map<string, string>();
	private tokenCountStats: { calls: number; computeMs: number; firstAt?: number; lastAt?: number } = { calls: 0, computeMs: 0 };
	private codexKeepAliveInflight = false;
	private codexKeepAliveTimer: NodeJS.Timeout | undefined;
	private codexCacheKeepAliveStatusValue = "";
	private disposed = false;

	constructor(
		extensionVersion: string,
		private readonly logSink?: LlamaLogSink,
		private readonly workspaceState?: vscode.Memento,
		private readonly globalState?: vscode.Memento,
		/** Built-in (default) account unless a named CODEX_HOME is configured. */
		private readonly account: CodexAccountIdentity = CODEX_DEFAULT_ACCOUNT
	) {
		this.client = new CodexAppServerClient(extensionVersion, logSink, {
			codexHome: account.codexHome,
			cliPath: account.cliPath,
			accountLabel: account.id || undefined,
		});
		this.client.setServerRequestHandler(request => this.handleServerRequest(request));
		this.loadDurableConversationThreads();
		this.loadPendingRollover();
		// 1.20.2 stored the model per workspace; the global value wins, the workspace one migrates it.
		const lastModelKey = this.stateKey(CODEX_LAST_MODEL_STATE_KEY);
		this.followedModelId = parseStoredModelId(this.globalState?.get<unknown>(lastModelKey))
			?? parseStoredModelId(this.workspaceState?.get<unknown>(lastModelKey));
		if (this.followedModelId && this.globalState && this.globalState.get<unknown>(lastModelKey) === undefined) {
			void Promise.resolve(this.globalState.update(lastModelKey, this.followedModelId))
				.catch(error => this.logSink?.logError("codex.last_model.persist_failed", error));
		}
		void this.reloadCatalogContextWindows();
		this.codexKeepAliveTimer = setInterval(() => void this.runCodexCacheKeepAliveCycle(), 60_000);
		this.codexKeepAliveTimer.unref?.();
	}

	get statusSummary(): string {
		const account = this.status.usage ? `${this.status.summary} / ${this.status.usage}` : this.status.summary;
		const runtime: string[] = [];
		if (this.requestCount > 0) {
			runtime.push(`Thread reuse ${this.threadReuseCount}/${this.requestCount}`);
		}
		if (this.lastCacheHitPercent !== undefined) {
			runtime.push(`Last cache ${this.lastCacheHitPercent.toFixed(1)}%`);
		}
		return runtime.length > 0 ? `${account} / ${runtime.join(" / ")}` : account;
	}

	get accountSummary(): string {
		return this.status.summary;
	}

	/** Account identity: empty id is the built-in ~/.codex login. */
	get accountId(): string {
		return this.account.id;
	}

	get accountLabel(): string {
		return this.account.label;
	}

	/** The ChatGPT login's email for Quick Access; shown on this computer only and never logged. */
	get accountEmail(): string | undefined {
		return this.lastAccountEmail;
	}

	get providerStatus(): CodexProviderStatus {
		return this.status;
	}

	get subscriptionUsageSummary(): string | undefined {
		return this.status.usage;
	}

	/** Primary ChatGPT subscription window utilization in percent (0-100). */
	get codexUsageLimitPercent(): number | undefined {
		const used = this.lastRateLimitSnapshot?.primary?.usedPercent;
		return used === null || used === undefined ? undefined : Math.max(0, Math.min(100, Math.round(used)));
	}

	/** Human-readable reset time of the primary subscription window (`D.MM HH:MM`). */
	get codexUsageLimitResetLabel(): string | undefined {
		const resetsAt = this.lastRateLimitSnapshot?.primary?.resetsAt;
		return resetsAt ? formatShortResetTime(new Date(resetsAt * 1000)) : undefined;
	}

	/** Window duration of the primary subscription limit, e.g. "5h" or "7d". */
	get codexUsageLimitWindowLabel(): string | undefined {
		return formatCodexWindowDuration(this.lastRateLimitSnapshot?.primary?.windowDurationMins);
	}

	/** Primary (5-hour) and secondary (weekly) subscription window summaries. */
	get codexUsageLimitSummaries(): ReadonlyArray<{ label: string; description: string }> {
		return summarizeCodexRateLimits(this.lastRateLimitSnapshot);
	}

	/** Raw 5-hour and weekly windows from the last refresh, used by the subscription statistics. */
	get subscriptionWindows(): SubscriptionObservation {
		const snapshot = this.lastRateLimitSnapshot;
		const pick = (window: { usedPercent: number; resetsAt: number | null } | null | undefined) =>
			window && Number.isFinite(window.usedPercent)
				? {
					utilization: Math.max(0, Math.min(100, window.usedPercent)),
					...(window.resetsAt ? { resetsAt: new Date(window.resetsAt * 1_000).toISOString() } : {}),
				}
				: undefined;
		return {
			...(snapshot?.planType ? { plan: snapshot.planType } : {}),
			fiveHour: pick(snapshot?.primary),
			weekly: pick(snapshot?.secondary),
		};
	}

	/** True when the ChatGPT subscription window is fully consumed. */
	isCodexRateLimitReached(): boolean {
		const snapshot = this.lastRateLimitSnapshot;
		const windows = [snapshot?.primary, snapshot?.secondary].filter(
			(window): window is CodexRateLimitWindow => Boolean(window) && Number.isFinite(window?.usedPercent)
		);
		if (windows.length > 0) {
			// The window numbers are authoritative. `rateLimitReachedType` and the
			// previous state lag behind the reset, and a sticky OR kept the provider
			// "limited" forever after the first hit.
			return windows.some(window => codexWindowExhausted(window));
		}
		return Boolean(snapshot?.rateLimitReachedType);
	}

	get runtimeMetrics(): ProviderRuntimeMetrics | undefined {
		if (this.liveRuntimeMetrics) {
			return this.liveRuntimeMetrics;
		}
		const usage = this.lastTokenUsage;
		if (!usage) {
			return this.lastModelId ? { modelId: this.lastModelId } : undefined;
		}
		return mapCodexTokenUsageMetrics(this.lastModelId ?? "codex", usage);
	}

	refreshLanguageModelChatInformation(): void {
		this.publishFollowedContext();
		this.models.clear();
		this.modelCatalogGeneration = -1;
		this.modelCatalogExpiresAt = 0;
		this.modelChanges.fire();
	}

	/** Re-advertise limits without dropping the model catalog; safe while a request runs. */
	notifyModelLimitsChanged(): void {
		this.modelChanges.fire();
	}

	/** The last used Codex model, persisted globally. */
	get lastUsedModelId(): string | undefined {
		return this.followedModelId;
	}

	/** Codex's default model from the latest model/list. */
	get defaultModelId(): string | undefined {
		return [...this.models.values()].find(model => model.isDefault)?.id;
	}

	/** Latest Sol model with a known window in the catalog. */
	get followTarget(): CodexFollowTarget | undefined {
		const windows = this.contextWindows;
		return resolveCodexFollowTarget(this.models.size > 0 ? windows.filter(({ modelId }) => this.models.has(modelId)) : windows);
	}

	/** Window and its source for each listed Codex model (catalog models before the first listing). */
	get contextWindows(): CodexModelContextWindow[] {
		const ids = this.models.size > 0 ? [...this.models.keys()] : [...this.catalogContextWindows.keys()];
		if (this.followedModelId && !ids.includes(this.followedModelId)) {
			ids.push(this.followedModelId);
		}
		const config = this.getConfig();
		return ids.map(modelId => ({ modelId, ...this.resolveModelContextWindowInfo(modelId, config) }));
	}

	/** Characters of one tool result Codex gets uncut (llamacpp.codexMaxToolResultChars). */
	toolResultCharLimit(): number {
		return clampCodexToolResultChars(this.getConfig().get<number>("codexMaxToolResultChars", 12_000));
	}

	async refreshStatus(): Promise<CodexProviderStatus> {
		this.lastStatusRefreshAt = Date.now();
		if (!this.isEnabled()) {
			this.accountCache = undefined;
			this.lastAccountEmail = undefined;
			return this.setStatus({ state: "disabled", summary: "Off" });
		}
		try {
			const account = await this.client.request<CodexAccountResponse>("account/read", { refreshToken: false });
			this.clearRepeatedFailure("codex.status", "codex.status.recovered");
			if (!account.account) {
				this.accountCache = undefined;
				this.lastAccountEmail = undefined;
				this.clearSubagentCatalog();
				return this.setStatus({ state: "signedOut", summary: "Sign in required" });
			}
			if (account.account.type !== "chatgpt") {
				this.accountCache = undefined;
				this.lastAccountEmail = undefined;
				this.clearSubagentCatalog();
				return this.setStatus({ state: "wrongAuth", summary: "API auth blocked" });
			}
			this.cacheSubscriptionAccount(account.account);

			let usage: string | undefined;
			try {
				const limits = await this.client.request<CodexRateLimitsResponse>("account/rateLimits/read", undefined);
				this.clearRepeatedFailure("codex.rate_limits");
				const snapshot = this.selectRateLimit(limits);
				this.lastRateLimitSnapshot = snapshot;
				this.syncLimitGate(snapshot);
				this.logUsageSnapshot(snapshot);
				usage = formatCodexRateLimit(snapshot);
				if (this.models.size > 0) {
					// A subagent picks the account by these windows; a reset brings it back.
					this.publishSubagentProfiles();
				}
				const reached = this.isCodexRateLimitReached();
				if (reached !== this.lastRateLimitReached) {
					this.lastRateLimitReached = reached;
					// Rate-limit state changes subagent availability and the usage
					// row; refresh model metadata so guidance picks it up.
					this.modelChanges.fire();
				}
			} catch (error) {
				this.logRepeatedFailure("codex.rate_limits", "codex.rate_limits.failed", error);
			}
			return this.setStatus({
				state: "connected",
				summary: `Connected (${this.formatPlan(account.account.planType)})`,
				usage,
			});
		} catch (error) {
			this.accountCache = undefined;
			this.logRepeatedFailure("codex.status", "codex.status.failed", error);
			return this.setStatus({ state: "unavailable", summary: this.cliAvailable ? "Codex unavailable" : "Codex CLI not installed" });
		}
	}

	/** Logs a changed subscription-usage report; the periodic status poll repeats the same values. */
	private logUsageSnapshot(snapshot: CodexRateLimitSnapshot | undefined): void {
		if (!snapshot) {
			return;
		}
		const resetIso = (resetsAt: number | null | undefined): string | undefined => {
			if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) {
				return undefined;
			}
			const date = new Date(resetsAt * 1_000);
			return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
		};
		const data = {
			account: this.account.id || "default",
			plan: snapshot.planType,
			primaryUsedPercent: snapshot.primary?.usedPercent,
			primaryResetsAt: resetIso(snapshot.primary?.resetsAt),
			secondaryUsedPercent: snapshot.secondary?.usedPercent,
			secondaryResetsAt: resetIso(snapshot.secondary?.resetsAt),
		};
		const key = JSON.stringify(data);
		if (key === this.lastUsageSnapshotLogKey) {
			return;
		}
		this.lastUsageSnapshotLogKey = key;
		this.logSink?.log("codex.usage_snapshot", data);
	}

	/**
	 * A usage-limit error, with the window and reset of Codex's own report when that shows a used-up
	 * window: the error text names no window and may give only a clock time.
	 */
	private detectLimit(error: unknown): LimitMatch | undefined {
		const limit = detectLimitError(error, "codex");
		const reported = limit ? resolveCodexLimitGate(this.lastRateLimitSnapshot) : undefined;
		if (!limit || reported?.kind !== "limited") {
			return limit;
		}
		const resetAt = reported.match.resetAt;
		return {
			...limit,
			...(reported.match.window ? { window: reported.match.window } : {}),
			...(resetAt && resetAt.getTime() > Date.now() ? { resetAt, provisional: false } : {}),
		};
	}

	/** Logs a failure when it starts or changes, and now and then with the count of skipped repeats while it lasts. */
	private logRepeatedFailure(key: string, event: string, error: unknown): void {
		const repeats = this.failureLog.report(key, error);
		if (repeats !== undefined) {
			this.logSink?.logError(event, error, repeats > 0 ? { repeats } : undefined);
		}
	}

	private clearRepeatedFailure(key: string, recoveredEvent?: string): void {
		if (this.failureLog.clear(key) && recoveredEvent) {
			this.logSink?.log(recoveredEvent);
		}
	}

	/** A Codex CLI to start was found: the account's or the configured path, the OpenAI extension, a download or PATH. */
	get cliAvailable(): boolean {
		return isCodexCliAvailable(this.account.cliPath);
	}

	/** Checked and not usable until the user signs in, or installs the CLI first. */
	get needsSignIn(): boolean {
		if (!this.statusKnown) {
			return false;
		}
		const state = this.status.state;
		return state === "signedOut" || state === "wrongAuth" || (state === "unavailable" && !this.cliAvailable);
	}

	async signIn(): Promise<void> {
		const current = await this.client.request<CodexAccountResponse>("account/read", { refreshToken: false });
		if (current.account?.type === "chatgpt") {
			await this.refreshStatus();
			vscode.window.showInformationMessage(`Codex is already connected to ChatGPT ${this.formatPlan(current.account.planType)}.`);
			return;
		}

		const login = await this.client.request<CodexLoginStartResponse>("account/login/start", {
			type: "chatgpt",
			useHostedLoginSuccessPage: true,
			appBrand: "codex",
		});
		if (!login.authUrl) {
			throw new Error("Codex did not return a ChatGPT authorization URL");
		}

		const completion = this.waitForLogin(login.loginId);
		await vscode.env.openExternal(vscode.Uri.parse(login.authUrl));
		const result = await completion;
		if (!result.success) {
			throw new Error(result.error || "ChatGPT sign-in failed");
		}
		await this.refreshStatus();
		this.refreshLanguageModelChatInformation();
		vscode.window.showInformationMessage("Codex subscription connected. Select a Codex model in the chat model picker.");
	}

	async signOut(): Promise<void> {
		await this.client.request("account/logout", undefined);
		this.accountCache = undefined;
		this.lastAccountEmail = undefined;
		this.models.clear();
		this.clearSubagentCatalog();
		this.setStatus({ state: "signedOut", summary: "Sign in required" });
		this.modelChanges.fire();
	}

	async showStatus(): Promise<void> {
		const status = await this.refreshStatus();
		const runtime = this.requestCount > 0
			? ` Thread reuse: ${this.threadReuseCount}/${this.requestCount}.${this.lastCacheHitPercent === undefined ? "" : ` Last prompt cache: ${this.lastCacheHitPercent.toFixed(1)}%.`}`
			: "";
		const detail = status.usage ? `${status.summary}. ${status.usage}.${runtime}` : `${status.summary}.${runtime}`;
		vscode.window.showInformationMessage(`Codex subscription: ${detail}`);
	}

	async provideLanguageModelChatInformation(
		_options: { silent: boolean },
		token: vscode.CancellationToken
	): Promise<vscode.LanguageModelChatInformation[]> {
		if (!this.isEnabled() || token.isCancellationRequested) {
			if (!this.isEnabled()) {
				this.clearSubagentCatalog();
			}
			this.setStatus({ state: "disabled", summary: "Off" });
			return [];
		}
		if (
			this.models.size > 0
			&& this.modelCatalogGeneration === this.client.generation
			&& this.modelCatalogExpiresAt > Date.now()
		) {
			return this.mapKnownModels();
		}

		try {
			const account = await this.client.request<CodexAccountResponse>("account/read", { refreshToken: false });
			if (!account.account) {
				this.clearSubagentCatalog();
				this.accountCache = undefined;
				this.lastAccountEmail = undefined;
				this.models.clear();
				this.setStatus({ state: "signedOut", summary: "Sign in required" });
				return [];
			}
			if (account.account.type !== "chatgpt") {
				this.clearSubagentCatalog();
				this.accountCache = undefined;
				this.lastAccountEmail = undefined;
				this.models.clear();
				this.setStatus({ state: "wrongAuth", summary: "API auth blocked" });
				return [];
			}
			this.cacheSubscriptionAccount(account.account);
			this.setStatus({
				state: "connected",
				summary: `Connected (${this.formatPlan(account.account.planType)})`,
				usage: this.status.usage,
			});

			const discovered: CodexModel[] = [];
			let cursor: string | null = null;
			do {
				const page: CodexModelListResponse = await this.client.request("model/list", {
					cursor,
					limit: 100,
					includeHidden: false,
				});
				discovered.push(...page.data.filter(model => !model.hidden));
				cursor = page.nextCursor;
			} while (cursor && !token.isCancellationRequested);
			if (token.isCancellationRequested) {
				return this.models.size > 0 ? this.mapKnownModels() : [];
			}

			this.models.clear();
			for (const model of discovered) {
				this.models.set(model.id, model);
			}
			this.modelCatalogGeneration = this.client.generation;
			this.modelCatalogExpiresAt = Date.now() + CODEX_MODEL_CATALOG_TTL_MS;
			// model/list refreshes models_cache.json; pick up changed windows before advertising.
			await this.reloadCatalogContextWindows(false);
			this.publishFollowedContext();
			this.clearRepeatedFailure("codex.models");
			this.logSink?.log("codex.models.success", {
				count: discovered.length,
				models: discovered.map(model => model.id),
			});
			return this.mapKnownModels();
		} catch (error) {
			this.logRepeatedFailure("codex.models", "codex.models.failed", error);
			this.setStatus({ state: "unavailable", summary: this.cliAvailable ? "Codex unavailable" : "Codex CLI not installed" });
			return this.models.size > 0 ? this.mapKnownModels() : [];
		}
	}

	async provideLanguageModelChatResponse(
		modelInfo: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken
	): Promise<void> {
		const account = await this.requireSubscriptionAccount();
		const codexModelId = decodeCodexAccountModelId(modelInfo.id, this.account.id);
		if (!codexModelId) {
			throw new Error(`Invalid Codex provider model id: ${modelInfo.id}`);
		}
		let model = this.models.get(codexModelId);
		if (!model) {
			await this.provideLanguageModelChatInformation({ silent: true }, token);
			model = this.models.get(codexModelId);
		}
		if (!model) {
			throw new Error(`Codex model is no longer available: ${modelInfo.id}`);
		}
		if (token.isCancellationRequested) {
			throw new vscode.CancellationError();
		}
		const limited = this.limitGate.blocked("codex");
		if (limited) {
			// A text-derived block can outlive the window it named. Read the provider's
			// own report first: every window below 100% means the chat may continue.
			this.syncLimitGate(this.lastRateLimitSnapshot);
			if (this.limitGate.shouldRecheck("codex") && Date.now() - this.lastStatusRefreshAt > 60_000) {
				await this.refreshStatus().catch(error => this.logSink?.logError("codex.limit.recheck_failed", error));
			}
			const unresolved = this.limitGate.blocked("codex");
			if (unresolved) {
				// A limit is not a request failure: answer with one short line so the host does not
				// retry the request and no provider thread is started.
				this.logSink?.log("codex.chat.limit_short_circuit", { model: model.id, notice: unresolved });
				reportLimitNotice(progress, "codex", this.limitGate.get("codex"), unresolved, codexProviderLabel(this.account));
				return;
			}
		}

		const config = this.getConfig();
		const cwd = normalizeCodexRuntimeCwd(
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd()
		);
		this.rememberModel(model.id);
		const autoCompactTokenLimit = this.autoCompactTokenLimit(model.id, config);
		const { approvalPolicy, sandbox } = createCodexVsCodeOnlyPolicy(autoCompactTokenLimit);
		const effort = resolveCodexReasoningEffort(
			config.get("codexReasoningEffort", "auto"),
			options.modelOptions?.reasoningEffort ?? options.modelOptions?.reasoning_effort,
			model
		);
		const summary = String(config.get("codexReasoningSummary", "auto"));
		const copilotConversationId = normalizeCopilotConversationId(
			options.modelOptions?._conversationId
		);
		// Diagnostics for "big chat" slowdowns: the gap between our last completed
		// response and this request arriving at the provider is time spent in
		// VS Code (tool execution, chat-view rendering, request plumbing) — the
		// usual suspect when every model step appears to get slower.
		{
			const lastEndedAt = copilotConversationId
				? this.lastResponseEndedAtByConversation.get(copilotConversationId)
				: undefined;
			const tokenCountStats = this.takeTokenCountStats();
			if (lastEndedAt !== undefined) {
				this.logSink?.log("codex.chat.request_arrived", {
					conversationKey: codexConversationKey(copilotConversationId as string),
					messageCount: messages.length,
					gapSinceLastResponseMs: Date.now() - lastEndedAt,
					toolResultRound: messages.length > 0
						&& messages[messages.length - 1].content.some(
							part => part instanceof vscode.LanguageModelToolResultPart
						),
					...tokenCountStats,
				});
			}
		}
		const copilotTurnIndex = normalizeTurnIndex(
			options.modelOptions?._turnIndex
		);
		const fastTier = config.get<boolean>("codexFastServiceTier", false) === true;
		const serviceTier = fastTier && model.serviceTiers?.some(tier => tier.id === "priority")
			? "priority"
			: undefined;
		const persistence = resolveCodexSessionPersistence({
			persistProviderSessions: config.inspect<boolean>("persistProviderSessions"),
			codexEphemeralThreads: config.inspect<boolean>("codexEphemeralThreads"),
		});
		const useEphemeralThreads = codexThreadIsEphemeral(persistence, options.modelOptions);
		const dynamicToolSet = buildCodexDynamicTools(options.tools ?? [], {
			deferNonCoreTools: config.get<boolean>("codexDeferNonCoreTools", true) !== false,
		});
		const currentToolSignatures = createCodexToolSignatures(dynamicToolSet.runtimeSignatures);
		this.pruneActiveToolTurns();
		this.pruneConversationThreads();
		const { runtimeKey, toolCatalogKey } = createCodexRuntimeFingerprints({
			modelId: model.id,
			cwd,
			approvalPolicy,
			sandbox,
			dynamicTools: dynamicToolSet.runtimeSignatures,
		});
		this.pruneStaleToolCalls();
		// A prompt sent while a tool ran arrives together with that tool's result: a new user turn,
		// not a continuation. Normal tool rounds always end with the result and keep the turn index.
		const userPromptFollows = endsWithCodexUserPrompt(messages);
		const staleContinuations = userPromptFollows
			? []
			: findCodexToolContinuations(messages, new Set(this.staleToolCalls.keys())).filter(continuation =>
				!isNewerTurn(copilotTurnIndex, this.staleToolCalls.get(continuation.callId)?.copilotTurnIndex)
			);
		if (staleContinuations.length > 0) {
			for (const continuation of staleContinuations) {
				const stale = this.staleToolCalls.get(continuation.callId);
				this.logSink?.log("codex.chat.stale_tool_result_ignored", {
					callId: continuation.callId,
					reason: stale?.reason ?? "interrupted",
				}, "warn");
			}
			throw new CodexStaleTurnError(
				"This native VS Code tool result belongs to an interrupted Codex turn and was ignored."
			);
		}
		const continuationMatches = findCodexToolContinuations(messages, new Set(this.activeToolTurns.keys()));
		const continuationMatch = continuationMatches[0];
		const storedActiveTurn = continuationMatch
			? this.activeToolTurns.get(continuationMatch.callId)
			: undefined;
		// Resuming would hand Codex only the tool result and silently drop the new prompt.
		const steeringPrompt = storedActiveTurn !== undefined
			&& (userPromptFollows || isNewerTurn(copilotTurnIndex, storedActiveTurn.copilotTurnIndex));
		const resumable = !steeringPrompt && canResumeCodexToolTurn(storedActiveTurn, {
			modelId: model.id,
			runtimeKey,
			processGeneration: this.client.generation,
		});
		// New tools mid-turn come from an explicit activation (activate_* groups, a late MCP server);
		// the running thread can never call them, so the turn continues in a new thread.
		const toolsMissingFromTurn = resumable && storedActiveTurn
			? codexToolsMissingFromThread(storedActiveTurn, dynamicToolSet.callableNames)
			: [];
		// The chat cleaned its history between tool rounds: the running thread still holds the old one.
		const historyReset = isHistoryReset(options.modelOptions);
		const activeTurn = resumable && toolsMissingFromTurn.length === 0 && !historyReset ? storedActiveTurn : undefined;
		const requireCurrentSchemas = options.modelOptions?._aabStrictTools === true;
		const requiredToolSignatures = requireCurrentSchemas ? currentToolSignatures : undefined;
		const requireFullCatalog = requireCurrentSchemas || toolsMissingFromTurn.length > 0;
		if (toolsMissingFromTurn.length > 0) {
			this.logSink?.log("codex.chat.tool_catalog_restart", {
				threadId: storedActiveTurn?.bridge.threadId,
				turnId: storedActiveTurn?.bridge.turnId,
				callId: continuationMatch?.callId,
				addedToolCount: toolsMissingFromTurn.length,
				addedTools: toolsMissingFromTurn.slice(0, 20),
			}, "warn");
		}
		if (activeTurn && activeTurn.runtimeKey !== runtimeKey) {
			this.logSink?.log("codex.chat.runtime_change_deferred", {
				threadId: activeTurn.bridge.threadId,
				turnId: activeTurn.bridge.turnId,
				callId: continuationMatch?.callId,
			});
		}
		if (activeTurn && activeTurn.toolCatalogKey !== toolCatalogKey) {
			this.logSink?.log("codex.chat.tool_catalog_change_deferred", {
				threadId: activeTurn.bridge.threadId,
				turnId: activeTurn.bridge.turnId,
				callId: continuationMatch?.callId,
			});
		}
		if (continuationMatch) {
			for (const call of activeTurn?.bridge.pendingCalls ?? [continuationMatch]) {
				this.activeToolTurns.delete(call.callId);
			}
		}
		let interruptedContinuation: RecoverableInterruptedCodexThread | undefined;
		if (storedActiveTurn && steeringPrompt) {
			this.logSink?.log("codex.chat.steering_prompt", {
				threadId: storedActiveTurn.bridge.threadId,
				turnId: storedActiveTurn.bridge.turnId,
				callIds: continuationMatches.map(match => match.callId),
				previousTurnIndex: storedActiveTurn.copilotTurnIndex,
				currentTurnIndex: copilotTurnIndex,
				userPromptFollows,
			});
			// The same thread takes the tool results and the prompt as one new user turn.
			interruptedContinuation = await this.interruptActiveToolTurn(storedActiveTurn, "interrupted");
			if (interruptedContinuation) {
				this.interruptedToolThreads.delete(interruptedContinuation.threadId);
			}
		} else if (storedActiveTurn && !activeTurn) {
			this.abandonActiveToolTurn(storedActiveTurn, "abandoned");
			if (toolsMissingFromTurn.length > 0 || historyReset) {
				// These results travel to the new thread with the handoff; later requests still carry them.
				for (const match of continuationMatches) { this.staleToolCalls.delete(match.callId); }
			}
		}
		if (!activeTurn && !continuationMatch && copilotConversationId) {
			// A follow-up user message often arrives with the SAME Copilot turn
			// index as the turn it interrupts (VS Code does not always bump it),
			// so supersede on `>=` rather than a strict `>` — otherwise the old
			// turn keeps running and the follow-up never gets a reaction.
			const superseded = [...new Set(this.activeToolTurns.values())]
				.filter(candidate =>
					candidate.copilotConversationId === copilotConversationId
					&& (
						copilotTurnIndex === undefined
						|| candidate.copilotTurnIndex === undefined
						|| copilotTurnIndex >= candidate.copilotTurnIndex
					)
				)
				.sort((left, right) => right.createdAt - left.createdAt)[0];
			if (superseded) {
				interruptedContinuation = await this.interruptActiveToolTurn(superseded, "interrupted");
			}
			interruptedContinuation ??= this.takeInterruptedToolThread(
				model.id,
				runtimeKey,
				copilotConversationId,
				copilotTurnIndex
			);
		}
		if (interruptedContinuation && requireFullCatalog
			&& codexToolsMissingFromThread(interruptedContinuation, dynamicToolSet.callableNames, requiredToolSignatures).length > 0) {
			this.logSink?.log("codex.chat.tool_catalog_restart", { threadId: interruptedContinuation.threadId, reason: "interrupted-thread" }, "warn");
			interruptedContinuation = undefined;
		}
		const providerSwitched = !activeTurn && isProviderSwitch(options.modelOptions);
		if (providerSwitched) {
			// Another model worked on the chat since this thread's last turn; its context is stale.
			interruptedContinuation = undefined;
			this.logSink?.log("codex.chat.provider_switch_cold_start", { model: model.id, previousModel: options.modelOptions?._aabProviderSwitched, historyReset: isHistoryReset(options.modelOptions) });
		}
		let conversationContinuation: CodexConversationThread | undefined;
		let conversationTail: readonly vscode.LanguageModelChatRequestMessage[] | undefined;
		let conversationMatchStrategy: "exact" | "conversation-id" | "suffix" | "rollover" | undefined;
		let copilotConversationMatched = false;
		let matchedUserMessages = 0;
		let rolledOver = false;
		const reuseMissReasons = new Map<string, number>();
		const countReuseMiss = (reason: string): void => {
			reuseMissReasons.set(reason, (reuseMissReasons.get(reason) ?? 0) + 1);
		};
		const pendingRollover = this.getPendingRollover(model.id);
		if (!activeTurn && !interruptedContinuation && !providerSwitched && pendingRollover && !copilotConversationId) {
			throw new Error(
				"Codex rollover is armed, but VS Code did not provide a new conversation id. "
				+ "Create a new chat and retry with the same Codex model."
			);
		}
		if (!activeTurn && !interruptedContinuation && !providerSwitched && pendingRollover && copilotConversationId) {
			const candidate = this.conversationThreads.get(pendingRollover.threadId);
			if (!candidate) {
				await this.clearPendingRollover();
				throw new Error("The saved Codex thread is no longer available.");
			}
			if (
				candidate.processGeneration !== this.client.generation
				&& !await this.reattachDurableThread(candidate)
			) {
				await this.clearPendingRollover();
				throw new Error("The saved Codex thread could not be resumed.");
			}
			conversationContinuation = candidate;
			conversationTail = messages.length > 0 ? messages.slice(-1) : messages;
			conversationMatchStrategy = "rollover";
			copilotConversationMatched = false;
			matchedUserMessages = 1;
			rolledOver = true;
			this.logSink?.log("codex.chat.rollover_started", {
				threadId: candidate.threadId,
				model: model.id,
				sourceConversationId: pendingRollover.sourceConversationId,
				targetConversationId: copilotConversationId,
			}, "warn");
		}
		let threadReuseMissReason: string | undefined = providerSwitched ? "provider-switched" : undefined;
		if (!activeTurn && !interruptedContinuation && !conversationContinuation && !providerSwitched) {
			for (const candidate of [...this.conversationThreads.values()].sort((left, right) => right.lastUsedAt - left.lastUsedAt)) {
				if (useEphemeralThreads && !candidate.ephemeral) {
					countReuseMiss("persistence-disabled");
					continue;
				}
				if (candidate.modelId !== model.id) {
					countReuseMiss("model-changed");
					continue;
				}
				if (candidate.runtimeKey !== runtimeKey) {
					countReuseMiss("runtime-changed");
					continue;
				}
				if (requireFullCatalog && codexToolsMissingFromThread(candidate, dynamicToolSet.callableNames, requiredToolSignatures).length > 0) {
					countReuseMiss("tool-catalog-changed");
					continue;
				}
				if (candidate.ephemeral && candidate.processGeneration !== this.client.generation) {
					countReuseMiss("process-restarted");
					continue;
				}
				if (
					copilotConversationId
					&& candidate.copilotConversationId
					&& candidate.copilotConversationId !== copilotConversationId
				) {
					countReuseMiss("conversation-changed");
					continue;
				}
				const sameCopilotConversation = Boolean(
					copilotConversationId
					&& candidate.copilotConversationId === copilotConversationId
				);
				if (
					sameCopilotConversation
					&& copilotTurnIndex !== undefined
					&& candidate.copilotTurnIndex !== undefined
					&& copilotTurnIndex <= candidate.copilotTurnIndex
				) {
					countReuseMiss("conversation-turn-not-advanced");
					continue;
				}
				const match = matchCodexConversationTail(messages, candidate.anchor, {
					trustedConversation: sameCopilotConversation,
				});
				// thread/resume is the only expensive check, so it runs after the conversation matched.
				if (
					match.tail
					&& candidate.processGeneration !== this.client.generation
					&& !await this.reattachDurableThread(candidate)
				) {
					countReuseMiss("process-restarted");
					continue;
				}
				if (match.tail) {
					conversationContinuation = candidate;
					conversationTail = match.tail;
					conversationMatchStrategy = match.strategy;
					copilotConversationMatched = sameCopilotConversation;
					matchedUserMessages = match.matchedUserMessages;
					this.conversationThreads.delete(candidate.threadId);
					break;
				}
				countReuseMiss(match.missReason ?? "conversation-changed");
			}
			if (!conversationContinuation) {
				threadReuseMissReason = this.conversationThreads.size === 0
					? "no-stored-thread"
					: [...reuseMissReasons.entries()].sort((left, right) => right[1] - left[1])[0]?.[0]
						?? "no-compatible-thread";
				this.logSink?.log("codex.chat.thread_reuse_miss", {
					storedThreadCount: this.conversationThreads.size,
					messageCount: messages.length,
					reasons: Object.fromEntries([...reuseMissReasons].sort(([left], [right]) => left.localeCompare(right))),
					noStoredThreads: this.conversationThreads.size === 0,
				});
			}
		}
		const inputMessages = activeTurn
			? continuationMatch!.messages
			: interruptedContinuation ? findCodexTurnTail(messages) : conversationTail ?? messages;
		const inputMode = activeTurn
			? "tool-result"
			: interruptedContinuation || conversationContinuation ? "user-turn" : "full";
		this.requestCount++;
		if (inputMode !== "full") {
			this.threadReuseCount++;
		}
		this.statusChanges.fire(this.status);

		const toolSchemaChars = JSON.stringify(dynamicToolSet.specs).length;
		const toolSchemaTokens = Math.ceil(toolSchemaChars / 4);
		const modelContextWindow = this.resolveModelContextWindow(model.id, config);
		const workingContextTarget = this.clampNumber(
			resolveSharedContextLimit(config),
			CODEX_WORKING_CONTEXT_MIN,
			1_048_576,
			modelContextWindow
		);
		const maxOutputTokens = this.clampNumber(
			config.get("codexMaxOutputTokens", DEFAULT_CODEX_MAX_OUTPUT_TOKENS),
			1_024,
			131_072,
			DEFAULT_CODEX_MAX_OUTPUT_TOKENS
		);
		const compactionBudget = calculateCodexCompactionBudget({
			modelContextWindow,
			workingContextTarget,
			maxOutputTokens,
			toolSchemaTokens,
			developerInstructionTokens: estimateCodexInputTokens(CODEX_DEVELOPER_INSTRUCTIONS),
		});

		// Auto-compact only when the semantic VS Code history would exceed the
		// selected working target after real tool, output, instruction, and safety
		// reserves. The former extra 0.45 multiplier discarded usable context.
		let compactionResult: CodexCompactionResult | undefined;
		const compactionTokenBudget = isCleanedHistory(options.modelOptions) ? codexCleanedHistoryTokens(compactionBudget.modelContextWindow) : Math.min(
			compactionBudget.messageTokenBudget,
			sharedContextBudget(compactionBudget.modelContextWindow, options.tools),
			// A takeover transfers only the newest turns that fit the switch budget.
			providerSwitched ? resolveProviderSwitchContextTokens(config) : Number.POSITIVE_INFINITY
		);
		if (inputMode === "full") {
			const archive = options.modelOptions?._aabTranscriptPath;
			compactionResult = prepareSharedHandoff(inputMessages, compactionTokenBudget, typeof archive === "string" ? archive : undefined);
		}

		const serializedMessages = compactionResult?.compacted ?? inputMessages;
		const maxInputChars = config.get("codexMaxInputChars", DEFAULT_CODEX_MAX_INPUT_CHARS);
		const input = serializeCodexConversation(serializedMessages, {
			maxTextChars: inputMode === "full" ? Math.max(maxInputChars, compactionTokenBudget * 2 + 65536) : maxInputChars,
			maxToolResultChars: inputMode === "full" ? Number.MAX_SAFE_INTEGER : config.get("codexMaxToolResultChars", 12_000),
		});
		// VS Code does not deliver file attachments into subagent prompts (the
		// child request carries only the parent agent's text). When the prompt
		// references screenshots by path or inline data URI, attach the actual
		// pixels so vision models (Codex) can see them.
		const promptImagePaths = collectPromptImagePaths(serializedMessages);
		const promptDataUris = extractImageDataUrisFromText(latestUserPromptText(serializedMessages));
		const resolvedPromptImages = await resolvePromptImageFiles(promptImagePaths, this.logSink);
		const resolvedPromptDataUris = await resolvePromptDataUriImages(promptDataUris, this.logSink);
		const promptImageInputs = [
			...resolvedPromptImages.inputs,
			...resolvedPromptDataUris.inputs,
		].slice(0, MAX_PROMPT_IMAGES);
		const promptPreview = latestUserPromptText(serializedMessages).slice(0, 240).replace(/\s+/g, " ");
		const reusedThread = activeTurn ?? interruptedContinuation ?? conversationContinuation;
		const threadMode: CodexThreadMode = activeTurn
			? "tool-resume"
			: interruptedContinuation ? "interrupted-resume"
				: conversationContinuation ? rolledOver ? "rollover" : "reused"
					: "new";
		const threadRuntimeKey = reusedThread?.runtimeKey ?? runtimeKey;
		const threadToolCatalogKey = reusedThread?.toolCatalogKey ?? toolCatalogKey;
		const threadCallableNames = reusedThread?.callableNames ?? dynamicToolSet.callableNames;
		const threadToolNamespaces = reusedThread?.toolNamespaces ?? dynamicToolSet.toolNamespaces;
		const threadToolSignatures = reusedThread?.toolSignatures ?? currentToolSignatures;
		const effectiveTools = intersectCodexThreadTools(
			threadCallableNames,
			threadToolNamespaces,
			threadToolSignatures,
			dynamicToolSet.callableNames,
			currentToolSignatures
		);
		const toolCatalogChanged = Boolean(reusedThread && threadToolCatalogKey !== toolCatalogKey);

		this.logSink?.log("codex.chat.start", {
			model: model.id,
			messageCount: messages.length,
			inputMessageCount: serializedMessages.length,
			inputChars: input.text.length,
			originalInputChars: input.originalTextChars,
			includedMessageCount: input.includedMessageCount,
			omittedMessageCount: input.omittedMessageCount,
			truncatedMessageCount: input.truncatedMessageCount,
			truncatedToolResultCount: input.truncatedToolResultCount,
			imageCount: input.images.length + promptImageInputs.length,
			omittedImageCount: input.omittedImageCount,
			promptImageCount: promptImagePaths.length,
			promptImageLoadedCount: resolvedPromptImages.inputs.length,
			promptImageDataUriCount: promptDataUris.length,
			promptImageDataUriValidCount: resolvedPromptDataUris.validCount,
			promptImageDataUriRecoveredCount: resolvedPromptDataUris.recoveredPaths.length,
			promptImageDataUriRecoveredPaths: resolvedPromptDataUris.recoveredPaths,
			promptImagePaths: promptImagePaths.slice(0, MAX_PROMPT_IMAGES),
			promptImageSkips: resolvedPromptImages.skips.slice(0, MAX_PROMPT_IMAGES),
			promptPreview,
			outerToolCount: options.tools?.length ?? 0,
			vsCodeToolCount: dynamicToolSet.callableNames.size,
			deferredVsCodeToolCount: dynamicToolSet.deferredNames.size,
			skippedVsCodeToolCount: dynamicToolSet.skippedNames.length,
			compacted: compactionResult?.wasCompacted ?? false,
			modelContextWindow: compactionBudget.modelContextWindow,
			workingContextTarget: compactionBudget.workingContextTarget,
			compactionTokenBudget,
			outputReserveTokens: compactionBudget.outputReserveTokens,
			safetyReserveTokens: compactionBudget.safetyReserveTokens,
			messageCountAfterCompact: compactionResult?.messageCountAfter,
			messageCountBeforeCompact: compactionResult?.messageCountBefore,
			tokenEstimateAfterCompact: compactionResult?.tokenEstimateAfter,
			tokenEstimateBeforeCompact: compactionResult?.tokenEstimateBefore,
			modelOptionKeys: Object.keys(options.modelOptions ?? {}).sort(),
			copilotConversationIdPresent: copilotConversationId !== undefined,
			copilotTurnIndex,
			effort,
			summary,
			sandbox,
			approvalPolicy,
			vsCodeToolsOnly: true,
			planType: account.planType,
			persistProviderSessions: persistence.enabled,
			persistProviderSessionsOverride: persistence.persistProviderSessionsOverride,
			codexEphemeralThreadsOverride: persistence.codexEphemeralThreadsOverride,
			requestedEphemeral: useEphemeralThreads,
			continuation: Boolean(activeTurn),
			rolledOver,
			threadMode,
			threadReuseMissReason,
			continuationCallId: continuationMatch?.callId,
			inputMode,
			toolSchemaChars,
			eagerToolSchemaChars: JSON.stringify(dynamicToolSet.specs.filter(tool => tool.type === "function")).length,
		});

		let threadId: string;
		let bridge: CodexTurnBridge;
		if (activeTurn) {
			bridge = activeTurn.bridge;
			threadId = bridge.threadId;
			this.logSink?.log("codex.chat.turn_resumed", {
				threadId,
				turnId: bridge.turnId,
				callId: continuationMatch!.callId,
			});
		} else if (interruptedContinuation) {
			threadId = interruptedContinuation.threadId;
			// turn/start must not race the abandoned turn's interrupt.
			await this.pendingInterrupts.get(threadId);
			this.logSink?.log("codex.chat.interrupted_thread_reused", {
				threadId,
				inputMode,
				inputChars: input.text.length,
				previousTurnIndex: interruptedContinuation.copilotTurnIndex,
				currentTurnIndex: copilotTurnIndex,
				reason: interruptedContinuation.reason,
			}, "warn");
			bridge = this.createTurnBridge(threadId, model.id, interruptedContinuation.ephemeral);
		} else if (conversationContinuation) {
			threadId = conversationContinuation.threadId;
			this.logSink?.log("codex.chat.thread_reused", {
				threadId,
				inputMode,
				inputChars: input.text.length,
				strategy: conversationMatchStrategy,
				copilotConversationMatched,
				matchedUserMessages,
				toolCatalogChanged,
				threadToolCount: threadCallableNames.size,
				currentToolCount: dynamicToolSet.callableNames.size,
				callableToolCount: effectiveTools.callableNames.size,
			});
			bridge = this.createTurnBridge(threadId, model.id, conversationContinuation.ephemeral);
		} else {
			const thread = await this.requestWithPolicy<CodexThreadStartResponse>(
				"thread/start",
				autoCompactTokenLimit,
				policy => ({
					model: model.model || model.id,
					cwd,
					approvalPolicy,
					sandbox,
					environments: policy.environments,
					config: policy.config,
					developerInstructions: CODEX_DEVELOPER_INSTRUCTIONS,
					ephemeral: useEphemeralThreads,
					historyMode: "legacy",
					...(dynamicToolSet.specs.length > 0 ? { dynamicTools: dynamicToolSet.specs } : {}),
					...(serviceTier ? { serviceTier } : {}),
				})
			);
			threadId = thread.thread.id;
			this.logSink?.log("codex.chat.thread_started", {
				threadId,
				requestedEphemeral: useEphemeralThreads,
				returnedEphemeral: thread.thread.ephemeral,
				historyMode: thread.thread.historyMode,
			});
			try {
				assertCodexThreadPersistence(useEphemeralThreads, thread.thread.ephemeral);
			} catch (error) {
				try {
					await this.client.request("thread/delete", { threadId }, 10_000);
				} catch (deleteError) {
					this.logSink?.logError("codex.chat.thread_persistence_cleanup_failed", deleteError, { threadId });
				}
				throw error;
			}
			bridge = this.createTurnBridge(threadId, model.id, thread.thread.ephemeral);
		}
		if (!activeTurn) {
			const tokenEstimateAfterCompact = compactionResult?.tokenEstimateAfter
				?? estimateCodexInputTokens(input.text);
			bridge.setInputDiagnostics({
				inputMode: interruptedContinuation || conversationContinuation ? "user-turn" : "full",
				messageCountBeforeCompact: compactionResult?.messageCountBefore ?? inputMessages.length,
				messageCountAfterCompact: compactionResult?.messageCountAfter ?? serializedMessages.length,
				tokenEstimateBeforeCompact: compactionResult?.tokenEstimateBefore ?? tokenEstimateAfterCompact,
				tokenEstimateAfterCompact,
				compacted: compactionResult?.wasCompacted ?? false,
				compactionTokenBudget,
				hardInputTargetTokens: compactionBudget.messageTokenBudget,
				toolSchemaTokens,
				toolCount: dynamicToolSet.specs.length,
				threadMode,
				threadReuseMissReason,
				conversationKey: codexConversationKey(copilotConversationId),
				idleGapSeconds: conversationContinuation && !activeTurn && !interruptedContinuation
					? Math.max(0, Math.round((Date.now() - conversationContinuation.lastUsedAt) / 1000))
					: undefined,
			});
		}
		if (!activeTurn && effectiveTools.callableNames.size > 0) {
			this.dynamicToolContexts.set(threadId, {
				callableNames: effectiveTools.callableNames,
				toolNamespaces: effectiveTools.toolNamespaces,
				delegate: call => bridge.delegate(call),
			});
		}
		const nativeContextUsage = bridge.tokenUsage ?? this.tokenUsageByThread.get(threadId);
		if (nativeContextUsage) {
			progress.report(vscode.LanguageModelDataPart.text(
				JSON.stringify(createCodexNativeContextUsage(nativeContextUsage)), "usage"
			));
		}
		this.beginRuntimeMetrics(
			threadId,
			model.id,
			modelInfo,
			input.text,
			toolSchemaChars,
			nativeContextUsage
		);
		const segmentStartedAt = Date.now();
		let keepBridge = false;
		try {
			const recoverToolTurn = async (
				trigger: "stale-boundary" | "blocked-internal-tool" | "terminal-failed",
				failedTurnId: string | undefined,
				error: Error,
				interrupt: boolean
			): Promise<CodexTurnBoundary> => {
				const recoveryTurnParams = {
					threadId,
					input: [{
						type: "text",
						text: trigger === "blocked-internal-tool"
							? CODEX_BLOCKED_INTERNAL_TOOL_RECOVERY_PROMPT
							: CODEX_FAILED_TOOL_TURN_RECOVERY_PROMPT,
						text_elements: [],
					}],
					effort,
					summary: ["auto", "concise", "detailed", "none"].includes(summary) ? summary : "auto",
					...(serviceTier ? { serviceTier } : {}),
				};
				this.logSink?.log("codex.chat.turn_recovery_started", {
					threadId,
					turnId: failedTurnId,
					trigger,
					errorMessage: truncate(error.message, 1200),
				}, "warn");
				if (interrupt) {
					try {
						await bridge.interrupt();
					} catch (interruptError) {
						this.logSink?.logError("codex.chat.turn_recovery_interrupt_failed", interruptError, {
							threadId,
							turnId: failedTurnId,
						});
					}
				}
				try {
					const recovered = await bridge.restart(recoveryTurnParams, progress, token);
					this.logSink?.log("codex.chat.turn_recovery_finished", {
						threadId,
						failedTurnId,
						recoveryTurnId: bridge.turnId,
						trigger,
						outcome: recovered.kind,
						status: recovered.kind === "completed" ? recovered.completed.turn.status : "delegated",
					});
					return recovered;
				} catch (recoveryError) {
					this.logSink?.logError("codex.chat.turn_recovery_failed", recoveryError, {
						threadId,
						failedTurnId,
						recoveryTurnId: bridge.turnId,
						trigger,
					});
					throw recoveryError;
				}
			};
			let outcome: CodexTurnBoundary;
			try {
				outcome = activeTurn
					? await bridge.resume(
						new Map(continuationMatches.map(match => [
							match.callId,
							convertCodexToolResult(match.result, config.get("codexMaxToolResultChars", 12_000), match.name),
						])),
						progress,
						token
					)
					: await bridge.start({
						threadId,
						input: [
							{ type: "text", text: input.text, text_elements: [] },
							...input.images.map(url => ({ type: "image", url })),
							...promptImageInputs,
						],
						effort,
						summary: ["auto", "concise", "detailed", "none"].includes(summary) ? summary : "auto",
						...(serviceTier ? { serviceTier } : {}),
					}, progress, token);
			} catch (error) {
				const normalized = error instanceof Error ? error : new Error(String(error));
				const blockedInternalTool = normalized instanceof CodexInternalToolBlockedError;
				if (
					!token.isCancellationRequested
					&& (activeTurn || blockedInternalTool)
					&& shouldRecoverCodexToolTurnException(normalized)
				) {
					if (blockedInternalTool) {
						await bridge.waitForBlockedInternalToolInterrupt();
					}
					outcome = await recoverToolTurn(
						blockedInternalTool ? "blocked-internal-tool" : "stale-boundary",
						bridge.turnId,
						normalized,
						!blockedInternalTool
					);
				} else {
					this.logSink?.logError("codex.chat.request_failed", normalized, {
						threadId,
						turnId: bridge.turnId,
						inputMode,
						activeTurn: Boolean(activeTurn),
					});
					const limit = this.detectLimit(normalized);
					if (limit) {
						this.limitGate.note("codex", limit);
						this.publishSubagentProfiles();
						this.logSink?.log("codex.chat.limit_reached", {
							threadId,
							stage: "turn-request",
							window: limit.window,
							resetsAt: limit.resetAt?.toISOString(),
						}, "warn");
						reportLimitNotice(progress, "codex", limit, undefined, codexProviderLabel(this.account));
						return;
					}
					throw normalized;
				}
			}
			if (
				activeTurn
				&& outcome.kind === "completed"
				&& outcome.completed.turn.status === "failed"
				&& !token.isCancellationRequested
				&& shouldRecoverCodexFailedToolTurn(outcome.completed.turn.error?.message)
			) {
				const failedTurnId = outcome.completed.turn.id;
				const terminalError = new Error(outcome.completed.turn.error?.message || "Codex turn failed");
				outcome = await recoverToolTurn("terminal-failed", failedTurnId, terminalError, false);
			}
			if (outcome.kind === "delegated") {
				const active: ActiveCodexToolTurn = {
					bridge,
					modelId: model.id,
					runtimeKey: threadRuntimeKey,
					toolCatalogKey: threadToolCatalogKey,
					callableNames: threadCallableNames,
					toolNamespaces: threadToolNamespaces,
					toolSignatures: threadToolSignatures,
					createdAt: Date.now(),
					processGeneration: this.client.generation,
					copilotConversationId,
					copilotTurnIndex,
				};
				for (const call of bridge.reportedCalls) {
					this.activeToolTurns.set(call.callId, active);
				}
				keepBridge = true;
				this.logSink?.log("codex.chat.tool_delegated", {
					threadId,
					turnId: bridge.turnId,
					tool: outcome.call.tool,
					callId: outcome.call.callId,
					toolCount: bridge.reportedCalls.length,
					tools: bridge.reportedCalls.map(call => call.tool),
					durationMs: Date.now() - segmentStartedAt,
					totalDurationMs: Date.now() - bridge.startedAt,
					sameTurn: true,
				});
				return;
			}
			const completed = outcome.completed;
			if (completed.turn.status === "failed") {
				const error = new Error(completed.turn.error?.message || "Codex turn failed");
				const limit = this.detectLimit(error);
				this.logSink?.logError("codex.chat.failed", error, {
					threadId,
					turnId: completed.turn.id,
					inputMode,
					recoveryEligible: Boolean(activeTurn)
						&& !limit
						&& shouldRecoverCodexFailedToolTurn(completed.turn.error?.message),
				});
				if (limit) {
					// Waiting is the only useful action: remember the reset and answer with one line.
					this.limitGate.note("codex", limit);
					this.publishSubagentProfiles();
					this.logSink?.log("codex.chat.limit_reached", {
						threadId,
						window: limit.window,
						resetsAt: limit.resetAt?.toISOString(),
					}, "warn");
					reportLimitNotice(progress, "codex", limit, undefined, codexProviderLabel(this.account));
					return;
				}
				throw error;
			}
			if (completed.turn.status === "interrupted" || token.isCancellationRequested) {
				throw new vscode.CancellationError();
			}

			if (bridge.tokenUsage) {
				const liveMetrics = bridge.liveMetrics;
				const rolloutMetrics = await this.collectRolloutMetrics(
					threadId,
					bridge.turnId ?? completed.turn.id,
					bridge.ephemeral
				);
				const directMetrics = rolloutMetrics ?? liveMetrics;
				const inputDiagnostics = bridge.inputDiagnostics;
				const usageSegments = rolloutMetrics?.usageSegments ?? liveMetrics.usageSegments;
				const turnDiag: CodexTurnDiagnostics = {
					requestId: bridge.turnId ?? threadId,
					durationMs: Date.now() - bridge.startedAt,
					outputChars: bridge.finalTextChars,
					toolCalls: directMetrics.toolCalls,
					toolNames: directMetrics.toolNames,
					toolDuration: directMetrics.toolDuration,
					modelSegments: directMetrics.modelSegments,
					usageSegments,
					usageSegmentsTruncated: directMetrics.usageSegmentsTruncated,
					steps: mergeCodexTurnSteps(rolloutMetrics?.steps, liveMetrics.steps),
					firstModelEventLatencyMs: liveMetrics.firstModelEventLatencyMs
						?? rolloutMetrics?.firstModelEventLatencyMs,
					firstVisibleMessageLatencyMs: liveMetrics.firstVisibleMessageLatencyMs
						?? rolloutMetrics?.firstVisibleMessageLatencyMs,
					messageCount: inputDiagnostics?.messageCountBeforeCompact ?? messages.length,
					compacted: inputDiagnostics?.compacted ?? false,
					messageCountBeforeCompact: inputDiagnostics?.messageCountBeforeCompact,
					messageCountAfterCompact: inputDiagnostics?.messageCountAfterCompact,
					tokenEstimateBeforeCompact: inputDiagnostics?.tokenEstimateBeforeCompact,
					tokenEstimateAfterCompact: inputDiagnostics?.tokenEstimateAfterCompact,
					ephemeral: bridge.ephemeral,
					continuation: Boolean(activeTurn),
					inputMode: inputDiagnostics?.inputMode ?? inputMode,
					contextWindow: bridge.tokenUsage?.modelContextWindow ?? null,
					contextUsedTokens: bridge.tokenUsage.last.totalTokens,
					compactionTokenBudget: inputDiagnostics?.compactionTokenBudget,
					hardInputTargetTokens: inputDiagnostics?.hardInputTargetTokens
						?? Math.max(1, Math.ceil(maxInputChars / 4)),
					toolSchemaTokens: inputDiagnostics?.toolSchemaTokens ?? Math.ceil(toolSchemaChars / 4),
					toolCount: inputDiagnostics?.toolCount ?? dynamicToolSet.specs.length,
					metricsSource: directMetrics.source,
					lifecyclePhase: "completed",
					threadMode: inputDiagnostics?.threadMode ?? threadMode,
					threadReuseMissReason: inputDiagnostics?.threadReuseMissReason ?? threadReuseMissReason,
					conversationKey: inputDiagnostics?.conversationKey ?? codexConversationKey(copilotConversationId),
				idleGapSeconds: inputDiagnostics?.idleGapSeconds,
				};
				this.recordTokenUsage(threadId, model.id, bridge.tokenUsage, "completed", turnDiag);
				const usage = createCodexNativeContextUsage(bridge.tokenUsage);
				progress.report(vscode.LanguageModelDataPart.text(JSON.stringify(usage), "usage"));
				this.logSink?.log("chat.cache.report", buildCacheDiagnostics({
					provider: "codex",
					modelId: model.id,
					requestId: bridge.turnId ?? threadId,
					usage: calculatePromptCacheUsage(usage),
					session: {
						reused: Boolean(reusedThread),
						reuseMissReason: reusedThread
							? undefined
							: "no durable thread matched this conversation",
					},
				}));
			}
			this.logSink?.log("codex.chat.completed", {
				threadId,
				turnId: bridge.turnId,
				model: model.id,
				durationMs: Date.now() - bridge.startedAt,
				segmentDurationMs: Date.now() - segmentStartedAt,
				finalTextChars: bridge.finalTextChars,
				segmentTextChars: bridge.segmentText.length,
				tokenUsage: bridge.tokenUsage,
				inputMode,
			});
			const finalText = bridge.segmentText;
			if (finalText.trim()) {
				this.limitGate.clear("codex");
				await this.rememberConversationThread({
					threadId,
					ephemeral: bridge.ephemeral,
					modelId: model.id,
					runtimeKey: threadRuntimeKey,
					toolCatalogKey: threadToolCatalogKey,
					callableNames: threadCallableNames,
					toolNamespaces: threadToolNamespaces,
					toolSignatures: threadToolSignatures,
					copilotConversationId,
					copilotTurnIndex,
					anchor: createCodexConversationAnchor(messages, finalText),
					lastUsedAt: Date.now(),
					processGeneration: this.client.generation,
				});
				if (rolledOver) {
					await this.clearPendingRollover();
				}
			}
			this.statusChanges.fire(this.status);
			this.refreshStatusIfStale();
		} finally {
			if (copilotConversationId) {
				this.lastResponseEndedAtByConversation.set(copilotConversationId, Date.now());
			}
			if (!keepBridge) {
				// The turn that hits a usage limit fails; its tokens still used up the window.
				this.recordUnaccountedUsage(threadId, model.id, bridge.tokenUsage);
				this.finishRuntimeMetrics(threadId);
				this.dynamicToolContexts.delete(threadId);
				bridge.dispose();
			}
		}
	}

	provideTokenCount(
		_model: vscode.LanguageModelChatInformation,
		value: string | vscode.LanguageModelChatRequestMessage,
		_token: vscode.CancellationToken
	): Promise<number> {
		const startedAt = performance.now();
		const tokens = estimateCodexInputTokens(value);
		const stats = this.tokenCountStats;
		stats.calls++;
		stats.computeMs += performance.now() - startedAt;
		stats.firstAt ??= Date.now();
		stats.lastAt = Date.now();
		return Promise.resolve(tokens);
	}

	/** The host counts tokens per message before each request; returns and resets the counters for that gap. */
	private takeTokenCountStats(): { tokenCountCalls: number; tokenCountComputeMs: number; tokenCountSpanMs: number } {
		const stats = this.tokenCountStats;
		this.tokenCountStats = { calls: 0, computeMs: 0 };
		return {
			tokenCountCalls: stats.calls,
			tokenCountComputeMs: Math.round(stats.computeMs),
			tokenCountSpanMs: stats.firstAt !== undefined && stats.lastAt !== undefined ? stats.lastAt - stats.firstAt : 0,
		};
	}

	dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		this.clearSubagentCatalog();
		for (const active of new Set(this.activeToolTurns.values())) {
			active.bridge.dispose();
		}
		this.activeToolTurns.clear();
		this.interruptedToolThreads.clear();
		this.staleToolCalls.clear();
		this.pendingInterrupts.clear();
		this.dynamicToolContexts.clear();
		this.conversationThreads.clear();
		this.tokenUsageByThread.clear();
		this.accountedTokenUsageByThread.clear();
		if (this.runtimeRefreshTimer) {
			clearTimeout(this.runtimeRefreshTimer);
			this.runtimeRefreshTimer = undefined;
		}
		if (this.codexKeepAliveTimer) {
			clearInterval(this.codexKeepAliveTimer);
			this.codexKeepAliveTimer = undefined;
		}
		this.client.dispose();
		this.modelChanges.dispose();
		this.statusChanges.dispose();
		this.usageRecords.dispose();
		this.liveTurnUpdates.dispose();
	}

	private pruneActiveToolTurns(): void {
		const oldestAllowed = Date.now() - CODEX_CONTINUATION_TTL_MS;
		for (const [callId, active] of this.activeToolTurns) {
			if (active.createdAt < oldestAllowed || active.processGeneration !== this.client.generation) {
				this.activeToolTurns.delete(callId);
				this.abandonActiveToolTurn(active, "abandoned", active.processGeneration === this.client.generation);
			}
		}
		while (this.activeToolTurns.size > MAX_CODEX_CONTINUATIONS) {
			const oldestCallId = this.activeToolTurns.keys().next().value as string | undefined;
			if (!oldestCallId) {
				break;
			}
			const active = this.activeToolTurns.get(oldestCallId);
			this.activeToolTurns.delete(oldestCallId);
			if (active) {
				this.abandonActiveToolTurn(active, "abandoned", true);
			}
		}
		this.pruneInterruptedToolThreads();
	}

	private removeActiveToolTurn(active: ActiveCodexToolTurn): void {
		for (const [callId, candidate] of this.activeToolTurns) {
			if (candidate === active) {
				this.activeToolTurns.delete(callId);
			}
		}
		this.dynamicToolContexts.delete(active.bridge.threadId);
	}

	private rememberStaleToolCalls(active: ActiveCodexToolTurn, reason: string): void {
		const stale = {
			reason,
			expiresAt: Date.now() + CODEX_CONTINUATION_TTL_MS,
			copilotTurnIndex: active.copilotTurnIndex,
		};
		for (const [callId, candidate] of this.activeToolTurns) {
			if (candidate === active) {
				this.staleToolCalls.set(callId, stale);
			}
		}
		for (const pending of active.bridge.pendingCalls) {
			this.staleToolCalls.set(pending.callId, stale);
		}
		this.pruneStaleToolCalls();
	}

	private pruneStaleToolCalls(): void {
		const now = Date.now();
		for (const [callId, stale] of this.staleToolCalls) {
			if (stale.expiresAt <= now) {
				this.staleToolCalls.delete(callId);
			}
		}
		while (this.staleToolCalls.size > MAX_CODEX_CONTINUATIONS * 4) {
			const oldestCallId = this.staleToolCalls.keys().next().value as string | undefined;
			if (!oldestCallId) {
				break;
			}
			this.staleToolCalls.delete(oldestCallId);
		}
	}

	private toInterruptedToolThread(
		active: ActiveCodexToolTurn,
		reason: RecoverableInterruptedCodexThread["reason"]
	): RecoverableInterruptedCodexThread | undefined {
		if (!active.copilotConversationId || active.processGeneration !== this.client.generation) {
			return undefined;
		}
		return {
			threadId: active.bridge.threadId,
			ephemeral: active.bridge.ephemeral,
			modelId: active.modelId,
			runtimeKey: active.runtimeKey,
			toolCatalogKey: active.toolCatalogKey,
			callableNames: active.callableNames,
			toolNamespaces: active.toolNamespaces,
			toolSignatures: active.toolSignatures,
			copilotConversationId: active.copilotConversationId,
			copilotTurnIndex: active.copilotTurnIndex,
			processGeneration: active.processGeneration,
			interruptedAt: Date.now(),
			reason,
		};
	}

	private rememberInterruptedToolThread(
		active: ActiveCodexToolTurn,
		reason: RecoverableInterruptedCodexThread["reason"]
	): RecoverableInterruptedCodexThread | undefined {
		const recoverable = this.toInterruptedToolThread(active, reason);
		if (recoverable) {
			this.interruptedToolThreads.set(recoverable.threadId, recoverable);
			this.pruneInterruptedToolThreads();
		}
		return recoverable;
	}

	/** The chat left this conversation; its suspended tool turns will never get their results. */
	abandonConversation(conversationId: string): void {
		const turns = [...new Set(this.activeToolTurns.values())].filter(active => active.copilotConversationId === conversationId);
		for (const active of turns) {
			this.logSink?.log("codex.chat.conversation_abandoned", { threadId: active.bridge.threadId, turnId: active.bridge.turnId });
			// The thread stays resumable in case the user returns to that chat.
			this.abandonActiveToolTurn(active, "abandoned", active.processGeneration === this.client.generation);
		}
	}

	private abandonActiveToolTurn(
		active: ActiveCodexToolTurn,
		phase: Exclude<CodexTurnLifecyclePhase, "running" | "completed"> = "abandoned",
		preserveThread = false
	): void {
		this.rememberStaleToolCalls(active, phase);
		this.removeActiveToolTurn(active);
		if (preserveThread) {
			this.rememberInterruptedToolThread(active, phase === "timed_out" ? "timed_out" : "abandoned");
		}
		active.bridge.dispose();
		this.emitLiveTurnUpdate(
			active.bridge,
			active.modelId,
			phase,
			phase === "timed_out"
				? "Native VS Code tool execution timed out after 30 minutes."
				: "The active native VS Code tool turn was abandoned before completion."
		);
		this.finishRuntimeMetrics(active.bridge.threadId);
		const threadId = active.bridge.threadId;
		const turnId = active.bridge.turnId;
		const settled: Promise<void> = active.bridge.interrupt()
			.catch(error => {
				if (isCodexNoActiveTurnError(error)) {
					this.logSink?.log("codex.chat.abandon_interrupt_skipped", { threadId, turnId, reason: "no-active-turn" }, "debug");
					return;
				}
				this.logSink?.logError("codex.chat.abandon_interrupt_failed", error, { threadId, turnId });
			})
			.finally(() => {
				if (this.pendingInterrupts.get(threadId) === settled) {
					this.pendingInterrupts.delete(threadId);
				}
			});
		this.pendingInterrupts.set(threadId, settled);
	}

	private async interruptActiveToolTurn(
		active: ActiveCodexToolTurn,
		reason: "interrupted"
	): Promise<RecoverableInterruptedCodexThread | undefined> {
		this.rememberStaleToolCalls(active, reason);
		this.removeActiveToolTurn(active);
		try {
			try {
				await active.bridge.interrupt();
			} catch (error) {
				// The turn already ended on its own; the thread is idle and safe to reuse.
				if (!isCodexNoActiveTurnError(error)) {
					throw error;
				}
				this.logSink?.log("codex.chat.steering_interrupt_skipped", {
					threadId: active.bridge.threadId,
					turnId: active.bridge.turnId,
					reason: "no-active-turn",
				}, "debug");
			}
			const recoverable = this.rememberInterruptedToolThread(active, reason);
			active.bridge.dispose();
			this.emitLiveTurnUpdate(
				active.bridge,
				active.modelId,
				"interrupted",
				"A newer user turn interrupted the pending native VS Code tool boundary."
			);
			this.finishRuntimeMetrics(active.bridge.threadId);
			return recoverable;
		} catch (error) {
			active.bridge.dispose();
			this.emitLiveTurnUpdate(
				active.bridge,
				active.modelId,
				"failed",
				"The pending tool turn could not be interrupted safely; a fresh thread is required."
			);
			this.finishRuntimeMetrics(active.bridge.threadId);
			this.logSink?.logError("codex.chat.steering_interrupt_failed", error, {
				threadId: active.bridge.threadId,
				turnId: active.bridge.turnId,
			});
			return undefined;
		}
	}

	private takeInterruptedToolThread(
		modelId: string,
		runtimeKey: string,
		copilotConversationId: string,
		copilotTurnIndex: number | undefined
	): RecoverableInterruptedCodexThread | undefined {
		this.pruneInterruptedToolThreads();
		const candidate = [...this.interruptedToolThreads.values()]
			.filter(entry =>
				entry.modelId === modelId
				&& entry.runtimeKey === runtimeKey
				&& entry.copilotConversationId === copilotConversationId
				&& entry.processGeneration === this.client.generation
				&& (
					copilotTurnIndex === undefined
					|| entry.copilotTurnIndex === undefined
					|| copilotTurnIndex > entry.copilotTurnIndex
				)
			)
			.sort((left, right) => right.interruptedAt - left.interruptedAt)[0];
		if (candidate) {
			this.interruptedToolThreads.delete(candidate.threadId);
		}
		return candidate;
	}

	private pruneInterruptedToolThreads(): void {
		const oldestAllowed = Date.now() - CODEX_CONTINUATION_TTL_MS;
		for (const [threadId, entry] of this.interruptedToolThreads) {
			if (entry.interruptedAt < oldestAllowed || entry.processGeneration !== this.client.generation) {
				this.interruptedToolThreads.delete(threadId);
			}
		}
		while (this.interruptedToolThreads.size > MAX_CODEX_CONTINUATIONS) {
			const oldest = [...this.interruptedToolThreads.values()]
				.sort((left, right) => left.interruptedAt - right.interruptedAt)[0];
			if (!oldest) {
				break;
			}
			this.interruptedToolThreads.delete(oldest.threadId);
		}
	}

	private async collectRolloutMetrics(
		threadId: string,
		turnId: string,
		ephemeral: boolean
	): Promise<CodexRolloutTurnMetrics | undefined> {
		if (ephemeral) {
			return undefined;
		}
		try {
			let rolloutPath = this.rolloutPathByThread.get(threadId);
			if (!rolloutPath) {
				const response = await this.client.request<CodexThreadReadResponse>(
					"thread/read",
					{ threadId },
					5_000
				);
				if (typeof response.thread.path !== "string" || !response.thread.path.trim()) {
					return undefined;
				}
				rolloutPath = response.thread.path;
				this.rolloutPathByThread.set(threadId, rolloutPath);
				while (this.rolloutPathByThread.size > MAX_CODEX_CONVERSATIONS * 2) {
					this.rolloutPathByThread.delete(this.rolloutPathByThread.keys().next().value as string);
				}
			}
			const readStartedAt = Date.now();
			let metrics: CodexRolloutTurnMetrics | undefined;
			for (let attempt = 0; attempt < 3; attempt++) {
				metrics = await readCodexRolloutMetrics(rolloutPath, turnId);
				if (metrics?.completed) {
					break;
				}
				if (attempt < 2) {
					await new Promise<void>(resolve => setTimeout(resolve, 25 * (attempt + 1)));
				}
			}
			if (metrics) {
				this.logSink?.log("codex.chat.rollout_metrics", {
					threadId,
					turnId,
					completed: metrics.completed,
					modelSegments: metrics.modelSegments,
					toolCalls: metrics.toolCalls,
					toolOutputs: metrics.toolOutputs,
					toolDurationMs: metrics.toolDuration,
					firstModelEventLatencyMs: metrics.firstModelEventLatencyMs,
					firstVisibleMessageLatencyMs: metrics.firstVisibleMessageLatencyMs,
					readMs: Date.now() - readStartedAt,
				});
			}
			return metrics?.completed ? metrics : undefined;
		} catch (error) {
			this.rolloutPathByThread.delete(threadId);
			this.logSink?.log("codex.chat.rollout_metrics_unavailable", {
				threadId,
				turnId,
				error: error instanceof Error ? error.message : String(error),
			}, "debug");
			return undefined;
		}
	}

	private beginRuntimeMetrics(
		threadId: string,
		modelId: string,
		modelInfo: vscode.LanguageModelChatInformation,
		inputText: string,
		toolSchemaChars: number,
		knownUsage: CodexThreadTokenUsage | undefined
	): void {
		const incrementalInput = estimateCodexInputTokens(inputText);
		const inputTokens = knownUsage
			? knownUsage.last.totalTokens + incrementalInput
			: incrementalInput
				+ Math.ceil(toolSchemaChars / 4)
				+ estimateCodexInputTokens(CODEX_DEVELOPER_INSTRUCTIONS);
		const configuredWindow = modelInfo.maxInputTokens + modelInfo.maxOutputTokens;
		const contextWindow = knownUsage?.modelContextWindow
			?? (Number.isFinite(configuredWindow) && configuredWindow > 0 ? configuredWindow : undefined);
		this.lastModelId = modelId;
		this.liveRuntimeThreadId = threadId;
		this.liveRuntimeMetrics = {
			modelId,
			phase: "running",
			estimated: true,
			inputTokens,
			outputTokens: 0,
			cachedInputTokens: knownUsage?.last.cachedInputTokens,
			contextUsedTokens: inputTokens,
			contextWindowTokens: contextWindow,
			contextUsagePercent: contextWindow && contextWindow > 0
				? inputTokens / contextWindow * 100
				: undefined,
			contextDetail: knownUsage
				? "Live estimate based on the previous exact app-server snapshot plus the new input"
				: "Live estimate based on serialized input, developer instructions, and tool schemas",
			updatedAt: Date.now(),
		};
		this.statusChanges.fire(this.status);
	}

	/** Reports tokens a failed or cancelled turn consumed that no completed turn accounted for. */
	private recordUnaccountedUsage(threadId: string, modelId: string, usage: CodexThreadTokenUsage | undefined): void {
		if (!usage) {
			return;
		}
		const delta = diffCodexThreadUsage(usage, this.accountedTokenUsageByThread.get(threadId));
		this.accountedTokenUsageByThread.set(threadId, usage);
		if (delta) {
			this.logSink?.log("codex.chat.usage_recorded_after_failure", { threadId, model: modelId, ...delta });
			this.usageRecords.fire({ modelId, ...delta });
		}
	}

	private recordTokenUsage(
		threadId: string,
		modelId: string,
		usage: CodexThreadTokenUsage,
		phase: "running" | "completed",
		turnDiagnostics?: CodexTurnDiagnostics
	): void {
		this.tokenUsageByThread.set(threadId, usage);
		const observedContextWindow = usage.modelContextWindow;
		if (
			observedContextWindow !== null
			&& observedContextWindow !== undefined
			&& observedContextWindow > 0
			&& this.observedContextWindows.get(modelId) !== observedContextWindow
		) {
			this.observedContextWindows.set(modelId, observedContextWindow);
			this.logSink?.log("codex.context_window.observed", { model: modelId, window: observedContextWindow });
			this.publishFollowedContext();
			this.modelChanges.fire();
		}
		if (phase === "completed") {
			const delta = diffCodexThreadUsage(usage, this.accountedTokenUsageByThread.get(threadId));
			this.accountedTokenUsageByThread.set(threadId, usage);
			if (delta) {
				this.usageRecords.fire({ modelId, ...delta, turnDiagnostics });
			}
		}
		this.lastTokenUsage = usage;
		this.lastModelId = modelId;
		this.lastCacheHitPercent = usage.last.inputTokens > 0
			? usage.last.cachedInputTokens / usage.last.inputTokens * 100
			: undefined;
		if (this.liveRuntimeThreadId === threadId) {
			this.liveRuntimeMetrics = mapCodexTokenUsageMetrics(modelId, usage, phase);
		}
		this.statusChanges.fire(this.status);
	}

	private recordOutputProgress(threadId: string, estimatedOutputTokens: number): void {
		const current = this.liveRuntimeMetrics;
		if (!current || this.liveRuntimeThreadId !== threadId || current.phase !== "running") {
			return;
		}
		const outputTokens = Math.max(current.outputTokens ?? 0, estimatedOutputTokens);
		const contextUsedTokens = (current.inputTokens ?? 0) + outputTokens;
		this.liveRuntimeMetrics = {
			...current,
			estimated: true,
			outputTokens,
			contextUsedTokens,
			contextUsagePercent: current.contextWindowTokens && current.contextWindowTokens > 0
				? contextUsedTokens / current.contextWindowTokens * 100
				: undefined,
			updatedAt: Date.now(),
		};
		this.scheduleRuntimeRefresh();
	}

	private finishRuntimeMetrics(threadId: string): void {
		if (this.liveRuntimeThreadId !== threadId || !this.liveRuntimeMetrics) {
			return;
		}
		if (this.liveRuntimeMetrics.phase === "running") {
			this.liveRuntimeMetrics = { ...this.liveRuntimeMetrics, phase: "completed", updatedAt: Date.now() };
			this.statusChanges.fire(this.status);
		}
	}

	private scheduleRuntimeRefresh(): void {
		if (this.runtimeRefreshTimer) {
			return;
		}
		this.runtimeRefreshTimer = setTimeout(() => {
			this.runtimeRefreshTimer = undefined;
			this.statusChanges.fire(this.status);
		}, 200);
		this.runtimeRefreshTimer.unref?.();
	}

	private createTurnBridge(
		threadId: string,
		modelId: string,
		ephemeral: boolean
	): CodexTurnBridge {
		return new CodexTurnBridge(this.client, threadId, this.logSink, (bridge, reason) => {
			const active = [...this.activeToolTurns.values()].find(candidate => candidate.bridge === bridge);
			if (active) {
				const phase: Exclude<CodexTurnLifecyclePhase, "running" | "completed"> = reason === "timeout"
					? "timed_out"
					: "failed";
				this.logSink?.log(reason === "timeout" ? "codex.chat.tool_timeout" : "codex.chat.client_stopped", {
					threadId: bridge.threadId,
					turnId: bridge.turnId,
				}, "warn");
				this.abandonActiveToolTurn(active, phase, reason === "timeout");
			}
		}, (_bridge, usage) => {
			this.recordTokenUsage(threadId, modelId, usage, "running");
		}, (_bridge, estimatedOutputTokens) => {
			this.recordOutputProgress(threadId, estimatedOutputTokens);
		}, ephemeral, true, bridge => {
			this.emitLiveTurnUpdate(bridge, modelId);
		});
	}

	private readonly coldSegmentLoggedBridges = new Set<CodexTurnBridge>();

	/**
	 * Diagnoses an unexplained cold first segment on a reused thread.  Codex's
	 * server-side prompt cache occasionally misses on a fresh turn even though
	 * the previous turn ended moments earlier with a warm segment; this logs
	 * the idle gap and prefix delta so the cause (TTL expiry vs. eviction /
	 * backend routing) can be told apart.
	 */
	private diagnoseColdFirstSegment(
		bridge: CodexTurnBridge,
		modelId: string,
		inputDiagnostics: CodexTurnInputDiagnostics | undefined,
		liveMetrics: CodexLiveTurnMetrics
	): void {
		const segments = liveMetrics.usageSegments;
		if (
			this.coldSegmentLoggedBridges.has(bridge)
			|| segments.length !== 1
			|| segments[0].cachedInputTokens > 0
			|| (inputDiagnostics?.threadMode !== "reused"
				&& inputDiagnostics?.threadMode !== "interrupted-resume"
				&& inputDiagnostics?.threadMode !== "rollover")
		) {
			return;
		}
		this.coldSegmentLoggedBridges.add(bridge);
		const thread = [...this.conversationThreads.values()]
			.find(candidate => candidate.threadId === bridge.threadId);
		const previousUsage = this.tokenUsageByThread.get(bridge.threadId);
		this.logSink?.log("codex.chat.cold_first_segment", {
			modelId,
			threadId: bridge.threadId,
			turnId: bridge.turnId,
			threadMode: inputDiagnostics?.threadMode,
			conversationKey: inputDiagnostics?.conversationKey,
			compacted: inputDiagnostics?.compacted ?? false,
			idleGapSeconds: inputDiagnostics?.idleGapSeconds
				?? (thread ? Math.max(0, Math.round((Date.now() - thread.lastUsedAt) / 1000)) : undefined),
			firstInputTokens: segments[0].inputTokens,
			previousLastInputTokens: previousUsage?.last.inputTokens,
			previousSegmentRecordedAt: thread?.lastUsedAt
				? new Date(thread.lastUsedAt).toISOString()
				: undefined,
			firstSegmentRecordedAt: segments[0].recordedAt,
		}, "warn");
	}

	private emitLiveTurnUpdate(
		bridge: CodexTurnBridge,
		modelId: string,
		phase: CodexLiveTurnUpdate["phase"] = "running",
		terminalDetail?: string
	): void {
		const usage = bridge.tokenUsage;
		const inputDiagnostics = bridge.inputDiagnostics;
		const liveMetrics = bridge.liveMetrics;
		this.diagnoseColdFirstSegment(bridge, modelId, inputDiagnostics, liveMetrics);
		const contextWindow = usage?.modelContextWindow
			?? this.clampNumber(
				this.getConfig().get("codexContextLength", DEFAULT_CODEX_CONTEXT_LENGTH),
				32_768,
				1_048_576,
				DEFAULT_CODEX_CONTEXT_LENGTH
			);
		const inputTokens = usage?.last.inputTokens
			?? inputDiagnostics?.tokenEstimateAfterCompact
			?? 0;
		const outputTokens = usage?.last.outputTokens ?? 0;
		const reasoningOutputTokens = usage?.last.reasoningOutputTokens ?? 0;
		const cachedInputTokens = usage?.last.cachedInputTokens ?? 0;
		const contextUsedTokens = usage?.last.totalTokens
			?? inputTokens + outputTokens + reasoningOutputTokens;
		const update: CodexLiveTurnUpdate = {
			phase,
			modelId,
			inputTokens,
			outputTokens,
			cachedInputTokens,
			reasoningOutputTokens,
			turnDiagnostics: {
				requestId: bridge.turnId ?? `${bridge.threadId}:starting`,
				durationMs: Math.max(0, Date.now() - bridge.startedAt),
				outputChars: bridge.finalTextChars,
				toolCalls: liveMetrics.toolCalls,
				toolNames: liveMetrics.toolNames,
				toolDuration: liveMetrics.toolDuration,
				modelSegments: liveMetrics.modelSegments,
				usageSegments: liveMetrics.usageSegments,
				usageSegmentsTruncated: liveMetrics.usageSegmentsTruncated,
				steps: liveMetrics.steps,
				firstModelEventLatencyMs: liveMetrics.firstModelEventLatencyMs,
				firstVisibleMessageLatencyMs: liveMetrics.firstVisibleMessageLatencyMs,
				messageCount: inputDiagnostics?.messageCountBeforeCompact ?? 1,
				compacted: inputDiagnostics?.compacted ?? false,
				messageCountBeforeCompact: inputDiagnostics?.messageCountBeforeCompact,
				messageCountAfterCompact: inputDiagnostics?.messageCountAfterCompact,
				tokenEstimateBeforeCompact: inputDiagnostics?.tokenEstimateBeforeCompact,
				tokenEstimateAfterCompact: inputDiagnostics?.tokenEstimateAfterCompact,
				ephemeral: bridge.ephemeral,
				continuation: inputDiagnostics?.inputMode === "user-turn",
				inputMode: inputDiagnostics?.inputMode ?? "full",
				contextWindow,
				contextUsedTokens,
				compactionTokenBudget: inputDiagnostics?.compactionTokenBudget,
				hardInputTargetTokens: inputDiagnostics?.hardInputTargetTokens ?? contextWindow,
				toolSchemaTokens: inputDiagnostics?.toolSchemaTokens ?? 0,
				toolCount: inputDiagnostics?.toolCount ?? 0,
				metricsSource: "live",
				lifecyclePhase: phase,
				terminalDetail,
				threadMode: inputDiagnostics?.threadMode,
				threadReuseMissReason: inputDiagnostics?.threadReuseMissReason,
				conversationKey: inputDiagnostics?.conversationKey,
				idleGapSeconds: inputDiagnostics?.idleGapSeconds,
			},
		};
		this.liveTurnUpdates.fire(update);
		if (phase !== "running" && usage) {
			const delta = diffCodexThreadUsage(usage, this.accountedTokenUsageByThread.get(bridge.threadId));
			this.accountedTokenUsageByThread.set(bridge.threadId, usage);
			if (delta) {
				this.usageRecords.fire({
					modelId,
					...delta,
					turnDiagnostics: update.turnDiagnostics,
				});
			}
		}
	}

	private async rememberConversationThread(conversation: CodexConversationThread): Promise<void> {
		this.conversationThreads.set(conversation.threadId, conversation);
		this.pruneConversationThreads();
		await this.persistDurableConversationThreads();
	}

	private pruneConversationThreads(): void {
		const oldestAllowed = Date.now() - PROVIDER_DURABLE_SESSION_TTL_MS;
		let changed = false;
		for (const [threadId, conversation] of this.conversationThreads) {
			if (
				conversation.lastUsedAt < oldestAllowed
				|| (conversation.ephemeral && conversation.processGeneration !== this.client.generation)
			) {
				this.conversationThreads.delete(threadId);
				changed = true;
			}
		}
		while (this.conversationThreads.size > MAX_CODEX_CONVERSATIONS) {
			const oldest = [...this.conversationThreads.values()]
				.sort((left, right) => left.lastUsedAt - right.lastUsedAt)[0];
			if (!oldest) {
				break;
			}
			this.conversationThreads.delete(oldest.threadId);
			changed = true;
		}
		if (changed) {
			void this.persistDurableConversationThreads();
		}
	}

	private durableSessionsEnabled(): boolean {
		const config = this.getConfig();
		return resolveCodexSessionPersistence({
			persistProviderSessions: config.inspect<boolean>("persistProviderSessions"),
			codexEphemeralThreads: config.inspect<boolean>("codexEphemeralThreads"),
		}).enabled;
	}

	private loadDurableConversationThreads(): void {
		const stored = this.workspaceState?.get<unknown>(this.stateKey(CODEX_DURABLE_CONVERSATION_STATE_KEY));
		if (!Array.isArray(stored)) {
			return;
		}
		const oldestAllowed = Date.now() - PROVIDER_DURABLE_SESSION_TTL_MS;
		for (const candidate of stored) {
			if (!candidate || typeof candidate !== "object") {
				continue;
			}
			const entry = candidate as Partial<PersistedCodexConversationThread>;
			if (
				typeof entry.threadId !== "string"
				|| typeof entry.modelId !== "string"
				|| typeof entry.runtimeKey !== "string"
				|| typeof entry.toolCatalogKey !== "string"
				|| !Array.isArray(entry.callableNames)
				|| !Array.isArray(entry.toolNamespaces)
				|| !Array.isArray(entry.toolSignatures)
				|| !entry.anchor
				|| typeof entry.lastUsedAt !== "number"
				|| entry.lastUsedAt < oldestAllowed
			) {
				continue;
			}
			this.conversationThreads.set(entry.threadId, {
				threadId: entry.threadId,
				ephemeral: false,
				modelId: entry.modelId,
				runtimeKey: entry.runtimeKey,
				toolCatalogKey: entry.toolCatalogKey,
				callableNames: new Set(entry.callableNames.filter(value => typeof value === "string")),
				toolNamespaces: new Map(entry.toolNamespaces.filter(pair =>
					Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string"
				)),
				toolSignatures: new Map(entry.toolSignatures.filter(pair =>
					Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string"
				)),
				copilotConversationId: typeof entry.copilotConversationId === "string"
					? entry.copilotConversationId
					: undefined,
				copilotTurnIndex: typeof entry.copilotTurnIndex === "number"
					? entry.copilotTurnIndex
					: undefined,
				anchor: entry.anchor,
				lastUsedAt: entry.lastUsedAt,
				processGeneration: -1,
			});
		}
	}

	private loadPendingRollover(): void {
		const candidate = this.workspaceState?.get<unknown>(this.stateKey(CODEX_PENDING_ROLLOVER_STATE_KEY));
		if (!candidate || typeof candidate !== "object") {
			return;
		}
		const entry = candidate as Partial<PendingCodexThreadRollover>;
		if (
			typeof entry.threadId !== "string"
			|| typeof entry.modelId !== "string"
			|| typeof entry.armedAt !== "number"
			|| Date.now() - entry.armedAt > CODEX_PENDING_ROLLOVER_TTL_MS
		) {
			void Promise.resolve(
				this.workspaceState?.update(this.stateKey(CODEX_PENDING_ROLLOVER_STATE_KEY), undefined)
			).catch(error => this.logSink?.logError("codex.rollover_state.clear_failed", error));
			return;
		}
		this.pendingRollover = entry as PendingCodexThreadRollover;
	}

	private getPendingRollover(modelId: string): PendingCodexThreadRollover | undefined {
		if (!this.pendingRollover) {
			return undefined;
		}
		if (Date.now() - this.pendingRollover.armedAt > CODEX_PENDING_ROLLOVER_TTL_MS) {
			void this.clearPendingRollover();
			return undefined;
		}
		return this.pendingRollover.modelId === modelId ? this.pendingRollover : undefined;
	}

	private async clearPendingRollover(): Promise<void> {
		this.pendingRollover = undefined;
		if (this.workspaceState) {
			await Promise.resolve(
				this.workspaceState.update(this.stateKey(CODEX_PENDING_ROLLOVER_STATE_KEY), undefined)
			);
		}
	}

	private async persistDurableConversationThreads(): Promise<void> {
		if (!this.workspaceState || !this.durableSessionsEnabled()) {
			return;
		}
		const oldestAllowed = Date.now() - PROVIDER_DURABLE_SESSION_TTL_MS;
		const entries: PersistedCodexConversationThread[] = [...this.conversationThreads.values()]
			.filter(conversation => !conversation.ephemeral && conversation.lastUsedAt >= oldestAllowed)
			.sort((left, right) => right.lastUsedAt - left.lastUsedAt)
			.slice(0, MAX_CODEX_CONVERSATIONS)
			.map(conversation => ({
				threadId: conversation.threadId,
				modelId: conversation.modelId,
				runtimeKey: conversation.runtimeKey,
				toolCatalogKey: conversation.toolCatalogKey,
				callableNames: [...conversation.callableNames],
				toolNamespaces: [...conversation.toolNamespaces],
				toolSignatures: [...conversation.toolSignatures],
				copilotConversationId: conversation.copilotConversationId,
				copilotTurnIndex: conversation.copilotTurnIndex,
				anchor: conversation.anchor,
				lastUsedAt: conversation.lastUsedAt,
			}));
		try {
			await this.workspaceState.update(this.stateKey(CODEX_DURABLE_CONVERSATION_STATE_KEY), entries);
			this.logSink?.log("codex.session_state.persisted", {
				threadCount: entries.length,
				threadIds: entries.map(entry => entry.threadId),
			});
		} catch (error) {
			this.logSink?.logError("codex.session_state.persist_failed", error);
		}
	}

	/** Sends a thread request with the VS Code-only policy, dropping the code-mode table once if the CLI rejects it. */
	private async requestWithPolicy<T>(
		method: "thread/start" | "thread/resume",
		autoCompactTokenLimit: number | undefined,
		buildParams: (policy: CodexVsCodeOnlyPolicy) => Record<string, unknown>,
		timeoutMs?: number
	): Promise<T> {
		const send = (): Promise<T> => this.client.request<T>(
			method,
			buildParams(createCodexVsCodeOnlyPolicy(autoCompactTokenLimit, {
				codeModeConfig: !this.codeModeConfigRejected,
			})),
			timeoutMs
		);
		try {
			return await send();
		} catch (error) {
			if (this.codeModeConfigRejected || !isCodexCodeModeConfigRejection(error)) {
				throw error;
			}
			this.codeModeConfigRejected = true;
			this.logSink?.log("codex.code_mode_config.rejected", {
				method,
				error: error instanceof Error ? truncate(error.message, 600) : String(error),
			}, "warn");
			return send();
		}
	}

	private async reattachDurableThread(conversation: CodexConversationThread): Promise<boolean> {
		try {
			const autoCompactTokenLimit = this.autoCompactTokenLimit(conversation.modelId);
			const policy = createCodexVsCodeOnlyPolicy(autoCompactTokenLimit);
			const cwd = normalizeCodexRuntimeCwd(
				vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd()
			);
			const model = this.models.get(conversation.modelId);
			const resumed = await this.requestWithPolicy<CodexThreadResumeResponse>(
				"thread/resume",
				autoCompactTokenLimit,
				current => ({
					threadId: conversation.threadId,
					excludeTurns: true,
					model: model?.model || conversation.modelId,
					cwd,
					approvalPolicy: current.approvalPolicy,
					sandbox: current.sandbox,
					config: current.config,
					developerInstructions: CODEX_DEVELOPER_INSTRUCTIONS,
				}),
				15_000
			);
			if (resumed.thread.id !== conversation.threadId) {
				throw new Error(
					`Codex resumed unexpected thread ${resumed.thread.id}; expected ${conversation.threadId}`
				);
			}
			assertCodexThreadPersistence(false, resumed.thread.ephemeral);
			conversation.processGeneration = this.client.generation;
			this.logSink?.log("codex.chat.thread_reattached", {
				threadId: conversation.threadId,
				historyMode: resumed.thread.historyMode,
				conversationIdPresent: conversation.copilotConversationId !== undefined,
				settingsReapplied: true,
				cwd,
				approvalPolicy: policy.approvalPolicy,
				sandbox: policy.sandbox,
			});
			return true;
		} catch (error) {
			this.logSink?.logError("codex.chat.thread_reattach_failed", error, {
				threadId: conversation.threadId,
			});
			this.conversationThreads.delete(conversation.threadId);
			void this.persistDurableConversationThreads();
			return false;
		}
	}

	private clearSubagentCatalog(): void {
		setSubagentModelProfiles("codex", [], this.account.id);
	}

	/**
	 * Every signed-in account offers its Luna and Terra under one label, "GPT-6-Luna (Codex)", so a
	 * subagent is not bound to one subscription: the account with the most subscription limit left is
	 * tried first, then list order, and an account whose limit is used up drops out until it resets.
	 */
	private publishSubagentProfiles(): void {
		if (this.needsSignIn) {
			// An account without a login must not take the shared label from one that can run.
			this.clearSubagentCatalog();
			return;
		}
		// The gate covers a limit a request just hit, before the next usage report says so.
		const limited = this.isCodexRateLimitReached() || this.limitGate.blocked("codex") !== undefined;
		// A call to a used-up model is answered with this reset instead of starting a run.
		const gate = resolveCodexLimitGate(this.lastRateLimitSnapshot);
		const resetAt = limited ? this.limitGate.get("codex")?.resetAt ?? (gate.kind === "limited" ? gate.match.resetAt : undefined) : undefined;
		// The window that blocks, not the 5-hour one: a used-up week showed "(1%)" from the fresh 5-hour window.
		const usedPercents = [this.lastRateLimitSnapshot?.primary?.usedPercent, this.lastRateLimitSnapshot?.secondary?.usedPercent]
			.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
		const blockingPercent = usedPercents.length > 0 ? Math.max(0, Math.min(100, Math.round(Math.max(...usedPercents)))) : undefined;
		// No usage report yet counts as 0%, so a fresh account is tried and its limits become known.
		const priority = (blockingPercent ?? 0) * 100 + (this.account.order ?? 0);
		const blockingWindow = gate.kind === "limited" ? gate.match.window : undefined;
		const limitText = blockingWindow ? `ChatGPT ${blockingWindow} limit reached` : "ChatGPT subscription limit reached";
		setSubagentModelProfiles("codex", [...this.models.values()].map(model => ({
			// The id is this account's picker model, so the chat runs the subagent on this account.
			id: encodeCodexAccountModelId(this.account.id, model.id),
			label: `${model.displayName} (Codex)`,
			provider: "codex",
			defaultEffort: "high",
			availability: limited ? "unavailable" : "available",
			availabilityReason: limited
				? `${codexProviderLabel(this.account)}: ${limitText} (${blockingPercent ?? "unknown"}%)`
				: "Model is present in the current ChatGPT subscription catalog",
			...(resetAt && !Number.isNaN(resetAt.getTime()) ? { unavailableUntil: resetAt.toISOString() } : {}),
			availabilityCheckedAt: Date.now(),
			useWhen: codexSubagentUseWhen(model.id),
		})), this.account.id, priority);
	}

	private mapKnownModels(): vscode.LanguageModelChatInformation[] {
		const config = this.getConfig();
		const sharedLimit = Math.max(CODEX_WORKING_CONTEXT_MIN, resolveSharedContextLimit(config));
		const maxOutputTokens = this.clampNumber(
			config.get("codexMaxOutputTokens", DEFAULT_CODEX_MAX_OUTPUT_TOKENS),
			1_024,
			131_072,
			DEFAULT_CODEX_MAX_OUTPUT_TOKENS
		);
		const models = [...this.models.values()];
		const providerLabel = codexProviderLabel(this.account);
		this.publishSubagentProfiles();
		return models.map(model => mapCodexModelInformation(
			model,
			Math.min(this.resolveModelContextWindow(model.id, config), sharedLimit),
			maxOutputTokens,
			{ accountId: this.account.id, providerLabel }
		));
	}

	/** Durable state is per account, so two ChatGPT subscriptions never share a thread. */
	private stateKey(baseKey: string): string {
		return codexAccountStateKey(baseKey, this.account.id);
	}

	private resolveModelContextWindow(modelId: string, config = this.getConfig()): number {
		return this.resolveModelContextWindowInfo(modelId, config).window;
	}

	/** Server-reported window, then Codex's catalog, then the configured fallback. */
	private resolveModelContextWindowInfo(modelId: string, config = this.getConfig()): Omit<CodexModelContextWindow, "modelId"> {
		const observed = this.observedContextWindows.get(modelId);
		if (observed !== undefined) {
			return { window: observed, source: "server" };
		}
		const slug = this.models.get(modelId)?.model;
		const catalog = this.catalogContextWindows.get(modelId) ?? (slug ? this.catalogContextWindows.get(slug) : undefined);
		if (catalog !== undefined) {
			return { window: catalog, source: "catalog" };
		}
		return {
			window: this.clampNumber(
				config.get("codexContextLength", DEFAULT_CODEX_CONTEXT_LENGTH),
				32_768,
				1_048_576,
				DEFAULT_CODEX_CONTEXT_LENGTH
			),
			source: "fallback",
		};
	}

	/** Remember the model used for a request. */
	private rememberModel(modelId: string): void {
		if (this.followedModelId !== modelId) {
			this.followedModelId = modelId;
			void Promise.resolve(this.globalState?.update(this.stateKey(CODEX_LAST_MODEL_STATE_KEY), modelId))
				.catch(error => this.logSink?.logError("codex.last_model.persist_failed", error));
		}
	}

	/** Publishes the newest known Sol window from a Codex account; an account without one leaves it alone. */
	private publishFollowedContext(): void {
		const target = this.followTarget;
		if (!target) {
			return;
		}
		setFollowedCodexContext({ modelId: target.modelId, window: this.resolveModelContextWindow(target.modelId) });
	}

	/** Returns true when any catalogued window changed. */
	private reloadCatalogContextWindows(fireChanges = true): Promise<boolean> {
		this.catalogReload ??= (async () => {
			try {
				const snapshot = await readCodexModelsCache(
					codexModelsCachePath(this.account.codexHome ? { ...process.env, CODEX_HOME: this.account.codexHome } : process.env),
					this.catalogMtimeMs
				);
				if (!snapshot || this.disposed) {
					return false;
				}
				this.catalogMtimeMs = snapshot.mtimeMs;
				const previous = this.catalogContextWindows;
				const changed = previous.size !== snapshot.windows.size
					|| [...snapshot.windows].some(([slug, window]) => previous.get(slug) !== window);
				if (!changed) {
					return false;
				}
				this.catalogContextWindows = snapshot.windows;
				this.logSink?.log("codex.context_window.catalog", { windows: Object.fromEntries(snapshot.windows) });
				this.publishFollowedContext();
				if (fireChanges) {
					this.modelChanges.fire();
				}
				return true;
			} finally {
				this.catalogReload = undefined;
			}
		})();
		return this.catalogReload;
	}

	private autoCompactTokenLimit(modelId: string, config = this.getConfig()): number | undefined {
		return resolveCodexAutoCompactTokenLimit(
			Math.max(CODEX_WORKING_CONTEXT_MIN, resolveSharedContextLimit(config)),
			this.resolveModelContextWindow(modelId, config)
		);
	}

	private async requireSubscriptionAccount(): Promise<CodexChatGptAccount> {
		const cached = this.accountCache;
		if (
			cached
			&& cached.generation === this.client.generation
			&& cached.expiresAt > Date.now()
		) {
			return cached.account;
		}
		try {
			const account = await this.client.request<CodexAccountResponse>("account/read", { refreshToken: true });
			if (!account.account) {
				throw new Error("Codex is not signed in. Run SubHarness: Sign In to Codex Subscription.");
			}
			if (account.account.type !== "chatgpt") {
				throw new Error(
					"Codex is authenticated with an API key or another provider. Sign in with ChatGPT before using the subscription model."
				);
			}
			this.cacheSubscriptionAccount(account.account);
			return account.account;
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (msg.includes("logged out") || msg.includes("signed in to another")) {
				this.accountCache = undefined;
				this.lastAccountEmail = undefined;
				this.logSink?.log("codex.auth.reconnecting", { reason: msg.slice(0, 200) });
				try {
					await this.client.restart();
				} catch (restartError) {
					this.logSink?.logError("codex.auth.restart_failed", restartError);
				}
				const account = await this.client.request<CodexAccountResponse>("account/read", { refreshToken: true });
				if (!account.account || account.account.type !== "chatgpt") {
					throw new Error("Codex session expired. Run SubHarness: Sign In to Codex Subscription.", { cause: error });
				}
				this.cacheSubscriptionAccount(account.account);
				return account.account;
			}
			throw error;
		}
	}

	private cacheSubscriptionAccount(account: CodexChatGptAccount): void {
		this.lastAccountEmail = account.email || undefined;
		this.accountCache = {
			account,
			generation: this.client.generation,
			expiresAt: Date.now() + CODEX_ACCOUNT_CACHE_TTL_MS,
		};
	}

	private refreshStatusIfStale(): void {
		if (Date.now() - this.lastStatusRefreshAt < CODEX_STATUS_REFRESH_INTERVAL_MS) {
			return;
		}
		void this.refreshStatus().catch(error => this.logSink?.logError("codex.status.background_failed", error));
	}

	get codexCacheKeepAliveStatus(): string {
		return this.codexCacheKeepAliveStatusValue;
	}

	/** Forces the next keep-alive cycle to re-evaluate immediately (used by the Quick Access toggle). */
	refreshCodexCacheKeepAliveStatus(): void {
		void this.runCodexCacheKeepAliveCycle().catch(error => {
			this.logSink?.logError("codex.cache_keepalive.cycle_failed", error);
		});
	}

	private async runCodexCacheKeepAliveCycle(): Promise<void> {
		// The extension's usage timer already refreshes the account status every
		// minute (two app-server requests). The keep-alive needs its own fresh
		// snapshot only when it may send a turn.
		const enabled = vscode.workspace.getConfiguration("llamacpp").get<boolean>("codexCacheKeepAliveEnabled", false) === true;
		if (enabled && Date.now() - this.lastStatusRefreshAt >= CODEX_STATUS_REFRESH_INTERVAL_MS) {
			try {
				await this.refreshStatus();
			} catch (error) {
				this.logSink?.logError("codex.usage_periodic_refresh.failed", error);
			}
		}
		await this.maybeRunCodexCacheKeepAlive();
	}

	/**
	 * Smart Codex cache keep-alive, mirroring the Claude implementation.
	 * While the user is idle and the ChatGPT subscription window is below
	 * 90%, a minimal turn on the largest eligible thread refreshes the
	 * server-side prompt-prefix cache. Disabled by default because Codex is
	 * billed per token; opt in via codexCacheKeepAliveEnabled.
	 */
	private async maybeRunCodexCacheKeepAlive(): Promise<void> {
		if (this.codexKeepAliveInflight || this.disposed) {
			return;
		}
		const config = vscode.workspace.getConfiguration("llamacpp");
		const enabled = config.get<boolean>("codexCacheKeepAliveEnabled", false) === true;
		const intervalMs = Math.max(
			60_000,
			Math.min(3_600_000, Number(config.get("codexCacheKeepAliveMs", 45 * 60_000)) || 45 * 60_000)
		);
		const ignoreUsageLimit = config.get<boolean>("codexCacheKeepAliveIgnoreUsageLimit", false) === true;
		const now = Date.now();
		const usagePercent = this.codexUsageLimitPercent;
		const usageSnapshotAgeMs = this.lastStatusRefreshAt > 0
			? now - this.lastStatusRefreshAt
			: undefined;
		if (!enabled) {
			this.codexCacheKeepAliveStatusValue = "Disabled";
			return;
		}
		if (usagePercent === undefined) {
			this.codexCacheKeepAliveStatusValue = "Usage unknown — paused";
			return;
		}
		if (usageSnapshotAgeMs === undefined || usageSnapshotAgeMs > 10 * 60_000) {
			this.codexCacheKeepAliveStatusValue = "Usage snapshot stale — paused";
			return;
		}
		if (usagePercent >= 90 && !ignoreUsageLimit) {
			this.codexCacheKeepAliveStatusValue =
				`Paused to protect the subscription limit (${usagePercent}% used)`;
			return;
		}

		// Candidate threads: durable (non-ephemeral), current generation,
		// not busy with an active turn, not recently used.
		const busyThreadIds = new Set(
			[...this.activeToolTurns.values()].map(turn => turn.bridge.threadId)
		);
		const candidates = [...this.conversationThreads.values()]
			.filter(thread => !thread.ephemeral)
			.filter(thread => thread.processGeneration === this.client.generation)
			.filter(thread => !busyThreadIds.has(thread.threadId))
			.map(thread => ({
				thread,
				prefixTokens: this.tokenUsageByThread.get(thread.threadId)?.last.totalTokens
					?? this.accountedTokenUsageByThread.get(thread.threadId)?.last.totalTokens
					?? 0,
				lastUsedAt: thread.lastUsedAt,
			}))
			.filter(candidate => candidate.prefixTokens >= 100_000)
			.sort((left, right) => right.prefixTokens - left.prefixTokens
				|| right.lastUsedAt - left.lastUsedAt);
		if (candidates.length === 0) {
			this.codexCacheKeepAliveStatusValue = "No eligible thread (prefix >= 100k tokens)";
			return;
		}
		const candidate = candidates[0];
		const lastAttemptAt = this.lastCodexKeepAliveAttemptAt;
		const nextAttemptAt = Math.max(
			candidate.lastUsedAt + intervalMs * 0.8,
			(lastAttemptAt ?? 0) + Math.min(intervalMs, 5 * 60_000)
		);
		if (now < nextAttemptAt) {
			this.codexCacheKeepAliveStatusValue =
				`Waiting — next attempt in ${Math.round((nextAttemptAt - now) / 60_000)} min`;
			return;
		}

		this.codexKeepAliveInflight = true;
		this.lastCodexKeepAliveAttemptAt = now;
		try {
			const completed = await this.runCodexKeepAliveTurn(candidate.thread, candidate.prefixTokens);
			this.codexCacheKeepAliveStatusValue = completed
				? `OK — refreshed ${candidate.prefixTokens.toLocaleString("en-US")}-token prefix`
				: "Turn rejected (busy/closed)";
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			this.codexCacheKeepAliveStatusValue = `Failed — ${truncate(detail, 160)}`;
			this.logSink?.logError("codex.cache_keepalive_failed", error, {
				threadId: candidate.thread.threadId,
				prefixTokens: candidate.prefixTokens,
			});
		} finally {
			this.codexKeepAliveInflight = false;
		}
	}

	private lastCodexKeepAliveAttemptAt: number | undefined;

	private async runCodexKeepAliveTurn(
		thread: CodexConversationThread,
		prefixTokens: number
	): Promise<boolean> {
		if (this.disposed) {
			return false;
		}
		if (thread.processGeneration !== this.client.generation) {
			await this.reattachDurableThread(thread);
		}
		const bridge = this.createTurnBridge(thread.threadId, thread.modelId, thread.ephemeral);
		let interrupted = false;
		const cacheReadSeen = new Promise<void>(resolve => {
			const timer = setTimeout(() => resolve(), 45_000);
			const probe = setInterval(() => {
				const usage = bridge.tokenUsage;
				if (usage && usage.last.cachedInputTokens > 0) {
					clearTimeout(timer);
					clearInterval(probe);
					resolve();
				}
			}, 1_000);
			void timer;
		});
		try {
			const outcome = await bridge.start(
				{
					threadId: thread.threadId,
					input: [{ type: "text", text: "Silent cache keep-alive. Do not use any tools. Reply with exactly: ok", text_elements: [] }],
					effort: "low",
					summary: "none",
				},
				{ report: () => undefined },
				{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }
			);
			interrupted = true;
			await bridge.interrupt();
			await cacheReadSeen;
			this.logSink?.log("codex.cache_keepalive", {
				threadId: thread.threadId,
				turnId: bridge.turnId,
				prefixTokens,
				outcome: outcome.kind,
			});
			return outcome.kind === "completed" || outcome.kind === "delegated";
		} catch (error) {
			if (!interrupted) {
				try {
					await bridge.interrupt();
				} catch {
					// ignore — the turn may already be gone
				}
			}
			this.logSink?.logError("codex.cache_keepalive_turn_failed", error, {
				threadId: thread.threadId,
			});
			return false;
		} finally {
			bridge.dispose();
		}
	}

	private async handleServerRequest(request: CodexServerRequest): Promise<unknown> {
		const params = asRecord(request.params);
		const requestThreadId = typeof params.threadId === "string" ? params.threadId : "";
		switch (request.method) {
			case "item/commandExecution/requestApproval": {
				this.logSink?.log("codex.internal_tool.declined", { threadId: requestThreadId, kind: "command" }, "warn");
				return { decision: "decline" };
			}
			case "item/fileChange/requestApproval": {
				this.logSink?.log("codex.internal_tool.declined", { threadId: requestThreadId, kind: "fileChange" }, "warn");
				return { decision: "decline" };
			}
			case "item/permissions/requestApproval": {
				this.logSink?.log("codex.internal_tool.declined", { threadId: requestThreadId, kind: "permissions" }, "warn");
				return { permissions: {}, scope: "turn" };
			}
			case "item/tool/call":
				return this.handleDynamicToolCall(params);
			default:
				throw new CodexAppServerError(`Unsupported Codex interaction: ${request.method}`, -32601);
		}
	}

	private handleDynamicToolCall(params: Record<string, unknown>): Promise<CodexDynamicToolCallResponse> | CodexDynamicToolCallResponse {
		const threadId = typeof params.threadId === "string" ? params.threadId : "";
		const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
		const callId = typeof params.callId === "string" ? params.callId : "";
		const namespace = params.namespace;
		const context = this.dynamicToolContexts.get(threadId);
		const actualNamespace = typeof namespace === "string" ? namespace : null;
		const tool = decodeCodexDynamicToolName(typeof params.tool === "string" ? params.tool : "", actualNamespace);
		const expectedNamespace = context?.toolNamespaces.get(tool) ?? null;
		if (
			!context
			|| !callId
			|| !tool
			|| !context.callableNames.has(tool)
			|| actualNamespace !== expectedNamespace
		) {
			return {
				contentItems: [{ type: "inputText", text: `VS Code tool is unavailable: ${tool || "unknown"}` }],
				success: false,
			};
		}
		const input = asRecord(params.arguments);
		return context.delegate({ callId, tool, input, turnId });
	}

	private waitForLogin(loginId: string): Promise<CodexLoginCompletedParams> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				disposable.dispose();
				reject(new Error("Timed out waiting for ChatGPT sign-in"));
			}, 5 * 60_000);
			const disposable = this.client.onNotification(notification => {
				if (notification.method !== "account/login/completed") {
					return;
				}
				const params = notification.params as CodexLoginCompletedParams;
				if (params.loginId !== loginId) {
					return;
				}
				clearTimeout(timer);
				disposable.dispose();
				resolve(params);
			});
		});
	}

	private selectRateLimit(response: CodexRateLimitsResponse) {
		return response.rateLimitsByLimitId?.codex ?? response.rateLimits;
	}

	/** Keeps the fail-fast gate aligned with the provider's own window report. */
	private syncLimitGate(snapshot: CodexRateLimitSnapshot | undefined): void {
		const decision = resolveCodexLimitGate(snapshot);
		if (decision.kind === "unknown") {
			return;
		}
		if (decision.kind === "clear") {
			// Every reported window still has room. `rateLimitReachedType` lags behind
			// the windows and stays set after a reset, so it never keeps the gate armed.
			this.limitGate.clear("codex");
			return;
		}
		this.limitGate.note("codex", decision.match);
	}

	private setStatus(status: CodexProviderStatus): CodexProviderStatus {
		this.statusKnown = true;
		if (
			status.state !== this.status.state ||
			status.summary !== this.status.summary ||
			status.usage !== this.status.usage
		) {
			this.status = status;
			this.statusChanges.fire(status);
		}
		return this.status;
	}

	private isEnabled(): boolean {
		return this.getConfig().get<boolean>("enableCodexSubscription", true) !== false;
	}

	private getConfig(): vscode.WorkspaceConfiguration {
		return vscode.workspace.getConfiguration("llamacpp");
	}

	private formatPlan(plan: string): string {
		return plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : "ChatGPT";
	}

	private clampNumber(value: unknown, min: number, max: number, fallback: number): number {
		return typeof value === "number" && Number.isFinite(value)
			? Math.max(min, Math.min(max, Math.floor(value)))
			: fallback;
	}
}
const PROMPT_IMAGE_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

function imageMimeForPath(filePath: string): string | undefined {
	const extension = path.extname(filePath).toLocaleLowerCase();
	return PROMPT_IMAGE_MIME[extension];
}

type PromptImageInput =
	| { type: "image"; url: string }
	| { type: "localImage"; path: string };

interface DecodedImageDataUri {
	mime: string;
	bytes: Buffer;
}

function decodeImageDataUri(uri: string): DecodedImageDataUri | undefined {
	const match = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(uri);
	if (!match) {
		return undefined;
	}
	const mimeSubtype = match[1].toLocaleLowerCase().replace("jpg", "jpeg");
	const bytes = Buffer.from(match[2], "base64");
	if (bytes.length === 0 || bytes.length > MAX_PROMPT_IMAGE_BYTES) {
		return undefined;
	}
	return { mime: `image/${mimeSubtype}`, bytes };
}

function isCompleteImageBytes(mime: string, bytes: Buffer): boolean {
	if (mime === "image/png") {
		const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
		return bytes.length >= signature.length + iend.length
			&& bytes.subarray(0, signature.length).equals(signature)
			&& bytes.subarray(-iend.length).equals(iend);
	}
	if (mime === "image/jpeg") {
		return bytes.length >= 4
			&& bytes[0] === 0xff
			&& bytes[1] === 0xd8
			&& bytes[bytes.length - 2] === 0xff
			&& bytes[bytes.length - 1] === 0xd9;
	}
	if (mime === "image/gif") {
		const header = bytes.subarray(0, 6).toString("ascii");
		return (header === "GIF87a" || header === "GIF89a")
			&& bytes[bytes.length - 1] === 0x3b;
	}
	if (mime === "image/webp") {
		return bytes.length >= 12
			&& bytes.subarray(0, 4).toString("ascii") === "RIFF"
			&& bytes.subarray(8, 12).toString("ascii") === "WEBP"
			&& bytes.readUInt32LE(4) + 8 === bytes.length;
	}
	return false;
}

/** True only when a data URI contains a structurally complete image. */
export function isCompleteImageDataUri(uri: string): boolean {
	const decoded = decodeImageDataUri(uri);
	return Boolean(decoded && isCompleteImageBytes(decoded.mime, decoded.bytes));
}

/**
 * Loads image files referenced by the latest user prompt as native localImage
 * inputs. This avoids base64 truncation in the VS Code prompt serialization.
 * git-bash style paths (/tmp/x.png, C:/tmp/x.png, /d/...) are resolved to
 * the real filesystem locations before the load attempt. Missing,
 * unreadable, and oversized files are skipped; every skip reason is
 * returned so the caller can log why an image did not reach the model.
 */
async function resolvePromptImageFiles(
	paths: readonly string[],
	logSink?: Pick<LlamaLogSink, "log">
): Promise<{ inputs: PromptImageInput[]; skips: Array<{ path: string; reason: string }> }> {
	if (paths.length === 0) {
		return { inputs: [], skips: [] };
	}
	const inputs: PromptImageInput[] = [];
	const skips: Array<{ path: string; reason: string }> = [];
	for (const filePath of paths.slice(0, MAX_PROMPT_IMAGES)) {
		const resolved = await findExistingImageFile(filePath);
		if (!resolved) {
			skips.push({ path: filePath, reason: "ENOENT" });
			logSink?.log("codex.prompt_image.skip", { path: filePath, error: "ENOENT" });
			continue;
		}
		try {
			const stat = await fs.stat(resolved);
			if (!stat.isFile()) {
				skips.push({ path: filePath, reason: "not-a-file" });
				continue;
			}
			if (stat.size > MAX_PROMPT_IMAGE_BYTES) {
				skips.push({ path: filePath, reason: "too-large" });
				continue;
			}
			const mime = imageMimeForPath(resolved);
			if (!mime) {
				skips.push({ path: filePath, reason: "unsupported-extension" });
				continue;
			}
			inputs.push({ type: "localImage", path: resolved });
			if (resolved !== filePath) {
				logSink?.log("codex.prompt_image.resolved", { path: filePath, resolved });
			}
		} catch (error) {
			const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
			skips.push({ path: filePath, reason: code || "unreadable" });
			logSink?.log("codex.prompt_image.skip", { path: filePath, error: code || String(error) });
		}
	}
	return { inputs, skips };
}

async function resolvePromptDataUriImages(
	dataUris: readonly string[],
	logSink?: Pick<LlamaLogSink, "log">
): Promise<{ inputs: PromptImageInput[]; validCount: number; recoveredPaths: string[] }> {
	const inputs: PromptImageInput[] = [];
	const recoveredPaths: string[] = [];
	let validCount = 0;
	for (const uri of dataUris.slice(0, MAX_PROMPT_IMAGES)) {
		const decoded = decodeImageDataUri(uri);
		if (decoded && isCompleteImageBytes(decoded.mime, decoded.bytes)) {
			inputs.push({ type: "image", url: uri });
			validCount++;
			continue;
		}
		const recovered = decoded && decoded.bytes.length >= 64
			? await findTempImageWithPrefix(decoded.mime, decoded.bytes)
			: undefined;
		if (recovered) {
			inputs.push({ type: "localImage", path: recovered });
			recoveredPaths.push(recovered);
			logSink?.log("codex.prompt_image.recovered", {
				path: recovered,
				reason: "truncated-data-uri",
				prefixBytes: decoded?.bytes.length,
			});
			continue;
		}
		logSink?.log("codex.prompt_image.skip", {
			error: decoded ? "truncated-or-invalid-image" : "invalid-data-uri",
			decodedBytes: decoded?.bytes.length ?? 0,
		});
	}
	return { inputs, validCount, recoveredPaths };
}

/**
 * Finds a complete image in the OS temp directory whose bytes begin with an
 * inline image's decoded bytes. VS Code can truncate a large prompt part at
 * the end while leaving syntactically decodable base64; exact prefix matching
 * makes recovery deterministic without selecting an unrelated screenshot.
 */
export async function findTempImageWithPrefix(
	mime: string,
	prefix: Buffer,
	tempDirectory = os.tmpdir()
): Promise<string | undefined> {
	let entries;
	try {
		entries = await fs.readdir(tempDirectory, { withFileTypes: true });
	} catch {
		return undefined;
	}
	const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
	for (const entry of entries) {
		if (!entry.isFile()) {
			continue;
		}
		const filePath = path.join(tempDirectory, entry.name);
		if (imageMimeForPath(filePath) !== mime) {
			continue;
		}
		try {
			const stat = await fs.stat(filePath);
			if (stat.size >= prefix.length && stat.size <= MAX_PROMPT_IMAGE_BYTES) {
				candidates.push({ filePath, mtimeMs: stat.mtimeMs });
			}
		} catch {
			// The temp file may disappear while the directory is scanned.
		}
	}
	candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
	for (const candidate of candidates.slice(0, 1_000)) {
		let handle;
		try {
			handle = await fs.open(candidate.filePath, "r");
			const head = Buffer.alloc(prefix.length);
			const { bytesRead } = await handle.read(head, 0, head.length, 0);
			if (bytesRead !== prefix.length || !head.equals(prefix)) {
				continue;
			}
			const complete = await fs.readFile(candidate.filePath);
			if (isCompleteImageBytes(mime, complete)) {
				return candidate.filePath;
			}
		} catch {
			// Try the next candidate.
		} finally {
			await handle?.close().catch(() => undefined);
		}
	}
	return undefined;
}

/** Returns the first resolvable variant of a prompt image path, if any. */
async function findExistingImageFile(candidate: string): Promise<string | undefined> {
	for (const variant of resolveLocalImagePath(candidate)) {
		try {
			const stat = await fs.stat(variant);
			if (stat.isFile()) {
				return variant;
			}
		} catch {
			// Try the next variant.
		}
	}
	return undefined;
}
