import {
	applyHostUpdate,
	type ChatApprovalKind,
	type ChatApprovalRequest,
	type ChatAttachment,
	type ChatAttachmentTarget,
	type ChatChangeSet,
	type ChatContextSettings,
	type ChatDraft,
	type ChatFileMatch,
	type ChatMemoryEntry,
	type ChatMessage,
	type ChatModelGroup,
	type ChatOpenSubagent,
	type ChatPluginInfo,
	type ChatPluginTheme,
	type ChatProviderQuota,
	type ChatQueuedMessage,
	type ChatQuestionRequest,
	type ChatRunState,
	type ChatSessionActivity,
	type ChatSessionMeta,
	type ChatSignInOffer,
	type ChatSubagentRun,
	type ChatUnavailableFavorite,
	type ChatTodoItem,
	type ChatToolGroup,
	type ChatUsage,
	type HostMessage,
} from "../shared/protocol";
import { latestTodoList } from "../shared/todo";
import { postMessage } from "./api";
import { images } from "./image-cache";
import { LiveCommandViews } from "./live-command-views";
import { PluginViews } from "./plugin-views";

const HOST_MESSAGE_TYPES = new Set([
	"init",
	"changes",
	"contextSettings",
	"models",
	"quota",
	"memory",
	"session",
	"sessions",
	"showSessions",
	"tools",
	"messageAdded",
	"partAdded",
	"textDelta",
	"usage",
	"truncated",
	"run",
	"alwaysAllowed",
	"remoteAvailability",
	"approval",
	"approvalResolved",
	"questions",
	"questionsResolved",
	"toolResultFull",
	"partTextFull",
	"imageLoaded",
	"fileMatches",
	"subagent",
	"subagents",
	"activity",
	"attachmentsAdded",
	"plugins",
	"pluginViews",
	"pluginData",
	"liveCommand",
	"queued",
	"restoreDraft",
	"draft",
]);

/** Typing pauses this long before the draft goes to the host. */
const DRAFT_SAVE_DELAY_MS = 300;

const MAX_PENDING_ATTACHMENTS = 20;

function attachmentKey(attachment: ChatAttachment): string {
	return `${attachment.uri}:${attachment.startLine ?? ""}:${attachment.endLine ?? ""}`;
}

/** Appends unseen attachments in order, up to the cap; the same array length when nothing was added. */
function mergeAttachments(current: readonly ChatAttachment[], added: readonly ChatAttachment[]): ChatAttachment[] {
	const keys = new Set(current.map(attachmentKey));
	const next = current.slice(0, MAX_PENDING_ATTACHMENTS);
	for (const attachment of added) {
		if (next.length >= MAX_PENDING_ATTACHMENTS) {
			break;
		}
		const key = attachmentKey(attachment);
		if (keys.has(key)) {
			continue;
		}
		keys.add(key);
		next.push(attachment);
	}
	return next;
}

/** Appends attachments with unseen ids in order, up to the cap. */
function mergeAttachmentsById(current: readonly ChatAttachment[], added: readonly ChatAttachment[]): ChatAttachment[] {
	const ids = new Set(current.map(attachment => attachment.id));
	const next = current.slice(0, MAX_PENDING_ATTACHMENTS);
	for (const attachment of added) {
		if (next.length >= MAX_PENDING_ATTACHMENTS) {
			break;
		}
		if (ids.has(attachment.id)) {
			continue;
		}
		ids.add(attachment.id);
		next.push(attachment);
	}
	return next;
}

