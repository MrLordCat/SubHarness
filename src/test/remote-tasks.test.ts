/**
 * The sender side of cross-project tasks against the real chat channel: two windows of one VS Code profile
 * (same device keys, two connections), a dev relay between them, and a fake chat controller in the receiver.
 */
import * as assert from "node:assert";
import * as vscode from "vscode";
import type { RemoteChatConnection, RemoteChatTask, RemoteChatTaskOutcome, RemoteChatViewer, RemoteDelegatedTask, RemoteSubagentHooks } from "../chat/chat-controller";
import type { ChatChangeSet, ChatMessage, ChatQuestion, ChatQuestionAnswer, ChatQuestionRequest, ChatSubagentRun, HostMessage } from "../chat/shared/protocol";
import { parseSubagentInput } from "../chat/tools/subagent-tool";
import type { RemoteTaskChat } from "../remote/chat-protocol";
import type { SubagentRequest } from "../chat/tools/types";
import { ChannelEndpoint } from "../remote/channel";
import { ChatChannelHost, type ChatChannelHostOptions, type RemoteTaskDecision } from "../remote/chat-host";
import { RemoteEventTail } from "../remote/diagnostics";
import { RemoteAccountView, type RemoteProject } from "../remote/client-session";
import { RemoteConnection } from "../remote/connection";
import { createDeviceKeys, type DeviceKeys } from "../remote/crypto";
import { startDevRelay } from "../remote/dev-relay";
import { DeviceDirectory } from "../remote/devices";
import { PresencePublisher } from "../remote/presence";
import { REMOTE_FEATURES, remoteFeatures } from "../remote/protocol";
import { RemoteTaskRunner, fallbackReport, formatProjects, parseAnswers, type RemoteTaskRunnerOptions, type RemoteTaskStore, type StoredRemoteSubagent } from "../remote/tasks";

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

