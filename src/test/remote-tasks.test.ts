/**
 * The sender side of cross-project tasks against the real chat channel: two windows of one VS Code profile
 * (same device keys, two connections), a dev relay between them, and a fake chat controller in the receiver.
 */
import * as assert from "node:assert";
import * as vscode from "vscode";
import type { RemoteChatConnection, RemoteChatViewer, RemoteDelegatedTask, RemoteSubagentHooks } from "../chat/chat-controller";
import type { ChatMessage, ChatSubagentRun, HostMessage } from "../chat/shared/protocol";
import type { SubagentRequest } from "../chat/tools/types";
import { ChannelEndpoint } from "../remote/channel";
import { ChatChannelHost, type RemoteTaskDecision } from "../remote/chat-host";
import { RemoteAccountView, type RemoteProject } from "../remote/client-session";
import { RemoteConnection } from "../remote/connection";
import { createDeviceKeys, type DeviceKeys } from "../remote/crypto";
import { startDevRelay } from "../remote/dev-relay";
import { DeviceDirectory } from "../remote/devices";
import { PresencePublisher } from "../remote/presence";
import { RemoteTaskRunner, type RemoteTaskRunnerOptions } from "../remote/tasks";

async function until(condition: () => boolean, what: string, ms = 5_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await new Promise<void>(resolve => setTimeout(resolve, 5));
	}
}

function delay(ms: number): Promise<void> {
	return new Promise<void>(resolve => setTimeout(resolve, ms));
}

const CHAT = "11111111-1111-4111-8111-111111111111";

function initMessage(chatId: string, title: string, messages: ChatMessage[] = []): HostMessage {
	return {
		type: "init",
		session: { id: chatId, title, createdAt: 0, updatedAt: 0, messageCount: messages.length, remote: true },
		messages,
		models: [],
		run: { running: false },
		tools: [],
		approvals: [],
		changes: { files: [], sinceTurn: [] },
		quota: [],
		activity: [],
	};
}

/** The receiving window's chat controller: a task starts a chat there and runs a fixed turn. */
class FakeController {
	readonly chats = new Map<string, string>();
	readonly connections: FakeConnection[] = [];
	readonly delegated: RemoteDelegatedTask[] = [];
	readonly handled: Array<{ chatId: string | undefined; message: unknown }> = [];
	/** The chat's finished turns, which a later init carries. */
	readonly history: ChatMessage[] = [];
	decision: RemoteTaskDecision = { accept: true, modelId: "m1" };
	/** The task's turn never ends, so a test can cancel it. */
	hang = false;
	running = false;
	turns = 0;
	answerText = "Done: fixed X";
	withTool = true;

	connectRemote(viewer: RemoteChatViewer): RemoteChatConnection {
		const connection = new FakeConnection(viewer, this);
		this.connections.push(connection);
		return connection;
	}
}

class FakeConnection implements RemoteChatConnection {
	sessionId: string | undefined;
	disposed = false;

	constructor(readonly viewer: RemoteChatViewer, private readonly controller: FakeController) {}

	async subscribe(chatId: string): Promise<boolean> {
		const title = this.controller.chats.get(chatId);
		if (title === undefined) {
			return false;
		}
		this.sessionId = chatId;
		// Like the real controller: the chat so far, then its idle run state, before any new task arrives.
		this.viewer.post(initMessage(chatId, title, structuredClone(this.controller.history)));
		this.viewer.post({ type: "run", run: { running: false } });
		return true;
	}

	async unsubscribe(): Promise<void> {
		this.sessionId = undefined;
	}

	async newChat(): Promise<string | undefined> {
		return undefined;
	}

	async handle(message: unknown): Promise<boolean> {
		this.controller.handled.push({ chatId: this.sessionId, message });
		const type = (message as { type?: unknown }).type;
		if (type === "send") {
			void this.answer((message as { text?: string }).text ?? "");
			return true;
		}
		return type === "stop";
	}

