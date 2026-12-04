/**
 * Messages of the chat channel, inside an encrypted channel between a viewer and a window. Both ends are built
 * from this repository. A change here raises the remote protocol version.
 */
import type { HostMessage, WebviewMessage } from "../chat/shared/protocol";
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
	| { t: "task.start"; task: RemoteTaskRequest };

export interface RemoteTaskRequest {
	/** The sender's id for this task, echoed in the answer. */
	taskId: string;
	from: { project: string; machine: string };
	/** 3–6 words; the chat title and the approval text. */
	description: string;
	prompt: string;
	/** A model id from the window's presence `taskModels`. */
	model: string;
}

export const REMOTE_TASK_LIMITS = { descriptionChars: 120, promptChars: 200_000, projectChars: 200 } as const;

/** Window → viewer. */
export type ChatChannelEvent =
	| { t: "subscribed"; chatId: string }
	| { t: "refused"; request: ChatChannelRequest["t"]; reason: string; type?: string }
	| { t: "host"; message: HostMessage }
	/** The subscribed chat was deleted or is no longer shared. */
	| { t: "closed"; chatId: string; reason: "deleted" | "unshared" }
	/** The task runs in this chat; the sender is subscribed to it already. */
	| { t: "task.accepted"; taskId: string; chatId: string }
	| { t: "task.declined"; taskId: string; reason: string };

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
	return { taskId, from: { project: from.project, machine: from.machine }, description, prompt, model };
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
		default: return undefined;
	}
}