/** Webview-side chat state shared by the Preact tree; every host update bumps one message version. */
export class ChatStore {
	session: ChatSessionMeta | undefined;
	/** Undefined until the first chat list arrives. */
	sessions: ChatSessionMeta[] | undefined;
	activeSessionId: string | undefined;
	/** Bumped when the host asks the history popup to open. */
	showSessionsRequest = 0;
	messages: ChatMessage[] = [];
	models: ChatModelGroup[] = [];
	tools: ChatToolGroup[] = [];
	approvals: ChatApprovalRequest[] = [];
	alwaysAllowed: ChatApprovalKind[] = [];
	/** Remote access is on: chats can be shared with the user's other devices. */
	remoteEnabled = false;
	/** Question cards the agent waits on. */
	questionRequests: ChatQuestionRequest[] = [];
	/** The newest plan the agent kept with manage_todo_list; undefined until it calls the tool. */
	todoList: ChatTodoItem[] | undefined;
	changes: ChatChangeSet = { files: [], sinceTurn: [] };
	/** Chosen reasoning level of the selected model; absent means the model's default. */
	selectedThinking: string | undefined;
	quota: ChatProviderQuota[] = [];
	/** Shared memory as the panel last saw it; loaded stays false until the host answers. */
	memory: { loaded: boolean; enabled: boolean; projectLabel?: string; entries: ChatMemoryEntry[]; notice?: string } = {
		loaded: false,
		enabled: false,
		entries: [],
	};
	activity: ChatSessionActivity[] = [];
	/** Messages sent while the agent works; they go out after the current tool round. */
	queued: ChatQueuedMessage[] = [];
	/** Text the composer should take over, e.g. what Stop took back from the queue. */
	draftRequest: { text: string; seq: number } | undefined;
	/** Attachments shown in the composer; they are sent with the next message and stay with their chat. */
	pendingAttachments: ChatAttachment[] = [];
	/** The main composer's text as last reported; the composer owns the live value. */
	draftText = "";
	/** Bumped when the composer must start over with draftText, e.g. after a chat switch. */
	composerKey = 0;
	/** The user message being edited; the composer shows and changes its attachments. */
	editing: { messageId: string; attachments: ChatAttachment[] } | undefined;
	selectedModelId: string | undefined;
	/** Subscriptions the model picker offers to sign in to. */
	signIn: ChatSignInOffer[] = [];
	/** The sliders of the context popup; absent when the host offers none. */
	contextSettings: ChatContextSettings | undefined;
	/** Starred model ids; the model picker opens on them. */
	favoriteModels: string[] = [];
	/** Starred models no provider lists right now; the picker shows them dimmed. */
	unavailableFavorites: ChatUnavailableFavorite[] = [];
	/** Subagents kept open in the shown chat; the panel above the input lists them. */
	openSubagents: ChatOpenSubagent[] = [];
	/** Plugins of this project; undefined when the window offers none. */
	plugins: ChatPluginInfo[] | undefined;
	/** Why the last change from a phone or browser did not work. */
	pluginsError: string | undefined;
	pluginTheme: ChatPluginTheme | undefined;
	/** What plugins show in this chat, with its live values. */
	readonly pluginViews = new PluginViews();
	/** Commands of this chat that run for a while, with their output so far. */
	readonly liveCommands = new LiveCommandViews();
	run: ChatRunState = { running: false };
	/** The chat is open on a phone or in a browser, away from the window's files and panels. */
	remote = false;
	latestUsage: ChatUsage | undefined;
	/** The newest answer to an `@` search. */
	fileMatches: { seq: number; files: ChatFileMatch[] } | undefined;

	private readonly versions = new Map<string, number>();
	private readonly messageById = new Map<string, ChatMessage>();
	private readonly indexById = new Map<string, number>();
	private readonly liveSubagentRuns = new Map<string, ChatSubagentRun>();
	private readonly pendingToolResults = new Set<string>();
	private readonly pendingPartTexts = new Set<string>();
	private readonly listeners = new Set<() => void>();
	private versionSeq = 0;
	private draftSeq = 0;
	/** The chat draftText and pendingAttachments belong to. */
	private draftSessionId: string | undefined;
	private draftTimer: ReturnType<typeof setTimeout> | undefined;
	private draftDirty = false;

