import { BackgroundCommands, COMMAND_REPORTS_PREFIX } from "./background-commands";
import { BackgroundSubagents } from "./background-subagents";
import type { WorkStateOptions } from "./work-state";
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { ToolCallValidationError } from "../tools/tool-call-reliability";
import { MAX_TOOL_RESULT_CHARS, runAgentTurn, type AgentTurnSink, type ChatToolExecutor } from "./agent-loop";
import { renderAttachments, type AttachmentContent } from "./attachments";
import { INTERRUPTED_NOTICE, interruptedAnswerDigest } from "./retry-digest";
import { RemotePreviewCache } from "./remote-preview-cache";
import { buildRemotePreview } from "./remote-preview-text";
import type { ChatWebviewBridge } from "./chat-view";
import { accountlessModelId, compactChatHistory, COMPACTION_MODEL_CHAT, estimateTextTokens, pickLocalSummaryModel, planChatCompaction, previousModelId, withSummaryTimeout, type ChatCompactionLimits, type ChatSummarizer, type ChatSummaryWriter } from "./compaction";
import { cleaningPaysOff, cleaningReplayTokens, CONTEXT_CLEANING_MAX_BUDGET, CONTEXT_CLEANING_MIN_SAVING_RATIO, CONTEXT_CLEANING_REPLAY_RATIO, estimateRequestTokens, measuredTokenScale, modelCleaningBudget, planContextCleaning, providerTokenScale, reportedTokenScale, staleOnlyCompaction, summarizeCleaning, type ChatCleaningEvent } from "./context-cleaning";
import { chatRequestBreakdown, type ChatRequestBreakdownEvent } from "./request-breakdown";
import { activeCompaction, systemMessage, type ChatCompactionPart } from "./lm-messages";
import { MEMORY_INDEX_ID, type ChatMemoryContext, type ChatMemoryReview, type ChatMemorySource } from "./memory-context";
import { MEMORY_TOOL_NAMES } from "../memory/tools";
import { resolveToolPath } from "./tools/workspace-paths";
import type { ChatMemoryStore } from "./memory-store";
import { CHAT_MAX_REQUESTS, DEFAULT_CHAT_TITLE, titleFromParts, type ChatSessionStore, type StoredSubagent } from "./session-store";
import { chatExportFileName, renderChatMarkdown } from "./chat-export";
import { runChatSubagent, type SubagentCompaction } from "./subagent-runner";
import { SubagentFiles } from "./subagent-files";
import { ASK_QUESTIONS_TOOL_NAME, TODO_TOOL_NAME } from "./tools/interaction-tools";
import { CLOSE_SUBAGENT_TOOL_NAME, REMOTE_SUBAGENT_PREFIX, SUBAGENT_TOOL_NAME, subagentLimitMessage, WAIT_SUBAGENTS_TOOL_NAME } from "./tools/subagent-tool";
import { LIST_TOOLS_TOOL_NAME, MAX_REQUESTED_TOOLS, REQUEST_TOOLS_TOOL_NAME, shortToolDescription, toolsArriveMidTurn } from "./tools/tool-access-tools";
import { groupModels, modelProvider, subagentThinking, thinkingOptions } from "./shared/model-groups";
import type { RemoteChatSummary } from "../remote/protocol";
import { REMOTE_TASK_MAX_DEPTH, REMOTE_VIEWER_COMMANDS, type RemoteTaskChat, type RemoteTaskDeclineCode } from "../remote/chat-protocol";
import { shortenChat } from "../remote/shorten-chat";
import {
	appendChatText,
	CHAT_MEMORY_CONTENT_MAX_CHARS,
	CHAT_MEMORY_TITLE_MAX_CHARS,
	CHAT_PLUGIN_CHANGES,
	FILE_QUERY_MAX_CHARS,
	PASTED_FILE_MAX_BYTES,
	PASTED_FILES_LIMIT,
	WEBVIEW_THINKING_PREVIEW_CHARS,
	WEBVIEW_TOOL_RESULT_PREVIEW_CHARS,
} from "./shared/protocol";
import type {
	ChatApprovalKind,
	ChatApprovalRequest,
	ChatAttachment,
	ChatChangeSet,
	ChatContextSettings,
	ChatContextSettingsChange,
	ChatContinuation,
	ChatDraft,
	ChatFileMatch,
	ChatMemoryEntry,
	ChatMemorySaveInput,
	ChatMessage,
	ChatOpenSubagent,
	ChatPluginChange,
	ChatPluginInfo,
	ChatPluginTheme,
	ChatLiveCommand,
	ChatPluginView,
	ChatPart,
	ChatPastedFile,
	ChatPromptCache,
	ChatProviderQuota,
	ChatQueuedMessage,
	ChatQuestion,
	ChatModelGroup,
	ChatQuestionAnswer,
	ChatQuestionRequest,
	ChatRunState,
	ChatSessionActivity,
	ChatSessionActivityState,
	ChatSessionMeta,
	ChatSignInOffer,
	ChatStructuredPart,
	ChatUnavailableFavorite,
	ChatSubagentRun,
	ChatTextKind,
	ChatToolGroup,
	ChatImageAnswer,
	ChatImageSource,
	ChatToolImage,
	ChatUsage,
	ChatUsageTotals,
	HostMessage,
	WebviewMessage,
} from "./shared/protocol";
import type { ChatChangeTrackerLike, TurnSnapshot } from "./changes/change-tracker";
import { approvalKindLabel, isAlwaysAllowed, type AlwaysAllowStore } from "./approvals";
import type { ChatToolSource } from "./tool-executor";
import type { ChatChangesDiffRequest, ChatToolConfirmation, ChatToolRequestResult, SubagentModelOption, SubagentRequest, UnavailableSubagentModel } from "./tools/types";

export interface ChatControllerDeps {
	backend: Pick<vscode.LanguageModelChatProvider, "provideLanguageModelChatResponse" | "provideLanguageModelChatInformation"> & {
		/** Characters of one tool result the model's provider forwards uncut; undefined when it does not cut. */
		toolResultCharLimit?(modelId: string): number | undefined;
	};
	onDidChangeModels: vscode.Event<void>;
	store: ChatSessionStore;
	/** Requests a chat keeps; older ones are deleted when it is loaded (default CHAT_MAX_REQUESTS). */
	maxRequests?: number;
	/** Largest init a remote viewer gets for a live chat, in UTF-8 bytes of JSON (default REMOTE_LIVE_INIT_BYTES). */
	remoteInitBytes?: number;
	tools: ChatToolSource;
	/** Closes the idle terminals of a chat or subagent run that ended. */
	terminals?: { closeOwner(owner: string): number };
	state: vscode.Memento;
	/** Settings shared by every workspace, such as the starred models; without it they stay in `state`. */
	globalState?: vscode.Memento;
	/** Whether any chat works now; one that waits for the user's answer does not. */
	onWorking?(working: boolean): void;
	log?: (event: string, data: Record<string, unknown>) => void;
	/** Records the files each turn changed; without it the chat has no Keep/Undo. */
	changes?: ChatChangeTrackerLike;
	openChange?: (sessionId: string, id: string) => Promise<void>;
	/** Asks where to save an exported chat and writes it; resolves to the saved path or undefined when cancelled. */
	saveExport?: (suggestedName: string, content: string) => Promise<string | undefined>;
	/** Opens an image of a tool result in VS Code; key names the message, call and image uniquely. */
	openImage?: (image: { mimeType: string; data: string; name?: string }, key: string) => Promise<void>;
	/** Reads an image file a message shows; workspaceOnly limits it to the workspace folders. */
	readImage?: (target: string, workspaceOnly: boolean) => Promise<ChatImageAnswer>;
	/** Opens a file or folder a message links to or names in inline code. */
	openFileReference?: (target: string) => Promise<void>;
	/** System prompt and per-turn host context; without it requests carry only the history. */
	prompt?: ChatPromptProvider;
	/** Summarizes older turns before another model takes over a long chat. */
	compaction?: ChatCompactionDeps;
	/** Tells the providers a chat was left, so a turn stopped during a tool call stops waiting for results. */
	abandonConversation?: (conversationId: string) => Promise<void>;
	/** Modal confirmation for destructive actions; without it they proceed. */
	confirm?: (message: string, action: string) => Promise<boolean>;
	/** Non-modal notice with one action; resolves true when the user picks it. */
	notify?: (message: string, action: string) => Promise<boolean>;
	/** Kinds of actions that run without an approval card; without it every held call asks. */
	alwaysAllow?: AlwaysAllowStore;
	/** Shows an operating-system notification about a chat; the host decides whether the window needs one. */
	osNotify?: (title: string, body: string, sessionId: string) => void;
	/** Runs subagent tasks in other projects' windows (subagent with project); absent while Remote is off. */
	remoteTasks?: RemoteSubagentRunner;
	/** Clock of auto-continue after a limit; tests replace it. */
	now?: () => number;
	/** Timer of auto-continue after a limit; tests replace it. */
	setTimer?: (callback: () => void, ms: number) => { dispose(): void };
	/** Subscription limits and balances shown next to the model picker. */
	quota?: ChatQuotaSource;
	/** Sign-in offers in the model picker. */
	accounts?: ChatAccountSource;
	/** The working-context settings the context popup shows and changes. */
	contextSettings?: ChatContextSettingsSource;
	/** Editor selections and files the user attaches to a message. */
	attachments?: ChatAttachmentsDeps;
	/** Shared durable memory shown to the model in <memory> blocks before user requests. */
	memory?: ChatMemorySource;
	/** The model id for a due clean-up of the memory (llamacpp.memoryReviewModel); empty picks the cheapest subagent model. */
	memoryReviewModel?(): string;
	/** The shared memory list the panel reads and edits. */
	memoryStore?: ChatMemoryStore;
	/** The same model on another subscription when the one an open subagent runs on is used up. */
	subagentStandIn?(modelId: string): string | undefined;
	/** An open subagent's model whose limit is used up with no stand-in; its next task is answered at once. */
	subagentBlocked?(modelId: string): UnavailableSubagentModel | undefined;
	/** Models a new subagent may start with now, for the answer to a blocked one. */
	subagentModels?(): readonly SubagentModelOption[];
	/** Remote access: whether it is on, and when that changes; without it chats cannot be shared. */
	remote?: { enabled(): boolean; onDidChange?: vscode.Event<void> };
	/** The plugins of this project and what they show. */
	plugins?: ChatPluginSource;
	/** Commands that run for a while, with their output so far. */
	liveCommands?: ChatLiveCommandSource;
	/** Runs a project's quick checks on files a subagent changed; undefined when there are none or they are off. */
	autoChecks?(files: readonly string[], token: vscode.CancellationToken, onStart: (names: string[]) => void): Promise<{ summary: string; failures?: string } | undefined>;
}

type Subscribe<T> = (listener: (event: T) => void) => { dispose(): void };

export interface ChatLiveCommandSource {
	list(chatId: string): ChatLiveCommand[];
	/** Ctrl+C for the command of a call; false when none runs under it. */
	stop(chatId: string, callId: string): boolean;
	readonly onChange: Subscribe<{ chatId: string; command: ChatLiveCommand }>;
}

export interface ChatPluginSource {
	list(): ChatPluginInfo[];
	/** Colours plugins set for the chat. */
	theme?(): ChatPluginTheme | undefined;
	/** What plugins show in a chat, with that of no chat in particular. */
	views(chatId: string | undefined): ChatPluginView[];
	act(key: string, action: string): void;
	refresh(): Promise<void>;
	manage(id: string, change: Exclude<ChatPluginChange, "fix">): Promise<string | undefined>;
	/** The request that has the agent repair a plugin; undefined when it is not installed. */
	repairRequest(id: string): Promise<string | undefined>;
	readonly onDidChange: Subscribe<void>;
	readonly onDidChangeViews: Subscribe<void>;
	/** New values of one view; without a chat they are for every one. */
	readonly onData: Subscribe<{ chatId?: string; key: string; data: Record<string, unknown> }>;
}

export interface ChatAttachmentsDeps {
	pick(): Promise<ChatAttachment[]>;
	fromUris(uris: readonly string[]): Promise<ChatAttachment[]>;
	/** Saves pasted screenshots and files and returns them as attachments. */
	savePasted?(files: readonly ChatPastedFile[]): Promise<ChatAttachment[]>;
	read(attachments: readonly ChatAttachment[]): Promise<AttachmentContent[]>;
	open(attachment: ChatAttachment): Promise<void>;
	/** Workspace files for an `@` mention, best match first; an empty query lists the open files. */
	search?(query: string): Promise<ChatFileMatch[]>;
}

export interface ChatContextSettingsSource {
	get(): ChatContextSettings;
	update(change: ChatContextSettingsChange): Promise<void>;
	onDidChange?: vscode.Event<void>;
}

/** Subscriptions that need a sign-in before their models appear. */
export interface ChatAccountSource {
	offers(): ChatSignInOffer[];
	signIn(provider: string): Promise<void>;
	onDidChange?: vscode.Event<void>;
}

export interface ChatQuotaSource {
	snapshot(): ChatProviderQuota[];
	/** Asks the providers for fresh numbers. */
	refresh?(): Promise<void>;
	onDidChange?: vscode.Event<void>;
}

export interface ChatPromptProvider {
	systemPrompt(options?: { subagents?: boolean; forSubagent?: boolean }): Promise<string>;
	turnContext(): string;
}

export interface ChatCompactionDeps {
	summarize: ChatSummarizer;
	limits(): Omit<ChatCompactionLimits, "fixedTokens">;
	/** The chat context budget in provider tokens; zero turns self-cleaning off. */
	cleaningBudget?(): number;
	/** Share of the budget a cleaning brings the chat down to (`llamacpp.chat.cleaningTarget`); the default when absent. */
	cleaningTarget?(): number;
	/** Told about every finished cleaning. */
	onCleaned?(event: ChatCleaningEvent): void;
	/** Told what the first request of every turn spends its tokens on, after the cleaning. */
	onRequestBreakdown?(event: ChatRequestBreakdownEvent): void;
	/** `llamacpp.chat.compactionModel`: "" for the automatic order, "chat" for the model taking over, else a model id. */
	summaryModel?(): string;
	/** Facts about the work that go with a summary, collected by code: git, edited files, the last commands. */
	workState?(input: Pick<WorkStateOptions, "history" | "part" | "writtenPaths" | "token">): Promise<string | undefined>;
}

const ACTIVE_SESSION_KEY = "llamacpp.chat.activeSession";
const LAST_MODEL_KEY = "llamacpp.chat.lastModel";
/** Answers being written, chat id to message id; what a start finds here was cut off. */
const RUNNING_ANSWERS_KEY = "llamacpp.chat.runningAnswers";
/** Notices at one start; the other chats keep their Continue button. */
const MAX_INTERRUPTED_OFFERS = 3;
const STOPPED_NOTICE = "Stopped.";
/** Tools whose use is the main agent's decision; their descriptions would only lengthen a subagent's prompt. */
const MAIN_AGENT_TOOLS: ReadonlySet<string> = new Set([...Object.values(MEMORY_TOOL_NAMES), "plugins", "remote_projects"]);
/** The models of the last start, in the global state. The chat shows them until the providers have answered. */
const MODEL_CACHE_KEY = "llamacpp.chat.modelCache";
const MODEL_CACHE_MAX_CHARS = 400_000;
const MODEL_CACHE_DELAY_MS = 5_000;
/** Starred model ids; kept in the global state, so every workspace shares them. */
const FAVORITE_MODELS_KEY = "llamacpp.chat.favoriteModels";
const FAVORITE_MODELS_LIMIT = 200;
/** Name and provider group of each starred model when it was last listed, so a star of a missing model stays readable. */
const FAVORITE_MODEL_INFO_KEY = "llamacpp.chat.favoriteModelInfo";

interface FavoriteModelInfo { name: string; provider: string }

function sameFavoriteInfo(left: Record<string, FavoriteModelInfo>, right: Record<string, FavoriteModelInfo>): boolean {
	const keys = Object.keys(left);
	return keys.length === Object.keys(right).length
		&& keys.every(id => right[id]?.name === left[id].name && right[id]?.provider === left[id].provider);
}
/** Reasoning level per model id. */
const THINKING_KEY = "llamacpp.chat.thinking";
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;
const DELTA_FLUSH_MS = 50;
/** Codex re-announces its status every 200 ms while it streams. */
const QUOTA_COALESCE_MS = 2_000;
const QUOTA_REFRESH_INTERVAL_MS = 30_000;
const MEMORY_COALESCE_MS = 150;
const MEMORY_ID_MAX_CHARS = 80;
const MEMORY_REVIEW_TEXT = "Review the shared memory: merge duplicates, correct or delete outdated entries, shorten the long ones.";
/** Besides the memory tools: enough to check an entry against the project, nothing that changes it. */
const MEMORY_REVIEW_READ_TOOLS = ["read_file", "grep_search", "file_search", "list_dir"];
const MEMORY_REVIEW_TIMEOUT_MS = 20 * 60_000;
const NO_MODEL_NOTICE = "No model is available. Configure a provider first.";
const COMPACTING_DETAIL = "Compacting context…";
const CLEANING_DETAIL = "Cleaning context…";
const STOPPING_DETAIL = "Stopping…";
const NOTHING_TO_COMPACT_NOTICE = "Nothing to compact: the context would not get noticeably smaller.";
/** Longest file reference a message may ask to open. */
const FILE_REFERENCE_MAX_CHARS = 2048;
const SEND_ATTACHMENT_LIMIT = 20;
const ADD_ATTACHMENT_LIMIT = 50;
/** Unsent composer content per chat id. */
const DRAFTS_KEY = "llamacpp.chat.drafts";
const DRAFT_MAX_CHARS = 100_000;
const DRAFT_LIMIT = 50;
/** Base64 of a pasted file at PASTED_FILE_MAX_BYTES, with room for padding. */
const PASTED_FILE_MAX_BASE64 = Math.ceil(PASTED_FILE_MAX_BYTES / 3) * 4 + 4;
const MAX_QUESTION_ANSWERS = 5;
/**
 * The longest option list a card shows: a request_tools card lists every requested tool,
 * preselected. A lower cap dropped the whole answer and left the card stuck; sanitizeAnswers
 * keeps only the labels the card offered anyway.
 */
const MAX_QUESTION_SELECTED = MAX_REQUESTED_TOOLS;
const MAX_ANSWER_CHARS = 2_000;
/** Auto-continue waits this long after a limit resets, so the provider's window has surely moved on. */
const AUTO_CONTINUE_DELAY_MS = 60_000;
/** Only the 5-hour window is continued; a weekly limit resets days later. */
const AUTO_CONTINUE_HORIZON_MS = 6 * 3_600_000;
/** Continuations in a row that hit the limit again before auto-continue gives up. */
const AUTO_CONTINUE_MAX_ATTEMPTS = 3;
/** A continuation that came due while VS Code was closed, or was switched on late, runs this soon. */
const AUTO_CONTINUE_CATCH_UP_MS = 10_000;
/** A continuation due longer ago than this is dropped: the user has long been back. */
const AUTO_CONTINUE_STALE_MS = 24 * 3_600_000;
const MAX_TIMER_MS = 2_147_483_647;
/** Open subagents one chat may keep; each holds its own context and terminals. */
const MAX_OPEN_SUBAGENTS = 6;
/** Turns a kept stopped or failed subagent stays listed without a follow-up before it closes. */
const AUTO_KEPT_SUBAGENT_TURNS = 3;
const SUBAGENT_LABEL_MAX_CHARS = 30;
const SUBAGENT_TASK_MAX_CHARS = 200;
const SUBAGENT_REPORT_MAX_CHARS = 300;
const SUBAGENT_ACTIVITY_MAX_CHARS = 120;

interface DeltaBuffer {
	kind: ChatTextKind;
	text: string;
}

interface RunningTurn {
	runtime: SessionRuntime;
	sessionId: string;
	message: ChatMessage;
	model: vscode.LanguageModelChatInformation;
	cts: vscode.CancellationTokenSource;
	/** Parts [0, persistedParts) are already in the session log. */
	persistedParts: number;
	buffer: DeltaBuffer | undefined;
	timer: ReturnType<typeof setTimeout> | undefined;
	/** A cleaning during the turn that did not pay off is tried again only from this size, in provider tokens. */
	cleaningRetryAt?: number;
	/** Run-status line, e.g. which background subagents the finished answer still waits for. */
	detail?: string;
	/** The turn runs a task another project's agent added to this chat; it hands tasks on as a ⇄ chat would. */
	delegated?: { project: string; machine: string; ref?: string; depth: number };
}

interface SessionRuntime {
	meta: ChatSessionMeta;
	messages: ChatMessage[];
	changes: ChatChangeSet;
	running: RunningTurn | undefined;
	/** A send is being prepared (attachments, memory) before its turn starts; Stop cancels it. */
	preparing: vscode.CancellationTokenSource | undefined;
	/** A turn, edit or keep/undo is under way in this chat. */
	busy: boolean;
	completion: Promise<void>;
	approvals: Map<string, { request: ChatApprovalRequest; settle: (allowed: boolean) => void }>;
	/** Question cards the chat waits on; answers undefined means the user skipped them. */
	questions: Map<string, { request: ChatQuestionRequest; settle: (answers: ChatQuestionAnswer[] | undefined) => void }>;
	/** A turn ended while this chat was not shown. */
	finished: boolean;
	/** Messages sent while the chat worked; each goes out after the current tool round. */
	queued: ChatQueuedMessage[];
	/** Tasks other projects added while the chat worked; each runs as a turn of its own once the chat is free. */
	tasks: RemoteChatTask[];
	/** Attempts before the auto-continuation now running; undefined while a turn the user started runs. */
	autoAttempt?: number;
	/** Subagents kept open for follow-up tasks, by id; saved beside the chat log. */
	subagents: Map<string, OpenSubagent>;
	subagentPersistence?: Promise<void>;
	/** Subagents running now, by their tool call id. */
	runningSubagents: Map<string, RunningSubagent>;
	/** Background reports that finished before a Stop and were not collected; shown on the next turn. */
	pendingReports?: string[];
	/** Terminal commands of the chat and its subagents that outlived their tool call. */
	commands: BackgroundCommands;
	/** Set while a finished answer waits only for background commands: a message from the user ends that wait. */
	stopWaiting?: () => void;
}

/** A subagent run that is in progress, for messages and a Stop that reaches only it. */
interface RunningSubagent {
	/** Open subagent id, or background task id; absent for a foreground one-off. */
	id?: string;
	callId: string;
	/** Messages the main agent sent while this subagent runs; it reads them after its current step. */
	inbox: string[];
	cts: vscode.CancellationTokenSource;
	/** The user stopped this subagent alone; the parent turn keeps running. */
	userStopped?: boolean;
}

interface OpenSubagent extends StoredSubagent {
	/** It works on a task now; it cannot take another or be closed meanwhile. */
	running?: boolean;
	/** Its current step while it runs. */
	activity?: string;
}

/** What _runSubagent needs of a task prepared before a background run starts. */
interface PreparedSubagent {
	entry?: OpenSubagent;
	model: vscode.LanguageModelChatInformation;
	/** Background task id, kept when a one-off stops or fails so it stays reachable. */
	id?: string;
	/** It runs as a background subagent. */
	background?: boolean;
}

/** One line of at most max characters. */
/** What every request carries besides the history: the system prompt and the tool schemas. */
export function requestFixedTokens(system: string | undefined, tools: readonly vscode.LanguageModelChatTool[]): number {
	const catalog = tools.map(tool => `${tool.name}\n${tool.description}\n${JSON.stringify(tool.inputSchema ?? {})}`).join("\n");
	return (system ? estimateTextTokens(system) : 0) + (catalog ? estimateTextTokens(catalog) : 0);
}

