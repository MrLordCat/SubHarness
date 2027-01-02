/**
 * Messages of the chat channel, inside an encrypted channel between a viewer and a window. Both ends are built
 * from this repository. A change here raises the remote protocol version.
 */
import type { HostMessage, WebviewMessage } from "../chat/shared/protocol";
import { parseDiagnosticEvents, REMOTE_DIAGNOSTICS_DEFAULT, REMOTE_DIAGNOSTICS_LIMIT, type RemoteDiagnosticEvent } from "./diagnostics";
import { isObject, REMOTE_PLUGIN_ID } from "./protocol";

/** Viewer → window. */
export type ChatChannelRequest =
	/** Opens a chat marked Remote; the window answers with its `init` host message, then streams the chat. */
	| { t: "subscribe"; chatId: string }
	| { t: "unsubscribe" }
	/** Starts a chat marked Remote in the window's project and subscribes to it. */
	| { t: "newChat" }
	/** Manage a shared chat without subscribing (since 2.4.1). */
	| { t: "chat.rename"; chatId: string; title: string }
	| { t: "chat.delete"; chatId: string }
	/** A command for the subscribed chat: a WebviewMessage from the remote allowlist. */
	| { t: "command"; message: unknown }
	/**
	 * A task from another project's agent. The window decides (its `acceptTasks` setting, maybe the user), then
	 * starts a chat "⇄ description" with the prompt, subscribes the sender to it and answers `task.accepted`.
	 */
	| { t: "task.start"; task: RemoteTaskRequest }
	/** A connection check: the window answers `pong` with its state; no model runs. Windows before 2.2.2 do not answer. */
	| { t: "ping" }
	/** The files the task's agent left in `.subharness/remote/<taskId>/out/` (since 2.2.2); answered with `task.files`. */
	| { t: "task.files"; taskId: string }
	/** The tail of the window's `remote.*` events (since 2.2.2): names, times and codes only; answered with `diagnostics`. */
	| { t: "diagnostics"; limit: number }
	/**
	 * A text file a link in the chat names (since 2.2.3), answered with `file`. `base` is the workspace path of the
	 * file the link is in, when it is in one the viewer opened this way: a relative link is tried next to it first.
	 */
	| { t: "file.read"; target: string; base?: string }
	/** The window's recent chats, shared or not, for a task into one of them (since 2.2.3); only VS Code windows get them. */
	| { t: "chats.list"; limit: number }
	/** The files of a chat plugin its user shares (since 2.4.5), answered with `plugin`; only VS Code windows get them. */
	| { t: "plugin.get"; id: string };

/** A file of a plugin: its path in the plugin's folder with forward slashes, and its bytes in base64. */
export interface RemotePluginFile {
	path: string;
	data: string;
}

export const REMOTE_PLUGIN_LIMITS = { files: 200, bytes: 5 * 1_048_576, pathChars: 200 } as const;

export interface RemoteTaskRequest {
	/** The sender's id for this task, echoed in the answer. */
	taskId: string;
	/** `projectKey` (since 2.2.2) lets the task's chat hand a task back to exactly this window. */
	from: { project: string; machine: string; projectKey?: string };
	/** 1 for a task, 2 for a task handed back to its sender (since 2.2.2); absent means 1. */
	depth?: number;
	/** 3–6 words; the chat title and the approval text. */
	description: string;
	prompt: string;
	/** A model id from the window's presence `taskModels`; empty for a task into an existing chat, which keeps its model. */
	model: string;
	/** An existing chat of the window to add the task to (since 2.2.3, presence `taskTargets` has "chat"); absent starts a new one. */
	chatId?: string;
	/** Files for the task (since 2.2.2); the window saves them in `.subharness/remote/<taskId>/in/`. Older windows drop them. */
	files?: RemoteTaskFile[];
}

/** A file sent with a task or back from it: a bare file name and its bytes in base64. */
export interface RemoteTaskFile {
	name: string;
	data: string;
}

export const REMOTE_TASK_LIMITS = { descriptionChars: 120, promptChars: 200_000, projectChars: 200, files: 20, fileBytes: 10 * 1_048_576 } as const;
/** Chats `chats.list` returns at most. */
export const REMOTE_TASK_CHATS_LIMIT = 20;

/** Why a window declined a task, for the sender's code; the reason text says it to people. */
export type RemoteTaskDeclineCode = "chat_not_found" | "chat_delegated" | "tasks_off" | "declined" | "timeout";
const DECLINE_CODES: ReadonlySet<string> = new Set<RemoteTaskDeclineCode>(["chat_not_found", "chat_delegated", "tasks_off", "declined", "timeout"]);

