/**
 * The window's side of the chat channel: every channel a trusted viewer opens becomes a remote viewer of the
 * chat controller. Host messages go out in order; text deltas of one part are merged for 100 ms.
 */
import type { RemoteChatConnection, RemoteChatViewer } from "../chat/chat-controller";
import type { HostMessage } from "../chat/shared/protocol";
import type { Channel, ChannelEndpoint } from "./channel";
import {
	parseChatChannelRequest, REMOTE_TASK_MAX_DEPTH, type ChatChannelEvent, type RemoteFileAnswer, type RemotePluginFile, type RemotePong, type RemoteTaskChat, type RemoteTaskDeclineCode,
	type RemoteTaskFile, type RemoteTaskRequest,
} from "./chat-protocol";
import type { RemoteDiagnosticEvent } from "./diagnostics";
import type { DeviceIdentity } from "./protocol";

export type RemoteTaskDecision = { accept: true; modelId: string } | { accept: false; reason: string; code?: RemoteTaskDeclineCode };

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
	/** What a `ping` is answered with; without it the pong carries nothing. */
	status?(): Promise<Omit<RemotePong, "t">>;
	/** Saves a task's files in the task folder; the paths the task message lists. Without it the files are dropped. */
	saveTaskFiles?(taskId: string, files: readonly RemoteTaskFile[]): Promise<string[]>;
	/** The files a task's agent left for the sender; without it `task.files` answers none. */
	outbox?(taskId: string): Promise<RemoteTaskFile[]>;
	/** The newest `limit` Remote events of this window, names and codes only; without it `diagnostics` answers none. */
	diagnostics?(limit: number): RemoteDiagnosticEvent[];
	/** A text file of the workspace a chat link names; without it `file.read` is answered with a refusal. */
	readFile?(target: string, base: string | undefined): Promise<RemoteFileAnswer>;
	/** The newest chats for another window's task into one of them; undefined while this window takes no tasks. */
	chats?(limit: number): Promise<RemoteTaskChat[] | undefined>;
	/** The files of a plugin the user shares; undefined when it is not shared. Without it none are given out. */
	plugin?(id: string): Promise<RemotePluginFile[] | undefined>;
	/** Whether another VS Code window may open chats that are not shared, to follow its task in one (tasks on). */
	openAnyChat?(): boolean;
}

type TextDelta = Extract<HostMessage, { type: "textDelta" }>;
type LiveData = Extract<HostMessage, { type: "pluginData" | "liveCommand" }>;

/** Live values of plugins and commands cross the relay at most this often; the chat in the window gets them several times a second. */
const LIVE_DATA_MS = 1_000;