function oneLine(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The step a running subagent is on, for the open-subagents panel. */
function subagentActivity(run: ChatSubagentRun): string | undefined {
	const step = run.steps.at(-1);
	if (!step) {
		return undefined;
	}
	if (step.kind === "tool") {
		return oneLine(`${step.name} ${step.summary}`, SUBAGENT_ACTIVITY_MAX_CHARS);
	}
	return step.kind === "text" ? "Writing…" : oneLine(step.text, SUBAGENT_ACTIVITY_MAX_CHARS);
}

/** Lists the open subagents for the model with each new request, so it does not lose them after compaction. */
function openSubagentsContext(subagents: Iterable<OpenSubagent>, remote: readonly RemoteSubagentView[] = []): string | undefined {
	const lines = [...subagents].map(entry => {
		if (entry.state) {
			const state = entry.state === "failed"
				? `failed: ${entry.report || "unknown error"}`
				: "stopped by the user";
			const last = entry.lastActivity ? `; last step: ${entry.lastActivity}` : "";
			const turns = AUTO_KEPT_SUBAGENT_TURNS - (entry.idleTurns ?? 0) + 1;
			return oneLine(`- ${entry.id} (${entry.modelName}): ${entry.description}; ${state}${last}; ask it to continue, or to stop and report what it did; closes by itself after ${turns} more turn(s) without a follow-up`, 600);
		}
		const report = entry.report ? `; last report: ${oneLine(entry.report, 160)}` : "";
		return `- ${entry.id} (${entry.modelName}): ${entry.description}; last task: ${entry.task}${report}`;
	});
	for (const entry of remote) {
		const state = entry.question
			? "its agent asked you a question and waits; call subagent with this subagentId and the answer as prompt (\"Header: answer\" per line for several)"
			: entry.pending
				? "its task was still running when this window lost it (a reload, or that window went offline); call subagent with this subagentId to collect the report, the prompt is not sent"
				: "open in the other project";
		lines.push(`- ${entry.id} (${entry.modelName}): ${entry.description}; ${state}`);
	}
	if (lines.length === 0) {
		return undefined;
	}
	return [
		"<open_subagents>",
		"Open subagents of this chat: kept open, or stopped or failed and kept so you can continue them. Send one a follow-up with subagent { subagentId, prompt }; close it with close_subagent once its work is accepted.",
		...lines,
		"</open_subagents>",
	].join("\n");
}

/** What a stopped or failed one-off subagent's error says when its conversation was kept. */
function autoKeptNote(id: string): string {
	return ` Subagent ${id} keeps its conversation: send it a follow-up with subagent { subagentId: "${id}", prompt } to continue, or ask it to stop and report what it has done. It closes by itself after ${AUTO_KEPT_SUBAGENT_TURNS} turns without a follow-up.`;
}

/** What a stopped or failed one-off subagent's error says when the chat had no room to keep it. */
function subagentNotKeptNote(): string {
	return ` The subagent's conversation was not kept: this chat already keeps ${MAX_OPEN_SUBAGENTS} subagents open. Close one with close_subagent first.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

interface StoredDraft extends ChatDraft {
	updatedAt: number;
}

/** Drafts as saved, without entries a newer version or a damaged state could not read. */
function readDrafts(value: unknown): Map<string, StoredDraft> {
	const drafts = new Map<string, StoredDraft>();
	if (!isRecord(value)) {
		return drafts;
	}
	for (const [id, entry] of Object.entries(value)) {
		if (!SESSION_ID.test(id) || !isRecord(entry) || typeof entry.text !== "string" || typeof entry.updatedAt !== "number") {
			continue;
		}
		const attachments = asAttachmentList(entry.attachments ?? [], SEND_ATTACHMENT_LIMIT, true);
		if (attachments) {
			drafts.set(id, { text: entry.text, attachments, updatedAt: entry.updatedAt });
		}
	}
	return drafts;
}

const ATTACHMENT_URI_MAX_CHARS = 4_096;

function asAttachment(value: unknown, allowText: boolean): ChatAttachment | undefined {
	if (!isRecord(value) || typeof value.id !== "string" || typeof value.path !== "string" || typeof value.uri !== "string"
		|| (value.kind !== "file" && value.kind !== "selection")) {
		return undefined;
	}
	const attachment: ChatAttachment = { id: value.id, kind: value.kind, path: value.path, uri: value.uri };
	if (value.startLine !== undefined) {
		if (typeof value.startLine !== "number") { return undefined; }
		attachment.startLine = value.startLine;
	}
	if (value.endLine !== undefined) {
		if (typeof value.endLine !== "number") { return undefined; }
		attachment.endLine = value.endLine;
	}
	if (value.languageId !== undefined) {
		if (typeof value.languageId !== "string") { return undefined; }
		attachment.languageId = value.languageId;
	}
	if (allowText && value.text !== undefined) {
		if (typeof value.text !== "string") { return undefined; }
		attachment.text = value.text;
	}
	return attachment;
}

function asAttachmentList(value: unknown, limit: number, allowText: boolean): ChatAttachment[] | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!Array.isArray(value) || value.length > limit) {
		return undefined;
	}
	const attachments: ChatAttachment[] = [];
	for (const item of value) {
		const attachment = asAttachment(item, allowText);
		if (!attachment) {
			return undefined;
		}
		attachments.push(attachment);
	}
	return attachments;
}

/** Display info only; the text is sent once as part of the rendered block. */
function storedAttachment(attachment: ChatAttachment): ChatAttachment {
	return {
		id: attachment.id,
		kind: attachment.kind,
		path: attachment.path,
		uri: attachment.uri,
		...(attachment.startLine !== undefined ? { startLine: attachment.startLine } : {}),
		...(attachment.endLine !== undefined ? { endLine: attachment.endLine } : {}),
		...(attachment.languageId !== undefined ? { languageId: attachment.languageId } : {}),
		...(attachment.error !== undefined ? { error: attachment.error } : {}),
	};
}

/** The same attachments, in any order, so an edit keeps the rendered block it already sent. */
function sameAttachmentIds(left: readonly ChatAttachment[], right: readonly ChatAttachment[] | undefined): boolean {
	const current = right ?? [];
	if (left.length !== current.length) {
		return false;
	}
	const ids = new Set(current.map(attachment => attachment.id));
	return left.every(attachment => ids.has(attachment.id));
}

/** The queued attachments in order, without repeats, or undefined when there are none. */
function mergeQueuedAttachments(messages: readonly ChatQueuedMessage[]): ChatAttachment[] | undefined {
	const ids = new Set<string>();
	const merged: ChatAttachment[] = [];
	for (const message of messages) {
		for (const attachment of message.attachments ?? []) {
			if (ids.has(attachment.id)) {
				continue;
			}
			ids.add(attachment.id);
			merged.push(attachment);
		}
	}
	return merged.length > 0 ? merged : undefined;
}

/** The question answers a webview sent, or undefined when the shape is malformed. */
function asQuestionAnswers(value: unknown): ChatQuestionAnswer[] | undefined {
	if (!Array.isArray(value) || value.length > MAX_QUESTION_ANSWERS) {
		return undefined;
	}
	const answers: ChatQuestionAnswer[] = [];
	for (const item of value) {
		if (!isRecord(item) || typeof item.header !== "string" || !Array.isArray(item.selected)
			|| item.selected.length > MAX_QUESTION_SELECTED || !item.selected.every(label => typeof label === "string")) {
			return undefined;
		}
		if (item.freeform !== undefined && typeof item.freeform !== "string") {
			return undefined;
		}
		answers.push({
			header: item.header,
			selected: item.selected as string[],
			...(item.freeform === undefined ? {} : { freeform: item.freeform }),
		});
	}
	return answers;
}

/** Keeps only answers that fit the ask_questions call: known headers, offered labels, allowed freeform. */
function sanitizeAnswers(questions: readonly ChatQuestion[], answers: readonly ChatQuestionAnswer[] | undefined): ChatQuestionAnswer[] | undefined {
	if (answers === undefined) {
		return undefined;
	}
	const asked = new Map(questions.map(question => [question.header, question]));
	const seen = new Set<string>();
	const result: ChatQuestionAnswer[] = [];
	for (const answer of answers) {
		const question = asked.get(answer.header);
		if (!question || seen.has(answer.header)) {
			continue;
		}
		seen.add(answer.header);
		const offered = new Set((question.options ?? []).map(option => option.label));
		const selected = [...new Set(answer.selected.filter(label => offered.has(label)))];
		const kept = question.multiSelect === true ? selected : selected.slice(0, 1);
		const freeform = question.allowFreeformInput === false ? "" : answer.freeform?.trim().slice(0, MAX_ANSWER_CHARS) ?? "";
		result.push({ header: question.header, selected: kept, ...(freeform ? { freeform } : {}) });
	}
	return result;
}

/** The entry a memory save may change, or undefined when the shape is malformed. */
function asMemorySaveInput(value: unknown): ChatMemorySaveInput | undefined {
	if (!isRecord(value)
		|| typeof value.title !== "string" || value.title.length > CHAT_MEMORY_TITLE_MAX_CHARS
		|| typeof value.content !== "string" || value.content.length > CHAT_MEMORY_CONTENT_MAX_CHARS
		|| typeof value.kind !== "string"
		|| (value.scope !== "global" && value.scope !== "workspace")
		|| typeof value.pinned !== "boolean") {
		return undefined;
	}
	if (value.id !== undefined && (typeof value.id !== "string" || value.id.length > MEMORY_ID_MAX_CHARS)) {
		return undefined;
	}
	return {
		...(value.id === undefined ? {} : { id: value.id }),
		title: value.title,
		content: value.content,
		kind: value.kind,
		scope: value.scope,
		pinned: value.pinned,
	};
}

/** Checks a message from a webview or a remote viewer; undefined when its shape is wrong. */
export function parseWebviewMessage(value: unknown): WebviewMessage | undefined {
	if (!isRecord(value) || typeof value.type !== "string") {
		return undefined;
	}
	switch (value.type) {
		case "ready": return { type: "ready" };
		case "send": {
			if (typeof value.text !== "string") {
				return undefined;
			}
			const attachments = asAttachmentList(value.attachments, SEND_ATTACHMENT_LIMIT, true);
			return attachments ? { type: "send", text: value.text, attachments } : { type: "send", text: value.text };
		}
		case "saveDraft": {
			if (typeof value.sessionId !== "string" || !SESSION_ID.test(value.sessionId) || typeof value.text !== "string") {
				return undefined;
			}
			const attachments = asAttachmentList(value.attachments ?? [], SEND_ATTACHMENT_LIMIT, true);
			return attachments ? { type: "saveDraft", sessionId: value.sessionId, text: value.text.slice(0, DRAFT_MAX_CHARS), attachments } : undefined;
		}
		case "removeQueued": return typeof value.id === "string" ? { type: "removeQueued", id: value.id } : undefined;
		case "pickAttachments": return { type: "pickAttachments", ...(value.target === "draft" || value.target === "edit" ? { target: value.target } : {}) };
		case "addAttachments":
			return Array.isArray(value.uris) && value.uris.length <= ADD_ATTACHMENT_LIMIT && value.uris.every(uri => typeof uri === "string")
				? { type: "addAttachments", uris: value.uris as string[], ...(value.target === "draft" || value.target === "edit" ? { target: value.target } : {}) }
				: undefined;
		case "searchFiles":
			return typeof value.query === "string" && value.query.length <= FILE_QUERY_MAX_CHARS && typeof value.seq === "number" && Number.isSafeInteger(value.seq)
				? { type: "searchFiles", query: value.query, seq: value.seq }
				: undefined;
		case "compactChat": return { type: "compactChat" };
		case "pasteFiles": {
			if (!Array.isArray(value.files) || value.files.length === 0 || value.files.length > PASTED_FILES_LIMIT) {
				return undefined;
			}
			const files: ChatPastedFile[] = [];
			for (const file of value.files) {
				if (!isRecord(file) || typeof file.name !== "string" || file.name.length > 255
					|| typeof file.mimeType !== "string" || file.mimeType.length > 100
					|| typeof file.data !== "string" || file.data.length > PASTED_FILE_MAX_BASE64) {
					return undefined;
				}
				files.push({ name: file.name, mimeType: file.mimeType, data: file.data });
			}
			return { type: "pasteFiles", files, ...(value.target === "draft" || value.target === "edit" ? { target: value.target } : {}) };
		}
		case "openToolImage":
			return typeof value.messageId === "string" && typeof value.callId === "string"
				&& typeof value.index === "number" && Number.isInteger(value.index) && value.index >= 0
				? { type: "openToolImage", messageId: value.messageId, callId: value.callId, index: value.index }
				: undefined;
		case "loadImage": {
			const image = value.source;
			if (!isRecord(image)) {
				return undefined;
			}
			if (image.kind === "file") {
				return typeof image.target === "string" && image.target.length > 0 && image.target.length <= FILE_REFERENCE_MAX_CHARS
					? { type: "loadImage", source: { kind: "file", target: image.target } }
					: undefined;
			}
			if (image.kind === "attachment") {
				return typeof image.uri === "string" && image.uri.length > 0 && image.uri.length <= ATTACHMENT_URI_MAX_CHARS
					? { type: "loadImage", source: { kind: "attachment", uri: image.uri } }
					: undefined;
			}
			return image.kind === "tool" && typeof image.messageId === "string" && typeof image.callId === "string"
				&& typeof image.index === "number" && Number.isInteger(image.index) && image.index >= 0
				? { type: "loadImage", source: { kind: "tool", messageId: image.messageId, callId: image.callId, index: image.index } }
				: undefined;
		}
		case "openFileReference":
			return typeof value.target === "string" && value.target.length > 0 && value.target.length <= FILE_REFERENCE_MAX_CHARS
				? { type: "openFileReference", target: value.target }
				: undefined;
		case "openAttachment": {
			const attachment = asAttachment(value.attachment, true);
			return attachment ? { type: "openAttachment", attachment } : undefined;
		}
		case "editMessage": {
			if (typeof value.messageId !== "string" || typeof value.text !== "string") {
				return undefined;
			}
			const provided = Array.isArray(value.attachments) ? value.attachments : undefined;
			const attachments = provided === undefined
				? undefined
				: provided.slice(0, SEND_ATTACHMENT_LIMIT).flatMap(item => asAttachment(item, true) ?? []);
			return {
				type: "editMessage",
				messageId: value.messageId,
				text: value.text,
				undoChanges: value.undoChanges === true,
				...(attachments ? { attachments } : {}),
			};
		}
		case "retryTurn": return typeof value.messageId === "string" ? { type: "retryTurn", messageId: value.messageId } : undefined;
		case "continueOnModel":
			return typeof value.messageId === "string" && typeof value.modelId === "string" && value.modelId.length > 0 && value.modelId.length <= 512
				? { type: "continueOnModel", messageId: value.messageId, modelId: value.modelId }
				: undefined;
		case "closeSubagent":
			return typeof value.sessionId === "string" && typeof value.subagentId === "string"
				? { type: "closeSubagent", sessionId: value.sessionId, subagentId: value.subagentId }
				: undefined;
		case "stopSubagent":
			return typeof value.sessionId === "string"
				&& (value.callId === undefined || typeof value.callId === "string")
				&& (value.subagentId === undefined || typeof value.subagentId === "string")
				? {
					type: "stopSubagent",
					sessionId: value.sessionId,
					...(typeof value.callId === "string" ? { callId: value.callId } : {}),
					...(typeof value.subagentId === "string" ? { subagentId: value.subagentId } : {}),
				}
				: undefined;
		case "setAutoContinue":
			return typeof value.sessionId === "string" && SESSION_ID.test(value.sessionId)
				&& typeof value.messageId === "string" && typeof value.enabled === "boolean"
				? { type: "setAutoContinue", sessionId: value.sessionId, messageId: value.messageId, enabled: value.enabled }
				: undefined;
		case "keepChanges":
		case "undoChanges": {
			if (value.ids === undefined) {
				return { type: value.type };
			}
			return Array.isArray(value.ids) && value.ids.every(id => typeof id === "string") ? { type: value.type, ids: value.ids as string[] } : undefined;
		}
		case "openChange": return typeof value.id === "string" ? { type: "openChange", id: value.id } : undefined;
		case "stop": return { type: "stop" };
		case "selectModel": return typeof value.modelId === "string" ? { type: "selectModel", modelId: value.modelId } : undefined;
		case "setFavoriteModel":
			return typeof value.modelId === "string" && value.modelId.length > 0 && value.modelId.length <= 512 && typeof value.favorite === "boolean"
				? { type: "setFavoriteModel", modelId: value.modelId, favorite: value.favorite }
				: undefined;
		case "selectThinking": return typeof value.value === "string" ? { type: "selectThinking", value: value.value } : undefined;
		case "refreshQuota": return { type: "refreshQuota" };
		case "saveContextSettings": {
			const change = isRecord(value.change) ? value.change : undefined;
			if (!change) {
				return undefined;
			}
			const tokens = (field: unknown) => typeof field === "number" && Number.isSafeInteger(field) && field > 0 ? field : undefined;
			const shared = tokens(change.shared), switchTokens = tokens(change.switchTokens), cleaningTarget = tokens(change.cleaningTarget);
			return {
				type: "saveContextSettings",
				change: {
					...(shared === undefined ? {} : { shared }),
					...(typeof change.followCodex === "boolean" ? { followCodex: change.followCodex } : {}),
					...(switchTokens === undefined ? {} : { switchTokens }),
					...(cleaningTarget === undefined ? {} : { cleaningTarget }),
					...(typeof change.compactionModel === "string" && change.compactionModel.length <= 512 ? { compactionModel: change.compactionModel } : {}),
				},
			};
		}
		case "setToolsEnabled":
			return Array.isArray(value.names) && value.names.every(name => typeof name === "string") && typeof value.enabled === "boolean"
				? { type: "setToolsEnabled", names: value.names as string[], enabled: value.enabled }
				: undefined;
		case "approve":
			return typeof value.id === "string" && typeof value.allow === "boolean"
				? { type: "approve", id: value.id, allow: value.allow, ...(value.always === true ? { always: true } : {}) }
				: undefined;
		case "revokeAlwaysAllow":
			return typeof value.key === "string" && value.key ? { type: "revokeAlwaysAllow", key: value.key } : undefined;
		case "answerQuestions": {
			if (typeof value.id !== "string") {
				return undefined;
			}
			if (value.answers === undefined) {
				return { type: "answerQuestions", id: value.id };
			}
			const answers = asQuestionAnswers(value.answers);
			return answers ? { type: "answerQuestions", id: value.id, answers } : undefined;
		}
		case "newChat": return { type: "newChat" };
		case "signIn":
			return typeof value.provider === "string" && /^[a-z][a-z0-9_:-]{0,47}$/.test(value.provider) ? { type: "signIn", provider: value.provider } : undefined;
		case "listSessions": return { type: "listSessions" };
		case "renameSession":
			return typeof value.sessionId === "string" && SESSION_ID.test(value.sessionId) && typeof value.title === "string" && value.title.length <= 500
				? { type: "renameSession", sessionId: value.sessionId, title: value.title } : undefined;
		case "setSessionRemote":
			return typeof value.sessionId === "string" && SESSION_ID.test(value.sessionId) && typeof value.remote === "boolean"
				? { type: "setSessionRemote", sessionId: value.sessionId, remote: value.remote } : undefined;
		case "openSession":
		case "exportSession":
		case "deleteSession":
			return typeof value.sessionId === "string" && SESSION_ID.test(value.sessionId)
				? { type: value.type, sessionId: value.sessionId }
				: undefined;
		case "loadToolResult":
			return typeof value.messageId === "string" && typeof value.callId === "string"
				? { type: "loadToolResult", messageId: value.messageId, callId: value.callId }
				: undefined;
		case "loadPartText":
			return typeof value.messageId === "string" && typeof value.index === "number" && Number.isInteger(value.index) && value.index >= 0
				? { type: "loadPartText", messageId: value.messageId, index: value.index }
				: undefined;
		case "stopCommand":
			return typeof value.callId === "string" && value.callId.length > 0 && value.callId.length <= 512 ? { type: "stopCommand", callId: value.callId } : undefined;
		case "listPlugins": return { type: "listPlugins" };
		case "pluginAction":
			return typeof value.key === "string" && value.key.length <= 300 && typeof value.action === "string" && value.action.length <= 100
				? { type: "pluginAction", key: value.key, action: value.action }
				: undefined;
		case "managePlugin": {
			const change = CHAT_PLUGIN_CHANGES.find(item => item === value.change);
			return change && typeof value.id === "string" && value.id.length > 0 && value.id.length <= 40 ? { type: "managePlugin", id: value.id, change } : undefined;
		}
		case "listMemory": return { type: "listMemory" };
		case "saveMemory": {
			const entry = asMemorySaveInput(value.entry);
			return entry ? { type: "saveMemory", entry } : undefined;
		}
		case "deleteMemory":
			return typeof value.id === "string" && value.id.length > 0 && value.id.length <= MEMORY_ID_MAX_CHARS
				? { type: "deleteMemory", id: value.id }
				: undefined;
		default: return undefined;
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function turnErrorText(error: unknown): string {
	if (error instanceof ToolCallValidationError) {
		const tool = error.toolName ? ` to ${error.toolName}` : "";
		return `The provider rejected the model's call${tool} before it ran (${error.message}), so the turn stopped. Send the message again or rephrase it.`;
	}
	if (error instanceof vscode.CancellationError) {
		// Only Stop cancels the turn's token; a cancellation from anywhere else is the provider ending the turn.
		return "The provider ended the turn before it finished, although Stop was not pressed. Press Retry to continue.";
	}
	return errorMessage(error);
}

const NOTIFICATION_LINE_MAX_CHARS = 120;

/** The system notification text for a finished turn: how it ended, then the first line of its last text. */
export function turnEndNotification(parts: readonly ChatPart[]): string {
	const last = parts.at(-1);
	const summary = last?.kind === "notice" && last.limit
		? "The agent hit a usage limit."
		: last?.kind === "notice" && last.level === "error"
			? "The agent stopped with an error."
			: "The agent finished.";
	const text = parts.findLast(part => part.kind === "text");
	const line = text?.kind === "text" ? text.text.split(/\r?\n/).find(candidate => candidate.trim() !== "")?.trim() : undefined;
	return line ? `${summary}\n${line.slice(0, NOTIFICATION_LINE_MAX_CHARS)}` : summary;
}

/** Longest error a continuation repeats to the model and keeps for its marker. */
const CONTINUATION_ERROR_MAX_CHARS = 1_000;

/** What Retry sends the model: the failed answer stays in the history, so the model continues it instead of starting over. */
export function continuationRequest(error?: string, digest?: string): string {
	const reason = error ? ` with this error:\n${error}\n` : ". ";
	return `The previous answer stopped before it finished${reason}The user pressed Retry: continue the same task from where it stopped. `
		+ "Everything that answer already did is kept, file changes included. Check the current state where needed instead of repeating finished steps."
		+ (digest ? `\n\n${digest}` : "");
}

function emptyChangeSet(): ChatChangeSet {
	return { files: [], sinceTurn: [] };
}

function maxTurn(messages: readonly ChatMessage[]): number {
	let max = 0;
	for (const message of messages) {
		if (message.turn > max) {
			max = message.turn;
		}
	}
	return max;
}

/** Copies a part for the webview and cuts long tool results and thinking down to a preview; keepFull keeps both. */
function viewPart(part: ChatStructuredPart, keepFull?: boolean): ChatStructuredPart;
function viewPart(part: ChatPart, keepFull?: boolean): ChatPart;
function viewPart(part: ChatPart, keepFull?: boolean): ChatPart {
	const view: ChatPart = part.kind === "toolResult" && part.images
		? { ...part, images: part.images.map(image => ({ mimeType: image.mimeType, byteLength: image.byteLength, ...(image.name === undefined ? {} : { name: image.name }) })) }
		: { ...part };
	if (!keepFull && view.kind === "toolResult" && view.text.length > WEBVIEW_TOOL_RESULT_PREVIEW_CHARS) {
		return { ...view, text: view.text.slice(0, WEBVIEW_TOOL_RESULT_PREVIEW_CHARS), preview: true, fullLength: view.text.length };
	}
	if (!keepFull && view.kind === "thinking" && view.text.length > WEBVIEW_THINKING_PREVIEW_CHARS) {
		return { ...view, text: view.text.slice(-WEBVIEW_THINKING_PREVIEW_CHARS), preview: true };
	}
	return view;
}

function viewMessage(message: ChatMessage, keepFull = false): ChatMessage {
	const view: ChatMessage = { ...message, parts: message.parts.map(part => viewPart(part, keepFull)) };
	// The chips under the message name the images; their bytes stay in the host.
	delete view.images;
	delete view.attachmentContext;
	delete view.memoryContext;
	delete view.memoryRevisions;
	return view;
}

function defaultModelId(models: readonly vscode.LanguageModelChatInformation[]): string | undefined {
	return groupModels(models)[0]?.models[0]?.id;
}

/** A viewer outside this window (a phone, a browser, another window): it opens chats marked Remote, one at a time. */
export interface RemoteChatViewer {
	post(message: HostMessage): void;
	/** The open chat went away: it was deleted, or it is no longer shared. */
	closed?(sessionId: string, reason: "deleted" | "unshared"): void;
	/** Another VS Code window that may add tasks here: it opens any chat, shared or not. */
	opensAnyChat?(): boolean;
}

/** One remote viewer's connection to this window's chats. */
export interface RemoteChatConnection extends vscode.Disposable {
	/** The chat this viewer has open. */
	readonly sessionId: string | undefined;
	/** Opens a chat marked Remote and sends its init message; false when there is no such chat. */
	subscribe(sessionId: string): Promise<boolean>;
	unsubscribe(): Promise<void>;
	/** Starts a chat marked Remote and opens it; undefined when the window has no chat to offer. */
	newChat(): Promise<string | undefined>;
	/** Manage only shared chats, without opening them. */
	renameChat(chatId: string, title: string): Promise<{ title: string } | { reason: string }>;
	deleteChat(chatId: string): Promise<{ deleted: true } | { reason: string }>;
	/**
	 * Starts a command on the open chat without waiting for it to finish; false when its shape is wrong or remote
	 * viewers may not send it.
	 */
	handle(message: unknown): Promise<boolean>;
	/**
	 * Starts a chat "⇄ description" marked Remote and delegated, opens it for this viewer and sends the task as its
	 * first message; the chat id, or undefined when Remote is off or the model is unknown.
	 */
	startDelegated?(task: RemoteDelegatedTask): Promise<string | undefined>;
	/**
	 * Adds a task to an existing chat and opens it for this viewer, without switching the window's chat. A busy chat
	 * runs it as a turn of its own once it is free.
	 */
	addTask?(task: RemoteChatTask): Promise<RemoteChatTaskOutcome>;
}

export interface RemoteSubagentHooks {
	callId: string;
	/** The card's current state, sent on every step. */
	onUpdate(run: ChatSubagentRun): void;
	/** The final card, once; the run is then part of the answer. */
	onFinish(run: ChatSubagentRun): void;
	/** What the remote chat waits for from its user (an approval or a question), or undefined when it no longer waits. */
	onWaiting?(waiting: string | undefined): void;
	/** The chat here that runs the subagent; a reload lists its unfinished remote subagents there. */
	sessionId?: string;
	/** The chat runs a task from that window: a new task may go only back there, at this depth. */
	replyTo?: { project: string; machine: string; ref?: string; depth: number };
}

/** A remote subagent as open_subagents shows it. */
export interface RemoteSubagentView {
	id: string;
	modelName: string;
	description: string;
	/** Its task was running when this window lost it; the next subagent call with its id collects the report. */
	pending: boolean;
	/** Its agent asked this chat's agent a question and waits; the next call with its id answers it. */
	question?: boolean;
}

/** Runs a subagent task in another project's window and follows it as a subagent card. */
export interface RemoteSubagentRunner {
	run(request: SubagentRequest, hooks: RemoteSubagentHooks, token: vscode.CancellationToken): Promise<string>;
	/** Stops following an open remote subagent (`remote:…`); its chat stays in the other project. */
	close(subagentId: string): Promise<string>;
	/** The remote subagents a chat kept open or lost mid-task, also after a reload. */
	openFor?(sessionId: string): RemoteSubagentView[];
}

export interface RemoteDelegatedTask {
	description: string;
	prompt: string;
	modelId: string;
	/** `ref` names the sender's window, `<deviceId>/<projectKey>`, when it said its project key. */
	from: { project: string; machine: string; ref?: string };
	/** 1 for a task, 2 for a task handed back to its sender; absent means 1. */
	depth?: number;
	/** The sender's task id: the task folder `.subharness/remote/<taskId>/` is named after it. */
	taskId?: string;
	/** Files that came with the task, saved in its folder (workspace-relative paths). */
	files?: string[];
}

/** A task from another project's agent into an existing chat of this window (since 2.2.3); it runs on that chat's model. */
export interface RemoteChatTask extends Omit<RemoteDelegatedTask, "modelId" | "taskId"> {
	chatId: string;
	/** The sender's task id; Stop there removes a task that still waits by it. */
	taskId: string;
}

export type RemoteChatTaskOutcome = { chatId: string; queued: boolean } | { code: RemoteTaskDeclineCode; reason: string };

/** Something in a chat marked Remote wants the user; RemoteService turns it into a push. */
export interface RemoteChatNotice {
	sessionId: string;
	title: string;
	category: "turn_end" | "approval" | "question" | "limit";
	text: string;
}

/** The first message of a delegated chat: who asks, the task, its files, and the report the sender's agent waits for. */
export function delegatedTaskText(task: Pick<RemoteDelegatedTask, "prompt" | "from" | "taskId" | "files" | "depth">, inChat = false): string {
	const folder = task.taskId ? `.subharness/remote/${task.taskId}` : undefined;
	return [
		inChat
			? `⇄ Task from the agent of project "${task.from.project}" (${task.from.machine}):`
			: `Task from the agent of project "${task.from.project}" on ${task.from.machine}:`,
		"",
		task.prompt,
		"",
		...(task.files?.length ? [`Files sent with the task: ${task.files.join(", ")}.`, ""] : []),
		`${inChat ? "Do it in this chat, with what you know from it." : "Do it in this project."} End with a short report for that agent: what you did, what you found, which files you changed, and what is left open.`,
		"Questions you ask with ask_questions reach that agent first; its user may answer them too.",
		...((task.depth ?? 1) < REMOTE_TASK_MAX_DEPTH
			? [`Work that belongs in that project can go back to it as a task: subagent with project "${task.from.project}" (that task cannot go further).`]
			: ["This task was handed back to this project, so this chat hands no tasks on."]),
		...(folder ? [`To send files back to that agent, put them in ${folder}/out/ (at most 20 files, 10 MiB); it receives them with your report.`] : []),
	].join("\n");
}

/** Kept here for the window's callers; the allowlist itself lives with the chat channel protocol. */
export { REMOTE_VIEWER_COMMANDS };

/** Uploads a viewer may still attach; older ones drop out of its list (the files stay with the pasted files). */
const MAX_REMOTE_UPLOADS = 50;
/** A live chat's init for a remote viewer; it has to cross the relay (about 5 MiB/s) within the viewer's 20 s wait. */
const REMOTE_LIVE_INIT_BYTES = 4 * 1_048_576;
/** "⇄" chats other projects' agents started that a window keeps; older ones are deleted. */
const KEEP_DELEGATED_CHATS = 3;

function chatState(runtime: SessionRuntime | undefined): RemoteChatSummary["state"] {
	return !runtime ? "idle"
		: runtime.approvals.size > 0 ? "approval"
			: runtime.questions.size > 0 ? "question"
				: runtime.running || runtime.preparing || runtime.busy ? "running" : "idle";
}

/** Text of the files named for a subagent's task, at most; the rest it reads itself. */
const TASK_FILES_MAX_CHARS = 80_000;
/** And at most this share of its window, counted with three characters a token. */
const TASK_FILES_WINDOW_SHARE = 0.2;

/** Absolute paths a read_file call names. */
function readPaths(input: unknown): string[] {
	const value = isRecord(input) ? input : {};
	const roots = vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath) ?? [];
	return [value, ...(Array.isArray(value.files) ? value.files.filter(isRecord) : [])].flatMap(item => {
		try {
			return typeof item.filePath === "string" ? [resolveToolPath(item.filePath, roots)] : [];
		} catch {
			return [];
		}
	});
}

function checkFeedback(failures: string, others: boolean): string {
	return [
		"The host ran the project's checks after your last edit, and they failed:", failures,
		"Repair what your changes broke, then give your complete final report again. "
			+ "Leave errors that have nothing to do with your changes, and name them in the report."
			+ (others ? " Other agents work in this project now, so errors in files you did not touch may be theirs." : ""),
	].join("\n\n");
}

interface RemoteClient {
	viewer: RemoteChatViewer;
	sessionId?: string;
	/** Command types already refused for this client; an old web client keeps sending drafts, say it once. */
	refused?: Set<string>;
	/** Files this viewer uploaded with pasteFiles, by uri: the only attachments its send may carry. */
	uploads?: Map<string, ChatAttachment>;
}

/** Where a command came from: the window's webviews share the window's open chat, a remote viewer has its own. */
type ChatSource = { kind: "local"; webview: vscode.Webview } | { kind: "remote"; client: RemoteClient };

