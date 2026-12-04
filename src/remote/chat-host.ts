/**
 * The window's side of the chat channel: every channel a trusted viewer opens becomes a remote viewer of the
 * chat controller. Host messages go out in order; text deltas of one part are merged for 100 ms.
 */
import type { RemoteChatConnection, RemoteChatViewer } from "../chat/chat-controller";
import type { HostMessage } from "../chat/shared/protocol";
import type { Channel, ChannelEndpoint } from "./channel";
import { parseChatChannelRequest, type ChatChannelEvent, type RemoteTaskRequest } from "./chat-protocol";
import type { DeviceIdentity } from "./protocol";

export type RemoteTaskDecision = { accept: true; modelId: string } | { accept: false; reason: string };

export interface ChatChannelHostOptions {
	endpoint: ChannelEndpoint;
	controller: { connectRemote(viewer: RemoteChatViewer): RemoteChatConnection };
	/** Decides on a task from another project (setting, maybe the user); without it every task is declined. */
	tasks?(task: RemoteTaskRequest, peer: DeviceIdentity): Promise<RemoteTaskDecision>;
	log?: (event: string, data: Record<string, unknown>) => void;
	/** Merge window for text deltas (default 100 ms). */
	mergeMs?: number;
	/** Viewers at once; over the limit the viewer heard from longest ago makes room (default 8). */
	maxViewers?: number;
}

type TextDelta = Extract<HostMessage, { type: "textDelta" }>;

/** One viewer's outgoing stream: in order, with the pending text delta merged until the timer or the next message. */
class Outbox {
	private delta: TextDelta | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly channel: Channel, private readonly mergeMs: number, private readonly log: (event: string, data: Record<string, unknown>) => void) {}

	post(message: HostMessage): void {
		if (message.type === "textDelta") {
			if (this.delta && this.delta.messageId === message.messageId && this.delta.kind === message.kind) {
				this.delta = { ...this.delta, text: this.delta.text + message.text };
				return;
			}
			this.flush();
			this.delta = { ...message };
			this.timer = setTimeout(() => this.flush(), this.mergeMs);
			return;
		}
		this.flush();
		this.send({ t: "host", message });
	}

	send(event: ChatChannelEvent): void {
		void this.channel.send(event).catch(error => this.log("remote.chat_host.send_failed", { message: error instanceof Error ? error.message : String(error) }));
	}

	flush(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		const delta = this.delta;
		this.delta = undefined;
		if (delta) {
			this.send({ t: "host", message: delta });
		}
	}

	dispose(): void {
		if (this.timer) {
			clearTimeout(this.timer);
		}
		this.timer = undefined;
		this.delta = undefined;
	}
}

interface Viewer {
	channel: Channel;
	outbox: Outbox;
	connection: RemoteChatConnection;
	queue: Promise<void>;
}

type TaskOutcome = { chatId: string; starter: Viewer } | { reason: string };

/** One task by its sender's device and id: a resent task.start (after a lost channel) joins it instead of asking again. */
interface TaskRun {
	/** Viewers waiting for the outcome; the task starts on the connection of one that is still open. */
	waiting: Set<Viewer>;
	outcome: Promise<TaskOutcome>;
}

/** Tasks remembered for resent requests. */
const MAX_TASK_RUNS = 50;

export class ChatChannelHost {
	private readonly viewers = new Map<Channel, Viewer>();
	private readonly listeners = new Set<() => void>();
	private readonly subscription: { dispose(): void };
	private readonly taskRuns = new Map<string, TaskRun>();

	constructor(private readonly options: ChatChannelHostOptions) {
		this.subscription = options.endpoint.onChannel(channel => this.accept(channel));
	}

	/** Viewers connected now. */
	get count(): number {
		return this.viewers.size;
	}

	/** Kinds of the connected viewers' devices, for the status bar tooltip. */
	get kinds(): string[] {
		return [...this.viewers.values()].map(viewer => viewer.channel.peer.identity.kind);
	}

