import * as assert from "node:assert";
import { RemoteConnection } from "../remote/connection";
import { createDeviceKeys, seal, sealedSize, type DeviceKeys } from "../remote/crypto";
import { startDevRelay } from "../remote/dev-relay";
import { DeviceDirectory } from "../remote/devices";
import { openPushPayload, PushSender, type PushNotice } from "../remote/push";
import { REMOTE_LIMITS, type DeviceKind } from "../remote/protocol";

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
}

interface PushState {
	enabled: boolean;
	watching: Set<string>;
	now: () => number;
}

suite("remote push sender", () => {
	let relay: Awaited<ReturnType<typeof startDevRelay>> | undefined;
	const sides: Side[] = [];

	setup(async () => {
		relay = await startDevRelay();
	});

	teardown(async () => {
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
			url: relay!.url, keys, app: `${kind}/test`, retryDelaysMs: [50],
			credentials: { credential: async () => "oidc.alice", refresh: async () => undefined },
		});
		const directory = new DeviceDirectory(connection, keys);
		const created = { keys, connection, directory };
		sides.push(created);
		connection.start();
		await until(() => connection.online, "online");
		await directory.bootstrap();
		return created;
	}

	/** The second device becomes trusted through the first and both come to trust each other. */
	async function link(first: Side, second: Side): Promise<void> {
		await first.directory.endorse(second.keys.identity);
		await until(() => second.directory.current?.selfState === "trusted", "the second device trusted");
		await second.directory.endorse(first.keys.identity);
		await until(() => first.directory.trusts(second.keys.identity) && second.directory.trusts(first.keys.identity), "mutual trust");
	}

	async function pair(): Promise<{ window: Side; phone: Side }> {
		const window = await side("vscode");
		const phone = await side("mobile");
		await link(window, phone);
		return { window, phone };
	}

	function sender(window: Side, state: PushState): PushSender {
		return new PushSender({
			connection: window.connection, keys: window.keys, directory: window.directory,
			ref: () => `${window.keys.identity.deviceId}/project-1`,
			watching: () => state.watching,
			enabled: () => state.enabled,
			now: () => state.now(),
		});
	}

	const notice: PushNotice = {
		category: "turn_end", chatId: "11111111-1111-4111-8111-111111111111",
		title: "Answer ready", text: "The turn has finished.",
	};

	test("a notice reaches the relay sealed for the phone only and opens there", async () => {
		const { window, phone } = await pair();
		// A second window of the account is trusted but must not get phone pushes.
		const otherWindow = await side("vscode");
		await link(window, otherWindow);
		const push = sender(window, { enabled: true, watching: new Set<string>(), now: () => 1_000_000 });

		assert.strictEqual(await push.send(notice), 1);
		assert.strictEqual(relay!.relay.pushes.length, 1);
		const sent = relay!.relay.pushes[0];
		assert.strictEqual(sent.toDevice, phone.keys.identity.deviceId);
		assert.strictEqual(sent.category, "turn_end");

		const opened = await openPushPayload(phone.keys, phone.directory, sent.sealed);
		assert.deepStrictEqual(opened, {
			v: 1, category: "turn_end", ref: `${window.keys.identity.deviceId}/project-1`, at: 1_000_000,
			title: "Answer ready", text: "The turn has finished.", chatId: notice.chatId,
		});
	});

	test("nothing is sent when the setting is off, the phone watches the chat or the window is offline", async () => {
		const { window, phone } = await pair();
		const state: PushState = { enabled: false, watching: new Set<string>(), now: () => 2_000_000 };
		const push = sender(window, state);

		assert.strictEqual(await push.send(notice), 0);
		state.enabled = true;
		state.watching = new Set([phone.keys.identity.deviceId]);
		assert.strictEqual(await push.send(notice), 0);
		state.watching = new Set<string>();
		window.connection.stop();
		assert.strictEqual(await push.send(notice), 0);
		assert.strictEqual(relay!.relay.pushes.length, 0);
	});

	test("the same event is deduped for 15 s and sent again after that", async () => {
		const { window } = await pair();
		let clock = 3_000_000;
		const push = sender(window, { enabled: true, watching: new Set<string>(), now: () => clock });

		assert.strictEqual(await push.send(notice), 1);
		clock += 14_999;
		assert.strictEqual(await push.send(notice), 0);
		clock += 1;
		assert.strictEqual(await push.send(notice), 1);
		assert.strictEqual(relay!.relay.pushes.length, 2);
	});

	test("a very long text is cut until the sealed payload fits a push and still opens", async () => {
		const { window, phone } = await pair();
		const push = sender(window, { enabled: true, watching: new Set<string>(), now: () => 4_000_000 });
		const long: PushNotice = { ...notice, title: "T".repeat(500), text: "🙂".repeat(4_000) };

		assert.strictEqual(await push.send(long), 1);
		const sent = relay!.relay.pushes[0];
		assert.ok(sealedSize(sent.sealed) <= REMOTE_LIMITS.pushSealedBytes);
		const opened = await openPushPayload(phone.keys, phone.directory, JSON.stringify({ sealed: sent.sealed }));
		assert.ok(opened);
		assert.ok(Array.from(opened.title).length <= 100);
		assert.ok(Array.from(opened.text).length < 500);
		assert.ok(opened.text.endsWith("…"));
	});

	test("garbage, altered blobs and blobs from an untrusted device do not open", async () => {
		const { window, phone } = await pair();
		const push = sender(window, { enabled: true, watching: new Set<string>(), now: () => 5_000_000 });
		assert.strictEqual(await push.send(notice), 1);
		const sent = relay!.relay.pushes[0];
		const payload = await openPushPayload(phone.keys, phone.directory, sent.sealed);
		assert.ok(payload);

		assert.strictEqual(await openPushPayload(phone.keys, phone.directory, undefined), undefined);
		assert.strictEqual(await openPushPayload(phone.keys, phone.directory, "{not json"), undefined);
		assert.strictEqual(await openPushPayload(phone.keys, phone.directory, { sealed: "nope" }), undefined);
		const tampered = { ...sent.sealed, ct: `${sent.sealed.ct[0] === "A" ? "B" : "A"}${sent.sealed.ct.slice(1)}` };
		assert.strictEqual(await openPushPayload(phone.keys, phone.directory, tampered), undefined);

		// A valid blob made by a device the phone does not trust.
		const stranger = await createDeviceKeys("mobile");
		const forged = await seal(stranger, { kind: "push", key: "" }, JSON.stringify(payload), [phone.keys.identity]);
		assert.strictEqual(await openPushPayload(phone.keys, phone.directory, { sealed: forged }), undefined);
	});

	test("a relay that refuses push pauses sends for 15 minutes and is tried again after that", async () => {
		await relay!.close();
		const unavailable: { blobs?: boolean; push?: boolean } = { push: true };
		relay = await startDevRelay({ unavailable });
		const { window } = await pair();
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		let clock = 10_000_000;
		const push = new PushSender({
			connection: window.connection, keys: window.keys, directory: window.directory,
			ref: () => `${window.keys.identity.deviceId}/project-1`,
			watching: () => new Set<string>(),
			enabled: () => true,
			now: () => clock,
			log: (event, data) => logs.push({ event, data }),
		});

		assert.strictEqual(await push.send(notice), 0);
		assert.strictEqual(relay!.relay.pushes.length, 0);
		assert.strictEqual(logs.filter(entry => entry.event === "remote.push.unavailable").length, 1);

		// Inside the pause nothing is sent, and the refusal is not logged again.
		clock += 15 * 60_000 - 1;
		assert.strictEqual(await push.send(notice), 0);
		assert.strictEqual(logs.filter(entry => entry.event === "remote.push.unavailable").length, 1);

		// After the pause the relay is asked again; this one now accepts push.
		clock += 1;
		unavailable.push = false;
		assert.strictEqual(await push.send(notice), 1);
		assert.strictEqual(relay!.relay.pushes.length, 1);
	});
});
