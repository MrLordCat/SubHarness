// Shared by the extension host and the chat webview bundle: no `vscode` or Node imports here.

export interface ChatUsage {
	promptTokens?: number;
	completionTokens?: number;
	totalTokens?: number;
	cachedTokens?: number;
}

export interface ChatUsageTotals {
	requests: number;
	promptTokens: number;
	cachedTokens: number;
	completionTokens: number;
	cacheReported: number;
	/** Prompt tokens of the requests that reported cached tokens; the cache-hit denominator. */
	cachedPromptTokens?: number;
}

/** Counters of a provider prompt that reports cache separately from context occupancy. */
export interface ChatPromptCache {
	promptTokens: number;
	cachedTokens?: number;
	cacheWriteTokens?: number;
	completionTokens: number;
	requests: number;
}

export type ChatTextKind = "text" | "thinking";

export interface ChatToolImage {
	mimeType: string;
	/** Base64; left out of webview views. */
	data?: string;
	byteLength: number;
	/** File name or label shown in the chat. */
	name?: string;
}

/** An image a message shows: a file its Markdown names, an attached picture, or an image of a tool result. */
export type ChatImageSource =
	| { kind: "file"; target: string }
	| { kind: "attachment"; uri: string }
	| { kind: "tool"; messageId: string; callId: string; index: number };

/** The image, base64, or why there is none. */
export interface ChatImageAnswer {
	image?: { mimeType: string; data: string };
	reason?: string;
}

/** A workspace file an `@` mention offers. */
export interface ChatFileMatch {
	/** Relative to the workspace folder, with forward slashes. */
	path: string;
	uri: string;
}

/** Longest `@` query the host searches for. */
export const FILE_QUERY_MAX_CHARS = 200;

/** Larger image files are not sent to the chat. */
export const CHAT_IMAGE_MAX_BYTES = 10 * 1_048_576;

export function imageSourceKey(source: ChatImageSource): string {
	return source.kind === "file" ? `file:${source.target}` : source.kind === "attachment" ? `attachment:${source.uri}` : `tool:${source.messageId}:${source.callId}:${source.index}`;
}

export type ChatPart =
	/** Only the tail of a long thinking text; the full text loads on request. */
	| { kind: "text"; text: string; preview?: boolean }
	| { kind: "thinking"; text: string; preview?: boolean }
	| { kind: "toolCall"; callId: string; name: string; input: unknown }
	/** truncated: the model received a cut result; preview: the webview holds only the first WEBVIEW_TOOL_RESULT_PREVIEW_CHARS, fullLength its full length. */
	| { kind: "toolResult"; callId: string; text: string; isError?: boolean; truncated?: boolean; preview?: boolean; fullLength?: number; images?: ChatToolImage[] }
	/** Shows Retry when the notice is in the last answer. */
	| { kind: "notice"; level: "info" | "warning" | "error"; text: string; limit?: ChatLimitInfo; retryable?: boolean }
	/**
	 * Messages before keepFromMessageId reach the model only as this summary. Method "none" summarizes nothing:
	 * the part only carries staleResults, and the model gets no summary message.
	 */
	| {
		kind: "compaction"; summary: string; keepFromMessageId: string; summarizedMessages: number;
		tokensBefore: number; tokensAfter: number; method: "deepseek" | "model" | "extractive" | "none";
		/** The kept turn was cut between tool rounds: parts before fromPart of this answer reach the model only through the summary. */
		trimmedTurn?: { messageId: string; fromPart: number; rounds: number };
		/** Tool results in kept messages before this user message reach the model shortened to their start and end. */
		abbreviatedUntil?: string;
		/** Name of the chat model that wrote a "model" summary. */
		summaryModel?: string;
		/** Why DeepSeek, or then the chat model, did not write the summary. */
		fallbackReason?: string;
		/** The chat log with every message, named in the summary so the model can look details up. */
		transcriptPath?: string;
		/** Facts collected by code when this summary was written. */
		workState?: string;
		/** The user's summarized requests, verbatim (long ones cut), oldest first; the summary alone may paraphrase them. */
		requests?: string[];
		/** Call ids of tool results in kept messages that reach the model as a one-line stub. */
		staleResults?: string[];
		/**
		 * Ids of kept user messages whose memory index a later message's index replaces: the model sees their memory
		 * blocks without the index list, while their entry texts stay.
		 */
		staleMemoryIndex?: string[];
		/**
		 * Call ids of tool calls in kept messages whose long arguments (the text of an earlier request's edit, a finished
		 * subagent's task) reach the model as a note with their size; the call keeps its other arguments.
		 */
		staleArguments?: string[];
		/** Set when self-cleaning over the chat context budget made the part, not a model switch. */
		cleaning?: ChatContextCleaning;
	}
	/** What a subagent tool call did; the model sees only the subagent's report in the tool result. */
	| ({ kind: "subagent" } & ChatSubagentRun);

