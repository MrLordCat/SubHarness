import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { awakeTimeout } from "../awake-timeout";
import { PendingToolRegistry } from "../tools/delegated-turn-state";
import type { ZodType } from "zod";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
	Options as ClaudeAgentOptions,
	Query,
	SDKControlGetContextUsageResponse,
	SDKControlGetUsageResponse,
	SDKMessage,
	SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import type { LlamaLogSink } from "../logger";
import { asRecord, isCacheControlPart, stableJsonStringify, stripTerminalControlNoise } from "../utils";
import { toolResultCharLimit } from "../tools/tool-result-limits";
import {
	chooseClaudeRuntimeBinary,
	claudeRuntimeCandidates,
	installedClaudeRuntimePath,
	installedClaudeSdkVersion,
	latestInstalledClaudeRuntime,
} from "./runtime-installer";
import { readClaudeLoginEvidence } from "./accounts";
import type { ClaudeSupportedModel } from "./model-catalog";

export const CLAUDE_ACTIVE_TURN_TIMEOUT_MS = 300_000;
const TOOL_CARD_SETTLE_MS = 30;
/**
 * Claude gets at most this much of one tool result (subagent reports excepted, see tool-result-limits). About 10k
 * tokens of code: most files come in one read instead of three. Checked with Claude Code 2.1.358: six results of this
 * size in one response reach the model whole.
 */
export const CLAUDE_TOOL_RESULT_MAX_CHARS = 40_000;
const MAX_TOOL_RESULT_CHARS = CLAUDE_TOOL_RESULT_MAX_CHARS;
/**
 * Claude Code replaces a result over 50,000 characters with the path of a file and its first 2 KB, and the model has no
 * tool to read that file. A tool may announce a higher limit; results are cut to ours before they get there.
 */
const CLAUDE_CODE_RESULT_LIMIT_META = { "anthropic/maxResultSizeChars": 100_000 };

const CLAUDE_VSCODE_SYSTEM_PROMPT = [
	"You are Claude running as a language model inside the SubHarness chat in VS Code.",
	"The host exposes workspace capabilities as MCP tools from the vscode server.",
	"Use those tools for file reads, searches, edits, terminals, web access, and other actions.",
	"Tool execution is performed by VS Code and may require user approval. Call a tool, then wait for its result.",
	"Never invent tool output and never claim that a listed vscode tool is unavailable.",
	"Built-in Claude Code tools are intentionally disabled; do not request Read, Bash, Edit, Glob, Grep, or Write.",
	"Keep user-facing responses concise and continue naturally after each tool result.",
].join("\n");

export function isClaudeVsCodeToolName(toolName: string): boolean {
	return toolName.startsWith("mcp__vscode__");
}

export interface ClaudeAgentUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
	durationMs: number;
	numTurns: number;
}

export interface ClaudeNativeUsagePayload {
	prompt_tokens: number;
	completion_tokens: number;
	total_tokens: number;
	prompt_tokens_details: {
		cached_tokens: number;
	};
}

export function createClaudeNativeUsage(usage: ClaudeAgentUsage): ClaudeNativeUsagePayload {
	const promptTokens = Math.max(0, usage.inputTokens)
		+ Math.max(0, usage.cacheReadInputTokens)
		+ Math.max(0, usage.cacheCreationInputTokens);
	const completionTokens = Math.max(0, usage.outputTokens);
	return {
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		total_tokens: promptTokens + completionTokens,
		prompt_tokens_details: {
			cached_tokens: Math.max(0, usage.cacheReadInputTokens),
		},
	};
}

/** Stream usage over a recorded segment: fields the event carries win, the rest stay. */
export function mergeClaudeStreamUsage(segment: ClaudeAgentUsageSegment, usage: Record<string, unknown>): Record<string, unknown> {
	const pick = (key: string, fallback: number): number => typeof usage[key] === "number" ? usage[key] as number : fallback;
	const details = asRecord(usage.output_tokens_details);
	return {
		input_tokens: pick("input_tokens", segment.freshInputTokens),
		cache_read_input_tokens: pick("cache_read_input_tokens", segment.cacheReadInputTokens),
		cache_creation_input_tokens: pick("cache_creation_input_tokens", segment.cacheCreationInputTokens),
		output_tokens: pick("output_tokens", segment.outputTokens),
		output_tokens_details: {
			thinking_tokens: typeof details.thinking_tokens === "number" ? details.thinking_tokens : segment.thinkingTokens,
		},
	};
}

export function createClaudeNativeContextUsage(
	aggregate: ClaudeAgentUsage,
	segments: readonly ClaudeAgentUsageSegment[]
): ClaudeNativeUsagePayload {
	const finalSegment = [...segments].sort((left, right) => left.index - right.index).at(-1);
	return createClaudeNativeUsage(finalSegment
		? {
			inputTokens: finalSegment.freshInputTokens,
			cacheReadInputTokens: finalSegment.cacheReadInputTokens,
			cacheCreationInputTokens: finalSegment.cacheCreationInputTokens,
			outputTokens: finalSegment.outputTokens,
			durationMs: aggregate.durationMs,
			numTurns: 1,
		}
		: aggregate);
}

export type ClaudeAgentTurnPhase = "running" | "completed" | "failed" | "timed_out" | "cancelled";

export type ClaudeAgentSessionMode = "new" | "warm" | "restored" | "rollover" | "resume-fallback";

export interface ClaudeAgentTurnContext {
	sessionMode: ClaudeAgentSessionMode;
	inputMode: "full" | "user-turn" | "latest-user";
	/** Distinguishes invisible maintenance turns from user-visible chat turns. */
	turnKind?: "user" | "keep-alive";
	conversationKey?: string;
	messageCount: number;
	toolCount: number;
	toolSchemaTokens: number;
	/** True when a restored/rolled-over session resumes with a different runtime fingerprint. */
	runtimeChanged?: boolean;
	/** Why a fresh SDK session was created instead of reusing a live one. */
	sessionMissReason?: string;
	/** Classified failure from the rejected durable resume that triggered a fallback. */
	resumeFailureReason?: string;
	/** Lifecycle stage at which the durable resume failed. */
	resumeFailureStage?: string;
	/** Original, truncated SDK error from the rejected durable resume. */
	resumeFailureDetail?: string;
	resumeFallbackDecision?: string;
	resumeFallbackEstimatedInputTokens?: number;
	resumeFallbackMaxInputTokens?: number;
	turnMaxModelSegments?: number;
	turnMaxCumulativeInputTokens?: number;
	safetyStopReason?: string;
	safetyStopDetail?: string;
}

export interface ClaudeAgentUsageSegment {
	id: string;
	index: number;
	recordedAt: string;
	freshInputTokens: number;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
	inputTokens: number;
	outputTokens: number;
	thinkingTokens: number;
	totalTokens: number;
	cacheHitPercent?: number;
}

export interface ClaudeAgentTurnStep {
	id: string;
	index: number;
	kind: "model" | "tool";
	label: string;
	status: "running" | "completed" | "failed" | "timed_out" | "cancelled";
	startedAt: string;
	completedAt?: string;
	durationMs?: number;
	toolCategory?: "vscode";
	inputTokens?: number;
	cacheReadInputTokens?: number;
	cacheCreationInputTokens?: number;
	outputTokens?: number;
	thinkingTokens?: number;
	totalTokens?: number;
	cacheHitPercent?: number;
}

export interface ClaudeAgentTurnUpdate {
	requestId: string;
	phase: ClaudeAgentTurnPhase;
	sessionId?: string;
	startedAt: string;
	durationMs: number;
	firstModelEventLatencyMs?: number;
	firstVisibleMessageLatencyMs?: number;
	outputChars: number;
	thinkingChars: number;
	usage?: ClaudeAgentUsage;
	usageSegments: ClaudeAgentUsageSegment[];
	steps: ClaudeAgentTurnStep[];
	toolCalls: number;
	toolNames: Record<string, number>;
	toolDuration: {
		count: number;
		totalMs: number;
		averageMs: number;
		maximumMs: number;
		p95Ms: number;
	};
	context: ClaudeAgentTurnContext;
	terminalDetail?: string;
}