function initMessage(chatId: string, title: string, messages: ChatMessage[] = [], extra: Partial<Extract<HostMessage, { type: "init" }>> = {}): HostMessage {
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
		...extra,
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
	/** The next turn asks these first and waits for the answers. */
	ask?: ChatQuestion[];
	/** Where tasks may go, as presence says; undefined like a window before 2.2.3. */
	targets: Array<"new" | "chat"> | undefined;
	/** The chats a chats.list answers with. */
	readonly listed: RemoteTaskChat[] = [];
	readonly chatTasks: RemoteChatTask[] = [];
	/** A task into a chat waits there (the chat is busy) and never starts. */
	queueTasks = false;
	/** The chat's change set before a task's turn, and after it. */
	initChanges?: ChatChangeSet;
	turnChanges?: ChatChangeSet;
	/** What the user there writes during the next turn: it cuts the turn after its tool round, or comes as the turn ends. */
	userWrites?: { text: string; reply: string; when: "toolRound" | "end" | "beforeTask" };
	/** The question the running turn waits on, with the turn's messages so far. */
	pending?: { request: ChatQuestionRequest; live: ChatMessage[]; resolve(answers: ChatQuestionAnswer[] | undefined): void };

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
		const pending = this.controller.pending;
		if (pending) {
			// A turn waiting on a question: its messages so far and the question card, still running.
			this.viewer.post(initMessage(chatId, title, structuredClone([...this.controller.history, ...pending.live]), { questions: [pending.request], run: { running: true } }));
			this.viewer.post({ type: "run", run: { running: true } });
			return true;
		}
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

	async renameChat(): Promise<{ reason: string }> { return { reason: "Not supported." }; }
	async deleteChat(): Promise<{ reason: string }> { return { reason: "Not supported." }; }

	async handle(message: unknown): Promise<boolean> {
		this.controller.handled.push({ chatId: this.sessionId, message });
		const type = (message as { type?: unknown }).type;
		if (type === "send") {
			void this.answer((message as { text?: string }).text ?? "");
			return true;
		}
		const pending = this.controller.pending;
		if (type === "answerQuestions" && pending && (message as { id?: string }).id === pending.request.id) {
			pending.resolve((message as { answers?: ChatQuestionAnswer[] }).answers);
			return true;
		}
		return type === "stop";
	}

	async addTask(task: RemoteChatTask): Promise<RemoteChatTaskOutcome> {
		this.controller.chatTasks.push(task);
		const chat = this.controller.listed.find(item => item.id === task.chatId);
		if (!chat) {
			return { code: "chat_not_found", reason: "No such chat." };
		}
		this.controller.chats.set(task.chatId, chat.title);
		this.sessionId = task.chatId;
		this.viewer.post(initMessage(task.chatId, chat.title, structuredClone(this.controller.history), this.controller.initChanges ? { changes: this.controller.initChanges } : {}));
		if (this.controller.queueTasks) {
			this.viewer.post({ type: "run", run: { running: true } });
			return { chatId: task.chatId, queued: true };
		}
		const before = this.controller.userWrites?.when === "beforeTask" ? this.controller.userWrites : undefined;
		if (before) {
			// The chat was busy and the user's own message waits before the task.
			this.controller.userWrites = undefined;
			this.viewer.post({ type: "run", run: { running: true } });
			this.viewer.post({ type: "queued", queued: [{ id: "w", text: before.text }] });
			this.viewer.post({ type: "run", run: { running: false } });
			this.viewer.post({ type: "queued", queued: [] });
			void this.answer(before.text, before.reply).then(() => delay(150)).then(() => this.answer(task.prompt));
			return { chatId: task.chatId, queued: true };
		}
		void this.answer(task.prompt);
		return { chatId: task.chatId, queued: false };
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

	private async answer(text: string, says?: string): Promise<void> {
		await delay(10);
		const turn = ++this.controller.turns;
		const user = `u-${turn}`;
		const assistant = `a-${turn}`;
		const message = (id: string, role: ChatMessage["role"]): ChatMessage => ({ id, role, turn, createdAt: Date.now(), parts: role === "user" ? [{ kind: "text", text }] : [] });
		let viewer = this.viewer;
		viewer.post({ type: "messageAdded", message: message(user, "user") });
		viewer.post({ type: "run", run: { running: true } });
		this.controller.running = true;
		viewer.post({ type: "messageAdded", message: message(assistant, "assistant") });
		if (this.controller.withTool) {
			viewer.post({ type: "partAdded", messageId: assistant, part: { kind: "toolCall", callId: `c-${turn}`, name: "read_file", input: { path: "src/a.ts" } } });
			viewer.post({ type: "partAdded", messageId: assistant, part: { kind: "toolResult", callId: `c-${turn}`, text: "contents of a" } });
		}
		if (this.controller.turnChanges) {
			viewer.post({ type: "changes", changes: this.controller.turnChanges });
		}
		const writes = this.controller.userWrites;
		this.controller.userWrites = undefined;
		if (writes) {
			viewer.post({ type: "queued", queued: [{ id: "w", text: writes.text }] });
		}
		/** Like the real controller: the turn ends with the message still queued, then the message starts the next one. */
		const deliver = async (written: { text: string; reply: string }): Promise<void> => {
			viewer.post({ type: "run", run: { running: false } });
			viewer.post({ type: "queued", queued: [] });
			viewer.post({ type: "run", run: { running: true } });
			await delay(150);
			await this.answer(written.text, written.reply);
		};
		if (writes?.when === "toolRound") {
			await deliver(writes);
			return;
		}
		let reply = says ?? this.controller.answerText;
		const questions = this.controller.ask;
		if (questions) {
			this.controller.ask = undefined;
			const request: ChatQuestionRequest = { id: `q-${turn}`, messageId: assistant, callId: `ask-${turn}`, questions };
			const answers = await new Promise<ChatQuestionAnswer[] | undefined>(resolve => {
				this.controller.pending = { request, live: [message(user, "user"), message(assistant, "assistant")], resolve };
				viewer.post({ type: "questions", request });
			});
			this.controller.pending = undefined;
			// The viewer that asked may be gone; the turn goes on for whoever has the chat open now.
			viewer = this.controller.connections.filter(connection => !connection.disposed && connection.sessionId === CHAT).at(-1)?.viewer ?? viewer;
			viewer.post({ type: "questionsResolved", id: request.id });
			reply = `Answered: ${(answers ?? []).map(answer => `${answer.header}=${answer.selected.join(",")}${answer.freeform ? `"${answer.freeform}"` : ""}`).join("; ")}`;
		}
		viewer.post({ type: "textDelta", messageId: assistant, kind: "text", text: reply });
		this.controller.history.push(message(user, "user"), { ...message(assistant, "assistant"), parts: [{ kind: "text", text: reply }] });
		if (writes) {
			await deliver(writes);
			return;
		}
		if (!this.controller.hang) {
			this.controller.running = false;
			viewer.post({ type: "run", run: { running: false } });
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

	function serve(window: Side, controller: FakeController, extra: Partial<ChatChannelHostOptions> = {}): Receiver {
		const accept = { mode: "allow" as "off" | "ask" | "allow" };
		const host = new ChatChannelHost({
			endpoint: window.endpoint, controller, mergeMs: 5, tasks: async () => controller.decision,
			chats: async limit => controller.targets?.includes("chat") ? controller.listed.slice(0, limit) : undefined, openAnyChat: () => true,
			...extra,
		});
		const presence = new PresencePublisher({
			connection: window.connection, directory: window.directory, keys: window.keys, presenceMs: 5, snapshotMs: 5,
			source: {
				projectKey: "project-b", project: () => "ai-agent-bridge", machine: () => "laptop", app: "vscode/test",
				chats: async () => [...controller.chats].map(([id, title], index) => ({ id, title, state: "idle" as const, updatedAt: index })),
				acceptTasks: () => accept.mode,
				taskModels: () => [{ id: "m1", label: "Model One" }],
				taskTargets: () => controller.targets,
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
		assert.ok(updates[0].steps.some(step => step.kind === "notice" && step.text?.includes("Handing the task to project \"ai-agent-bridge\"")), "the card shows the hand-over at once");
		assert.ok(!finished[0]?.steps.some(step => step.kind === "notice" && step.text?.includes("Handing the task")), "the final card drops it");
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
		// A model that names its own project is told to leave project out instead of getting a list of other windows.
		await assert.rejects(tasks.run(source("x", "y", { project: "This-Project" }), hooks("c1b"), token()), /^Error: "This-Project" is this window's own project\. Leave project out/);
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

	test("a question of the agent there goes to this agent, and its answer goes back into the turn", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		controller.withTool = false;
		controller.ask = [
			{ header: "Branch", question: "Which branch?", options: [{ label: "main", recommended: true }, { label: "dev" }] },
			{ header: "Notes", question: "Anything else?" },
		];
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const tasks = runner(view);
		const id = `remote:project-b:${CHAT}`;
		const finished: ChatSubagentRun[] = [];

		const asked = await tasks.run(source("Ask", "Do it", { project: "ai-agent-bridge" }), { ...hooks("q1", [], finished), sessionId: "s1" }, token());
		assert.match(asked, /The agent in project "ai-agent-bridge" asks this agent before it goes on:\n- Branch: Which branch\? Options: main \(recommended\); dev; or own words\.\n- Notes: Anything else\?\n/);
		assert.ok(asked.includes(`subagent { subagentId: "${id}", prompt: one line per question, "Header: answer" }`), asked);
		assert.ok(finished[0].steps.some(step => step.kind === "notice" && step.text?.startsWith("The agent there asks: Branch.")));
		assert.deepStrictEqual(tasks.openFor("s1").map(entry => ({ id: entry.id, pending: entry.pending, question: entry.question })), [{ id, pending: true, question: true }]);

		await assert.rejects(tasks.run(source("", "no headers here", { subagentId: id }), hooks("q2"), token()), /Answer each question on its own line as "Header: answer".*Nothing was sent\./);
		const report = await tasks.run(source("", "Branch: dev\nNotes: keep it short", { subagentId: id }), hooks("q3"), token());
		assert.match(report, /Answered: Branch=dev; Notes="keep it short"/);
		const sent = controller.handled.find(item => (item.message as { type?: string }).type === "answerQuestions");
		assert.deepStrictEqual((sent?.message as { answers?: unknown }).answers, [
			{ header: "Branch", selected: ["dev"] },
			{ header: "Notes", selected: [], freeform: "keep it short" },
		]);
		assert.deepStrictEqual(tasks.openFor("s1"), [], "forgotten once its report is in");
	});

	test("when the user there answers first, the agent's call only collects the report", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		controller.withTool = false;
		controller.ask = [{ header: "Go", question: "Proceed?", options: [{ label: "yes" }, { label: "no" }], allowFreeformInput: false }];
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const tasks = runner(view);
		const id = `remote:project-b:${CHAT}`;

		const asked = await tasks.run(source("Ask", "Do it", { project: "ai-agent-bridge", keepOpen: true }), hooks("u1"), token());
		assert.match(asked, /- Go: Proceed\? Options: yes; no\.\n/);
		await assert.rejects(tasks.run(source("", "maybe", { subagentId: id }), hooks("u2"), token()), /"Go" takes one of: yes; no\. Nothing was sent\./);

		controller.pending!.resolve([{ header: "Go", selected: ["yes"] }]);
		await until(() => !controller.running, "the turn there finished");
		const report = await tasks.run(source("", "yes", { subagentId: id }), hooks("u3"), token());
		assert.match(report, /Answered: Go=yes/);
		assert.ok(!controller.handled.some(item => (item.message as { type?: string }).type === "answerQuestions"), "nothing was answered twice");

		// Kept open: the next call is a new task again, not an answer.
		controller.answerText = "Next done.";
		const next = await tasks.run(source("", "Now do Z", { subagentId: id }), hooks("u4"), token());
		assert.match(next, /Next done\./);
		assert.ok(controller.handled.some(item => (item.message as { type?: string; text?: string }).type === "send" && (item.message as { text?: string }).text === "Now do Z"));
	});

	test("answers map onto the offered labels", () => {
		const question = {
			id: "q",
			items: [{ header: "Pick", question: "Which?", options: ["Alpha", "Beta", "Gamma"], multiSelect: true, freeform: true }],
		};
		assert.deepStrictEqual(parseAnswers(question, "beta"), [{ header: "Pick", selected: ["Beta"] }]);
		assert.deepStrictEqual(parseAnswers(question, "Pick: alpha; gamma"), [{ header: "Pick", selected: ["Alpha", "Gamma"] }]);
		assert.deepStrictEqual(parseAnswers(question, "something else\non two lines"), [{ header: "Pick", selected: [], freeform: "something else\non two lines" }]);
	});

	/** A window that takes tasks into its chats, with one earlier turn in the chat "Parser work". */
	async function chatWindow(extraChats: RemoteTaskChat[] = []): Promise<{ controller: FakeController; tasks: RemoteTaskRunner; view: RemoteAccountView }> {
		const { a, b } = await windows();
		const controller = new FakeController();
		controller.targets = ["new", "chat"];
		controller.withTool = false;
		controller.listed.push({ id: CHAT, title: "Parser work", state: "idle", updatedAt: Date.now(), model: "GPT-6 Luna", shared: false, delegated: false }, ...extraChats);
		const earlier = (id: string, role: ChatMessage["role"], text: string): ChatMessage => ({ id, role, turn: 1, createdAt: 0, parts: [{ kind: "text", text }] });
		controller.history.push(earlier("u-0", "user", "Earlier question"), earlier("a-0", "assistant", "Earlier answer"));
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.taskTargets.includes("chat") === true, "chat tasks listed");
		return { controller, tasks: runner(view), view };
	}

	test("a task goes into an existing chat named by its title and reports only its own turn and files", async () => {
		const { controller, tasks } = await chatWindow();
		controller.initChanges = { files: [{ id: "f-old", path: "src/old.ts", status: "modified", additions: 1 }], sinceTurn: [] };
		controller.turnChanges = { files: [...controller.initChanges.files, { id: "f-new", path: "src/new.ts", status: "added", additions: 3 }], sinceTurn: [] };
		const listed = await tasks.describeProjects("ai-agent-bridge");
		assert.match(listed, new RegExp(`Chats of "ai-agent-bridge", newest first\\..*\\n- ${CHAT} "Parser work": idle, just now; GPT-6 Luna`));

		const report = await tasks.run(source("Fix", "Fix the parser", { project: "ai-agent-bridge", chat: "parser work" }), hooks("c-1"), token());
		assert.match(report, /Done: fixed X/);
		assert.ok(!report.includes("Earlier answer"), report);
		assert.match(report, /Changed files: src\/new\.ts\n/);
		assert.deepStrictEqual(controller.chatTasks.map(task => ({ chatId: task.chatId, prompt: task.prompt })), [{ chatId: CHAT, prompt: "Fix the parser" }]);
		assert.strictEqual(controller.delegated.length, 0, "no new chat");
	});

	test("a message the user writes during the task does not end it: the report comes from the turn that goes on", async () => {
		const { controller, tasks } = await chatWindow();
		controller.withTool = true;
		controller.userWrites = { text: "Use the blue one", reply: "Done with the blue one", when: "toolRound" };
		const finished: ChatSubagentRun[] = [];
		const report = await tasks.run(source("Fix", "Fix the parser", { project: "ai-agent-bridge", chat: CHAT }), hooks("c-w1", [], finished), token());
		assert.match(report, /^Done with the blue one\n/);
		assert.match(report, /The user wrote in that chat while the task ran/);
		assert.ok(!report.includes("Use the blue one"), "the user's own words stay there");
		assert.strictEqual(finished[0].steps.filter(step => step.kind === "tool").length, 2, "the card shows both turns");
	});

	test("a task that ended with its report is done, whatever the user sent next", async () => {
		const { controller, tasks } = await chatWindow();
		controller.userWrites = { text: "Now something else", reply: "Something else is done", when: "end" };
		const report = await tasks.run(source("Fix", "Fix the parser", { project: "ai-agent-bridge", chat: CHAT }), hooks("c-w2"), token());
		assert.match(report, /^Done: fixed X\n/);
		assert.ok(!report.includes("Something else") && !report.includes("The user wrote"), report);
	});

	for (const [index, kind] of ["subagent", "command"].entries()) {
		test(`reports of the task's background ${kind}s belong to the task`, async () => {
			const { controller, tasks } = await chatWindow();
			controller.answerText = `Waiting for a ${kind}.`;
			controller.userWrites = { text: `Background ${kind} reports:\n\nall checked`, reply: "All checked.", when: "end" };
			const report = await tasks.run(source("Fix", "Fix the parser", { project: "ai-agent-bridge", chat: CHAT }), hooks(`c-w3${index}`), token());
			assert.match(report, new RegExp(`^Waiting for a ${kind}\\.\\n\\nAll checked\\.\\n`));
			assert.ok(!report.includes("The user wrote"), report);
		});
	}

	test("the user's message that goes first in a busy chat is not taken for the task, also when the task was sent before", async () => {
		const { controller, tasks } = await chatWindow();
		controller.history[0].parts = [{ kind: "text", text: "Fix the parser" }];
		controller.userWrites = { text: "My question", reply: "Answer to the user", when: "beforeTask" };
		const report = await tasks.run(source("Fix", "Fix the parser", { project: "ai-agent-bridge", chat: CHAT }), hooks("c-w4"), token());
		assert.match(report, /^Done: fixed X\n/);
		assert.ok(!report.includes("Answer to the user") && !report.includes("Earlier answer"), report);
	});

	test("a task into a chat of a window before 2.2.3 fails at once and starts nothing", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		await assert.rejects(runner(view).run(source("x", "y", { project: "ai-agent-bridge", chat: "Parser work" }), hooks("c-2"), token()),
			/runs SubHarness test, which takes tasks only into new chats; tasks into existing chats need SubHarness 2\.2\.3 there/);
		assert.strictEqual(controller.delegated.length + controller.chatTasks.length, 0);
		assert.ok(!(await runner(view).describeProjects("ai-agent-bridge")).includes("Chats of"), "no chat list from an older window");
	});

	test("an ambiguous or unknown title and a chat that runs another project's task are refused before anything is sent", async () => {
		const other = "22222222-2222-4222-8222-222222222222";
		const delegated = "33333333-3333-4333-8333-333333333333";
		const { controller, tasks } = await chatWindow([
			{ id: other, title: "parser work", state: "running", updatedAt: 0, shared: true, delegated: false },
			{ id: delegated, title: "⇄ Their task", state: "idle", updatedAt: 0, shared: true, delegated: true },
		]);
		await assert.rejects(tasks.run(source("x", "y", { project: "ai-agent-bridge", chat: "Parser work" }), hooks("c-3"), token()),
			new RegExp(`Several chats of project "ai-agent-bridge" are titled "Parser work": ${CHAT} "Parser work"; ${other} "parser work"\\. Pass chat with one of these ids\\.`));
		await assert.rejects(tasks.run(source("x", "y", { project: "ai-agent-bridge", chat: delegated }), hooks("c-4"), token()), /runs a task from another project, so it takes no tasks/);
		await assert.rejects(tasks.run(source("x", "y", { project: "ai-agent-bridge", chat: "Nothing" }), hooks("c-5"), token()), /has no chat "Nothing" among its newest/);
		assert.strictEqual(controller.chatTasks.length, 0);
		assert.throws(() => parseSubagentInput({ prompt: "p", project: "x", chat: "c", model: "m" }, []), /runs on that chat's model/);
		assert.throws(() => parseSubagentInput({ prompt: "p", chat: "c" }, []), /chat goes with project/);
	});

	test("Stop withdraws a task still waiting in a busy chat instead of stopping the turn there", async () => {
		const { controller, tasks } = await chatWindow();
		controller.queueTasks = true;
		const stop = new vscode.CancellationTokenSource();
		cleanups.push(() => stop.dispose());
		const updates: ChatSubagentRun[] = [];
		const running = tasks.run(source("Fix", "Fix it", { project: "ai-agent-bridge", chat: CHAT }), hooks("c-6", updates), stop.token);
		await until(() => updates.some(run => run.steps.some(step => step.kind === "notice" && step.text?.startsWith("Queued in chat \"Parser work\""))), "the queued notice");
		stop.cancel();
		await assert.rejects(running, (error: unknown) => error instanceof vscode.CancellationError);
		const taskId = controller.chatTasks[0].taskId;
		await until(() => controller.handled.some(item => (item.message as { type?: string; id?: string }).type === "removeQueued" && (item.message as { id?: string }).id === taskId), "the task withdrawn");
		assert.ok(!controller.handled.some(item => (item.message as { type?: string }).type === "stop"), "the turn there runs on");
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
		assert.match(listed, /- "ai-agent-bridge" on laptop — online, SubHarness test, tasks: allow; models:\n {2}- m1 \(Model One\)/);
		assert.match(listed, /call subagent with project "<name>".*model "<id>"/);

		await receiver.setAccept("ask");
		await until(() => projectOf(view)?.acceptTasks === "ask", "tasks ask listed");
		assert.match(await tasks.describeProjects(), /tasks: ask \(the user there accepts each task\)/);

		const off = runner(view, { account: () => undefined });
		assert.match(await off.describeProjects(), /Remote is off or not connected/);
	});

	test("check pings the window without running a model", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		const receiver = serve(b, controller, { status: async () => ({ app: "vscode/2.2.2", acceptTasks: "allow", models: 3, running: 1 }) });
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const listed = await runner(view).describeProjects(undefined, { check: true });
		assert.match(listed, /Connection check \(no model ran\):\n- "ai-agent-bridge": answered in \d+ ms \(channel \d+ ms\); SubHarness 2\.2\.2, tasks: allow, 3 task models, 1 chat running/);
		assert.strictEqual(controller.delegated.length, 0);
		assert.ok(!(await runner(view).describeProjects()).includes("Connection check"), "no check unless asked");
	});

	test("a window that does not know ping is reported as older", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		// An older window: its host drops the unknown request.
		receiver.host.dispose();
		const silent = b.endpoint.onChannel(() => undefined);
		cleanups.push(() => silent.dispose());
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const listed = await runner(view, { pingTimeoutMs: 300 }).describeProjects("ai-agent-bridge", { check: true, diagnose: true });
		assert.match(listed, /- "ai-agent-bridge": channel opened in \d+ ms, no answer to the check \(SubHarness there is older than 2\.2\.2\)/);
		assert.match(listed, /Remote events of "ai-agent-bridge": no answer \(SubHarness there is older than 2\.2\.2\)\./);
	});

	test("diagnose reads the other window's Remote events without their content", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		const events = new RemoteEventTail(() => Date.UTC(2026, 11, 4, 10, 58, 45));
		events.record("remote.chat_host.viewer_left", { reason: "peer" });
		events.record("remote.chat.refused", { type: "saveDraft", message: "private draft" });
		events.record("remote.chat.refused", { type: "saveDraft", message: "private draft" });
		events.record("chat.turn.started", { model: "x" });
		const receiver = serve(b, controller, { diagnostics: limit => events.tail(limit) });
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const listed = await runner(view).describeProjects("ai-agent-bridge", { diagnose: true });
		assert.match(listed, /Remote events of "ai-agent-bridge", last 2, oldest first \(UTC on that window's clock; names and codes only\):\n2026-12-04 10:58:45 remote\.chat_host\.viewer_left reason=peer\n10:58:45-10:58:45 remote\.chat\.refused type=saveDraft \(x2\)/);
		assert.ok(!listed.includes("private draft") && !listed.includes("chat.turn"), listed);
		assert.match(await runner(view).describeProjects(undefined, { diagnose: true }), /diagnose reads one window's events: name it with project\./);
	});

	test("files go with a task and come back with its report", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		const inbox: Array<{ taskId: string; names: string[] }> = [];
		const receiver = serve(b, controller, {
			saveTaskFiles: async (taskId, files) => {
				inbox.push({ taskId, names: files.map(file => file.name) });
				return files.map(file => `.subharness/remote/${taskId}/in/${file.name}`);
			},
			outbox: async taskId => taskId === inbox[0]?.taskId ? [{ name: "result.txt", data: Buffer.from("done").toString("base64") }] : [],
		});
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const received: Array<{ taskId: string; text: string }> = [];
		const tasks = runner(view, {
			readFiles: async paths => paths.map(file => ({ name: file.split("/").at(-1)!, data: Buffer.from(`content of ${file}`).toString("base64") })),
			saveReceived: async (taskId, files) => {
				received.push(...files.map(file => ({ taskId, text: Buffer.from(file.data, "base64").toString() })));
				return files.map(file => `.subharness/remote/${taskId}/received/${file.name}`);
			},
		});
		const report = await tasks.run(source("With files", "Use the spec", { project: "ai-agent-bridge", files: ["docs/spec.md"] }), hooks("f1"), token());

		assert.deepStrictEqual(inbox.map(entry => entry.names), [["spec.md"]]);
		const taskId = inbox[0].taskId;
		assert.strictEqual(controller.delegated[0].taskId, taskId);
		assert.deepStrictEqual(controller.delegated[0].files, [`.subharness/remote/${taskId}/in/spec.md`]);
		assert.deepStrictEqual(received, [{ taskId, text: "done" }]);
		assert.ok(report.includes(`Files sent back, saved here: .subharness/remote/${taskId}/received/result.txt`), report);
	});

	test("a task names its sender, and the task's chat hands a task back only there, once", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const tasks = runner(view, { self: () => ({ project: "this-project", machine: "this-laptop", projectKey: "project-a" }) });

		await tasks.run(source("First", "Do it", { project: "ai-agent-bridge" }), hooks("d1"), token());
		assert.deepStrictEqual(controller.delegated[0].from, { project: "this-project", machine: "this-laptop", ref: `${a.keys.identity.deviceId}/project-a` });
		assert.strictEqual(controller.delegated[0].depth, 1);

		const sender = { project: "ai-agent-bridge", machine: "laptop", ref: projectOf(view)!.ref };
		await tasks.run(source("Back", "Do this part there", { project: "ai-agent-bridge" }), { ...hooks("d2"), replyTo: { ...sender, depth: 2 } }, token());
		assert.strictEqual(controller.delegated[1].depth, 2);

		await assert.rejects(tasks.run(source("x", "y", { project: "elsewhere" }), { ...hooks("d3"), replyTo: { ...sender, depth: 2 } }, token()),
			/can hand a task back to that project only \(project "ai-agent-bridge"\), not to "elsewhere"/);
		await assert.rejects(tasks.run(source("x", "y", { project: "ai-agent-bridge" }), { ...hooks("d4"), replyTo: { ...sender, ref: "gone/key", depth: 2 } }, token()),
			/which sent this task, is not listed now/);
		await assert.rejects(tasks.run(source("x", "y", { project: "ai-agent-bridge" }), { ...hooks("d5"), replyTo: { ...sender, depth: 3 } }, token()),
			/declined the task: This task was handed back already; a task goes back to its sender once, not further\./);
		assert.strictEqual(controller.delegated.length, 2);
	});

	test("files are refused for a window that would drop them", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const project = projectOf(view)!;
		const older = { ...project, app: "vscode/2.2.1", features: remoteFeatures("vscode/2.2.1") };
		const old: RemoteAccountView = Object.create(view, {
			machines: { get: () => [{ ...view.machines[0], projects: [older] }] },
			project: { value: () => older },
		});
		const tasks = runner(view, { account: () => old, readFiles: async () => [] });
		await assert.rejects(tasks.run(source("x", "y", { project: "ai-agent-bridge", files: ["a.txt"] }), hooks("f2"), token()), /runs SubHarness 2\.2\.1, which drops files.*update SubHarness there/);
		assert.strictEqual(controller.delegated.length, 0);

		// What that version lacks is said at once, without waiting for an answer that cannot come.
		const started = Date.now();
		const listed = await tasks.describeProjects("ai-agent-bridge", { check: true, diagnose: true });
		assert.match(listed, /online, but SubHarness 2\.2\.1 there has no connection check; update SubHarness there to 2\.2\.2 or later/);
		assert.match(listed, /Remote events of "ai-agent-bridge": SubHarness 2\.2\.1 there does not share them/);
		assert.ok(!listed.includes("Chats of"), "no chat list asked of a window before 2.2.3");
		assert.ok(Date.now() - started < 2_000, "no timeout waited out");
	});

	/** A workspace state stand-in: what a reload would read back. */
	function memoryStore(initial?: unknown): RemoteTaskStore & { saved: StoredRemoteSubagent[] } {
		const store = {
			saved: (initial ?? []) as StoredRemoteSubagent[],
			load: () => structuredClone(store.saved),
			save: (entries: readonly StoredRemoteSubagent[]) => { store.saved = structuredClone([...entries]); },
		};
		return store;
	}

	test("a running task survives a reload of the sender, and the next call collects its report", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		controller.hang = true;
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const before = memoryStore();
		const first = runner(view, { store: before });
		const stop = new vscode.CancellationTokenSource();
		cleanups.push(() => stop.dispose());
		const running = first.run(source("Long", "Run for a while", { project: "ai-agent-bridge" }), { ...hooks("r1"), sessionId: "chat-here" }, stop.token);
		await until(() => controller.running && before.saved.length === 1, "task kept while it runs");
		const id = `remote:project-b:${CHAT}`;
		assert.deepStrictEqual(before.saved.map(entry => [entry.id, entry.pending, entry.keepOpen, entry.sessionId]), [[id, true, false, "chat-here"]]);

		// The reload: a new runner reads what the old one saved.
		const after = memoryStore(before.saved);
		const second = runner(view, { store: after });
		assert.deepStrictEqual(second.openFor("chat-here").map(entry => [entry.id, entry.pending]), [[id, true]]);
		assert.deepStrictEqual(second.openFor("other-chat"), []);
		const sends = controller.handled.filter(item => (item.message as { type?: string }).type === "send").length;
		const report = await second.run(source("", "report please", { subagentId: id }), hooks("r2"), token());
		assert.match(report, /Done: fixed X/);
		assert.strictEqual(controller.handled.filter(item => (item.message as { type?: string }).type === "send").length, sends, "collecting sends no new task");
		assert.deepStrictEqual(after.saved, [], "a collected task that was not kept open is forgotten");

		stop.cancel();
		await assert.rejects(running, (error: unknown) => error instanceof vscode.CancellationError);
	});

	test("keepOpen is saved, and a window gone mid-task leaves the subagent to collect later", async () => {
		const { a, b } = await windows();
		const controller = new FakeController();
		const receiver = serve(b, controller);
		await receiver.presence.flush();
		const view = account(a);
		await until(() => projectOf(view)?.online === true, "project listed online");
		const store = memoryStore();
		const tasks = runner(view, { store, offlineGraceMs: 100 });
		const id = `remote:project-b:${CHAT}`;

		await tasks.run(source("Plain", "Do it", { project: "ai-agent-bridge" }), hooks("p1"), token());
		assert.strictEqual(store.saved.length, 0, "a finished task without keepOpen is not kept");
		await tasks.run(source("Kept", "Do it", { project: "ai-agent-bridge", keepOpen: true }), hooks("p2"), token());
		assert.deepStrictEqual(store.saved.map(entry => [entry.id, entry.pending, entry.keepOpen]), [[id, false, true]]);

		controller.hang = true;
		const follow = tasks.run(source("", "Now fix Y", { subagentId: id }), hooks("p3"), token());
		await until(() => controller.running && store.saved[0]?.pending === true, "follow-up running");
		b.connection.stop();
		await assert.rejects(follow, new RegExp(`went offline before the task finished.*call subagent with subagentId "${id}"`));
		assert.deepStrictEqual(store.saved.map(entry => [entry.id, entry.pending, entry.keepOpen]), [[id, true, true]]);
	});
});