/** What one self-cleaning of the chat context removed. */
export interface ChatContextCleaning {
	/** Tool results this cleaning replaced with stubs. */
	staleResults: number;
	/** Tool calls of earlier edits and subagent tasks whose long arguments this cleaning shortened. */
	staleArguments?: number;
	/** This cleaning wrote a new summary; false when it kept the earlier one, or there is none. */
	summary: boolean;
	/** Messages this cleaning added to the summary; a trimmed answer counts none. */
	summarizedMessages: number;
	/** The chat context budget, in tokens, that the chat was over. */
	budgetTokens: number;
}

export type ChatSubagentStep =
	/** input and output are display copies (at most 4,000 and 2,000 characters); summary stays for old sessions. */
	| { kind: "tool"; name: string; summary: string; input?: string; output?: string; outputChars?: number; isError?: boolean }
	| { kind: "text"; text: string }
	| { kind: "notice"; level: "info" | "warning" | "error"; text: string };

export interface ChatSubagentRun {
	/** The subagent tool call this run answers. */
	callId: string;
	/** The open subagent that ran this task; absent for a one-off subagent. */
	subagentId?: string;
	description: string;
	modelId: string;
	modelName: string;
	status: "running" | "done" | "failed" | "stopped";
	steps: ChatSubagentStep[];
	/** Steps the run added in all; steps keeps only the newest ones. */
	totalSteps?: number;
	/** A task in another project's window: its card cannot stop it from here. */
	remote?: boolean;
	startedAt: number;
	durationMs?: number;
	usage?: ChatUsage;
}

export type ChatStructuredPart = Exclude<ChatPart, { kind: ChatTextKind }>;

/** A subagent kept open in a chat for follow-up tasks; the panel above the input lists them. */
export interface ChatOpenSubagent {
	id: string;
	description: string;
	modelName: string;
	status: "running" | "idle" | "stopped" | "failed";
	/** First line of its current or last task. */
	task: string;
	/** What it does right now, while it runs; its last step when stopped or failed. */
	activity?: string;
	/** Start of its last report. */
	report?: string;
	updatedAt: number;
}

/** A provider refused the request because of a subscription limit or an empty balance. */
export interface ChatLimitInfo {
	kind: "limit" | "balance";
	provider: string;
	window?: string;
	/** Epoch milliseconds. */
	resetAt?: number;
}

export interface ChatAttachment {
	id: string;
	kind: "file" | "selection";
	/** Workspace-relative path for display, forward slashes; absolute when outside the workspace. */
	path: string;
	uri: string;
	/** 1-based inclusive lines of a selection. */
	startLine?: number;
	endLine?: number;
	/** Selection text captured when it was attached. */
	text?: string;
	languageId?: string;
	/** Why the host could not include this attachment. Set by the host only. */
	error?: string;
}

/** A subscription the chat could use after the user signs in; the model picker offers it. */
export interface ChatSignInOffer {
	provider: string;
	label: string;
	detail?: string;
	/** Its provider group, e.g. "Claude 2", when it belongs in the list of limits. */
	account?: string;
	/** It was signed in, but that sign-in ended. */
	expired?: boolean;
}

/** What the composer of a chat holds before it is sent; kept per chat across reloads. */
export interface ChatDraft {
	text: string;
	attachments: ChatAttachment[];
}