export function parseClaudeAssistantUsage(
	message: unknown,
	fallbackId: string,
	index: number,
	recordedAt = new Date().toISOString()
): ClaudeAgentUsageSegment | undefined {
	const messageRecord = asRecord(message);
	const usage = asRecord(messageRecord.usage);
	if (Object.keys(usage).length === 0) {
		return undefined;
	}
	const freshInputTokens = readNumber(usage.input_tokens);
	const cacheReadInputTokens = readNumber(usage.cache_read_input_tokens);
	const cacheCreationInputTokens = readNumber(usage.cache_creation_input_tokens);
	const inputTokens = freshInputTokens + cacheReadInputTokens + cacheCreationInputTokens;
	const outputTokens = readNumber(usage.output_tokens);
	const thinkingTokens = readNumber(asRecord(usage.output_tokens_details).thinking_tokens);
	return {
		id: typeof messageRecord.id === "string" ? messageRecord.id : fallbackId,
		index,
		recordedAt,
		freshInputTokens,
		cacheReadInputTokens,
		cacheCreationInputTokens,
		inputTokens,
		outputTokens,
		thinkingTokens,
		totalTokens: inputTokens + outputTokens,
		cacheHitPercent: inputTokens > 0
			? Number((cacheReadInputTokens / inputTokens * 100).toFixed(1))
			: undefined,
	};
}

export interface ClaudeRateLimitInfo {
	status: "allowed" | "allowed_warning" | "rejected";
	resetsAt?: number;
	utilization?: number;
	/** The window the event is about, e.g. `five_hour` or `seven_day`. */
	rateLimitType?: string;
}

export type ClaudeSubscriptionUsageSnapshot = SDKControlGetUsageResponse;
export type ClaudeContextUsageSnapshot = SDKControlGetContextUsageResponse;

export interface ClaudeAgentSessionCallbacks {
	onUsage(usage: ClaudeAgentUsage): void;
	onRateLimit(info: ClaudeRateLimitInfo): void;
	onTurnUpdate?(update: ClaudeAgentTurnUpdate): void;
	onUsageSnapshot?(snapshot: ClaudeSubscriptionUsageSnapshot): void;
	onContextUsage?(snapshot: ClaudeContextUsageSnapshot): void;
	onSessionId?(sessionId: string): void;
}

export interface ClaudeAgentSessionOptions {
	model: string;
	cwd: string;
	executable: string;
	extensionVersion: string;
	tools: readonly vscode.LanguageModelChatTool[];
	autoCompactTokenLimit?: number;
	effort?: "low" | "medium" | "high" | "xhigh" | "max";
	persistSession?: boolean;
	resumeSessionId?: string;
	/** Last confirmed assistant UUID to resume from, excluding an interrupted tail. */
	resumeSessionAt?: string;
	maxTurns?: number;
	maxCumulativeInputTokens?: number;
	/** Extra environment of the CLI process, e.g. CLAUDE_CONFIG_DIR of a second account. */
	env?: Readonly<Record<string, string>>;
	logSink?: LlamaLogSink;
	callbacks: ClaudeAgentSessionCallbacks;
}

export interface ClaudePersistedSessionValidation {
	exists: boolean;
	resumeBoundaryValid: boolean;
	reason: "ok" | "session_missing" | "boundary_missing" | "boundary_not_found"
		| "boundary_not_assistant" | "boundary_incomplete";
}

export function classifyClaudeResumeBoundary(
	boundary: unknown
): ClaudePersistedSessionValidation["reason"] {
	const sdkMessage = asRecord(boundary);
	const message = asRecord(sdkMessage.message);
	if (sdkMessage.type !== "assistant" || message.role !== "assistant") {
		return "boundary_not_assistant";
	}
	const stopReason = typeof message.stop_reason === "string" ? message.stop_reason : "";
	return !stopReason || stopReason === "tool_use" ? "boundary_incomplete" : "ok";
}

/**
 * Validates a durable resume boundary without starting a model request.
 * Assistant messages emitted by the SDK can be split into thinking/text/tool
 * fragments that share one API message. A fragment whose stop reason is
 * `tool_use` is not a safe place to append a new user turn, even when its
 * base transcript file exists.
 */
/**
 * The messages of a session saved under another account's CLAUDE_CONFIG_DIR. The SDK's getSessionMessages looks only
 * in this process's own config folder, so it reports every session of an added account as missing.
 */
async function readClaudeSessionMessages(configDir: string, sessionId: string): Promise<Record<string, unknown>[]> {
	const projects = path.join(configDir, "projects");
	for (const project of await readdir(projects)) {
		let text: string;
		try {
			text = await readFile(path.join(projects, project, `${path.basename(sessionId)}.jsonl`), "utf8");
		} catch {
			continue;
		}
		return text.split("\n").flatMap(line => {
			try {
				const entry = asRecord(JSON.parse(line));
				return (entry.type === "user" || entry.type === "assistant") && entry.isSidechain !== true ? [entry] : [];
			} catch {
				return [];
			}
		});
	}
	return [];
}

export async function validatePersistedClaudeSession(
	sessionId: string,
	cwd: string,
	resumeSessionAt?: string,
	configDir?: string
): Promise<ClaudePersistedSessionValidation> {
	try {
		const messages: readonly unknown[] = configDir
			? await readClaudeSessionMessages(configDir, sessionId)
			: await (await import("@anthropic-ai/claude-agent-sdk")).getSessionMessages(sessionId, { dir: cwd, limit: 10_000 });
		if (messages.length === 0) {
			return { exists: false, resumeBoundaryValid: false, reason: "session_missing" };
		}
		if (!resumeSessionAt) {
			return { exists: true, resumeBoundaryValid: false, reason: "boundary_missing" };
		}
		const boundary = messages.find(message => asRecord(message).uuid === resumeSessionAt);
		if (!boundary) {
			return { exists: true, resumeBoundaryValid: false, reason: "boundary_not_found" };
		}
		const reason = classifyClaudeResumeBoundary(boundary);
		return { exists: true, resumeBoundaryValid: reason === "ok", reason };
	} catch {
		return { exists: false, resumeBoundaryValid: false, reason: "session_missing" };
	}
}

/** Tracks only logical-turn-complete assistant checkpoints. */
export class ClaudeAssistantCheckpointTracker {
	private currentFragmentId: string | undefined;
	private completedFragmentId: string | undefined;

	recordFragment(fragmentId: string): void {
		this.currentFragmentId = fragmentId;
	}

	completeLogicalTurn(): string | undefined {
		this.completedFragmentId = this.currentFragmentId;
		return this.completedFragmentId;
	}

	get stableFragmentId(): string | undefined {
		return this.completedFragmentId;
	}
}

interface ActiveTurn {
	progress: vscode.Progress<vscode.LanguageModelResponsePart>;
	resolve: () => void;
	reject: (error: Error) => void;
	cancellation: vscode.Disposable;
	timeout: { cancel(): void };
	toolSettleTimer?: NodeJS.Timeout;
	settled: boolean;
	partialTextSeen: boolean;
	partialThinkingSeen: boolean;
	reportedTextChars: number;
}

interface PendingToolCall {
	callId: string;
	name: string;
	input: Record<string, unknown>;
	startedAt: number;
	resolve: (result: CallToolResult) => void;
	reject: (error: Error) => void;
}

