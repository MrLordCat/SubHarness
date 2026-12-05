import * as assert from "node:assert";
import { createDeviceKeys, endorseDevice, revokeDevice, seal, signHello, type DeviceKeys } from "../remote/crypto";
import { DevRelay, startDevRelay } from "../remote/dev-relay";
import {
	parseRelayFrame, REMOTE_CLOSE_REASON, REMOTE_LIMITS, REMOTE_MIN_PROTOCOL_VERSION, REMOTE_PROTOCOL_VERSION, REMOTE_SUBPROTOCOL, type RelayFrame,
} from "../remote/protocol";

type FrameOf<T extends RelayFrame["t"]> = Extract<RelayFrame, { t: T }>;

/** One connection to an in-process DevRelay; every frame the relay sends must pass parseRelayFrame. */
class Client {
	readonly frames: RelayFrame[] = [];
	closed?: { code: number; reason: string };
	private readonly handlers: { message(text: string): void; closed(): void };
	private readonly waiters = new Set<() => void>();
	private wake(): void {
		for (const waiter of [...this.waiters]) { waiter(); }
	}

	constructor(relay: DevRelay, readonly keys: DeviceKeys, protocols: string[] = [REMOTE_SUBPROTOCOL, "oidc.alice"]) {
		this.handlers = relay.connect({
			send: text => {
				const frame = parseRelayFrame(text);
				assert.ok(frame, `The relay sent a frame outside the contract: ${text.slice(0, 300)}`);
				this.frames.push(frame);
				this.wake();
			},
			close: (code, reason) => {
				this.closed = { code, reason };
				this.wake();
			},
		}, protocols);
	}

	send(frame: object): void {
		this.handlers.message(JSON.stringify(frame));
	}

	disconnect(): void {
		this.handlers.closed();
	}

	/** Takes the first frame of this type (and matching the check) that arrived or arrives within 2 s. */
	next<T extends RelayFrame["t"]>(type: T, check: (frame: FrameOf<T>) => boolean = () => true): Promise<FrameOf<T>> {
		return this.take(frame => frame.t === type && check(frame as FrameOf<T>), type) as Promise<FrameOf<T>>;
	}

	private async take(match: (frame: RelayFrame) => boolean, what: string): Promise<RelayFrame> {
		const deadline = Date.now() + 2_000;
		for (;;) {
			const index = this.frames.findIndex(match);
			if (index >= 0) { return this.frames.splice(index, 1)[0]; }
			const remaining = deadline - Date.now();
			if (remaining <= 0) { throw new Error(`No ${what} frame; got ${JSON.stringify(this.frames.map(frame => frame.t))}${this.closed ? `, closed ${this.closed.code}` : ""}`); }
			await new Promise<void>(resolve => {
				const waiter = () => { clearTimeout(timer); this.waiters.delete(waiter); resolve(); };
				const timer = setTimeout(waiter, remaining);
				this.waiters.add(waiter);
			});
		}
	}

	async waitClosed(): Promise<{ code: number; reason: string }> {
		const deadline = Date.now() + 2_000;
		while (!this.closed && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 5)); }
		assert.ok(this.closed, "The relay did not close the connection.");
		return this.closed;
	}

	/** Sends a request and returns its ok, or throws the relay's error. */
	async request(frame: Record<string, unknown> & { t: string; rid?: string }): Promise<void> {
		const rid = frame.rid ?? globalThis.crypto.randomUUID();
		this.send({ ...frame, rid });
		const reply = await this.take(candidate => (candidate.t === "ok" || candidate.t === "error") && candidate.rid === rid, `reply to ${frame.t}`);
		if (reply.t === "error") { throw new Error(`${reply.code}: ${reply.message}`); }
	}

	/** The ok or error the relay sent for a request id; unlike request() an error is returned, not thrown. */
	async reply(rid: string): Promise<FrameOf<"ok"> | FrameOf<"error">> {
		return await this.take(candidate => (candidate.t === "ok" || candidate.t === "error") && candidate.rid === rid, `reply to ${rid}`) as FrameOf<"ok"> | FrameOf<"error">;
	}
}