/** The working-context settings the context popup edits; the Provider Context panel edits the same settings. */
export interface ChatContextSettings {
	/** Shared working context of Codex, Claude, Coco and Cursor in tokens, as the slider stores it. */
	shared: number;
	sharedMin: number;
	sharedMax: number;
	/** The shared context follows the newest known Codex Sol window. */
	followCodex: boolean;
	/** The followed Codex model and its window, once Codex reported or catalogued one. */
	codexModel?: string;
	codexWindow?: number;
	/** Tokens a model may receive when it takes over a chat; a longer chat is compacted first. */
	switchTokens: number;
	switchMin: number;
	switchMax: number;
	/** Percent of the cleaning ceiling a chat keeps after a cleaning; absent from windows before 2.3.14. */
	cleaningTarget?: number;
	cleaningTargetMin?: number;
	cleaningTargetMax?: number;
	/** The cap on the ceiling in provider tokens (`llamacpp.chatContextBudget`); 0 when self-cleaning is off. */
	cleaningBudget?: number;
	/** Who writes the compaction summary: "" automatic, "chat" the model taking over, else a model id. */
	compactionModel: string;
}

/** A change from the context popup; absent fields stay as they are. */
export interface ChatContextSettingsChange {
	shared?: number;
	followCodex?: boolean;
	switchTokens?: number;
	cleaningTarget?: number;
	compactionModel?: string;
}

/** A message sent while the agent works; it is delivered after the current tool round. */
export interface ChatQueuedMessage {
	id: string;
	text: string;
	attachments?: ChatAttachment[];
}

export interface ChatMessage {
	id: string;
	role: "user" | "assistant";
	/** Number of the user turn; the assistant reply shares it with the user message it answers. */
	turn: number;
	createdAt: number;
	modelId?: string;
	parts: ChatPart[];
	usage?: ChatUsage;
	/** Sums over every request of this answer; the last request alone is `usage`. */
	usageTotals?: ChatUsageTotals;
	/** Newest prompt-cache counters when the provider reports them apart from context usage. */
	promptCache?: ChatPromptCache;
	/** Host context sent with this user message (date, active file); kept so every later request repeats it byte for byte. */
	hostContext?: string;
	/** Shared memory block sent before this user message; kept so later requests repeat it byte for byte. */
	memoryContext?: string;
	/** Revisions of the memory entries and index this message already shows. */
	memoryRevisions?: Array<{ id: string; revision: string }>;
	/** Display info of the attached files and selections; never their text. */
	attachments?: ChatAttachment[];
	/** The rendered <attachments> block sent to the model; kept so later requests repeat it byte for byte. */
	attachmentContext?: string;
	/** Image attachments of a user message, sent after its text to models that accept images; left out of webview views. */
	images?: ChatToolImage[];
	/** A user message the bridge sent when Retry continued a failed answer; the chat shows it as a one-line marker. */
	continuation?: ChatContinuation;
}

/** Why a continuation was sent: the notice that stopped the answer it continues. */
export interface ChatContinuation {
	error?: string;
}

/** Each pasted file; larger ones are not attached. */
export const PASTED_FILE_MAX_BYTES = 20 * 1024 * 1024;
export const PASTED_FILES_LIMIT = 10;
/** The view_image limit; providers reject larger images. */
export const IMAGE_ATTACHMENT_MAX_BYTES = 3_750_000;

/** A file pasted into the composer; the webview has its bytes but no path. */
export interface ChatPastedFile {
	name: string;
	mimeType: string;
	/** Base64. */
	data: string;
}

export interface ChatSessionMeta {
	id: string;
	title: string;
	createdAt: number;
	updatedAt: number;
	modelId?: string;
	messageCount: number;
	customTitle?: boolean;
	/** Shared with the user's other devices through remote access; remote viewers see only such chats. */
	remote?: boolean;
	/**
	 * A task another project's agent handed to this window. At depth 1 the chat may hand a task back to that
	 * window only (its `ref`, `<deviceId>/<projectKey>`); at depth 2 it hands nothing on.
	 */
	delegatedFrom?: { project: string; machine: string; ref?: string; depth?: number };
	/** Pending automatic continuation after a subscription limit. */
	autoContinue?: {
		/** Assistant message to continue. */
		messageId: string;
		/** Scheduled time in epoch milliseconds. */
		at: number;
		/** Whether automatic continuation is enabled. */
		enabled: boolean;
		/** Consecutive automatic continuations that hit the limit. */
		attempts: number;
	};
}

export type ChatSessionActivityState = "running" | "approval" | "finished";

export interface ChatSessionActivity {
	id: string;
	title: string;
	state: ChatSessionActivityState;
}