	/** Device ids of the connected viewers: they see the chats live and need no push. */
	get deviceIds(): Set<string> {
		return new Set([...this.viewers.values()].map(viewer => viewer.channel.peer.identity.deviceId));
	}

	onDidChange(listener: () => void): { dispose(): void } {
		this.listeners.add(listener);
		return { dispose: () => { this.listeners.delete(listener); } };
	}

	/** Closes every viewer's channel at once. */
	disconnectAll(): void {
		for (const viewer of [...this.viewers.values()]) {
			viewer.channel.close("closed");
		}
	}

	dispose(): void {
		this.subscription.dispose();
		for (const viewer of [...this.viewers.values()]) {
			viewer.channel.close("closed");
			this.drop(viewer);
		}
		this.listeners.clear();
	}

	private accept(channel: Channel): void {
		const max = Math.max(1, this.options.maxViewers ?? 8);
		while (this.viewers.size >= max) {
			this.evict();
		}
		const outbox = new Outbox(channel, this.options.mergeMs ?? 100, (event, data) => this.log(event, data));
		const connection = this.options.controller.connectRemote({
			post: message => outbox.post(message),
			closed: (chatId, reason) => {
				outbox.flush();
				outbox.send({ t: "closed", chatId, reason });
			},
		});
		const viewer: Viewer = { channel, outbox, connection, queue: Promise.resolve() };
		this.viewers.set(channel, viewer);
		channel.onMessage(message => {
			// One request at a time, so a subscribe finishes before the commands that follow it.
			viewer.queue = viewer.queue.then(() => this.handle(viewer, message)).catch(error => {
				this.log("remote.chat_host.request_failed", { message: error instanceof Error ? error.message : String(error) });
			});
		});
		channel.onClose(reason => {
			this.log("remote.chat_host.viewer_left", { reason });
			this.drop(viewer);
		});
		this.log("remote.chat_host.viewer_joined", { kind: channel.peer.identity.kind, viewers: this.viewers.size });
		this.changed();
	}

	/**
	 * Makes room for a new viewer. A viewer whose device left without closing its channel (a phone that lost its
	 * network, a page that was closed) would otherwise hold its place until the window restarts. The one the relay
	 * reports as gone goes first, then the one heard from longest ago; a live one opens its chat again.
	 */
	private evict(): void {
		let victim: Viewer | undefined;
		for (const viewer of this.viewers.values()) {
			const away = viewer.channel.awaySince !== undefined;
			const victimAway = victim?.channel.awaySince !== undefined;
			if (!victim || (away && !victimAway) || (away === victimAway && viewer.channel.lastHeard < victim.channel.lastHeard)) {
				victim = viewer;
			}
		}
		if (!victim) {
			return;
		}
		this.log("remote.chat_host.viewer_evicted", { away: victim.channel.awaySince !== undefined, viewers: this.viewers.size });
		victim.channel.close("closed");
		this.drop(victim);
	}

	private async handle(viewer: Viewer, value: unknown): Promise<void> {
		const request = parseChatChannelRequest(value);
		if (!request) {
			this.log("remote.chat_host.bad_request", {});
			return;
		}
		switch (request.t) {
			case "subscribe": {
				const opened = await viewer.connection.subscribe(request.chatId);
				viewer.outbox.flush();
				viewer.outbox.send(opened ? { t: "subscribed", chatId: request.chatId } : { t: "refused", request: "subscribe", reason: "This chat is not shared, or it was deleted." });
				return;
			}
			case "unsubscribe":
				await viewer.connection.unsubscribe();
				return;
			case "newChat": {
				const created = await viewer.connection.newChat();
				viewer.outbox.flush();
				viewer.outbox.send(created ? { t: "subscribed", chatId: created } : { t: "refused", request: "newChat", reason: "Remote access is off in this window." });
				return;
			}
			case "task.start":
				// Deciding may wait minutes for the user; the viewer's other requests go on meanwhile.
				void this.task(viewer, request.task).catch(error => {
					this.log("remote.task.failed", { message: error instanceof Error ? error.message : String(error) });
					viewer.outbox.send({ t: "task.declined", taskId: request.task.taskId, reason: "The task could not start in this window." });
				});
				return;
			case "command": {
				const accepted = await viewer.connection.handle(request.message);
				if (!accepted) {
					const type = typeof (request.message as { type?: unknown }).type === "string" ? String((request.message as { type: string }).type).slice(0, 40) : undefined;
					viewer.outbox.send({ t: "refused", request: "command", reason: "Remote viewers cannot send this command, or no chat is open.", ...(type ? { type } : {}) });
				}
				return;
			}
		}
	}

