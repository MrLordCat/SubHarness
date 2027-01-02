import * as assert from "node:assert";
import {
	addSealedReaders, answerHandshake, ChannelSequenceError, comparisonCode, computeTrust, confirmHandshake, createDeviceKeys,
	decodeHandshake, deriveLinkKeys, encodeHandshake, endorseDevice, exportDeviceKeys, finishHandshake, formatFingerprint, formatLinkCode, fromB64u,
	importDeviceKeys, newLinkCode, newLinkQr, openIdentity, openLinkMessage, openSealed, parseLinkSecret, revokeDevice, seal,
	sealedSize, sealLinkMessage, signHello, signText, startHandshake, toB64u, verifyHello, verifySealed, type DeviceKeys,
} from "../remote/crypto";
import { deflate, inflate } from "../remote/deflate";
import type { DeviceIdentity, SignedRecord } from "../remote/protocol";

const META = { protocol: 1, app: "vscode/2.2.0" };
const trustAll = () => true;

/** Swaps one field of a signed record's JSON without re-signing. */
function tamper(signed: SignedRecord, field: string, value: unknown): SignedRecord {
	return { data: JSON.stringify({ ...JSON.parse(signed.data), [field]: value }), sig: signed.sig };
}

async function handshake(initiator: DeviceKeys, responder: DeviceKeys, channel = globalThis.crypto.randomUUID()) {
	const start = await startHandshake(initiator, channel, META);
	const answer = await answerHandshake(responder, start.frame, { protocol: 1, app: "mobile/2.2.0" }, trustAll);
	const finish = await finishHandshake(start.state, answer.frame, trustAll);
	const responderChannel = await confirmHandshake(answer.state, finish.frame);
	return { initiator: finish.channel, responder: responderChannel };
}