export interface ChatModelEntry {
	id: string;
	/** Name without the provider suffix, unique inside its group. */
	name: string;
	maxInputTokens: number;
	/** Tokens reserved for the answer; maxInputTokens + maxOutputTokens is the model's context window. */
	maxOutputTokens?: number;
	detail?: string;
	/** Reasoning levels the model accepts, from its configurationSchema. */
	thinking?: ChatThinkingOptions;
}

export interface ChatThinkingLevel {
	value: string;
	label: string;
	description?: string;
}

export interface ChatThinkingOptions {
	levels: ChatThinkingLevel[];
	/** The level the provider uses when the chat sends none. */
	default?: string;
}

/** A subscription window such as "5h" or "Week". */
export interface ChatQuotaWindow {
	label: string;
	/** Used share, 0-100. */
	percent: number;
	/** Epoch milliseconds. */
	resetsAt?: number;
}

/** What is left with one provider: subscription windows or an account balance. */
export interface ChatProviderQuota {
	/** Matches a model group's provider label, e.g. "Codex". */
	provider: string;
	plan?: string;
	windows: ChatQuotaWindow[];
	balance?: string;
	/** When the account's sign-in ends and has to be repeated, epoch milliseconds. */
	signInEndsAt?: number;
}

export interface ChatModelGroup {
	provider: string;
	models: ChatModelEntry[];
}

/** A starred model its provider does not list right now (signed out, limit, a failed read); the picker shows it dimmed. */
export interface ChatUnavailableFavorite {
	id: string;
	/** The name and provider group it had when it was last listed; the id when it never was. */
	name: string;
	provider: string;
}

export interface ChatRunState {
	running: boolean;
	/** Stop was requested and the turn is still settling. */
	stopping?: boolean;
	detail?: string;
}

export interface ChatToolInfo {
	name: string;
	description: string;
	enabled: boolean;
}

export interface ChatToolGroup {
	id: string;
	label: string;
	/** Shown in the picker, e.g. that VS Code may ask before running these tools. */
	note?: string;
	/** Tools of other extensions or MCP servers; VS Code's tool approval decides whether it asks before running them. */
	external?: boolean;
	tools: ChatToolInfo[];
}

export interface ChatChangedFile {
	/** Stable key of the file inside the change set. */
	id: string;
	/** Workspace-relative path with forward slashes; prefixed with the folder name in multi-root workspaces. */
	path: string;
	status: "added" | "modified" | "deleted";
	additions?: number;
	deletions?: number;
}

/** Files the agent changed that the user has not kept or undone yet. */
export interface ChatChangeSet {
	files: ChatChangedFile[];
	/** Distinct files the agent changed at or after each turn, for undoing them when that turn's message is edited. */
	sinceTurn: Array<{ turn: number; files: number }>;
	/** Outcome of the last keep or undo, e.g. that a file edited by hand was left as is. */
	notice?: string;
	/** Why change tracking is off, e.g. git is missing. */
	unavailable?: string;
}

/** One item of the plan manage_todo_list shows above the composer. */
export interface ChatTodoItem {
	id: number;
	title: string;
	status: "not-started" | "in-progress" | "completed";
}

/** Kinds the shared memory service accepts; keep in sync with SharedMemoryKind. */
export const ChatMemoryKinds = ["preference", "decision", "environment", "workflow", "externalFact", "other"] as const;

export type ChatMemoryKind = typeof ChatMemoryKinds[number];

/** The service's title cap. */
export const CHAT_MEMORY_TITLE_MAX_CHARS = 160;

/** Transport cap; the service applies its own content limits. */
export const CHAT_MEMORY_CONTENT_MAX_CHARS = 100_000;

/** A shared memory entry as the chat panel shows it. */
export interface ChatMemoryEntry {
	id: string;
	title: string;
	content: string;
	kind: string;
	scope: "global" | "workspace";
	pinned: boolean;
	tags: string[];
	/** Epoch milliseconds. */
	updatedAt: number;
	expiresAt?: number;
	expired: boolean;
}

/** What the panel may change; the other entry fields stay as they are. */
export interface ChatMemorySaveInput {
	id?: string;
	title: string;
	content: string;
	kind: string;
	scope: "global" | "workspace";
	pinned: boolean;
}