/** A chat of the window as `chats.listed` names it. */
export interface RemoteTaskChat {
	id: string;
	title: string;
	state: "idle" | "running" | "approval" | "question";
	updatedAt: number;
	/** The chat's model, as its picker names it. */
	model?: string;
	/** Shared with phones and browsers (⇅). */
	shared: boolean;
	/** Runs a task from another project (⇄); such a chat takes no tasks. */
	delegated: boolean;
}
/** A task may go back to its sender once; the chat that runs the returned task hands nothing on. */
export const REMOTE_TASK_MAX_DEPTH = 2;

/** Window → viewer. */
export type ChatChannelEvent =
	| { t: "subscribed"; chatId: string }
	| { t: "refused"; request: ChatChannelRequest["t"]; reason: string; type?: string }
	| { t: "host"; message: HostMessage }
	/** The subscribed chat was deleted or is no longer shared. */
	| { t: "closed"; chatId: string; reason: "deleted" | "unshared" }
	| { t: "chat.managed"; action: "rename" | "delete"; chatId: string; ok: boolean; title?: string; reason?: string }
	/** The task runs in this chat; the sender is subscribed to it already. */
	| { t: "task.accepted"; taskId: string; chatId: string }
	| { t: "task.declined"; taskId: string; reason: string; code?: RemoteTaskDeclineCode }
	| { t: "task.files"; taskId: string; files: RemoteTaskFile[] }
	/** `reason` when the window lists none: it takes no tasks, or the viewer is not a VS Code window. */
	| { t: "chats.listed"; chats: RemoteTaskChat[]; reason?: string }
	/** `now`: the window's clock when it answered, to tell a clock offset. */
	| { t: "diagnostics"; now: number; events: RemoteDiagnosticEvent[] }
	| ({ t: "file"; target: string } & RemoteFileAnswer)
	/** `reason` when there are no files: the plugin is not shared, or the asker is no VS Code window. */
	| { t: "plugin"; id: string; files?: RemotePluginFile[]; reason?: string }
	| RemotePong;

/** The answer to `file.read`: the file, the workspace files a short name could mean, or why there is none. */
export interface RemoteFileAnswer {
	file?: RemoteFile;
	candidates?: string[];
	reason?: string;
}

export interface RemoteFile {
	/** Workspace-relative, forward slashes. */
	path: string;
	text: string;
	markdown: boolean;
	/** Only the first REMOTE_FILE_LIMITS.bytes are in text. */
	truncated: boolean;
	/** The line the link points at, 1-based. */
	line?: number;
}

export const REMOTE_FILE_LIMITS = { bytes: 1_048_576, candidates: 20, targetChars: 1024, reasonChars: 300 } as const;

/** The answer to `ping`. */
export interface RemotePong {
	t: "pong";
	/** "vscode/2.2.2". */
	app?: string;
	acceptTasks?: "off" | "ask" | "allow";
	/** Task models it offers now. */
	models?: number;
	/** Its shared chats whose turn runs now. */
	running?: number;
}

/**
 * Commands a remote viewer may send, always applied to the chat it has open. Everything else acts on the
 * desktop (files, editors, attachments from disk) or on what a chat may do (memory, tools, always-allow, sign-in).
 * The web client shares this set, so a message it may not send (a draft, a session switch) never leaves the page.
 */
