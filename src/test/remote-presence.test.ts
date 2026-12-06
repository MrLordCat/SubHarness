import * as assert from "node:assert";
import { RemoteConnection, RemoteRequestError, type RelayEvent } from "../remote/connection";
import { createDeviceKeys, openSealed, seal, type DeviceKeys } from "../remote/crypto";
import { startDevRelay } from "../remote/dev-relay";
import { DeviceDirectory } from "../remote/devices";
import { getBlob, getBlobPatiently, PresencePublisher, putBlob, shortenSnapshot } from "../remote/presence";
import { shortenChat } from "../remote/shorten-chat";
import type { DeviceKind, PresenceDescriptor, RemoteChatSummary, SealedBlob } from "../remote/protocol";

async function until(condition: () => boolean, what: string, ms = 5_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await new Promise<void>(resolve => setTimeout(resolve, 5));
	}
}

interface Side {
	keys: DeviceKeys;
	connection: RemoteConnection;
	directory: DeviceDirectory;
	events: RelayEvent[];
}

suite("Remote presence and snapshots", () => {
	let relay: Awaited<ReturnType<typeof startDevRelay>> | undefined;
	const sides: Side[] = [];
	const publishers: PresencePublisher[] = [];

	setup(async () => {
		relay = await startDevRelay();
	});

	teardown(async () => {
		for (const publisher of publishers.splice(0)) {
			publisher.stop();
		}
		for (const side of sides.splice(0)) {
			side.directory.dispose();
			side.connection.dispose();
		}
		await relay?.close();
		relay = undefined;
	});

	async function side(kind: DeviceKind): Promise<Side> {
		const keys = await createDeviceKeys(kind);
		const connection = new RemoteConnection({
			url: relay!.url, keys, app: `${kind}/test`,
			credentials: { credential: async () => "oidc.alice", refresh: async () => undefined },
		});
		const directory = new DeviceDirectory(connection, keys);
		const events: RelayEvent[] = [];
		connection.onEvent(event => events.push(event));
		const created = { keys, connection, directory, events };
		sides.push(created);
		connection.start();
		await until(() => connection.online, "online");
		await directory.bootstrap();
		return created;
	}

	test("model changes republish presence without scheduling snapshots", async () => {
		const window = await side("vscode");
		const phone = await side("mobile");
		await window.directory.endorse(phone.keys.identity);
		await until(() => phone.directory.current?.selfState === "trusted", "phone trusted");
		await phone.directory.endorse(window.keys.identity);
		await until(() => window.directory.trusts(phone.keys.identity) && phone.directory.trusts(window.keys.identity), "mutual trust");
		let models: PresenceDescriptor["taskModels"] = [];
		let snapshots = 0;
		const publisher = new PresencePublisher({
			connection: window.connection, directory: window.directory, keys: window.keys, presenceMs: 10, snapshotMs: 20,
			source: {
				projectKey: "project-1", project: () => "project", machine: () => "machine", app: "vscode/test",
				chats: async () => [{ id: "11111111-1111-4111-8111-111111111111", title: "Chat", state: "idle", updatedAt: 1 }],
				acceptTasks: () => "allow", taskModels: () => models,
				snapshot: async () => { snapshots++; return {}; },
			},
		});
		publishers.push(publisher);
		await publisher.flush();
		await until(() => phone.events.some(event => event.t === "presence.changed" && event.endpoint.descriptor), "initial presence");
		const seen = phone.events.filter(event => event.t === "presence.changed").length;
		const before = snapshots;
		models = [{ id: "model", label: "Model", useWhen: "tasks" }];
		publisher.modelsChanged();
		await until(() => phone.events.filter(event => event.t === "presence.changed").length > seen, "updated presence");
		const event = phone.events.filter(event => event.t === "presence.changed").at(-1);
		assert.ok(event && event.t === "presence.changed" && event.endpoint.descriptor);
		const descriptor = JSON.parse((await openSealed(phone.keys, event.endpoint.descriptor, window.keys.identity, { kind: "presence", key: "" })).text) as PresenceDescriptor;
		assert.deepStrictEqual(descriptor.taskModels, models);
		await new Promise<void>(resolve => setTimeout(resolve, 100));
		assert.strictEqual(snapshots, before);
	});

	test("a descriptor over the relay's limit goes live without previews, and the directory keeps them", async () => {
		const window = await side("vscode");
		const phone = await side("mobile");
		await window.directory.endorse(phone.keys.identity);
		await until(() => phone.directory.current?.selfState === "trusted", "phone trusted");
		await phone.directory.endorse(window.keys.identity);
		await until(() => window.directory.trusts(phone.keys.identity) && phone.directory.trusts(window.keys.identity), "mutual trust");
		const chats: RemoteChatSummary[] = Array.from({ length: 12 }, (_, index) => ({
			id: `${index}`.padStart(8, "0") + "-1111-4111-8111-111111111111", title: `Chat ${index}`, state: "idle", updatedAt: index,
			preview: { role: "assistant", text: "x".repeat(140) },
		}));
		const logs: string[] = [];
		const publisher = new PresencePublisher({
			connection: window.connection, directory: window.directory, keys: window.keys, presenceMs: 10, snapshotMs: 10_000, presenceBytes: 3_000,
			log: event => logs.push(event),
			source: {
				projectKey: "project-1", project: () => "project", machine: () => "machine", app: "vscode/test",
				chats: async () => chats, acceptTasks: () => "off", taskModels: () => [], snapshot: async () => undefined,
			},
		});
		publishers.push(publisher);
		await publisher.flush();
		await until(() => phone.events.some(event => event.t === "presence.changed" && event.endpoint.descriptor), "presence");
		const event = phone.events.filter(item => item.t === "presence.changed").at(-1);
		assert.ok(event && event.t === "presence.changed" && event.endpoint.descriptor);
		const live = JSON.parse((await openSealed(phone.keys, event.endpoint.descriptor, window.keys.identity, { kind: "presence", key: "" })).text) as PresenceDescriptor;
		assert.strictEqual(live.chats.length, 12);
		assert.ok(live.chats.every(chat => chat.preview === undefined), "previews dropped from the live descriptor");
		assert.ok(logs.includes("remote.presence.previews_dropped"));
		const offline = JSON.parse(await blob(phone, "directory", `${window.keys.identity.deviceId}/project-1`)) as PresenceDescriptor;
		assert.deepStrictEqual(offline.chats[0].preview, { role: "assistant", text: "x".repeat(140) }, "the directory copy keeps them");
	});

	async function blob(reader: Side, kind: "directory" | "chat", key: string): Promise<string> {
		const frame = await reader.connection.request({ t: "blob.get", kind, key });
		assert.ok(frame.t === "blob");
		const sealed = JSON.parse(frame.data) as SealedBlob;
		const writer = reader.directory.trustedIdentities().find(identity => key.startsWith(identity.deviceId));
		assert.ok(writer, "the writer is trusted");
		return (await openSealed(reader.keys, sealed, writer, { kind, key })).text;
	}

	test("presence, the directory and shared chats reach linked devices sealed, and an unshared chat's blob goes", async () => {
		const window = await side("vscode");
		const phone = await side("mobile");
		await window.directory.endorse(phone.keys.identity);
		await until(() => phone.directory.current?.selfState === "trusted", "phone trusted");
		await phone.directory.endorse(window.keys.identity);
		await until(() => window.directory.trusts(phone.keys.identity) && phone.directory.trusts(window.keys.identity), "mutual trust");

		const chatA = "11111111-1111-4111-8111-111111111111";
		const chatB = "22222222-2222-4222-8222-222222222222";
		let shared: RemoteChatSummary[] = [
			{ id: chatA, title: "Fix the build", state: "idle", updatedAt: 1, preview: { role: "assistant", text: "Build fixed" } },
			{ id: chatB, title: "Plan", state: "idle", updatedAt: 2 },
		];
		const projectKey = "project-1";
		const publisher = new PresencePublisher({
			connection: window.connection, directory: window.directory, keys: window.keys, presenceMs: 10, snapshotMs: 10,
			source: {
				projectKey, project: () => "ai-agent-bridge", machine: () => "laptop", app: "vscode/test",
				chats: async () => shared, acceptTasks: () => "off", taskModels: () => [],
				snapshot: async chatId => shared.some(chat => chat.id === chatId) ? { type: "init", session: { id: chatId } } : undefined,
			},
		});
		publishers.push(publisher);
		publisher.changed();

		await until(() => phone.events.some(event => event.t === "presence.changed" && event.endpoint.descriptor !== undefined), "presence at the phone");
		const changed = phone.events.find(event => event.t === "presence.changed" && event.endpoint.descriptor !== undefined);
		assert.ok(changed && changed.t === "presence.changed" && changed.endpoint.descriptor);
		const descriptor = JSON.parse((await openSealed(phone.keys, changed.endpoint.descriptor, window.keys.identity, { kind: "presence", key: "" })).text) as PresenceDescriptor;
		assert.strictEqual(descriptor.project, "ai-agent-bridge");
		assert.deepStrictEqual(descriptor.chats.map(chat => chat.title), ["Fix the build", "Plan"]);
		assert.deepStrictEqual(descriptor.chats[0].preview, { role: "assistant", text: "Build fixed" });

		const base = `${window.keys.identity.deviceId}/${projectKey}`;
		await publisher.flush();
		const offline = JSON.parse(await blob(phone, "directory", base)) as PresenceDescriptor;
		assert.strictEqual(offline.machine, "laptop");
		assert.deepStrictEqual(offline.chats[0].preview, { role: "assistant", text: "Build fixed" });
		assert.deepStrictEqual(JSON.parse(await blob(phone, "chat", `${base}/${chatA}`)), { type: "init", session: { id: chatA } });

		// Chat B stops being shared: its snapshot is deleted.
		shared = shared.filter(chat => chat.id !== chatB);
		publisher.changed();
		await publisher.flush();
		const listed = await phone.connection.request({ t: "blob.list", kind: "chat", prefix: `${base}/` });
		assert.ok(listed.t === "blobs");
		assert.deepStrictEqual(listed.items.map(item => item.key), [`${base}/${chatA}`]);

		// Leaving presence keeps the blobs for the offline view.
		publisher.stop();
		const directory = await phone.connection.request({ t: "blob.list", kind: "directory", prefix: `${window.keys.identity.deviceId}/` });
		assert.ok(directory.t === "blobs" && directory.items.length === 1);
	});

	test("a relay without blobs keeps presence live and is asked for blobs again only after reset()", async () => {
		await relay!.close();
		relay = await startDevRelay({ unavailable: { blobs: true } });
		const window = await side("vscode");
		const phone = await side("mobile");
		await window.directory.endorse(phone.keys.identity);
		await until(() => phone.directory.current?.selfState === "trusted", "phone trusted");
		await phone.directory.endorse(window.keys.identity);
		await until(() => window.directory.trusts(phone.keys.identity) && phone.directory.trusts(window.keys.identity), "mutual trust");

		const requests: string[] = [];
		const request = window.connection.request.bind(window.connection);
		window.connection.request = (frame, timeoutMs) => {
			requests.push(frame.t);
			return request(frame, timeoutMs);
		};
		const sent: string[] = [];
		const send = window.connection.send.bind(window.connection);
		window.connection.send = frame => {
			sent.push(frame.t);
			return send(frame);
		};
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		const chatId = "11111111-1111-4111-8111-111111111111";
		let chats: RemoteChatSummary[] = [{ id: chatId, title: "Fix the build", state: "idle", updatedAt: 1 }];
		const publisher = new PresencePublisher({
			connection: window.connection, directory: window.directory, keys: window.keys, presenceMs: 10, snapshotMs: 10,
			log: (event, data) => logs.push({ event, data }),
			source: {
				projectKey: "project-1", project: () => "ai-agent-bridge", machine: () => "laptop", app: "vscode/test",
				chats: async () => chats, acceptTasks: () => "off", taskModels: () => [],
				snapshot: async id => ({ type: "init", session: { id } }),
			},
		});
		publishers.push(publisher);
		publisher.changed();

		await until(() => logs.some(entry => entry.event === "remote.blobs.unavailable"), "blobs marked unavailable");
		await until(() => phone.events.some(event => event.t === "presence.changed" && event.endpoint.descriptor !== undefined), "presence at the phone");
		assert.strictEqual(logs.filter(entry => entry.event === "remote.blobs.unavailable").length, 1);

		// A change still reaches the phone, and no blob request goes out on this connection.
		const seen = phone.events.filter(event => event.t === "presence.changed").length;
		chats = chats.map(chat => ({ ...chat, title: "Renamed", updatedAt: 2 }));
		requests.length = 0;
		sent.length = 0;
		publisher.changed();
		await until(() => phone.events.filter(event => event.t === "presence.changed").length > seen, "presence again");
		await new Promise<void>(resolve => setTimeout(resolve, 100));
		assert.ok(sent.includes("presence.set"));
		assert.deepStrictEqual(requests.filter(type => type.startsWith("blob.")), []);

		// reset() runs after every reconnect: the relay is asked about blobs once more.
		requests.length = 0;
		publisher.reset();
		await until(() => requests.some(type => type.startsWith("blob.")), "blob work after reset");
		await until(() => logs.filter(entry => entry.event === "remote.blobs.unavailable").length === 2, "the second refusal is logged");
	});

	/** A window publishing `chats`; `fail` may answer a blob request with an error instead of the relay. */
	async function failingWindow(chats: () => RemoteChatSummary[], fail: (frame: { t: string; kind?: string }) => Error | undefined) {
		const window = await side("vscode");
		const puts: string[] = [];
		const request = window.connection.request.bind(window.connection);
		window.connection.request = (frame, timeoutMs) => {
			if (frame.t === "blob.put") {
				puts.push(frame.kind);
			}
			const error = fail(frame as { t: string; kind?: string });
			return error ? Promise.reject(error) : request(frame, timeoutMs);
		};
		const problems: Array<string | undefined> = [];
		const logs: string[] = [];
		const publisher = new PresencePublisher({
			connection: window.connection, directory: window.directory, keys: window.keys, presenceMs: 10, snapshotMs: 10, retryMs: 30,
			log: event => logs.push(event),
			onStorage: problem => problems.push(problem),
			source: {
				projectKey: "project-1", project: () => "ai-agent-bridge", machine: () => "laptop", app: "vscode/test",
				chats: async () => chats(), acceptTasks: () => "off", taskModels: () => [],
				snapshot: async id => ({ type: "init", session: { id } }),
			},
		});
		publishers.push(publisher);
		const listed = async (kind: "directory" | "chat"): Promise<string[]> => {
			const frame = await request({ t: "blob.list", kind, prefix: `${window.keys.identity.deviceId}/` });
			return frame.t === "blobs" ? frame.items.map(item => item.key) : [];
		};
		return { window, publisher, puts, problems, logs, listed };
	}

	test("a full account stops the uploads until reset() and reports why once", async () => {
		let chats: RemoteChatSummary[] = [
			{ id: "11111111-1111-4111-8111-111111111111", title: "Fix the build", state: "idle", updatedAt: 1 },
			{ id: "22222222-2222-4222-8222-222222222222", title: "Plan", state: "idle", updatedAt: 2 },
		];
		let full = true;
		const { publisher, puts, problems } = await failingWindow(() => chats, frame =>
			full && frame.t === "blob.put" && frame.kind === "chat" ? new RemoteRequestError("too_large", "Remote storage of this account is full.") : undefined);

		publisher.changed();
		await until(() => problems.length === 1, "the storage problem");
		await publisher.flush();
		assert.deepStrictEqual(problems, ["Remote storage of this account is full."]);
		assert.strictEqual(publisher.storageProblem, "Remote storage of this account is full.");
		assert.strictEqual(puts.filter(kind => kind === "chat").length, 1, "the second chat is not uploaded into a full account");

		chats = chats.map(chat => ({ ...chat, updatedAt: chat.updatedAt + 10 }));
		publisher.changed();
		await new Promise<void>(resolve => setTimeout(resolve, 60));
		await publisher.flush();
		assert.strictEqual(puts.filter(kind => kind === "chat").length, 1, "no uploads until reset()");

		full = false;
		publisher.reset();
		await publisher.flush();
		assert.deepStrictEqual(problems, ["Remote storage of this account is full.", undefined]);
		assert.strictEqual(puts.filter(kind => kind === "chat").length, 3, "both chats after reset()");
	});

	test("a chat over the blob limit is reported and the other chats are still saved", async () => {
		const big = "11111111-1111-4111-8111-111111111111";
		const chats: RemoteChatSummary[] = [
			{ id: big, title: "Huge", state: "idle", updatedAt: 1 },
			{ id: "22222222-2222-4222-8222-222222222222", title: "Plan", state: "idle", updatedAt: 2 },
		];
		const { publisher, problems, listed } = await failingWindow(() => chats, frame =>
			frame.t === "blob.put" && (frame as { key?: string }).key?.endsWith(big) ? new RemoteRequestError("too_large", "Blob over 16 MiB.") : undefined);

		publisher.changed();
		await until(() => problems.length === 1, "the storage problem");
		await publisher.flush();
		assert.deepStrictEqual(problems, ["Blob over 16 MiB."]);
		assert.deepStrictEqual((await listed("chat")).map(key => key.split("/")[2]), ["22222222-2222-4222-8222-222222222222"]);
	});

	test("a chat too large for a blob is stored with its newest turns and a notice", async () => {
		const window = await side("vscode");
		const phone = await side("mobile");
		await window.directory.endorse(phone.keys.identity);
		await until(() => phone.directory.current?.selfState === "trusted", "phone trusted");
		await phone.directory.endorse(window.keys.identity);
		await until(() => window.directory.trusts(phone.keys.identity) && phone.directory.trusts(window.keys.identity), "mutual trust");
		const chatId = "11111111-1111-4111-8111-111111111111";
		const messages = Array.from({ length: 60 }, (_, index) => ({
			id: `m${index}`, role: index % 2 === 0 ? "user" : "assistant", turn: Math.floor(index / 2) + 1, createdAt: index,
			parts: [{ kind: "text", text: `${index} `.padEnd(1_000, "x") }],
		}));
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		const problems: Array<string | undefined> = [];
		const publisher = new PresencePublisher({
			connection: window.connection, directory: window.directory, keys: window.keys, presenceMs: 10, snapshotMs: 10, blobBytes: 40_000,
			log: (event, data) => logs.push({ event, data }),
			onStorage: problem => problems.push(problem),
			source: {
				projectKey: "project-1", project: () => "ai-agent-bridge", machine: () => "laptop", app: "vscode/test",
				chats: async () => [{ id: chatId, title: "Long", state: "idle", updatedAt: 1 }], acceptTasks: () => "off", taskModels: () => [],
				snapshot: async id => ({ type: "init", session: { id, messageCount: messages.length }, messages }),
			},
		});
		publishers.push(publisher);
		publisher.changed();
		await until(() => logs.some(entry => entry.event === "remote.snapshots.shortened"), "the shortened copy");
		await publisher.flush();

		const stored = JSON.parse(await blob(phone, "chat", `${window.keys.identity.deviceId}/project-1/${chatId}`)) as { messages: Array<{ id: string; role: string; parts: Array<{ kind: string; text: string }> }> };
		const [notice, ...kept] = stored.messages;
		assert.strictEqual(notice.parts[0].kind, "notice");
		assert.match(notice.parts[0].text, new RegExp(`newest ${kept.length} of 60 messages`));
		assert.ok(kept.length > 2 && kept.length < 60, String(kept.length));
		assert.strictEqual(kept[0].role, "user", "the copy starts with a whole turn");
		assert.strictEqual(kept.at(-1)?.id, "m59");
		assert.deepStrictEqual(problems, [], "a shortened copy is no storage problem");
	});

	test("shortenChat leaves a chat that fits, and keeps the last turn when asked to even if it is too large", () => {
		const message = (id: string, role: string, text: string) => ({ id, role, turn: 1, createdAt: 0, parts: [{ kind: "text", text }] });
		const init = { type: "init", messages: [message("u1", "user", "a"), message("a1", "assistant", "b"), message("u2", "user", "c"), message("a2", "assistant", "x".repeat(5_000))] };
		const wording = { id: "n", text: (kept: number, total: number) => `${kept}/${total}` };
		assert.strictEqual(shortenChat(init, 100_000, wording), undefined, "nothing left out");
		assert.strictEqual(shortenChat(init, 2_000, wording), undefined, "the last turn alone is too large");
		const kept = shortenChat(init, 2_000, { ...wording, keepLastTurn: true });
		assert.deepStrictEqual((kept?.snapshot as { messages: Array<{ id: string }> }).messages.map(item => item.id), ["n", "u2", "a2"]);
		assert.deepStrictEqual([kept?.kept, kept?.total], [2, 4]);
	});

	test("shortenSnapshot gives up when not even the last turn fits", () => {
		const snapshot = { type: "init", messages: [{ id: "u", role: "user", parts: [{ kind: "text", text: "x".repeat(5_000) }] }] };
		assert.strictEqual(shortenSnapshot(snapshot, 2_000), undefined);
		assert.strictEqual(shortenSnapshot({ type: "other" }, 2_000), undefined);
		assert.strictEqual(shortenSnapshot(snapshot, 20_000), undefined, "a chat that fits is left as it is");
	});

	test("a blob of several parts goes up under one rid and comes back whole", async () => {
		const window = await side("vscode");
		const key = `${window.keys.identity.deviceId}/project-1/11111111-1111-4111-8111-111111111111`;
		const text = JSON.stringify({ type: "init", filler: "x".repeat(2_200_000) });
		const sealed = await seal(window.keys, { kind: "chat", key }, text, []);
		assert.ok(JSON.stringify(sealed).length > 2 * 900_000, "three parts or more");
		const sent: number[] = [];
		const send = window.connection.send.bind(window.connection);
		window.connection.send = frame => {
			if (frame.t === "blob.put") {
				sent.push(frame.part);
			}
			return send(frame);
		};
		await putBlob(window.connection, "chat", key, sealed);
		const parts = Math.ceil(JSON.stringify(sealed).length / 900_000);
		assert.deepStrictEqual(sent, Array.from({ length: parts }, (_, part) => part));
		const stored = JSON.parse(await getBlob(window.connection, "chat", key)) as SealedBlob;
		assert.strictEqual((await openSealed(window.keys, stored, window.keys.identity, { kind: "chat", key })).text, text);
	});

	test("a refusal of the first part settles a multi-part upload at once", async () => {
		const window = await side("vscode");
		const key = "33333333-3333-4333-8333-333333333333/project-1/22222222-2222-4222-8222-222222222222";
		const sealed = await seal(window.keys, { kind: "chat", key }, "y".repeat(2_000_000), []);
		const started = Date.now();
		await assert.rejects(putBlob(window.connection, "chat", key, sealed), (error: unknown) => error instanceof RemoteRequestError && error.code === "forbidden");
		assert.ok(Date.now() - started < 5_000, "answered, not timed out");
	});

	test("rate_limited uploads are tried again after a pause, the directory too", async () => {
		const chats: RemoteChatSummary[] = [{ id: "11111111-1111-4111-8111-111111111111", title: "Fix the build", state: "idle", updatedAt: 1 }];
		const refused = new Set<string>();
		const { publisher, problems, logs, listed } = await failingWindow(() => chats, frame => {
			if (frame.t !== "blob.put" || !frame.kind || refused.has(frame.kind)) {
				return undefined;
			}
			refused.add(frame.kind);
			return new RemoteRequestError("rate_limited", "Too many uploads at once.");
		});

		publisher.changed();
		await until(() => logs.filter(event => event === "remote.blobs.rate_limited").length === 2, "both uploads limited");
		// Polled slowly: the relay closes a connection that sends too many frames.
		const deadline = Date.now() + 5_000;
		while ((await listed("directory")).length !== 1 || (await listed("chat")).length !== 1) {
			assert.ok(Date.now() < deadline, "both blobs after the pause");
			await new Promise<void>(resolve => setTimeout(resolve, 50));
		}
		assert.deepStrictEqual(problems, [], "a pause is not a storage problem");
	});

	test("getBlobPatiently asks again after rate_limited", async () => {
		const window = await side("vscode");
		const publisher = new PresencePublisher({
			connection: window.connection, directory: window.directory, keys: window.keys, presenceMs: 10, snapshotMs: 10,
			source: {
				projectKey: "project-1", project: () => "ai-agent-bridge", machine: () => "laptop", app: "vscode/test",
				chats: async () => [], acceptTasks: () => "off", taskModels: () => [], snapshot: async () => undefined,
			},
		});
		publishers.push(publisher);
		await publisher.flush();
		const key = `${window.keys.identity.deviceId}/project-1`;
		let gets = 0;
		const request = window.connection.request.bind(window.connection);
		window.connection.request = (frame, timeoutMs) => {
			if (frame.t === "blob.get" && ++gets === 1) {
				return Promise.reject(new RemoteRequestError("rate_limited", "Too many downloads waiting."));
			}
			return request(frame, timeoutMs);
		};
		const text = await getBlobPatiently(window.connection, "directory", key, [10]);
		assert.strictEqual(gets, 2);
		assert.ok(text.length > 0, "the sealed directory arrives");
		await assert.rejects(getBlobPatiently(window.connection, "directory", `${window.keys.identity.deviceId}/project-2`, [10]), (error: unknown) => error instanceof RemoteRequestError && error.code === "not_found");
		assert.strictEqual(gets, 3, "other failures are not asked again");
	});
});