export interface ChatQuestionOption {
	label: string;
	description?: string;
	recommended?: boolean;
	/** Preselected in the card without the "Recommended" tag. */
	checked?: boolean;
}

export interface ChatQuestion {
	header: string;
	question: string;
	message?: string;
	options?: ChatQuestionOption[];
	multiSelect?: boolean;
	allowFreeformInput?: boolean;
}

export interface ChatQuestionAnswer {
	header: string;
	selected: string[];
	freeform?: string;
}

/** Questions ask_questions waits on; the user answers or skips them in the chat. */
export interface ChatQuestionRequest {
	id: string;
	messageId: string;
	callId: string;
	questions: ChatQuestion[];
	/** Heading above the questions; the card's aria-label uses it too. */
	title?: string;
	submitLabel?: string;
	skipLabel?: string;
}

/**
 * What an "Always allow" choice covers: a kind of action, never one path or command line,
 * for example every write outside the workspace or every command the `git restore` rule holds.
 */
export interface ChatApprovalKind {
	/** Stored in `llamacpp.chat.alwaysAllow`, e.g. "write-outside-workspace" or "command:git-restore". */
	key: string;
	/** Shown on the card and in the Tools list. */
	label: string;
}

/** A tool call held until the user allows or denies it. */
export interface ChatApprovalRequest {
	id: string;
	messageId: string;
	callId: string;
	toolName: string;
	title: string;
	/** What will run, e.g. the command line or the target path. */
	detail: string;
	/** Why it needs confirmation, e.g. the matched dangerous-command rule. */
	reason: string;
	/** Kinds the call belongs to; "Always allow" stores all of them. Absent: the card offers Allow and Deny only. */
	kinds?: ChatApprovalKind[];
	/** Who asks when it is not the chat's own agent, e.g. "Subagent: review the plan". */
	origin?: string;
}

/** Composer that requested an attachment; omitted for host-initiated additions. */
export type ChatAttachmentTarget = "draft" | "edit";

/**
 * running: its process works now; ready: it is on and waits for a command it knows; off: turned off by the user;
 * failed: SubHarness turned it off after an error; available: found in the project folder, not installed.
 */
export type ChatPluginState = "running" | "ready" | "off" | "failed" | "available";

export interface ChatPluginInfo {
	id: string;
	name: string;
	version: string;
	description?: string;
	state: ChatPluginState;
	/** Installed for every project on this computer, or for this one. */
	scope: "all" | "project";
	/** Why it was turned off, or cannot be installed. */
	problem?: string;
	problemAt?: number;
	/** The version before, kept for a way back. */
	previous?: string;
	/** A newer version in the project folder. */
	update?: string;
	/** What it changes in the chat, such as "changes calls of run_in_terminal". */
	effects?: string[];
	/** The user offers it to the windows linked with Remote. */
	shared?: boolean;
	/** The computer that shares it, when it can be installed or updated from there. */
	from?: string;
}

/** CSS variables plugins set for the chat; "dark" and "light" win over "all". */
export type ChatPluginTheme = Partial<Record<"all" | "dark" | "light", Record<string, string>>>;

/** Something a plugin shows. Its layout is drawn by plugin-template.ts, which runs and loads nothing of it. */
export interface ChatPluginView {
	key: string;
	pluginId: string;
	name: string;
	/** "answer": at the end of the newest answer; "command": under its command's row; "strip": above the input. */
	place: "answer" | "command" | "strip";
	/** The call that started its command, when that is a row of this chat. */
	callId?: string;
	layout: { html: string; css?: string };
	/** Absent until the plugin sent its first values. */
	data?: Record<string, unknown>;
	/** The view was closed with this line, which stays under the command's row. */
	summary?: string;
}

/** A command of the chat while it runs, and how it ended; shown under the row of its call. */
export interface ChatLiveCommand {
	callId: string;
	startedAt: number;
	/** The end of the output so far. */
	output: string;
	ended?: { exitCode?: number; durationMs: number };
}