suite("Remote crypto", () => {
	test("base64url round-trips binary data and rejects malformed text", () => {
		const bytes = new Uint8Array(70_000).map((_, index) => index * 31);
		assert.deepStrictEqual(fromB64u(toB64u(bytes)), bytes);
		assert.strictEqual(toB64u(new Uint8Array([251, 255])), "-_8");
		assert.throws(() => fromB64u("a+b"));
		assert.throws(() => fromB64u("abcde"));
	});

	test("a fingerprint is shown as its first 16 characters in groups of four", () => {
		assert.strictEqual(formatFingerprint("AbCdEfGhIjKlMnOpQrSt"), "AbCd EfGh IjKl MnOp");
		assert.strictEqual(formatFingerprint("AbCdEf"), "AbCd Ef");
		assert.strictEqual(formatFingerprint(""), "");
	});

	test("a device identity verifies, survives export and import, and rejects tampering", async () => {
		const keys = await createDeviceKeys("vscode", { now: 1_000 });
		assert.strictEqual(keys.identity.kind, "vscode");
		assert.strictEqual(keys.identity.signPub.length, 43);
		assert.deepStrictEqual(await openIdentity(keys.signedIdentity), keys.identity);
		assert.strictEqual(await openIdentity(tamper(keys.signedIdentity, "kind", "web")), undefined);
		const other = await createDeviceKeys("web");
		assert.strictEqual(await openIdentity(tamper(keys.signedIdentity, "signPub", other.identity.signPub)), undefined);
		const stored = JSON.parse(JSON.stringify(await exportDeviceKeys(keys)));
		const restored = await importDeviceKeys(stored);
		const nonce = toB64u(new Uint8Array(32).fill(7));
		assert.ok(await verifyHello(keys.identity, nonce, 1, await signHello(restored, nonce, 1)));
		await assert.rejects(importDeviceKeys({ ...stored, dh: (await exportDeviceKeys(other)).dh }), /do not match/);
	});

	test("a hello signature binds the nonce, the device and the protocol", async () => {
		const keys = await createDeviceKeys("vscode");
		const nonce = toB64u(new Uint8Array(32).fill(1));
		const sig = await signHello(keys, nonce, 1);
		assert.ok(await verifyHello(keys.identity, nonce, 1, sig));
		assert.ok(!await verifyHello(keys.identity, toB64u(new Uint8Array(32).fill(2)), 1, sig));
		assert.ok(!await verifyHello(keys.identity, nonce, 2, sig));
		assert.ok(!await verifyHello({ ...keys.identity, deviceId: globalThis.crypto.randomUUID() }, nonce, 1, sig));
		assert.ok(!await verifyHello(keys.identity, nonce, 1, "not-a-signature"));
	});

	test("trust follows mutual endorsements and drops revoked devices and what only they vouched for", async () => {
		const [a, b, c] = await Promise.all([createDeviceKeys("vscode"), createDeviceKeys("mobile"), createDeviceKeys("web")]);
		const registry = {
			identities: [a.signedIdentity, b.signedIdentity, c.signedIdentity],
			// a is the first device; a linked b, b linked c; linking endorses both ways.
			endorsements: [
				await endorseDevice(a, a.identity), await endorseDevice(a, b.identity), await endorseDevice(b, a.identity),
				await endorseDevice(b, c.identity), await endorseDevice(c, b.identity),
			],
			revocations: [] as SignedRecord[],
		};
		const ids = (view: { trusted: Map<string, DeviceIdentity> }) => [...view.trusted.keys()].sort();
		const all = [a, b, c].map(keys => keys.identity.deviceId).sort();
		assert.deepStrictEqual(ids(await computeTrust(registry, a.identity)), all);
		assert.deepStrictEqual(ids(await computeTrust(registry, c.identity)), all);
		const revoked = { ...registry, revocations: [await revokeDevice(a, b.identity.deviceId)] };
		const fromA = await computeTrust(revoked, a.identity);
		assert.deepStrictEqual(ids(fromA), [a.identity.deviceId]);
		assert.ok(fromA.revoked.has(b.identity.deviceId));
		assert.ok(!fromA.selfRevoked);
		const fromB = await computeTrust(revoked, b.identity);
		assert.ok(fromB.selfRevoked);
		assert.deepStrictEqual(ids(fromB), [b.identity.deviceId]);
	});

	test("trust ignores what the relay can make: other keys under a known id, unsigned or untrusted endorsements, foreign revocations", async () => {
		const [a, b, intruder] = await Promise.all([createDeviceKeys("vscode"), createDeviceKeys("mobile"), createDeviceKeys("web")]);
		// The intruder claims b's device id with its own keys and endorses itself and a fake twin.
		const twin = await createDeviceKeys("mobile", { deviceId: b.identity.deviceId });
		const registry = {
			identities: [a.signedIdentity, b.signedIdentity, twin.signedIdentity, intruder.signedIdentity],
			endorsements: [
				await endorseDevice(a, b.identity),
				await endorseDevice(intruder, intruder.identity),
				await endorseDevice(intruder, twin.identity),
				tamper(await endorseDevice(a, b.identity), "signPub", twin.identity.signPub),
			],
			revocations: [await revokeDevice(intruder, b.identity.deviceId)],
		};
		const view = await computeTrust(registry, a.identity);
		assert.deepStrictEqual([...view.trusted.keys()].sort(), [a.identity.deviceId, b.identity.deviceId].sort());
		assert.strictEqual(view.trusted.get(b.identity.deviceId)?.signPub, b.identity.signPub);
		assert.strictEqual(view.revoked.size, 0);
	});

	test("a channel handshake gives both sides matching keys and frames must arrive in order", async () => {
		const [a, b] = await Promise.all([createDeviceKeys("vscode"), createDeviceKeys("mobile")]);
		const { initiator, responder } = await handshake(a, b);
		assert.strictEqual(initiator.peer.identity.deviceId, b.identity.deviceId);
		assert.strictEqual(responder.peer.app, "vscode/2.2.0");
		const first = await initiator.seal("привет — 1");
		const second = await initiator.seal("two");
		assert.deepStrictEqual([first.seq, second.seq], [1, 2]);
		await assert.rejects(responder.open(second.seq, second.body), (error: unknown) => error instanceof ChannelSequenceError && error.expected === 1 && error.got === 2);
		assert.strictEqual(await responder.open(first.seq, first.body), "привет — 1");
		await assert.rejects(responder.open(first.seq, first.body), ChannelSequenceError);
		assert.strictEqual(await responder.open(second.seq, second.body), "two");
		const reply = await responder.seal("back");
		assert.strictEqual(await initiator.open(reply.seq, reply.body), "back");
		// A frame does not open in the reverse direction, and an altered frame does not open.
		const next = await initiator.seal("x");
		await assert.rejects(initiator.open(initiator.lastReceived + 1, next.body));
		const bytes = fromB64u(next.body);
		bytes[0] ^= 1;
		await assert.rejects(responder.open(next.seq, toB64u(bytes)));
		assert.strictEqual(await responder.open(next.seq, next.body), "x");
	});

	test("frames are compressed only on request, and a frame that unpacks to too much does not open", async () => {
		const [a, b] = await Promise.all([createDeviceKeys("vscode"), createDeviceKeys("mobile")]);
		const { initiator, responder } = await handshake(a, b);
		const text = JSON.stringify({ t: "host", text: "Сборка прошла, тесты тоже. ".repeat(2_000) });
		const plain = await initiator.seal(text);
		const packed = await initiator.seal(text, true);
		assert.ok(packed.body.length * 20 < plain.body.length, `${packed.body.length} of ${plain.body.length}`);
		assert.strictEqual(await responder.open(plain.seq, plain.body), text);
		assert.strictEqual(await responder.open(packed.seq, packed.body), text);
		const short = await initiator.seal("{}", true);
		assert.strictEqual(short.body.length, toB64u(new Uint8Array(2 + 16)).length, "a short frame stays as it is");
		assert.strictEqual(await responder.open(short.seq, short.body), "{}");
		const random = JSON.stringify(toB64u(globalThis.crypto.getRandomValues(new Uint8Array(30_000))));
		const frame = await initiator.seal(random, true);
		assert.strictEqual(await responder.open(frame.seq, frame.body), random);

		const zeros = await deflate(new Uint8Array(3_000_000));
		assert.ok(zeros.length < 10_000);
		assert.strictEqual((await inflate(zeros, 3_000_000)).length, 3_000_000);
		await assert.rejects(inflate(zeros, 2_999_999), /too large/);
		await assert.rejects(inflate(new Uint8Array([1, 2, 3, 4])));
	});

	test("a handshake fails when a key is swapped on the way or the peer is not trusted", async () => {
		const [a, b, relay] = await Promise.all([createDeviceKeys("vscode"), createDeviceKeys("mobile"), createDeviceKeys("vscode")]);
		const channel = globalThis.crypto.randomUUID();
		const start = await startHandshake(a, channel, META);
		await assert.rejects(answerHandshake(b, start.frame, META, () => false), /not trusted/);
		// The relay replaces the initiator's ephemeral key: the responder signs a transcript the initiator never sent.
		const relayStart = await startHandshake(relay, channel, META);
		const forged = { hs: 1 as const, data: JSON.stringify({ ...JSON.parse(start.frame.data!), eph: JSON.parse(relayStart.frame.data!).eph }) };
		const answer = await answerHandshake(b, forged, META, trustAll);
		await assert.rejects(finishHandshake(start.state, answer.frame, trustAll), /does not verify/);
		// The relay replaces the responder's hello with its own identity signed by itself.
		const genuine = await answerHandshake(b, start.frame, META, trustAll);
		const relayAnswer = await answerHandshake(relay, start.frame, META, trustAll);
		await assert.rejects(finishHandshake(start.state, { ...relayAnswer.frame }, identity => identity.deviceId === b.identity.deviceId), /not trusted/);
		await assert.rejects(finishHandshake(start.state, { ...genuine.frame, sig: relayAnswer.frame.sig }, trustAll), /does not verify/);
		// The third frame must be signed by the initiator over the same transcript.
		const finish = await finishHandshake(start.state, genuine.frame, trustAll);
		await assert.rejects(confirmHandshake(genuine.state, { hs: 3, sig: relayAnswer.frame.sig }), /does not verify/);
		assert.ok(await confirmHandshake(genuine.state, finish.frame));
		assert.deepStrictEqual(decodeHandshake(encodeHandshake(finish.frame)), finish.frame);
		assert.strictEqual(decodeHandshake("not json"), undefined);
	});

	test("sealed content opens only for its readers and only when unaltered", async () => {
		const [writer, reader, stranger] = await Promise.all([createDeviceKeys("vscode"), createDeviceKeys("mobile"), createDeviceKeys("web")]);
		const key = `${writer.identity.deviceId}/project-1/chat-1`;
		const sealed = await seal(writer, { kind: "chat", key, now: 5 }, "секрет — chat", [reader.identity]);
		assert.ok(sealedSize(sealed) > 0);
		assert.strictEqual((await openSealed(reader, sealed, writer.identity, { kind: "chat", key })).text, "секрет — chat");
		assert.strictEqual((await openSealed(writer, sealed, writer.identity)).header.at, 5);
		await assert.rejects(openSealed(stranger, sealed, writer.identity), /not a reader/);
		assert.strictEqual(await verifySealed(sealed, writer.identity, { kind: "directory" }), undefined);
		assert.strictEqual(await verifySealed(sealed, writer.identity, { key: `${writer.identity.deviceId}/other` }), undefined);
		assert.strictEqual(await verifySealed(sealed, reader.identity), undefined);
		const ct = fromB64u(sealed.ct);
		ct[ct.length - 1] ^= 1;
		await assert.rejects(openSealed(reader, { ...sealed, ct: toB64u(ct) }, writer.identity), /does not verify/);
		const header = JSON.parse(sealed.data);
		await assert.rejects(openSealed(reader, { ...sealed, data: JSON.stringify({ ...header, key: "x" }) }, writer.identity), /does not verify/);
		// A stranger who copies a reader's entry to itself and signs the header still cannot unwrap the key.
		const stolen = JSON.stringify({ ...header, writer: stranger.identity.deviceId, readers: [...header.readers, { ...header.readers[1], d: stranger.identity.deviceId }] });
		const forged = { data: stolen, sig: await signText(stranger.signKey, "sealed", stolen), ct: sealed.ct };
		assert.ok(await verifySealed(forged, stranger.identity));
		await assert.rejects(openSealed(stranger, forged, stranger.identity));
	});

	test("readers can be added to sealed content later without re-encrypting it", async () => {
		const [writer, first, later] = await Promise.all([createDeviceKeys("vscode"), createDeviceKeys("mobile"), createDeviceKeys("web")]);
		const sealed = await seal(writer, { kind: "directory", key: `${writer.identity.deviceId}/p` }, "list", [first.identity]);
		await assert.rejects(openSealed(later, sealed, writer.identity));
		const widened = await addSealedReaders(writer, sealed, [first.identity, later.identity]);
		assert.strictEqual(widened.ct, sealed.ct);
		assert.strictEqual(JSON.parse(widened.data).readers.length, 3);
		assert.strictEqual((await openSealed(later, widened, writer.identity)).text, "list");
		assert.strictEqual((await openSealed(first, widened, writer.identity)).text, "list");
		assert.strictEqual(await addSealedReaders(writer, widened, [later.identity]), widened);
	});

	test("link codes parse leniently and both devices derive the same keys and comparison code", async () => {
		const code = newLinkCode();
		assert.match(code.secret, /^[0-9A-HJKMNP-TV-Z]{10}$/);
		const typed = formatLinkCode(code.secret).toLowerCase().replace(/0/g, "o").replace(/1/g, "l");
		assert.deepStrictEqual(parseLinkSecret(` ${typed} `), code);
		assert.strictEqual(parseLinkSecret("ABCDE-FGHIU"), undefined);
		assert.strictEqual(parseLinkSecret("ABCD"), undefined);
		const qr = newLinkQr();
		assert.deepStrictEqual(parseLinkSecret(qr.secret), qr);
		const [newDevice, trustedDevice] = await Promise.all([deriveLinkKeys(code), deriveLinkKeys(parseLinkSecret(typed)!)]);
		assert.strictEqual(newDevice.linkId, trustedDevice.linkId);
		assert.notStrictEqual((await deriveLinkKeys(qr)).linkId, newDevice.linkId);
		const body = await sealLinkMessage(newDevice, "{\"step\":\"hello\"}");
		assert.strictEqual(await openLinkMessage(trustedDevice, body), "{\"step\":\"hello\"}");
		assert.strictEqual(await openLinkMessage(await deriveLinkKeys(newLinkCode()), body), undefined);
		assert.strictEqual(await openLinkMessage(trustedDevice, body.replace("hello", "hellO")), undefined);
		const [a, b, relay] = await Promise.all([createDeviceKeys("web"), createDeviceKeys("vscode"), createDeviceKeys("web")]);
		const shown = await comparisonCode(newDevice, a.signedIdentity, b.signedIdentity);
		assert.match(shown, /^\d{6}$/);
		assert.strictEqual(await comparisonCode(trustedDevice, b.signedIdentity, a.signedIdentity), shown);
		assert.notStrictEqual(await comparisonCode(trustedDevice, relay.signedIdentity, b.signedIdentity), shown);
	});
});
