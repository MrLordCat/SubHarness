import * as assert from "node:assert";
import { RemoteConnection } from "../remote/connection";
import { createDeviceKeys, formatLinkCode, newLinkCode, parseLinkSecret, type DeviceKeys } from "../remote/crypto";
import { startDevRelay } from "../remote/dev-relay";
import { blockedOnServer, DeviceDirectory, loadDeviceKeys, DEVICE_KEYS_NAME, type KeyStore } from "../remote/devices";
import { LinkError, runLink, type LinkOptions } from "../remote/linking";
import type { DeviceIdentity, DeviceKind } from "../remote/protocol";

async function until(condition: () => boolean, what: string, ms = 5_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await new Promise<void>(resolve => setTimeout(resolve, 5));
	}
}

class MemoryStore implements KeyStore {
	readonly values = new Map<string, string>();
	async get(name: string): Promise<string | undefined> {
		return this.values.get(name);
	}
	async set(name: string, value: string): Promise<void> {
		this.values.set(name, value);
	}
	async delete(name: string): Promise<void> {
		this.values.delete(name);
	}
}

interface Device {
	keys: DeviceKeys;
	connection: RemoteConnection;
	directory: DeviceDirectory;
}

suite("Remote devices and linking", () => {
	let relay: Awaited<ReturnType<typeof startDevRelay>> | undefined;
	const devices: Device[] = [];

	setup(async () => {
		relay = await startDevRelay();
	});

	teardown(async () => {
		for (const device of devices.splice(0)) {
			device.directory.dispose();
			device.connection.dispose();
		}
		await relay?.close();
		relay = undefined;
	});

	async function device(kind: DeviceKind = "vscode", account = "alice"): Promise<Device> {
		const keys = await createDeviceKeys(kind);
		const connection = new RemoteConnection({
			url: relay!.url, keys, app: `${kind}/test`, retryDelaysMs: [50],
			credentials: { credential: async () => `oidc.${account}`, refresh: async () => undefined },
		});
		const directory = new DeviceDirectory(connection, keys);
		const created = { keys, connection, directory };
		devices.push(created);
		connection.start();
		await until(() => connection.online, "online");
		await directory.bootstrap();
		return created;
	}

	/** Links `fresh` (shows the code) through `trusted` (types it); both comparison codes are recorded. */
	async function link(trusted: Device, fresh: Device, confirm = true): Promise<{ codes: string[]; results: PromiseSettledResult<{ peer: DeviceIdentity }>[] }> {
		const secret = newLinkCode();
		const codes: string[] = [];
		let opened!: () => void;
		const isOpen = new Promise<void>(resolve => { opened = resolve; });
		const base = (side: Device): Pick<LinkOptions, "connection" | "directory" | "keys"> => ({ connection: side.connection, directory: side.directory, keys: side.keys });
		const newSide = runLink({
			...base(fresh), secret, mode: "open", role: "new",
			onOpened: () => opened(),
			compare: async code => { codes.push(code); return true; },
		});
		await isOpen;
		const typed = parseLinkSecret(formatLinkCode(secret.secret).toLowerCase());
		assert.ok(typed);
		const trustedSide = runLink({
			...base(trusted), secret: typed, mode: "join", role: "trusted",
			compare: async code => { codes.push(code); return confirm; },
		});
		const results = await Promise.allSettled([trustedSide, newSide]);
		return { codes, results };
	}

	test("keys are created once and windows that start together settle on one copy", async () => {
		const store = new MemoryStore();
		const [first, second] = await Promise.all([
			loadDeviceKeys(store, "vscode", { settleMs: 20 }),
			loadDeviceKeys(store, "vscode", { settleMs: 20 }),
		]);
		assert.strictEqual(first.identity.deviceId, second.identity.deviceId);
		const again = await loadDeviceKeys(store, "vscode");
		assert.strictEqual(again.identity.deviceId, first.identity.deviceId);
		assert.ok(store.values.get(DEVICE_KEYS_NAME)?.includes(first.identity.deviceId));
	});

	test("the first device of an account trusts itself, a later one waits to be linked", async () => {
		const a = await device();
		assert.strictEqual(a.directory.current?.selfState, "trusted");
		const b = await device("mobile");
		assert.strictEqual(b.directory.current?.selfState, "pending");
		assert.deepStrictEqual(b.directory.trustedIdentities().map(identity => identity.deviceId), [b.keys.identity.deviceId]);
		await until(() => a.directory.current?.devices.length === 2, "a sees b");
		const seen = a.directory.current!.devices.find(entry => entry.identity.deviceId === b.keys.identity.deviceId);
		assert.ok(seen && !seen.trusted && seen.relayState === "pending");
	});

	test("linking by code shows one comparison code and makes both devices trust each other", async () => {
		const a = await device();
		await a.directory.setName("Work laptop");
		const b = await device("mobile");
		const { codes, results } = await link(a, b);
		assert.deepStrictEqual(results.map(result => result.status), ["fulfilled", "fulfilled"]);
		assert.strictEqual(codes.length, 2);
		assert.match(codes[0], /^\d{6}$/);
		assert.strictEqual(codes[0], codes[1]);
		await until(() => b.directory.current?.selfState === "trusted" && b.directory.trusts(a.keys.identity), "b trusts a");
		await until(() => a.directory.trusts(b.keys.identity), "a trusts b");
		assert.strictEqual(relay!.relay.deviceState("alice", b.keys.identity.deviceId), "trusted");
		// a shares its name with the device linked after it was named.
		await until(() => b.directory.current?.devices.find(entry => entry.identity.deviceId === a.keys.identity.deviceId)?.name === "Work laptop", "name shared");
		await b.directory.setName("Phone");
		await until(() => a.directory.current?.devices.find(entry => entry.identity.deviceId === b.keys.identity.deviceId)?.name === "Phone", "b's name");

		// A third device linked by b is trusted by a through b's endorsement.
		const c = await device("web");
		const third = await link(b, c);
		assert.deepStrictEqual(third.results.map(result => result.status), ["fulfilled", "fulfilled"]);
		await until(() => a.directory.trusts(c.keys.identity), "a trusts c through b");
	});

	test("a declined, mistyped or mismatched link fails on both sides and trusts nobody", async () => {
		const a = await device();
		const b = await device("mobile");
		const declined = await link(a, b, false);
		assert.deepStrictEqual(declined.results.map(result => result.status === "rejected" && result.reason instanceof LinkError ? result.reason.reason : result.status), ["declined", "declined"]);
		assert.strictEqual(relay!.relay.deviceState("alice", b.keys.identity.deviceId), "pending");

		const wrong = parseLinkSecret("ABCDE-FGHJK");
		assert.ok(wrong);
		await assert.rejects(
			runLink({ connection: a.connection, directory: a.directory, keys: a.keys, secret: wrong, mode: "join", role: "trusted", compare: async () => true }),
			(error: unknown) => error instanceof LinkError && error.reason === "failed",
		);

		// Two devices that both wait to be linked cannot link each other.
		const c = await device("web");
		const secret = newLinkCode();
		let opened!: () => void;
		const isOpen = new Promise<void>(resolve => { opened = resolve; });
		const shown = runLink({ connection: b.connection, directory: b.directory, keys: b.keys, secret, mode: "open", role: "new", onOpened: () => opened(), compare: async () => true });
		await isOpen;
		const typed = runLink({ connection: c.connection, directory: c.directory, keys: c.keys, secret, mode: "join", role: "new", compare: async () => true });
		const mismatch = await Promise.allSettled([shown, typed]);
		assert.deepStrictEqual(mismatch.map(result => result.status === "rejected" && result.reason instanceof LinkError ? result.reason.reason : result.status), ["mismatch", "mismatch"]);

		// A pending device that claims to be trusted cannot endorse anyone: the relay refuses it.
		const claimed = await link(c, b);
		assert.ok(claimed.results.every(result => result.status === "rejected"));
		assert.strictEqual(relay!.relay.deviceState("alice", b.keys.identity.deviceId), "pending");
	});

	test("a cancelled link ends at once", async () => {
		await device();
		const fresh = await device("mobile");
		const controller = new AbortController();
		const pending = runLink({ connection: fresh.connection, directory: fresh.directory, keys: fresh.keys, secret: newLinkCode(), mode: "open", role: "new", compare: async () => true, signal: controller.signal });
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		controller.abort();
		await assert.rejects(pending, (error: unknown) => error instanceof LinkError && error.reason === "cancelled");
		assert.ok(fresh.connection.online);
	});

	test("a revoked device is dropped by the others and disconnected", async () => {
		const a = await device();
		const b = await device("mobile");
		await link(a, b);
		await until(() => a.directory.trusts(b.keys.identity), "linked");
		await a.directory.revoke(b.keys.identity.deviceId);
		await until(() => b.connection.state.kind === "stopped", "b disconnected");
		const entry = a.directory.current?.devices.find(candidate => candidate.identity.deviceId === b.keys.identity.deviceId);
		assert.ok(entry && entry.revoked && !entry.trusted);
		await assert.rejects(a.directory.revoke(a.keys.identity.deviceId));
	});

	test("a device blocked on nodividin.ee stays trusted by its keys until a revocation is signed", async () => {
		const a = await device();
		const b = await device("mobile");
		await link(a, b);
		await until(() => a.directory.trusts(b.keys.identity), "linked");
		assert.deepStrictEqual(blockedOnServer(a.directory.current!), []);

		relay!.relay.blockDevice("alice", b.keys.identity.deviceId);
		await until(() => b.connection.state.kind === "stopped", "b disconnected");
		assert.ok(b.connection.state.kind === "stopped" && b.connection.state.closeReason === "device revoked");
		await until(() => blockedOnServer(a.directory.current!).length === 1, "a sees the block");
		assert.ok(a.directory.trusts(b.keys.identity), "no signed revocation yet");

		await a.directory.revoke(b.keys.identity.deviceId);
		assert.deepStrictEqual(blockedOnServer(a.directory.current!), []);
		assert.strictEqual(a.directory.trusts(b.keys.identity), false);
	});

	test("forget() drops the account's devices and trust", async () => {
		const a = await device();
		const b = await device("mobile");
		await link(a, b);
		await until(() => a.directory.trusts(b.keys.identity), "linked");
		a.directory.forget();
		assert.strictEqual(a.directory.current, undefined);
		assert.strictEqual(a.directory.trusts(b.keys.identity), false);
		assert.deepStrictEqual(a.directory.trustedIdentities().map(identity => identity.deviceId), [a.keys.identity.deviceId]);
	});
});
