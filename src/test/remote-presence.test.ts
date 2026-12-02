import * as assert from "node:assert";
import { RemoteConnection, type RelayEvent } from "../remote/connection";
import { createDeviceKeys, openSealed, type DeviceKeys } from "../remote/crypto";
import { startDevRelay } from "../remote/dev-relay";
import { DeviceDirectory } from "../remote/devices";
import { PresencePublisher } from "../remote/presence";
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
			{ id: chatA, title: "Fix the build", state: "idle", updatedAt: 1 },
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

		const base = `${window.keys.identity.deviceId}/${projectKey}`;
		await publisher.flush();
		assert.strictEqual((JSON.parse(await blob(phone, "directory", base)) as PresenceDescriptor).machine, "laptop");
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
});