suite("remote tasks list", () => {
	const NOW = Date.UTC(2026, 11, 4, 12, 0);
	const PAID = "Paid API model, billed per use";

	function listed(extra: Partial<RemoteProject>): RemoteProject {
		return {
			ref: `dev/${extra.projectKey ?? "key"}`, deviceId: "dev", projectKey: "key", project: "app", machine: "box", app: "vscode/2.2.2",
			protocol: 1, online: true, compatible: true, chats: [], acceptTasks: "allow", taskModels: [{ id: "m1", label: "Model One" }],
			taskTargets: ["new"], features: [...REMOTE_FEATURES], plugins: [], updatedAt: NOW, ...extra,
		};
	}

	test("online windows first, models grouped by note, long groups cut", () => {
		const paid = Array.from({ length: 10 }, (_, index) => ({ id: `p${index}`, label: `p${index}`, useWhen: PAID }));
		const text = formatProjects([
			listed({ projectKey: "old", project: "old-one", online: false, updatedAt: NOW - 3 * 3_600_000 }),
			listed({ projectKey: "c2c", project: "c2c", taskModels: [{ id: "ds", label: "DeepSeek", useWhen: "Cheap" }, ...paid] }),
			listed({ projectKey: "empty", project: "No folder", online: false, acceptTasks: "off", taskModels: [] }),
		], NOW);
		const lines = text.split("\n");
		assert.strictEqual(lines[0], "- \"c2c\" on box — online, SubHarness 2.2.2, tasks: allow; models:");
		assert.strictEqual(lines[1], "  - ds (DeepSeek) — Cheap");
		assert.strictEqual(lines[2], `  - p0, p1, p2, p3, p4, p5 and 4 more (remote_projects with project "c2c" lists them) — ${PAID}`);
		assert.strictEqual(lines[3], "Closed, no tasks until reopened: \"old-one\" on box (seen 3 h ago).");
		assert.strictEqual(lines[4], "1 closed window that takes no tasks is not shown.");
		assert.strictEqual(text.split(PAID).length, 2, "a note is written once");

		const full = formatProjects([listed({ project: "c2c", taskModels: paid })], NOW, "c2c");
		assert.match(full, /p0, p1, p2, p3, p4, p5, p6, p7, p8, p9 — /);
		assert.match(formatProjects([listed({})], NOW, "nope"), /Unknown project "nope"\. Projects in other windows: app\./);
	});

	test("same-name windows get names that tell them apart", () => {
		const text = formatProjects([
			listed({ projectKey: "aaaaaaaa1", machine: "box" }),
			listed({ projectKey: "bbbbbbbb2", machine: "box" }),
			listed({ projectKey: "cccccccc3", machine: "other" }),
		], NOW);
		assert.match(text, /"app@box#aaaaaa"/);
		assert.match(text, /"app@box#bbbbbb"/);
		assert.match(text, /"app@other" on other/);
		assert.match(formatProjects([listed({ projectKey: "aaaaaaaa1" }), listed({ projectKey: "bbbbbbbb2" })], NOW, "app@box#bbbbbb"), /^- "app@box#bbbbbb"/);
	});

	test("a window that takes no tasks shows no models", () => {
		assert.match(formatProjects([listed({ acceptTasks: "off" })], NOW), /^- "app" on box — online, SubHarness 2\.2\.2; takes no tasks$/m);
	});

	test("a project's description is quoted under its name", () => {
		const lines = formatProjects([listed({ about: "The \"server\" and web UI of nodividin.ee" })], NOW).split("\n");
		assert.deepStrictEqual(lines.slice(0, 4), [
			"- \"app\" on box — online, SubHarness 2.2.2, tasks: allow",
			"  about: \"The 'server' and web UI of nodividin.ee\"",
			"  models:",
			"  - m1 (Model One)",
		]);
		assert.match(formatProjects([listed({ acceptTasks: "off", about: "Docs" })], NOW), /takes no tasks\n {2}about: "Docs"/);
	});

	test("a turn that ended on a tool call still reports its last text or error", () => {
		assert.match(fallbackReport([
			{ kind: "text", text: "Found the cause in a.ts." },
			{ kind: "toolCall", callId: "c1", name: "edit", input: {} },
		]), /without a final report\. Its last text:\nFound the cause in a\.ts\./);
		assert.match(fallbackReport([
			{ kind: "toolCall", callId: "c1", name: "edit", input: {} },
			{ kind: "notice", level: "error", text: "Model limit reached" },
		]), /It ended with an error: Model limit reached/);
		assert.match(fallbackReport([{ kind: "toolCall", callId: "c1", name: "edit", input: {} }]), /after 1 tool call without any text/);
		assert.strictEqual(fallbackReport([]), "The task finished without a report.");
	});
});