interface ClaudeLogicalTurn {
	requestId: string;
	startedAt: number;
	context: ClaudeAgentTurnContext;
	firstModelEventAt?: number;
	firstVisibleMessageAt?: number;
	outputChars: number;
	thinkingChars: number;
	usage?: ClaudeAgentUsage;
	usageSegments: Map<string, ClaudeAgentUsageSegment>;
	/** Model message whose stream is open; message_delta events carry no id. */
	streamingSegmentId?: string;
	/** Segment the last usage part described; a boundary without a newer one reports nothing. */
	lastReportedUsageKey?: string;
	steps: Map<string, ClaudeAgentTurnStep>;
	currentModelStepId?: string;
	terminal: boolean;
	terminalPhase?: Exclude<ClaudeAgentTurnPhase, "running">;
	terminalDetail?: string;
}

class AsyncMessageQueue implements AsyncIterable<SDKUserMessage> {
	private readonly buffered: SDKUserMessage[] = [];
	private readonly waiters: Array<(result: IteratorResult<SDKUserMessage>) => void> = [];
	private closed = false;

	push(message: SDKUserMessage): void {
		if (this.closed) {
			throw new Error("Claude input queue is closed");
		}
		const waiter = this.waiters.shift();
		if (waiter) {
			waiter({ done: false, value: message });
			return;
		}
		this.buffered.push(message);
	}

	close(): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		for (const waiter of this.waiters.splice(0)) {
			waiter({ done: true, value: undefined });
		}
	}

	[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
		return {
			next: async (): Promise<IteratorResult<SDKUserMessage>> => {
				const message = this.buffered.shift();
				if (message) {
					return { done: false, value: message };
				}
				if (this.closed) {
					return { done: true, value: undefined };
				}
				return new Promise(resolve => this.waiters.push(resolve));
			},
		};
	}
}

/**
 * Whether the current user has Claude account login evidence on disk.
 *
 * The Claude runtime is installed separately from the login (the Anthropic extension, a platform
 * package in development, or the runtime SubHarness downloads on demand), so binary presence alone
 * must NOT mean "connected": on a machine where the user never signed in, the SDK would fail at
 * request time. Evidence:
 *  - ~/.claude/.credentials.json (Claude Code CLI credentials), or
 *  - ~/.claude.json with an oauthAccount.accountUuid entry.
 */
export function hasClaudeAccountEvidence(homeDir = os.homedir()): boolean {
        return readClaudeLoginEvidence({}, homeDir).signedIn;
}

/** Where the Claude runtime installer keeps downloaded versions; set once at activation. */
let downloadedRuntimeRoot: string | undefined;
let binaryCache: { key: string; value: string | undefined } | undefined;
let loggedFallback = false;

export function setClaudeRuntimeStorage(root: string | undefined): void {
	downloadedRuntimeRoot = root;
	binaryCache = undefined;
}

export function claudeRuntimeStorage(): string | undefined {
	return downloadedRuntimeRoot;
}

/** Call after an install or when the configured paths change. */
export function invalidateClaudeCodeBinaryCache(): void {
	binaryCache = undefined;
}

function configuredClaudeCodePath(): string {
	return vscode.workspace.getConfiguration("llamacpp").get<string>("claudeCliPath", "").trim();
}

function anthropicExtensionBinary(
	extension: Pick<vscode.Extension<unknown>, "extensionPath"> | undefined
): string | undefined {
	if (!extension) {
		return undefined;
	}
	const native = path.join(extension.extensionPath, "resources", "native-binary", process.platform === "win32" ? "claude.exe" : "claude");
	return existsSync(native) ? native : undefined;
}

/** The platform package beside the installed Agent SDK; works in development, tests and older VSIX builds. */
function sdkPlatformBinary(): string | undefined {
	try {
		const sdkEntry = createRequire(__filename).resolve("@anthropic-ai/claude-agent-sdk");
		const scopeDir = path.dirname(path.dirname(sdkEntry));
		for (const target of claudeRuntimeCandidates()) {
			const bundled = path.join(scopeDir, target.folderName, target.executable);
			if (existsSync(bundled)) {
				return bundled;
			}
		}
	} catch {
		// The Agent SDK or its platform package is not installed.
	}
	return undefined;
}

/**
 * A binary that is not a downloaded runtime: the setting, the official Anthropic extension, then
 * the SDK platform package. The activation check treats any of these as "no download needed".
 */
export function resolvePreferredClaudeCodeBinary(
	extension: Pick<vscode.Extension<unknown>, "extensionPath"> | undefined = vscode.extensions.getExtension("anthropic.claude-code")
): string | undefined {
	const configuredPath = configuredClaudeCodePath();
	if (configuredPath && existsSync(configuredPath)) {
		return configuredPath;
	}
	return anthropicExtensionBinary(extension) ?? sdkPlatformBinary();
}

/**
 * Resolution order: llama.cpp.claudeCliPath, the official Anthropic extension's native binary, the
 * SDK platform package in node_modules (development, tests, older VSIX builds), the downloaded
 * runtime of the exact Agent SDK version, then the newest other downloaded version as a fallback
 * while the matching one installs. Synchronous and cached; installs invalidate the cache.
 */
export function resolveClaudeCodeBinary(
	extension: Pick<vscode.Extension<unknown>, "extensionPath"> | undefined = vscode.extensions.getExtension("anthropic.claude-code")
): string | undefined {
	const configuredPath = configuredClaudeCodePath();
	const sdkVersion = installedClaudeSdkVersion();
	const key = [downloadedRuntimeRoot ?? "", sdkVersion ?? "", configuredPath, extension?.extensionPath ?? ""].join("\0");
	// A cached path is reused only while the file is still there; a miss is never cached, so a runtime
	// installed by another window is found without an explicit invalidation.
	if (binaryCache?.key === key && binaryCache.value !== undefined && existsSync(binaryCache.value)) {
		return binaryCache.value;
	}
	const preferred = resolvePreferredClaudeCodeBinary(extension);
	const exact = installedClaudeRuntimePath(downloadedRuntimeRoot, sdkVersion);
	const fallback = latestInstalledClaudeRuntime(downloadedRuntimeRoot);
	const value = chooseClaudeRuntimeBinary(preferred, exact, fallback);
	if (!preferred && !exact && fallback) {
		if (!loggedFallback) {
			loggedFallback = true;
			console.warn(`[Local LLM] Using the downloaded Claude runtime ${fallback.version} until the runtime for Agent SDK ${sdkVersion ?? "unknown"} is installed.`);
		}
	}
	binaryCache = { key, value };
	return value;
}

export class ClaudeAgentSession implements vscode.Disposable {
	private readonly input = new AsyncMessageQueue();
	private readonly pendingTools = new PendingToolRegistry<PendingToolCall>();
	private readonly queuedToolCalls: PendingToolCall[] = [];
	/** Tool definitions by the name Claude calls them (mcp__vscode__<name>). */
	private readonly toolsByClaudeName = new Map<string, vscode.LanguageModelChatTool>();
	/**
	 * Arguments the SDK's input check drops because the schema does not list them, seen in canUseTool
	 * before the check, by tool name. delegateTool puts them back, so the chat can name them in the result.
	 */
	private readonly droppedArguments = new Map<string, Array<{ known: string; extra: Record<string, unknown> }>>();
	private query: Query | undefined;
	private pump: Promise<void> | undefined;
	private activeTurn: ActiveTurn | undefined;
	private logicalTurn: ClaudeLogicalTurn | undefined;
	private sessionId: string | undefined;
	private readonly checkpoint = new ClaudeAssistantCheckpointTracker();
	private lastTurnProducedOutput = false;
	private keepAliveMode = false;
	/**
	 * The SDK query stream ends permanently after `interrupt()` or when the
	 * pump exits. A follow-up user message pushed afterwards would silently
	 * disappear, so such sessions must be excluded from warm reuse and replaced
	 * through the restore path instead.
	 */
	private streamClosed = false;
	private disposed = false;

	constructor(private readonly options: ClaudeAgentSessionOptions) {}

	/** True while the SDK query stream can still accept and process input. */
	get isStreamHealthy(): boolean {
		return !this.streamClosed;
	}