	async startDelegated(task: RemoteDelegatedTask): Promise<string | undefined> {
		this.controller.delegated.push(task);
		const title = `⇄ ${task.description}`;
		this.controller.chats.set(CHAT, title);
		this.viewer.post(initMessage(CHAT, title));
		// The host answers task.accepted after this returns; the turn follows it.
		void this.answer(task.prompt);
		return CHAT;
	}

	dispose(): void {
		this.disposed = true;
	}

	private async answer(text: string): Promise<void> {
		await delay(10);
		const turn = ++this.controller.turns;
		const user = `u-${turn}`;
		const assistant = `a-${turn}`;
		const message = (id: string, role: ChatMessage["role"]): ChatMessage => ({ id, role, turn, createdAt: Date.now(), parts: role === "user" ? [{ kind: "text", text }] : [] });
		this.viewer.post({ type: "messageAdded", message: message(user, "user") });
		this.viewer.post({ type: "run", run: { running: true } });
		this.controller.running = true;
		this.viewer.post({ type: "messageAdded", message: message(assistant, "assistant") });
		if (this.controller.withTool) {
			this.viewer.post({ type: "partAdded", messageId: assistant, part: { kind: "toolCall", callId: `c-${turn}`, name: "read_file", input: { path: "src/a.ts" } } });
			this.viewer.post({ type: "partAdded", messageId: assistant, part: { kind: "toolResult", callId: `c-${turn}`, text: "contents of a" } });
		}
		this.viewer.post({ type: "textDelta", messageId: assistant, kind: "text", text: this.controller.answerText });
		this.controller.history.push(message(user, "user"), { ...message(assistant, "assistant"), parts: [{ kind: "text", text: this.controller.answerText }] });
		if (!this.controller.hang) {
			this.controller.running = false;
			this.viewer.post({ type: "run", run: { running: false } });
		}
	}
}

interface Side {
	keys: DeviceKeys;
	connection: RemoteConnection;
	directory: DeviceDirectory;
	endpoint: ChannelEndpoint;
}

interface Receiver {
	host: ChatChannelHost;
	presence: PresencePublisher;
	/** Changes what the receiving window accepts; the sender's list follows. */
	setAccept(mode: "off" | "ask" | "allow"): Promise<void>;
}

function hooks(callId: string, updates: ChatSubagentRun[] = [], finished: ChatSubagentRun[] = []): RemoteSubagentHooks {
	return { callId, onUpdate: run => { updates.push(run); }, onFinish: run => { finished.push(run); } };
}

