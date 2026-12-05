/**
 * Messages of the chat channel, inside an encrypted channel between a viewer and a window. Both ends are built
 * from this repository. A change here raises the remote protocol version.
 */
import type { HostMessage, WebviewMessage } from "../chat/shared/protocol";
import { parseDiagnosticEvents, REMOTE_DIAGNOSTICS_DEFAULT, REMOTE_DIAGNOSTICS_LIMIT, type RemoteDiagnosticEvent } from "./diagnostics";
import { isObject } from "./protocol";

/** Viewer → window. */
export type ChatChannelRequest =
	/** Opens a chat marked Remote; the window answers with its `init` host message, then streams the chat. */
	| { t: "subscribe"; chatId: string }
	| { t: "unsubscribe" }
	/** Starts a chat marked Remote in the window's project and subscribes to it. */
	| { t: "newChat" }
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
	| { t: "diagnostics"; limit: number };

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
	/** A model id from the window's presence `taskModels`. */
	model: string;
	/** Files for the task (since 2.2.2); the window saves them in `.subharness/remote/<taskId>/in/`. Older windows drop them. */
	files?: RemoteTaskFile[];
}

/** A file sent with a task or back from it: a bare file name and its bytes in base64. */
export interface RemoteTaskFile {
	name: string;
	data: string;
}

export const REMOTE_TASK_LIMITS = { descriptionChars: 120, promptChars: 200_000, projectChars: 200, files: 20, fileBytes: 10 * 1_048_576 } as const;
/** A task may go back to its sender once; the chat that runs the returned task hands nothing on. */
export const REMOTE_TASK_MAX_DEPTH = 2;

/** Window → viewer. */
export type ChatChannelEvent =
	| { t: "subscribed"; chatId: string }
	| { t: "refused"; request: ChatChannelRequest["t"]; reason: string; type?: string }
	| { t: "host"; message: HostMessage }
	/** The subscribed chat was deleted or is no longer shared. */
	| { t: "closed"; chatId: string; reason: "deleted" | "unshared" }
	/** The task runs in this chat; the sender is subscribed to it already. */
	| { t: "task.accepted"; taskId: string; chatId: string }
	| { t: "task.declined"; taskId: string; reason: string }
	| { t: "task.files"; taskId: string; files: RemoteTaskFile[] }
	/** `now`: the window's clock when it answered, to tell a clock offset. */
	| { t: "diagnostics"; now: number; events: RemoteDiagnosticEvent[] }
	| RemotePong;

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
 * desktop (files, editors, attachments from disk) or on global settings (memory, tools, always-allow, sign-in).
 * The web client shares this set, so a message it may not send (a draft, a session switch) never leaves the page.
 */
export const REMOTE_VIEWER_COMMANDS: ReadonlySet<WebviewMessage["type"]> = new Set<WebviewMessage["type"]>([
	"send", "stop", "approve", "answerQuestions", "selectModel", "selectThinking", "retryTurn", "continueOnModel",
	"editMessage", "removeQueued", "setAutoContinue", "closeSubagent", "loadToolResult", "loadPartText", "refreshQuota",
	"renameSession", "keepChanges", "undoChanges",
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
		default: return undefined;
	}
}

function parseTaskRequest(value: unknown): RemoteTaskRequest | undefined {
	if (!isObject(value) || !isObject(value.from)) {
		return undefined;
	}
	const text = (field: unknown, max: number): field is string => typeof field === "string" && field.trim().length > 0 && field.length <= max;
	const { taskId, from, description, prompt, model } = value;
	if (typeof taskId !== "string" || !CHAT_ID.test(taskId) || !text(from.project, REMOTE_TASK_LIMITS.projectChars) || !text(from.machine, REMOTE_TASK_LIMITS.projectChars)
		|| !text(description, REMOTE_TASK_LIMITS.descriptionChars) || !text(prompt, REMOTE_TASK_LIMITS.promptChars) || !text(model, 200)) {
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
		taskId, from: { project: from.project, machine: from.machine, ...(projectKey ? { projectKey } : {}) }, description, prompt, model,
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

export function parseChatChannelEvent(value: unknown): ChatChannelEvent | undefined {
	if (!isObject(value)) {
		return undefined;
	}
	switch (value.t) {
		case "subscribed": return typeof value.chatId === "string" ? value as ChatChannelEvent : undefined;
		case "refused": return typeof value.request === "string" && typeof value.reason === "string" ? value as ChatChannelEvent : undefined;
		case "host": return isObject(value.message) && typeof value.message.type === "string" ? value as ChatChannelEvent : undefined;
		case "closed": return typeof value.chatId === "string" && (value.reason === "deleted" || value.reason === "unshared") ? value as ChatChannelEvent : undefined;
		case "task.accepted": return typeof value.taskId === "string" && typeof value.chatId === "string" ? value as ChatChannelEvent : undefined;
		case "task.declined": return typeof value.taskId === "string" && typeof value.reason === "string" ? value as ChatChannelEvent : undefined;
		case "task.files": {
			const files = parseTaskFiles(value.files);
			return typeof value.taskId === "string" && files ? { t: "task.files", taskId: value.taskId, files } : undefined;
		}
		case "diagnostics": {
			const events = parseDiagnosticEvents(value.events);
			return typeof value.now === "number" && Number.isFinite(value.now) && events ? { t: "diagnostics", now: value.now, events } : undefined;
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