async function hello(relay: DevRelay, keys: DeviceKeys, protocols?: string[], protocol = 1): Promise<{ client: Client; welcome: FrameOf<"welcome"> }> {
	const client = new Client(relay, keys, protocols);
	const challenge = await client.next("challenge");
	client.send({ t: "hello", protocol, app: `${keys.identity.kind}/2.2.0`, identity: keys.signedIdentity, sig: await signHello(keys, challenge.nonce, protocol) });
	return { client, welcome: await client.next("welcome") };
}

/** The account's first device, trusted through its self-endorsement. */
async function firstDevice(relay: DevRelay): Promise<Client> {
	const { client } = await hello(relay, await createDeviceKeys("vscode"));
	await client.request({ t: "device.endorse", endorsement: await endorseDevice(client.keys, client.keys.identity) });
	return client;
}

/** A second device linked by `by`: both endorse each other. */
async function linkedDevice(relay: DevRelay, by: Client, kind: "mobile" | "web" | "vscode" = "mobile"): Promise<Client> {
	const { client } = await hello(relay, await createDeviceKeys(kind));
	await by.request({ t: "device.endorse", endorsement: await endorseDevice(by.keys, client.keys.identity) });
	await client.request({ t: "device.endorse", endorsement: await endorseDevice(client.keys, by.keys.identity) });
	return client;
}

const utf8 = new TextEncoder();

/** Sends a blob's JSON text in parts of at most `chunk` characters; the last part carries the reply to `rid`. */
function sendBlob(client: Client, kind: "chat" | "directory", key: string, text: string, rid: string, chunk = 700_000): void {
	const parts = Math.ceil(text.length / chunk);
	for (let part = 0; part < parts; part++) {
		client.send({ t: "blob.put", rid, kind, key, part, parts, data: text.slice(part * chunk, (part + 1) * chunk) });
	}
}

