import * as assert from "node:assert";
import type { RemoteChatConnection, RemoteChatViewer } from "../chat/chat-controller";
import type { HostMessage } from "../chat/shared/protocol";
import { ChannelEndpoint } from "../remote/channel";
import { ChatChannelHost } from "../remote/chat-host";
import { RemoteChatClient } from "../remote/chat-client";
import { parsePresenceDescriptor, RemoteAccountView, type RemoteChatView, type RemoteChatViewState } from "../remote/client-session";
import { RemoteConnection } from "../remote/connection";
import { createDeviceKeys, type DeviceKeys } from "../remote/crypto";
import { startDevRelay } from "../remote/dev-relay";
import { DeviceDirectory } from "../remote/devices";
import { PresencePublisher } from "../remote/presence";
import type { RemotePluginFile } from "../remote/chat-protocol";
import { REMOTE_FEATURES, remoteFeatures, type DeviceKind, type RemoteChatSummary, type RemotePluginOffer } from "../remote/protocol";

async function until(condition: () => boolean, what: string, ms = 8_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await new Promise<void>(resolve => setTimeout(resolve, 5));
	}
}

const CHAT = "11111111-1111-4111-8111-111111111111";

/** A window's chats: one shared chat; subscribe answers with an init that names the chat and a version. */
class FakeChats {
	readonly shared: RemoteChatSummary[] = [{ id: CHAT, title: "Fix the build", state: "idle", updatedAt: 1 }];
	readonly handled: unknown[] = [];
	readonly viewers: RemoteChatViewer[] = [];
	version = "v1";
	opened = 0;
	closed = 0;

	init(chatId: string): HostMessage {
		return { type: "init", session: { id: chatId }, version: this.version } as unknown as HostMessage;
	}

	connectRemote(viewer: RemoteChatViewer): RemoteChatConnection {
		this.viewers.push(viewer);
		this.opened++;
		const connection: RemoteChatConnection & { sessionId?: string } = {
			sessionId: undefined,
			subscribe: async chatId => {
				if (!this.shared.some(chat => chat.id === chatId)) {
					return false;
				}
				connection.sessionId = chatId;
				viewer.post(this.init(chatId));
				return true;
			},
			unsubscribe: async () => { connection.sessionId = undefined; },
			newChat: async () => {
				const id = "22222222-2222-4222-8222-222222222222";
				this.shared.push({ id, title: "New chat", state: "idle", updatedAt: 2 });
				return await connection.subscribe(id) ? id : undefined;
			},
			renameChat: async (chatId, title) => {
				const chat = this.shared.find(item => item.id === chatId);
				if (!chat) { return { reason: "This chat is not shared, or it was deleted." }; }
				chat.title = title.trim();
				return { title: chat.title };
			},
			deleteChat: async chatId => {
				const index = this.shared.findIndex(item => item.id === chatId);
				if (index < 0) { return { reason: "This chat is not shared, or it was deleted." }; }
				this.shared.splice(index, 1);
				return { deleted: true };
			},
			handle: async message => {
				this.handled.push(message);
				return true;
			},
			dispose: () => { this.closed++; },
		};
		return connection;
	}
}

interface Side {
	keys: DeviceKeys;
	connection: RemoteConnection;
	directory: DeviceDirectory;
	endpoint: ChannelEndpoint;
}