	/** True when a VS Code turn or a keep-alive turn is currently running. */
	get hasActiveTurn(): boolean {
		return Boolean(this.activeTurn) || Boolean(this.logicalTurn && !this.logicalTurn.terminal);
	}

	/** True only while the invisible maintenance turn is executing. */
	get isKeepAliveTurnActive(): boolean {
		return this.keepAliveMode;
	}

	get pendingCallIds(): ReadonlySet<string> {
		return new Set(this.pendingTools.keys());
	}

	/** Last assistant fragment from a successfully completed logical turn. */
	get stableAssistantMessageId(): string | undefined {
		return this.checkpoint.stableFragmentId;
	}

	get canRetryLastTurn(): boolean {
		return !this.lastTurnProducedOutput && this.pendingTools.size === 0;
	}

	/** Amend an already-emitted terminal record with provider-level guard data. */
	annotateLastTurnContext(patch: Partial<ClaudeAgentTurnContext>): void {
		const turn = this.logicalTurn;
		if (!turn) {
			return;
		}
		Object.assign(turn.context, patch);
		this.emitTurnUpdate(turn.terminalPhase ?? "running", turn.terminalDetail);
	}

	hasPendingCall(callId: string): boolean {
		return this.pendingTools.has(callId);
	}

	async runUserTurn(
		message: SDKUserMessage,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
		context: ClaudeAgentTurnContext
	): Promise<void> {
		if (this.streamClosed) {
			throw new Error("Claude session stream is closed; the session must be restarted");
		}
		if (this.logicalTurn && !this.logicalTurn.terminal) {
			throw new Error("Claude session already has an active logical turn");
		}
		this.logicalTurn = {
			requestId: randomUUID(),
			startedAt: Date.now(),
			context: { ...context },
			outputChars: 0,
			thinkingChars: 0,
			usageSegments: new Map(),
			steps: new Map(),
			terminal: false,
		};
		this.emitTurnUpdate("running");
		try {
			await this.ensureStarted();
			const completion = this.attachTurn(progress, token);
			this.input.push(message);
			return completion;
		} catch (error) {
			this.finishLogicalTurn("failed", error instanceof Error ? error.message : String(error));
			throw error;
		}
	}

	async resumeToolResults(
		results: readonly vscode.LanguageModelToolResultPart[],
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
		followUpText?: string
	): Promise<void> {
		if (this.streamClosed) {
			throw new Error("Claude session stream is closed; the session must be restarted");
		}
		if (!this.logicalTurn || this.logicalTurn.terminal) {
			throw new Error("Claude tool continuation has no active logical turn");
		}
		await this.ensureStarted();
		const completion = this.attachTurn(progress, token);
		const resolved = this.pendingTools.accept(results, result => result.callId, (pending, result) => {
			this.finishToolStep(pending, "completed");
			pending.resolve(convertToolResult(result, pending.name));
		});
		if (resolved === 0) {
			this.failActiveTurn(new Error("Claude tool continuation no longer exists"), "failed");
		} else {
			// VS Code may fold a brand-new user message into the same continuation
			// request that carries tool results. Without an explicit SDK push the
			// model only ever sees the tool results and keeps executing the old
			// chain (observed: "stop" and "switch to the tower 3D task" were
			// ignored for minutes). Deliver the follow-up text as a fresh user
			// message after the results so the model reacts to the user, not just
			// to its own tool loop.
			if (followUpText && followUpText.trim()) {
				this.input.push({
					type: "user",
					parent_tool_use_id: null,
					message: {
						role: "user",
						content: [{ type: "text", text: followUpText }],
					},
				} as unknown as SDKUserMessage);
				this.emitTurnUpdate("running");
			}
			this.emitTurnUpdate("running");
		}
		return completion;
	}

	async interrupt(): Promise<void> {
		try {
			await this.query?.interrupt();
		} catch (error) {
			this.options.logSink?.logError("claude.sdk.interrupt_failed", error);
		} finally {
			// The SDK query stream ends after an interrupt; the session can no
			// longer accept follow-up input and must be restored from disk.
			this.streamClosed = true;
		}
	}

	/**
	 * Runs a minimal user turn that only keeps the Anthropic prompt-cache TTL
	 * alive. Tool calls are denied inline (never delegated to VS Code) and no
	 * VS Code progress is reported. Returns false when the session is busy or
	 * the stream is already closed.
	 */
	async runKeepAliveTurn(message: SDKUserMessage): Promise<boolean> {
		if (this.disposed || this.streamClosed) {
			return false;
		}
		if (this.logicalTurn && !this.logicalTurn.terminal) {
			return false;
		}
		this.keepAliveMode = true;
		try {
			await this.runUserTurn(
				message,
				{ report: () => undefined },
				{ isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
				{
					sessionMode: "warm",
					inputMode: "user-turn",
					turnKind: "keep-alive",
					messageCount: 1,
					toolCount: this.options.tools.length,
					toolSchemaTokens: 0,
				}
			);
			return true;
		} finally {
			this.keepAliveMode = false;
		}
	}

	async refreshUsageSnapshot(): Promise<ClaudeSubscriptionUsageSnapshot | undefined> {
		if (!this.options.callbacks.onUsageSnapshot) {
			return undefined;
		}
		await this.ensureStarted();
		const query = this.query;
		if (!query) {
			return undefined;
		}
		await query.initializationResult();
		const snapshot = await query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET();
		this.options.callbacks.onUsageSnapshot(snapshot);
		return snapshot;
	}

	async listSupportedModels(): Promise<ClaudeSupportedModel[]> {
		await this.ensureStarted();
		const query = this.query;
		if (!query) {
			return [];
		}
		await query.initializationResult();
		return (await query.supportedModels()) as ClaudeSupportedModel[];
	}

	async refreshContextUsage(): Promise<ClaudeContextUsageSnapshot | undefined> {
		if (!this.options.callbacks.onContextUsage) {
			return undefined;
		}
		await this.ensureStarted();
		const query = this.query;
		if (!query) {
			return undefined;
		}
		await query.initializationResult();
		const snapshot = await query.getContextUsage();
		this.options.callbacks.onContextUsage(snapshot);
		return snapshot;
	}

	dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		this.streamClosed = true;
		this.input.close();
		this.query?.close();
		this.pendingTools.settleAll(pending => {
			this.finishToolStep(pending, "cancelled");
			pending.reject(new Error("Claude session closed before the VS Code tool returned"));
		});
		this.queuedToolCalls.length = 0;
		this.failActiveTurn(new Error("Claude session closed"), "cancelled");
	}

