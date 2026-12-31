/**
 * The viewer's side of the chat channel: the remote client and a window that follows a chat in another project
 * use it. Imports nothing from Node or VS Code.
 */
import type { HostMessage, WebviewMessage } from "../chat/shared/protocol";
import type { Channel, ChannelCloseReason, ChannelEndpoint } from "./channel";
import {
	parseChatChannelEvent, type ChatChannelEvent, type ChatChannelRequest, type RemoteFileAnswer, type RemotePong, type RemoteTaskChat, type RemoteTaskFile,
	type RemoteTaskRequest,
} from "./chat-protocol";
import type { RemoteDiagnosticEvent } from "./diagnostics";

type Listener<T> = (value: T) => void;

interface Waiter {
	request: "subscribe" | "newChat";
	resolve(chatId: string | undefined): void;
}

export class RemoteChatClient {
	private readonly hostListeners = new Set<Listener<HostMessage>>();
	private readonly eventListeners = new Set<Listener<ChatChannelEvent>>();
	private readonly closeListeners = new Set<Listener<ChannelCloseReason>>();
	private readonly waiters: Waiter[] = [];
	private readonly tasks = new Map<string, (answer: { chatId: string } | { declined: string }) => void>();
	private current: string | undefined;

	/** Opens a channel to a window endpoint and wraps it. */
	static async connect(endpoint: ChannelEndpoint, windowEndpointId: string): Promise<RemoteChatClient> {
		return new RemoteChatClient(await endpoint.connect(windowEndpointId));
	}

	constructor(readonly channel: Channel) {
		channel.onMessage(value => this.receive(value));
		channel.onClose(reason => {
			for (const waiter of this.waiters.splice(0)) {
				waiter.resolve(undefined);
			}
			for (const answer of this.tasks.values()) {
				answer({ declined: "The connection to the other window closed." });
			}
			this.tasks.clear();
			for (const listener of [...this.closeListeners]) {
				listener(reason);
			}
		});
	}

	/** The chat this viewer has open, as the window last confirmed it. */
	get chatId(): string | undefined {
		return this.current;
	}

	onHost(listener: Listener<HostMessage>): { dispose(): void } {
		this.hostListeners.add(listener);
		return { dispose: () => { this.hostListeners.delete(listener); } };
	}

	/** Every chat channel event, host messages included. */
	onEvent(listener: Listener<ChatChannelEvent>): { dispose(): void } {
		this.eventListeners.add(listener);
		return { dispose: () => { this.eventListeners.delete(listener); } };
	}

	onClose(listener: Listener<ChannelCloseReason>): { dispose(): void } {
		this.closeListeners.add(listener);
		return { dispose: () => { this.closeListeners.delete(listener); } };
	}

	/** Opens a shared chat; true once the window sent its init message. */
	async subscribe(chatId: string): Promise<boolean> {
		return await this.ask({ t: "subscribe", chatId }, "subscribe") === chatId;
	}

	/** Starts a chat in the window's project; its id, or undefined when the window refused. */
	newChat(): Promise<string | undefined> {
		return this.ask({ t: "newChat" }, "newChat");
	}

	/**
	 * Hands a task to the window. Resolves with the chat it runs in (this client is subscribed to it then), or with
	 * the reason it was declined; the window may ask its user first, for up to 10 minutes.
	 */
	startTask(task: RemoteTaskRequest): Promise<{ chatId: string } | { declined: string }> {
		return new Promise((resolve, reject) => {
			if (this.channel.closed) {
				resolve({ declined: "The connection to the other window closed." });
				return;
			}
			this.tasks.set(task.taskId, resolve);
			this.channel.send({ t: "task.start", task } satisfies ChatChannelRequest).catch(error => {
				this.tasks.delete(task.taskId);
				reject(error);
			});
		});
	}

	/** Rename a shared chat without opening it; undefined when the window does not answer. */
	renameChat(chatId: string, title: string, timeoutMs: number): Promise<Extract<ChatChannelEvent, { t: "chat.managed" }> | undefined> {
		return this.request({ t: "chat.rename", chatId, title }, event => event.t === "chat.managed" && event.action === "rename" && event.chatId === chatId ? event : undefined, timeoutMs);
	}

	/** Delete a shared chat without opening it; undefined when the window does not answer. */
	deleteChat(chatId: string, timeoutMs: number): Promise<Extract<ChatChannelEvent, { t: "chat.managed" }> | undefined> {
		return this.request({ t: "chat.delete", chatId }, event => event.t === "chat.managed" && event.action === "delete" && event.chatId === chatId ? event : undefined, timeoutMs);
	}

	/** A connection check: the window's pong, or undefined when it does not answer in time (an older window). */
	ping(timeoutMs: number): Promise<RemotePong | undefined> {
		return this.request({ t: "ping" }, event => event.t === "pong" ? event : undefined, timeoutMs);
	}