suite("remote tasks sender", () => {
	let relay: Awaited<ReturnType<typeof startDevRelay>> | undefined;
	const cleanups: Array<() => void> = [];

	setup(async () => {
		relay = await startDevRelay();
	});

	teardown(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) {
			cleanup();
		}
		await relay?.close();
		relay = undefined;
	});

	async function side(keys: DeviceKeys): Promise<Side> {
		const connection = new RemoteConnection({
			url: relay!.url, keys, app: "vscode/test", retryDelaysMs: [30],
			credentials: { credential: async () => "oidc.alice", refresh: async () => undefined },
		});
		const directory = new DeviceDirectory(connection, keys);
		const endpoint = new ChannelEndpoint({ connection, keys, meta: { protocol: 1, app: "vscode/test" }, trusts: identity => directory.trusts(identity), handshakeTimeoutMs: 1_000 });
		cleanups.push(() => {
			endpoint.dispose();
			directory.dispose();
			connection.dispose();
		});
		connection.start();
		await until(() => connection.online, "online");
		await directory.bootstrap();
		return { keys, connection, directory, endpoint };
	}

	/** Two windows of one VS Code profile: the same device keys, two connections on the same account. */
	async function windows(): Promise<{ a: Side; b: Side }> {
		const keys = await createDeviceKeys("vscode");
		const a = await side(keys);
		const b = await side(keys);
		return { a, b };
	}

	function serve(window: Side, controller: FakeController): Receiver {
		const accept = { mode: "allow" as "off" | "ask" | "allow" };
		const host = new ChatChannelHost({ endpoint: window.endpoint, controller, mergeMs: 5, tasks: async () => controller.decision });
		const presence = new PresencePublisher({
			connection: window.connection, directory: window.directory, keys: window.keys, presenceMs: 5, snapshotMs: 5,
			source: {
				projectKey: "project-b", project: () => "ai-agent-bridge", machine: () => "laptop", app: "vscode/test",
				chats: async () => [...controller.chats].map(([id, title], index) => ({ id, title, state: "idle" as const, updatedAt: index })),
				acceptTasks: () => accept.mode,
				taskModels: () => [{ id: "m1", label: "Model One" }],
				snapshot: async chatId => initMessage(chatId, controller.chats.get(chatId) ?? "Shown chat"),
			},
		});
		cleanups.push(() => {
			presence.stop();
			host.dispose();
		});
		presence.changed();
		return {
			host, presence,
			setAccept: async mode => {
				accept.mode = mode;
				presence.changed();
				await presence.flush();
			},
		};
	}

	function account(sender: Side): RemoteAccountView {
		const view = new RemoteAccountView({
			connection: sender.connection, directory: sender.directory, endpoint: sender.endpoint, keys: sender.keys,
			ownProjectKey: "project-a",
		});
		cleanups.push(() => view.dispose());
		return view;
	}

	function projectOf(view: RemoteAccountView): RemoteProject | undefined {
		return view.machines[0]?.projects[0];
	}

	function runner(view: RemoteAccountView, options: Partial<RemoteTaskRunnerOptions> = {}): RemoteTaskRunner {
		const created = new RemoteTaskRunner({
			account: () => view,
			self: () => ({ project: "this-project", machine: "this-laptop" }),
			acceptTimeoutMs: 5_000,
			offlineGraceMs: 5_000,
			...options,
		});
		cleanups.push(() => created.dispose());
		return created;
	}

	function source(description: string, prompt: string, extra: Partial<SubagentRequest> = {}): SubagentRequest {
		return { description, prompt, ...extra };
	}

	/** A fresh token per call; the source is disposed with the test. */
	function token(): vscode.CancellationToken {
		const source = new vscode.CancellationTokenSource();
		cleanups.push(() => source.dispose());
		return source.token;
	}

	test("a task runs end to end and the card mirrors the remote turn", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const tasks = runner(view);
		const updates: ChatSubagentRun[] = [];
		const finished: ChatSubagentRun[] = [];
		const report = await tasks.run(source("Fix X", "Fix the bug in src/a.ts", { project: "ai-agent-bridge", remoteModel: "Model One" }), hooks("call-1", updates, finished), token());

		assert.match(report, /Done: fixed X/);
		assert.match(report, /\[Ran in project "ai-agent-bridge" on laptop as chat "⇄ Fix X"; the chat stays there\.\]/);
		assert.strictEqual(finished.length, 1);
		assert.strictEqual(finished[0].status, "done");
		assert.ok(finished[0].steps.some(step => step.kind === "tool" && step.name === "read_file" && step.output === "contents of a"));
		assert.ok(finished[0].steps.some(step => step.kind === "text" && step.text?.includes("Done: fixed X")));
		assert.ok(updates.length >= 1);
		assert.strictEqual(controller.delegated.length, 1);
		assert.strictEqual(controller.delegated[0].modelId, "m1");
		assert.deepStrictEqual(controller.delegated[0].from, { project: "this-project", machine: "this-laptop" });
	});

	test("a declined task fails the card with the window's reason", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		controller.decision = { accept: false, reason: "The user is busy right now." };
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const tasks = runner(view);
		const finished: ChatSubagentRun[] = [];
		await assert.rejects(
			tasks.run(source("Fix X", "Fix the bug", { project: "ai-agent-bridge" }), hooks("call-2", [], finished), token()),
			/Project "ai-agent-bridge" declined the task: The user is busy right now\./,
		);
		assert.strictEqual(finished.length, 1);
		assert.strictEqual(finished[0].status, "failed");
	});

	test("unknown, offline and closed projects fail before any window is contacted", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const tasks = runner(view);

		await assert.rejects(tasks.run(source("x", "y", { project: "missing" }), hooks("c1"), token()), /Unknown project "missing".*ai-agent-bridge/);
		await assert.rejects(tasks.run(source("x", "y", { project: "ai-agent-bridge", remoteModel: "Model Two" }), hooks("c2"), token()), /has no task model "Model Two"/);

		await receiver.setAccept("off");
		await until(() => projectOf(view)?.acceptTasks === "off", "tasks off listed");
		await assert.rejects(tasks.run(source("x", "y", { project: "ai-agent-bridge" }), hooks("c3"), token()), /does not take tasks.*llamacpp\.remote\.acceptTasks/);

		await receiver.setAccept("allow");
		await until(() => projectOf(view)?.acceptTasks === "allow", "tasks allow listed");
		b.connection.stop();
		await until(() => !b.connection.online, "receiving window stopped");
		await view.refresh();
		await until(() => projectOf(view)?.online === false, "project listed offline");
		await assert.rejects(tasks.run(source("x", "y", { project: "ai-agent-bridge" }), hooks("c4"), token()), /is offline: its VS Code window is closed/);

		assert.strictEqual(controller.delegated.length, 0);
		assert.strictEqual(controller.connections.length, 0);
	});

	test("keepOpen keeps the chat reachable for a follow-up, and close forgets it", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const tasks = runner(view);

		const finished: ChatSubagentRun[] = [];
		const first = await tasks.run(source("Review", "Review src/a.ts", { project: "ai-agent-bridge", keepOpen: true }), hooks("k1", [], finished), token());
		const id = `remote:project-b:${CHAT}`;
		assert.ok(first.includes("Done: fixed X"));
		assert.ok(first.includes(`Open as ${id}: send follow-ups with subagentId, close it with close_subagent.`));
		assert.strictEqual(finished[0].subagentId, id);

		controller.answerText = "Followed up.";
		controller.withTool = false;
		const second = await tasks.run(source("Follow-up", "Now also fix Y", { subagentId: id }), hooks("k2"), token());
		assert.match(second, /Followed up\./);
		assert.match(second, /Ran in project "ai-agent-bridge" on laptop as chat/);
		assert.ok(!second.includes("Open as"), "the follow-up chat is already open");
		assert.ok(controller.handled.some(item => item.chatId === CHAT
			&& (item.message as { type?: string }).type === "send"
			&& (item.message as { text?: string }).text === "Now also fix Y"));

		const closed = await tasks.close(id);
		assert.match(closed, /its chat stays in project "ai-agent-bridge"/);
		await assert.rejects(tasks.run(source("x", "y", { subagentId: id }), hooks("k3"), token()), /Unknown remote subagent/);
	});

	test("cancelling stops the remote turn and rejects with CancellationError", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		controller.hang = true;
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const tasks = runner(view);
		const finished: ChatSubagentRun[] = [];
		const stop = new vscode.CancellationTokenSource();
		cleanups.push(() => stop.dispose());

		const running = tasks.run(source("Long", "Run for a while", { project: "ai-agent-bridge" }), hooks("s1", [], finished), stop.token);
		await until(() => controller.running, "remote turn running");
		stop.cancel();
		await assert.rejects(running, (error: unknown) => error instanceof vscode.CancellationError);
		await until(() => controller.handled.some(item => (item.message as { type?: string }).type === "stop"), "stop at the receiving window");
		assert.strictEqual(finished.length, 1);
		assert.strictEqual(finished[0].status, "stopped");
	});

	test("describeProjects lists the other window with its models and task mode", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const tasks = runner(view);

		const listed = await tasks.describeProjects();
		assert.match(listed, /- "ai-agent-bridge" on laptop — online, tasks: allow; models: m1 \(Model One\)/);
		assert.match(listed, /call subagent with project "<name>".*model "<id>"/);

		await receiver.setAccept("ask");
		await until(() => projectOf(view)?.acceptTasks === "ask", "tasks ask listed");
		assert.match(await tasks.describeProjects(), /tasks: ask \(the user there accepts each task\)/);

		const off = runner(view, { account: () => undefined });
		assert.match(await off.describeProjects(), /Remote is off or not connected/);
	});
});