	/** The main composer reports its text here; the edit composer does not. */
	setDraftText = (text: string): void => {
		if (text === this.draftText) {
			return;
		}
		this.draftText = text;
		this.scheduleDraftSave();
	};

	/** Sends a pending draft now, e.g. before the chat changes or the view goes away. */
	flushDraft = (): void => {
		if (this.draftTimer !== undefined) {
			clearTimeout(this.draftTimer);
			this.draftTimer = undefined;
		}
		if (!this.draftDirty || this.draftSessionId === undefined) {
			return;
		}
		this.draftDirty = false;
		postMessage({ type: "saveDraft", sessionId: this.draftSessionId, text: this.draftText, attachments: this.pendingAttachments });
	};

	private scheduleDraftSave(): void {
		this.draftDirty = true;
		if (this.draftTimer !== undefined) {
			clearTimeout(this.draftTimer);
		}
		this.draftTimer = setTimeout(this.flushDraft, DRAFT_SAVE_DELAY_MS);
	}

	/** The composer drops its text and starts over with the given draft. */
	private replaceDraft(draft: ChatDraft | undefined): void {
		if (this.draftTimer !== undefined) {
			clearTimeout(this.draftTimer);
			this.draftTimer = undefined;
		}
		this.draftDirty = false;
		this.draftText = draft?.text ?? "";
		this.pendingAttachments = [...draft?.attachments ?? []];
		this.composerKey += 1;
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	};

	versionOf = (messageId: string): number => this.versions.get(messageId) ?? 0;

	/** Live state of a running subagent, until its finished part arrives. */
	subagentRun = (callId: string): ChatSubagentRun | undefined => this.liveSubagentRuns.get(callId);

	/** Asks the host for a full tool result; the webview holds only its preview. */
	loadToolResult = (messageId: string, callId: string): void => {
		if (this.pendingToolResults.has(callId)) {
			return;
		}
		this.pendingToolResults.add(callId);
		postMessage({ type: "loadToolResult", messageId, callId });
	};

	toolResultPending = (callId: string): boolean => this.pendingToolResults.has(callId);

	/** Asks the host for the full thinking text; the webview holds only its tail. */
	loadPartText = (messageId: string, index: number): void => {
		const key = `${messageId}:${index}`;
		if (this.pendingPartTexts.has(key)) {
			return;
		}
		this.pendingPartTexts.add(key);
		postMessage({ type: "loadPartText", messageId, index });
	};

	partTextPending = (messageId: string, index: number): boolean => this.pendingPartTexts.has(`${messageId}:${index}`);

	indexOf = (messageId: string): number | undefined => this.indexById.get(messageId);

	/** Files changed at the exact turn, else at the nearest later turn, else 0. */
	filesChangedSince = (turn: number): number => {
		let result = 0;
		let nearest = Number.POSITIVE_INFINITY;
		for (const entry of this.changes.sinceTurn) {
			if (entry.turn === turn) {
				return entry.files;
			}
			if (entry.turn > turn && entry.turn < nearest) {
				nearest = entry.turn;
				result = entry.files;
			}
		}
		return result;
	};

	/** Applies a toggle locally first; the host answers with a fresh tools message. */
	setToolsEnabled = (names: string[], enabled: boolean): void => {
		if (names.length === 0) {
			return;
		}
		const targets = new Set(names);
		let changed = false;
		this.tools = this.tools.map(group => {
			let groupChanged = false;
			const tools = group.tools.map(tool => {
				if (!targets.has(tool.name) || tool.enabled === enabled) {
					return tool;
				}
				groupChanged = true;
				return { ...tool, enabled };
			});
			if (!groupChanged) {
				return group;
			}
			changed = true;
			return { ...group, tools };
		});
		if (changed) {
			this.listeners.forEach(listener => listener());
		}
	};