	private async task(viewer: Viewer, task: RemoteTaskRequest): Promise<void> {
		const key = `${viewer.channel.peer.identity.deviceId}:${task.taskId}`;
		let run = this.taskRuns.get(key);
		if (!run) {
			const waiting = new Set<Viewer>([viewer]);
			const created: TaskRun = { waiting, outcome: this.runTask(task, viewer.channel.peer.identity, waiting) };
			run = created;
			this.taskRuns.set(key, created);
			while (this.taskRuns.size > MAX_TASK_RUNS) {
				this.taskRuns.delete(this.taskRuns.keys().next().value!);
			}
			// A declined task may be sent again on purpose.
			void created.outcome.then(outcome => {
				if ("reason" in outcome && this.taskRuns.get(key) === created) {
					this.taskRuns.delete(key);
				}
			}, () => this.taskRuns.delete(key));
		} else {
			this.log("remote.task.resent", {});
			run.waiting.add(viewer);
		}
		let outcome: TaskOutcome;
		try {
			outcome = await run.outcome;
		} finally {
			run.waiting.delete(viewer);
		}
		if (viewer.channel.closed) {
			return;
		}
		if ("chatId" in outcome && outcome.starter !== viewer && !(await viewer.connection.subscribe(outcome.chatId))) {
			outcome = { reason: "The task's chat is no longer shared, or it was deleted." };
		}
		viewer.outbox.flush();
		if ("reason" in outcome) {
			this.log("remote.task.declined", {});
			viewer.outbox.send({ t: "task.declined", taskId: task.taskId, reason: outcome.reason });
			return;
		}
		this.log("remote.task.accepted", {});
		viewer.outbox.send({ t: "task.accepted", taskId: task.taskId, chatId: outcome.chatId });
	}

	/** Asks for the decision once, then starts the chat on the connection of a viewer still waiting. */
	private async runTask(task: RemoteTaskRequest, peer: DeviceIdentity, waiting: Set<Viewer>): Promise<TaskOutcome> {
		if (!this.options.tasks) {
			return { reason: "This window does not take tasks from other projects." };
		}
		this.log("remote.task.received", { promptChars: task.prompt.length });
		const decision = await this.options.tasks(task, peer);
		if (!decision.accept) {
			return { reason: decision.reason };
		}
		const starter = [...waiting].find(viewer => !viewer.channel.closed && viewer.connection.startDelegated);
		if (!starter?.connection.startDelegated) {
			return { reason: "The sender left before the task started." };
		}
		const chatId = await starter.connection.startDelegated({ description: task.description, prompt: task.prompt, modelId: decision.modelId, from: task.from });
		return chatId ? { chatId, starter } : { reason: "The task could not start in this window (Remote is off, or the model is gone)." };
	}

	private drop(viewer: Viewer): void {
		if (!this.viewers.delete(viewer.channel)) {
			return;
		}
		viewer.outbox.dispose();
		viewer.connection.dispose();
		this.changed();
	}

	private changed(): void {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch (error) {
				this.log("remote.chat_host.listener_failed", { message: error instanceof Error ? error.message : String(error) });
			}
		}
	}

	private log(event: string, data: Record<string, unknown>): void {
		this.options.log?.(event, data);
	}
}
