import * as assert from "node:assert";
import type { RemoteChatConnection, RemoteChatViewer, RemoteDelegatedTask } from "../chat/chat-controller";
import type { HostMessage } from "../chat/shared/protocol";
import { ChannelEndpoint } from "../remote/channel";
import { RemoteChatClient } from "../remote/chat-client";
import { ChatChannelHost, type RemoteTaskDecision } from "../remote/chat-host";
import type { ChatChannelEvent, RemoteTaskRequest } from "../remote/chat-protocol";
import { RemoteConnection } from "../remote/connection";
import { createDeviceKeys, type DeviceKeys } from "../remote/crypto";
import { startDevRelay } from "../remote/dev-relay";
import { DeviceDirectory } from "../remote/devices";
import type { DeviceKind, RemoteEnvelope } from "../remote/protocol";

async function until(condition: () => boolean, what: string, ms = 5_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await new Promise<void>(resolve => setTimeout(resolve, 5));
	}
}

function init(chatId: string, extra = ""): HostMessage {
	return { type: "init", session: { id: chatId }, extra } as unknown as HostMessage;
}

class FakeConnection implements RemoteChatConnection {
	sessionId: string | undefined;
	readonly handled: unknown[] = [];
	disposed = false;

	constructor(readonly viewer: RemoteChatViewer, private readonly controller: FakeController) {}

	async subscribe(chatId: string): Promise<boolean> {
		if (!this.controller.shared.has(chatId)) {
			return false;
		}
		this.sessionId = chatId;
		this.viewer.post(init(chatId, this.controller.initExtra));
		return true;
	}

	async unsubscribe(): Promise<void> {
		this.sessionId = undefined;
	}

	async newChat(): Promise<string | undefined> {
		this.controller.shared.add("created");
		return await this.subscribe("created") ? "created" : undefined;
	}

	async renameChat(chatId: string, title: string): Promise<{ title: string } | { reason: string }> {
		return this.controller.shared.has(chatId) ? { title: title.trim() } : { reason: "This chat is not shared, or it was deleted." };
	}

	async deleteChat(chatId: string): Promise<{ deleted: true } | { reason: string }> {
		if (!this.controller.shared.delete(chatId)) { return { reason: "This chat is not shared, or it was deleted." }; }
		for (const connection of this.controller.connections) {
			if (connection.sessionId === chatId) {
				connection.sessionId = undefined;
				connection.viewer.closed?.(chatId, "deleted");
			}
		}
		return { deleted: true };
	}

	async handle(message: unknown): Promise<boolean> {
		this.handled.push(message);
		return (message as { type?: unknown }).type === "send";
	}

	async startDelegated(task: RemoteDelegatedTask): Promise<string | undefined> {
		this.controller.delegated.push(task);
		this.controller.shared.add("delegated");
		return await this.subscribe("delegated") ? "delegated" : undefined;
	}

	dispose(): void {
		this.disposed = true;
	}
}

class FakeController {
	readonly shared = new Set(["chat-1"]);
	readonly connections: FakeConnection[] = [];
	readonly delegated: RemoteDelegatedTask[] = [];
	initExtra = "";

	connectRemote(viewer: RemoteChatViewer): RemoteChatConnection {
		const connection = new FakeConnection(viewer, this);
		this.connections.push(connection);
		return connection;
	}
}

interface Side {
	keys: DeviceKeys;
	connection: RemoteConnection;
	directory: DeviceDirectory;
	endpoint: ChannelEndpoint;
}