export class ChatController implements ChatWebviewBridge, vscode.Disposable {
	private readonly _deps: ChatControllerDeps;
	private readonly _attachments = new Map<vscode.Webview, vscode.Disposable>();
	private readonly _remoteClients = new Set<RemoteClient>();
	private readonly _remoteChatsChanged = new vscode.EventEmitter<void>();
	private readonly _remotePreviews = new RemotePreviewCache(() => this._remoteChatsChanged.fire());
	/** Fires when the shared chats or their titles, previews or states may have changed; remote presence follows it. */
	readonly onDidChangeRemoteChats = this._remoteChatsChanged.event;
	private readonly _remoteNotices = new vscode.EventEmitter<RemoteChatNotice>();
	/** A chat marked Remote finished a turn, hit a limit or waits for an approval or an answer. */
	readonly onRemoteNotice = this._remoteNotices.event;
	private readonly _remoteSubscription: vscode.Disposable | undefined;
	private readonly _pluginSubscriptions: ReadonlyArray<{ dispose(): void }>;
	private readonly _liveCommandSubscription: { dispose(): void } | undefined;
	/** Answers being written now, by chat: a start that finds some left over offers to continue them. */
	private readonly _runningAnswers = new Map<string, string>();
	private readonly _modelChangeSubscription: vscode.Disposable;
	private _models: vscode.LanguageModelChatInformation[] = [];
	private _modelsLoaded = false;
	private _modelsTask: Promise<void> | undefined;
	private _modelCacheTimer: NodeJS.Timeout | undefined;
	private _selectedModelId: string | undefined;
	private readonly _runtimes = new Map<string, SessionRuntime>();
	private _activeId: string | undefined;
	/** Chats whose next request is a memory review the user asked for. */
	private readonly _memoryReviews = new Set<string>();
	/** The due clean-up of the shared memory while it runs; one at a time. */
	private _memoryReviewRun: vscode.CancellationTokenSource | undefined;
	private _sessionTask: Promise<void> | undefined;
	private _sessionLoaded = false;
	private _sessionSwitch: Promise<void> = Promise.resolve();
	private _disposed = false;
	private readonly _quotaSubscription: vscode.Disposable | undefined;
	private _quotaTimer: ReturnType<typeof setTimeout> | undefined;
	private _quotaRefreshedAt = 0;
	private readonly _memorySubscription: vscode.Disposable | undefined;
	private readonly _accountSubscription: vscode.Disposable | undefined;
	private readonly _contextSettingsSubscription: vscode.Disposable | undefined;
	private readonly _alwaysAllowSubscription: vscode.Disposable | undefined;
	private _memoryTimer: ReturnType<typeof setTimeout> | undefined;
	private _lastQuota: string | undefined;
	private _lastActivity: string | undefined;
	/** Read once; changed synchronously so a chat switch right after a save sees the draft. */
	private _draftCache: Map<string, StoredDraft> | undefined;
	/** Auto-continue timers per chat id. */
	private readonly _autoTimers = new Map<string, { dispose(): void }>();

	/** Answers the last session of this window left unfinished; read before a new one can replace them. */
	private _answersLeft: unknown;

	constructor(deps: ChatControllerDeps) {
		this._deps = deps;
		this._answersLeft = deps.state.get(RUNNING_ANSWERS_KEY);
		const known = deps.globalState?.get<vscode.LanguageModelChatInformation[]>(MODEL_CACHE_KEY);
		this._models = Array.isArray(known) ? known.filter(model => typeof model?.id === "string" && typeof model.name === "string") : [];
		this._modelChangeSubscription = deps.onDidChangeModels(() => { void this._onModelsChanged(); });
		this._quotaSubscription = deps.quota?.onDidChange?.(() => this._scheduleQuotaBroadcast());
		this._memorySubscription = deps.memoryStore?.onDidChange?.(() => this._scheduleMemoryBroadcast());
		this._accountSubscription = deps.accounts?.onDidChange?.(() => {
			if (this._modelsLoaded) {
				this._broadcastModels();
			}
		});
		this._contextSettingsSubscription = deps.contextSettings?.onDidChange?.(() => this._broadcastContextSettings());
		// Settings edited by hand or in another window reach the Tools list and settle cards that no longer need asking.
		this._alwaysAllowSubscription = deps.alwaysAllow?.onDidChange?.(() => this._onAlwaysAllowChanged());
		this._remoteSubscription = deps.remote?.onDidChange?.(() => this._broadcast({ type: "remoteAvailability", enabled: this._remoteEnabled() }));
		const plugins = deps.plugins;
		this._pluginSubscriptions = plugins ? [
			plugins.onDidChange(() => {
				const message = this._pluginsMessage(plugins);
				this._broadcast(message);
				this._postPluginViewers(() => message);
			}),
			plugins.onDidChangeViews(() => {
				this._broadcast({ type: "pluginViews", views: plugins.views(this._activeId) });
				this._postPluginViewers(sessionId => ({ type: "pluginViews", views: plugins.views(sessionId) }));
			}),
			plugins.onData(({ chatId, key, data }) => {
				if (chatId === undefined || chatId === this._activeId) {
					this._broadcast({ type: "pluginData", key, data });
				}
				this._postPluginViewers(sessionId => chatId === undefined || chatId === sessionId ? { type: "pluginData", key, data } : undefined);
			}),
		] : [];
		this._liveCommandSubscription = deps.liveCommands?.onChange(({ chatId, command }) => {
			if (chatId === this._activeId) {
				this._broadcast({ type: "liveCommand", command });
			}
			this._postPluginViewers(sessionId => sessionId === chatId ? { type: "liveCommand", command } : undefined);
		});
		// Continuations that were pending when VS Code closed come back without the chat view being opened.
		void this._restoreAutoContinue().catch(error => {
			this._log("chat.auto_continue.restore_failed", { message: errorMessage(error) });
		});
	}

	attach(webview: vscode.Webview): vscode.Disposable {
		if (this._disposed) {
			return new vscode.Disposable(() => undefined);
		}
		this._attachments.get(webview)?.dispose();
		const subscription = webview.onDidReceiveMessage((message: unknown) => {
			const parsed = parseWebviewMessage(message);
			if (!parsed) {
				return;
			}
			void this._handle({ kind: "local", webview }, parsed).catch(error => {
				this._log("chat.webview_handler_failed", { type: parsed.type, message: errorMessage(error) });
			});
		});
		const attachment = new vscode.Disposable(() => {
			subscription.dispose();
			this._attachments.delete(webview);
		});
		this._attachments.set(webview, attachment);
		return attachment;
	}

	/** Has the agent clean up the shared memory in a chat of its own; false when its memory tools are turned off. */
	async reviewMemory(): Promise<boolean> {
		if (!this._canReviewMemory()) {
			return false;
		}
		await this.newChat();
		const runtime = this._active();
		if (runtime) {
			this._memoryReviews.add(runtime.meta.id);
			void this._send(runtime, MEMORY_REVIEW_TEXT).catch(error => this._log("chat.memory.review_failed", { message: errorMessage(error) }));
		}
		return true;
	}

	private _pluginsMessage(plugins: ChatPluginSource): Extract<HostMessage, { type: "plugins" }> {
		const theme = plugins.theme?.();
		return { type: "plugins", plugins: plugins.list(), ...(theme ? { theme } : {}) };
	}

	/** Phones and browsers draw plugins and running commands in the chat they have open; a window that follows its task there does not. */
	private _postPluginViewers(message: (sessionId: string) => HostMessage | undefined): void {
		for (const client of this._remoteClients) {
			const told = client.sessionId === undefined || client.viewer.opensAnyChat ? undefined : message(client.sessionId);
			if (told) {
				this._postRemote(client, told);
			}
		}
	}

	/** Has the agent repair a plugin in a chat of its own; false when it is not installed. */
	async repairPlugin(id: string): Promise<boolean> {
		const request = await this._deps.plugins?.repairRequest(id);
		if (!request) {
			return false;
		}
		await this.newChat();
		const runtime = this._active();
		if (runtime) {
			void this._send(runtime, request).catch(error => this._log("chat.plugins.repair_failed", { message: errorMessage(error) }));
		}
		return true;
	}

	newChat(): Promise<void> {
		return this._switchSession(async () => {
			const previous = this._active();
			await this._ensureModels();
			const runtime = await this._runtime(await this._deps.store.create(this._selectedModelId));
			if (runtime.running) {
				this._flushDelta(runtime.running);
			}
			await this._activate(runtime);
			this._broadcast(this._initMessage());
			this._broadcastActivity();
			if (previous && previous.meta.id !== runtime.meta.id) {
				await this._leave(previous);
			}
		});
	}

	showSessions(): void {
		this._broadcast({ type: "showSessions" });
	}

	/** Adds attachments from an editor or explorer command; they go with the next message. */
	addAttachments(attachments: ChatAttachment[]): void {
		if (attachments.length === 0) {
			return;
		}
		this._broadcast({ type: "attachmentsAdded", attachments });
	}

	openSession(sessionId: string): Promise<void> {
		return this._switchSession(() => this._openSession(sessionId));
	}

	deleteSession(sessionId: string): Promise<void> {
		return this._switchSession(() => this._deleteSession(sessionId));
	}

	/**
	 * Connects a remote viewer. It sees only chats marked Remote, sends only REMOTE_VIEWER_COMMANDS, and opening a
	 * chat there never changes the chat shown in this window.
	 */
	connectRemote(viewer: RemoteChatViewer): RemoteChatConnection {
		const client: RemoteClient = { viewer };
		let disposed = false;
		this._remoteClients.add(client);
		const remoteOff = (): boolean => disposed || this._disposed || !this._remoteEnabled();
		const off = { reason: "Remote access is off in this window." };
		const notShared = { reason: "This chat is not shared, or it was deleted." };
		const open = (sessionId: string | undefined): Promise<boolean> => this._switchSession(async () => {
			if (disposed || this._disposed) {
				return false;
			}
			const previous = client.sessionId;
			client.sessionId = undefined;
			if (sessionId !== undefined) {
				await this._ensureModels();
				const meta = await this._deps.store.get(sessionId).catch(() => undefined);
				if (meta?.remote || (meta && client.viewer.opensAnyChat?.() === true)) {
					const runtime = await this._runtime(meta);
					if (runtime.running) {
						this._flushDelta(runtime.running);
					}
					client.sessionId = runtime.meta.id;
					this._postRemote(client, this._liveRemoteInit(runtime, !client.viewer.opensAnyChat));
				}
			}
			if (previous && previous !== client.sessionId) {
				await this._release(previous);
			}
			this._log("remote.chat.open", { opened: client.sessionId !== undefined, requested: sessionId !== undefined });
			return client.sessionId !== undefined;
		});
		return {
			get sessionId() {
				return client.sessionId;
			},
			subscribe: sessionId => open(sessionId),
			unsubscribe: async () => {
				await open(undefined);
			},
			newChat: async () => {
				if (disposed || this._disposed || !this._remoteEnabled()) {
					return undefined;
				}
				await this._ensureModels();
				const created = await this._deps.store.create(this._selectedModelId);
				const shared = await this._deps.store.updateMeta(created.id, { remote: true });
				this._remoteChatsChanged.fire();
				return shared && await open(shared.id) ? shared.id : undefined;
			},
			renameChat: (chatId, title) => this._switchSession(async () => {
				if (remoteOff()) { return off; }
				const meta = await this._deps.store.get(chatId).catch(() => undefined);
				if (remoteOff()) { return off; }
				if (meta?.remote !== true) { return notShared; }
				await this._renameSession(chatId, title);
				const renamed = await this._deps.store.get(chatId).catch(() => undefined);
				if (remoteOff()) { return off; }
				if (renamed?.remote !== true) { return notShared; }
				this._log("remote.chat.renamed", {});
				return { title: renamed.title };
			}),
			deleteChat: chatId => this._switchSession(async () => {
				if (remoteOff()) { return off; }
				const meta = await this._deps.store.get(chatId).catch(() => undefined);
				if (remoteOff()) { return off; }
				if (meta?.remote !== true) { return notShared; }
				await this._deleteSession(chatId, false);
				this._log("remote.chat.deleted", {});
				return { deleted: true as const };
			}),
			startDelegated: async task => {
				if (disposed || this._disposed || !this._remoteEnabled()) {
					return undefined;
				}
				await this._ensureModels();
				if (!this._models.some(model => model.id === task.modelId)) {
					this._log("remote.task.unknown_model", {});
					return undefined;
				}
				const created = await this._deps.store.create(task.modelId);
				const shared = await this._deps.store.updateMeta(created.id, {
					remote: true, modelId: task.modelId, title: `⇄ ${oneLine(task.description, 80)}`, customTitle: true,
					delegatedFrom: { ...task.from, depth: task.depth ?? 1 },
				});
				this._remoteChatsChanged.fire();
				if (!shared || !await open(shared.id)) {
					return undefined;
				}
				this._log("remote.task.started", { promptChars: task.prompt.length });
				const sent = await this._handleRemote(client, { type: "send", text: delegatedTaskText(task) });
				void this.pruneDelegatedChats().catch(error => this._log("chat.delegated.prune_failed", { message: errorMessage(error) }));
				return sent ? shared.id : undefined;
			},
			addTask: async task => {
				if (disposed || this._disposed || !this._remoteEnabled()) {
					return { code: "tasks_off", reason: "Remote is off in that window." };
				}
				const meta = await this._deps.store.get(task.chatId).catch(() => undefined);
				if (meta?.delegatedFrom) {
					return { code: "chat_delegated", reason: `Chat "${meta.title}" runs a task from project "${meta.delegatedFrom.project}"; it takes no tasks from other projects.` };
				}
				const runtime = meta && await open(meta.id) ? this._runtimes.get(meta.id) : undefined;
				if (!runtime) {
					return { code: "chat_not_found", reason: "That chat is not in that window any more." };
				}
				const queued = runtime.busy || runtime.running !== undefined || runtime.preparing !== undefined || runtime.queued.length > 0 || runtime.tasks.length > 0;
				if (queued) {
					runtime.tasks.push(task);
				} else {
					void this._runTask(runtime, task).catch(error => this._log("remote.task.run_failed", { message: errorMessage(error) }));
				}
				this._log("remote.task.added", { queued, promptChars: task.prompt.length });
				return { chatId: runtime.meta.id, queued };
			},
			handle: message => {
				const parsed = parseWebviewMessage(message);
				if (!parsed) {
					this._log("remote.chat.refused", { type: "malformed" });
					return Promise.resolve(false);
				}
				return this._handleRemote(client, parsed);
			},
			dispose: () => {
				if (disposed) {
					return;
				}
				disposed = true;
				this._remoteClients.delete(client);
				const previous = client.sessionId;
				client.sessionId = undefined;
				if (previous && !this._disposed) {
					void this._switchSession(() => this._release(previous)).catch(error => {
						this._log("remote.chat.release_failed", { message: errorMessage(error) });
					});
				}
			},
		};
	}

	/** Chats marked Remote with their current state, newest first, for the presence descriptor. */
	async remoteChats(): Promise<RemoteChatSummary[]> {
		const listed = await this._deps.store.list();
		return Promise.all(listed.filter(meta => meta.remote).map(async meta => {
			const preview = await this._remotePreviews.read(meta.id, async () => {
				const runtime = this._runtimes.get(meta.id);
				if (runtime) {
					return buildRemotePreview(runtime.messages, runtime.running?.message.id);
				}
				const loaded = await this._deps.store.loadSession(meta.id);
				return buildRemotePreview(loaded.messages, loaded.interruptedMessageId);
			});
			const runtime = this._runtimes.get(meta.id);
			const title = runtime?.meta.title ?? meta.title;
			return {
				id: meta.id, title: meta.delegatedFrom && !title.startsWith("⇄ ") ? `⇄ ${title}` : title,
				state: chatState(runtime), updatedAt: Math.max(runtime?.meta.updatedAt ?? 0, meta.updatedAt),
				...(preview ? { preview } : {}), ...(meta.delegatedFrom ? { task: { from: meta.delegatedFrom.project.slice(0, 200) } } : {}),
			};
		}));
	}

	/** Updates only at message boundaries; the cache coalesces rapid changes. */
	private _recordRemotePreview(runtime: SessionRuntime): void {
		if (runtime.meta.remote) {
			this._remotePreviews.update(runtime.meta.id, buildRemotePreview(runtime.messages, runtime.running?.message.id));
		}
	}

	/** The newest chats, shared or not, for another VS Code window of the account that adds a task to one. */
	async taskChats(limit: number): Promise<RemoteTaskChat[]> {
		await this._ensureModels();
		return (await this._deps.store.list()).slice(0, limit).map(meta => this._taskChat(meta));
	}

	/** One chat as taskChats lists it; undefined when there is no such chat. */
	async taskChat(chatId: string): Promise<RemoteTaskChat | undefined> {
		const meta = await this._deps.store.get(chatId).catch(() => undefined);
		return meta ? this._taskChat(meta) : undefined;
	}

	private _taskChat(meta: ChatSessionMeta): RemoteTaskChat {
		const runtime = this._runtimes.get(meta.id);
		const modelId = runtime?.meta.modelId ?? meta.modelId;
		const model = modelId === undefined ? undefined : this._models.find(candidate => candidate.id === modelId)?.name ?? modelId;
		return {
			id: meta.id, title: runtime?.meta.title ?? meta.title, state: chatState(runtime), updatedAt: runtime?.meta.updatedAt ?? meta.updatedAt,
			...(model ? { model } : {}), shared: meta.remote === true, delegated: meta.delegatedFrom !== undefined,
		};
	}

	/**
	 * The init message of a chat marked Remote as a remote viewer would get it, for the offline snapshot; undefined
	 * when the chat is not shared. A chat no view has open is loaded only for this and let go again unchanged.
	 */
	remoteSnapshot(sessionId: string): Promise<HostMessage | undefined> {
		return this._switchSession(async () => {
			if (this._disposed) {
				return undefined;
			}
			const meta = await this._deps.store.get(sessionId);
			if (!meta?.remote) {
				return undefined;
			}
			await this._ensureModels();
			const loaded = this._runtimes.get(sessionId);
			const runtime = loaded ?? await this._runtime(meta);
			const message = this._initMessage(runtime, true, false);
			if (!loaded && sessionId !== this._activeId && !this._watchedRemotely(sessionId) && !runtime.running && !runtime.preparing) {
				this._runtimes.delete(sessionId);
			}
			return message;
		});
	}

	/** Switches run one at a time so quick clicks in the history cannot interleave. */
	private _switchSession<T>(task: () => Promise<T>): Promise<T> {
		const result = this._sessionSwitch.then(task, task);
		this._sessionSwitch = result.then(() => undefined, () => undefined);
		return result;
	}

	private async _handleRemote(client: RemoteClient, message: WebviewMessage): Promise<boolean> {
		// Every allowed command acts on the open chat, so a viewer without one has nothing to command.
		const refused = !this._remoteClients.has(client) || this._disposed || !REMOTE_VIEWER_COMMANDS.has(message.type)
			|| client.sessionId === undefined || ("sessionId" in message && message.sessionId !== client.sessionId)
			// The log opens in this window's editor.
			|| (message.type === "managePlugin" && message.change === "log")
			|| (message.type === "pluginAction" && !this._deps.plugins?.views(client.sessionId).some(view => view.key === message.key));
		if (refused) {
			const seen = client.refused ?? (client.refused = new Set());
			if (!seen.has(message.type)) {
				seen.add(message.type);
				this._log("remote.chat.refused", { type: message.type });
			}
			return false;
		}
		this._log("remote.chat.command", { type: message.type });
		// Runs like a command from the window's webview: a turn takes as long as it takes, and the viewer's next
		// command (an approval, Stop) must not wait behind it.
		void this._handle({ kind: "remote", client }, this._remoteSafe(client, message)).catch(error => {
			this._log("remote.chat.handler_failed", { type: message.type, message: errorMessage(error) });
		});
		return true;
	}

	/**
	 * What a remote command may carry. Always allow is granted only at the desktop. An attachment names a file on
	 * this machine, which a viewer elsewhere has no business choosing: it keeps only the files it uploaded itself
	 * and, in an edit, the ones the message already had.
	 */
	private _remoteSafe(client: RemoteClient, message: WebviewMessage): WebviewMessage {
		switch (message.type) {
			case "approve":
				return { ...message, always: false };
			case "send": {
				const { attachments: given, ...rest } = message;
				const attachments = this._remoteAttachments(client, given);
				return attachments.length > 0 ? { ...rest, attachments } : rest;
			}
			case "editMessage": {
				const { attachments: given, ...rest } = message;
				if (given === undefined) {
					return rest;
				}
				const runtime = client.sessionId ? this._runtimes.get(client.sessionId) : undefined;
				const had = runtime?.messages.find(item => item.id === message.messageId)?.attachments ?? [];
				return { ...rest, attachments: this._remoteAttachments(client, given, had) };
			}
			default:
				return message;
		}
	}

	/** The window's own copies of the attachments a viewer names, matched by uri; any other is dropped. */
	private _remoteAttachments(client: RemoteClient, given: readonly ChatAttachment[] | undefined, had: readonly ChatAttachment[] = []): ChatAttachment[] {
		const known = new Map<string, ChatAttachment>(had.map(attachment => [attachment.uri, attachment]));
		for (const [uri, attachment] of client.uploads ?? []) {
			known.set(uri, attachment);
		}
		const kept = (given ?? []).flatMap(attachment => known.get(attachment.uri) ?? []);
		if (kept.length < (given?.length ?? 0)) {
			this._log("remote.chat.attachments_dropped", { dropped: (given?.length ?? 0) - kept.length });
		}
		return kept;
	}

	private _rememberUploads(client: RemoteClient, attachments: readonly ChatAttachment[]): void {
		const uploads = client.uploads ?? (client.uploads = new Map());
		for (const attachment of attachments) {
			uploads.delete(attachment.uri);
			uploads.set(attachment.uri, attachment);
		}
		for (const uri of [...uploads.keys()].slice(0, Math.max(0, uploads.size - MAX_REMOTE_UPLOADS))) {
			uploads.delete(uri);
		}
	}

	private _watchedRemotely(sessionId: string): boolean {
		for (const client of this._remoteClients) {
			if (client.sessionId === sessionId) {
				return true;
			}
		}
		return false;
	}

	/** Lets go of a chat no view shows any more, as the window does when it leaves a chat. */
	private async _release(sessionId: string): Promise<void> {
		const runtime = this._runtimes.get(sessionId);
		if (runtime) {
			await this._leave(runtime);
		}
	}

	/** Remote viewers of a chat that was deleted or is no longer shared lose it. */
	private _closeRemoteViewers(sessionId: string, reason: "deleted" | "unshared"): void {
		for (const client of this._remoteClients) {
			// Another window following a task there may keep a chat that is no longer shared with phones.
			if (client.sessionId !== sessionId || (reason === "unshared" && client.viewer.opensAnyChat?.() === true)) {
				continue;
			}
			client.sessionId = undefined;
			try {
				client.viewer.closed?.(sessionId, reason);
			} catch (error) {
				this._log("remote.chat.close_failed", { message: errorMessage(error) });
			}
		}
	}

	private async _setSessionRemote(sessionId: string, remote: boolean): Promise<void> {
		if (remote && !this._remoteEnabled()) {
			return;
		}
		const meta = await this._deps.store.updateMeta(sessionId, { remote });
		if (!meta) {
			return;
		}
		const runtime = this._runtimes.get(sessionId);
		if (runtime) {
			runtime.meta = meta;
			this._emit(runtime, { type: "session", session: meta });
		}
		this._log("remote.chat.shared", { shared: remote });
		if (!remote) {
			this._remotePreviews.remove(sessionId);
			this._closeRemoteViewers(sessionId, "unshared");
			if (runtime && sessionId !== this._activeId) {
				await this._leave(runtime);
			}
		}
		this._broadcast(await this._sessionsMessage());
		this._remoteChatsChanged.fire();
	}

	private _remoteEnabled(): boolean {
		try {
			return this._deps.remote?.enabled() ?? false;
		} catch {
			return false;
		}
	}

	private _postRemote(client: RemoteClient, message: HostMessage): void {
		try {
			client.viewer.post(message);
		} catch (error) {
			this._log("remote.chat.post_failed", { message: errorMessage(error) });
		}
	}

	/** Answers the view a command came from. */
	private _reply(source: ChatSource, message: HostMessage): void {
		if (source.kind === "local") {
			this._post(source.webview, message);
		} else {
			this._postRemote(source.client, message);
		}
	}

	private async _openSession(sessionId: string): Promise<void> {
		await this._ensureModels();
		await this._ensureSession();
		if (this._activeId === sessionId) {
			return;
		}
		const target = await this._deps.store.get(sessionId);
		if (!target) {
			this._broadcast(await this._sessionsMessage());
			return;
		}
		const previous = this._active();
		const runtime = await this._runtime(target);
		if (runtime.running) {
			this._flushDelta(runtime.running);
		}
		await this._activate(runtime);
		this._broadcast(this._initMessage());
		this._broadcastActivity();
		if (previous && previous.meta.id !== runtime.meta.id) {
			await this._leave(previous);
		}
	}

	/** A chosen title stays through new messages and edits; an empty one brings the automatic title back. */
	private async _renameSession(sessionId: string, title: string): Promise<void> {
		if (!await this._deps.store.get(sessionId)) {
			return;
		}
		const normalized = title.replace(/\s+/g, " ").trim().slice(0, 120);
		let automatic: string | undefined;
		if (!normalized) {
			const first = (await this._deps.store.load(sessionId)).find(message => message.role === "user" && !message.continuation);
			automatic = (first ? titleFromParts(first.parts) : undefined) ?? DEFAULT_CHAT_TITLE;
		}
		const meta = await this._deps.store.updateMeta(sessionId, { title: normalized || automatic, customTitle: normalized.length > 0 });
		if (!meta) {
			return;
		}
		const runtime = this._runtimes.get(sessionId);
		if (runtime) {
			runtime.meta = meta;
			this._emit(runtime, { type: "session", session: meta });
		}
		this._broadcast(await this._sessionsMessage());
		if (meta.remote) {
			this._remoteChatsChanged.fire();
		}
	}

	private async _exportSession(sessionId: string): Promise<void> {
		try {
			const meta = await this._deps.store.get(sessionId);
			if (!meta) {
				return;
			}
			const messages = await this._deps.store.load(sessionId);
			await this._deps.saveExport?.(chatExportFileName(meta.title), renderChatMarkdown(meta, messages));
		} catch (error) {
			this._log("chat.export.failed", { message: errorMessage(error) });
		}
	}

	/**
	 * Deletes the "⇄" chats other projects' agents started here beyond the newest KEEP_DELEGATED_CHATS by last
	 * activity, so tasks do not pile up in the history. A chat that is open, followed, working or waiting stays.
	 */
	pruneDelegatedChats(): Promise<number> {
		return this._switchSession(async () => {
			if (this._disposed) {
				return 0;
			}
			const delegated = (await this._deps.store.list()).filter(meta => meta.delegatedFrom);
			let removed = 0;
			for (const meta of delegated.slice(KEEP_DELEGATED_CHATS)) {
				if (this._disposed || !this._mayPrune(meta.id)) {
					continue;
				}
				await this._deleteSession(meta.id, false);
				removed++;
			}
			if (removed > 0) {
				this._log("chat.delegated.pruned", { removed, delegated: delegated.length });
			}
			return removed;
		});
	}

	private _mayPrune(sessionId: string): boolean {
		if (sessionId === (this._activeId ?? this._deps.state.get<string>(ACTIVE_SESSION_KEY)) || this._watchedRemotely(sessionId)) {
			return false;
		}
		const runtime = this._runtimes.get(sessionId);
		return !runtime || (!runtime.running && !runtime.busy && !runtime.preparing && runtime.approvals.size === 0
			&& runtime.questions.size === 0 && runtime.queued.length === 0 && runtime.tasks.length === 0);
	}