	/** The files a task's agent left for the sender; undefined when the window does not answer in time. */
	taskFiles(taskId: string, timeoutMs: number): Promise<RemoteTaskFile[] | undefined> {
		return this.request({ t: "task.files", taskId }, event => event.t === "task.files" && event.taskId === taskId ? event.files : undefined, timeoutMs);
	}

	/** A text file of the window's workspace a chat link names; undefined when it does not answer in time (an older window). */
	readFile(target: string, base: string | undefined, timeoutMs: number): Promise<RemoteFileAnswer | undefined> {
		return this.request(
			{ t: "file.read", target, ...(base ? { base } : {}) },
			event => event.t === "file" && event.target === target ? { ...(event.file ? { file: event.file } : {}), ...(event.candidates ? { candidates: event.candidates } : {}), ...(event.reason ? { reason: event.reason } : {}) } : undefined,
			timeoutMs,
		);
	}

	/** The window's newest chats for a task into one; undefined when it does not answer in time (before 2.2.3). */
	listChats(limit: number, timeoutMs: number): Promise<{ chats: RemoteTaskChat[]; reason?: string } | undefined> {
		return this.request({ t: "chats.list", limit }, event => event.t === "chats.listed" ? { chats: event.chats, ...(event.reason ? { reason: event.reason } : {}) } : undefined, timeoutMs);
	}

	/** The tail of the window's Remote events; undefined when it does not answer in time (an older window). */
	diagnostics(limit: number, timeoutMs: number): Promise<{ now: number; events: RemoteDiagnosticEvent[] } | undefined> {
		return this.request({ t: "diagnostics", limit }, event => event.t === "diagnostics" ? { now: event.now, events: event.events } : undefined, timeoutMs);
	}

	/** The files of a plugin shared there, or why there are none; undefined when the window does not answer in time. */
	plugin(id: string, timeoutMs: number): Promise<Extract<ChatChannelEvent, { t: "plugin" }> | undefined> {
		return this.request({ t: "plugin.get", id }, event => event.t === "plugin" && event.id === id ? event : undefined, timeoutMs);
	}

	/** Sends a request and resolves with the first event `match` accepts, or undefined on timeout or close. */
	private request<T>(request: ChatChannelRequest, match: (event: ChatChannelEvent) => T | undefined, timeoutMs: number): Promise<T | undefined> {
		return new Promise(resolve => {
			if (this.channel.closed) {
				resolve(undefined);
				return;
			}
			const done = (value: T | undefined): void => {
				clearTimeout(timer);
				listener.dispose();
				closed.dispose();
				resolve(value);
			};
			const timer = setTimeout(() => done(undefined), timeoutMs);
			const listener = this.onEvent(event => {
				const value = match(event);
				if (value !== undefined) {
					done(value);
				}
			});
			const closed = this.onClose(() => done(undefined));
			this.channel.send(request).catch(() => done(undefined));
		});
	}

	async unsubscribe(): Promise<void> {
		this.current = undefined;
		await this.channel.send({ t: "unsubscribe" } satisfies ChatChannelRequest);
	}

	/** A command for the open chat; a refusal arrives as a `refused` event. */
	command(message: WebviewMessage): Promise<void> {
		return this.channel.send({ t: "command", message } satisfies ChatChannelRequest);
	}

	close(): void {
		this.channel.close("closed");
	}

	private ask(request: ChatChannelRequest, kind: Waiter["request"]): Promise<string | undefined> {
		return new Promise<string | undefined>((resolve, reject) => {
			if (this.channel.closed) {
				resolve(undefined);
				return;
			}
			this.waiters.push({ request: kind, resolve });
			this.channel.send(request).catch(error => {
				const index = this.waiters.findIndex(waiter => waiter.resolve === resolve);
				if (index >= 0) {
					this.waiters.splice(index, 1);
				}
				reject(error);
			});
		});
	}

	private receive(value: unknown): void {
		const event = parseChatChannelEvent(value);
		if (!event) {
			return;
		}
		if (event.t === "subscribed" || (event.t === "refused" && (event.request === "subscribe" || event.request === "newChat"))) {
			const index = this.waiters.findIndex(waiter => event.t === "subscribed" || waiter.request === event.request);
			const waiter = index >= 0 ? this.waiters.splice(index, 1)[0] : undefined;
			if (event.t === "subscribed") {
				this.current = event.chatId;
			}
			waiter?.resolve(event.t === "subscribed" ? event.chatId : undefined);
		} else if (event.t === "closed" && event.chatId === this.current) {
			this.current = undefined;
		} else if (event.t === "task.accepted" || event.t === "task.declined") {
			const answer = this.tasks.get(event.taskId);
			this.tasks.delete(event.taskId);
			if (event.t === "task.accepted") {
				this.current = event.chatId;
				answer?.({ chatId: event.chatId });
			} else {
				answer?.({ declined: event.reason });
			}
		}
		for (const listener of [...this.eventListeners]) {
			listener(event);
		}
		if (event.t === "host") {
			for (const listener of [...this.hostListeners]) {
				listener(event.message);
			}
		}
	}
}