/** One viewer's outgoing stream: in order, with the pending text delta merged until the timer or the next message. */
class Outbox {
	private delta: TextDelta | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	/** The newest values of each plugin view and running command, not sent yet. */
	private readonly liveData = new Map<string, LiveData>();
	private liveTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly channel: Channel, private readonly mergeMs: number, private readonly log: (event: string, data: Record<string, unknown>) => void) {}

	post(message: HostMessage): void {
		if (message.type === "pluginData" || message.type === "liveCommand") {
			this.liveData.set(message.type === "pluginData" ? `plugin:${message.key}` : `command:${message.command.callId}`, message);
			this.liveTimer ??= setTimeout(() => {
				this.liveTimer = undefined;
				const waiting = [...this.liveData.values()];
				this.liveData.clear();
				waiting.forEach(data => this.send({ t: "host", message: data }));
			}, LIVE_DATA_MS);
			return;
		}
		if (message.type === "pluginViews" || message.type === "init") {
			// These carry the values of now; older ones must not follow them.
			for (const [key, data] of this.liveData) {
				if (message.type === "init" || data.type === "pluginData") {
					this.liveData.delete(key);
				}
			}
		}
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
		clearTimeout(this.liveTimer);
		this.liveTimer = undefined;
		this.liveData.clear();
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

type TaskOutcome = { chatId: string; starter: Viewer } | { reason: string; code?: RemoteTaskDeclineCode };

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
			...(channel.peer.identity.kind === "vscode" ? { opensAnyChat: () => this.options.openAnyChat?.() === true } : {}),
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
			case "chat.rename": {
				const answer = await viewer.connection.renameChat(request.chatId, request.title).catch(() => ({ reason: "The chat could not be renamed in that window." }));
				viewer.outbox.flush();
				viewer.outbox.send("title" in answer
					? { t: "chat.managed", action: "rename", chatId: request.chatId, ok: true, title: answer.title }
					: { t: "chat.managed", action: "rename", chatId: request.chatId, ok: false, reason: answer.reason });
				return;
			}
			case "chat.delete": {
				const answer = await viewer.connection.deleteChat(request.chatId).catch(() => ({ reason: "The chat could not be deleted in that window." }));
				viewer.outbox.flush();
				viewer.outbox.send("deleted" in answer
					? { t: "chat.managed", action: "delete", chatId: request.chatId, ok: true }
					: { t: "chat.managed", action: "delete", chatId: request.chatId, ok: false, reason: answer.reason });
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
			case "ping": {
				const status = await this.options.status?.().catch(() => ({})) ?? {};
				this.log("remote.chat_host.ping", {});
				viewer.outbox.send({ t: "pong", ...status });
				return;
			}
			case "task.files": {
				// Only another project's window collects a task's files; phones and browsers open the chat instead.
				const files = viewer.channel.peer.identity.kind === "vscode"
					? await this.options.outbox?.(request.taskId).catch(error => {
						this.log("remote.task.outbox_failed", { message: error instanceof Error ? error.message : String(error) });
						return [];
					}) ?? []
					: [];
				this.log("remote.task.outbox", { files: files.length });
				viewer.outbox.send({ t: "task.files", taskId: request.taskId, files });
				return;
			}
			case "file.read": {
				const answer: RemoteFileAnswer = await this.options.readFile?.(request.target, request.base).catch(error => {
					this.log("remote.chat_host.file_failed", { message: error instanceof Error ? error.message : String(error) });
					return { reason: "The file could not be read in that window." };
				}) ?? { reason: "That window does not open files for other devices." };
				this.log("remote.chat_host.file_read", { outcome: answer.file ? "file" : answer.candidates ? "candidates" : "refused", truncated: answer.file?.truncated === true });
				viewer.outbox.send({ t: "file", target: request.target, ...answer });
				return;
			}
			case "chats.list": {
				// Phones and browsers see the shared chats only, in presence.
				const chats = viewer.channel.peer.identity.kind === "vscode"
					? await this.options.chats?.(request.limit).catch(error => {
						this.log("remote.chat_host.chats_failed", { message: error instanceof Error ? error.message : String(error) });
						return undefined;
					})
					: undefined;
				this.log("remote.chat_host.chats_listed", { chats: chats?.length ?? 0 });
				viewer.outbox.send(chats
					? { t: "chats.listed", chats: chats.slice(0, request.limit) }
					: { t: "chats.listed", chats: [], reason: viewer.channel.peer.identity.kind === "vscode" ? "That window takes no tasks." : "Only VS Code windows list chats for tasks." });
				return;
			}
			case "plugin.get": {
				// Plugins run in VS Code windows only, so nobody else has a use for their files.
				const window = viewer.channel.peer.identity.kind === "vscode";
				const files = window
					? await this.options.plugin?.(request.id).catch(error => {
						this.log("remote.chat_host.plugin_failed", { message: error instanceof Error ? error.message : String(error) });
						return undefined;
					})
					: undefined;
				this.log("remote.chat_host.plugin", { files: files?.length ?? 0 });
				viewer.outbox.send(files ? { t: "plugin", id: request.id, files }
					: { t: "plugin", id: request.id, reason: window ? "The plugin is no longer shared there." : "Only VS Code windows get plugins." });
				return;
			}
			case "diagnostics": {
				const events = this.options.diagnostics?.(request.limit) ?? [];
				viewer.outbox.send({ t: "diagnostics", now: Date.now(), events });
				this.log("remote.chat_host.diagnostics", { events: events.length });
				return;
			}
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
			this.log("remote.task.declined", { code: outcome.code ?? "declined" });
			viewer.outbox.send({ t: "task.declined", taskId: task.taskId, reason: outcome.reason, ...(outcome.code ? { code: outcome.code } : {}) });
			return;
		}
		this.log("remote.task.accepted", {});
		viewer.outbox.send({ t: "task.accepted", taskId: task.taskId, chatId: outcome.chatId });
	}

	/** Asks for the decision once, then starts the chat on the connection of a viewer still waiting. */
	private async runTask(task: RemoteTaskRequest, peer: DeviceIdentity, waiting: Set<Viewer>): Promise<TaskOutcome> {
		if (!this.options.tasks) {
			return { reason: "This window does not take tasks from other projects.", code: "tasks_off" };
		}
		this.log("remote.task.received", { promptChars: task.prompt.length, depth: task.depth ?? 1, chat: task.chatId !== undefined });
		if ((task.depth ?? 1) > REMOTE_TASK_MAX_DEPTH) {
			return { reason: "This task was handed back already; a task goes back to its sender once, not further.", code: "declined" };
		}
		const decision = await this.options.tasks(task, peer);
		if (!decision.accept) {
			return { reason: decision.reason, ...(decision.code ? { code: decision.code } : {}) };
		}
		const starter = [...waiting].find(viewer => !viewer.channel.closed && (task.chatId ? viewer.connection.addTask : viewer.connection.startDelegated));
		if (!starter) {
			return { reason: "The sender left before the task started." };
		}
		let inbox: string[] = [];
		if (task.files?.length) {
			try {
				inbox = await this.options.saveTaskFiles?.(task.taskId, task.files) ?? [];
			} catch (error) {
				this.log("remote.task.files_failed", { message: error instanceof Error ? error.message : String(error) });
				return { reason: "The task's files could not be saved in this window." };
			}
			this.log("remote.task.files_saved", { files: inbox.length });
		}
		const from = {
			project: task.from.project, machine: task.from.machine,
			...(task.from.projectKey ? { ref: `${peer.deviceId}/${task.from.projectKey}` } : {}),
		};
		if (task.chatId && starter.connection.addTask) {
			const added = await starter.connection.addTask({
				chatId: task.chatId, description: task.description, prompt: task.prompt, from, taskId: task.taskId, depth: task.depth ?? 1,
				...(inbox.length > 0 ? { files: inbox } : {}),
			});
			return "chatId" in added ? { chatId: added.chatId, starter } : { reason: added.reason, code: added.code };
		}
		if (!starter.connection.startDelegated) {
			return { reason: "The task could not start in this window." };
		}
		const chatId = await starter.connection.startDelegated({
			description: task.description, prompt: task.prompt, modelId: decision.modelId, from, taskId: task.taskId, depth: task.depth ?? 1,
			...(inbox.length > 0 ? { files: inbox } : {}),
		});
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
