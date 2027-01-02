import * as assert from "node:assert";
import { isAccountReset, RemoteConnection, RemoteRequestError, relaySocketUrl, type RemoteConnectionState, type WebSocketLike } from "../remote/connection";
import { createDeviceKeys, endorseDevice, revokeDevice, verifyHello, type DeviceKeys } from "../remote/crypto";
import { startDevRelay, type DevRelayOptions } from "../remote/dev-relay";
import { REMOTE_LIMITS, REMOTE_PROTOCOL_VERSION, REMOTE_SUBPROTOCOL, type ClientFrame } from "../remote/protocol";

async function until(condition: () => boolean, what: string, ms = 3_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await new Promise<void>(resolve => setTimeout(resolve, 5));
	}
}

function credentials(first: string | undefined, refreshed?: string): { credential(): Promise<string | undefined>; refresh(): Promise<string | undefined>; refreshes: number } {
	const source = {
		refreshes: 0,
		credential: async () => first,
		refresh: async () => {
			source.refreshes += 1;
			return refreshed;
		},
	};
	return source;
}

suite("Remote connection", () => {
	const relays: Array<{ close(): Promise<void> }> = [];
	const connections: RemoteConnection[] = [];

	teardown(async () => {
		for (const connection of connections.splice(0)) {
			connection.dispose();
		}
		for (const relay of relays.splice(0)) {
			await relay.close();
		}
	});

	async function relay(options: DevRelayOptions & { port?: number } = {}): Promise<Awaited<ReturnType<typeof startDevRelay>>> {
		const started = await startDevRelay(options);
		relays.push(started);
		return started;
	}

	function connect(url: string, keys: DeviceKeys, source = credentials("oidc.alice"), states?: RemoteConnectionState[]): RemoteConnection {
		const connection = new RemoteConnection({ url, keys, app: "vscode/test", credentials: source, retryDelaysMs: [50] });
		connections.push(connection);
		if (states) {
			connection.onState(state => states.push(state));
		}
		connection.start();
		return connection;
	}

	test("builds the socket URL from the relay base URL", () => {
		assert.strictEqual(relaySocketUrl("https://remote.nodividin.ee"), "wss://remote.nodividin.ee/v1/ws");
		assert.strictEqual(relaySocketUrl("http://127.0.0.1:8098/"), "ws://127.0.0.1:8098/v1/ws");
		assert.strictEqual(relaySocketUrl("ws://127.0.0.1:8098/v1/ws"), "ws://127.0.0.1:8098/v1/ws");
		assert.throws(() => relaySocketUrl("ftp://example.com"));
	});

	test("signs in, answers requests and passes relay events on", async () => {
		const started = await relay();
		const keys = await createDeviceKeys("vscode");
		const connection = connect(started.url, keys);
		await until(() => connection.online, "online");
		const state = connection.state;
		assert.ok(state.kind === "online" && state.deviceState === "pending" && state.relayProtocol === REMOTE_PROTOCOL_VERSION);

		const events: string[] = [];
		connection.onEvent(event => events.push(event.t));
		const listed = await connection.request({ t: "device.list" });
		assert.strictEqual(listed.t, "devices");
		const ok = await connection.request({ t: "device.endorse", endorsement: await endorseDevice(keys, keys.identity) });
		assert.strictEqual(ok.t, "ok");
		await until(() => events.includes("device.changed"), "device.changed");
		assert.strictEqual(started.relay.deviceState("alice", keys.identity.deviceId), "trusted");

		await assert.rejects(
			connection.request({ t: "blob.delete", kind: "chat", key: `${crypto.randomUUID()}/project/chat` }),
			(error: unknown) => error instanceof RemoteRequestError && error.code === "forbidden",
		);
		connection.stop();
		assert.strictEqual(connection.state.kind, "idle");
		await assert.rejects(connection.request({ t: "device.list" }), (error: unknown) => error instanceof RemoteRequestError && error.code === "offline");
	});

	test("refreshes the credential once after 4401, and asks for sign-in when that fails", async () => {
		const started = await relay({ authenticate: credential => credential.value === "fresh" ? "alice" : undefined });
		const keys = await createDeviceKeys("vscode");
		const source = credentials("oidc.stale", "oidc.fresh");
		const connection = connect(started.url, keys, source);
		await until(() => connection.online, "online after refresh");
		assert.strictEqual(source.refreshes, 1);

		const signedOut = connect(started.url, await createDeviceKeys("vscode"), credentials("oidc.stale", undefined));
		await until(() => signedOut.state.kind === "signedOut", "signed out");
		const none = connect(started.url, await createDeviceKeys("vscode"), credentials(undefined));
		await until(() => none.state.kind === "signedOut", "no credential");
	});

	test("stops with the side to update on 4426, and on 4403 when the device is revoked", async () => {
		const newer = await relay({ minProtocol: REMOTE_PROTOCOL_VERSION + 1, maxProtocol: REMOTE_PROTOCOL_VERSION + 1 });
		const old = connect(newer.url, await createDeviceKeys("vscode"));
		await until(() => old.state.kind === "stopped", "stopped");
		assert.deepStrictEqual({ ...old.state, message: undefined }, { kind: "stopped", reason: "update", need: "update-extension", message: undefined });

		const started = await relay();
		const first = await createDeviceKeys("vscode");
		const second = await createDeviceKeys("mobile");
		const a = connect(started.url, first);
		await until(() => a.online, "first online");
		await a.request({ t: "device.endorse", endorsement: await endorseDevice(first, first.identity) });
		const b = connect(started.url, second);
		await until(() => b.online, "second online");
		await a.request({ t: "device.endorse", endorsement: await endorseDevice(first, second.identity) });
		await a.request({ t: "device.revoke", revocation: await revokeDevice(first, second.identity.deviceId) });
		await until(() => b.state.kind === "stopped", "revoked device stopped");
		assert.ok(b.state.kind === "stopped" && b.state.reason === "forbidden");
		assert.ok(a.online, "the revoking device stays online");
	});

	test("reconnects after the relay drops the connection", async () => {
		const started = await relay();
		const keys = await createDeviceKeys("vscode");
		const states: RemoteConnectionState[] = [];
		const connection = connect(started.url, keys, credentials("oidc.alice"), states);
		await until(() => connection.online, "online");
		const firstEndpoint = connection.state.kind === "online" ? connection.state.endpointId : "";
		await started.close();
		relays.splice(relays.indexOf(started), 1);
		await until(() => connection.state.kind === "waiting", "waiting");
		const again = await relay({ port: started.port });
		assert.ok(again);
		await until(() => connection.online, "online again", 5_000);
		assert.ok(connection.state.kind === "online" && connection.state.endpointId !== firstEndpoint);
		assert.ok(states.some(state => state.kind === "waiting" && state.retryAt > 0));
	});
});

