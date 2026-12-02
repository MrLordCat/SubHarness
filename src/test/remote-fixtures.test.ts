import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { importDeviceKeys, openSealed, sealedSize, verifyHello, verifySealed, verifyText, type DeviceKeys, type StoredDeviceKeys } from "../remote/crypto";
import { parseClientFrame, parseRelayFrame, REMOTE_DOMAIN, REMOTE_LIMITS, type SealedBlob, type SignatureContext, type SignedRecord } from "../remote/protocol";

/** The contract fixtures shared with the nodividin relay (scripts/remote-fixtures.mjs writes them). */
const dir = path.resolve(__dirname, "..", "..", "src", "test", "fixtures", "remote");
const read = <T>(name: string): T => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as T;

suite("Remote contract fixtures", () => {
	let devices: { a: DeviceKeys; b: DeviceKeys };
	suiteSetup(async () => {
		const stored = read<{ a: StoredDeviceKeys; b: StoredDeviceKeys }>("devices.json");
		devices = { a: await importDeviceKeys(stored.a), b: await importDeviceKeys(stored.b) };
	});

	test("signatures verify exactly as the fixtures say", async () => {
		const fixture = read<{
			hello: { nonce: string; protocol: number; sig: string; signedText: string; valid: boolean };
			helloWrongProtocol: { nonce: string; protocol: number; sig: string; valid: boolean };
			cases: Array<{ name: string; context: SignatureContext; signer: "a" | "b"; record: SignedRecord; valid: boolean }>;
		}>("signatures.json");
		const { hello, helloWrongProtocol } = fixture;
		assert.strictEqual(hello.signedText, `${REMOTE_DOMAIN}hello\n${hello.nonce}\n${devices.a.identity.deviceId}\n${hello.protocol}`);
		assert.strictEqual(await verifyHello(devices.a.identity, hello.nonce, hello.protocol, hello.sig), hello.valid);
		assert.strictEqual(await verifyHello(devices.a.identity, helloWrongProtocol.nonce, helloWrongProtocol.protocol, helloWrongProtocol.sig), helloWrongProtocol.valid);
		for (const entry of fixture.cases) {
			const signer = devices[entry.signer].identity.signPub;
			assert.strictEqual(await verifyText(signer, entry.context, entry.record.data, entry.record.sig), entry.valid, entry.name);
		}
	});

	test("sealed fixtures verify for their writer, open for their reader, and fit their limits", async () => {
		const fixture = read<{
			writer: Record<string, "a" | "b">; sealed: Record<string, SealedBlob>; sizes: Record<string, number>; plaintexts: Record<string, string>;
			alteredCiphertext: { sealed: SealedBlob; writer: "a" | "b"; valid: boolean };
		}>("sealed.json");
		for (const [name, sealed] of Object.entries(fixture.sealed)) {
			const writer = devices[fixture.writer[name]];
			const reader = fixture.writer[name] === "a" ? devices.b : devices.a;
			const header = await verifySealed(sealed, writer.identity, { kind: name });
			assert.ok(header, name);
			assert.strictEqual((await openSealed(reader, sealed, writer.identity)).text, fixture.plaintexts[name], name);
			assert.strictEqual(sealedSize(sealed), fixture.sizes[name], name);
		}
		assert.ok(fixture.sizes.push <= REMOTE_LIMITS.pushSealedBytes);
		assert.strictEqual(Boolean(await verifySealed(fixture.alteredCiphertext.sealed, devices.a.identity)), fixture.alteredCiphertext.valid);
	});

	test("every frame parses and every invalid frame is rejected", () => {
		const fixture = read<{ client: unknown[]; relay: unknown[]; invalidClient: Array<{ name: string; frame: unknown }>; invalidRelay: Array<{ name: string; frame: unknown }> }>("frames.json");
		const types = (frames: unknown[]) => new Set(frames.map(frame => (frame as { t: string }).t));
		for (const frame of fixture.client) { assert.ok(parseClientFrame(JSON.stringify(frame)), JSON.stringify(frame).slice(0, 80)); }
		for (const frame of fixture.relay) { assert.ok(parseRelayFrame(JSON.stringify(frame)), JSON.stringify(frame).slice(0, 80)); }
		for (const { name, frame } of fixture.invalidClient) { assert.strictEqual(parseClientFrame(JSON.stringify(frame)), undefined, name); }
		for (const { name, frame } of fixture.invalidRelay) { assert.strictEqual(parseRelayFrame(JSON.stringify(frame)), undefined, name); }
		assert.strictEqual(types(fixture.client).size, 19);
		assert.strictEqual(types(fixture.relay).size, 17);
	});
});