	private async ensureStarted(): Promise<void> {
		if (this.disposed) {
			throw new Error("Claude session is closed");
		}
		if (this.query) {
			return;
		}

		const sdk = await import("@anthropic-ai/claude-agent-sdk");
		const mcpTools = this.options.tools.map((definition, index) => {
			const mcpName = createMcpToolName(definition.name, index);
			this.toolsByClaudeName.set(`mcp__vscode__${mcpName}`, definition);
			return createClaudeMcpTool(sdk, definition, mcpName, args => this.delegateTool(definition.name, args));
		});
		const vscodeServer = sdk.createSdkMcpServer({
			name: "vscode",
			version: this.options.extensionVersion,
			instructions: "These tools are executed by VS Code. Call them normally and wait for the returned result.",
			tools: mcpTools,
			alwaysLoad: false,
		});

		const agentOptions: ClaudeAgentOptions = {
			model: this.options.model,
			cwd: this.options.cwd,
			pathToClaudeCodeExecutable: this.options.executable,
			systemPrompt: CLAUDE_VSCODE_SYSTEM_PROMPT,
			tools: [],
			mcpServers: { vscode: vscodeServer },
			strictMcpConfig: true,
			settingSources: [],
			skills: [],
			plugins: [],
			persistSession: this.options.persistSession === true,
			includePartialMessages: true,
			permissionMode: "default",
			...(this.options.maxTurns !== undefined ? { maxTurns: this.options.maxTurns } : {}),
			canUseTool: async (toolName, input) => {
				if (!isClaudeVsCodeToolName(toolName)) {
					return { behavior: "deny", message: `Only VS Code-hosted tools are available; denied ${toolName}.` };
				}
				this.rememberDroppedArguments(toolName, input);
				return { behavior: "allow", updatedInput: input };
			},
			...(this.options.effort ? { effort: this.options.effort } : {}),
			env: {
				...process.env,
				...this.options.env,
				CLAUDE_AGENT_SDK_CLIENT_APP: `llama-vscode-chat/${this.options.extensionVersion}`,
				...(this.options.autoCompactTokenLimit !== undefined
					? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(this.options.autoCompactTokenLimit) }
					: {}),
			},
			stderr: data => {
				const message = data.trim();
				if (message) {
					this.options.logSink?.log("claude.sdk.stderr", { message: message.slice(0, 4000) }, "debug");
				}
			},
			...(this.options.resumeSessionId
				? {
					resume: this.options.resumeSessionId,
					forkSession: true,
					...(this.options.resumeSessionAt ? { resumeSessionAt: this.options.resumeSessionAt } : {}),
				}
				: {}),
		};