/** Host → webview. */
export type HostMessage =
	| {
		type: "init"; session: ChatSessionMeta; messages: ChatMessage[]; models: ChatModelGroup[]; selectedModelId?: string; run: ChatRunState;
		tools: ChatToolGroup[]; approvals: ChatApprovalRequest[]; questions?: ChatQuestionRequest[]; changes: ChatChangeSet;
		/** Chosen reasoning level of the selected model; absent means the model's default. */
		selectedThinking?: string;
		quota: ChatProviderQuota[];
		activity: ChatSessionActivity[];
		queued?: ChatQueuedMessage[];
		/** The shown chat's unsent text and attachments; the composer takes them over when the chat changes. */
		draft?: ChatDraft;
		signIn?: ChatSignInOffer[];
		contextSettings?: ChatContextSettings;
		/** Model ids starred in the model picker, oldest first; the picker opens on them. */
		favoriteModels?: string[];
		/** Starred models that are not listed right now. */
		unavailableFavorites?: ChatUnavailableFavorite[];
		/** Subagents kept open in the shown chat. */
		subagents?: ChatOpenSubagent[];
		/** Kinds of actions that run without an approval card. */
		alwaysAllowed?: ChatApprovalKind[];
		/** Remote access is on, so chats can be shared with other devices. */
		remoteEnabled?: boolean;
		/** Absent when the window offers no plugins. */
		plugins?: ChatPluginInfo[];
		pluginViews?: ChatPluginView[];
		pluginTheme?: ChatPluginTheme;
		/** Commands of the chat that run for a while, and the last that did. */
		liveCommands?: ChatLiveCommand[];
	}
	/** `error`: why the change a remote viewer asked for did not work; the window itself shows a message. */
	| { type: "plugins"; plugins: ChatPluginInfo[]; theme?: ChatPluginTheme; error?: string }
	/** Everything plugins show in the open chat; sent when a view opens or closes. */
	| { type: "pluginViews"; views: ChatPluginView[] }
	/** New values of one view, a few times a second at most. */
	| { type: "pluginData"; key: string; data: Record<string, unknown> }
	/** New output of a running command of the open chat, or its end. */
	| { type: "liveCommand"; command: ChatLiveCommand }
	| { type: "changes"; changes: ChatChangeSet }
	/** Remote access was turned on or off. */
	| { type: "remoteAvailability"; enabled: boolean }
	| { type: "contextSettings"; settings: ChatContextSettings }
	| { type: "models"; models: ChatModelGroup[]; selectedModelId?: string; selectedThinking?: string; signIn?: ChatSignInOffer[]; favoriteModels?: string[]; unavailableFavorites?: ChatUnavailableFavorite[] }
	| { type: "quota"; quota: ChatProviderQuota[] }
	/** The shared memory entries visible here; notice is the last save or delete error. */
	| { type: "memory"; enabled: boolean; projectLabel?: string; entries: ChatMemoryEntry[]; notice?: string }
	| { type: "session"; session: ChatSessionMeta }
	/** Chats for the history list, newest first; empty chats other than the active one are left out. */
	| { type: "sessions"; sessions: ChatSessionMeta[]; activeId: string }
	/** Opens the chat list, e.g. from the view title button. */
	| { type: "showSessions" }
	| { type: "tools"; tools: ChatToolGroup[] }
	| { type: "messageAdded"; message: ChatMessage }
	| { type: "partAdded"; messageId: string; part: ChatStructuredPart }
	| { type: "textDelta"; messageId: string; kind: ChatTextKind; text: string }
	| { type: "usage"; messageId: string; usage?: ChatUsage; totals?: ChatUsageTotals; promptCache?: ChatPromptCache }
	/** The message and everything after it were removed (an earlier message was edited). */
	| { type: "truncated"; messageId: string }
	| { type: "run"; run: ChatRunState }
	| { type: "approval"; request: ChatApprovalRequest }
	| { type: "approvalResolved"; id: string; allowed: boolean }
	/** The kinds of actions that run without an approval card changed. */
	| { type: "alwaysAllowed"; kinds: ChatApprovalKind[] }
	/** Questions the agent waits on; the webview shows an answer card. */
	| { type: "questions"; request: ChatQuestionRequest }
	| { type: "questionsResolved"; id: string }
	| { type: "toolResultFull"; messageId: string; callId: string; text: string }
	| { type: "partTextFull"; messageId: string; index: number; text: string }
	/** Answers loadImage; openable: this view may open the original in VS Code. */
	| ({ type: "imageLoaded"; source: ChatImageSource; openable: boolean } & ChatImageAnswer)
	/** Answers searchFiles with the same seq. */
	| { type: "fileMatches"; seq: number; files: ChatFileMatch[] }
	/** Live state of a running subagent; the finished run arrives as a "subagent" part. */
	| { type: "subagent"; messageId: string; run: ChatSubagentRun }
	/** The shown chat's open subagents changed. */
	| { type: "subagents"; sessionId: string; subagents: ChatOpenSubagent[] }
	/** Chats other than the shown one that run, wait for an approval or finished unseen. */
	| { type: "activity"; activity: ChatSessionActivity[] }
	/** Attachments to show in the composer; they are sent with the next message. */
	| { type: "attachmentsAdded"; attachments: ChatAttachment[]; target?: ChatAttachmentTarget }
	/** The shown chat's queue changed. */
	| { type: "queued"; queued: ChatQueuedMessage[] }
	/** Puts messages taken back from the queue into the composer, e.g. after Stop. */
	| { type: "restoreDraft"; text: string; attachments: ChatAttachment[] }
	/** Another view of the shown chat changed its draft; the composer replaces its content. */
	| { type: "draft"; sessionId: string; draft: ChatDraft };