	removeAttachment = (id: string): void => {
		const next = this.pendingAttachments.filter(attachment => attachment.id !== id);
		if (next.length === this.pendingAttachments.length) {
			return;
		}
		this.pendingAttachments = next;
		this.scheduleDraftSave();
		this.listeners.forEach(listener => listener());
	};

	/** A window before 2.3.14 takes no stars from a phone or browser; it is told by the context settings it does not send. */
	get canStarModels(): boolean {
		return !this.remote || this.contextSettings !== undefined;
	}

	/** Shows the star at once; the host's next model list confirms it. */
	setFavoriteModel = (modelId: string, favorite: boolean): void => {
		const others = this.favoriteModels.filter(id => id !== modelId);
		this.favoriteModels = favorite ? [...others, modelId] : others;
		if (!favorite) {
			this.unavailableFavorites = this.unavailableFavorites.filter(entry => entry.id !== modelId);
		}
		this.listeners.forEach(listener => listener());
		postMessage({ type: "setFavoriteModel", modelId, favorite });
	};

	/** Opens the editor on a user message, with the attachments it was sent with. */
	startEdit = (messageId: string): void => {
		const message = this.messageById.get(messageId);
		if (!message || message.role !== "user" || message.continuation) {
			return;
		}
		this.editing = { messageId, attachments: [...message.attachments ?? []] };
		this.listeners.forEach(listener => listener());
	};

	cancelEdit = (): void => {
		if (!this.editing) {
			return;
		}
		this.editing = undefined;
		this.listeners.forEach(listener => listener());
	};

	removeEditAttachment = (id: string): void => {
		const editing = this.editing;
		if (!editing) {
			return;
		}
		const next = editing.attachments.filter(attachment => attachment.id !== id);
		if (next.length === editing.attachments.length) {
			return;
		}
		this.editing = { ...editing, attachments: next };
		this.listeners.forEach(listener => listener());
	};

	/** Hands the pending attachments to the message that is being sent. */
	takeAttachments = (): ChatAttachment[] => {
		const taken = this.pendingAttachments;
		this.pendingAttachments = [];
		if (taken.length > 0) {
			this.scheduleDraftSave();
			this.listeners.forEach(listener => listener());
		}
		return taken;
	};

	receive = (event: MessageEvent): void => {
		const update: unknown = event.data;
		if (!update || typeof update !== "object" || !HOST_MESSAGE_TYPES.has((update as { type?: string }).type ?? "")) {
			return;
		}
		if ((update as HostMessage).type === "pluginData") {
			// Several times a second: only the view itself draws again, not the chat around it.
			const { key, data } = update as Extract<HostMessage, { type: "pluginData" }>;
			this.pluginViews.receive(key, data);
			return;
		}
		if ((update as HostMessage).type === "liveCommand") {
			this.liveCommands.receive((update as Extract<HostMessage, { type: "liveCommand" }>).command);
			return;
		}
		this.apply(update as HostMessage);
		this.listeners.forEach(listener => listener());
	};