	private async _deleteSession(sessionId: string, ask = true): Promise<void> {
		await this._ensureSession();
		const meta = await this._deps.store.get(sessionId);
		if (!meta) {
			this._broadcast(await this._sessionsMessage());
			return;
		}
		const confirmed = ask && this._deps.confirm
			? await this._deps.confirm(`Delete the chat "${meta.title}"? Files the agent changed stay as they are.`, "Delete")
			: true;
		if (!confirmed) {
			return;
		}
		const active = this._activeId === sessionId;
		const runtime = this._runtimes.get(sessionId);
		if (runtime) {
			runtime.preparing?.cancel();
			runtime.running?.cts.cancel();
			for (const approval of [...runtime.approvals.values()]) {
				approval.settle(false);
			}
			for (const question of [...runtime.questions.values()]) {
				question.settle(undefined);
			}
			await runtime.completion.catch(() => undefined);
			this._runtimes.delete(sessionId);
		}
		await this._deps.store.delete(sessionId);
		this._remotePreviews.remove(sessionId);
		this._clearAutoTimer(sessionId);
		this._closeTerminals(`chat:${sessionId}`);
		this._closeRemoteViewers(sessionId, "deleted");
		if (meta.remote) {
			this._remoteChatsChanged.fire();
		}
		for (const subagentId of runtime?.subagents.keys() ?? []) {
			this._closeTerminals(this._subagentOwner(sessionId, subagentId));
		}
		await this._clearDraft(sessionId);
		try {
			await this._deps.changes?.forgetSession?.(sessionId);
		} catch (error) {
			this._log("chat.session.cleanup_failed", { message: errorMessage(error) });
		}
		await this._abandon(sessionId);
		if (active) {
			await this._ensureModels();
			const next = (await this._deps.store.list()).find(candidate => candidate.messageCount > 0);
			const opened = await this._runtime(next ?? await this._deps.store.create(this._selectedModelId));
			if (opened.running) {
				this._flushDelta(opened.running);
			}
			await this._activate(opened);
			this._broadcast(this._initMessage());
		}
		this._broadcast(await this._sessionsMessage());
		this._broadcastActivity();
	}

	private async _sessionsMessage(): Promise<HostMessage> {
		const listed = await this._deps.store.list();
		const drafts = this._drafts();
		const sessions = listed.filter(meta => meta.messageCount > 0 || meta.id === this._activeId || drafts.has(meta.id));
		// Drafts of chats that no longer exist would only take up the limit.
		const known = new Set(listed.map(meta => meta.id));
		const stale = [...drafts.keys()].filter(id => !known.has(id) && !this._runtimes.has(id));
		if (stale.length > 0) {
			for (const id of stale) {
				drafts.delete(id);
			}
			await this._persistDrafts();
		}
		return { type: "sessions", sessions, activeId: this._activeId ?? "" };
	}

	private _drafts(): Map<string, StoredDraft> {
		this._draftCache ??= readDrafts(this._deps.state.get<unknown>(DRAFTS_KEY));
		return this._draftCache;
	}

	private _draft(sessionId: string): ChatDraft | undefined {
		const draft = this._drafts().get(sessionId);
		return draft ? { text: draft.text, attachments: [...draft.attachments] } : undefined;
	}

	private async _persistDrafts(): Promise<void> {
		const drafts = this._drafts();
		try {
			await this._deps.state.update(DRAFTS_KEY, drafts.size > 0 ? Object.fromEntries(drafts) : undefined);
		} catch (error) {
			this._log("chat.draft.persist_failed", { message: errorMessage(error) });
		}
	}

	/** Returns unsent content to the shown composer or merges it into the stored draft. */
	private async _returnToDraft(runtime: SessionRuntime, text: string, attachments: readonly ChatAttachment[]): Promise<void> {
		const id = runtime.meta.id;
		if (id === this._activeId || this._watchedRemotely(id)) {
			this._emit(runtime, { type: "restoreDraft", text, attachments: [...attachments] });
			return;
		}
		const draft = this._draft(id);
		const mergedText = [draft?.text, text].filter(part => part).join("\n\n");
		const mergedAttachments = [...new Map([...(draft?.attachments ?? []), ...attachments].map(attachment => [attachment.id, attachment])).values()];
		await this._saveDraft(undefined, id, mergedText, mergedAttachments);
	}

	/** Keeps a chat's unsent composer content; other views of the shown chat take it over. */
	private async _saveDraft(sender: vscode.Webview | undefined, sessionId: string, text: string, attachments: ChatAttachment[]): Promise<void> {
		// A late save of a chat that was deleted meanwhile must not bring its draft back.
		if (!this._runtimes.has(sessionId)) {
			return;
		}
		const drafts = this._drafts();
		const empty = !text.trim() && attachments.length === 0;
		if (empty && !drafts.has(sessionId)) {
			return;
		}
		if (empty) {
			drafts.delete(sessionId);
		} else {
			drafts.delete(sessionId);
			drafts.set(sessionId, { text: text.slice(0, DRAFT_MAX_CHARS), attachments: attachments.slice(0, SEND_ATTACHMENT_LIMIT), updatedAt: Date.now() });
			const oldest = [...drafts.entries()].sort(([, left], [, right]) => left.updatedAt - right.updatedAt);
			for (const [id] of oldest.slice(0, Math.max(0, drafts.size - DRAFT_LIMIT))) {
				drafts.delete(id);
			}
		}
		if (sessionId === this._activeId) {
			const draft: ChatDraft = { text: empty ? "" : text, attachments: empty ? [] : attachments };
			for (const webview of this._attachments.keys()) {
				if (webview !== sender) {
					this._post(webview, { type: "draft", sessionId, draft });
				}
			}
		}
		await this._persistDrafts();
	}

	private async _clearDraft(sessionId: string): Promise<void> {
		if (this._drafts().delete(sessionId)) {
			await this._persistDrafts();
		}
	}

	/** A chat that still works stays in memory; an idle untouched one would only clutter the history. */
	private async _leave(runtime: SessionRuntime): Promise<void> {
		if (runtime.running || runtime.busy || runtime.approvals.size > 0 || runtime.questions.size > 0 || runtime.queued.length > 0 || runtime.tasks.length > 0) {
			return;
		}
		// The end of a command it left running would reach nobody.
		if (runtime.commands.size > 0) {
			return;
		}
		// Another view still shows it: the window, or a remote viewer.
		if (runtime.meta.id === this._activeId || this._watchedRemotely(runtime.meta.id)) {
			return;
		}
		const sessionId = runtime.meta.id;
		await this._abandon(sessionId);
		try {
			const meta = await this._deps.store.get(sessionId);
			// An untouched chat goes; one with unsent text stays in the history.
			if (meta && meta.messageCount === 0 && !this._drafts().has(sessionId)) {
				await this._deps.store.delete(sessionId);
				await this._deps.changes?.forgetSession?.(sessionId);
			}
		} catch (error) {
			this._log("chat.session.cleanup_failed", { message: errorMessage(error) });
		}
		this._runtimes.delete(sessionId);
	}

	private async _abandon(sessionId: string): Promise<void> {
		try {
			await this._deps.abandonConversation?.(sessionId);
		} catch (error) {
			this._log("chat.abandon_failed", { message: errorMessage(error) });
		}
	}

	dispose(): void {
		if (this._disposed) {
			return;
		}
		this._disposed = true;
		this._memoryReviewRun?.cancel();
		for (const timer of this._autoTimers.values()) {
			timer.dispose();
		}
		this._autoTimers.clear();
		for (const runtime of this._runtimes.values()) {
			runtime.preparing?.cancel();
			runtime.preparing = undefined;
			for (const approval of [...runtime.approvals.values()]) {
				approval.settle(false);
			}
			for (const question of [...runtime.questions.values()]) {
				question.settle(undefined);
			}
			const running = runtime.running;
			running?.cts.cancel();
			if (running?.timer) {
				clearTimeout(running.timer);
				running.timer = undefined;
			}
			runtime.running = undefined;
			runtime.queued = [];
		}
		this._modelChangeSubscription.dispose();
		this._remoteSubscription?.dispose();
		this._pluginSubscriptions.forEach(subscription => { subscription.dispose(); });
		this._liveCommandSubscription?.dispose();
		this._remoteClients.clear();
		this._remotePreviews.dispose();
		this._remoteChatsChanged.dispose();
		this._remoteNotices.dispose();
		clearTimeout(this._modelCacheTimer);
		this._quotaSubscription?.dispose();
		this._accountSubscription?.dispose();
		this._contextSettingsSubscription?.dispose();
		this._alwaysAllowSubscription?.dispose();
		if (this._quotaTimer) {
			clearTimeout(this._quotaTimer);
			this._quotaTimer = undefined;
		}
		this._memorySubscription?.dispose();
		if (this._memoryTimer) {
			clearTimeout(this._memoryTimer);
			this._memoryTimer = undefined;
		}
		for (const attachment of [...this._attachments.values()]) {
			attachment.dispose();
		}
		this._attachments.clear();
	}

	private async _handle(source: ChatSource, message: WebviewMessage): Promise<void> {
		/** The chat a command acts on: the window's open chat, or the remote viewer's. */
		const target = async (): Promise<SessionRuntime | undefined> => {
			if (source.kind === "remote") {
				return source.client.sessionId === undefined ? undefined : this._runtimes.get(source.client.sessionId);
			}
			await this._ensureSession();
			return this._active();
		};
		const webview = source.kind === "local" ? source.webview : undefined;
		switch (message.type) {
			case "ready": {
				// The chat shows with the models known last time; the providers' answers replace them within seconds.
				const loading = this._ensureModels();
				const early = !this._modelsLoaded && this._models.length > 0;
				if (early) {
					this._refreshSelection();
				} else {
					await loading;
				}
				await this._ensureSession();
				this._refreshSelection();
				this._reply(source, this._initMessage());
				this._log("chat.ready", { earlyModels: early, models: this._models.length });
				if (early) {
					await loading;
					this._broadcastModels();
				}
				return;
			}
			case "send":
				await this._send(await target(), message.text, message.attachments);
				return;
			case "saveDraft":
				await this._saveDraft(webview, message.sessionId, message.text, message.attachments);
				return;
			case "removeQueued": {
				const runtime = await target();
				const tasks = runtime?.tasks.filter(task => task.taskId !== message.id);
				if (runtime && tasks && tasks.length !== runtime.tasks.length) {
					runtime.tasks = tasks;
					this._log("remote.task.withdrawn", {});
					return;
				}
				const queued = runtime?.queued.filter(entry => entry.id !== message.id);
				if (runtime && queued && queued.length !== runtime.queued.length) {
					runtime.queued = queued;
					this._emit(runtime, { type: "queued", queued: [...runtime.queued] });
				}
				return;
			}
			case "pickAttachments": {
				const picked = await this._deps.attachments?.pick() ?? [];
				if (picked.length) {
					this._reply(source, { type: "attachmentsAdded", attachments: picked, ...(message.target ? { target: message.target } : {}) });
				}
				return;
			}
			case "addAttachments": {
				const added = await this._deps.attachments?.fromUris(message.uris) ?? [];
				if (added.length) {
					this._reply(source, { type: "attachmentsAdded", attachments: added, ...(message.target ? { target: message.target } : {}) });
				}
				return;
			}
			case "searchFiles": {
				let files: ChatFileMatch[] = [];
				try {
					files = await this._deps.attachments?.search?.(message.query) ?? [];
				} catch (error) {
					this._log("chat.files.search_failed", { message: errorMessage(error) });
				}
				this._reply(source, { type: "fileMatches", seq: message.seq, files });
				return;
			}
			case "compactChat":
				await this._compactChat(await target());
				return;
			case "pasteFiles": {
				const added = await this._deps.attachments?.savePasted?.(message.files) ?? [];
				if (source.kind === "remote") {
					this._rememberUploads(source.client, added);
					this._log("remote.chat.uploaded", { files: added.length });
				}
				if (added.length) {
					this._reply(source, { type: "attachmentsAdded", attachments: added, ...(message.target ? { target: message.target } : {}) });
				}
				return;
			}
			case "openToolImage": {
				const chatMessage = this._active()?.messages.find(item => item.id === message.messageId);
				const part = chatMessage?.parts.find(item => item.kind === "toolResult" && item.callId === message.callId);
				const image = part?.kind === "toolResult" ? part.images?.[message.index] : undefined;
				if (image?.data) {
					const key = `${message.messageId}-${message.callId}-${message.index}`;
					try {
						await this._deps.openImage?.({ mimeType: image.mimeType, data: image.data, ...(image.name === undefined ? {} : { name: image.name }) }, key);
					} catch (error) {
						this._log("chat.image.open_failed", { message: errorMessage(error) });
					}
				}
				return;
			}
			case "loadImage": {
				const answer = await this._loadImage(await target(), message.source, source);
				this._reply(source, { type: "imageLoaded", source: message.source, openable: source.kind === "local", ...answer });
				return;
			}
			case "openAttachment":
				await this._deps.attachments?.open(message.attachment);
				return;
			case "openFileReference":
				try {
					await this._deps.openFileReference?.(message.target);
				} catch (error) {
					this._log("chat.file_reference.open_failed", { message: errorMessage(error) });
				}
				return;
			case "editMessage":
				await this._edit(await target(), message.messageId, message.text, message.undoChanges === true, message.attachments);
				return;
			case "retryTurn":
				await this._retryTurn(await target(), message.messageId);
				return;
			case "continueOnModel":
				await this._continueOnModel(await target(), message.messageId, message.modelId, source.kind === "local");
				return;
			case "setAutoContinue":
				await this._setAutoContinueEnabled(message.sessionId, message.messageId, message.enabled);
				return;
			case "closeSubagent": {
				const runtime = this._runtimes.get(message.sessionId);
				if (runtime) {
					await this._closeSubagent(runtime, message.subagentId).catch(error => {
						this._log("chat.subagent.close_failed", { message: errorMessage(error) });
					});
				}
				return;
			}
			case "stopSubagent": {
				const runtime = this._runtimes.get(message.sessionId);
				if (runtime) {
					this._stopSubagent(runtime, message.callId, message.subagentId);
				}
				return;
			}
			case "keepChanges":
			case "undoChanges":
				await this._resolveChanges(await target(), message.type === "keepChanges" ? "keep" : "undo", message.ids);
				return;
			case "openChange": {
				await this._ensureSession();
				const runtime = this._active();
				if (runtime) {
					await this._deps.openChange?.(runtime.meta.id, message.id);
				}
				return;
			}
			case "stop":
				this._stop(await target());
				return;
			case "selectModel":
				await this._selectModel(await target(), message.modelId, source.kind === "local");
				return;
			case "setFavoriteModel":
				await this._setFavoriteModel(message.modelId, message.favorite);
				return;
			case "selectThinking":
				await this._selectThinking(await target(), source.kind === "remote", message.value);
				return;
			case "refreshQuota":
				await this._refreshQuota();
				return;
			case "saveContextSettings":
				try {
					await this._deps.contextSettings?.update(message.change);
				} catch (error) {
					this._log("chat.context_settings.save_failed", { message: errorMessage(error) });
				}
				// The source's change event may lag the write; the webview gets the stored values now.
				this._broadcastContextSettings();
				return;
			case "listMemory":
				this._reply(source, this._memoryMessage());
				return;
			case "saveMemory":
				await this._saveMemory(message.entry);
				return;
			case "deleteMemory":
				await this._deleteMemory(message.id);
				return;
			case "stopCommand": {
				const sessionId = source.kind === "remote" ? source.client.sessionId : this._activeId;
				if (sessionId !== undefined) {
					const stopped = this._deps.liveCommands?.stop(sessionId, message.callId) === true;
					this._log("chat.command.stop", { stopped });
				}
				return;
			}
			case "listPlugins":
				if (this._deps.plugins) {
					await this._deps.plugins.refresh();
					this._reply(source, this._pluginsMessage(this._deps.plugins));
				}
				return;
			case "pluginAction":
				this._deps.plugins?.act(message.key, message.action);
				return;
			case "managePlugin":
				if (message.change === "fix" && source.kind === "remote") {
					// The chat shown in this window stays; the repair goes into the chat the viewer has open.
					const runtime = source.client.sessionId ? this._runtimes.get(source.client.sessionId) : undefined;
					const request = await this._deps.plugins?.repairRequest(message.id);
					if (request) {
						await this._send(runtime, request);
					}
				} else if (message.change === "fix") {
					await this.repairPlugin(message.id);
				} else if (this._deps.plugins) {
					const error = await this._deps.plugins.manage(message.id, message.change);
					const told = this._pluginsMessage(this._deps.plugins);
					this._broadcast(told);
					if (source.kind === "remote") {
						this._reply(source, { ...told, ...(error ? { error } : {}) });
					}
				}
				return;
			case "setToolsEnabled":
				await this._deps.tools.setEnabled?.(message.names, message.enabled);
				this._broadcast({ type: "tools", tools: this._toolGroups() });
				return;
			case "approve":
				// A remote viewer answers only the cards of the chat it has open.
				for (const runtime of source.kind === "remote" ? [await target()].filter(item => item !== undefined) : this._runtimes.values()) {
					const approval = runtime.approvals.get(message.id);
					if (approval) {
						const kinds = approval.request.kinds ?? [];
						if (message.allow && message.always && kinds.length > 0 && this._deps.alwaysAllow) {
							this._log("chat.tool.always_allow", { tool: approval.request.toolName, kinds: kinds.map(kind => kind.key) });
							// Saved before the call runs, so the agent's next call of this kind already finds it.
							try {
								await this._deps.alwaysAllow.add(kinds.map(kind => kind.key));
							} catch (error) {
								// The call still runs once: the user allowed it.
								this._log("chat.always_allow.save_failed", { message: errorMessage(error) });
								void this._deps.notify?.(`Always allow was not saved, so this action will ask again: ${errorMessage(error)}`, "Open Settings").then(open => {
									if (open) {
										void vscode.commands.executeCommand("workbench.action.openSettings", "llamacpp.chat.alwaysAllow");
									}
								}, () => undefined);
							}
							approval.settle(true);
							this._onAlwaysAllowChanged();
						} else {
							approval.settle(message.allow);
						}
						break;
					}
				}
				return;
			case "revokeAlwaysAllow":
				if (this._deps.alwaysAllow) {
					this._log("chat.tool.always_allow_revoked", { kind: message.key });
					await this._deps.alwaysAllow.remove(message.key);
					this._onAlwaysAllowChanged();
				}
				return;
			case "answerQuestions":
				for (const runtime of source.kind === "remote" ? [await target()].filter(item => item !== undefined) : this._runtimes.values()) {
					const question = runtime.questions.get(message.id);
					if (question) {
						question.settle(sanitizeAnswers(question.request.questions, message.answers));
						break;
					}
				}
				return;
			case "newChat":
				await this.newChat();
				return;
			case "signIn":
				if (this._deps.accounts?.offers().some(offer => offer.provider === message.provider)) {
					await this._deps.accounts.signIn(message.provider);
					this._broadcastModels();
				}
				return;
			case "listSessions":
				await this._ensureSession();
				this._reply(source, await this._sessionsMessage());
				return;
			case "openSession":
				await this.openSession(message.sessionId);
				return;
			case "renameSession":
				await this._renameSession(message.sessionId, message.title);
				break;
			case "setSessionRemote":
				await this._setSessionRemote(message.sessionId, message.remote);
				break;
			case "exportSession":
				await this._exportSession(message.sessionId);
				break;
			case "deleteSession":
				await this.deleteSession(message.sessionId);
				return;
			case "loadPartText":
				this._sendFullPartText(source, await target(), message.messageId, message.index);
				return;
			case "loadToolResult":
				this._sendFullToolResult(source, await target(), message.messageId, message.callId);
				return;
		}
	}

	private async _send(runtime: SessionRuntime | undefined, text: string, attachments?: ChatAttachment[]): Promise<void> {
		if (!text.trim() || !runtime) {
			return;
		}
		// Without a model nothing is sent, so the composer gets the text back instead of losing it.
		if (!await this._hasModel(runtime)) {
			this._emit(runtime, { type: "restoreDraft", text, attachments: attachments ?? [] });
			await this._appendErrorNotice(runtime);
			return;
		}
		await this._clearDraft(runtime.meta.id);
		await this._sendTo(runtime, text, attachments);
	}

	/** A message sent while the chat works waits for the current tool round instead of starting a turn. */
	private async _sendTo(runtime: SessionRuntime, text: string, attachments?: ChatAttachment[]): Promise<void> {
		if (runtime.busy || runtime.running) {
			runtime.queued.push({ id: randomUUID(), text, ...(attachments?.length ? { attachments } : {}) });
			this._emit(runtime, { type: "queued", queued: [...runtime.queued] });
			// An open question would hold the round, and with it the message, until someone answers it.
			for (const question of [...runtime.questions.values()]) {
				question.settle(undefined);
			}
			runtime.stopWaiting?.();
			return;
		}
		runtime.busy = true;
		try {
			await this._sendTurn(runtime, text, attachments);
		} finally {
			runtime.busy = false;
			this._deliverQueued(runtime);
		}
	}

	/** Sends what was queued during the turn just gone; the chat may be working in the background. */
	private _deliverQueued(runtime: SessionRuntime): void {
		if (this._disposed || runtime.busy || runtime.running || (runtime.queued.length === 0 && runtime.tasks.length === 0)) {
			return;
		}
		if (this._runtimes.get(runtime.meta.id) !== runtime) {
			return;
		}
		const task = runtime.queued.length === 0 ? runtime.tasks.shift() : undefined;
		if (task) {
			void this._runTask(runtime, task).catch(error => this._log("remote.task.run_failed", { message: errorMessage(error) }));
			return;
		}
		const taken = runtime.queued;
		runtime.queued = [];
		this._emit(runtime, { type: "queued", queued: [] });
		const text = taken.map(message => message.text).join("\n\n");
		const attachments = mergeQueuedAttachments(taken) ?? [];
		const before = runtime.messages.length;
		void (async () => {
			try {
				if (!await this._hasModel(runtime)) {
					await this._returnToDraft(runtime, text, attachments);
					await this._appendErrorNotice(runtime);
					return;
				}
				await this._sendTo(runtime, text, attachments);
			} catch (error) {
				this._log("chat.queue.deliver_failed", { message: errorMessage(error) });
				if (this._runtimes.get(runtime.meta.id) === runtime && runtime.messages.length === before) {
					await this._returnToDraft(runtime, text, attachments);
					await this._appendErrorNotice(runtime, `The queued message was not sent: ${errorMessage(error)}. It is back in the input.`);
				}
			}
		})().catch(error => this._log("chat.queue.deliver_failed", { message: errorMessage(error) }));
	}

	/** A task another project added, as a turn of its own in its chat: the chat's model, marked as that project's. */
	private async _runTask(runtime: SessionRuntime, task: RemoteChatTask): Promise<void> {
		runtime.busy = true;
		try {
			this._log("remote.task.turn", { promptChars: task.prompt.length });
			await this._sendTurn(runtime, delegatedTaskText(task, true), undefined, undefined, undefined, undefined, {
				project: task.from.project, machine: task.from.machine, ...(task.from.ref ? { ref: task.from.ref } : {}), depth: task.depth ?? 1,
			});
		} finally {
			runtime.busy = false;
			this._deliverQueued(runtime);
		}
	}

	private async _resolveChanges(runtime: SessionRuntime | undefined, action: "keep" | "undo", ids: readonly string[] | undefined): Promise<void> {
		const tracker = this._deps.changes;
		if (!tracker || !runtime || runtime.busy) {
			return;
		}
		runtime.busy = true;
		try {
			try {
				await (action === "keep" ? tracker.keep(runtime.meta.id, ids) : tracker.undo(runtime.meta.id, ids));
			} catch (error) {
				this._log("chat.changes.resolve_failed", { action, message: errorMessage(error) });
			}
			await this._refreshChanges(runtime.meta.id);
		} finally {
			runtime.busy = false;
			this._deliverQueued(runtime);
		}
	}

	private async _refreshChanges(sessionId: string): Promise<void> {
		const runtime = this._runtimes.get(sessionId);
		if (!runtime) {
			return;
		}
		runtime.changes = await this._loadChanges(sessionId);
		this._emit(runtime, { type: "changes", changes: runtime.changes });
	}

	private async _loadChanges(sessionId: string): Promise<ChatChangeSet> {
		if (!this._deps.changes) {
			return emptyChangeSet();
		}
		try {
			return await this._deps.changes.changeSet(sessionId);
		} catch (error) {
			this._log("chat.changes.load_failed", { message: errorMessage(error) });
			return emptyChangeSet();
		}
	}

	/** Drops the edited user message and everything after it, then sends the new text as a fresh turn. */
	private async _edit(runtime: SessionRuntime | undefined, messageId: string, text: string, undoChanges: boolean, attachments?: ChatAttachment[]): Promise<void> {
		if (!text.trim() || !runtime || runtime.busy) {
			return;
		}
		if (!await this._hasModel(runtime)) {
			await this._appendErrorNotice(runtime);
			return;
		}
		runtime.busy = true;
		try {
			const index = runtime.messages.findIndex(message => message.id === messageId && message.role === "user" && !message.continuation);
			if (index < 0) {
				return;
			}
			const edited = runtime.messages[index];
			const tracker = this._deps.changes;
			if (tracker) {
				const turn = runtime.messages[index].turn;
				try {
					await (undoChanges ? tracker.undoSinceTurn(runtime.meta.id, turn) : tracker.forgetTurnsFrom(runtime.meta.id, turn));
				} catch (error) {
					this._log("chat.changes.edit_rollback_failed", { message: errorMessage(error) });
					// Files that were not restored must not lose the messages that explain them.
					if (undoChanges) {
						await this._appendErrorNotice(runtime, `Could not undo the file changes, so the message was not edited: ${errorMessage(error)}`);
						return;
					}
				}
				await this._refreshChanges(runtime.meta.id);
			}
			try {
				await this._deps.store.truncateFrom(runtime.meta.id, messageId);
			} catch (error) {
				this._log("chat.persist.truncate_failed", { message: errorMessage(error) });
				return;
			}
			runtime.messages.splice(index);
			this._recordRemotePreview(runtime);
			const updated = await this._deps.store.get(runtime.meta.id).catch(() => undefined);
			if (updated) {
				runtime.meta = updated;
			}
			this._emit(runtime, { type: "truncated", messageId });
			if (attachments === undefined || sameAttachmentIds(attachments, edited.attachments)) {
				await this._sendTurn(runtime, text, undefined, { attachments: edited.attachments, attachmentContext: edited.attachmentContext, images: edited.images });
			} else {
				await this._sendTurn(runtime, text, attachments);
			}
		} finally {
			runtime.busy = false;
			this._deliverQueued(runtime);
		}
	}

	/**
	 * Continues a failed or interrupted answer: its text, tool results and file changes stay, and a continuation
	 * message asks the model to finish the task. Coco continues its saved native session with that new message.
	 */
	private async _retryTurn(runtime: SessionRuntime | undefined, messageId: string): Promise<void> {
		if (!runtime || runtime.busy || runtime.running) {
			return;
		}
		if (!await this._hasModel(runtime)) {
			await this._appendErrorNotice(runtime);
			return;
		}
		await this._continueAnswer(runtime, messageId);
	}

	/**
	 * The limit card's "Continue on Claude 2": the chat takes the same model of the other subscription
	 * for this and later turns and continues the stopped answer there, like Retry.
	 */
	private async _continueOnModel(runtime: SessionRuntime | undefined, messageId: string, modelId: string, local: boolean): Promise<void> {
		if (!runtime || runtime.busy || runtime.running || runtime.messages.at(-1)?.id !== messageId) {
			return;
		}
		await this._ensureModels();
		if (!this._models.some(model => model.id === modelId)) {
			this._log("chat.limit.continue_on_skipped", { reason: "no-model" });
			return;
		}
		await this._selectModel(runtime, modelId, local);
		this._log("chat.limit.continue_on", { model: modelId });
		await this._continueAnswer(runtime, messageId, modelId);
	}

	/** Sends the continuation of the chat's last answer; the chat may be in the background. */
	private async _continueAnswer(runtime: SessionRuntime, messageId: string, modelId?: string): Promise<void> {
		const failed = runtime.messages.at(-1);
		if (runtime.busy || runtime.running || !failed || failed.id !== messageId || failed.role !== "assistant") {
			return;
		}
		const notice = failed.parts.findLast(part => part.kind === "notice" && part.retryable);
		const error = notice?.kind === "notice" ? notice.text.slice(0, CONTINUATION_ERROR_MAX_CHARS) : undefined;
		runtime.busy = true;
		try {
			await this._sendTurn(runtime, continuationRequest(error, interruptedAnswerDigest(failed)), undefined, undefined, error ? { error } : {}, modelId);
		} finally {
			runtime.busy = false;
			this._deliverQueued(runtime);
		}
	}