/** Webview → host. */
export type WebviewMessage =
	| { type: "ready" }
	| { type: "send"; text: string; attachments?: ChatAttachment[] }
	/** The composer's unsent text and attachments of a chat; empty ones remove the draft. */
	| { type: "saveDraft"; sessionId: string; text: string; attachments: ChatAttachment[] }
	/** Removes a queued message before it is delivered. */
	| { type: "removeQueued"; id: string }
	/** Opens the attachment picker; the picked files come back as "attachmentsAdded". */
	| { type: "pickAttachments"; target?: ChatAttachmentTarget }
	/** Files dropped on the composer. */
	| { type: "addAttachments"; uris: string[]; target?: ChatAttachmentTarget }
	/** Workspace files for an `@` mention; answered with "fileMatches". */
	| { type: "searchFiles"; query: string; seq: number }
	/** Cleans the chat's context now instead of at its ceiling. */
	| { type: "compactChat" }
	/** Screenshots and files pasted or dropped from outside VS Code; they come back as "attachmentsAdded". */
	| { type: "pasteFiles"; files: ChatPastedFile[]; target?: ChatAttachmentTarget }
	/** Starts the sign-in of a subscription from the model picker's offers. */
	| { type: "signIn"; provider: string }
	| { type: "openAttachment"; attachment: ChatAttachment }
	/** Opens an image of a tool result in VS Code's image viewer. */
	| { type: "openToolImage"; messageId: string; callId: string; index: number }
	/** Asks for an image to show in the chat; answered with "imageLoaded". */
	| { type: "loadImage"; source: ChatImageSource }
	/** Opens a file or folder named by a Markdown link or a path in inline code of a message. */
	| { type: "openFileReference"; target: string }
	/**
	 * Replaces an earlier user message: it and everything after it are dropped, then the text is sent as a new turn.
	 * undoChanges also restores the files the agent changed since that message.
	 * attachments: the attachments to send with the edited text; absent keeps the original ones.
	 */
	| { type: "editMessage"; messageId: string; text: string; undoChanges?: boolean; attachments?: ChatAttachment[] }
	/** Continues the failed answer (messageId): its work stays and a continuation message asks the model to finish. */
	| { type: "retryTurn"; messageId: string }
	/** The limit card's "Continue on Claude 2": the chat takes that model and continues the answer like Retry. */
	| { type: "continueOnModel"; messageId: string; modelId: string }
	/** Closes an open subagent from the panel above the input. */
	| { type: "closeSubagent"; sessionId: string; subagentId: string }
	/** Stops one running subagent; the main agent keeps working. The card sends callId, the panel subagentId. */
	| { type: "stopSubagent"; sessionId: string; callId?: string; subagentId?: string }
	/** The limit card's checkbox: continue the answer (messageId) by itself once the limit resets. */
	| { type: "setAutoContinue"; sessionId: string; messageId: string; enabled: boolean }
	/** Without ids the whole change set is kept or undone. */
	| { type: "keepChanges"; ids?: string[] }
	| { type: "undoChanges"; ids?: string[] }
	| { type: "openChange"; id: string }
	| { type: "stop" }
	| { type: "selectModel"; modelId: string }
	/** Stars or unstars a model in the model picker. */
	| { type: "setFavoriteModel"; modelId: string; favorite: boolean }
	/** Reasoning level for the selected model; remembered per model. */
	| { type: "selectThinking"; value: string }
	/** Asks the providers for fresh limits and balances, e.g. when the quota popup opens. */
	| { type: "refreshQuota" }
	/** Saves the context popup's sliders and Codex toggle. */
	| { type: "saveContextSettings"; change: ChatContextSettingsChange }
	| { type: "setToolsEnabled"; names: string[]; enabled: boolean }
	/** always: the call's kinds run without asking from now on, in every workspace. */
	| { type: "approve"; id: string; allow: boolean; always?: boolean }
	/** Takes a kind of action off the always-allowed list; its calls ask again. */
	| { type: "revokeAlwaysAllow"; key: string }
	/** Answers to a questions message; answers absent means the user skipped. */
	| { type: "answerQuestions"; id: string; answers?: ChatQuestionAnswer[] }
	| { type: "newChat" }
	| { type: "listSessions" }
	| { type: "openSession"; sessionId: string }
	| { type: "deleteSession"; sessionId: string }
	| { type: "renameSession"; sessionId: string; title: string }
	/** Shares a chat with the user's other devices, or stops sharing it. */
	| { type: "setSessionRemote"; sessionId: string; remote: boolean }
	| { type: "exportSession"; sessionId: string }
	| { type: "loadToolResult"; messageId: string; callId: string }
	| { type: "loadPartText"; messageId: string; index: number }
	/** Asks for the shared memory visible in this project, e.g. when the panel opens. */
	| { type: "listMemory" }
	| { type: "saveMemory"; entry: ChatMemorySaveInput }
	| { type: "deleteMemory"; id: string }
	/** Ctrl+C for the running command of this call. */
	| { type: "stopCommand"; callId: string }
	/** Asks for a fresh plugin list, e.g. when the panel opens. */
	| { type: "listPlugins" }
	/** A button of a plugin's layout was pressed. */
	| { type: "pluginAction"; key: string; action: string }
	| { type: "managePlugin"; id: string; change: ChatPluginChange };