	private apply(update: HostMessage): void {
		switch (update.type) {
			case "init":
				// Another chat: the old one's pending draft goes out first, then the new one's comes in.
				if (update.session.id !== this.draftSessionId) {
					this.flushDraft();
					images.clear();
					this.draftSessionId = update.session.id;
					this.replaceDraft(update.draft);
				}
				this.session = update.session;
				this.activeSessionId = update.session.id;
				this.messages = update.messages;
				this.models = update.models;
				this.tools = update.tools;
				this.selectedThinking = update.selectedThinking;
				this.quota = update.quota;
				this.activity = update.activity;
				this.approvals = update.approvals;
				this.alwaysAllowed = update.alwaysAllowed ?? [];
				this.remoteEnabled = update.remoteEnabled === true;
				this.questionRequests = update.questions ?? [];
				this.changes = update.changes;
				this.selectedModelId = update.selectedModelId;
				this.signIn = update.signIn ?? [];
				this.contextSettings = update.contextSettings;
				this.favoriteModels = update.favoriteModels ?? [];
				this.unavailableFavorites = update.unavailableFavorites ?? [];
				this.openSubagents = update.subagents ?? [];
				this.plugins = update.plugins;
				this.pluginTheme = update.pluginTheme;
				this.pluginViews.set(update.pluginViews ?? []);
				this.liveCommands.set(update.liveCommands ?? []);
				this.run = update.run;
				this.queued = update.queued ?? [];
				this.editing = undefined;
				this.liveSubagentRuns.clear();
				this.rebuildIndexes();
				return;
			case "plugins":
				this.plugins = update.plugins;
				this.pluginsError = update.error;
				this.pluginTheme = update.theme;
				return;
			case "pluginViews":
				this.pluginViews.set(update.views);
				return;
			case "pluginData":
			case "liveCommand":
				return;
			case "changes":
				this.changes = update.changes;
				return;
			case "remoteAvailability":
				this.remoteEnabled = update.enabled;
				return;
			case "contextSettings":
				this.contextSettings = update.settings;
				return;
			case "models":
				this.models = update.models;
				this.signIn = update.signIn ?? [];
				if (update.favoriteModels) {
					this.favoriteModels = update.favoriteModels;
					this.unavailableFavorites = update.unavailableFavorites ?? [];
				}
				if (update.selectedModelId !== undefined) {
					this.selectedModelId = update.selectedModelId;
				}
				this.selectedThinking = update.selectedThinking;
				return;
			case "quota":
				this.quota = update.quota;
				return;
			case "memory":
				this.memory = {
					loaded: true,
					enabled: update.enabled,
					...(update.projectLabel === undefined ? {} : { projectLabel: update.projectLabel }),
					entries: update.entries,
					...(update.notice === undefined ? {} : { notice: update.notice }),
				};
				return;
			case "activity":
				this.activity = update.activity;
				return;
			case "queued":
				this.queued = update.queued;
				return;
			case "restoreDraft":
				this.pendingAttachments = mergeAttachmentsById(this.pendingAttachments, update.attachments);
				this.draftSeq += 1;
				this.draftRequest = { text: update.text, seq: this.draftSeq };
				this.scheduleDraftSave();
				return;
			case "draft":
				if (update.sessionId === this.draftSessionId) {
					this.replaceDraft(update.draft);
				}
				return;
			case "session":
				this.session = update.session;
				return;
			case "sessions":
				this.sessions = update.sessions;
				this.activeSessionId = update.activeId;
				return;
			case "showSessions":
				this.showSessionsRequest += 1;
				return;
			case "tools":
				this.tools = update.tools;
				return;
			case "alwaysAllowed":
				this.alwaysAllowed = update.kinds;
				return;
			case "approval":
				if (!this.approvals.some(request => request.id === update.request.id)) {
					this.approvals = [...this.approvals, update.request];
				}
				return;
			case "approvalResolved":
				this.approvals = this.approvals.filter(request => request.id !== update.id);
				return;
			case "questions":
				if (!this.questionRequests.some(request => request.id === update.request.id)) {
					this.questionRequests = [...this.questionRequests, update.request];
				}
				return;
			case "questionsResolved":
				this.questionRequests = this.questionRequests.filter(request => request.id !== update.id);
				return;
			case "truncated": {
				const removed = this.indexOf(update.messageId);
				const edited = this.editing ? this.indexOf(this.editing.messageId) : undefined;
				if (removed !== undefined && (edited === undefined || edited >= removed)) {
					this.editing = undefined;
				}
				applyHostUpdate(this.messages, update);
				this.liveSubagentRuns.clear();
				this.rebuildIndexes();
				return;
			}
			case "run":
				this.run = update.run;
				return;
			case "toolResultFull": {
				const message = this.messageById.get(update.messageId);
				const part = message?.parts.find(candidate => candidate.kind === "toolResult" && candidate.callId === update.callId);
				if (part && part.kind === "toolResult") {
					part.text = update.text;
					part.preview = false;
					delete part.fullLength;
					this.pendingToolResults.delete(update.callId);
					this.bump(update.messageId);
				}
				return;
			}
			case "partTextFull": {
				const part = this.messageById.get(update.messageId)?.parts[update.index];
				if (part && (part.kind === "text" || part.kind === "thinking")) {
					part.text = update.text;
					part.preview = false;
					this.pendingPartTexts.delete(`${update.messageId}:${update.index}`);
					this.bump(update.messageId);
				}
				return;
			}
			case "imageLoaded":
				images.receive(update.source, update, update.openable);
				return;
			case "fileMatches":
				this.fileMatches = { seq: update.seq, files: update.files };
				return;
			case "partAdded":
				applyHostUpdate(this.messages, update);
				if (update.part.kind === "compaction" && update.part.cleaning) {
					this.latestUsage = { promptTokens: update.part.tokensAfter };
				}
				if (update.part.kind === "subagent") {
					this.liveSubagentRuns.delete(update.part.callId);
				}
				if (update.part.kind === "toolResult") {
					this.todoList = latestTodoList(this.messages);
				}
				this.bump(update.messageId);
				return;
			case "subagent":
				this.liveSubagentRuns.set(update.run.callId, update.run);
				this.bump(update.messageId);
				return;
			case "subagents":
				if (update.sessionId === this.session?.id) {
					this.openSubagents = update.subagents;
				}
				return;
			case "attachmentsAdded":
				this.addPendingAttachments(update.attachments, update.target);
				return;
			default:
				applyHostUpdate(this.messages, update);
				if (update.type === "messageAdded") {
					this.messageById.set(update.message.id, update.message);
					this.indexById.set(update.message.id, this.messages.length - 1);
					this.versions.set(update.message.id, this.nextVersion());
					this.todoList = latestTodoList(this.messages);
				} else {
					if (update.type === "usage" && update.usage) {
						this.latestUsage = update.usage;
					}
					this.bump(update.messageId);
				}
		}
	}