		this.query = sdk.query({ prompt: this.input, options: agentOptions });
		this.pump = this.pumpMessages(this.query);
		this.pump.catch(error => this.handlePumpFailure(error));
		this.options.logSink?.log("claude.sdk.started", {
			model: this.options.model,
			autoCompactTokenLimit: this.options.autoCompactTokenLimit,
			toolCount: this.options.tools.length,
			executable: this.options.executable,
			persistent: this.options.persistSession === true,
			resumed: this.options.resumeSessionId !== undefined,
		});
	}

	private attachTurn(
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken
	): Promise<void> {
		if (this.activeTurn) {
			throw new Error("Claude session already has an active VS Code turn");
		}
		this.lastTurnProducedOutput = false;
		return new Promise<void>((resolve, reject) => {
			const cancellation = token.onCancellationRequested(() => {
				this.failActiveTurn(new vscode.CancellationError(), "cancelled");
				void this.interrupt();
			});
			const timeout = awakeTimeout(() => {
				this.failActiveTurn(new Error("Claude produced no completed response for 300 seconds"), "timed_out");
				void this.interrupt();
			}, CLAUDE_ACTIVE_TURN_TIMEOUT_MS);
			this.activeTurn = {
				progress,
				resolve,
				reject,
				cancellation,
				timeout,
				settled: false,
				partialTextSeen: false,
				partialThinkingSeen: false,
				reportedTextChars: 0,
			};
			const queuedCalls = this.queuedToolCalls.splice(0);
			for (const call of queuedCalls) {
				this.reportToolCall(call);
			}
			if (queuedCalls.length > 0) {
				this.scheduleToolTurnCompletion();
			}
		});
	}

	private async pumpMessages(query: Query): Promise<void> {
		for await (const message of query) {
			this.touchActiveTurn();
			this.handleMessage(message);
		}
		// The Anthropic API stream closed naturally — the loop above already
		// handled the final result.  If the logical turn already finished,
		// don't mark the session as unhealthy; let warm reuse survive until
		// the next request completes or the pump exits mid-turn.
		const turnCompleted = this.logicalTurn?.terminal === true;
		if (!turnCompleted) {
			this.streamClosed = true;
		}
		if (!this.disposed && !turnCompleted) {
			throw new Error("Claude Agent SDK stream closed unexpectedly");
		}
	}

	private handleMessage(message: SDKMessage): void {
		if (message.type === "stream_event") {
			this.recordModelEvent(message.event);
			this.handleStreamEvent(message.event);
			return;
		}
		if (message.type === "assistant") {
			this.recordModelEvent();
			if (message.error) {
				const detail = asArray(asRecord(message.message).content)
					.map(block => asRecord(block))
					.filter(block => block.type === "text" && typeof block.text === "string")
					.map(block => block.text as string).join("\n");
				this.failActiveTurn(new Error(`Claude API error: ${detail || message.error}`), "failed");
				return;
			}
			// The SDK emits thinking/text/tool_use as separate assistant records.
			// Merely seeing the next fragment does not complete the logical turn.
			this.checkpoint.recordFragment(message.uuid);
			this.handleAssistantMessage(message.message, message.uuid);
			return;
		}
		if (message.type === "result") {
			this.handleResult(message);
			return;
		}
		if (message.type === "rate_limit_event") {
			this.options.callbacks.onRateLimit({
				status: message.rate_limit_info.status,
				resetsAt: message.rate_limit_info.resetsAt,
				utilization: message.rate_limit_info.utilization,
				...(message.rate_limit_info.rateLimitType ? { rateLimitType: message.rate_limit_info.rateLimitType } : {}),
			});
			return;
		}
		if (message.type === "system" && message.subtype === "init") {
			this.sessionId = message.session_id;
			this.options.callbacks.onSessionId?.(message.session_id);
			this.options.logSink?.log("claude.sdk.initialized", { sessionId: message.session_id });
		}
	}

	private handleStreamEvent(event: unknown): void {
		const active = this.activeTurn;
		if (!active) {
			return;
		}
		const record = asRecord(event);
		if (record.type !== "content_block_delta") {
			return;
		}
		const delta = asRecord(record.delta);
		if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
			const firstVisible = this.recordVisibleMessage();
			active.partialTextSeen = true;
			active.reportedTextChars += delta.text.length;
			if (this.logicalTurn) {
				this.logicalTurn.outputChars += delta.text.length;
			}
			active.progress.report(new vscode.LanguageModelTextPart(delta.text));
			if (firstVisible) {
				this.emitTurnUpdate("running");
			}
			return;
		}
		if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
			active.partialThinkingSeen = true;
			if (this.logicalTurn) {
				this.logicalTurn.thinkingChars += delta.thinking.length;
			}
			emitThinking(delta.thinking, active.progress);
		}
	}

	private handleAssistantMessage(message: unknown, fallbackId: string): void {
		const active = this.activeTurn;
		if (!active) {
			return;
		}
		const content = asArray(asRecord(message).content);
		for (const rawBlock of content) {
			const block = asRecord(rawBlock);
			if (!active.partialTextSeen && block.type === "text" && typeof block.text === "string" && block.text) {
				this.recordVisibleMessage();
				active.reportedTextChars += block.text.length;
				if (this.logicalTurn) {
					this.logicalTurn.outputChars += block.text.length;
				}
				active.progress.report(new vscode.LanguageModelTextPart(block.text));
			}
			if (!active.partialThinkingSeen && block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
				if (this.logicalTurn) {
					this.logicalTurn.thinkingChars += block.thinking.length;
				}
				emitThinking(block.thinking, active.progress);
			}
		}
		if (!this.recordAssistantUsage(message, fallbackId)) {
			this.emitTurnUpdate("running");
		}
	}

	private handleResult(message: Extract<SDKMessage, { type: "result" }>): void {
		const usage = asRecord(message.usage);
		const aggregateUsage: ClaudeAgentUsage = {
			inputTokens: readNumber(usage.input_tokens),
			outputTokens: readNumber(usage.output_tokens),
			cacheReadInputTokens: readNumber(usage.cache_read_input_tokens),
			cacheCreationInputTokens: readNumber(usage.cache_creation_input_tokens),
			durationMs: message.duration_ms,
			numTurns: message.num_turns,
		};
		if (this.logicalTurn) {
			this.logicalTurn.usage = aggregateUsage;
		}
		this.options.callbacks.onUsage(aggregateUsage);
		const active = this.activeTurn;
		void Promise.allSettled([
			this.refreshUsageSnapshot(),
			this.refreshContextUsage(),
		]).then(results => {
			for (const result of results) {
				if (result.status === "rejected") {
					this.options.logSink?.logError("claude.runtime_snapshot.failed", result.reason);
				}
			}
		});
		this.options.logSink?.log("claude.runtime_snapshot.attempted", {
			subtype: message.subtype,
			sessionId: this.sessionId,
		});
		if (message.subtype !== "success" || message.is_error) {
			const errors = "errors" in message ? message.errors.join("; ") : "";
			if (message.subtype === "error_max_turns" && this.logicalTurn) {
				this.logicalTurn.context.safetyStopReason = "max_model_segments";
				this.logicalTurn.context.safetyStopDetail = `Agent SDK stopped at maxTurns=${this.options.maxTurns ?? "unknown"}.`;
				// The SDK stopped cleanly at the configured budget; end the
				// turn without marking it failed so the warm session can be
				// reused and the next turn starts with a cache hit.
				this.finishLogicalTurn("completed");
				this.completeActiveTurn();
				return;
			}
			this.failActiveTurn(new Error(errors || `Claude request failed: ${message.subtype}`), "failed");
			return;
		}
		if (active && active.reportedTextChars === 0 && message.result) {
			this.recordVisibleMessage();
			if (this.logicalTurn) {
				this.logicalTurn.outputChars += message.result.length;
			}
			active.progress.report(new vscode.LanguageModelTextPart(message.result));
		}
		// Only a successful SDK result proves that every assistant fragment and
		// tool round in this logical turn is complete and safe to resume from.
		this.checkpoint.completeLogicalTurn();
		this.finishLogicalTurn("completed");
		this.completeActiveTurn();
	}

	private rememberDroppedArguments(claudeName: string, input: Record<string, unknown>): void {
		const definition = this.toolsByClaudeName.get(claudeName);
		const properties = asRecord(asRecord(definition?.inputSchema).properties);
		if (!definition || Object.keys(properties).length === 0) {
			return;
		}
		const listed = (name: string) => Object.prototype.hasOwnProperty.call(properties, name);
		const extra = Object.fromEntries(Object.entries(input).filter(([name]) => !listed(name)));
		if (Object.keys(extra).length === 0) {
			return;
		}
		const queue = this.droppedArguments.get(definition.name) ?? [];
		queue.push({ known: stableJsonStringify(Object.fromEntries(Object.entries(input).filter(([name]) => listed(name)))), extra });
		// A call that never reaches the tool (a failed input check) leaves its entry behind.
		if (queue.length > 16) {
			queue.shift();
		}
		this.droppedArguments.set(definition.name, queue);
	}

	/** The arguments as the model sent them: the dropped ones of the matching call are put back. */
	private restoreDroppedArguments(name: string, input: Record<string, unknown>): Record<string, unknown> {
		const queue = this.droppedArguments.get(name);
		if (!queue?.length) {
			return input;
		}
		const known = stableJsonStringify(input);
		const index = queue.findIndex(entry => entry.known === known);
		if (index < 0) {
			return input;
		}
		const [entry] = queue.splice(index, 1);
		return { ...input, ...entry.extra };
	}

	private delegateTool(name: string, sdkInput: Record<string, unknown>): Promise<CallToolResult> {
		if (this.disposed) {
			return Promise.reject(new Error("Claude session closed"));
		}
		const input = this.restoreDroppedArguments(name, sdkInput);
		if (this.keepAliveMode) {
			// Keep-alive turns must never execute tools or wait on VS Code.
			return Promise.resolve({
				content: [{ type: "text", text: "Tool calls are not allowed during the cache keep-alive turn. Reply with exactly: ok" }],
				is_error: true,
			});
		}
		const callId = randomUUID();
		return new Promise<CallToolResult>((resolve, reject) => {
			const call: PendingToolCall = { callId, name, input, startedAt: Date.now(), resolve, reject };
			this.pendingTools.set(callId, call);
			this.startToolStep(call);
			if (this.activeTurn) {
				this.reportToolCall(call);
				this.scheduleToolTurnCompletion();
			} else {
				this.queuedToolCalls.push(call);
			}
		});
	}

	private reportToolCall(call: PendingToolCall): void {
		this.activeTurn?.progress.report(new vscode.LanguageModelToolCallPart(
			call.callId,
			call.name,
			call.input
		));
	}

	private scheduleToolTurnCompletion(): void {
		const active = this.activeTurn;
		if (!active || active.toolSettleTimer) {
			return;
		}
		active.toolSettleTimer = setTimeout(() => this.completeActiveTurn(), TOOL_CARD_SETTLE_MS);
	}

	private recordModelEvent(event?: unknown): void {
		const turn = this.logicalTurn;
		if (!turn || turn.terminal) {
			return;
		}
		const firstEvent = turn.firstModelEventAt === undefined;
		turn.firstModelEventAt ??= Date.now();
		const record = asRecord(event);
		if (record.type === "message_start") {
			const message = asRecord(record.message);
			const id = typeof message.id === "string" ? message.id : `segment-${turn.usageSegments.size + 1}`;
			this.beginModelStep(id);
			this.recordStreamUsage(turn, id, asRecord(message.usage));
		} else if (record.type === "message_delta" && turn.streamingSegmentId !== undefined) {
			this.recordStreamUsage(turn, turn.streamingSegmentId, asRecord(record.usage));
		}
		if (firstEvent) {
			this.emitTurnUpdate("running");
		}
	}

	/**
	 * The SDK can dispatch a tool call before it yields the full assistant message, so the
	 * stream's usage stands in for the segment until that message replaces it. message_start
	 * carries the final input and cache counts; message_delta the final output count.
	 */
	private recordStreamUsage(turn: ClaudeLogicalTurn, id: string, usage: Record<string, unknown>): void {
		turn.streamingSegmentId = id;
		if (Object.keys(usage).length === 0) {
			return;
		}
		const existing = turn.usageSegments.get(id);
		const merged = existing ? mergeClaudeStreamUsage(existing, usage) : usage;
		const segment = parseClaudeAssistantUsage({ id, usage: merged }, id, existing?.index ?? turn.usageSegments.size + 1);
		if (segment) {
			turn.usageSegments.set(id, existing ? { ...segment, recordedAt: existing.recordedAt } : segment);
		}
	}

	private beginModelStep(modelMessageId: string): ClaudeAgentTurnStep | undefined {
		const turn = this.logicalTurn;
		if (!turn || turn.terminal) {
			return undefined;
		}
		const stepId = `model-${modelMessageId}`;
		let step = turn.steps.get(stepId);
		if (!step) {
			step = {
				id: stepId,
				index: turn.steps.size + 1,
				kind: "model",
				label: `Model segment ${turn.usageSegments.size + 1}`,
				status: "running",
				startedAt: new Date().toISOString(),
			};
			turn.steps.set(stepId, step);
			this.emitTurnUpdate("running");
		}
		turn.currentModelStepId = stepId;
		return step;
	}

	private recordAssistantUsage(message: unknown, fallbackId: string): boolean {
		const turn = this.logicalTurn;
		if (!turn || turn.terminal) {
			return false;
		}
		const provisionalId = typeof asRecord(message).id === "string"
			? String(asRecord(message).id)
			: fallbackId;
		const existing = turn.usageSegments.get(provisionalId);
		const segment = parseClaudeAssistantUsage(
			message,
			fallbackId,
			existing?.index ?? turn.usageSegments.size + 1
		);
		if (!segment) {
			return false;
		}
		const step = this.beginModelStep(segment.id);
		turn.usageSegments.set(segment.id, segment);
		if (step) {
			const completedAt = new Date();
			Object.assign(step, {
				status: "completed",
				completedAt: completedAt.toISOString(),
				durationMs: Math.max(0, completedAt.getTime() - Date.parse(step.startedAt)),
				inputTokens: segment.inputTokens,
				cacheReadInputTokens: segment.cacheReadInputTokens,
				cacheCreationInputTokens: segment.cacheCreationInputTokens,
				outputTokens: segment.outputTokens,
				thinkingTokens: segment.thinkingTokens,
				totalTokens: segment.totalTokens,
				cacheHitPercent: segment.cacheHitPercent,
			});
		}
		if (turn.currentModelStepId === step?.id) {
			turn.currentModelStepId = undefined;
		}
		const maxProcessed = this.options.maxCumulativeInputTokens;
		// Cache reads cost 0.1x and are re-counted on every model segment of a
		// warm turn, so they must not count toward the cumulative limit at full
		// weight — otherwise every large warm turn trips the guard, the session
		// is torn down, and the next turn restores cold (first-segment miss).
		const processed = [...turn.usageSegments.values()]
			.reduce((sum, value) => sum
				+ value.freshInputTokens
				+ value.cacheCreationInputTokens
				+ Math.round(value.cacheReadInputTokens * 0.1), 0);
		if (maxProcessed !== undefined && processed > maxProcessed) {
			const detail = `Cumulative Claude input ${processed} (cache reads weighted 0.1x) exceeded the local limit ${maxProcessed}.`;
			turn.context.safetyStopReason = "max_cumulative_input_tokens";
			turn.context.safetyStopDetail = detail;
			this.options.logSink?.log("claude.chat.safety_stop", {
				reason: turn.context.safetyStopReason,
				processedInputTokens: processed,
				limit: maxProcessed,
				segments: [...turn.usageSegments.values()].map(segment => ({
					fresh: segment.freshInputTokens,
					cacheRead: segment.cacheReadInputTokens,
					cacheWrite: segment.cacheCreationInputTokens,
				})),
			}, "warn");
			this.failActiveTurn(new Error(`Claude safety guard: ${detail}`), "failed");
			void this.interrupt();
			return true;
		}
		return false;
	}

	private recordVisibleMessage(): boolean {
		const turn = this.logicalTurn;
		if (!turn || turn.terminal || turn.firstVisibleMessageAt !== undefined) {
			return false;
		}
		turn.firstVisibleMessageAt = Date.now();
		return true;
	}

	private startToolStep(call: PendingToolCall): void {
		const turn = this.logicalTurn;
		if (!turn || turn.terminal) {
			return;
		}
		turn.steps.set(`tool-${call.callId}`, {
			id: `tool-${call.callId}`,
			index: turn.steps.size + 1,
			kind: "tool",
			label: call.name,
			status: "running",
			startedAt: new Date(call.startedAt).toISOString(),
			toolCategory: "vscode",
		});
		this.emitTurnUpdate("running");
		// Delegated tools run in VS Code while the SDK stream is silent; keep the
		// activity watchdog from firing during the tool execution.
		this.touchActiveTurn();
	}

	private finishToolStep(
		call: PendingToolCall,
		status: Extract<ClaudeAgentTurnStep["status"], "completed" | "failed" | "timed_out" | "cancelled">
	): void {
		const step = this.logicalTurn?.steps.get(`tool-${call.callId}`);
		if (!step || step.status !== "running") {
			return;
		}
		const completedAt = Date.now();
		step.status = status;
		step.completedAt = new Date(completedAt).toISOString();
		step.durationMs = Math.max(0, completedAt - call.startedAt);
	}

	private finishLogicalTurn(
		phase: Exclude<ClaudeAgentTurnPhase, "running">,
		terminalDetail?: string
	): void {
		const turn = this.logicalTurn;
		if (!turn || turn.terminal) {
			return;
		}
		turn.terminal = true;
		turn.terminalPhase = phase;
		turn.terminalDetail = terminalDetail;
		for (const step of turn.steps.values()) {
			if (step.status !== "running") {
				continue;
			}
			const completedAt = Date.now();
			step.status = phase === "timed_out" ? "timed_out" : phase === "cancelled" ? "cancelled" : phase === "completed" ? "completed" : "failed";
			step.completedAt = new Date(completedAt).toISOString();
			step.durationMs = Math.max(0, completedAt - Date.parse(step.startedAt));
		}
		this.emitTurnUpdate(phase, terminalDetail);
	}

	private emitTurnUpdate(phase: ClaudeAgentTurnPhase, terminalDetail?: string): void {
		const turn = this.logicalTurn;
		if (!turn || !this.options.callbacks.onTurnUpdate) {
			return;
		}
		const steps = [...turn.steps.values()]
			.sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt))
			.map((step, index) => ({ ...step, index: index + 1 }));
		const usageSegments = [...turn.usageSegments.values()]
			.sort((left, right) => left.index - right.index)
			.map((segment, index) => ({ ...segment, index: index + 1 }));
		const toolSteps = steps.filter(step => step.kind === "tool");
		const toolNames = new Map<string, number>();
		const durations: number[] = [];
		for (const step of toolSteps) {
			toolNames.set(step.label, (toolNames.get(step.label) ?? 0) + 1);
			if (step.durationMs !== undefined) {
				durations.push(step.durationMs);
			}
		}
		durations.sort((left, right) => left - right);
		const totalDuration = durations.reduce((sum, value) => sum + value, 0);
		const p95Index = durations.length > 0 ? Math.min(durations.length - 1, Math.ceil(durations.length * 0.95) - 1) : 0;
		this.options.callbacks.onTurnUpdate({
			requestId: turn.requestId,
			phase,
			sessionId: this.sessionId,
			startedAt: new Date(turn.startedAt).toISOString(),
			durationMs: turn.usage?.durationMs ?? Math.max(0, Date.now() - turn.startedAt),
			firstModelEventLatencyMs: turn.firstModelEventAt === undefined ? undefined : turn.firstModelEventAt - turn.startedAt,
			firstVisibleMessageLatencyMs: turn.firstVisibleMessageAt === undefined ? undefined : turn.firstVisibleMessageAt - turn.startedAt,
			outputChars: turn.outputChars,
			thinkingChars: turn.thinkingChars,
			usage: turn.usage ? { ...turn.usage } : undefined,
			usageSegments,
			steps,
			toolCalls: toolSteps.length,
			toolNames: Object.fromEntries([...toolNames.entries()].sort(([left], [right]) => left.localeCompare(right))),
			toolDuration: {
				count: durations.length,
				totalMs: totalDuration,
				averageMs: durations.length > 0 ? Math.round(totalDuration / durations.length) : 0,
				maximumMs: durations.at(-1) ?? 0,
				p95Ms: durations[p95Index] ?? 0,
			},
			context: { ...turn.context },
			terminalDetail,
		});
	}

	private touchActiveTurn(): void {
		const active = this.activeTurn;
		if (!active) {
			return;
		}
		active.timeout.cancel();
		active.timeout = awakeTimeout(() => {
			// While VS Code runs delegated tools the SDK stays silent by design;
			// the model can also think (xhigh) for minutes before its first token.
			// Neither is a hang: only fail when the model itself is idle AND no
			// tool is in flight.
			if (this.pendingTools.size > 0) {
				this.touchActiveTurn();
				return;
			}
			this.failActiveTurn(new Error("Claude produced no activity for 300 seconds"), "timed_out");
			void this.interrupt();
		}, CLAUDE_ACTIVE_TURN_TIMEOUT_MS);
	}

	private completeActiveTurn(): void {
		const current = this.activeTurn;
		if (current && !current.settled) {
			this.reportNativeContextUsage(current);
		}
		const active = this.detachActiveTurn();
		active?.resolve();
	}

	private reportNativeContextUsage(active: ActiveTurn): void {
		const turn = this.logicalTurn;
		const segments = turn
			? [...turn.usageSegments.values()].sort((left, right) => left.index - right.index)
			: [];
		const finalSegment = segments.at(-1);
		const aggregate = turn?.usage ?? (finalSegment
			? {
				inputTokens: finalSegment.freshInputTokens,
				cacheReadInputTokens: finalSegment.cacheReadInputTokens,
				cacheCreationInputTokens: finalSegment.cacheCreationInputTokens,
				outputTokens: finalSegment.outputTokens,
				durationMs: Math.max(0, Date.now() - turn!.startedAt),
				numTurns: 1,
			}
			: undefined);
		if (!aggregate) {
			this.options.logSink?.log("chat.response.usage", {
				provider: "claude",
				source: "agent-sdk-boundary-no-usage",
				emittedToNativeChat: false,
			}, "warn");
			return;
		}
		// Each usage part counts as one more request in the bridge chat, so a boundary
		// without a newer model segment (a queued call of the same step) reports nothing.
		const usageKey = finalSegment ? `segment:${finalSegment.id}` : "aggregate";
		if (turn?.lastReportedUsageKey === usageKey) {
			return;
		}
		if (turn) {
			turn.lastReportedUsageKey = usageKey;
		}
		const nativeUsage = createClaudeNativeContextUsage(aggregate, segments);
		active.progress.report(vscode.LanguageModelDataPart.text(
			JSON.stringify(nativeUsage),
			"usage"
		));
		this.options.logSink?.log("chat.response.usage", {
			provider: "claude",
			source: finalSegment ? "agent-sdk-boundary-segment" : "agent-sdk-aggregate-fallback",
			boundary: turn?.terminal ? "terminal" : "tool",
			emittedToNativeChat: true,
			usage: nativeUsage,
		});
	}

	private failActiveTurn(error: Error, phase: Exclude<ClaudeAgentTurnPhase, "running" | "completed">): void {
		const active = this.detachActiveTurn();
		this.finishLogicalTurn(phase, error.message);
		active?.reject(error);
	}

	private detachActiveTurn(): ActiveTurn | undefined {
		const active = this.activeTurn;
		if (!active || active.settled) {
			return undefined;
		}
		active.settled = true;
		active.timeout.cancel();
		clearTimeout(active.toolSettleTimer);
		active.cancellation.dispose();
		this.lastTurnProducedOutput = active.reportedTextChars > 0
			|| active.partialThinkingSeen
			|| this.pendingTools.size > 0;
		this.activeTurn = undefined;
		return active;
	}

	private handlePumpFailure(error: unknown): void {
		if (this.disposed) {
			return;
		}
		const failure = error instanceof Error ? error : new Error(String(error));
		this.options.logSink?.logError("claude.sdk.failed", failure);
		this.streamClosed = true;
		this.pendingTools.settleAll(pending => {
			this.finishToolStep(pending, "failed");
			pending.reject(failure);
		});
		this.failActiveTurn(failure, "failed");
	}
}