	/**
	 * /compact: cleans the context now instead of at its ceiling. The result stands in an answer of its own without a
	 * model, so the chat still knows which model answered last; the next request starts from the cleaned history.
	 */
	private async _compactChat(runtime: SessionRuntime | undefined): Promise<void> {
		if (!runtime || runtime.busy || runtime.running || runtime.messages.length === 0) {
			return;
		}
		runtime.busy = true;
		const cts = new vscode.CancellationTokenSource();
		runtime.preparing = cts;
		let started = false;
		try {
			await this._ensureModels();
			const modelId = this._modelFor(runtime);
			const model = this._models.find(candidate => candidate.id === modelId);
			if (!model) {
				await this._appendErrorNotice(runtime);
				return;
			}
			const history = runtime.messages.slice();
			const message: ChatMessage = { id: randomUUID(), role: "assistant", turn: Math.max(1, maxTurn(history)), createdAt: Date.now(), parts: [] };
			await this._appendMessage(runtime, message);
			if (this._runtimes.get(runtime.meta.id) !== runtime) {
				return;
			}
			const running: RunningTurn = { runtime, sessionId: runtime.meta.id, message, model, cts, persistedParts: 0, buffer: undefined, timer: undefined, detail: CLEANING_DETAIL };
			runtime.running = running;
			runtime.preparing = undefined;
			started = true;
			this._emit(runtime, { type: "run", run: this._runState(runtime) });
			this._broadcastActivity();
			runtime.completion = this._runCompaction(running, history);
			await runtime.completion;
		} finally {
			if (!started) {
				runtime.preparing = undefined;
				cts.dispose();
				this._broadcastActivity();
			}
			runtime.busy = false;
			this._deliverQueued(runtime);
		}
	}

	private async _runCompaction(running: RunningTurn, history: readonly ChatMessage[]): Promise<void> {
		const { runtime, model, cts } = running;
		let notice: Extract<ChatPart, { kind: "notice" }> | undefined;
		try {
			const tools = this._deps.tools.tools;
			const system = await this._systemPrompt({ subagents: tools.some(tool => tool.name === SUBAGENT_TOOL_NAME) });
			const fixedTokens = requestFixedTokens(system, tools);
			const added = await this._cleanContext(running, model, history, fixedTokens, { manual: true, scale: reportedTokenScale(history, fixedTokens) });
			if (added.length === 0) {
				notice = { kind: "notice", level: "info", text: NOTHING_TO_COMPACT_NOTICE };
			}
		} catch (error) {
			if (!cts.token.isCancellationRequested) {
				this._log("chat.cleaning.manual_failed", { message: errorMessage(error) });
				notice = { kind: "notice", level: "error", text: `The context was not compacted: ${errorMessage(error)}` };
			}
		} finally {
			if (cts.token.isCancellationRequested) {
				notice = { kind: "notice", level: "info", text: "Stopped." };
			}
			if (runtime.running === running) {
				runtime.running = undefined;
			}
			cts.dispose();
			this._emit(runtime, { type: "run", run: { running: false } });
			if (notice) {
				this._addPart(running, notice);
			}
			await this._persistEnd(running);
			if (runtime.meta.id !== this._activeId) {
				runtime.finished = true;
			}
			this._broadcastActivity();
		}
	}

	private async _hasModel(runtime: SessionRuntime | undefined): Promise<boolean> {
		await this._ensureModels();
		return this._modelFor(runtime) !== undefined;
	}

	/** Shows an error as an answer of its own, outside any turn the model ran. */
	private async _appendErrorNotice(runtime: SessionRuntime, text = NO_MODEL_NOTICE): Promise<void> {
		const turn = Math.max(1, maxTurn(runtime.messages));
		const answer: ChatMessage = { id: randomUUID(), role: "assistant", turn, createdAt: Date.now(), parts: [{ kind: "notice", level: "error", text }] };
		await this._appendMessage(runtime, answer);
		// Without the end marker the next load would take this notice for an interrupted answer.
		await this._deps.store.endMessage(runtime.meta.id, answer.id).catch(error => {
			this._log("chat.persist.end_failed", { message: errorMessage(error) });
		});
	}

	private async _sendTurn(
		runtime: SessionRuntime,
		text: string,
		attachments?: ChatAttachment[],
		preserved?: { attachments?: ChatAttachment[]; attachmentContext?: string; images?: ChatToolImage[] },
		continuation?: ChatContinuation,
		/** A model other than the selected one; auto-continue keeps the model that hit the limit. */
		modelOverride?: string,
		delegated?: RunningTurn["delegated"],
	): Promise<void> {
		await this._ensureModels();
		const messages = runtime.messages;
		// The chat's own model: a chat in the background or open on a remote viewer keeps the one chosen for it.
		const modelId = modelOverride ?? this._modelFor(runtime);
		const model = modelId === undefined ? undefined : this._models.find(candidate => candidate.id === modelId);
		if (!model) {
			await this._appendErrorNotice(runtime);
			return;
		}
		await this._expireIdleSubagents(runtime);
		const cts = new vscode.CancellationTokenSource();
		runtime.preparing = cts;
		this._emit(runtime, { type: "run", run: { running: true } });
		this._broadcastActivity();
		let started = false;
		try {
			const turn = maxTurn(messages) + 1;
			const reports = runtime.pendingReports && runtime.pendingReports.length > 0
				? `<subagent_reports>\nBackground subagents finished before the Stop; their reports were not collected:\n\n${runtime.pendingReports.join("\n\n")}\n</subagent_reports>`
				: undefined;
			// A continuation and another project's task go on with work that is not this chat's user's request.
			const review = continuation || delegated ? undefined : await this._memoryReview(runtime, model);
			const endedCommands = runtime.commands.pending(`chat:${runtime.meta.id}`);
			const hostContext = [this._turnContext(), reports, endedCommands?.text, openSubagentsContext(runtime.subagents.values(), this._deps.remoteTasks?.openFor?.(runtime.meta.id)), review?.text].filter(Boolean).join("\n\n") || undefined;
			let display: ChatAttachment[] | undefined;
			let attachmentContext = "";
			let images: ChatToolImage[] = [];
			if (preserved) {
				display = preserved.attachments;
				attachmentContext = preserved.attachmentContext ?? "";
				images = preserved.images ?? [];
			} else if (attachments && attachments.length > 0 && this._deps.attachments) {
				let contents: readonly AttachmentContent[];
				try {
					contents = await this._deps.attachments.read(attachments);
				} catch (error) {
					this._log("chat.attachments.read_failed", { message: errorMessage(error) });
					// The model still learns which files are missing.
					contents = attachments.map(attachment => ({ attachment, error: `could not be read: ${errorMessage(error)}` }));
				}
				// The chips show the user what the model did not get.
				const errors = new Map(contents.flatMap(content => content.error ? [[content.attachment.id, content.error] as const] : []));
				display = attachments.map(attachment => {
					const error = errors.get(attachment.id);
					return error ? { ...attachment, error } : attachment;
				});
				attachmentContext = renderAttachments(contents);
				images = contents.flatMap(content => content.image ? [content.image] : []);
			}
			// A continuation repeats no request of its own; the memory of the request it continues is already shown.
			const memory = continuation ? undefined : await this._memoryContext(text, messages);
			if (cts.token.isCancellationRequested || this._runtimes.get(runtime.meta.id) !== runtime) {
				if (this._runtimes.get(runtime.meta.id) === runtime && !continuation) {
					await this._returnToDraft(runtime, text, preserved?.attachments ?? attachments ?? []);
				}
				return;
			}
			const user: ChatMessage = {
				id: randomUUID(),
				role: "user",
				turn,
				createdAt: Date.now(),
				parts: [{ kind: "text", text }],
				...(hostContext ? { hostContext } : {}),
				...(memory ? { memoryContext: memory.text, memoryRevisions: memory.revisions.map(revision => ({ ...revision })) } : {}),
				...(attachmentContext ? { attachmentContext } : {}),
				...(display && display.length > 0 ? { attachments: display.map(storedAttachment) } : {}),
				...(images.length > 0 ? { images } : {}),
				...(continuation ? { continuation: { ...continuation } } : {}),
			};
			await this._appendMessage(runtime, user);
			runtime.pendingReports = undefined;
			endedCommands?.delivered();
			await this._refreshSessionMeta(runtime);
			this._recordRemotePreview(runtime);
			const history = messages.slice();
			const assistant: ChatMessage = { id: randomUUID(), role: "assistant", turn, createdAt: Date.now(), modelId: model.id, parts: [] };
			await this._appendMessage(runtime, assistant);
			// A chat deleted while its messages were being saved must not start a turn nobody can stop.
			if (this._runtimes.get(runtime.meta.id) !== runtime) {
				return;
			}
			const running: RunningTurn = {
				runtime,
				sessionId: runtime.meta.id,
				message: assistant,
				model,
				cts,
				persistedParts: 0,
				buffer: undefined,
				timer: undefined,
				...(delegated ? { delegated } : {}),
			};
			runtime.running = running;
			runtime.preparing = undefined;
			started = true;
			this._trackAnswer(runtime.meta.id, assistant.id);
			runtime.completion = this._runTurn(running, model, history, turn, review?.notice);
			await runtime.completion;
		} finally {
			if (!started) {
				if (runtime.preparing === cts) {
					runtime.preparing = undefined;
				}
				cts.dispose();
				if (this._runtimes.get(runtime.meta.id) === runtime) {
					this._emit(runtime, { type: "run", run: { running: false } });
					this._broadcastActivity();
				}
			}
		}
	}

	private async _runTurn(running: RunningTurn, model: vscode.LanguageModelChatInformation, history: ChatMessage[], turn: number, notice?: string): Promise<void> {
		const runtime = running.runtime;
		const intro: ChatStructuredPart[] = notice ? [{ kind: "notice", level: "info", text: notice }] : [];
		intro.forEach(part => this._addPart(running, part));
		const sink: AgentTurnSink = {
			text: (kind, text) => {
				if (!text) {
					return;
				}
				appendChatText(running.message.parts, kind, text);
				this._queueDelta(running, kind, text);
			},
			part: part => this._addPart(running, part),
			usage: (usage, totals) => {
				running.message.usage = usage;
				running.message.usageTotals = totals;
				void this._persistUsage(running, usage, totals, running.message.promptCache);
				this._emit(runtime, {
					type: "usage", messageId: running.message.id, usage, totals,
					...(running.message.promptCache ? { promptCache: running.message.promptCache } : {}),
				});
			},
			promptCache: (promptCache, totals) => {
				running.message.promptCache = promptCache;
				running.message.usageTotals = totals;
				void this._persistUsage(running, running.message.usage, totals, promptCache);
				this._emit(runtime, {
					type: "usage", messageId: running.message.id,
					...(running.message.usage ? { usage: running.message.usage } : {}),
					totals, promptCache,
				});
			},
		};
		const source = this._deps.tools;
		const background = new BackgroundSubagents();
		const tracker = this._deps.changes;
		let begin: Promise<TurnSnapshot | undefined> | undefined;
		const claimed = new Set<string>();
		const readDiff = tracker?.diff?.bind(tracker);
		// The agent and its reviewer subagents see this turn's changes as the Keep/Undo list will show them.
		const changesDiff = readDiff
			? { changesDiff: async (options: ChatChangesDiffRequest) => readDiff(running.sessionId, begin ? await begin : undefined, [...claimed], options) }
			: {};
		let liveRun: Promise<void> | undefined;
		let liveQueued = false;
		let finalizing = false;
		// One live refresh at a time; tool calls that finish during it queue a single follow-up.
		const refreshLive = (): void => {
			if (!tracker?.liveChangeSet || !begin || finalizing || running.cts.token.isCancellationRequested) {
				return;
			}
			if (liveRun) {
				liveQueued = true;
				return;
			}
			const readLive = tracker.liveChangeSet.bind(tracker);
			const run = async (): Promise<void> => {
				do {
					liveQueued = false;
					const snapshot = await begin;
					if (!snapshot) {
						return;
					}
					try {
						const changes = await readLive(runtime.meta.id, turn, snapshot, [...claimed]);
						if (runtime.running === running) {
							runtime.changes = changes;
							this._emit(runtime, { type: "changes", changes });
						}
					} catch (error) {
						this._log("chat.changes.live_failed", { message: errorMessage(error) });
					}
				} while (liveQueued && !finalizing && !running.cts.token.isCancellationRequested);
			};
			liveRun = run().finally(() => {
				liveRun = undefined;
				if (liveQueued) {
					refreshLive();
				}
			}).catch(() => undefined);
		};
		const invoke = async (name: string, input: unknown, token: vscode.CancellationToken, callId: string | undefined, nested: boolean, terminalOwner: { id: string; label: string }, resultChars: number | undefined) => {
			const readOnly = source.isReadOnly?.(name) ?? false;
			// The snapshot must exist before the first tool that may write; read-only rounds cost nothing.
			if (tracker && !begin && !readOnly) {
				begin = (async () => {
					const snapshot = await tracker.beginTurn().catch(error => {
						this._log("chat.changes.begin_failed", { message: errorMessage(error) });
						return undefined;
					});
					if (snapshot) {
						try {
							await tracker.markOpen?.(running.sessionId, turn);
						} catch (error) {
							this._log("chat.changes.mark_failed", { message: errorMessage(error) });
						}
					}
					return snapshot;
				})();
			}
			await begin;
			if (token.isCancellationRequested) {
				throw new vscode.CancellationError();
			}
			for (const file of source.writtenPaths?.(name, input) ?? []) {
				claimed.add(file);
			}
			try {
				const result = await source.invoke(name, input, token, {
					callId,
					chatId: runtime.meta.id,
					// A plugin may point a call at another file; Keep/Undo has to know that one too.
					inputChanged: changed => {
						for (const file of source.writtenPaths?.(name, changed) ?? []) {
							claimed.add(file);
						}
					},
					terminalOwner,
					resultChars,
					trackCommand: command => runtime.commands.track(terminalOwner.id, command),
					commandReported: (terminalId, startedAt) => runtime.commands.reported(terminalId, startedAt),
					...changesDiff,
					// A subagent's card names it, and a background one reports the wait to its parent.
					approve: confirmation => this._requestApproval(running, name, callId, confirmation, token, nested ? {
						label: terminalOwner.label,
						onWaiting: waiting => background.setWaiting(terminalOwner.id, waiting),
					} : undefined),
					...(nested ? {} : {
						runSubagent: (request: SubagentRequest, subagentToken: vscode.CancellationToken) => {
							if (request.project || request.subagentId?.startsWith(REMOTE_SUBAGENT_PREFIX)) {
								const remoteCallId = callId ?? randomUUID();
								if (!request.background) {
									return this._runRemoteSubagent(running, remoteCallId, request, subagentToken);
								}
								const owner = `remote-task:${remoteCallId}`;
								return Promise.resolve(background.start(() => ({
									...(request.subagentId ? { id: request.subagentId } : {}),
									description: request.description || request.subagentId || "remote task",
									owner,
									run: () => this._runRemoteSubagent(running, remoteCallId, request, running.cts.token, waiting => background.setWaiting(owner, waiting)),
								}), running.cts.token));
							}
							if (request.subagentId) {
								const target = [...runtime.runningSubagents.values()].find(control => control.id === request.subagentId);
								if (target) {
									target.inbox.push(request.files?.length ? `${request.prompt}\n\nFiles to read for this: ${request.files.map(file => file.replace(/:(\d+(?:-\d+)?)$/, " (lines $1)")).join(", ")}` : request.prompt);
									return Promise.resolve(`Sent to ${request.subagentId}. It reads the message after its current step and keeps working; its report arrives as usual (wait_subagents).`);
								}
							}
							if (!request.background) {
								return this._runSubagent(running, callId ?? randomUUID(), request, subagentTools, subagentToken);
							}
							const subagentCallId = callId ?? randomUUID();
							const backgroundId = `bg-${randomUUID().slice(0, 8)}`;
							const result = background.start(() => {
								const prepared = this._subagentFor(runtime, request);
								const id = prepared.entry?.id ?? backgroundId;
								return {
									id,
									description: prepared.entry?.description ?? request.description,
									// The terminal owner _runSubagent gives its tool calls; approvals name it.
									owner: prepared.entry ? this._subagentOwner(runtime.meta.id, prepared.entry.id) : `subagent:${subagentCallId}`,
									run: () => this._runSubagent(running, subagentCallId, request, subagentTools, running.cts.token, { ...prepared, id, background: true }),
								};
							}, running.cts.token);
							return Promise.resolve(result);
						},
						waitSubagents: (ids, timeout, waitToken) => background.wait(ids, timeout, waitToken),
						closeSubagent: (subagentId: string) => this._closeSubagent(running.runtime, subagentId),
						askQuestions: (questions: ChatQuestion[], questionToken: vscode.CancellationToken) =>
							this._askQuestions(running, callId, questions, questionToken),
						listTools: () => this._toolGroups(),
						requestTools: (names: string[], reason: string, requestToken: vscode.CancellationToken) =>
							this._requestTools(running, callId, names, reason, requestToken),
					}),
				}).catch(error => ({ text: errorMessage(error), isError: true }));
				if (!nested) {
					const notes = background.takeNotes();
					if (notes) {
						result.text += `\n${notes}`;
					}
				}
				// Within the model's limit for one result: past it the provider would cut the middle of the result itself.
				const ended = runtime.commands.takeNotes(terminalOwner.id, Math.min(resultChars ?? MAX_TOOL_RESULT_CHARS, MAX_TOOL_RESULT_CHARS) - result.text.length - 1);
				if (ended) {
					result.text += `\n${ended}`;
				}
				return result;
			} finally {
				if (!readOnly) {
					refreshLive();
				}
			}
		};
		const subagentTools = (owner: { id: string; label: string }, modelId: string): ChatToolExecutor => ({
			get tools() {
				return source.tools.filter(tool => tool.name !== SUBAGENT_TOOL_NAME
					&& tool.name !== CLOSE_SUBAGENT_TOOL_NAME
					&& tool.name !== WAIT_SUBAGENTS_TOOL_NAME
					&& tool.name !== TODO_TOOL_NAME
					&& tool.name !== ASK_QUESTIONS_TOOL_NAME
					&& tool.name !== LIST_TOOLS_TOOL_NAME
					&& tool.name !== REQUEST_TOOLS_TOOL_NAME
					&& !MAIN_AGENT_TOOLS.has(tool.name));
			},
			invoke: (name, input, token, callId) => invoke(name, input, token, callId, true, owner, this._resultChars(modelId)),
		});
		const tools: ChatToolExecutor = {
			get tools() { return source.tools; },
			invoke: (name, input, token, callId) => invoke(name, input, token, callId, false, { id: `chat:${running.sessionId}`, label: "Chat" }, this._resultChars(model.id)),
		};
		let stopped = false;
		try {
			// Subagents get the prompt without the delegation guide: they cannot start subagents.
			const system = await this._systemPrompt({ subagents: source.tools.some(tool => tool.name === SUBAGENT_TOOL_NAME) });
			// A task from another project runs like a subagent there: at the deepest level, not the picker's.
			// Read before every request, so a level picked during a long turn applies from its next tool round.
			const thinking = (): string | undefined => (runtime.meta.delegatedFrom ? subagentThinking(model) : undefined) ?? this._thinkingFor(model.id);
			const fixedTokens = requestFixedTokens(system, source.tools);
			const cleaned = await this._cleanContext(running, model, history, fixedTokens);
			// A model switch compacts the cleaned history, and only when it is still over the switch limit.
			const current: ChatMessage = { id: running.message.id, role: "assistant", turn, createdAt: running.message.createdAt, parts: [...intro, ...cleaned] };
			const initialParts = [...intro, ...cleaned, ...await this._compactForModel(running, model, cleaned.length > 0 ? [...history, current] : history, fixedTokens)];
			this._recordBreakdown(running, model, history, initialParts.length > 0 ? [...history, { ...current, parts: [...initialParts] }] : history, system, source.tools, fixedTokens);
			// What the request sent last carried: its reported prompt measures provider tokens per estimated token.
			let sent = { parts: running.message.parts.length, usage: running.message.usage };
			let scale: number | undefined;
			const cleanBeforeRound = async (): Promise<readonly ChatPart[]> => {
				const usage = running.message.usage;
				if (usage?.promptTokens && usage !== sent.usage) {
					const covered: ChatMessage = { ...running.message, parts: running.message.parts.slice(0, sent.parts) };
					scale = measuredTokenScale(usage.promptTokens, estimateRequestTokens([...history, covered], fixedTokens));
				}
				const answer: ChatMessage = { ...running.message, parts: [...running.message.parts] };
				const added = await this._cleanContext(running, model, [...history, answer], fixedTokens, { scale });
				sent = { parts: running.message.parts.length, usage: running.message.usage };
				return added;
			};
			await runAgentTurn({
				backend: this._deps.backend,
				model,
				history,
				conversationId: running.sessionId,
				turn,
				tools,
				sink,
				token: running.cts.token,
				system,
				initialParts,
				// Memory arrives in the history as <memory> blocks, so the HTTP provider must not add its own overlay.
				modelOptions: { _aabSkipSharedMemory: true, _aabStrictTools: true },
				reasoningEffort: thinking,
				shouldYield: () => runtime.queued.length > 0,
				// A long turn is cleaned when its next tool round would be over the ceiling, not only at the next request.
				beforeRound: cleanBeforeRound,
				message: () => running.message,
			});
		} catch (error) {
			// Every Stop path cancels the turn's token, so "Stopped." stands only for that.
			stopped = running.cts.token.isCancellationRequested;
			if (!stopped) {
				this._addPart(running, { kind: "notice", level: "error", text: turnErrorText(error), retryable: true });
			}
		} finally {
			// The answer is complete; show its tail while the turn waits for its background subagents.
			this._flushDelta(running);
			// Name what the turn still waits for, so a run with no visible work is not a mystery.
			const commandOwner = `chat:${running.sessionId}`;
			const showPending = () => {
				const detail = [background.pendingSummary(), runtime.commands.waitingFor(commandOwner)].filter(Boolean).join(". ") || undefined;
				if (detail === running.detail) {
					return;
				}
				running.detail = detail;
				if (runtime.running === running) {
					this._emit(runtime, { type: "run", run: this._runState(runtime) });
				}
			};
			const pendingChanges = vscode.Disposable.from(background.onDidChange(showPending), runtime.commands.onDidChange(showPending));
			showPending();
			// A command goes on in its terminal without the turn, so Stop and a message from the user end the wait for it.
			const interrupted = new Promise<void>(resolve => {
				runtime.stopWaiting = resolve;
				if (running.cts.token.isCancellationRequested || runtime.queued.length > 0) {
					resolve();
				}
			});
			const stopListener = running.cts.token.onCancellationRequested(() => runtime.stopWaiting?.());
			// In this order: a finished subagent leaves the commands it still runs to the chat.
			await background.settled();
			await runtime.commands.settled(commandOwner, interrupted);
			runtime.stopWaiting = undefined;
			stopListener.dispose();
			pendingChanges.dispose();
			running.detail = undefined;
			if (!running.cts.token.isCancellationRequested) {
				const reports = background.undelivered();
				const commandReports = runtime.commands.takeReports(commandOwner);
				const text = [
					...(reports.length > 0 ? [`Background subagent reports:\n\n${reports}`] : []),
					...(commandReports.length > 0 ? [`${COMMAND_REPORTS_PREFIX}\n\n${commandReports.join("\n\n")}`] : []),
				].join("\n\n");
				if (text) {
					runtime.queued.push({ id: randomUUID(), text });
					this._emit(runtime, { type: "queued", queued: [...runtime.queued] });
				}
			} else {
				const reports = background.undeliveredFinished();
				if (reports.length > 0) {
					runtime.pendingReports = [...(runtime.pendingReports ?? []), ...reports];
				}
			}
			background.dispose();
			this._flushDelta(running);
			this._persistFinishedParts(running);
			// The final snapshot supersedes queued live refreshes.
			finalizing = true;
			liveQueued = false;
			const snapshot = await begin;
			await liveRun;
			if (tracker && snapshot) {
				try {
					await tracker.endTurn(runtime.meta.id, turn, snapshot, [...claimed]);
				} catch (error) {
					this._log("chat.changes.end_failed", { message: errorMessage(error) });
				}
				await this._refreshChanges(runtime.meta.id);
			}
			if (runtime.running === running) {
				runtime.running = undefined;
			}
			stopped ||= running.cts.token.isCancellationRequested;
			running.cts.dispose();
			this._emit(runtime, { type: "run", run: { running: false } });
			if (stopped) {
				this._addPart(running, { kind: "notice", level: "info", text: "Stopped." });
			}
			void this._persistEnd(running);
			// An answer the closing window cut off stays on the list, for the next start.
			if (!this._disposed) {
				this._trackAnswer(runtime.meta.id, undefined);
			}
			this._recordRemotePreview(runtime);
			// A queued message starts the next turn at once, so only the last turn of a run notifies.
			if (!stopped && runtime.queued.length === 0) {
				const last = running.message.parts.at(-1);
				this._osNotify(runtime, turnEndNotification(running.message.parts), last?.kind === "notice" && last.limit ? "limit" : "turn_end");
			}
			void this._updateAutoContinue(runtime, running.message).catch(error => {
				this._log("chat.auto_continue.failed", { message: errorMessage(error) });
			});
			if (runtime.meta.id !== this._activeId) {
				runtime.finished = true;
			}
			this._broadcastActivity();
			// A finished request moves the subscription windows; providers report them without an event.
			this._scheduleQuotaBroadcast();
		}
	}

	/**
	 * Runs a subagent task. A one-off subagent ends with its report; one started with keepOpen, or continued with
	 * subagentId, keeps its conversation and terminals until close_subagent or the panel closes it.
	 */
	/** A subagent's history is summarized by the same writers and for the same replay limits as this chat's. */
	private _subagentCompaction(model: vscode.LanguageModelChatInformation, compaction: NonNullable<ChatControllerDeps["compaction"]>, token: vscode.CancellationToken): SubagentCompaction {
		const replayTokens = cleaningReplayTokens(model.id, compaction.limits().triggerTokens);
		const targetRatio = compaction.cleaningTarget?.();
		return {
			summarize: compaction.summarize,
			...this._summaryWriters(model),
			...(targetRatio !== undefined ? { targetRatio } : {}),
			...(replayTokens !== undefined ? { replayTokens } : {}),
			workState: (history, part) => this._workState(history, part, token),
			onCompacted: (part, info) => this._log("chat.subagent.compacted", {
				model: model.id, duringRun: info.duringRun, durationMs: info.durationMs, tokensBefore: part.tokensBefore, tokensAfter: part.tokensAfter,
				summarizedMessages: part.summarizedMessages, trimmedRounds: part.trimmedTurn?.rounds ?? 0, method: part.method,
				...(part.fallbackReason ? { fallbackReason: part.fallbackReason } : {}),
			}),
		};
	}

	/** Characters of one tool result the model's provider forwards uncut, so tools that page fit it. */
	private _resultChars(modelId: string): number | undefined {
		try {
			const limit = this._deps.backend.toolResultCharLimit?.(modelId);
			return typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : undefined;
		} catch {
			return undefined;
		}
	}