suite("Remote client session", () => {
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

	async function side(kind: DeviceKind, keys?: DeviceKeys): Promise<Side> {
		keys ??= await createDeviceKeys(kind);
		const connection = new RemoteConnection({
			url: relay!.url, keys, app: `${kind}/test`, retryDelaysMs: [30],
			credentials: { credential: async () => "oidc.alice", refresh: async () => undefined },
		});
		const directory = new DeviceDirectory(connection, keys);
		const endpoint = new ChannelEndpoint({ connection, keys, meta: { protocol: 1, app: `${kind}/test` }, trusts: identity => directory.trusts(identity), handshakeTimeoutMs: 1_000 });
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

	/** A window serving FakeChats with presence and snapshots, the way RemoteService wires it. */
	function serve(window: Side, chats: FakeChats, plugins?: { offers: RemotePluginOffer[]; files: Record<string, RemotePluginFile[]> }): PresencePublisher {
		const host = new ChatChannelHost({ endpoint: window.endpoint, controller: chats, mergeMs: 10, ...(plugins ? { plugin: async id => plugins.files[id] } : {}) });
		const presence = new PresencePublisher({
			connection: window.connection, directory: window.directory, keys: window.keys, presenceMs: 10, snapshotMs: 10,
			source: {
				projectKey: "project-1", project: () => "ai-agent-bridge", machine: () => "laptop", app: "vscode/test",
				chats: async () => chats.shared, acceptTasks: () => "off", taskModels: () => [],
				snapshot: async chatId => chats.init(chatId),
				...(plugins ? { plugins: () => plugins.offers } : {}),
			},
		});
		const subscription = window.connection.onState(state => {
			if (state.kind === "online") {
				presence.reset();
			}
		});
		cleanups.push(() => {
			subscription.dispose();
			presence.stop();
			host.dispose();
		});
		presence.changed();
		return presence;
	}

	async function pair(kind: DeviceKind = "mobile"): Promise<{ window: Side; phone: Side }> {
		const window = await side("vscode");
		const phone = await side(kind);
		await window.directory.endorse(phone.keys.identity);
		await until(() => phone.directory.current?.selfState === "trusted", "phone trusted");
		await phone.directory.endorse(window.keys.identity);
		await until(() => window.directory.trusts(phone.keys.identity) && phone.directory.trusts(window.keys.identity), "mutual trust");
		return { window, phone };
	}

	function account(phone: Side): RemoteAccountView {
		const view = new RemoteAccountView({ connection: phone.connection, directory: phone.directory, endpoint: phone.endpoint, keys: phone.keys });
		cleanups.push(() => view.dispose());
		return view;
	}

	function watch(view: RemoteChatView): { versions: string[]; states: RemoteChatViewState[] } {
		const seen = { versions: [] as string[], states: [] as RemoteChatViewState[] };
		view.onHost(message => {
			if (message.type === "init") {
				seen.versions.push((message as unknown as { version: string }).version);
			}
		});
		view.onState(state => seen.states.push(state));
		cleanups.push(() => view.close());
		return seen;
	}

	test("another VS Code window sees a shared plugin and gets its files; a phone gets none", async () => {
		const offer: RemotePluginOffer = { id: "meter", name: "Meter", version: "1.2.0", description: "Shows the speed.", scope: "all" };
		const files: RemotePluginFile[] = [{ path: "plugin.json", data: Buffer.from("{}").toString("base64") }, { path: "lib/a.mjs", data: Buffer.alloc(1_500_000, 7).toString("base64") }];
		const shared = { offers: [offer], files: { meter: files, evil: [{ path: "../evil.mjs", data: "AAAA" }] } };
		const { window, phone: other } = await pair("vscode");
		const presence = serve(window, new FakeChats(), shared);
		const view = account(other);
		await until(() => view.machines[0]?.projects[0]?.plugins.length === 1, "the offer");
		const project = view.machines[0].projects[0];
		assert.deepStrictEqual(project.plugins, [offer]);
		assert.deepStrictEqual(await view.fetchPlugin(project.ref, "meter"), files, "larger than one frame");
		await assert.rejects(view.fetchPlugin(project.ref, "other"), /no longer shared/);
		await assert.rejects(view.fetchPlugin(project.ref, "evil"), /cannot be used/, "a path that leaves the folder");

		const phone = await side("mobile");
		await window.directory.endorse(phone.keys.identity);
		await until(() => phone.directory.current?.selfState === "trusted", "phone trusted");
		await phone.directory.endorse(window.keys.identity);
		await until(() => window.directory.trusts(phone.keys.identity) && phone.directory.trusts(window.keys.identity), "mutual trust");
		// Sealed again for the new device, as RemoteService does when the trusted devices change.
		presence.reset();
		const onPhone = account(phone);
		await until(() => onPhone.project(project.ref)?.online === true, "the project on the phone");
		await assert.rejects(onPhone.fetchPlugin(project.ref, "meter"), /Only VS Code windows/);
	});

	test("a window's features come from its list, else from the release that brought them", () => {
		assert.deepStrictEqual(remoteFeatures("vscode/2.2.1"), []);
		assert.deepStrictEqual(remoteFeatures("vscode/2.2.2"), ["ping", "diagnostics", "task.files"]);
		assert.ok(remoteFeatures("vscode/2.2.3").includes("file.read") && !remoteFeatures("vscode/2.2.3").includes("chat.preview"));
		assert.deepStrictEqual(remoteFeatures("vscode/2.3.9"), REMOTE_FEATURES.filter(feature => feature !== "chat.images" && feature !== "chat.compact" && feature !== "chat.manage" && feature !== "plugins.share"));
		assert.deepStrictEqual(remoteFeatures("vscode/2.3.11"), REMOTE_FEATURES.filter(feature => feature !== "chat.manage" && feature !== "plugins.share"));
		assert.ok(!remoteFeatures("vscode/2.4.4").includes("plugins.share") && remoteFeatures("vscode/2.4.5").includes("plugins.share"));
		assert.ok(!remoteFeatures("vscode/2.4.0").includes("chat.manage"));
		assert.ok(remoteFeatures("vscode/2.4.1").includes("chat.manage"));
		assert.deepStrictEqual(remoteFeatures("vscode/test"), [...REMOTE_FEATURES], "a development build has everything");
		assert.deepStrictEqual(remoteFeatures("vscode/9.9.9", ["file.read", "something.new"]), ["file.read"], "a listed set wins; unknown features are ignored");
		const base = { projectKey: "p", project: "Project", machine: "m", app: "vscode/2.2.6", protocol: 1, acceptTasks: "allow", taskModels: [], chats: [] };
		assert.deepStrictEqual(parsePresenceDescriptor(JSON.stringify({ ...base, features: ["ping", 7, "x".repeat(41)] }))?.features, ["ping"]);
		assert.strictEqual(parsePresenceDescriptor(JSON.stringify(base))?.features, undefined);
	});

	test("descriptors are checked before they are shown", () => {
		assert.strictEqual(parsePresenceDescriptor("not json"), undefined);
		assert.strictEqual(parsePresenceDescriptor(JSON.stringify({ projectKey: "p" })), undefined);
		const parsed = parsePresenceDescriptor(JSON.stringify({
			projectKey: "p", project: "Project", machine: "m", app: "vscode/2.2.0", protocol: 1, acceptTasks: "ask", taskModels: [],
			chats: [{ id: "a", title: "ok", state: "idle", updatedAt: 1 }, { id: "b", title: "bad state", state: "hacked", updatedAt: 1 }, "junk"],
		}));
		assert.deepStrictEqual(parsed?.chats.map(chat => chat.id), ["a"]);
		assert.strictEqual(parsed?.about, undefined);
		const base = { projectKey: "p", project: "Project", machine: "m", app: "vscode/2.2.2", protocol: 1, acceptTasks: "allow", taskModels: [], chats: [] };
		assert.strictEqual(parsePresenceDescriptor(JSON.stringify({ ...base, about: " Agent bridge " }))?.about, "Agent bridge");
		assert.strictEqual(parsePresenceDescriptor(JSON.stringify({ ...base, about: "x".repeat(301) }))?.about, undefined, "too long is dropped");
		const chat = { id: "a", title: "ok", state: "idle", updatedAt: 1 };
		for (const task of [null, {}, { from: "" }, { from: 7 }, { from: "x".repeat(201) }]) {
			assert.deepStrictEqual(parsePresenceDescriptor(JSON.stringify({ ...base, chats: [{ ...chat, task }] }))?.chats, [chat]);
		}
		for (const from of ["Project", "x".repeat(200)]) {
			assert.deepStrictEqual(parsePresenceDescriptor(JSON.stringify({ ...base, chats: [{ ...chat, task: { from, extra: "ignored" } }] }))?.chats[0].task, { from });
		}
		for (const preview of [{ role: "system", text: "bad" }, { role: "user", text: "x".repeat(141) }, { role: "assistant", text: "two\nlines" }, null]) {
			const checked = parsePresenceDescriptor(JSON.stringify({ ...base, chats: [{ ...chat, preview }] }));
			assert.deepStrictEqual(checked?.chats, [chat], "a bad optional preview does not hide the chat");
		}
		const withPreview = parsePresenceDescriptor(JSON.stringify({ ...base, chats: [{ ...chat, preview: { role: "user", text: "hello", extra: "ignored" } }] }));
		assert.deepStrictEqual(withPreview?.chats[0].preview, { role: "user", text: "hello" });
		const emoji = "😀".repeat(140);
		assert.strictEqual(parsePresenceDescriptor(JSON.stringify({ ...base, chats: [{ ...chat, preview: { role: "assistant", text: emoji } }] }))?.chats[0].preview?.text, emoji);
	});

	test("a phone lists the machine's project online, opens a chat and sends commands", async () => {
		const { window, phone } = await pair();
		const chats = new FakeChats();
		serve(window, chats);
		const view = account(phone);
		await until(() => view.machines[0]?.projects[0]?.online === true, "online project");
		const machine = view.machines[0];
		assert.strictEqual(machine.deviceId, window.keys.identity.deviceId);
		const project = machine.projects[0];
		assert.strictEqual(project.ref, `${window.keys.identity.deviceId}/project-1`);
		assert.strictEqual(project.project, "ai-agent-bridge");
		assert.ok(project.compatible);
		assert.deepStrictEqual(project.chats.map(chat => chat.title), ["Fix the build"]);

		const chat = view.openChat(project.ref, CHAT);
		const seen = watch(chat);
		await until(() => chat.state === "online" && seen.versions.length === 1, "live chat");
		assert.ok(await chat.command({ type: "send", text: "from the phone" }));
		await until(() => chats.handled.length === 1, "command at the window");
		assert.deepStrictEqual(chats.handled, [{ type: "send", text: "from the phone" }]);

		const missing = view.openChat(project.ref, "33333333-3333-4333-8333-333333333333");
		watch(missing);
		await until(() => missing.state === "closed", "refused chat");
		assert.match(missing.reason ?? "", /not shared/);

		const created = view.newChat(project.ref);
		watch(created);
		await until(() => created.state === "online", "new chat");
		assert.strictEqual(created.chatId, "22222222-2222-4222-8222-222222222222");
	});

	test("management checks availability and compatibility, then closes each short-lived channel", async () => {
		const { window, phone } = await pair();
		const chats = new FakeChats();
		serve(window, chats);
		const view = account(phone);
		await until(() => view.machines[0]?.projects[0]?.online === true, "online project");
		const project = view.machines[0].projects[0];
		const override = (extra: Partial<typeof project>): RemoteAccountView => Object.create(view, { project: { value: () => ({ ...project, ...extra }) } });
		const offline = { ok: false, reason: "Its VS Code window is closed. Open the project there first." };
		const update = { ok: false, reason: "Update SubHarness in that window to 2.4.1 or later." };
		assert.deepStrictEqual(await view.deleteChat("unknown", CHAT), offline);
		assert.deepStrictEqual(await override({ online: false }).renameChat(project.ref, CHAT, "No"), offline);
		assert.deepStrictEqual(await override({ features: [] }).renameChat(project.ref, CHAT, "No"), update);
		assert.deepStrictEqual(await override({ compatible: false }).deleteChat(project.ref, CHAT), update);
		assert.strictEqual(chats.opened, 0);
		assert.deepStrictEqual(await view.renameChat(project.ref, CHAT, " New "), { ok: true, title: "New" });
		assert.deepStrictEqual(await view.deleteChat(project.ref, "missing"), { ok: false, reason: "This chat is not shared, or it was deleted." });
		assert.deepStrictEqual(await view.deleteChat(project.ref, CHAT), { ok: true });
		await until(() => chats.closed === chats.opened, "management channels closed");
		assert.strictEqual(chats.opened, 3);
	});

	test("management reports no answer and connection errors without leaking a client", async () => {
		const { window, phone } = await pair();
		serve(window, new FakeChats());
		const view = account(phone);
		await until(() => view.machines[0]?.projects[0]?.online === true, "online project");
		const ref = view.machines[0].projects[0].ref;
		const original = RemoteChatClient.connect;
		let closed = 0;
		let timeout = 0;
		try {
			RemoteChatClient.connect = async () => ({
				renameChat: async (_id: string, _title: string, ms: number) => { timeout = ms; return undefined; },
				close: () => { closed++; },
			} as unknown as RemoteChatClient);
			const noAnswer = { ok: false, reason: "The window did not answer. Try again." };
			assert.deepStrictEqual(await view.renameChat(ref, CHAT, "Name"), noAnswer);
			assert.strictEqual(timeout, 20_000);
			assert.strictEqual(closed, 1);
			RemoteChatClient.connect = async () => { throw new Error("connection failed"); };
			assert.deepStrictEqual(await view.deleteChat(ref, CHAT), noAnswer);
		} finally {
			RemoteChatClient.connect = original;
		}
	});

	test("the management deadline includes connecting, and a late connection is closed", async () => {
		const { window, phone } = await pair();
		serve(window, new FakeChats());
		const view = account(phone);
		await until(() => view.machines[0]?.projects[0]?.online === true, "online project");
		const ref = view.machines[0].projects[0].ref;
		const originalConnect = RemoteChatClient.connect;
		const originalTimer = globalThis.setTimeout;
		let finishConnect: (client: RemoteChatClient) => void = () => undefined;
		let closed = 0;
		try {
			RemoteChatClient.connect = () => new Promise(resolve => { finishConnect = resolve; });
			globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
				originalTimer(callback, ms === 20_000 ? 10 : ms, ...args)) as typeof setTimeout;
			assert.deepStrictEqual(await view.deleteChat(ref, CHAT), { ok: false, reason: "The window did not answer. Try again." });
			finishConnect({ close: () => { closed++; } } as unknown as RemoteChatClient);
			await Promise.resolve();
			assert.strictEqual(closed, 1);
		} finally {
			RemoteChatClient.connect = originalConnect;
			globalThis.setTimeout = originalTimer;
		}
	});

	test("a closed window leaves its snapshot read-only, and the chat goes live again when the window returns", async () => {
		const { window, phone } = await pair();
		const chats = new FakeChats();
		const presence = serve(window, chats);
		const view = account(phone);
		await until(() => view.machines[0]?.projects[0]?.online === true, "online project");
		await presence.flush();
		const ref = view.machines[0].projects[0].ref;

		window.connection.stop();
		await until(() => view.machines[0]?.projects[0]?.online === false, "project offline");
		assert.deepStrictEqual(view.machines[0].projects[0].chats.map(chat => chat.id), [CHAT], "the directory blob keeps the chats");

		const chat = view.openChat(ref, CHAT);
		const seen = watch(chat);
		await until(() => chat.state === "offline" && seen.versions.length === 1, "snapshot");
		assert.strictEqual(await chat.command({ type: "send", text: "lost" }), false);

		chats.version = "v2";
		window.connection.start();
		await until(() => chat.state === "online" && seen.versions.at(-1) === "v2", "live again", 15_000);
		assert.ok(await chat.command({ type: "stop" }));
		await until(() => chats.handled.length === 1, "command after return");
	});

	test("after the phone's own reconnect an open chat goes on without loading again and gets what it missed", async () => {
		const { window, phone } = await pair();
		const chats = new FakeChats();
		serve(window, chats);
		const view = account(phone);
		await until(() => view.machines[0]?.projects[0]?.online === true, "online project");
		const chat = view.openChat(view.machines[0].projects[0].ref, CHAT);
		const seen = watch(chat);
		const texts: string[] = [];
		chat.onHost(message => {
			if (message.type === "textDelta") {
				texts.push(message.text);
			}
		});
		await until(() => chat.state === "online", "live chat");
		seen.states.length = 0;
		phone.connection.stop();
		assert.deepStrictEqual(seen.states, ["connecting"], "the window is not taken for closed");
		assert.strictEqual(await chat.command({ type: "stop" }), false);
		chats.viewers[0].post({ type: "textDelta", messageId: "m", kind: "text", text: "meanwhile" });
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		phone.connection.start();
		await until(() => chat.state === "online", "live after reconnect");
		await until(() => texts.length === 1, "the missed text");
		assert.deepStrictEqual([texts, seen.versions, seen.states, chats.opened], [["meanwhile"], ["v1"], ["connecting", "online"], 1]);
		assert.ok(await chat.command({ type: "stop" }));
		await until(() => chats.handled.length === 1, "command after reconnect");
		await until(() => view.connected, "lists after reconnect");
		assert.strictEqual(chat.state, "online");
	});

	test("a chat whose channel the window dropped meanwhile is opened anew", async () => {
		const { window, phone } = await pair();
		const chats = new FakeChats();
		serve(window, chats);
		const view = account(phone);
		await until(() => view.machines[0]?.projects[0]?.online === true, "online project");
		const chat = view.openChat(view.machines[0].projects[0].ref, CHAT);
		const seen = watch(chat);
		await until(() => chat.state === "online", "live chat");
		phone.connection.stop();
		for (const channel of window.endpoint.open) {
			channel.finish("gone");
		}
		chats.version = "v2";
		phone.connection.start();
		await until(() => chat.state === "online" && seen.versions.at(-1) === "v2", "opened anew");
		assert.ok(!seen.states.includes("offline"));
	});

	test("each connect asks for the lists once, together, and keeps them on the device as ciphertext", async () => {
		const { window, phone } = await pair();
		const chats = new FakeChats();
		const presence = serve(window, chats);
		await presence.flush();
		let stored: string | undefined;
		const cache = { read: async () => stored, write: async (text: string | undefined) => { stored = text; } };
		const open = (): { view: RemoteAccountView; directory: DeviceDirectory; connection: RemoteConnection; asked: string[] } => {
			const connection = new RemoteConnection({
				url: relay!.url, keys: phone.keys, app: "mobile/test", retryDelaysMs: [30],
				credentials: { credential: async () => "oidc.alice", refresh: async () => undefined },
			});
			const directory = new DeviceDirectory(connection, phone.keys);
			const endpoint = new ChannelEndpoint({ connection, keys: phone.keys, meta: { protocol: 1, app: "mobile/test" }, trusts: identity => directory.trusts(identity) });
			const asked: string[] = [];
			const request = connection.request.bind(connection);
			connection.request = (frame, timeoutMs) => {
				asked.push(frame.t);
				return request(frame, timeoutMs);
			};
			const view = new RemoteAccountView({ connection, directory, endpoint, keys: phone.keys, cache });
			cleanups.push(() => {
				view.dispose();
				endpoint.dispose();
				directory.dispose();
				connection.dispose();
			});
			return { view, directory, connection, asked };
		};
		phone.connection.stop();

		const first = open();
		await first.view.restore();
		assert.deepStrictEqual(first.view.machines, [], "nothing kept yet");
		first.connection.start();
		await until(() => first.connection.online, "online");
		await first.view.settle();
		assert.strictEqual(first.view.project(`${window.keys.identity.deviceId}/project-1`)?.online, true);
		await until(() => stored !== undefined, "lists kept");
		assert.deepStrictEqual(first.asked, ["device.list", "presence.list", "blob.list", "blob.get"]);
		assert.ok(!stored!.includes("Fix the build") && !stored!.includes("ai-agent-bridge"), "titles and names are not readable");
		first.connection.stop();

		const second = open();
		await second.view.restore();
		const project = second.view.machines[0].projects[0];
		assert.deepStrictEqual([project.project, project.online, project.wasOnline, project.chats[0].title], ["ai-agent-bridge", false, true, "Fix the build"]);
		assert.strictEqual(second.directory.current?.selfState, "trusted");
		assert.ok(!second.directory.trusts(window.keys.identity), "a kept list shows content but lets nobody in");
		const chat = second.view.openChat(project.ref, CHAT);
		const seen = watch(chat);
		assert.strictEqual(chat.state, "connecting", "a chat opens before the connection is up");
		second.connection.start();
		await until(() => chat.state === "online", "live chat");
		assert.deepStrictEqual(seen.states, ["online"]);
		assert.ok(second.directory.trusts(window.keys.identity));
		await until(() => second.view.ready, "lists");
		assert.deepStrictEqual(second.asked, ["device.list", "presence.list", "blob.list"], "an unchanged copy is not loaded again");
		assert.deepStrictEqual([second.view.project(project.ref)?.online, second.view.project(project.ref)?.wasOnline], [true, undefined], "the relay's answer replaces what was kept");

		// Revoked: nothing of the account stays on the device.
		await window.directory.revoke(phone.keys.identity.deviceId);
		await until(() => second.connection.state.kind === "stopped", "revoked");
		assert.strictEqual(stored, undefined);
		stored = "{\"v\":1,\"devices\":\"junk\",\"copies\":[]}";
		const third = open();
		await third.view.restore();
		assert.deepStrictEqual(third.view.machines, []);
	});

	test("an online project lists although the relay refuses directory blobs", async () => {
		await relay!.close();
		relay = await startDevRelay({ unavailable: { blobs: true } });
		const { window, phone } = await pair();
		serve(window, new FakeChats());
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		const view = new RemoteAccountView({
			connection: phone.connection, directory: phone.directory, endpoint: phone.endpoint, keys: phone.keys,
			log: (event, data) => logs.push({ event, data }),
		});
		cleanups.push(() => view.dispose());

		await until(() => view.machines[0]?.projects[0]?.online === true, "online project without blobs");
		assert.strictEqual(view.machines[0].projects[0].project, "ai-agent-bridge");
		const unavailable = logs.filter(entry => entry.event === "remote.client.directory_unavailable");
		assert.ok(unavailable.length >= 1, "the refused directory load is logged");
		// The log names only the code: the message repeats on every presence change.
		assert.deepStrictEqual(unavailable[0].data, { code: "forbidden" });
	});
});