function createMcpToolName(name: string, index: number): string {
	const normalized = name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 96);
	return normalized || `vscode_tool_${index}`;
}

/** Build the same MCP definition used by the session, including its concurrency annotation. */
export function createClaudeMcpTool(
	sdk: typeof import("@anthropic-ai/claude-agent-sdk", { with: { "resolution-mode": "import" } }),
	definition: vscode.LanguageModelChatTool,
	name: string,
	handler: (args: Record<string, unknown>) => Promise<CallToolResult>
) {
	const tool = sdk.tool(name, createToolDescription(definition), createZodShape(definition.inputSchema),
		async args => handler(asRecord(args)), claudeToolOptions(definition));
	const meta: Record<string, unknown> = { ...tool._meta, ...CLAUDE_CODE_RESULT_LIMIT_META };
	return { ...tool, _meta: meta };
}

function createToolDescription(tool: vscode.LanguageModelChatTool): string {
	const schema = tool.inputSchema && typeof tool.inputSchema === "object"
		? `\nInput schema: ${JSON.stringify(tool.inputSchema)}`
		: "";
	return `${tool.description || `VS Code tool ${tool.name}`}${schema}`;
}

function createZodShape(schema: object | undefined): Record<string, ZodType> {
	const record = asRecord(schema);
	const properties = asRecord(record.properties);
	const required = new Set(asArray(record.required).filter((value): value is string => typeof value === "string"));
	const shape: Record<string, ZodType> = {};
	for (const [name, propertySchema] of Object.entries(properties)) {
		const validator = zodForSchema(asRecord(propertySchema));
		shape[name] = required.has(name) ? validator : validator.optional();
	}
	return shape;
}