/** install takes the version in the project folder, or that of the computer in `from`; fix hands the plugin's error to the agent. */
export type ChatPluginChange = "enable" | "disable" | "install" | "rollback" | "remove" | "log" | "fix" | "share" | "unshare";
export const CHAT_PLUGIN_CHANGES: readonly ChatPluginChange[] = ["enable", "disable", "install", "rollback", "remove", "log", "fix", "share", "unshare"];

/** Tool results longer than this reach the webview as a preview; the full text is loaded on request. */
export const WEBVIEW_TOOL_RESULT_PREVIEW_CHARS = 600;

/** Thinking longer than this reaches the webview as its tail; the full text is loaded on request. */
export const WEBVIEW_THINKING_PREVIEW_CHARS = 1_000;

/** Streaming text joins the last part when it has the same kind, otherwise it starts a new part. */
export function appendChatText(parts: ChatPart[], kind: ChatTextKind, text: string): void {
	if (!text) { return; }
	const last = parts.at(-1);
	if (last && last.kind === kind) { last.text += text; return; }
	parts.push({ kind, text });
}

/** Applies one host update to a message list in place; the host and the webview use the same rules. */
export function applyHostUpdate(messages: ChatMessage[], update: HostMessage): void {
	const find = (id: string) => messages.find(message => message.id === id);
	switch (update.type) {
		case "messageAdded": messages.push(update.message); break;
		case "partAdded": find(update.messageId)?.parts.push(update.part); break;
		case "textDelta": { const message = find(update.messageId); if (message) { appendChatText(message.parts, update.kind, update.text); } break; }
		case "usage": {
			const message = find(update.messageId);
			if (message) {
				if (update.usage) {
					message.usage = update.usage;
				}
				if (update.totals) {
					message.usageTotals = update.totals;
				}
				if (update.promptCache) {
					message.promptCache = update.promptCache;
				}
			}
			break;
		}
		case "truncated": { const index = messages.findIndex(message => message.id === update.messageId); if (index >= 0) { messages.splice(index); } break; }
		default: break;
	}
}