	private async _runSubagent(
		running: RunningTurn,
		callId: string,
		request: SubagentRequest,
		toolsFor: (owner: { id: string; label: string }, modelId: string) => ChatToolExecutor,
		token: vscode.CancellationToken,
		prepared?: PreparedSubagent,
	): Promise<string> {
		const runtime = running.runtime;
		const { entry: openEntry, model, id: preparedId, background: preparedBackground } = prepared ?? this._subagentFor(runtime, request);
		let entry = openEntry;
		const description = entry?.description ?? request.description;
		const owner = {
			id: entry ? this._subagentOwner(runtime.meta.id, entry.id) : `subagent:${callId}`,
			label: `Subagent: ${oneLine(description, SUBAGENT_LABEL_MAX_CHARS)}`,
		};
		let history: ChatMessage[] | undefined;
		let lastActivity: string | undefined;
		if (entry) {
			entry.running = true;
			entry.task = oneLine(request.prompt, SUBAGENT_TASK_MAX_CHARS);
			entry.activity = undefined;
			entry.lastActivity = undefined;
			entry.state = undefined;
			entry.idleTurns = 0;
			entry.updatedAt = Date.now();
			this._emitSubagents(runtime);
		}
		const withId = (run: ChatSubagentRun): ChatSubagentRun => entry ? { ...run, subagentId: entry.id } : run;
		const files = new SubagentFiles();
		const executor = toolsFor(owner, model.id);
		const source = this._deps.tools;
		const wrapped: ChatToolExecutor = {
			get tools() { return executor.tools; },
			invoke: async (name, input, toolToken, toolCallId) => {
				const run = () => executor.invoke(name, input, toolToken, toolCallId);
				if (!source.isReadOnly?.(name)) {
					const written = source.writtenPaths?.(name, input) ?? [];
					await files.capture(written);
					// Terminal commands do not expose their written paths.
					return written.length > 0 ? run() : files.during(run);
				}
				if (name === "read_file") {
					await files.watch(readPaths(input));
				}
				return run();
			},
		};
		const fileReport = () => files.report(vscode.workspace.workspaceFolders?.map(folder => folder.uri.fsPath) ?? []);
		const cts = new vscode.CancellationTokenSource();
		const link = token.onCancellationRequested(() => cts.cancel());
		if (token.isCancellationRequested) {
			cts.cancel();
		}
		const subagentId = entry?.id ?? preparedId;
		const control: RunningSubagent = { ...(subagentId ? { id: subagentId } : {}), callId, inbox: [], cts };
		runtime.runningSubagents.set(callId, control);
		try {
			const memory = await this._memoryContext(request.prompt, entry?.history ?? [], true);
			const given = request.files?.length ? await this._taskFiles(request.files, wrapped, model, cts.token) : undefined;
			let checked: string | undefined;
			const result = await runChatSubagent({
				backend: this._deps.backend,
				model,
				request: { ...request, description, ...(given ? { prompt: `${request.prompt}\n\n${given}` } : {}) },
				callId,
				verify: async (attempt, onStart) => {
					const changed = await files.changed();
					if (changed.length === 0 || !this._deps.autoChecks) {
						return undefined;
					}
					const answer = await this._deps.autoChecks(changed, cts.token, names => onStart(`Checking the changes: ${names.join(", ")}…`)).catch(error => {
						this._log("chat.subagent.check_failed", { message: errorMessage(error) });
						return undefined;
					});
					if (!answer?.failures) {
						return answer;
					}
					// The same errors again mean the subagent left them on purpose or cannot repair them.
					const repeated = checked === answer.failures;
					checked = answer.failures;
					this._log("chat.subagent.check_feedback", { attempt, repeated });
					return repeated ? { summary: answer.summary } : { summary: answer.summary, feedback: checkFeedback(answer.failures, runtime.runningSubagents.size > 1) };
				},
				conversationId: running.sessionId,
				tools: wrapped,
				token: cts.token,
				inbox: () => control.inbox.splice(0),
				system: await this._systemPrompt({ forSubagent: true }),
				hostContext: this._turnContext(),
				...(memory ? { memory } : {}),
				...(entry ? { history: entry.history, invocationId: `chat-subagent-${runtime.meta.id}-${entry.id}` } : {}),
				cleaningBudget: this._deps.compaction?.cleaningBudget?.() ?? 0,
				...(this._deps.compaction ? { compaction: this._subagentCompaction(model, this._deps.compaction, cts.token) } : {}),
				onHistory: value => {
					history = value;
				},
				onUpdate: run => {
					this._emit(runtime, { type: "subagent", messageId: running.message.id, run: withId(run) });
					const activity = subagentActivity(run);
					if (activity !== undefined) {
						lastActivity = activity;
					}
					if (entry) {
						entry.activity = activity;
						this._emitSubagents(runtime);
					}
				},
				onFinish: run => {
					this._log("chat.subagent.finished", { model: model.id, status: run.status, steps: run.totalSteps ?? run.steps.length, durationMs: run.durationMs, open: entry !== undefined });
					const activity = subagentActivity(run);
					if (activity !== undefined) {
						lastActivity = activity;
					}
					this._addPart(running, { kind: "subagent", ...withId(run) });
				},
			});
			// From here a message can no longer reach the run; one that came while it finished is named, not lost.
			runtime.runningSubagents.delete(callId);
			const unread = control.inbox.splice(0);
			const unreadNote = unread.length > 0
				? `\n\n[It finished before it read ${unread.length === 1 ? "your message" : `your ${unread.length} messages`}: ${oneLine(unread.join(" / "), 300)}]`
				: "";
			const report = result.report + unreadNote + await fileReport();
			if (!entry) {
				return report;
			}
			entry.report = report.slice(0, SUBAGENT_REPORT_MAX_CHARS);
			if (entry.autoKept) {
				if (!request.keepOpen) {
					runtime.subagents.delete(entry.id);
					this._closeSubagentTerminals(runtime, this._subagentOwner(runtime.meta.id, entry.id));
					this._log("chat.subagent.auto_closed", { id: entry.id, reason: "finished" });
					return `${report}\n\n[Subagent ${entry.id} finished and was closed.]`;
				}
				entry.autoKept = false;
				entry.idleTurns = 0;
			}
			return `${report}\n\n[Subagent ${entry.id} is still open with its context. Send it a follow-up with subagent { subagentId: "${entry.id}", prompt }, or close it with close_subagent once its work is accepted.]`;
		} catch (error) {
			runtime.runningSubagents.delete(callId);
			const report = await fileReport();
			const parentCancelled = token.isCancellationRequested;
			const userStopped = control.userStopped === true && !parentCancelled;
			const stopped = error instanceof vscode.CancellationError || cts.token.isCancellationRequested || parentCancelled || userStopped;
			const state = stopped ? "stopped" : "failed";
			const failure = stopped
				? "Stopped by the user."
				: oneLine(errorMessage(error).split(/\r?\n/, 1)[0] ?? "", SUBAGENT_REPORT_MAX_CHARS) || "Failed.";
			let autoKeptId: string | undefined;
			let blockedByLimit = false;
			if (history && history.length > 0) {
				if (entry) {
					entry.state = state;
					entry.report = failure;
					entry.lastActivity = lastActivity;
					entry.updatedAt = Date.now();
					if (entry.autoKept) {
						autoKeptId = entry.id;
					}
					this._log("chat.subagent.kept", { id: entry.id, state, background: preparedBackground === true });
				} else {
					const evicted = runtime.subagents.size >= MAX_OPEN_SUBAGENTS ? this._oldestAutoKept(runtime) : undefined;
					if (runtime.subagents.size >= MAX_OPEN_SUBAGENTS && !evicted) {
						blockedByLimit = true;
					} else {
						if (evicted) {
							runtime.subagents.delete(evicted.id);
							this._closeSubagentTerminals(runtime, this._subagentOwner(runtime.meta.id, evicted.id));
							this._log("chat.subagent.auto_closed", { id: evicted.id, reason: "limit" });
						}
						const id = preparedId ?? this._newSubagentId(runtime);
						const now = Date.now();
						const created: OpenSubagent = {
							id,
							description,
							modelId: model.id,
							modelName: model.name,
							createdAt: now,
							updatedAt: now,
							task: oneLine(request.prompt, SUBAGENT_TASK_MAX_CHARS),
							report: failure,
							history,
							state,
							autoKept: true,
							idleTurns: 0,
							...(lastActivity ? { lastActivity } : {}),
						};
						runtime.subagents.set(id, created);
						entry = created;
						autoKeptId = id;
						this._log("chat.subagent.kept", { id, state, background: preparedBackground === true });
					}
				}
			}
			if (stopped) {
				if (userStopped) {
					const suffix = autoKeptId
						? autoKeptNote(autoKeptId)
						: openEntry
							? ` Subagent ${openEntry.id} is still open; send it a follow-up or close it with close_subagent.`
							: blockedByLimit
								? subagentNotKeptNote()
								: "";
					throw new Error(`The user stopped this subagent.${suffix}${report}`, { cause: error });
				}
				const note = autoKeptId ? autoKeptNote(autoKeptId) : blockedByLimit ? subagentNotKeptNote() : "";
				if (error instanceof Error) {
					error.message += `${note}${report}`;
				}
				throw error;
			}
			const suffix = autoKeptId
				? autoKeptNote(autoKeptId)
				: openEntry
					? ` Subagent ${openEntry.id} is still open; send it a follow-up or close it with close_subagent.`
					: blockedByLimit
						? subagentNotKeptNote()
						: "";
			throw new Error(`${errorMessage(error)}${suffix}${report}`, { cause: error });
		} finally {
			runtime.runningSubagents.delete(callId);
			link.dispose();
			cts.dispose();
			if (entry) {
				entry.running = false;
				entry.activity = undefined;
				entry.updatedAt = Date.now();
				if (history) {
					entry.history = history;
				}
				await this._persistSubagents(runtime);
				this._emitSubagents(runtime);
			}
			if (!openEntry) {
				// Its running commands (servers, builds) stay; idle and hung terminals go with the run.
				this._closeSubagentTerminals(runtime, owner.id);
			}
		}
	}

	/** The open subagent a request continues or opens, and the model it runs on; throws what the model should fix. */
	private _subagentFor(runtime: SessionRuntime, request: SubagentRequest): PreparedSubagent {
		if (request.subagentId) {
			const entry = runtime.subagents.get(request.subagentId);
			if (!entry) {
				const open = [...runtime.subagents.keys()].join(", ");
				throw new Error(`No open subagent "${request.subagentId}". ${open ? `Open subagents: ${open}.` : "No subagent is open in this chat."}`);
			}
			if (entry.running) {
				throw new Error(`Subagent ${entry.id} is still working on a task; wait for its report.`);
			}
			// No run is started that the provider would only stop at its limit.
			const blocked = this._deps.subagentBlocked?.(entry.modelId);
			if (blocked) {
				throw new Error(`${subagentLimitMessage(blocked, this._deps.subagentModels?.() ?? [])} Subagent ${entry.id} stays open; send it the task again after the reset, or close it.`);
			}
			// Its history is ours, so it carries over to another subscription of the same model.
			const standIn = this._deps.subagentStandIn?.(entry.modelId);
			const moved = standIn ? this._models.find(candidate => candidate.id === standIn) : undefined;
			if (moved) {
				this._log("chat.subagent.moved", { from: entry.modelId, to: moved.id });
				entry.modelId = moved.id;
				entry.modelName = moved.name;
			}
			const model = this._models.find(candidate => candidate.id === entry.modelId);
			if (!model) {
				throw new Error(`${entry.modelName} is not available right now; close ${entry.id} and start a new subagent.`);
			}
			return { entry, model };
		}
		const wanted = request.model;
		const model = wanted ? this._models.find(candidate => candidate.id === wanted.id) : undefined;
		if (!model) {
			throw new Error(`${wanted?.label ?? "The subagent model"} is not available right now; choose another subagent model.`);
		}
		if (!request.keepOpen) {
			return { model };
		}
		if (runtime.subagents.size >= MAX_OPEN_SUBAGENTS) {
			const open = [...runtime.subagents.values()].map(entry => `${entry.id} (${entry.description})`).join(", ");
			throw new Error(`This chat already keeps ${MAX_OPEN_SUBAGENTS} subagents open: ${open}. Close one with close_subagent first.`);
		}
		const id = this._newSubagentId(runtime);
		const now = Date.now();
		const entry: OpenSubagent = { id, description: request.description, modelId: model.id, modelName: model.name, createdAt: now, updatedAt: now, task: "", history: [] };
		runtime.subagents.set(id, entry);
		this._log("chat.subagent.opened", { model: model.id });
		return { entry, model };
	}

	/** Terminal owner of an open subagent; chat ids keep the short subagent ids of different chats apart. */
	private _subagentOwner(sessionId: string, subagentId: string): string {
		return `subagent:${sessionId}/${subagentId}`;
	}

	private _newSubagentId(runtime: SessionRuntime): string {
		let id: string;
		do {
			id = `sa-${randomUUID().slice(0, 4)}`;
		} while (runtime.subagents.has(id));
		return id;
	}

	/** The auto-kept subagent that waited longest since it was kept, so a full chat makes room for a new one. */
	private _oldestAutoKept(runtime: SessionRuntime): OpenSubagent | undefined {
		let oldest: OpenSubagent | undefined;
		for (const entry of runtime.subagents.values()) {
			if (!entry.autoKept || entry.running) {
				continue;
			}
			if (!oldest || entry.createdAt < oldest.createdAt) {
				oldest = entry;
			}
		}
		return oldest;
	}

	/** Counts a turn without a follow-up for every idle auto-kept subagent and closes the ones kept too long. */
	private async _expireIdleSubagents(runtime: SessionRuntime): Promise<void> {
		let changed = false;
		const expired: OpenSubagent[] = [];
		for (const entry of runtime.subagents.values()) {
			if (!entry.autoKept || entry.running) {
				continue;
			}
			entry.idleTurns = (entry.idleTurns ?? 0) + 1;
			changed = true;
			if (entry.idleTurns > AUTO_KEPT_SUBAGENT_TURNS) {
				expired.push(entry);
			}
		}
		if (!changed) {
			return;
		}
		for (const entry of expired) {
			runtime.subagents.delete(entry.id);
			this._closeSubagentTerminals(runtime, this._subagentOwner(runtime.meta.id, entry.id));
			this._log("chat.subagent.auto_closed", { id: entry.id, reason: "idle" });
		}
		await this._persistSubagents(runtime);
		if (expired.length > 0) {
			this._emitSubagents(runtime);
		}
	}

	/** A subagent task in another project's window; its card shows that chat's tool calls and text. */
	private async _runRemoteSubagent(running: RunningTurn, callId: string, request: SubagentRequest, token: vscode.CancellationToken, onWaiting?: (waiting: string | undefined) => void): Promise<string> {
		const runtime = running.runtime;
		const from = runtime.meta.delegatedFrom ?? running.delegated;
		if (from && (from.depth ?? 1) >= REMOTE_TASK_MAX_DEPTH) {
			throw new Error(`This chat runs a task that project "${from.project}" handed back, so it cannot hand tasks on. Do the work here, or report back what is needed.`);
		}
		const tasks = this._deps.remoteTasks;
		if (!tasks || !this._remoteEnabled()) {
			throw new Error("Remote is off in this window, so tasks cannot go to other projects. The user can turn it on with \"SubHarness: Turn Remote On or Off\". No subagent was started.");
		}
		return tasks.run(request, {
			callId,
			sessionId: runtime.meta.id,
			onUpdate: run => this._emit(runtime, { type: "subagent", messageId: running.message.id, run }),
			onFinish: run => {
				this._log("chat.subagent.finished", { model: "remote", status: run.status, steps: run.totalSteps ?? run.steps.length, durationMs: run.durationMs, open: run.subagentId !== undefined });
				this._addPart(running, { kind: "subagent", ...run });
			},
			...(onWaiting ? { onWaiting } : {}),
			// A chat that runs a task may hand one back to the window that sent it, and to no other.
			...(from ? { replyTo: { project: from.project, machine: from.machine, ...(from.ref ? { ref: from.ref } : {}), depth: (from.depth ?? 1) + 1 } } : {}),
		}, token);
	}

	/** Stops one running subagent; the parent turn and its other subagents keep going. */
	private _stopSubagent(runtime: SessionRuntime, callId: string | undefined, subagentId: string | undefined): void {
		const control = [...runtime.runningSubagents.values()].find(candidate =>
			(callId !== undefined && candidate.callId === callId) || (subagentId !== undefined && candidate.id === subagentId));
		if (!control) {
			return;
		}
		control.userStopped = true;
		control.cts.cancel();
		this._log("chat.subagent.user_stopped", { callId: control.callId, ...(control.id ? { subagentId: control.id } : {}) });
	}

	/** Closes an open subagent of a chat: its context and idle terminals go. Throws when it cannot be closed. */
	private async _closeSubagent(runtime: SessionRuntime, subagentId: string): Promise<string> {
		if (subagentId.startsWith(REMOTE_SUBAGENT_PREFIX)) {
			if (!this._deps.remoteTasks) {
				return `Stopped following ${subagentId}; its chat stays in the other project.`;
			}
			return this._deps.remoteTasks.close(subagentId);
		}
		const entry = runtime.subagents.get(subagentId);
		if (!entry) {
			throw new Error(`No open subagent "${subagentId}".`);
		}
		if (entry.running) {
			throw new Error(`Subagent ${subagentId} is still working; close it after its report.`);
		}
		runtime.subagents.delete(subagentId);
		this._closeSubagentTerminals(runtime, this._subagentOwner(runtime.meta.id, subagentId));
		await this._persistSubagents(runtime);
		this._emitSubagents(runtime);
		this._log("chat.subagent.closed", { tasks: entry.history.filter(message => message.role === "user").length });
		return `Closed subagent ${subagentId}.`;
	}

	private async _loadSubagents(sessionId: string): Promise<OpenSubagent[]> {
		try {
			return await this._deps.store.loadSubagents(sessionId);
		} catch (error) {
			this._log("chat.subagent.load_failed", { message: errorMessage(error) });
			return [];
		}
	}

	private async _persistSubagents(runtime: SessionRuntime): Promise<void> {
		const stored: StoredSubagent[] = [...runtime.subagents.values()].map(({ running: _running, activity: _activity, ...entry }) => ({ ...entry }));
		const save = async (): Promise<void> => {
			try {
				await this._deps.store.saveSubagents(runtime.meta.id, stored);
			} catch (error) {
				this._log("chat.subagent.persist_failed", { message: errorMessage(error) });
			}
		};
		runtime.subagentPersistence = (runtime.subagentPersistence ?? Promise.resolve()).then(save);
		await runtime.subagentPersistence;
	}

	private _subagentViews(runtime: SessionRuntime): ChatOpenSubagent[] {
		return [...runtime.subagents.values()].map(entry => {
			const status = entry.running ? "running" : entry.state ?? "idle";
			const activity = entry.running ? entry.activity : entry.state ? entry.lastActivity : undefined;
			return {
				id: entry.id,
				description: entry.description,
				modelName: entry.modelName,
				status,
				task: entry.task,
				...(activity ? { activity } : {}),
				...(entry.report ? { report: oneLine(entry.report, SUBAGENT_ACTIVITY_MAX_CHARS) } : {}),
				updatedAt: entry.updatedAt,
			};
		});
	}

	private _emitSubagents(runtime: SessionRuntime): void {
		this._emit(runtime, { type: "subagents", sessionId: runtime.meta.id, subagents: this._subagentViews(runtime) });
	}

	private _now(): number {
		return this._deps.now?.() ?? Date.now();
	}

	private _setTimer(callback: () => void, ms: number): { dispose(): void } {
		if (this._deps.setTimer) {
			return this._deps.setTimer(callback, ms);
		}
		const handle = setTimeout(callback, ms);
		return { dispose: () => clearTimeout(handle) };
	}

	/** After a turn: a 5-hour limit schedules the continuation of its answer, any other ending clears it. */
	private async _updateAutoContinue(runtime: SessionRuntime, answer: ChatMessage): Promise<void> {
		const previous = runtime.autoAttempt;
		runtime.autoAttempt = undefined;
		const sessionId = runtime.meta.id;
		const last = answer.parts.at(-1);
		const resetAt = last?.kind === "notice" && last.limit?.kind === "limit" ? last.limit.resetAt : undefined;
		const now = this._now();
		if (resetAt === undefined) {
			this._clearAutoTimer(sessionId);
			if (runtime.meta.autoContinue) {
				await this._storeAutoContinue(sessionId, null);
			}
			return;
		}
		const attempts = previous === undefined ? 0 : Math.min(previous + 1, AUTO_CONTINUE_MAX_ATTEMPTS);
		// A reset within hours continues on its own; a weekly one days away waits until the user ticks the box.
		const soon = resetAt - now <= AUTO_CONTINUE_HORIZON_MS;
		const enabled = soon && attempts < AUTO_CONTINUE_MAX_ATTEMPTS;
		const entry = { messageId: answer.id, at: Math.max(resetAt, now) + AUTO_CONTINUE_DELAY_MS, enabled, attempts };
		await this._storeAutoContinue(sessionId, entry);
		if (enabled) {
			this._scheduleAutoContinue(sessionId, entry.at);
			this._log("chat.auto_continue.scheduled", { at: entry.at, attempts });
		} else {
			this._clearAutoTimer(sessionId);
			this._log("chat.auto_continue.cancelled", { reason: soon ? "attempts" : "far-reset", attempts, at: entry.at });
		}
	}

	private async _storeAutoContinue(sessionId: string, value: ChatSessionMeta["autoContinue"] | null): Promise<void> {
		const meta = await this._deps.store.updateMeta(sessionId, { autoContinue: value }).catch(error => {
			this._log("chat.auto_continue.persist_failed", { message: errorMessage(error) });
			return undefined;
		});
		const runtime = this._runtimes.get(sessionId);
		if (meta && runtime) {
			runtime.meta = meta;
			this._emit(runtime, { type: "session", session: meta });
		}
	}

	private _scheduleAutoContinue(sessionId: string, at: number): void {
		this._clearAutoTimer(sessionId);
		if (this._disposed) {
			return;
		}
		const delay = Math.min(MAX_TIMER_MS, Math.max(0, at - this._now()));
		this._autoTimers.set(sessionId, this._setTimer(() => {
			this._autoTimers.delete(sessionId);
			void this._fireAutoContinue(sessionId).catch(error => {
				this._log("chat.auto_continue.failed", { message: errorMessage(error) });
			});
		}, delay));
	}

	private _clearAutoTimer(sessionId: string): void {
		this._autoTimers.get(sessionId)?.dispose();
		this._autoTimers.delete(sessionId);
	}

	/** Continues the limited answer once its window reset, like Retry, also in a chat that is not shown. */
	private async _fireAutoContinue(sessionId: string): Promise<void> {
		if (this._disposed) {
			return;
		}
		const meta = await this._deps.store.get(sessionId);
		const entry = meta?.autoContinue;
		if (!meta || !entry?.enabled) {
			this._log("chat.auto_continue.skipped", { reason: "off" });
			return;
		}
		if (entry.at - this._now() > AUTO_CONTINUE_CATCH_UP_MS) {
			// The timer was clamped or fired early; wait for the rest.
			this._scheduleAutoContinue(sessionId, entry.at);
			return;
		}
		let runtime: SessionRuntime | undefined;
		// Serialized with chat switches, so opening this chat meanwhile cannot load it twice.
		await this._switchSession(async () => {
			runtime = await this._runtime(meta);
		});
		if (!runtime || this._disposed) {
			return;
		}
		const answer = runtime.messages.at(-1);
		if (runtime.busy || runtime.running || runtime.preparing || answer?.id !== entry.messageId) {
			this._log("chat.auto_continue.skipped", { reason: "chat-changed" });
			await this._storeAutoContinue(sessionId, null);
			return;
		}
		await this._ensureModels();
		// The chat's model, so a model the user picked for this chat meanwhile goes on with the task.
		const modelId = [runtime.meta.modelId, answer.modelId, this._selectedModelId]
			.find((id): id is string => id !== undefined && this._models.some(model => model.id === id));
		if (!modelId) {
			this._log("chat.auto_continue.skipped", { reason: "no-model" });
			return;
		}
		await this._storeAutoContinue(sessionId, null);
		this._log("chat.auto_continue.started", { model: modelId, attempts: entry.attempts, active: sessionId === this._activeId });
		runtime.autoAttempt = entry.attempts;
		try {
			await this._continueAnswer(runtime, entry.messageId, modelId);
		} finally {
			runtime.autoAttempt = undefined;
		}
	}

	/** The limit card's checkbox; switching it back on also resets the attempts. */
	private async _setAutoContinueEnabled(sessionId: string, messageId: string, enabled: boolean): Promise<void> {
		const entry = (await this._deps.store.get(sessionId))?.autoContinue;
		if (!entry || entry.messageId !== messageId || entry.enabled === enabled) {
			return;
		}
		if (!enabled) {
			this._clearAutoTimer(sessionId);
			await this._storeAutoContinue(sessionId, { ...entry, enabled: false });
			this._log("chat.auto_continue.cancelled", { reason: "unchecked" });
			return;
		}
		const next = { ...entry, enabled: true, attempts: 0, at: Math.max(entry.at, this._now() + AUTO_CONTINUE_CATCH_UP_MS) };
		await this._storeAutoContinue(sessionId, next);
		this._scheduleAutoContinue(sessionId, next.at);
		this._log("chat.auto_continue.scheduled", { at: next.at, attempts: 0 });
	}

	/** Schedules the continuations stored before a reload; ones due over a day ago are dropped. */
	private async _restoreAutoContinue(): Promise<void> {
		for (const meta of await this._deps.store.list()) {
			const entry = meta.autoContinue;
			if (this._disposed) {
				return;
			}
			if (!entry?.enabled || this._autoTimers.has(meta.id)) {
				continue;
			}
			const now = this._now();
			if (entry.at < now - AUTO_CONTINUE_STALE_MS) {
				await this._storeAutoContinue(meta.id, null);
				this._log("chat.auto_continue.cancelled", { reason: "stale" });
				continue;
			}
			this._scheduleAutoContinue(meta.id, Math.max(entry.at, now + AUTO_CONTINUE_CATCH_UP_MS));
			this._log("chat.auto_continue.scheduled", { at: entry.at, attempts: entry.attempts, restored: true });
		}
	}

	/** Closes the idle terminals of a subagent that is gone; the chat learns how its running commands end. */
	private _closeSubagentTerminals(runtime: SessionRuntime, owner: string): void {
		runtime.commands.transfer(owner, `chat:${runtime.meta.id}`);
		this._closeTerminals(owner);
	}

	private _closeTerminals(owner: string): void {
		try {
			this._deps.terminals?.closeOwner(owner);
		} catch (error) {
			this._log("chat.terminals.close_failed", { owner, message: errorMessage(error) });
		}
	}

	/** The first user message names the chat; an edit may rename it. */
	private async _refreshSessionMeta(runtime: SessionRuntime): Promise<void> {
		const updated = await this._deps.store.get(runtime.meta.id).catch(() => undefined);
		if (!updated) {
			return;
		}
		runtime.meta = updated;
		this._emit(runtime, { type: "session", session: updated });
	}

	private _addPart(running: RunningTurn, part: ChatStructuredPart): void {
		this._flushDelta(running);
		running.message.parts.push(part);
		this._persistFinishedParts(running);
		this._emit(running.runtime, { type: "partAdded", messageId: running.message.id, part: viewPart(part, true) });
	}

	private _turnContext(): string | undefined {
		try {
			return this._deps.prompt?.turnContext();
		} catch (error) {
			this._log("chat.prompt.context_failed", { message: errorMessage(error) });
			return undefined;
		}
	}

	private _canReviewMemory(): boolean {
		const names = new Set(this._deps.tools.tools.map(tool => tool.name));
		return this._deps.memory?.review !== undefined && Object.values(MEMORY_TOOL_NAMES).every(name => names.has(name));
	}

	/**
	 * The memory clean-up the user asked for goes with this request, the only one of its chat. One that is due runs as a
	 * task of its own, so the request here gets only a notice. A failure leaves the turn without either.
	 */
	private async _memoryReview(runtime: SessionRuntime, chatModel: vscode.LanguageModelChatInformation): Promise<ChatMemoryReview | undefined> {
		const requested = this._memoryReviews.delete(runtime.meta.id);
		if (!this._canReviewMemory() || (!requested && this._memoryReviewRun)) {
			return undefined;
		}
		try {
			const review = await this._deps.memory?.review?.(requested);
			if (!review || requested) {
				if (review) {
					this._log("chat.memory.review", { requested });
				}
				return review;
			}
			const model = this._memoryReviewModel(chatModel);
			this._log("chat.memory.review", { requested, model: model.id });
			void this._runMemoryReview(model, review);
			return { text: "", ...(review.notice ? { notice: `${review.notice} Model: ${model.name}.` } : {}) };
		} catch (error) {
			this._log("chat.memory.review_failed", { message: errorMessage(error) });
			return undefined;
		}
	}

	/** The model of the setting, else the first subagent model (they are listed cheapest first), else the chat's own. */
	private _memoryReviewModel(chatModel: vscode.LanguageModelChatInformation): vscode.LanguageModelChatInformation {
		const choices = [this._deps.memoryReviewModel?.().trim() ?? "", ...(this._deps.subagentModels?.() ?? []).map(option => option.id)];
		for (const id of choices) {
			const model = id ? this._models.find(candidate => candidate.id === id) : undefined;
			if (model) {
				return model;
			}
		}
		return chatModel;
	}