	private addPendingAttachments(attachments: readonly ChatAttachment[], destination?: ChatAttachmentTarget): void {
		if (destination === "edit" && !this.editing) {
			return;
		}
		const editing = destination !== "draft" ? this.editing : undefined;
		const target = editing ? editing.attachments : this.pendingAttachments;
		const next = mergeAttachments(target, attachments);
		if (next.length === target.length) {
			return;
		}
		if (editing) {
			this.editing = { ...editing, attachments: next };
		} else {
			this.pendingAttachments = next;
			this.scheduleDraftSave();
		}
	}

	private rebuildIndexes(): void {
		this.messageById.clear();
		this.indexById.clear();
		this.versions.clear();
		this.pendingToolResults.clear();
		this.pendingPartTexts.clear();
		this.messages.forEach((message, index) => {
			this.messageById.set(message.id, message);
			this.indexById.set(message.id, index);
			this.versions.set(message.id, this.nextVersion());
		});
		let latest: ChatUsage | undefined;
		for (let index = this.messages.length - 1; index >= 0; index -= 1) {
			const message = this.messages[index];
			if (message.role === "assistant" && message.usage) {
				latest = message.usage;
				break;
			}
			// Cleaned by /compact, or before a request that has not reported yet.
			const cleaned = [...message.parts].reverse().find(part => part.kind === "compaction" && part.cleaning);
			if (cleaned?.kind === "compaction") {
				latest = { promptTokens: cleaned.tokensAfter };
				break;
			}
		}
		this.latestUsage = latest;
		this.todoList = latestTodoList(this.messages);
	}

	private bump(messageId: string): void {
		this.versions.set(messageId, this.nextVersion());
	}

	private nextVersion(): number {
		this.versionSeq += 1;
		return this.versionSeq;
	}
}