suite("Remote dev relay", () => {
	test("a device proves its key on hello; a bad signature, another key under its id or no credential is refused", async () => {
		const relay = new DevRelay();
		const keys = await createDeviceKeys("vscode");
		const { welcome } = await hello(relay, keys);
		assert.strictEqual(welcome.deviceId, keys.identity.deviceId);
		assert.strictEqual(welcome.deviceState, "pending");
		assert.deepStrictEqual([welcome.protocol, welcome.minProtocol], [1, 1]);

		const forger = new Client(relay, keys);
		await forger.next("challenge");
		forger.send({ t: "hello", protocol: 1, app: "vscode/2.2.0", identity: keys.signedIdentity, sig: await signHello(keys, "b3RoZXItbm9uY2Utb3RoZXItbm9uY2U", 1) });
		assert.strictEqual((await forger.waitClosed()).code, 4403);

		const twin = await createDeviceKeys("vscode", { deviceId: keys.identity.deviceId });
		const conflict = new Client(relay, twin);
		const challenge = await conflict.next("challenge");
		conflict.send({ t: "hello", protocol: 1, app: "vscode/2.2.0", identity: twin.signedIdentity, sig: await signHello(twin, challenge.nonce, 1) });
		assert.strictEqual((await conflict.next("error")).code, "conflict");
		assert.strictEqual((await conflict.waitClosed()).code, 4403);

		const anonymous = new Client(relay, keys, [REMOTE_SUBPROTOCOL]);
		assert.strictEqual((await anonymous.waitClosed()).code, 4401);
		const early = new Client(relay, keys);
		await early.next("challenge");
		early.send({ t: "ping" });
		assert.strictEqual((await early.waitClosed()).code, 1008);
	});

	test("a protocol outside the relay's range closes with 4426 and names the side to update", async () => {
		const cases: Array<[DevRelay, "vscode" | "mobile", number, string]> = [
			[new DevRelay(), "vscode", 2, "update-server"],
			[new DevRelay({ minProtocol: 2, maxProtocol: 2 }), "vscode", 1, "update-extension"],
			[new DevRelay({ minProtocol: 2, maxProtocol: 2 }), "mobile", 1, "update-client"],
		];
		for (const [relay, kind, protocol, need] of cases) {
			const keys = await createDeviceKeys(kind);
			const client = new Client(relay, keys);
			const challenge = await client.next("challenge");
			client.send({ t: "hello", protocol, app: `${kind}/x`, identity: keys.signedIdentity, sig: await signHello(keys, challenge.nonce, protocol) });
			assert.strictEqual((await client.next("error")).need, need);
			assert.strictEqual((await client.waitClosed()).code, 4426);
		}
	});

	test("the first device endorses itself; a pending device only links until a trusted device endorses it", async () => {
		const relay = new DevRelay();
		const { client: a } = await hello(relay, await createDeviceKeys("vscode"));
		await assert.rejects(a.request({ t: "presence.list" }), /pending_device/);
		await a.request({ t: "device.endorse", endorsement: await endorseDevice(a.keys, a.keys.identity) });
		assert.strictEqual(relay.deviceState("alice", a.keys.identity.deviceId), "trusted");

		const { client: b, welcome } = await hello(relay, await createDeviceKeys("mobile"));
		assert.strictEqual(welcome.deviceState, "pending");
		await a.next("device.changed");
		await assert.rejects(b.request({ t: "device.endorse", endorsement: await endorseDevice(b.keys, b.keys.identity) }), /forbidden/);
		await assert.rejects(b.request({ t: "blob.list", kind: "chat", prefix: "" }), /pending_device/);
		// Endorsements are submitted by their signer only.
		await assert.rejects(b.request({ t: "device.endorse", endorsement: await endorseDevice(a.keys, b.keys.identity) }), /forbidden/);
		await a.request({ t: "device.endorse", endorsement: await endorseDevice(a.keys, b.keys.identity) });
		assert.strictEqual(relay.deviceState("alice", b.keys.identity.deviceId), "trusted");
		await b.next("device.changed");
		await b.request({ t: "device.endorse", endorsement: await endorseDevice(b.keys, a.keys.identity) });
		b.send({ t: "device.list", rid: "list" });
		const devices = await b.next("devices");
		assert.strictEqual(devices.identities.length, 2);
		assert.strictEqual(devices.endorsements.length, 3);
		assert.ok(devices.states.every(state => state.state === "trusted"));
	});

	test("a link rendezvous carries messages both ways once, and failed joins are limited", async () => {
		const relay = new DevRelay();
		const trusted = await firstDevice(relay);
		const { client: fresh } = await hello(relay, await createDeviceKeys("mobile"));
		fresh.send({ t: "link.open", rid: "open", linkId: "bGlua2lkLWxpbmtpZC0x" });
		assert.strictEqual((await fresh.next("link.opened")).linkId, "bGlua2lkLWxpbmtpZC0x");
		await assert.rejects(trusted.request({ t: "link.join", linkId: "d3JvbmctbGluay1pZC0x" }), /link_failed/);
		await trusted.request({ t: "link.join", linkId: "bGlua2lkLWxpbmtpZC0x" });
		await fresh.next("link.joined");
		await trusted.next("link.joined");
		fresh.send({ t: "link.msg", linkId: "bGlua2lkLWxpbmtpZC0x", body: "{\"data\":\"hi\",\"mac\":\"x\"}" });
		assert.strictEqual((await trusted.next("link.msg")).body, "{\"data\":\"hi\",\"mac\":\"x\"}");
		trusted.send({ t: "link.msg", linkId: "bGlua2lkLWxpbmtpZC0x", body: "back" });
		assert.strictEqual((await fresh.next("link.msg")).body, "back");
		// A third device cannot join a link that already has two parties.
		const third = await linkedDevice(relay, trusted, "web");
		await assert.rejects(third.request({ t: "link.join", linkId: "bGlua2lkLWxpbmtpZC0x" }), /link_failed/);
		fresh.send({ t: "link.close", linkId: "bGlua2lkLWxpbmtpZC0x" });
		assert.strictEqual((await trusted.next("link.closed")).reason, "closed");
		for (let attempt = 0; attempt < 3; attempt++) {
			await assert.rejects(third.request({ t: "link.join", linkId: "bm8tc3VjaC1saW5rLWlk" }), /link_failed/);
		}
		await assert.rejects(third.request({ t: "link.join", linkId: "bm8tc3VjaC1saW5rLWlk" }), /rate_limited/);
	});

	test("envelopes reach the addressed endpoint with the relay's from, and a revoked device is disconnected", async () => {
		const relay = new DevRelay();
		const a = await firstDevice(relay);
		const b = await linkedDevice(relay, a);
		// A second window of device b.
		const { client: b2, welcome } = await hello(relay, b.keys);
		assert.strictEqual(welcome.deviceState, "trusted");
		const channel = globalThis.crypto.randomUUID();
		const envelope = (to: string, id = globalThis.crypto.randomUUID()) => ({ t: "msg", id, to, ch: channel, seq: 1, part: 0, parts: 1, body: "Ym9keQ" });
		a.send(envelope(welcome.endpointId));
		const direct = await b2.next("msg");
		assert.strictEqual(direct.ch, channel);
		assert.ok(direct.from && direct.from !== welcome.endpointId);
		a.send(envelope(`device:${b.keys.identity.deviceId}`));
		assert.strictEqual((await b.next("msg")).from, direct.from);
		assert.strictEqual((await b2.next("msg")).from, direct.from);
		assert.ok(!b.frames.some(frame => frame.t === "msg"));
		a.send(envelope("22222222-2222-4222-8222-222222222222", "11111111-1111-4111-8111-111111111111"));
		assert.strictEqual((await a.next("error", error => error.rid === "11111111-1111-4111-8111-111111111111")).code, "unreachable");
		// The client cannot set from itself.
		a.send({ ...envelope(`device:${b.keys.identity.deviceId}`), from: a.keys.identity.deviceId });
		assert.strictEqual((await a.next("error")).code, "bad_frame");
		await a.request({ t: "device.revoke", revocation: await revokeDevice(a.keys, b.keys.identity.deviceId) });
		assert.strictEqual((await b.waitClosed()).code, 4403);
		assert.strictEqual((await b2.waitClosed()).code, 4403);
		assert.strictEqual(relay.deviceState("alice", b.keys.identity.deviceId), "revoked");
		const again = new Client(relay, b.keys);
		const challenge = await again.next("challenge");
		again.send({ t: "hello", protocol: 1, app: "mobile/2.2.0", identity: b.keys.signedIdentity, sig: await signHello(b.keys, challenge.nonce, 1) });
		assert.strictEqual((await again.waitClosed()).code, 4403);
	});

	test("presence descriptors must verify; other endpoints see changes and departures", async () => {
		const relay = new DevRelay();
		const a = await firstDevice(relay);
		const b = await linkedDevice(relay, a);
		const descriptor = await seal(a.keys, { kind: "presence" }, "{\"project\":\"x\"}", [b.keys.identity]);
		a.send({ t: "presence.set", descriptor });
		const changed = await b.next("presence.changed", frame => frame.endpoint.descriptor !== undefined);
		assert.strictEqual(changed.endpoint.deviceId, a.keys.identity.deviceId);
		a.send({ t: "presence.set", descriptor: await seal(a.keys, { kind: "chat" }, "x", []) });
		assert.strictEqual((await a.next("error")).code, "bad_frame");
		b.send({ t: "presence.list", rid: "p" });
		const list = await b.next("presence");
		assert.strictEqual(list.endpoints.length, 2);
		assert.ok(list.endpoints.some(entry => entry.descriptor?.sig === descriptor.sig));
		a.disconnect();
		assert.strictEqual((await b.next("presence.left")).endpointId, changed.endpoint.endpointId);
	});

	test("blobs upload and download in parts, verify on upload, and stay under the writer's device id", async () => {
		const relay = new DevRelay();
		const a = await firstDevice(relay);
		const b = await linkedDevice(relay, a);
		const key = `${a.keys.identity.deviceId}/project/chat`;
		const sealed = await seal(a.keys, { kind: "chat", key }, "x".repeat(1_500_000), [b.keys.identity]);
		const text = JSON.stringify(sealed);
		const parts = Math.ceil(text.length / 700_000);
		for (let part = 0; part < parts; part++) {
			a.send({ t: "blob.put", rid: "put", kind: "chat", key, part, parts, data: text.slice(part * 700_000, (part + 1) * 700_000) });
		}
		await a.next("ok", ok => ok.rid === "put");
		b.send({ t: "blob.list", rid: "list", kind: "chat", prefix: a.keys.identity.deviceId });
		assert.deepStrictEqual((await b.next("blobs")).items.map(item => [item.key, item.writer]), [[key, a.keys.identity.deviceId]]);
		b.send({ t: "blob.get", rid: "get", kind: "chat", key });
		let downloaded = "";
		for (let total = 1, part = 0; part < total; part++) {
			const chunk = await b.next("blob", frame => frame.part === part);
			total = chunk.parts;
			downloaded += chunk.data;
		}
		assert.strictEqual(downloaded, text);
		await assert.rejects(b.request({ t: "blob.put", kind: "chat", key, part: 0, parts: 1, data: "{}" }), /forbidden/);
		await assert.rejects(b.request({ t: "blob.delete", kind: "chat", key }), /forbidden/);
		const wrongKind = JSON.stringify(await seal(a.keys, { kind: "directory", key }, "x", []));
		await assert.rejects(a.request({ t: "blob.put", kind: "chat", key, part: 0, parts: 1, data: wrongKind }), /does not verify/);
		await a.request({ t: "blob.delete", kind: "chat", key });
		await assert.rejects(b.request({ t: "blob.get", kind: "chat", key }), /not_found/);
	});

	test("push.send checks the target, the size and the sealed payload", async () => {
		const relay = new DevRelay();
		const a = await firstDevice(relay);
		const phone = await linkedDevice(relay, a);
		await phone.request({ t: "push.register", provider: "expo", token: "ExponentPushToken[abc]" });
		const payload = await seal(a.keys, { kind: "push" }, "{\"chat\":\"c\"}", [phone.keys.identity]);
		await a.request({ t: "push.send", toDevice: phone.keys.identity.deviceId, category: "approval", sealed: payload });
		assert.deepStrictEqual(relay.pushes.map(push => [push.toDevice, push.category]), [[phone.keys.identity.deviceId, "approval"]]);
		const big = await seal(a.keys, { kind: "push" }, "x".repeat(REMOTE_LIMITS.pushSealedBytes), [phone.keys.identity]);
		await assert.rejects(a.request({ t: "push.send", toDevice: phone.keys.identity.deviceId, category: "approval", sealed: big }), /too_large/);
		await assert.rejects(a.request({ t: "push.send", toDevice: globalThis.crypto.randomUUID(), category: "approval", sealed: payload }), /not_found/);
	});

	test("too many messages close with 4429 and silent connections are closed by the sweep", async () => {
		let now = 1_000_000;
		const relay = new DevRelay({ now: () => now, messagesPerSecond: 5 });
		const a = await firstDevice(relay);
		for (let index = 0; index < 6; index++) { a.send({ t: "ping" }); }
		assert.strictEqual((await a.waitClosed()).code, 4429);
		const { client: quiet } = await hello(relay, await createDeviceKeys("web"));
		now += REMOTE_LIMITS.idleTimeoutMs;
		relay.sweep();
		assert.strictEqual((await quiet.waitClosed()).code, 1001);
	});

	test("GET /v1/config advertises the protocol and only the configured sign-in fields", async () => {
		const plain = await startDevRelay();
		try {
			const response = await fetch(`http://127.0.0.1:${plain.port}/v1/config`);
			assert.strictEqual(response.status, 200);
			assert.strictEqual(response.headers.get("content-type"), "application/json");
			assert.strictEqual(response.headers.get("cache-control"), "public, max-age=300");
			assert.deepStrictEqual(await response.json(), {
				service: "nodividin-remote", scopes: ["openid", "profile", "email", "offline_access"],
				protocol: REMOTE_PROTOCOL_VERSION, minProtocol: REMOTE_MIN_PROTOCOL_VERSION,
			});
		} finally {
			await plain.close();
		}

		const configured = await startDevRelay({ config: { issuer: "https://id.example", clientId: "4101" } });
		try {
			const response = await fetch(`http://127.0.0.1:${configured.port}/v1/config`);
			assert.strictEqual(response.status, 200);
			assert.deepStrictEqual(await response.json(), {
				service: "nodividin-remote", issuer: "https://id.example", clientId: "4101",
				scopes: ["openid", "profile", "email", "offline_access"], protocol: REMOTE_PROTOCOL_VERSION, minProtocol: REMOTE_MIN_PROTOCOL_VERSION,
			});
		} finally {
			await configured.close();
		}
	});

	test("the dev relay serves the protocol over WebSocket", async () => {
		const server = await startDevRelay();
		try {
			const keys = await createDeviceKeys("vscode");
			const socket = new WebSocket(server.url, [REMOTE_SUBPROTOCOL, "oidc.bob"]);
			const frames: RelayFrame[] = [];
			const waiters: Array<() => void> = [];
			socket.addEventListener("message", event => {
				frames.push(parseRelayFrame(String(event.data))!);
				waiters.splice(0).forEach(wake => wake());
			});
			const take = async (type: RelayFrame["t"]): Promise<RelayFrame> => {
				for (let attempt = 0; attempt < 100; attempt++) {
					const index = frames.findIndex(frame => frame?.t === type);
					if (index >= 0) { return frames.splice(index, 1)[0]; }
					await new Promise<void>(resolve => { waiters.push(resolve); setTimeout(resolve, 50); });
				}
				throw new Error(`No ${type} frame over WebSocket.`);
			};
			const challenge = await take("challenge") as FrameOf<"challenge">;
			assert.strictEqual(socket.protocol, REMOTE_SUBPROTOCOL);
			socket.send(JSON.stringify({ t: "hello", protocol: 1, app: "vscode/2.2.0", identity: keys.signedIdentity, sig: await signHello(keys, challenge.nonce, 1) }));
			assert.strictEqual(((await take("welcome")) as FrameOf<"welcome">).deviceId, keys.identity.deviceId);
			socket.send(JSON.stringify({ t: "ping" }));
			await take("pong");
			const closed = new Promise<number>(resolve => socket.addEventListener("close", event => resolve(event.code)));
			socket.close(1000, "done");
			assert.strictEqual(await closed, 1000);
		} finally {
			await server.close();
		}
	});

	test("an account byte budget fails the last part of an over-limit upload", async () => {
		const relay = new DevRelay({ blobLimits: { accountBytes: 1_000 } });
		const a = await firstDevice(relay);
		const key = `${a.keys.identity.deviceId}/project/chat`;
		const text = JSON.stringify(await seal(a.keys, { kind: "chat", key }, "x".repeat(2_000), [a.keys.identity]));
		const parts = Math.ceil(text.length / 2_000);
		assert.ok(utf8.encode(text).length > 1_000 && parts > 1);
		a.send({ t: "blob.put", rid: "big", kind: "chat", key, part: 0, parts, data: text.slice(0, 2_000) });
		a.send({ t: "ping" });
		await a.next("pong");
		assert.ok(!a.frames.some(frame => (frame.t === "ok" || frame.t === "error") && frame.rid === "big"), "The first part must not answer.");
		for (let part = 1; part < parts; part++) {
			a.send({ t: "blob.put", rid: "big", kind: "chat", key, part, parts, data: text.slice(part * 2_000, (part + 1) * 2_000) });
		}
		const reply = await a.reply("big");
		assert.ok(reply.t === "error");
		assert.strictEqual(reply.code, "too_large");
		assert.strictEqual(reply.message, "Remote storage of this account is full.");
		assert.ok(!a.frames.some(frame => frame.t === "ok" && frame.rid === "big"));
		await assert.rejects(a.request({ t: "blob.get", kind: "chat", key }), /not_found/);
	});

	test("an account blob count budget refuses the blob that would exceed it", async () => {
		const relay = new DevRelay({ blobLimits: { accountBlobs: 1 } });
		const a = await firstDevice(relay);
		const id = a.keys.identity.deviceId;
		const firstKey = `${id}/one/chat`;
		const secondKey = `${id}/two/chat`;
		sendBlob(a, "chat", firstKey, JSON.stringify(await seal(a.keys, { kind: "chat", key: firstKey }, "one", [a.keys.identity])), "first");
		assert.strictEqual((await a.reply("first")).t, "ok");
		sendBlob(a, "chat", secondKey, JSON.stringify(await seal(a.keys, { kind: "chat", key: secondKey }, "two", [a.keys.identity])), "second");
		const reply = await a.reply("second");
		assert.ok(reply.t === "error");
		assert.strictEqual(reply.code, "too_large");
		assert.strictEqual(reply.message, "This account stores too many blobs.");
		a.send({ t: "blob.list", rid: "list", kind: "chat", prefix: id });
		assert.deepStrictEqual((await a.next("blobs")).items.map(item => item.key), [firstKey]);
	});

	test("replacing a blob counts by the new size, not by the sum of both", async () => {
		const keys = await createDeviceKeys("vscode");
		const key = `${keys.identity.deviceId}/project/chat`;
		const original = JSON.stringify(await seal(keys, { kind: "chat", key }, "x".repeat(500), [keys.identity]));
		const size = utf8.encode(original).length;
		const relay = new DevRelay({ blobLimits: { accountBytes: size } });
		const { client: a } = await hello(relay, keys);
		await a.request({ t: "device.endorse", endorsement: await endorseDevice(keys, keys.identity) });
		sendBlob(a, "chat", key, original, "first");
		assert.strictEqual((await a.reply("first")).t, "ok");
		const replacement = JSON.stringify(await seal(keys, { kind: "chat", key }, "x".repeat(500), [keys.identity]));
		assert.strictEqual(utf8.encode(replacement).length, size);
		sendBlob(a, "chat", key, replacement, "replace");
		assert.strictEqual((await a.reply("replace")).t, "ok");
		const bigger = JSON.stringify(await seal(keys, { kind: "chat", key }, "x".repeat(3_000), [keys.identity]));
		sendBlob(a, "chat", key, bigger, "bigger");
		const reply = await a.reply("bigger");
		assert.ok(reply.t === "error");
		assert.strictEqual(reply.message, "Remote storage of this account is full.");
		a.send({ t: "blob.get", rid: "get", kind: "chat", key });
		const chunk = await a.next("blob", frame => frame.part === 0);
		assert.strictEqual(chunk.parts, 1);
		assert.strictEqual(chunk.data, replacement);
	});

	test("a blob list over its byte budget fails with too_large", async () => {
		const relay = new DevRelay({ blobLimits: { listBytes: 100 } });
		const a = await firstDevice(relay);
		const key = `${a.keys.identity.deviceId}/project/chat`;
		sendBlob(a, "chat", key, JSON.stringify(await seal(a.keys, { kind: "chat", key }, "x", [a.keys.identity])), "put");
		assert.strictEqual((await a.reply("put")).t, "ok");
		a.send({ t: "blob.list", rid: "list", kind: "chat", prefix: a.keys.identity.deviceId });
		const reply = await a.reply("list");
		assert.ok(reply.t === "error");
		assert.strictEqual(reply.code, "too_large");
		assert.strictEqual(reply.message, "The blob list is over 1 MiB; use a longer prefix.");
	});

	test("a connection runs at most two uploads and the sweep drops an idle one", async () => {
		let now = 1_000_000;
		const relay = new DevRelay({ now: () => now, blobLimits: { uploadIdleMs: 60_000 } });
		const a = await firstDevice(relay);
		const id = a.keys.identity.deviceId;
		const one = `${id}/one/chat`;
		const two = `${id}/two/chat`;
		const three = `${id}/three/chat`;
		const start = (rid: string, key: string): void => a.send({ t: "blob.put", rid, kind: "chat", key, part: 0, parts: 2, data: "{}" });
		start("u1", one);
		start("u2", two);
		start("u3", three);
		const third = await a.reply("u3");
		assert.ok(third.t === "error");
		assert.strictEqual(third.code, "rate_limited");
		assert.strictEqual(third.message, "Too many uploads at once.");

		now += 60_000;
		relay.sweep();
		a.send({ t: "blob.put", rid: "u1", kind: "chat", key: one, part: 1, parts: 2, data: "{}" });
		const stale = await a.reply("u1");
		assert.ok(stale.t === "error");
		assert.strictEqual(stale.code, "bad_frame");
		start("u4", three);
		a.send({ t: "ping" });
		await a.next("pong");
		assert.ok(!a.frames.some(frame => frame.t === "error" && frame.rid === "u4"), "Both slots must be free after the sweep.");
	});

	test("blob answers split by UTF-8 bytes at character boundaries", async () => {
		const relay = new DevRelay();
		const a = await firstDevice(relay);
		const key = `${a.keys.identity.deviceId}/project/chat`;
		const sealed = await seal(a.keys, { kind: "chat", key }, "ж".repeat(500_000), [a.keys.identity]);
		const text = JSON.stringify(sealed);
		assert.ok(utf8.encode(text).length > 900_000);
		sendBlob(a, "chat", key, text, "put");
		assert.strictEqual((await a.reply("put")).t, "ok");
		a.send({ t: "blob.get", rid: "get", kind: "chat", key });
		const chunks: string[] = [];
		let parts = 1;
		for (let part = 0; part < parts; part++) {
			const chunk = await a.next("blob", frame => frame.part === part);
			parts = chunk.parts;
			const bytes = utf8.encode(chunk.data).length;
			assert.ok(bytes <= 900_000, `Part ${part} carries ${bytes} bytes.`);
			chunks.push(chunk.data);
		}
		assert.ok(parts > 1);
		assert.strictEqual(chunks.join(""), text);
	});

	test("blockDevice revokes without a revocation record and drops the device's blobs and push", async () => {
		const relay = new DevRelay();
		const a = await firstDevice(relay);
		const b = await linkedDevice(relay, a);
		const { client: b2 } = await hello(relay, b.keys);
		const id = b.keys.identity.deviceId;
		const key = `${id}/project/chat`;
		sendBlob(b, "chat", key, JSON.stringify(await seal(b.keys, { kind: "chat", key }, "x", [a.keys.identity])), "put");
		assert.strictEqual((await b.reply("put")).t, "ok");
		await b.request({ t: "push.register", provider: "expo", token: "ExponentPushToken[abc]" });
		// A fresh endpoint of the owner's device sees only the change the block causes.
		const { client: a2 } = await hello(relay, a.keys);
		relay.blockDevice("alice", id);
		assert.deepStrictEqual(await b.waitClosed(), { code: 4403, reason: REMOTE_CLOSE_REASON.deviceRevoked });
		assert.deepStrictEqual(await b2.waitClosed(), { code: 4403, reason: REMOTE_CLOSE_REASON.deviceRevoked });
		await a2.next("device.changed");
		assert.strictEqual(relay.deviceState("alice", id), "revoked");
		a2.send({ t: "device.list", rid: "devices" });
		const devices = await a2.next("devices", frame => frame.rid === "devices");
		assert.deepStrictEqual(devices.revocations, []);
		assert.strictEqual(devices.states.find(state => state.deviceId === id)?.state, "revoked");
		a2.send({ t: "blob.list", rid: "list", kind: "chat", prefix: id });
		assert.deepStrictEqual((await a2.next("blobs", frame => frame.rid === "list")).items, []);
		const again = new Client(relay, b.keys);
		const challenge = await again.next("challenge");
		again.send({ t: "hello", protocol: 1, app: "mobile/2.2.0", identity: b.keys.signedIdentity, sig: await signHello(b.keys, challenge.nonce, 1) });
		assert.strictEqual((await again.waitClosed()).code, 4403);
	});

	test("resetAccount closes every connection and the same keys return as a pending first device", async () => {
		const relay = new DevRelay();
		const a = await firstDevice(relay);
		const b = await linkedDevice(relay, a);
		const key = `${a.keys.identity.deviceId}/project/chat`;
		sendBlob(a, "chat", key, JSON.stringify(await seal(a.keys, { kind: "chat", key }, "x", [a.keys.identity])), "put");
		assert.strictEqual((await a.reply("put")).t, "ok");
		relay.resetAccount("alice");
		assert.deepStrictEqual(await a.waitClosed(), { code: 4403, reason: REMOTE_CLOSE_REASON.accountReset });
		assert.deepStrictEqual(await b.waitClosed(), { code: 4403, reason: REMOTE_CLOSE_REASON.accountReset });
		assert.strictEqual(relay.deviceState("alice", a.keys.identity.deviceId), undefined);

		const { client: again, welcome } = await hello(relay, a.keys);
		assert.strictEqual(welcome.deviceState, "pending");
		assert.strictEqual(relay.deviceState("alice", a.keys.identity.deviceId), "pending");
		await again.request({ t: "device.endorse", endorsement: await endorseDevice(a.keys, a.keys.identity) });
		assert.strictEqual(relay.deviceState("alice", a.keys.identity.deviceId), "trusted");
		again.send({ t: "blob.list", rid: "list", kind: "chat", prefix: "" });
		assert.deepStrictEqual((await again.next("blobs")).items, []);
		again.send({ t: "device.list", rid: "devices" });
		const devices = await again.next("devices", frame => frame.rid === "devices");
		assert.strictEqual(devices.identities.length, 1);
		assert.strictEqual(devices.endorsements.length, 1);
		assert.deepStrictEqual(devices.revocations, []);
	});
});