	/** Cleans up the memory beside the chat, with the memory tools and tools that only read. */
	private async _runMemoryReview(model: vscode.LanguageModelChatInformation, review: ChatMemoryReview): Promise<void> {
		const cts = new vscode.CancellationTokenSource();
		this._memoryReviewRun = cts;
		const timer = setTimeout(() => cts.cancel(), MEMORY_REVIEW_TIMEOUT_MS);
		const callId = `memory-review-${randomUUID()}`;
		const source = this._deps.tools;
		const allowed = new Set<string>([...Object.values(MEMORY_TOOL_NAMES), ...MEMORY_REVIEW_READ_TOOLS]);
		const startedAt = Date.now();
		let failure: string | undefined;
		try {
			const result = await runChatSubagent({
				backend: this._deps.backend,
				model,
				request: { description: "Shared memory review", prompt: review.text },
				callId,
				conversationId: callId,
				token: cts.token,
				tools: {
					get tools() { return source.tools.filter(tool => allowed.has(tool.name)); },
					invoke: async (name, input, token, toolCallId) => {
						if (!allowed.has(name)) {
							return { text: `Tool "${name}" is not part of this task.`, isError: true };
						}
						// Nobody watches this task, so a call that would need the user's approval is refused.
						const run = () => source.invoke(name, input, token, { callId: toolCallId, resultChars: this._resultChars(model.id), approve: async () => false });
						return review.guard && (name === MEMORY_TOOL_NAMES.store || name === MEMORY_TOOL_NAMES.delete) ? review.guard(input, run) : run();
					},
				},
				system: await this._systemPrompt(),
				hostContext: this._turnContext(),
				cleaningBudget: this._deps.compaction?.cleaningBudget?.() ?? 0,
				...(this._deps.compaction ? { compaction: this._subagentCompaction(model, this._deps.compaction, cts.token) } : {}),
				onUpdate: () => undefined,
				onFinish: () => undefined,
			});
			this._log("chat.memory.review_report", { report: oneLine(result.report, 500) });
		} catch (error) {
			failure = this._disposed ? "the window closed" : cts.token.isCancellationRequested ? "it took too long" : errorMessage(error);
		} finally {
			clearTimeout(timer);
			cts.dispose();
			this._memoryReviewRun = undefined;
		}
		if (this._disposed) {
			return;
		}
		const outcome = await review.outcome?.().catch(() => undefined);
		this._log(failure ? "chat.memory.review_failed" : "chat.memory.review_done", {
			model: model.id, durationMs: Date.now() - startedAt, ...(outcome ? { outcome } : {}), ...(failure ? { message: failure } : {}),
		});
		const changes = outcome ? `: ${outcome}` : "";
		void this._deps.notify?.(failure
			? `The clean-up of the shared memory by ${model.name} stopped early (${oneLine(failure, 160)})${changes}.`
			: `${model.name} cleaned up the shared memory${changes}. "SubHarness: Restore Shared Memory" brings entries back.`, "Open Chat").catch(() => undefined);
	}

	/** The files the main agent named for a task, as read_file shows them, within a share of the subagent's window. */
	private async _taskFiles(files: readonly string[], tools: ChatToolExecutor, model: vscode.LanguageModelChatInformation, token: vscode.CancellationToken): Promise<string> {
		const budget = Math.min(TASK_FILES_MAX_CHARS, model.maxInputTokens > 0 ? Math.floor(model.maxInputTokens * TASK_FILES_WINDOW_SHARE * 3) : TASK_FILES_MAX_CHARS);
		const blocks: string[] = [];
		let chars = 0;
		for (const file of files) {
			const range = /^(.*?):(\d+)(?:-(\d+))?$/.exec(file);
			const input = range ? { filePath: range[1], startLine: Number(range[2]), endLine: Number(range[3] ?? range[2]) } : { filePath: file };
			if (token.isCancellationRequested) {
				throw new vscode.CancellationError();
			}
			const result = await tools.invoke("read_file", input, token).catch(error => ({ text: errorMessage(error), isError: true }));
			const text = chars + result.text.length > budget ? `File: ${file} is not included, the task is long enough; read it yourself.` : result.text;
			chars += text.length;
			blocks.push(text);
		}
		return `<files>\n${blocks.join("\n\n")}\n</files>`;
	}

	/** Retrieves memory the earlier messages do not show yet; a failure leaves the turn without memory. */
	private async _memoryContext(text: string, messages: readonly ChatMessage[], forSubagent = false): Promise<ChatMemoryContext | undefined> {
		const memory = this._deps.memory;
		if (!memory) {
			return undefined;
		}
		const start = activeCompaction(messages)?.start ?? 0;
		const known = new Map<string, string>();
		for (const message of messages.slice(start)) {
			for (const revision of message.memoryRevisions ?? []) {
				known.set(revision.id, revision.revision);
			}
		}
		try {
			const context = await memory.context(text, known, { index: !forSubagent });
			if (context) {
				const entries = context.revisions.filter(revision => revision.id !== MEMORY_INDEX_ID).length;
				this._log("chat.memory.context", { entries, index: context.revisions.length > entries, chars: context.text.length });
			}
			return context;
		} catch (error) {
			this._log("chat.memory.context_failed", { message: errorMessage(error) });
			return undefined;
		}
	}

	private async _systemPrompt(options?: { subagents?: boolean; forSubagent?: boolean }): Promise<string | undefined> {
		try {
			return await this._deps.prompt?.systemPrompt(options);
		} catch (error) {
			this._log("chat.prompt.system_failed", { message: errorMessage(error) });
			return undefined;
		}
	}

	/** What the turn's first request spends its tokens on, for Session Quality and the log; never fails the turn. */
	private _recordBreakdown(
		running: RunningTurn,
		model: vscode.LanguageModelChatInformation,
		history: readonly ChatMessage[],
		sent: readonly ChatMessage[],
		system: string | undefined,
		tools: readonly vscode.LanguageModelChatTool[],
		fixedTokens: number,
	): void {
		try {
			const event = chatRequestBreakdown(sent, system, tools, {
				conversationId: running.sessionId,
				modelId: model.id,
				imageInput: model.capabilities?.imageInput === true,
				// The last report covers the history before this turn's cleaning.
				scale: providerTokenScale(history, fixedTokens),
			});
			this._log("chat.request.breakdown", {
				model: model.id,
				total: event.total,
				...event.tokens,
				scale: event.scale,
				messages: event.messages,
				stubbedResults: event.stubbedResults,
				shortenedArguments: event.shortenedArguments,
			});
			this._deps.compaction?.onRequestBreakdown?.(event);
		} catch (error) {
			this._log("chat.request.breakdown_failed", { message: errorMessage(error) });
		}
	}

	/**
	 * A request over the model's ceiling first cleans the history: stale tool results become stubs, then older turns
	 * are summarized until the chat is at `llamacpp.chat.cleaningTarget` of the budget. The ceiling is
	 * CONTEXT_CLEANING_TRIGGER_RATIO of the model's context window, or llamacpp.chatContextBudget when lower. A new
	 * request is measured before it is sent, a running turn before each later tool round (`during`); then the summary
	 * may also cover the answer's earlier rounds. The next request starts the provider's session again from the cleaned
	 * history, so the cache is rebuilt once per cleaning. `during.manual` is /compact: it runs below the ceiling and
	 * with self-cleaning turned off.
	 */
	private async _cleanContext(
		running: RunningTurn,
		model: vscode.LanguageModelChatInformation,
		history: readonly ChatMessage[],
		fixedTokens: number,
		during?: { scale?: number; manual?: boolean },
	): Promise<ChatPart[]> {
		const compaction = this._deps.compaction;
		const configured = compaction?.cleaningBudget?.() ?? 0;
		const budget = modelCleaningBudget(during?.manual && configured <= 0 ? CONTEXT_CLEANING_MAX_BUDGET : configured, model);
		if (!compaction || budget <= 0) {
			return [];
		}
		// The first request after a cleaning replays the history into a new session; a native agent's within the switch limit.
		const replayTokens = cleaningReplayTokens(model.id, compaction.limits().triggerTokens);
		const targetRatio = compaction.cleaningTarget?.();
		const plan = planContextCleaning(history, {
			budgetTokens: budget, fixedTokens,
			...(targetRatio !== undefined ? { targetRatio } : {}),
			...(replayTokens !== undefined ? { replayTokens } : {}),
			...(during ? { duringTurn: true, ...(during.manual ? { manual: true } : {}), ...(during.scale !== undefined ? { scale: during.scale } : {}) } : {}),
		});
		if (!plan) {
			return [];
		}
		const token = running.cts.token;
		const startedAt = Date.now();
		const scaled = (tokens: number): number => Math.round(tokens * plan.scale);
		if (during && running.cleaningRetryAt !== undefined && scaled(plan.tokensBefore) < running.cleaningRetryAt) {
			return [];
		}
		let part: ChatCompactionPart | undefined;
		let summarizing = false;
		try {
			part = await summarizeCleaning(history, plan, {
				fixedTokens, summarize: compaction.summarize, token,
				...this._summaryWriters(model),
				transcriptPath: this._deps.store.logPath(running.sessionId),
				workState: written => this._workState(history, written, token),
				...(during ? { runningAnswer: true } : {}),
				onStart: () => {
					summarizing = true;
					this._emit(running.runtime, { type: "run", run: { running: true, detail: CLEANING_DETAIL } });
				},
			});
		} catch (error) {
			if (token.isCancellationRequested) {
				throw error instanceof vscode.CancellationError ? error : new vscode.CancellationError();
			}
			this._log("chat.cleaning.summary_failed", { message: errorMessage(error) });
		} finally {
			if (summarizing && !token.isCancellationRequested) {
				this._emit(running.runtime, { type: "run", run: { running: true } });
			}
		}
		part ??= plan.newStale > 0 || plan.newStaleMemoryIndex > 0 || plan.freshArguments.length > 0 ? staleOnlyCompaction(history, plan) : undefined;
		if (!part || !cleaningPaysOff(part, during?.manual ? part.tokensBefore : budget)) {
			if (during) {
				// Every later round would plan the same cleaning again; it is retried once the chat grows by the saving it needs.
				running.cleaningRetryAt = scaled(plan.tokensBefore) + Math.floor(budget * CONTEXT_CLEANING_MIN_SAVING_RATIO);
			}
			this._log("chat.cleaning.skipped", {
				reason: part ? "small_saving" : "nothing_to_clean",
				...(during?.manual ? { manual: true } : during ? { duringTurn: true } : {}),
				budget,
				tokensBefore: scaled(plan.tokensBefore),
				...(part ? { tokensAfter: part.tokensAfter } : {}),
				staleResults: plan.newStale,
				staleArguments: plan.freshArguments.length,
			});
			return [];
		}
		running.cleaningRetryAt = undefined;
		this._log("chat.cleaning.done", {
			model: model.id,
			...(during?.manual ? { manual: true } : during ? { duringTurn: true } : {}),
			budget,
			scale: Number(plan.scale.toFixed(3)),
			tokensBefore: part.tokensBefore,
			tokensAfter: part.tokensAfter,
			estimateBefore: plan.tokensBefore,
			estimateAfterStubs: plan.tokensAfterStubs,
			staleResults: part.cleaning?.staleResults ?? 0,
			stubbedTotal: part.staleResults?.length ?? 0,
			staleArguments: part.cleaning?.staleArguments ?? 0,
			shortenedTotal: part.staleArguments?.length ?? 0,
			staleMemoryIndex: part.staleMemoryIndex?.length ?? 0,
			summary: part.cleaning?.summary ?? false,
			summarizedMessages: part.cleaning?.summarizedMessages ?? 0,
			trimmedRounds: part.cleaning?.summary ? part.trimmedTurn?.rounds ?? 0 : 0,
			method: part.method,
			durationMs: Date.now() - startedAt,
			...(part.fallbackReason && part.cleaning?.summary ? { fallbackReason: part.fallbackReason } : {}),
		});
		try {
			compaction.onCleaned?.({
				conversationId: running.sessionId,
				modelId: model.id,
				budgetTokens: budget,
				tokensBefore: part.tokensBefore,
				tokensAfter: part.tokensAfter,
				staleResults: part.cleaning?.staleResults ?? 0,
				...(part.cleaning?.staleArguments ? { staleArguments: part.cleaning.staleArguments } : {}),
				summary: part.cleaning?.summary ?? false,
				summarizedMessages: part.cleaning?.summarizedMessages ?? 0,
				durationMs: Date.now() - startedAt,
				at: Date.now(),
			});
		} catch (error) {
			this._log("chat.cleaning.metrics_failed", { message: errorMessage(error) });
		}
		this._addPart(running, part);
		return [part];
	}

	/** Facts for a summary of this history; undefined without a collector or when it finds nothing. */
	private async _workState(history: readonly ChatMessage[], part: ChatCompactionPart, token: vscode.CancellationToken): Promise<string | undefined> {
		const collect = this._deps.compaction?.workState;
		if (!collect) {
			return undefined;
		}
		const startedAt = Date.now();
		try {
			const text = await collect({ history, part, token, writtenPaths: (name, input) => this._deps.tools.writtenPaths?.(name, input) ?? [] });
			this._log("chat.compaction.work_state", { chars: text?.length ?? 0, durationMs: Date.now() - startedAt });
			return text;
		} catch (error) {
			this._log("chat.compaction.work_state_failed", { message: errorMessage(error) });
			return undefined;
		}
	}

	/**
	 * When another model takes over a chat that is over the switch limit, older turns are summarized first,
	 * so the new model starts from a compact history instead of a cut one. Another subscription account of the same
	 * model has the same window: its new session gets as much as it can replay, as after a cleaning.
	 */
	private async _compactForModel(
		running: RunningTurn,
		model: vscode.LanguageModelChatInformation,
		history: readonly ChatMessage[],
		fixedTokens: number,
	): Promise<ChatPart[]> {
		const compaction = this._deps.compaction;
		const previous = previousModelId(history);
		if (!compaction || !previous || previous === model.id) {
			return [];
		}
		const switchLimits = compaction.limits();
		// A history the new session can replay whole stays as it is; one that cannot keeps what a cleaning would.
		const sameModel = accountlessModelId(previous) === accountlessModelId(model.id);
		const replay = Math.floor(switchLimits.triggerTokens * CONTEXT_CLEANING_REPLAY_RATIO);
		const limits: ChatCompactionLimits = {
			...switchLimits,
			...(sameModel ? { targetTokens: Math.max(switchLimits.targetTokens, replay) } : {}),
			fixedTokens,
		};
		const plan = planChatCompaction(history, limits);
		if (!plan) {
			return [];
		}
		const token = running.cts.token;
		if (token.isCancellationRequested) {
			throw new vscode.CancellationError();
		}
		this._emit(running.runtime, { type: "run", run: { running: true, detail: COMPACTING_DETAIL } });
		const startedAt = Date.now();
		try {
			const part = await compactChatHistory(history, {
				limits, summarize: compaction.summarize, token, plan,
				...this._summaryWriters(model),
				transcriptPath: this._deps.store.logPath(running.sessionId),
				workState: written => this._workState(history, written, token),
			});
			if (!part) {
				return [];
			}
			this._log("chat.compaction.done", {
				from: previous,
				to: model.id,
				...(sameModel ? { sameModel: true } : {}),
				method: part.method,
				summarizedMessages: part.summarizedMessages,
				trimmedRounds: part.trimmedTurn?.rounds ?? 0,
				abbreviated: Boolean(part.abbreviatedUntil),
				tokensBefore: part.tokensBefore,
				tokensAfter: part.tokensAfter,
				durationMs: Date.now() - startedAt,
				...(part.fallbackReason ? { fallbackReason: part.fallbackReason } : {}),
			});
			this._addPart(running, part);
			return [part];
		} catch (error) {
			if (token.isCancellationRequested) {
				throw error instanceof vscode.CancellationError ? error : new vscode.CancellationError();
			}
			this._log("chat.compaction.failed", { message: errorMessage(error) });
			this._addPart(running, { kind: "notice", level: "warning", text: `Context compaction failed: ${errorMessage(error)}. The model receives the history without a summary.` });
			return [];
		} finally {
			if (!token.isCancellationRequested) {
				this._emit(running.runtime, { type: "run", run: { running: true } });
			}
		}
	}

	/**
	 * Who writes this chat's summary, in order. Automatic: DeepSeek's API when a key is set, a local llama.cpp model
	 * with room for the evidence, then the model taking the chat over. A model the user picked (an OpenCode model,
	 * say) replaces DeepSeek's API and the local model; the model taking over stays the fallback.
	 */
	private _summaryWriters(model: vscode.LanguageModelChatInformation): { writer: ChatSummaryWriter[]; deepSeek?: false } {
		const choice = this._deps.compaction?.summaryModel?.().trim() ?? "";
		if (!choice) {
			const local = pickLocalSummaryModel(this._models, model.id);
			return {
				writer: [
					...(local ? [withSummaryTimeout(this._summaryWriter(local))] : []),
					this._summaryWriter(model),
				],
			};
		}
		if (choice === COMPACTION_MODEL_CHAT) {
			return { writer: [this._summaryWriter(model)], deepSeek: false };
		}
		// The same model of another account counts too: the setting names the model, not the account.
		const chosen = this._models.find(candidate => candidate.id === choice)
			?? this._models.find(candidate => accountlessModelId(candidate.id) === accountlessModelId(choice));
		if (chosen?.id === model.id) {
			return { writer: [this._summaryWriter(model)], deepSeek: false };
		}
		const first: ChatSummaryWriter = chosen ? this._summaryWriter(chosen) : {
			name: choice,
			write: () => Promise.reject(new Error("the chosen summary model is not available (its provider is off or signed out)")),
		};
		return { writer: [first, this._summaryWriter(model)], deepSeek: false };
	}

	/** A model as a summary writer: it gets the compaction prompt, no tools and no history. */
	private _summaryWriter(model: vscode.LanguageModelChatInformation): ChatSummaryWriter {
		return {
			name: model.name,
			write: async (prompt, token) => {
				let text = "";
				await this._deps.backend.provideLanguageModelChatResponse(
					model,
					[systemMessage(prompt.system), vscode.LanguageModelChatMessage.User(prompt.transcript)],
					{ toolMode: vscode.LanguageModelChatToolMode.Auto, tools: [], modelOptions: { _aabSkipSharedMemory: true } },
					{ report: part => { if (part instanceof vscode.LanguageModelTextPart) { text += part.value; } } },
					token,
				);
				return text;
			},
		};
	}

	private _queueDelta(running: RunningTurn, kind: ChatTextKind, text: string): void {
		const buffer = running.buffer;
		if (buffer && buffer.kind === kind) {
			buffer.text += text;
		} else {
			this._flushDelta(running);
			running.buffer = { kind, text };
		}
		if (!running.timer) {
			running.timer = setTimeout(() => this._flushDelta(running), DELTA_FLUSH_MS);
		}
	}

	private _flushDelta(running: RunningTurn): void {
		if (running.timer) {
			clearTimeout(running.timer);
			running.timer = undefined;
		}
		const buffer = running.buffer;
		if (!buffer) {
			return;
		}
		running.buffer = undefined;
		this._emit(running.runtime, { type: "textDelta", messageId: running.message.id, kind: buffer.kind, text: buffer.text });
	}

	/** A trailing text part may still grow, so only everything up to the last structured part is final. */
	private _persistFinishedParts(running: RunningTurn): void {
		const end = running.message.parts.length;
		if (end <= running.persistedParts) {
			return;
		}
		const parts = running.message.parts.slice(running.persistedParts, end);
		running.persistedParts = end;
		for (const part of parts) {
			void this._persistPart(running, part);
		}
	}

	private async _persistPart(running: RunningTurn, part: ChatPart): Promise<void> {
		try {
			await this._deps.store.appendPart(running.sessionId, running.message.id, part);
		} catch (error) {
			this._log("chat.persist.part_failed", { message: errorMessage(error) });
		}
	}

	private async _persistEnd(running: RunningTurn): Promise<void> {
		try {
			await this._deps.store.endMessage(running.sessionId, running.message.id);
		} catch (error) {
			this._log("chat.persist.end_failed", { message: errorMessage(error) });
		}
	}

	private async _persistUsage(running: RunningTurn, usage: ChatUsage | undefined, totals: ChatUsageTotals, promptCache?: ChatPromptCache): Promise<void> {
		try {
			await this._deps.store.setUsage(running.sessionId, running.message.id, usage, totals, promptCache);
		} catch (error) {
			this._log("chat.persist.usage_failed", { message: errorMessage(error) });
		}
	}

	private async _appendMessage(runtime: SessionRuntime, message: ChatMessage): Promise<void> {
		try {
			await this._deps.store.appendMessage(runtime.meta.id, message);
		} catch (error) {
			this._log("chat.persist.message_failed", { message: errorMessage(error) });
		}
		runtime.messages.push(message);
		this._emit(runtime, { type: "messageAdded", message: viewMessage(message) });
	}

	private _stop(runtime: SessionRuntime | undefined): void {
		if (!runtime) {
			return;
		}
		runtime.preparing?.cancel();
		const running = runtime.running;
		if (running) {
			if (running.timer) {
				clearTimeout(running.timer);
				running.timer = undefined;
			}
			running.cts.cancel();
		}
		if (running || runtime.preparing) {
			this._emit(runtime, { type: "run", run: this._runState(runtime) });
		}
		if (runtime.queued.length > 0) {
			const taken = runtime.queued;
			runtime.queued = [];
			this._emit(runtime, { type: "queued", queued: [] });
			this._emit(runtime, {
				type: "restoreDraft",
				text: taken.map(message => message.text).join("\n\n"),
				attachments: mergeQueuedAttachments(taken) ?? [],
			});
		}
	}

	private _osNotify(runtime: SessionRuntime, body: string, category: RemoteChatNotice["category"]): void {
		try {
			this._deps.osNotify?.(runtime.meta.title, body, runtime.meta.id);
		} catch (error) {
			this._log("chat.os_notification.failed", { message: errorMessage(error) });
		}
		if (runtime.meta.remote) {
			this._remoteNotices.fire({ sessionId: runtime.meta.id, title: runtime.meta.title, category, text: body });
		}
	}

	/**
	 * Shows an approval card in the chat's webviews; Stop or a closed controller counts as a denial. from names a
	 * subagent that asks, and hears when the card waits for the user and when it is answered.
	 */
	private _requestApproval(
		running: RunningTurn,
		toolName: string,
		callId: string | undefined,
		confirmation: ChatToolConfirmation,
		token: vscode.CancellationToken,
		from?: { label: string; onWaiting(waiting: string | undefined): void },
	): Promise<boolean> {
		if (token.isCancellationRequested || this._disposed) {
			return Promise.resolve(false);
		}
		if (isAlwaysAllowed(confirmation.kinds, this._alwaysAllowedKeys())) {
			this._log("chat.tool.approval", { tool: toolName, allowed: true, always: true });
			return Promise.resolve(true);
		}
		this._flushDelta(running);
		const runtime = running.runtime;
		const request: ChatApprovalRequest = {
			id: randomUUID(),
			messageId: running.message.id,
			callId: callId ?? "",
			toolName,
			title: confirmation.title,
			detail: confirmation.detail,
			reason: confirmation.reason,
			...(confirmation.kinds && confirmation.kinds.length > 0 ? { kinds: confirmation.kinds.map(kind => ({ ...kind })) } : {}),
			...(from ? { origin: from.label } : {}),
		};
		const requestedAt = Date.now();
		return new Promise<boolean>(resolve => {
			const subscriptions: vscode.Disposable[] = [];
			const settle = (allowed: boolean): void => {
				if (!runtime.approvals.delete(request.id)) {
					return;
				}
				subscriptions.forEach(subscription => subscription.dispose());
				from?.onWaiting(undefined);
				this._log("chat.tool.approval", { tool: toolName, allowed, waitedMs: Date.now() - requestedAt, ...(from ? { origin: from.label } : {}) });
				this._emit(runtime, { type: "approvalResolved", id: request.id, allowed });
				this._broadcastActivity();
				resolve(allowed);
			};
			runtime.approvals.set(request.id, { request, settle });
			subscriptions.push(token.onCancellationRequested(() => settle(false)));
			this._log("chat.tool.approval_requested", { tool: toolName, title: confirmation.title, ...(from ? { origin: from.label } : {}) });
			from?.onWaiting(`approval of ${toolName} (${confirmation.title})`);
			this._emit(runtime, { type: "approval", request });
			this._osNotify(runtime, `Waiting for your approval: ${confirmation.title}`, "approval");
			this._broadcastActivity();
			if (runtime.meta.id !== this._activeId) {
				const notice = this._deps.notify?.(`"${runtime.meta.title}" is waiting for your approval.`, "Open Chat");
				if (notice) {
					void notice.then(open => {
						if (open) {
							void this.openSession(runtime.meta.id);
						}
					}, () => undefined);
				}
			}
		});
	}

	/** Shows question cards in the chat's webviews; Stop or a closed controller counts as a skip. */
	private _askQuestions(
		running: RunningTurn,
		callId: string | undefined,
		questions: ChatQuestion[],
		token: vscode.CancellationToken,
		options?: { title?: string; submitLabel?: string; skipLabel?: string },
	): Promise<ChatQuestionAnswer[] | undefined> {
		if (token.isCancellationRequested || this._disposed) {
			return Promise.resolve(undefined);
		}
		this._flushDelta(running);
		const runtime = running.runtime;
		const request: ChatQuestionRequest = {
			id: randomUUID(),
			messageId: running.message.id,
			callId: callId ?? "",
			questions,
			...(options?.title === undefined ? {} : { title: options.title }),
			...(options?.submitLabel === undefined ? {} : { submitLabel: options.submitLabel }),
			...(options?.skipLabel === undefined ? {} : { skipLabel: options.skipLabel }),
		};
		return new Promise<ChatQuestionAnswer[] | undefined>(resolve => {
			const subscriptions: vscode.Disposable[] = [];
			const settle = (answers: ChatQuestionAnswer[] | undefined): void => {
				if (!runtime.questions.delete(request.id)) {
					return;
				}
				subscriptions.forEach(subscription => subscription.dispose());
				this._log("chat.tool.questions", { count: request.questions.length, answered: answers !== undefined });
				this._emit(runtime, { type: "questionsResolved", id: request.id });
				this._broadcastActivity();
				resolve(answers);
			};
			runtime.questions.set(request.id, { request, settle });
			subscriptions.push(token.onCancellationRequested(() => settle(undefined)));
			this._emit(runtime, { type: "questions", request });
			const question = questions[0]?.question.slice(0, 120);
			this._osNotify(runtime, "The agent has a question for you." + (question ? `\n${question}` : ""), "question");
			this._broadcastActivity();
			if (runtime.meta.id !== this._activeId) {
				const notice = this._deps.notify?.(`"${runtime.meta.title}" has a question for you.`, "Open Chat");
				if (notice) {
					void notice.then(open => {
						if (open) {
							void this.openSession(runtime.meta.id);
						}
					}, () => undefined);
				}
			}
		});
	}

	private _toolGroups(): ChatToolGroup[] {
		return this._deps.tools.groups?.() ?? [];
	}

	/** Asks the user to enable tools the agent requested; only candidates reach the card. */
	private async _requestTools(
		running: RunningTurn,
		callId: string | undefined,
		names: readonly string[],
		reason: string,
		token: vscode.CancellationToken,
	): Promise<ChatToolRequestResult> {
		const availableFrom = toolsArriveMidTurn(modelProvider(running.model)) ? "nextRequest" : "nextMessage";
		const known = new Map<string, { label: string; note?: string; description: string; enabled: boolean }>();
		for (const group of this._toolGroups()) {
			for (const tool of group.tools) {
				if (!known.has(tool.name)) {
					known.set(tool.name, {
						label: group.label,
						...(group.note === undefined ? {} : { note: group.note }),
						description: tool.description,
						enabled: tool.enabled,
					});
				}
			}
		}
		const unknown: string[] = [];
		const alreadyEnabled: string[] = [];
		const candidates: string[] = [];
		for (const name of new Set(names)) {
			const tool = known.get(name);
			if (!tool) {
				unknown.push(name);
			} else if (tool.enabled) {
				alreadyEnabled.push(name);
			} else {
				candidates.push(name);
			}
		}
		if (candidates.length === 0) {
			return { enabled: [], declined: [], alreadyEnabled, unknown, dismissed: false, availableFrom };
		}
		const notes = [...new Set(candidates.flatMap(name => known.get(name)?.note === undefined ? [] : [known.get(name)!.note!]))];
		const count = candidates.length;
		const answers = await this._askQuestions(running, callId, [{
			header: "Tools",
			question: `Enable ${count} tool${count === 1 ? "" : "s"} for this chat?`,
			message: [`Reason: ${reason}`, notes.join(" ")].filter(line => line.length > 0).join("\n"),
			options: candidates.map(name => {
				const tool = known.get(name)!;
				return { label: name, description: `${tool.label}: ${shortToolDescription(tool.description)}`, checked: true };
			}),
			multiSelect: true,
			allowFreeformInput: false,
		}], token, { title: "The agent asks to enable tools", submitLabel: "Enable", skipLabel: "Deny" });
		if (answers === undefined) {
			return { enabled: [], declined: candidates, alreadyEnabled, unknown, dismissed: true, availableFrom };
		}
		const selected = answers.find(answer => answer.header === "Tools")?.selected ?? [];
		const chosen = selected.filter((name, index) => candidates.includes(name) && selected.indexOf(name) === index);
		let enabled = chosen;
		if (chosen.length > 0) {
			try {
				await this._deps.tools.setEnabled?.(chosen, true);
			} catch (error) {
				this._log("chat.tools.enable_failed", { message: errorMessage(error) });
				enabled = [];
			}
		}
		this._broadcast({ type: "tools", tools: this._toolGroups() });
		this._log("chat.tool.request_tools", { requested: names.length, enabled: enabled.length });
		return { enabled, declined: candidates.filter(name => !chosen.includes(name)), alreadyEnabled, unknown, dismissed: false, availableFrom };
	}