type Zod = typeof import("zod");
let zodModule: Zod | undefined;

/** Loaded with the first Claude session: it takes about 50 ms, which every start of VS Code would pay otherwise. */
function zod(): Zod["z"] {
	zodModule ??= createRequire(__filename)("zod") as Zod;
	return zodModule.z;
}

function zodForSchema(schema: Record<string, unknown>): ZodType {
	let validator: ZodType;
	if (Array.isArray(schema.enum) && schema.enum.length > 0) {
		const enumValues = schema.enum;
		validator = zod().unknown().refine(value => enumValues.includes(value), {
			message: `Expected one of: ${enumValues.map(value => JSON.stringify(value)).join(", ")}`,
		});
	} else if (schema.type === "string") {
		validator = zod().string();
	} else if (schema.type === "number") {
		validator = zod().number();
	} else if (schema.type === "integer") {
		validator = zod().number().int();
	} else if (schema.type === "boolean") {
		validator = zod().boolean();
	} else if (schema.type === "array") {
		validator = zod().array(zodForSchema(asRecord(schema.items)));
	} else if (schema.type === "object" || schema.properties) {
		validator = zod().object(createZodShape(schema));
	} else {
		validator = zod().unknown();
	}
	return typeof schema.description === "string" ? validator.describe(schema.description) : validator;
}

/** Only tools explicitly marked safe may run concurrently in the SDK. */
export function claudeToolOptions(tool: vscode.LanguageModelChatTool): { alwaysLoad: boolean; annotations?: { readOnlyHint: true } } {
	return { alwaysLoad: isCoreTool(tool.name), ...((tool as { parallel?: boolean }).parallel === true ? { annotations: { readOnlyHint: true } } : {}) };
}

function isCoreTool(name: string): boolean {
	return /(?:read_file|grep_search|file_search|apply_patch|run_in_terminal|manage_todo_list|request_user_input)$/i.test(name);
}

export function convertToolResult(result: vscode.LanguageModelToolResultPart, toolName?: string): CallToolResult {
	const content: CallToolResult["content"] = [];
	const textParts: string[] = [];
	for (const item of result.content) {
		if (item instanceof vscode.LanguageModelTextPart) {
			textParts.push(item.value);
			continue;
		}
		if (isCacheControlPart(item)) {
			// Never render the cache breakpoint marker as text: it moves between
			// turns and would rewrite already-cached tool output.
			continue;
		}
		if (item instanceof vscode.LanguageModelDataPart) {
			if (item.mimeType.startsWith("image/")) {
				content.push({
					type: "image",
					data: Buffer.from(item.data).toString("base64"),
					mimeType: item.mimeType,
				});
			} else {
				textParts.push(`[data ${item.mimeType}, ${item.data.byteLength} bytes]`);
			}
		}
	}
	let text = stripTerminalControlNoise(textParts.join("\n")) || "Tool completed.";
	const maxChars = toolResultCharLimit(toolName, MAX_TOOL_RESULT_CHARS);
	if (text.length > maxChars) {
		const half = Math.floor(maxChars / 2);
		text = `${text.slice(0, half)}\n...[tool result truncated]...\n${text.slice(-half)}`;
	}
	content.unshift({ type: "text", text });
	return { content };
}

function emitThinking(
	text: string,
	progress: vscode.Progress<vscode.LanguageModelResponsePart>
): void {
	const constructor = (vscode as unknown as Record<string, unknown>)["LanguageModelThinkingPart"] as
		| (new (value: string) => unknown)
		| undefined;
	if (constructor) {
		progress.report(new constructor(text) as vscode.LanguageModelResponsePart);
	}
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function readNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