/** A socket the test drives: it records what the connection sends and delivers frames on demand. */
class FakeSocket implements WebSocketLike {
	readyState = 1;
	readonly sent: ClientFrame[] = [];
	closedWith: { code?: number; reason?: string } | undefined;
	onopen: ((event: unknown) => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;

	constructor(readonly url: string, readonly protocols: string[]) {}

	send(data: string): void {
		this.sent.push(JSON.parse(data) as ClientFrame);
	}

	close(code?: number, reason?: string): void {
		this.closedWith = { code, reason };
		this.readyState = 3;
	}

	deliver(frame: object): void {
		this.onmessage?.({ data: JSON.stringify(frame) });
	}

	drop(code: number, reason = ""): void {
		this.readyState = 3;
		this.onclose?.({ code, reason });
	}
}

suite("Remote connection timers", () => {
	interface Timer { callback: () => void; ms: number; cleared: boolean }

	function harness(): { connection: RemoteConnection; sockets: FakeSocket[]; timers: Timer[]; clock: { now: number }; keys: Promise<DeviceKeys>; readonly prepared: number; fire(ms: number): void } {
		let prepared = 0;
		const sockets: FakeSocket[] = [];
		const timers: Timer[] = [];
		const clock = { now: 1_000_000 };
		const keys = createDeviceKeys("vscode");
		let connection: RemoteConnection | undefined;
		const ready = keys.then(value => {
			connection = new RemoteConnection({
				url: "https://relay.test", keys: value, app: "vscode/test", credentials: { ...credentials("oidc.alice"), prepare: () => { prepared++; } },
				WebSocket: (url, protocols) => {
					const socket = new FakeSocket(url, protocols);
					sockets.push(socket);
					return socket;
				},
				retryDelaysMs: [1_000, 5_000],
				random: () => 0.5,
				now: () => clock.now,
				setTimeout: (callback, ms) => {
					const timer = { callback, ms, cleared: false };
					timers.push(timer);
					return timer;
				},
				clearTimeout: handle => { (handle as Timer).cleared = true; },
			});
			return value;
		});
		return {
			get connection(): RemoteConnection {
				if (!connection) { throw new Error("not ready"); }
				return connection;
			},
			get prepared(): number { return prepared; },
			sockets, timers, clock, keys: ready,
			fire: ms => {
				const timer = timers.find(candidate => !candidate.cleared && candidate.ms === ms);
				assert.ok(timer, `no live ${ms} ms timer; have ${JSON.stringify(timers.filter(candidate => !candidate.cleared).map(candidate => candidate.ms))}`);
				timer.cleared = true;
				timer.callback();
			},
		};
	}

	async function online(current: ReturnType<typeof harness>): Promise<FakeSocket> {
		const keys = await current.keys;
		current.connection.start();
		await until(() => current.sockets.length === 1, "socket");
		const socket = current.sockets[0];
		assert.strictEqual(socket.url, "wss://relay.test/v1/ws");
		assert.deepStrictEqual(socket.protocols, [REMOTE_SUBPROTOCOL, "oidc.alice"]);
		const nonce = "n".repeat(43);
		socket.deliver({ t: "challenge", nonce });
		await until(() => socket.sent.length === 1, "hello");
		const hello = socket.sent[0];
		assert.ok(hello.t === "hello" && hello.protocol === REMOTE_PROTOCOL_VERSION && hello.app === "vscode/test");
		assert.ok(await verifyHello(keys.identity, nonce, REMOTE_PROTOCOL_VERSION, hello.sig));
		socket.deliver({ t: "welcome", endpointId: crypto.randomUUID(), deviceId: keys.identity.deviceId, deviceState: "trusted", protocol: 1, minProtocol: 1, serverTime: 5 });
		await until(() => current.connection.online, "online");
		return socket;
	}

	test("pings every 30 s and reconnects when the relay stays silent for 75 s", async () => {
		const current = harness();
		const socket = await online(current);
		current.clock.now += REMOTE_LIMITS.heartbeatMs;
		current.fire(REMOTE_LIMITS.heartbeatMs);
		assert.deepStrictEqual(socket.sent.at(-1), { t: "ping" });
		socket.deliver({ t: "pong" });
		current.clock.now += REMOTE_LIMITS.heartbeatMs;
		current.fire(REMOTE_LIMITS.heartbeatMs);
		assert.strictEqual(socket.sent.filter(frame => frame.t === "ping").length, 2);

		current.clock.now += REMOTE_LIMITS.idleTimeoutMs;
		current.fire(REMOTE_LIMITS.heartbeatMs);
		assert.ok(socket.closedWith, "the silent socket was closed");
		assert.ok(current.connection.state.kind === "waiting");
		current.fire(1_000);
		await until(() => current.sockets.length === 2, "second socket");
		current.connection.dispose();
	});

	test("a wake-up skips the pause, asks a quiet relay and replaces a connection that does not answer", async () => {
		const current = harness();
		const first = await online(current);
		current.connection.wake();
		assert.strictEqual(first.sent.length, 1, "a connection heard just now is not asked");
		current.connection.wake(true);
		assert.deepStrictEqual(first.sent.splice(1), [{ t: "ping" }], "on another network it is");
		current.clock.now += 1;
		first.deliver({ t: "pong" });
		current.fire(500);

		current.clock.now += 10_000;
		current.connection.wake();
		current.connection.wake();
		assert.strictEqual(first.sent.filter(frame => frame.t === "ping").length, 1, "asked once");
		first.deliver({ t: "pong" });
		current.fire(500);
		assert.strictEqual(current.prepared, 0);
		assert.ok(current.connection.online, "it answered");

		current.clock.now += 10_000;
		current.connection.wake();
		const asked = current.clock.now;
		current.fire(500);
		assert.strictEqual(current.prepared, 1, "the next credential is fetched meanwhile");
		assert.ok(current.connection.online);
		current.fire(1_000);
		assert.ok(first.closedWith, "the dead socket was closed");
		await until(() => current.sockets.length === 2, "second socket");
		assert.strictEqual(current.connection.lastHeardBefore, asked - 10_000);

		// An attempt of this moment goes on; one from before a sleep is replaced.
		current.connection.wake();
		assert.strictEqual(current.connection.state.kind, "connecting");
		assert.ok(!current.sockets[1].closedWith);
		current.clock.now += 20_000;
		current.connection.wake();
		assert.ok(current.sockets[1].closedWith);
		await until(() => current.sockets.length === 3, "third socket");
		current.sockets[2].drop(1006);
		assert.strictEqual(current.connection.state.kind, "waiting");
		current.connection.wake();
		await until(() => current.sockets.length === 4, "no pause after a wake-up");
		current.connection.stop();
		current.connection.wake();
		assert.strictEqual((current.connection.state as RemoteConnectionState).kind, "idle", "a stopped connection stays stopped");
		current.connection.dispose();
	});

	test("after a long sleep the connection is replaced without asking", async () => {
		const current = harness();
		const socket = await online(current);
		current.clock.now += REMOTE_LIMITS.idleTimeoutMs;
		current.connection.wake();
		assert.ok(socket.closedWith && !socket.sent.some(frame => frame.t === "ping"));
		await until(() => current.sockets.length === 2, "second socket");
		current.connection.dispose();
	});

	test("rejects pending requests when the socket closes and waits longer after each failure", async () => {
		const current = harness();
		const socket = await online(current);
		const request = current.connection.request({ t: "presence.list" });
		socket.drop(1006);
		await assert.rejects(request, (error: unknown) => error instanceof RemoteRequestError && error.code === "closed");
		assert.ok(current.connection.state.kind === "waiting" && current.connection.state.retryAt === current.clock.now + 1_000);
		current.fire(1_000);
		await until(() => current.sockets.length === 2, "second socket");
		current.sockets[1].drop(1006);
		assert.ok(current.connection.state.kind === "waiting" && current.connection.state.retryAt === current.clock.now + 5_000);
		current.connection.reconnectNow();
		await until(() => current.sockets.length === 3, "reconnect now");
		current.connection.dispose();
	});

	test("a request times out, a late answer is ignored, and an error frame without rid is passed on", async () => {
		const current = harness();
		const socket = await online(current);
		const events: string[] = [];
		current.connection.onEvent(event => events.push(event.t));
		const request = current.connection.request({ t: "device.list" }, 2_000);
		await until(() => socket.sent.some(frame => frame.t === "device.list"), "request sent");
		const rid = (socket.sent.find(frame => frame.t === "device.list") as { rid: string }).rid;
		current.fire(2_000);
		await assert.rejects(request, (error: unknown) => error instanceof RemoteRequestError && error.code === "timeout");
		socket.deliver({ t: "ok", rid });
		socket.deliver({ t: "error", code: "rate_limited", message: "slow down" });
		socket.deliver({ t: "nonsense" });
		await until(() => events.length === 1, "error event");
		assert.deepStrictEqual(events, ["error"]);
		current.connection.dispose();
	});

	test("4403 keeps the close reason: an account reset stops without reconnecting", async () => {
		const current = harness();
		const socket = await online(current);
		socket.drop(4403, "account reset");
		const state = current.connection.state;
		assert.ok(state.kind === "stopped" && state.reason === "forbidden" && state.closeReason === "account reset");
		assert.strictEqual(isAccountReset(state), true);
		assert.deepStrictEqual(current.timers.filter(timer => !timer.cleared).map(timer => timer.ms), [], "no reconnect is scheduled");

		// Only the user reconnects; the same keys then sign in again.
		current.connection.reconnectNow();
		await until(() => current.sockets.length === 2, "reconnect on request");
		current.sockets[1].deliver({ t: "challenge", nonce: "m".repeat(43) });
		await until(() => current.sockets[1].sent.length === 1, "hello");
		current.sockets[1].deliver({ t: "error", code: "forbidden", message: "This device is revoked." });
		current.sockets[1].drop(4403, "device revoked");
		const revoked = current.connection.state;
		assert.ok(revoked.kind === "stopped" && revoked.closeReason === "device revoked" && revoked.message === "This device is revoked.");
		assert.strictEqual(isAccountReset(revoked), false);
		current.connection.dispose();
	});
});