	/** The chat's model; a remote viewer's choice is remembered as the last model only when the window shows that chat. */
	private async _selectModel(runtime: SessionRuntime | undefined, modelId: string, local: boolean): Promise<void> {
		await this._ensureModels();
		if (!runtime || !this._models.some(model => model.id === modelId)) {
			return;
		}
		try {
			const updated = await this._deps.store.updateMeta(runtime.meta.id, { modelId });
			if (updated) {
				runtime.meta = updated;
			}
		} catch (error) {
			this._log("chat.persist.model_failed", { message: errorMessage(error) });
		}
		if (local || runtime.meta.id === this._activeId) {
			await this._deps.state.update(LAST_MODEL_KEY, modelId);
		}
		this._refreshSelection();
		this._broadcastModels();
		void this._refreshQuota();
	}

	/** Starred models, oldest first; a model that is gone for now (signed out, offline) keeps its star. */
	private _favoriteModels(): string[] {
		const stored = (this._deps.globalState ?? this._deps.state).get<unknown>(FAVORITE_MODELS_KEY);
		return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string").slice(-FAVORITE_MODELS_LIMIT) : [];
	}

	private async _setFavoriteModel(modelId: string, favorite: boolean): Promise<void> {
		const current = this._favoriteModels();
		if (current.includes(modelId) === favorite) {
			return;
		}
		const next = favorite ? [...current, modelId].slice(-FAVORITE_MODELS_LIMIT) : current.filter(id => id !== modelId);
		try {
			await (this._deps.globalState ?? this._deps.state).update(FAVORITE_MODELS_KEY, next);
		} catch (error) {
			this._log("chat.favorites.save_failed", { message: errorMessage(error) });
		}
		this._broadcastModels();
	}

	/**
	 * Starred models the providers do not list now, with the name and group they had when last listed.
	 * Remembers those names on the way; nothing is reported before the first catalog arrives.
	 */
	private _unavailableFavorites(groups: readonly ChatModelGroup[]): ChatUnavailableFavorite[] {
		const favorites = this._favoriteModels();
		if (favorites.length === 0 || groups.length === 0) {
			return [];
		}
		const memento = this._deps.globalState ?? this._deps.state;
		const stored = memento.get<unknown>(FAVORITE_MODEL_INFO_KEY);
		const known: Record<string, FavoriteModelInfo> = {};
		if (stored && typeof stored === "object" && !Array.isArray(stored)) {
			for (const [id, value] of Object.entries(stored as Record<string, unknown>)) {
				const info = value as { name?: unknown; provider?: unknown } | null;
				if (typeof info?.name === "string" && typeof info.provider === "string") {
					known[id] = { name: info.name, provider: info.provider };
				}
			}
		}
		const listed = new Map<string, FavoriteModelInfo>();
		for (const group of groups) {
			for (const model of group.models) {
				listed.set(model.id, { name: model.name, provider: group.provider });
			}
		}
		const next: Record<string, FavoriteModelInfo> = {};
		const unavailable: ChatUnavailableFavorite[] = [];
		for (const id of favorites) {
			const current = listed.get(id);
			if (current) {
				next[id] = current;
				continue;
			}
			const last = known[id];
			if (last) {
				next[id] = last;
			}
			unavailable.push({ id, name: last?.name ?? id, provider: last?.provider ?? "" });
		}
		if (!sameFavoriteInfo(next, known)) {
			void Promise.resolve(memento.update(FAVORITE_MODEL_INFO_KEY, next)).catch(error => {
				this._log("chat.favorites.save_failed", { message: errorMessage(error) });
			});
		}
		return unavailable;
	}

	/** The remembered level when the model still offers it; otherwise the provider's default applies. */
	private _thinkingFor(modelId: string | undefined): string | undefined {
		const model = modelId === undefined ? undefined : this._models.find(candidate => candidate.id === modelId);
		const stored = model ? this._deps.state.get<Record<string, unknown>>(THINKING_KEY)?.[model.id] : undefined;
		return typeof stored === "string" && thinkingOptions(model!)?.levels.some(level => level.value === stored) ? stored : undefined;
	}

	/**
	 * Remembers the level for the model of the chat it was picked in: a remote viewer's open chat, not the window's
	 * (before, a level picked on the phone went to the model of the chat open in VS Code, or nowhere).
	 */
	private async _selectThinking(runtime: SessionRuntime | undefined, remote: boolean, value: string): Promise<void> {
		await this._ensureModels();
		if (remote && !runtime) {
			return;
		}
		const modelId = remote ? this._modelFor(runtime) : this._selectedModelId;
		const model = this._models.find(candidate => candidate.id === modelId);
		if (!model || !thinkingOptions(model)?.levels.some(level => level.value === value)) {
			return;
		}
		const stored = this._deps.state.get<Record<string, unknown>>(THINKING_KEY);
		await this._deps.state.update(THINKING_KEY, { ...(typeof stored === "object" && stored !== null ? stored : {}), [model.id]: value });
		this._broadcastModels();
	}

	private _quota(): ChatProviderQuota[] {
		try {
			return this._deps.quota?.snapshot() ?? [];
		} catch (error) {
			this._log("chat.quota.snapshot_failed", { message: errorMessage(error) });
			return [];
		}
	}

	private _scheduleQuotaBroadcast(): void {
		if (this._disposed || this._quotaTimer) {
			return;
		}
		this._quotaTimer = setTimeout(() => {
			this._quotaTimer = undefined;
			this._broadcastQuota(false);
		}, QUOTA_COALESCE_MS);
	}

	private _broadcastQuota(force: boolean): void {
		const quota = this._quota();
		const serialized = JSON.stringify(quota);
		if (!force && serialized === this._lastQuota) {
			return;
		}
		this._lastQuota = serialized;
		this._broadcast({ type: "quota", quota });
		for (const client of this._remoteClients) {
			if (client.sessionId !== undefined) {
				this._postRemote(client, { type: "quota", quota });
			}
		}
	}

	/** Opening the quota popup asks the providers again, at most every QUOTA_REFRESH_INTERVAL_MS. */
	private async _refreshQuota(): Promise<void> {
		const source = this._deps.quota;
		if (source?.refresh && Date.now() - this._quotaRefreshedAt >= QUOTA_REFRESH_INTERVAL_MS) {
			this._quotaRefreshedAt = Date.now();
			try {
				await source.refresh();
			} catch (error) {
				this._log("chat.quota.refresh_failed", { message: errorMessage(error) });
			}
		}
		this._broadcastQuota(true);
	}

	private async _saveMemory(entry: ChatMemorySaveInput): Promise<void> {
		const store = this._deps.memoryStore;
		if (!store) {
			this._broadcast(this._memoryMessage("Shared memory is not available."));
			return;
		}
		try {
			await store.save(entry);
		} catch (error) {
			this._log("chat.memory.save_failed", { message: errorMessage(error) });
			this._broadcast(this._memoryMessage(errorMessage(error)));
			return;
		}
		this._broadcastMemory();
	}

	private async _deleteMemory(id: string): Promise<void> {
		const store = this._deps.memoryStore;
		if (!store) {
			this._broadcast(this._memoryMessage("Shared memory is not available."));
			return;
		}
		let removed: boolean;
		try {
			removed = await store.remove(id);
		} catch (error) {
			this._log("chat.memory.delete_failed", { message: errorMessage(error) });
			this._broadcast(this._memoryMessage(errorMessage(error)));
			return;
		}
		if (!removed) {
			this._broadcast(this._memoryMessage("This entry is not visible in this project."));
			return;
		}
		this._broadcastMemory();
	}

	private _scheduleMemoryBroadcast(): void {
		if (this._disposed || this._memoryTimer) {
			return;
		}
		this._memoryTimer = setTimeout(() => {
			this._memoryTimer = undefined;
			this._broadcastMemory();
		}, MEMORY_COALESCE_MS);
	}

	private _broadcastMemory(): void {
		this._broadcast(this._memoryMessage());
	}

	private _memoryMessage(notice?: string): HostMessage {
		const store = this._deps.memoryStore;
		let entries: ChatMemoryEntry[] = [];
		let failure = notice;
		if (store) {
			try {
				entries = store.list();
			} catch (error) {
				failure = errorMessage(error);
			}
		}
		const projectLabel = store?.projectLabel();
		return {
			type: "memory",
			enabled: store?.enabled() ?? false,
			...(projectLabel === undefined ? {} : { projectLabel }),
			entries,
			...(failure === undefined ? {} : { notice: failure }),
		};
	}

	/**
	 * An image for a view of the chat. A viewer on another device gets files only from the workspace folders, and
	 * attachments only when a message of its chat or its own upload names them.
	 */
	private async _loadImage(runtime: SessionRuntime | undefined, source: ChatImageSource, asker: ChatSource): Promise<ChatImageAnswer> {
		if (source.kind === "attachment") {
			const attachment: ChatAttachment | undefined = asker.kind === "local"
				? { id: source.uri, kind: "file", path: source.uri, uri: source.uri }
				: asker.client.uploads?.get(source.uri)
					?? runtime?.messages.flatMap(message => message.attachments ?? []).find(item => item.kind === "file" && item.uri === source.uri);
			const content = attachment ? (await this._deps.attachments?.read([attachment]))?.[0] : undefined;
			return content?.image?.data
				? { image: { mimeType: content.image.mimeType, data: content.image.data } }
				: { reason: "The attached image could not be read." };
		}
		if (source.kind === "file") {
			try {
				return await this._deps.readImage?.(source.target, asker.kind === "remote") ?? { reason: "Images are not available here." };
			} catch (error) {
				this._log("chat.image.read_failed", { message: errorMessage(error) });
				return { reason: "The image could not be read." };
			}
		}
		const part = runtime?.messages.find(item => item.id === source.messageId)?.parts
			.find(item => item.kind === "toolResult" && item.callId === source.callId);
		const image = part?.kind === "toolResult" ? part.images?.[source.index] : undefined;
		return image?.data ? { image: { mimeType: image.mimeType, data: image.data } } : { reason: "The image is no longer kept." };
	}

	private _sendFullToolResult(source: ChatSource, runtime: SessionRuntime | undefined, messageId: string, callId: string): void {
		const message = runtime?.messages.find(candidate => candidate.id === messageId);
		const part = message?.parts.find(candidate => candidate.kind === "toolResult" && candidate.callId === callId);
		if (part?.kind === "toolResult") {
			this._reply(source, { type: "toolResultFull", messageId, callId, text: part.text });
		}
	}

	private _sendFullPartText(source: ChatSource, runtime: SessionRuntime | undefined, messageId: string, index: number): void {
		const part = runtime?.messages.find(candidate => candidate.id === messageId)?.parts[index];
		if (part?.kind === "thinking") {
			this._reply(source, { type: "partTextFull", messageId, index, text: part.text });
		}
	}

	/**
	 * Waits for the providers' own answer in `_models`. Only when reading it fails does the list remembered from the
	 * last start stay: the provider then answers for a model that is gone, and the next call reads again.
	 */
	private async _ensureModels(): Promise<void> {
		if (this._modelsLoaded) {
			return;
		}
		this._modelsTask ??= this._loadModels()
			.catch(error => this._log("chat.models.load_failed", { message: errorMessage(error) }))
			.finally(() => { this._modelsTask = undefined; });
		await this._modelsTask;
	}

	private async _loadModels(): Promise<void> {
		this._models = await this._fetchModels();
		this._modelsLoaded = true;
		this._refreshSelection();
		this._rememberModels();
	}

	/** Keeps the list for the next start, once the changes of a start have settled. */
	private _rememberModels(): void {
		if (!this._deps.globalState || this._models.length === 0) {
			return;
		}
		clearTimeout(this._modelCacheTimer);
		this._modelCacheTimer = setTimeout(() => {
			const models = JSON.stringify(this._models);
			if (models.length <= MODEL_CACHE_MAX_CHARS && models !== JSON.stringify(this._deps.globalState?.get(MODEL_CACHE_KEY))) {
				void this._deps.globalState?.update(MODEL_CACHE_KEY, JSON.parse(models));
			}
		}, MODEL_CACHE_DELAY_MS);
		this._modelCacheTimer.unref?.();
	}

	/** Reads the window's chat before the user opens it, so that it shows at once. Creates no chat. */
	async preload(): Promise<void> {
		await this._ensureModels();
		if (typeof this._deps.state.get<string>(ACTIVE_SESSION_KEY) === "string") {
			await this._ensureSession();
		}
		const left = this._answersLeft;
		this._answersLeft = undefined;
		if (isRecord(left)) {
			await this._offerInterrupted(left);
			if (this._runningAnswers.size === 0 && !this._disposed) {
				await this._deps.state.update(RUNNING_ANSWERS_KEY, undefined);
			}
		}
	}

	private async _onModelsChanged(): Promise<void> {
		try {
			await this._loadModels();
			this._broadcastModels();
		} catch (error) {
			this._log("chat.models.refresh_failed", { message: errorMessage(error) });
		}
	}

	private async _fetchModels(): Promise<vscode.LanguageModelChatInformation[]> {
		const source = new vscode.CancellationTokenSource();
		try {
			return (await this._deps.backend.provideLanguageModelChatInformation({ silent: true }, source.token)) ?? [];
		} finally {
			source.dispose();
		}
	}

	private _refreshSelection(): void {
		this._selectedModelId = this._modelFor(this._active());
	}

	/** A chat's model: the one chosen for it, else the last one chosen, else the first available. */
	private _modelFor(runtime: SessionRuntime | undefined): string | undefined {
		const available = new Set(this._models.map(model => model.id));
		const remembered = this._deps.state.get<string>(LAST_MODEL_KEY);
		const candidates = [runtime?.meta.modelId, remembered];
		return candidates.find((id): id is string => typeof id === "string" && available.has(id)) ?? defaultModelId(this._models);
	}

	private async _ensureSession(): Promise<void> {
		if (this._sessionLoaded) {
			return;
		}
		if (!this._sessionTask) {
			this._sessionTask = this._openActiveSession().catch(error => {
				this._sessionTask = undefined;
				throw error;
			});
		}
		await this._sessionTask;
	}

	private async _openActiveSession(): Promise<void> {
		const stored = this._deps.state.get<string>(ACTIVE_SESSION_KEY);
		let meta: ChatSessionMeta | undefined;
		if (typeof stored === "string") {
			try {
				meta = await this._deps.store.get(stored);
			} catch (error) {
				this._log("chat.session.restore_failed", { message: errorMessage(error) });
			}
		}
		await this._activate(await this._runtime(meta ?? await this._deps.store.create(this._selectedModelId)));
	}

	private async _runtime(meta: ChatSessionMeta): Promise<SessionRuntime> {
		const existing = this._runtimes.get(meta.id);
		if (existing) {
			existing.meta = meta;
			return existing;
		}
		const loaded = await this._deps.store.loadSession(meta.id, { maxRequests: this._deps.maxRequests ?? CHAT_MAX_REQUESTS });
		if (loaded.messages.length < meta.messageCount) {
			this._log("chat.session.trimmed", { removed: meta.messageCount - loaded.messages.length });
			meta = await this._deps.store.get(meta.id) ?? meta;
		}
		await this._markInterrupted(meta.id, loaded.messages, loaded.interruptedMessageId);
		try {
			await this._deps.changes?.recoverInterrupted?.(meta.id);
		} catch (error) {
			this._log("chat.changes.recover_failed", { message: errorMessage(error) });
		}
		const runtime: SessionRuntime = {
			meta,
			messages: loaded.messages,
			changes: await this._loadChanges(meta.id),
			running: undefined,
			preparing: undefined,
			busy: false,
			completion: Promise.resolve(),
			approvals: new Map(),
			questions: new Map(),
			finished: false,
			queued: [],
			tasks: [],
			commands: new BackgroundCommands(),
			subagents: new Map((await this._loadSubagents(meta.id)).map(entry => [entry.id, entry])),
			runningSubagents: new Map(),
		};
		this._runtimes.set(meta.id, runtime);
		return runtime;
	}

	private _trackAnswer(sessionId: string, messageId: string | undefined): void {
		if (messageId === undefined) {
			this._runningAnswers.delete(sessionId);
		} else {
			this._runningAnswers.set(sessionId, messageId);
		}
		void Promise.resolve(this._deps.state.update(RUNNING_ANSWERS_KEY, this._runningAnswers.size > 0 ? Object.fromEntries(this._runningAnswers) : undefined))
			.catch(error => this._log("chat.running.persist_failed", { message: errorMessage(error) }));
	}

	/** After a start: offers to continue each answer that was cut off when VS Code closed or reloaded, also in chats not shown. */
	private async _offerInterrupted(left: Record<string, unknown>): Promise<void> {
		let offered = 0;
		for (const [sessionId, messageId] of Object.entries(left)) {
			const meta = await this._deps.store.get(sessionId);
			// A task of another project's agent is its sender's to repeat.
			if (!meta || meta.delegatedFrom || this._disposed || offered >= MAX_INTERRUPTED_OFFERS) {
				continue;
			}
			let runtime: SessionRuntime | undefined;
			await this._switchSession(async () => { runtime = await this._runtime(meta); });
			const answer = runtime?.messages.at(-1);
			if (!runtime || !answer || answer.id !== messageId || runtime.running || runtime.busy || runtime.preparing) {
				continue;
			}
			const last = answer.parts.at(-1);
			if (last?.kind === "notice" && last.text === STOPPED_NOTICE) {
				// The closing window still saved the end of this answer; nobody had pressed Stop.
				await this._markInterrupted(sessionId, runtime.messages, answer.id);
				if (sessionId === this._activeId) {
					this._broadcast(this._initMessage());
				}
			} else if (last?.kind !== "notice" || last.text !== INTERRUPTED_NOTICE) {
				continue;
			}
			offered++;
			const target = runtime;
			this._log("chat.interrupted.offered", { active: sessionId === this._activeId });
			void this._deps.notify?.(`VS Code closed while "${meta.title}" was being answered.`, "Continue").then(async accepted => {
				if (accepted && !this._disposed) {
					await this.openSession(sessionId);
					await this._retryTurn(this._runtimes.get(sessionId) ?? target, answer.id);
				}
			}).catch(error => this._log("chat.interrupted.continue_failed", { message: errorMessage(error) }));
		}
	}

	/** Adds the warning once: the end marker that follows keeps the next load from flagging it again. */
	private async _markInterrupted(sessionId: string, messages: ChatMessage[], messageId: string | undefined): Promise<void> {
		const message = messageId === undefined ? undefined : messages.find(candidate => candidate.id === messageId);
		if (!message) {
			return;
		}
		const notice: ChatStructuredPart = { kind: "notice", level: "warning", text: INTERRUPTED_NOTICE, retryable: true };
		message.parts.push(notice);
		try {
			await this._deps.store.appendPart(sessionId, message.id, notice);
			await this._deps.store.endMessage(sessionId, message.id);
		} catch (error) {
			this._log("chat.persist.interrupted_failed", { message: errorMessage(error) });
		}
	}

	private async _activate(runtime: SessionRuntime): Promise<void> {
		this._activeId = runtime.meta.id;
		runtime.finished = false;
		this._sessionLoaded = true;
		this._sessionTask = undefined;
		await this._deps.state.update(ACTIVE_SESSION_KEY, runtime.meta.id);
		this._refreshSelection();
	}

	/**
	 * The init a remote viewer gets for a live chat. A long chat gives only its newest turns: the whole of it can be
	 * tens of MB, which does not cross the relay before the viewer stops waiting for the chat.
	 */
	private _liveRemoteInit(runtime: SessionRuntime, withPlugins: boolean): HostMessage {
		const init = this._initMessage(runtime, true, withPlugins);
		const short = shortenChat(init, this._deps.remoteInitBytes ?? REMOTE_LIVE_INIT_BYTES, {
			id: "remote-view-shortened",
			keepLastTurn: true,
			text: (kept, total) => `This chat is long, so this view starts with its newest ${kept} of ${total} messages. The older ones are in VS Code.`,
		});
		if (!short) {
			return init;
		}
		this._log("remote.chat.init_shortened", { kept: short.kept, total: short.total });
		return short.snapshot as HostMessage;
	}

	/**
	 * The init message of a chat: the window's open one, or a remote viewer's, which gets no desktop-only state. A saved
	 * snapshot goes without plugins: their live views would stand still in it.
	 */
	private _initMessage(runtime = this._active(), remote = false, withPlugins = true): HostMessage {
		if (!runtime) {
			throw new Error("The chat session is not loaded.");
		}
		const draft = remote ? undefined : this._draft(runtime.meta.id);
		const contextSettings = this._contextSettings();
		const selected = remote ? this._modelFor(runtime) : this._selectedModelId;
		const groups = groupModels(this._models);
		const pluginTheme = withPlugins ? this._deps.plugins?.theme?.() : undefined;
		return {
			type: "init",
			session: { ...runtime.meta },
			messages: runtime.messages.map(message => viewMessage(message, runtime.running?.message === message)),
			models: groups,
			selectedModelId: selected,
			run: this._runState(runtime),
			tools: this._toolGroups(),
			approvals: [...runtime.approvals.values()].map(approval => approval.request),
			questions: [...runtime.questions.values()].map(question => question.request),
			changes: runtime.changes,
			selectedThinking: this._thinkingFor(selected),
			quota: this._quota(),
			activity: this._activity(remote ? runtime.meta.id : this._activeId, remote),
			queued: [...runtime.queued],
			...(draft ? { draft } : {}),
			signIn: remote ? [] : this._signInOffers(),
			...(contextSettings ? { contextSettings } : {}),
			favoriteModels: this._favoriteModels(),
			unavailableFavorites: this._unavailableFavorites(groups),
			subagents: this._subagentViews(runtime),
			alwaysAllowed: remote ? [] : this._alwaysAllowedKinds(),
			remoteEnabled: this._remoteEnabled(),
			...(this._deps.plugins && withPlugins ? {
				plugins: this._deps.plugins.list(), pluginViews: this._deps.plugins.views(runtime.meta.id),
				...(pluginTheme ? { pluginTheme } : {}),
			} : {}),
			...(this._deps.liveCommands && withPlugins ? { liveCommands: this._deps.liveCommands.list(runtime.meta.id) } : {}),
		};
	}

	private _alwaysAllowedKeys(): ReadonlySet<string> {
		try {
			return new Set(this._deps.alwaysAllow?.keys() ?? []);
		} catch (error) {
			this._log("chat.always_allow.read_failed", { message: errorMessage(error) });
			return new Set();
		}
	}

	private _alwaysAllowedKinds(): ChatApprovalKind[] {
		return [...this._alwaysAllowedKeys()].map(key => ({ key, label: approvalKindLabel(key) }));
	}

	/** Updates the Tools list and lets through every waiting call whose kinds are now all allowed, in every chat. */
	private _onAlwaysAllowChanged(): void {
		if (this._disposed) {
			return;
		}
		const allowed = this._alwaysAllowedKeys();
		for (const runtime of this._runtimes.values()) {
			for (const approval of [...runtime.approvals.values()]) {
				if (isAlwaysAllowed(approval.request.kinds, allowed)) {
					approval.settle(true);
				}
			}
		}
		this._broadcast({ type: "alwaysAllowed", kinds: this._alwaysAllowedKinds() });
	}

	private _contextSettings(): ChatContextSettings | undefined {
		try {
			return this._deps.contextSettings?.get();
		} catch (error) {
			this._log("chat.context_settings.read_failed", { message: errorMessage(error) });
			return undefined;
		}
	}

	private _broadcastContextSettings(): void {
		const settings = this._contextSettings();
		if (settings) {
			this._broadcast({ type: "contextSettings", settings });
			for (const client of this._remoteClients) {
				if (client.sessionId !== undefined) {
					this._postRemote(client, { type: "contextSettings", settings });
				}
			}
		}
	}

	private _signInOffers(): ChatSignInOffer[] {
		try {
			return this._deps.accounts?.offers() ?? [];
		} catch (error) {
			this._log("chat.accounts.offers_failed", { message: errorMessage(error) });
			return [];
		}
	}

	private _broadcastModels(): void {
		const groups = groupModels(this._models);
		const unavailableFavorites = this._unavailableFavorites(groups);
		this._broadcast({
			type: "models",
			models: groups,
			selectedModelId: this._selectedModelId,
			selectedThinking: this._thinkingFor(this._selectedModelId),
			signIn: this._signInOffers(),
			favoriteModels: this._favoriteModels(),
			unavailableFavorites,
		});
		// Each remote viewer sees the model of the chat it has open.
		for (const client of this._remoteClients) {
			const runtime = client.sessionId === undefined ? undefined : this._runtimes.get(client.sessionId);
			if (!runtime) {
				continue;
			}
			const selected = this._modelFor(runtime);
			this._postRemote(client, {
				type: "models", models: groups, selectedModelId: selected, selectedThinking: this._thinkingFor(selected),
				signIn: [], favoriteModels: this._favoriteModels(), unavailableFavorites,
			});
		}
	}

	private _runState(runtime = this._active()): ChatRunState {
		const token = (runtime?.running?.cts ?? runtime?.preparing)?.token;
		const detail = runtime?.running?.detail;
		return token?.isCancellationRequested
			? { running: true, stopping: true, detail: STOPPING_DETAIL }
			: { running: token !== undefined, ...(token && detail ? { detail } : {}) };
	}

	private _active(): SessionRuntime | undefined {
		return this._activeId === undefined ? undefined : this._runtimes.get(this._activeId);
	}

	/** Session updates reach the window's webviews while the chat is shown there, and the remote viewers that have it open. */
	private _emit(runtime: SessionRuntime, message: HostMessage): void {
		if (runtime.meta.id === this._activeId) {
			this._broadcast(message);
		}
		for (const client of this._remoteClients) {
			if (client.sessionId === runtime.meta.id) {
				this._postRemote(client, message);
			}
		}
	}

	/** Chats other than the shown one that need attention; a remote viewer hears only of shared chats. */
	private _activity(shownId = this._activeId, sharedOnly = false): ChatSessionActivity[] {
		const activity: ChatSessionActivity[] = [];
		for (const runtime of this._runtimes.values()) {
			if (runtime.meta.id === shownId || (sharedOnly && !runtime.meta.remote)) {
				continue;
			}
			const state: ChatSessionActivityState | undefined = runtime.approvals.size > 0 || runtime.questions.size > 0 ? "approval" : runtime.running || runtime.preparing ? "running" : runtime.finished ? "finished" : undefined;
			if (state) {
				activity.push({ id: runtime.meta.id, title: runtime.meta.title, state });
			}
		}
		return activity;
	}

	private _broadcastActivity(): void {
		// Run, approval and question changes all pass here; remote presence throttles what it sends.
		this._remoteChatsChanged.fire();
		this._deps.onWorking?.([...this._runtimes.values()].some(runtime =>
			(runtime.running || runtime.preparing) && runtime.approvals.size === 0 && runtime.questions.size === 0));
		const activity = this._activity();
		const serialized = JSON.stringify(activity);
		if (serialized === this._lastActivity) {
			return;
		}
		this._lastActivity = serialized;
		this._broadcast({ type: "activity", activity });
	}

	private _broadcast(message: HostMessage): void {
		for (const webview of this._attachments.keys()) {
			this._post(webview, message);
		}
	}

	private _post(webview: vscode.Webview, message: HostMessage): void {
		try {
			void webview.postMessage(message).then(undefined, () => undefined);
		} catch {
			// The webview was disposed between the check and the post.
		}
	}

	private _log(event: string, data: Record<string, unknown>): void {
		this._deps.log?.(event, data);
	}
}