export const REMOTE_VIEWER_COMMANDS: ReadonlySet<WebviewMessage["type"]> = new Set<WebviewMessage["type"]>([
	"send", "stop", "approve", "answerQuestions", "selectModel", "selectThinking", "retryTurn", "continueOnModel",
	"editMessage", "removeQueued", "setAutoContinue", "closeSubagent", "loadToolResult", "loadPartText", "loadImage", "refreshQuota",
	"renameSession", "keepChanges", "undoChanges", "compactChat",
	// Files the viewer uploads itself (since 2.2.3); the window keeps them with its pasted files.
	"pasteFiles",
	// The context popup and the stars of the model picker (since 2.3.14). A window that takes them sends its
	// contextSettings with `init`; without those the page offers neither.
	"saveContextSettings", "setFavoriteModel",
	// The plugin list and the buttons of plugin views (since 2.4.5). A window that takes them sends its plugins with `init`.
	"listPlugins", "pluginAction", "managePlugin",
	// The Stop button of a running command, which shows only where the window sent its output (since 2.5.0).
	"stopCommand",
]);

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function parseChatChannelRequest(value: unknown): ChatChannelRequest | undefined {
	if (!isObject(value)) {
		return undefined;
	}
	switch (value.t) {
		case "subscribe": return typeof value.chatId === "string" && CHAT_ID.test(value.chatId) ? { t: "subscribe", chatId: value.chatId } : undefined;
		case "unsubscribe": return { t: "unsubscribe" };
		case "newChat": return { t: "newChat" };
		case "chat.rename":
			return typeof value.chatId === "string" && CHAT_ID.test(value.chatId) && typeof value.title === "string" && value.title.length <= 200
				? { t: "chat.rename", chatId: value.chatId, title: value.title } : undefined;
		case "chat.delete":
			return typeof value.chatId === "string" && CHAT_ID.test(value.chatId) ? { t: "chat.delete", chatId: value.chatId } : undefined;
		case "command": return isObject(value.message) ? { t: "command", message: value.message } : undefined;
		case "task.start": {
			const task = parseTaskRequest(value.task);
			return task ? { t: "task.start", task } : undefined;
		}
		case "ping": return { t: "ping" };
		case "task.files": return typeof value.taskId === "string" && CHAT_ID.test(value.taskId) ? { t: "task.files", taskId: value.taskId } : undefined;
		case "diagnostics": {
			const limit = typeof value.limit === "number" && Number.isInteger(value.limit) && value.limit >= 1 && value.limit <= REMOTE_DIAGNOSTICS_LIMIT
				? value.limit
				: REMOTE_DIAGNOSTICS_DEFAULT;
			return { t: "diagnostics", limit };
		}
		case "file.read": {
			const path = (field: unknown): field is string => typeof field === "string" && field.length > 0 && field.length <= REMOTE_FILE_LIMITS.targetChars;
			if (!path(value.target) || (value.base !== undefined && !path(value.base))) {
				return undefined;
			}
			return { t: "file.read", target: value.target, ...(value.base !== undefined ? { base: value.base as string } : {}) };
		}
		case "chats.list": {
			const limit = typeof value.limit === "number" && Number.isInteger(value.limit) && value.limit >= 1 && value.limit <= REMOTE_TASK_CHATS_LIMIT ? value.limit : REMOTE_TASK_CHATS_LIMIT;
			return { t: "chats.list", limit };
		}
		case "plugin.get": return typeof value.id === "string" && REMOTE_PLUGIN_ID.test(value.id) ? { t: "plugin.get", id: value.id } : undefined;
		default: return undefined;
	}
}