suite("Remote chat channel", () => {
	let relay: Awaited<ReturnType<typeof startDevRelay>> | undefined;
	const sides: Side[] = [];
	const cleanups: Array<() => void> = [];

	setup(async () => {
		relay = await startDevRelay();
	});

	teardown(async () => {
		for (const cleanup of cleanups.splice(0)) {
			cleanup();
		}
		for (const side of sides.splice(0)) {
			side.endpoint.dispose();
			side.directory.dispose();
			side.connection.dispose();
		}
		await relay?.close();
		relay = undefined;
	});

	async function side(kind: DeviceKind, awayGraceMs?: number): Promise<Side> {
		const keys = await createDeviceKeys(kind);
		const connection = new RemoteConnection({
			url: relay!.url, keys, app: `${kind}/test`, retryDelaysMs: [30],
			credentials: { credential: async () => "oidc.alice", refresh: async () => undefined },
		});
		const directory = new DeviceDirectory(connection, keys);
		const endpoint = new ChannelEndpoint({
			connection, keys, meta: { protocol: 1, app: `${kind}/test` }, trusts: identity => directory.trusts(identity), handshakeTimeoutMs: 500,
			...(awayGraceMs ? { awayGraceMs } : {}),
		});
		const created = { keys, connection, directory, endpoint };
		sides.push(created);
		connection.start();
		await until(() => connection.online, "online");
		await directory.bootstrap();
		return created;
	}

	/** A window (first device) and a phone linked to it; returns the window's endpoint id too. */
	async function pair(awayGraceMs?: number): Promise<{ window: Side; phone: Side; windowEndpoint: string }> {
		const window = await side("vscode", awayGraceMs);
		const phone = await side("mobile");
		await window.directory.endorse(phone.keys.identity);
		await until(() => phone.directory.current?.selfState === "trusted", "phone trusted by the relay");
		await phone.directory.endorse(window.keys.identity);
		await until(() => window.directory.trusts(phone.keys.identity) && phone.directory.trusts(window.keys.identity), "mutual trust");
		const state = window.connection.state;
		assert.ok(state.kind === "online");
		return { window, phone, windowEndpoint: state.endpointId };
	}

	function host(window: Side, controller: FakeController, maxViewers?: number): ChatChannelHost {
		const created = new ChatChannelHost({ endpoint: window.endpoint, controller, mergeMs: 30, ...(maxViewers ? { maxViewers } : {}) });
		cleanups.push(() => created.dispose());
		return created;
	}

	function record(client: RemoteChatClient): ChatChannelEvent[] {
		const events: ChatChannelEvent[] = [];
		client.onEvent(event => events.push(event));
		return events;
	}

	test("a linked phone subscribes to a shared chat and sends allowed commands", async () => {
		const { window, phone, windowEndpoint } = await pair();
		const controller = new FakeController();
		const chatHost = host(window, controller);
		const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		const events = record(client);
		await until(() => chatHost.count === 1, "viewer counted");
		assert.deepStrictEqual(chatHost.kinds, ["mobile"]);

		assert.strictEqual(await client.subscribe("other"), false);
		assert.strictEqual(await client.subscribe("chat-1"), true);
		assert.strictEqual(client.chatId, "chat-1");
		const initEvent = events.find(event => event.t === "host");
		assert.ok(initEvent && initEvent.t === "host" && initEvent.message.type === "init");

		await client.command({ type: "send", text: "hello from the phone" });
		await client.command({ type: "deleteSession", sessionId: "chat-1" });
		await until(() => events.some(event => event.t === "refused" && event.request === "command"), "refusal");
		assert.deepStrictEqual(controller.connections[0].handled, [{ type: "send", text: "hello from the phone" }, { type: "deleteSession", sessionId: "chat-1" }]);
		const refused = events.find(event => event.t === "refused" && event.request === "command");
		assert.ok(refused && refused.t === "refused" && refused.type === "deleteSession");

		assert.strictEqual(await client.newChat(), "created");
		client.close();
		await until(() => chatHost.count === 0 && controller.connections[0].disposed, "viewer gone");
	});

	test("both device kinds manage shared chats without subscribing and preserve close order", async () => {
		const { window, phone, windowEndpoint } = await pair();
		const controller = new FakeController();
		host(window, controller);
		const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		const events = record(client);
		assert.deepStrictEqual(await client.renameChat("chat-1", " New name ", 5_000), { t: "chat.managed", action: "rename", chatId: "chat-1", ok: true, title: "New name" });
		assert.strictEqual(client.chatId, undefined);
		assert.deepStrictEqual(await client.deleteChat("missing", 5_000), { t: "chat.managed", action: "delete", chatId: "missing", ok: false, reason: "This chat is not shared, or it was deleted." });
		assert.ok(await client.subscribe("chat-1"));
		controller.connections[0].viewer.post({ type: "textDelta", messageId: "m", kind: "text", text: "pending" });
		assert.deepStrictEqual(await client.deleteChat("chat-1", 5_000), { t: "chat.managed", action: "delete", chatId: "chat-1", ok: true });
		const pending = events.findIndex(event => event.t === "host" && event.message.type === "textDelta");
		const closed = events.findIndex(event => event.t === "closed");
		const managed = events.findIndex(event => event.t === "chat.managed" && event.action === "delete" && event.ok);
		assert.ok(pending >= 0 && pending < closed && closed < managed);
		client.close();

		const other = await side("vscode");
		await window.directory.endorse(other.keys.identity);
		await until(() => other.directory.current?.selfState === "trusted", "other window trusted");
		await other.directory.endorse(window.keys.identity);
		await until(() => window.directory.trusts(other.keys.identity) && other.directory.trusts(window.keys.identity), "other mutual trust");
		controller.shared.add("chat-2");
		const peer = await RemoteChatClient.connect(other.endpoint, windowEndpoint);
		assert.strictEqual((await peer.renameChat("chat-2", "Task", 5_000))?.ok, true);
		assert.strictEqual((await peer.deleteChat("chat-2", 5_000))?.ok, true);
		peer.close();
	});

	test("management answers match both the action and chat ID, and a silent window times out", async () => {
		const { window, phone, windowEndpoint } = await pair();
		const subscription = window.endpoint.onChannel(channel => {
			channel.onMessage(value => {
				if ((value as { t?: string }).t !== "chat.rename") { return; }
				void channel.send({ t: "chat.managed", action: "delete", chatId: "chat-1", ok: true });
				void channel.send({ t: "chat.managed", action: "rename", chatId: "other", ok: true, title: "Wrong" });
				void channel.send({ t: "chat.managed", action: "rename", chatId: "chat-1", ok: true, title: "Right" });
			});
		});
		cleanups.push(() => subscription.dispose());
		const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		assert.deepStrictEqual(await client.renameChat("chat-1", "Right", 1_000), { t: "chat.managed", action: "rename", chatId: "chat-1", ok: true, title: "Right" });
		assert.strictEqual(await client.deleteChat("chat-1", 50), undefined);
		client.close();
	});

	test("a task starts once even when sent again, and a decline carries its reason", async () => {
		const { window, phone: sender, windowEndpoint } = await pair();
		const controller = new FakeController();
		let decisions = 0;
		let decide: (decision: RemoteTaskDecision) => void = () => undefined;
		const chatHost = new ChatChannelHost({
			endpoint: window.endpoint, controller, mergeMs: 30,
			tasks: () => {
				decisions += 1;
				return new Promise<RemoteTaskDecision>(resolve => { decide = resolve; });
			},
		});
		cleanups.push(() => chatHost.dispose());
		const task: RemoteTaskRequest = { taskId: "t-1", from: { project: "A", machine: "M" }, description: "Fix it", prompt: "Fix the bug", model: "m1" };

		const first = await RemoteChatClient.connect(sender.endpoint, windowEndpoint);
		const firstAnswer = first.startTask(task);
		await until(() => decisions === 1, "the decision asked");
		// The sender's channel drops while the user decides; the resent request joins the same decision.
		first.close();
		assert.ok("declined" in await firstAnswer);
		const second = await RemoteChatClient.connect(sender.endpoint, windowEndpoint);
		const secondAnswer = second.startTask(task);
		await new Promise<void>(resolve => setTimeout(resolve, 100));
		assert.strictEqual(decisions, 1);
		decide({ accept: true, modelId: "m1" });
		assert.deepStrictEqual(await secondAnswer, { chatId: "delegated" });
		assert.strictEqual(second.chatId, "delegated");
		assert.deepStrictEqual(controller.delegated, [{ description: "Fix it", prompt: "Fix the bug", modelId: "m1", from: { project: "A", machine: "M" }, taskId: "t-1", depth: 1 }]);

		// Sent again after it started: the same chat, followed on the new channel, and no second start.
		const third = await RemoteChatClient.connect(sender.endpoint, windowEndpoint);
		assert.deepStrictEqual(await third.startTask(task), { chatId: "delegated" });
		assert.strictEqual(controller.delegated.length, 1);
		assert.strictEqual(decisions, 1);

		const declined = third.startTask({ ...task, taskId: "t-2" });
		await until(() => decisions === 2, "the second decision asked");
		decide({ accept: false, reason: "Busy here." });
		assert.deepStrictEqual(await declined, { declined: "Busy here." });
		assert.strictEqual(controller.delegated.length, 1);
	});

	test("a viewer reads a workspace file a chat link names, and an older window does not answer", async () => {
		const { window, phone, windowEndpoint } = await pair();
		const controller = new FakeController();
		const asked: Array<{ target: string; base: string | undefined }> = [];
		const chatHost = new ChatChannelHost({
			endpoint: window.endpoint, controller, mergeMs: 30,
			readFile: async (target, base) => {
				asked.push({ target, base });
				return target === "docs/a.md"
					? { file: { path: "docs/a.md", text: "# A\n\nSee [b](b.md).", markdown: true, truncated: false } }
					: { candidates: ["docs/b.md", "src/b.md"] };
			},
		});
		cleanups.push(() => chatHost.dispose());
		const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		assert.deepStrictEqual(await client.readFile("docs/a.md", undefined, 5_000), { file: { path: "docs/a.md", text: "# A\n\nSee [b](b.md).", markdown: true, truncated: false } });
		assert.deepStrictEqual(await client.readFile("b.md", "docs/a.md", 5_000), { candidates: ["docs/b.md", "src/b.md"] });
		assert.deepStrictEqual(asked, [{ target: "docs/a.md", base: undefined }, { target: "b.md", base: "docs/a.md" }]);
		client.close();

		chatHost.dispose();
		const older = host(window, controller);
		const again = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		assert.deepStrictEqual(await again.readFile("docs/a.md", undefined, 5_000), { reason: "That window does not open files for other devices." }, "a window without a reader refuses");
		older.dispose();
		const silent = window.endpoint.onChannel(() => undefined);
		cleanups.push(() => silent.dispose());
		const oldest = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		assert.strictEqual(await oldest.readFile("docs/a.md", undefined, 300), undefined, "a window before 2.2.3 stays silent");
	});

	test("only VS Code windows get the window's chat list", async () => {
		const { window, phone, windowEndpoint } = await pair();
		const chatHost = new ChatChannelHost({
			endpoint: window.endpoint, controller: new FakeController(), mergeMs: 30,
			chats: async () => [{ id: "chat-1", title: "Private", state: "idle", updatedAt: 1, shared: false, delegated: false }],
		});
		cleanups.push(() => chatHost.dispose());
		const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		assert.deepStrictEqual(await client.listChats(20, 5_000), { chats: [], reason: "Only VS Code windows list chats for tasks." });
	});

	test("a window without a task decision declines every task", async () => {
		const { window, phone: sender, windowEndpoint } = await pair();
		const controller = new FakeController();
		host(window, controller);
		const client = await RemoteChatClient.connect(sender.endpoint, windowEndpoint);
		const answer = await client.startTask({ taskId: "t-1", from: { project: "A", machine: "M" }, description: "Fix it", prompt: "Fix the bug", model: "m1" });
		assert.ok("declined" in answer && /does not take tasks/.test(answer.declined));
		assert.strictEqual(controller.delegated.length, 0);
	});

	test("text deltas are merged, and the order of host messages holds", async () => {
		const { window, phone, windowEndpoint } = await pair();
		const controller = new FakeController();
		host(window, controller);
		const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		const received: HostMessage[] = [];
		client.onHost(message => received.push(message));
		assert.ok(await client.subscribe("chat-1"));
		const viewer = controller.connections[0].viewer;
		viewer.post({ type: "textDelta", messageId: "m1", kind: "text", text: "Hel" });
		viewer.post({ type: "textDelta", messageId: "m1", kind: "text", text: "lo" });
		viewer.post({ type: "textDelta", messageId: "m1", kind: "thinking", text: "hmm" });
		viewer.post({ type: "run", run: { running: false } });
		viewer.post({ type: "textDelta", messageId: "m2", kind: "text", text: "late" });
		await until(() => received.length === 5, "five messages");
		assert.deepStrictEqual(received.slice(1).map(message => message.type === "textDelta" ? `${message.kind}:${message.text}` : message.type), ["text:Hello", "thinking:hmm", "run", "text:late"]);
	});

	test("live plugin values cross once a second with the newest ones, and none follow a newer view list", async () => {
		const { window, phone, windowEndpoint } = await pair();
		const controller = new FakeController();
		host(window, controller);
		const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		const received: HostMessage[] = [];
		client.onHost(message => received.push(message));
		assert.ok(await client.subscribe("chat-1"));
		received.length = 0;
		const viewer = controller.connections[0].viewer;
		viewer.post({ type: "pluginData", key: "old", data: { x: 0 } });
		viewer.post({ type: "pluginViews", views: [] });
		for (let x = 1; x <= 5; x++) {
			viewer.post({ type: "pluginData", key: "a", data: { x } });
			viewer.post({ type: "pluginData", key: "b", data: { x: -x } });
			viewer.post({ type: "liveCommand", command: { callId: "c", startedAt: 1, output: `${x}` } });
		}
		await until(() => received.length >= 4, "the views and one value of each");
		assert.deepStrictEqual(received, [
			{ type: "pluginViews", views: [] }, { type: "pluginData", key: "a", data: { x: 5 } }, { type: "pluginData", key: "b", data: { x: -5 } },
			{ type: "liveCommand", command: { callId: "c", startedAt: 1, output: "5" } },
		]);
	});

	test("an untrusted device cannot open a channel, and a revoked one is cut off", async () => {
		const { window, phone, windowEndpoint } = await pair();
		const controller = new FakeController();
		const chatHost = host(window, controller);
		const stranger = await side("web");
		await assert.rejects(RemoteChatClient.connect(stranger.endpoint, windowEndpoint), /did not answer/);
		assert.strictEqual(chatHost.count, 0);

		const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		await until(() => chatHost.count === 1, "viewer");
		let closedWith: string | undefined;
		client.onClose(reason => { closedWith = reason; });
		await window.directory.revoke(phone.keys.identity.deviceId);
		window.endpoint.dropUntrusted();
		await until(() => chatHost.count === 0, "viewer dropped");
		assert.ok(controller.connections[0].disposed);
		await until(() => closedWith !== undefined || phone.connection.state.kind === "stopped", "phone cut off");
	});

	test("a message larger than a frame arrives whole, and a new viewer over the limit replaces the stalest", async () => {
		const { window, phone, windowEndpoint } = await pair();
		const controller = new FakeController();
		controller.initExtra = "x".repeat(2_500_000);
		const chatHost = host(window, controller, 1);
		const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		const received: HostMessage[] = [];
		client.onHost(message => received.push(message));
		assert.ok(await client.subscribe("chat-1"));
		await until(() => received.length === 1, "big init");
		assert.strictEqual((received[0] as unknown as { extra: string }).extra.length, 2_500_000);

		let evicted = false;
		client.onClose(() => { evicted = true; });
		const second = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		await until(() => evicted, "the first viewer closed");
		assert.ok(controller.connections[0].disposed);
		assert.ok(!second.channel.closed);
		assert.strictEqual(chatHost.count, 1);
		controller.initExtra = "";
		assert.ok(await second.subscribe("chat-1"));
	});

	test("a viewer whose device left the relay is dropped after the grace period", async () => {
		const { window, phone, windowEndpoint } = await pair(150);
		const controller = new FakeController();
		const chatHost = host(window, controller);
		const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		assert.ok(await client.subscribe("chat-1"));
		await until(() => chatHost.count === 1, "viewer");
		// The phone vanishes without closing its channel, as a phone that lost its network does.
		phone.connection.stop();
		await until(() => chatHost.count === 0, "viewer dropped");
		assert.ok(controller.connections[0].disposed);
	});

	test("when the window reconnects, its viewers are closed so they reopen at the new endpoint", async () => {
		const { window, phone, windowEndpoint } = await pair();
		const controller = new FakeController();
		const chatHost = host(window, controller);
		const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		assert.ok(await client.subscribe("chat-1"));
		let closedWith: string | undefined;
		client.onClose(reason => { closedWith = reason; });
		window.connection.reconnectNow();
		await until(() => chatHost.count === 0, "viewer closed at the window");
		await until(() => closedWith !== undefined, "the phone told");
		assert.strictEqual(closedWith, "peer");
		const state = window.connection.state;
		assert.ok(state.kind === "online" && state.endpointId !== windowEndpoint);
		const again = await RemoteChatClient.connect(phone.endpoint, state.endpointId);
		assert.ok(await again.subscribe("chat-1"));
		assert.strictEqual(chatHost.count, 1);
	});

	test("a lost frame is sent again on resume, and a viewer that reconnected gets what it missed", async () => {
		const { window, phone, windowEndpoint } = await pair();
		const controller = new FakeController();
		host(window, controller);
		const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
		const received: string[] = [];
		client.onHost(message => received.push(message.type === "textDelta" ? message.text : message.type));
		assert.ok(await client.subscribe("chat-1"));
		const viewer = controller.connections[0].viewer;

		// Drop one data frame on its way out of the window.
		const send = window.connection.send.bind(window.connection);
		let dropNext = true;
		window.connection.send = frame => {
			if (dropNext && frame.t === "msg" && (frame as RemoteEnvelope).seq > 0) {
				dropNext = false;
				return true;
			}
			return send(frame);
		};
		viewer.post({ type: "run", run: { running: true } });
		viewer.post({ type: "run", run: { running: false } });
		await until(() => received.length === 3, "both run messages after resume");
		assert.deepStrictEqual(received, ["init", "run", "run"]);

		// The phone reconnects under a new endpoint id and resumes on its own; frames sent meanwhile arrive.
		const before = phone.connection.state.kind === "online" ? phone.connection.state.endpointId : "";
		phone.connection.reconnectNow();
		viewer.post({ type: "textDelta", messageId: "m", kind: "text", text: "while away" });
		await until(() => phone.connection.online && phone.connection.state.kind === "online" && phone.connection.state.endpointId !== before, "phone back");
		await until(() => received.includes("while away"), "missed message");
		viewer.post({ type: "questionsResolved", id: "q" });
		await until(() => received.at(-1) === "questionsResolved", "the window follows the new endpoint");
	});

	test("a long chat crosses the relay compressed, and plain when a side cannot unpack it", async () => {
		const { window, phone, windowEndpoint } = await pair();
		const controller = new FakeController();
		controller.initExtra = "The build passed, the tests as well. ".repeat(20_000);
		host(window, controller);
		let sent = 0;
		const send = window.connection.send.bind(window.connection);
		window.connection.send = frame => {
			sent += JSON.stringify(frame).length;
			return send(frame);
		};
		const open = async (): Promise<unknown> => {
			const client = await RemoteChatClient.connect(phone.endpoint, windowEndpoint);
			let message: unknown;
			client.onHost(value => { message = value; });
			sent = 0;
			assert.ok(await client.subscribe("chat-1"));
			client.close();
			return message;
		};
		const packed = await open();
		const packedSize = sent;
		const scope = globalThis as { CompressionStream?: unknown };
		const original = scope.CompressionStream;
		let plain: unknown;
		try {
			// Neither side announces compression, as builds before 2.5.0.
			scope.CompressionStream = undefined;
			plain = await open();
		} finally {
			scope.CompressionStream = original;
		}
		assert.deepStrictEqual(packed, plain);
		assert.ok(sent > controller.initExtra.length && packedSize * 20 < sent, `${packedSize} of ${sent}`);
	});
});