function parseTaskRequest(value: unknown): RemoteTaskRequest | undefined {
	if (!isObject(value) || !isObject(value.from)) {
		return undefined;
	}
	const text = (field: unknown, max: number): field is string => typeof field === "string" && field.trim().length > 0 && field.length <= max;
	const { taskId, from, description, prompt, model, chatId } = value;
	if (chatId !== undefined && (typeof chatId !== "string" || !CHAT_ID.test(chatId))) {
		return undefined;
	}
	// A task into an existing chat runs on that chat's model.
	const modelOk = chatId !== undefined ? model === undefined || (typeof model === "string" && model.length <= 200) : text(model, 200);
	if (typeof taskId !== "string" || !CHAT_ID.test(taskId) || !text(from.project, REMOTE_TASK_LIMITS.projectChars) || !text(from.machine, REMOTE_TASK_LIMITS.projectChars)
		|| !text(description, REMOTE_TASK_LIMITS.descriptionChars) || !text(prompt, REMOTE_TASK_LIMITS.promptChars) || !modelOk) {
		return undefined;
	}
	const files = value.files === undefined ? [] : parseTaskFiles(value.files);
	if (!files) {
		return undefined;
	}
	const projectKey = typeof from.projectKey === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(from.projectKey) ? from.projectKey : undefined;
	// A depth past the limit still parses, so the window can decline it with a reason.
	const depth = typeof value.depth === "number" && Number.isInteger(value.depth) && value.depth >= 1 && value.depth <= 10 ? value.depth : undefined;
	return {
		taskId, from: { project: from.project, machine: from.machine, ...(projectKey ? { projectKey } : {}) }, description, prompt,
		model: typeof model === "string" ? model : "", ...(chatId !== undefined ? { chatId: chatId as string } : {}),
		...(depth !== undefined && depth > 1 ? { depth } : {}), ...(files.length > 0 ? { files } : {}),
	};
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Files within the task limits, with bare names; undefined when any is malformed or they are too many or too big. */
export function parseTaskFiles(value: unknown): RemoteTaskFile[] | undefined {
	if (!Array.isArray(value) || value.length > REMOTE_TASK_LIMITS.files) {
		return undefined;
	}
	let bytes = 0;
	const files: RemoteTaskFile[] = [];
	for (const item of value) {
		if (!isObject(item) || typeof item.name !== "string" || item.name.length === 0 || item.name.length > 200 || /[\\/]/.test(item.name)
			|| typeof item.data !== "string" || item.data.length % 4 !== 0 || !BASE64.test(item.data)) {
			return undefined;
		}
		bytes += item.data.length / 4 * 3;
		if (bytes > REMOTE_TASK_LIMITS.fileBytes + 2 * REMOTE_TASK_LIMITS.files) {
			return undefined;
		}
		files.push({ name: item.name, data: item.data });
	}
	return files;
}

/** A path that stays in the folder it is joined to, on every system. */
function isInnerPath(value: string): boolean {
	return value.length > 0 && value.length <= REMOTE_PLUGIN_LIMITS.pathChars
		// eslint-disable-next-line no-control-regex
		&& value.split("/").every(part => part.length > 0 && !/[\\:*?"<>|\u0000-\u001f]/.test(part) && !/[. ]$/.test(part));
}

/** A plugin's files within the limits; undefined when any is malformed, or they are too many or too big. */
export function parsePluginFiles(value: unknown): RemotePluginFile[] | undefined {
	if (!Array.isArray(value) || value.length === 0 || value.length > REMOTE_PLUGIN_LIMITS.files) {
		return undefined;
	}
	let bytes = 0;
	const files: RemotePluginFile[] = [];
	for (const item of value as unknown[]) {
		if (!isObject(item) || typeof item.path !== "string" || !isInnerPath(item.path) || typeof item.data !== "string" || item.data.length % 4 !== 0 || !BASE64.test(item.data)) {
			return undefined;
		}
		bytes += item.data.length / 4 * 3;
		if (bytes > REMOTE_PLUGIN_LIMITS.bytes + 2 * REMOTE_PLUGIN_LIMITS.files) {
			return undefined;
		}
		files.push({ path: item.path, data: item.data });
	}
	return files;
}

const CHAT_STATES: ReadonlySet<string> = new Set(["idle", "running", "approval", "question"]);

function parseTaskChats(value: unknown): RemoteTaskChat[] | undefined {
	if (!Array.isArray(value) || value.length > REMOTE_TASK_CHATS_LIMIT) {
		return undefined;
	}
	const chats: RemoteTaskChat[] = [];
	for (const item of value) {
		if (!isObject(item) || typeof item.id !== "string" || !CHAT_ID.test(item.id) || typeof item.title !== "string" || item.title.length > 500
			|| typeof item.state !== "string" || !CHAT_STATES.has(item.state) || typeof item.updatedAt !== "number"
			|| (item.model !== undefined && (typeof item.model !== "string" || item.model.length > 200))) {
			return undefined;
		}
		chats.push({
			id: item.id, title: item.title, state: item.state as RemoteTaskChat["state"], updatedAt: item.updatedAt,
			...(typeof item.model === "string" ? { model: item.model } : {}), shared: item.shared === true, delegated: item.delegated === true,
		});
	}
	return chats;
}

/** A file answer within the limits: a text of at most 1 MiB, short paths and a short reason. */
function parseFileAnswer(value: Record<string, unknown>): RemoteFileAnswer | undefined {
	const path = (field: unknown): field is string => typeof field === "string" && field.length > 0 && field.length <= REMOTE_FILE_LIMITS.targetChars;
	const answer: RemoteFileAnswer = {};
	if (value.file !== undefined) {
		const file = value.file;
		if (!isObject(file) || !path(file.path) || typeof file.text !== "string" || file.text.length > REMOTE_FILE_LIMITS.bytes
			|| typeof file.markdown !== "boolean" || typeof file.truncated !== "boolean"
			|| (file.line !== undefined && (typeof file.line !== "number" || !Number.isInteger(file.line) || file.line < 1))) {
			return undefined;
		}
		answer.file = { path: file.path, text: file.text, markdown: file.markdown, truncated: file.truncated, ...(file.line !== undefined ? { line: file.line as number } : {}) };
	}
	if (value.candidates !== undefined) {
		if (!Array.isArray(value.candidates) || value.candidates.length > REMOTE_FILE_LIMITS.candidates || !value.candidates.every(path)) {
			return undefined;
		}
		answer.candidates = value.candidates as string[];
	}
	if (value.reason !== undefined) {
		if (typeof value.reason !== "string" || value.reason.length > REMOTE_FILE_LIMITS.reasonChars) {
			return undefined;
		}
		answer.reason = value.reason;
	}
	return answer;
}

export function parseChatChannelEvent(value: unknown): ChatChannelEvent | undefined {
	if (!isObject(value)) {
		return undefined;
	}
	switch (value.t) {
		case "subscribed": return typeof value.chatId === "string" ? value as ChatChannelEvent : undefined;
		case "refused": return typeof value.request === "string" && typeof value.reason === "string" ? value as ChatChannelEvent : undefined;
		case "host": return isObject(value.message) && typeof value.message.type === "string" ? value as ChatChannelEvent : undefined;
		case "closed": return typeof value.chatId === "string" && (value.reason === "deleted" || value.reason === "unshared") ? value as ChatChannelEvent : undefined;
		case "chat.managed": {
			if ((value.action !== "rename" && value.action !== "delete") || typeof value.chatId !== "string" || !CHAT_ID.test(value.chatId)
				|| typeof value.ok !== "boolean" || (value.title !== undefined && (typeof value.title !== "string" || value.title.length > 200))
				|| (value.reason !== undefined && (typeof value.reason !== "string" || value.reason.length > REMOTE_FILE_LIMITS.reasonChars))) {
				return undefined;
			}
			return {
				t: "chat.managed", action: value.action, chatId: value.chatId, ok: value.ok,
				...(typeof value.title === "string" ? { title: value.title } : {}), ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
			};
		}
		case "task.accepted": return typeof value.taskId === "string" && typeof value.chatId === "string" ? value as ChatChannelEvent : undefined;
		case "task.declined":
			return typeof value.taskId === "string" && typeof value.reason === "string"
				? { t: "task.declined", taskId: value.taskId, reason: value.reason, ...(typeof value.code === "string" && DECLINE_CODES.has(value.code) ? { code: value.code as RemoteTaskDeclineCode } : {}) }
				: undefined;
		case "chats.listed": {
			const chats = parseTaskChats(value.chats);
			return chats ? { t: "chats.listed", chats, ...(typeof value.reason === "string" ? { reason: value.reason.slice(0, REMOTE_FILE_LIMITS.reasonChars) } : {}) } : undefined;
		}
		case "task.files": {
			const files = parseTaskFiles(value.files);
			return typeof value.taskId === "string" && files ? { t: "task.files", taskId: value.taskId, files } : undefined;
		}
		case "diagnostics": {
			const events = parseDiagnosticEvents(value.events);
			return typeof value.now === "number" && Number.isFinite(value.now) && events ? { t: "diagnostics", now: value.now, events } : undefined;
		}
		case "file": {
			const answer = parseFileAnswer(value);
			return typeof value.target === "string" && value.target.length <= REMOTE_FILE_LIMITS.targetChars && answer ? { t: "file", target: value.target, ...answer } : undefined;
		}
		case "plugin": {
			const files = value.files === undefined ? undefined : parsePluginFiles(value.files);
			if (typeof value.id !== "string" || !REMOTE_PLUGIN_ID.test(value.id)) {
				return undefined;
			}
			return files ? { t: "plugin", id: value.id, files }
				: { t: "plugin", id: value.id, reason: typeof value.reason === "string" ? value.reason.slice(0, REMOTE_FILE_LIMITS.reasonChars) : "That window sent files that cannot be used." };
		}
		case "pong": {
			const count = (field: unknown): number | undefined => typeof field === "number" && Number.isInteger(field) && field >= 0 ? field : undefined;
			const app = typeof value.app === "string" ? value.app.slice(0, 64) : undefined;
			const acceptTasks = value.acceptTasks === "off" || value.acceptTasks === "ask" || value.acceptTasks === "allow" ? value.acceptTasks : undefined;
			const models = count(value.models);
			const running = count(value.running);
			return {
				t: "pong", ...(app ? { app } : {}), ...(acceptTasks ? { acceptTasks } : {}),
				...(models !== undefined ? { models } : {}), ...(running !== undefined ? { running } : {}),
			};
		}
		default: return undefined;
	}
}
