// Writes the remote protocol v1 contract fixtures to src/test/fixtures/remote/. The nodividin relay keeps a
// copy in remote/internal/relay/testdata/ and checks the same signatures and frames. Run after
// `npm run compile`, only when the contract changes: node scripts/remote-fixtures.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const c = require("../out/remote/crypto.js");
const p = require("../out/remote/protocol.js");
const dir = path.resolve(import.meta.dirname, "..", "src", "test", "fixtures", "remote");
mkdirSync(dir, { recursive: true });
const write = (name, value) => writeFileSync(path.join(dir, name), JSON.stringify(value, null, "\t").replace(/\n/g, "\r\n") + "\r\n");

const at = Date.UTC(2026, 11, 1);
const a = await c.createDeviceKeys("vscode", { now: at });
const b = await c.createDeviceKeys("mobile", { now: at + 1 });
const idA = a.identity.deviceId, idB = b.identity.deviceId;
const signedText = (context, text) => `${p.REMOTE_DOMAIN}${context}\n${text}`;

write("devices.json", {
	about: "Two devices with their private keys (JWK, test only). identity.data is the exact signed JSON text; deviceId is a random UUID.",
	a: await c.exportDeviceKeys(a),
	b: await c.exportDeviceKeys(b),
});

const nonce = c.toB64u(c.randomBytes(32));
const helloSig = await c.signHello(a, nonce, 1);
const records = {
	selfEndorsementA: await c.endorseDevice(a, a.identity, at + 10),
	endorsementAB: await c.endorseDevice(a, b.identity, at + 20),
	endorsementBA: await c.endorseDevice(b, a.identity, at + 21),
	revocationAB: await c.revokeDevice(a, idB, at + 30),
};
const tampered = { data: records.endorsementAB.data.replace(String(at + 20), String(at + 21)), sig: records.endorsementAB.sig };
write("signatures.json", {
	about: "Ed25519 over the UTF-8 bytes of signedText = 'subharness-remote/v1/' + context + '\\n' + text. For records, text is record.data. Keys: devices.json identity signPub (raw 32 bytes, base64url).",
	hello: { nonce, protocol: 1, deviceId: idA, sig: helloSig, signedText: signedText("hello", c.helloText(nonce, idA, 1)), valid: true },
	helloWrongProtocol: { nonce, protocol: 2, deviceId: idA, sig: helloSig, signedText: signedText("hello", c.helloText(nonce, idA, 2)), valid: false },
	cases: [
		{ name: "identity a", context: "identity", signer: "a", record: a.signedIdentity, valid: true },
		{ name: "identity b", context: "identity", signer: "b", record: b.signedIdentity, valid: true },
		{ name: "self-endorsement of the first device", context: "endorsement", signer: "a", record: records.selfEndorsementA, valid: true },
		{ name: "a endorses b", context: "endorsement", signer: "a", record: records.endorsementAB, valid: true },
		{ name: "b endorses a (linking is mutual)", context: "endorsement", signer: "b", record: records.endorsementBA, valid: true },
		{ name: "a revokes b", context: "revocation", signer: "a", record: records.revocationAB, valid: true },
		{ name: "altered data", context: "endorsement", signer: "a", record: tampered, valid: false },
		{ name: "signature of another context", context: "revocation", signer: "a", record: records.endorsementAB, valid: false },
		{ name: "wrong signer", context: "endorsement", signer: "b", record: records.endorsementAB, valid: false },
	],
});

const descriptor = {
	projectKey: "Zm9vLXByb2plY3Qta2V5", project: "ai-agent-bridge", machine: "Workstation", app: "vscode/2.2.0", protocol: 1,
	chats: [{ id: "34d42156-f148-4854-a101-167bbfc5bdab", title: "Remote — план", state: "running", updatedAt: at }],
	acceptTasks: "ask", taskModels: [{ id: "codex::gpt-6-luna", label: "GPT-6 Luna", useWhen: "small steps" }],
};
const plaintexts = {
	presence: JSON.stringify(descriptor),
	directory: JSON.stringify(descriptor),
	push: JSON.stringify({ category: "approval", chatId: descriptor.chats[0].id, title: "Run a dangerous command" }),
	profile: JSON.stringify(await c.signRecord(b.signKey, "profile", { v: 1, deviceId: idB, name: "Pixel", updatedAt: at })),
};
const sealed = {
	presence: await c.seal(a, { kind: "presence", now: at }, plaintexts.presence, [b.identity]),
	directory: await c.seal(a, { kind: "directory", key: `${idA}/Zm9vLXByb2plY3Qta2V5`, now: at }, plaintexts.directory, [b.identity]),
	push: await c.seal(a, { kind: "push", now: at }, plaintexts.push, [b.identity]),
	profile: await c.seal(b, { kind: "profile", now: at }, plaintexts.profile, [a.identity]),
};
const ct = c.fromB64u(sealed.directory.ct);
ct[0] ^= 1;
write("sealed.json", {
	about: "Sealed blobs. The relay checks: header (data) parses, header.writer is the sending device, header.kind/key match the frame, the writer's 'sealed' signature over data verifies, and SHA-256(base64url-decoded ct) equals header.ctHash. Readers decrypt with their X25519 key (see src/remote/crypto.ts). Sizes are UTF-8 bytes of JSON.stringify(sealed).",
	writer: { presence: "a", directory: "a", push: "a", profile: "b" },
	sealed,
	sizes: Object.fromEntries(Object.entries(sealed).map(([name, value]) => [name, c.sealedSize(value)])),
	plaintexts,
	alteredCiphertext: { sealed: { ...sealed.directory, ct: c.toB64u(ct) }, writer: "a", valid: false },
});

const uuid = n => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const channel = uuid(3);
const clientFrames = [
	{ t: "hello", protocol: 1, app: "vscode/2.2.0", identity: a.signedIdentity, sig: helloSig },
	{ t: "ping" },
	{ t: "device.list", rid: "r1" },
	{ t: "device.endorse", rid: "r2", endorsement: records.endorsementAB },
	{ t: "device.revoke", rid: "r3", revocation: records.revocationAB },
	{ t: "device.profile", rid: "r4", sealed: sealed.profile },
	{ t: "link.open", rid: "r5", linkId: "bGlua2lkLWxpbmtpZC0x" },
	{ t: "link.join", rid: "r6", linkId: "bGlua2lkLWxpbmtpZC0x" },
	{ t: "link.msg", linkId: "bGlua2lkLWxpbmtpZC0x", body: "{\"data\":\"...\",\"mac\":\"...\"}" },
	{ t: "link.close", linkId: "bGlua2lkLWxpbmtpZC0x" },
	{ t: "presence.set", descriptor: sealed.presence },
	{ t: "presence.set", descriptor: null },
	{ t: "presence.list", rid: "r7" },
	{ t: "blob.put", rid: "r8", kind: "directory", key: `${idA}/Zm9vLXByb2plY3Qta2V5`, part: 0, parts: 1, data: JSON.stringify(sealed.directory) },
	{ t: "blob.get", rid: "r9", kind: "chat", key: `${idA}/Zm9vLXByb2plY3Qta2V5/chat-1` },
	{ t: "blob.list", rid: "r10", kind: "directory", prefix: "" },
	{ t: "blob.delete", rid: "r11", kind: "directory", key: `${idA}/Zm9vLXByb2plY3Qta2V5` },
	{ t: "push.register", rid: "r12", provider: "expo", token: "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]" },
	{ t: "push.register", rid: "r13", provider: "webpush", subscription: { endpoint: "https://push.example/abc", keys: { p256dh: "x", auth: "y" } } },
	{ t: "push.send", rid: "r14", toDevice: idB, category: "approval", sealed: sealed.push },
	{ t: "msg", id: uuid(1), to: uuid(2), ch: channel, seq: 0, part: 0, parts: 1, body: "eyJocyI6MX0" },
	{ t: "msg", id: uuid(4), to: `device:${idB}`, ch: channel, seq: 1, part: 0, parts: 2, body: "QUJD" },
];
const relayFrames = [
	{ t: "challenge", nonce },
	{ t: "welcome", endpointId: uuid(5), deviceId: idA, deviceState: "trusted", protocol: 1, minProtocol: 1, serverTime: at },
	{ t: "pong" },
	{ t: "devices", rid: "r1", identities: [a.signedIdentity, b.signedIdentity], profiles: [{ deviceId: idB, sealed: sealed.profile }], endorsements: [records.selfEndorsementA, records.endorsementAB, records.endorsementBA], revocations: [], states: [{ deviceId: idA, state: "trusted" }, { deviceId: idB, state: "trusted" }] },
	{ t: "device.changed" },
	{ t: "link.opened", rid: "r5", linkId: "bGlua2lkLWxpbmtpZC0x", expiresAt: at + 300_000 },
	{ t: "link.joined", linkId: "bGlua2lkLWxpbmtpZC0x" },
	{ t: "link.msg", linkId: "bGlua2lkLWxpbmtpZC0x", body: "{\"data\":\"...\",\"mac\":\"...\"}" },
	{ t: "link.closed", linkId: "bGlua2lkLWxpbmtpZC0x", reason: "expired" },
	{ t: "presence", rid: "r7", endpoints: [{ endpointId: uuid(5), deviceId: idA, kind: "vscode", since: at, descriptor: sealed.presence }] },
	{ t: "presence.changed", endpoint: { endpointId: uuid(6), deviceId: idB, kind: "mobile", since: at } },
	{ t: "presence.left", endpointId: uuid(6) },
	{ t: "blob", rid: "r9", kind: "directory", key: `${idA}/Zm9vLXByb2plY3Qta2V5`, part: 0, parts: 1, data: JSON.stringify(sealed.directory) },
	{ t: "blobs", rid: "r10", items: [{ kind: "directory", key: `${idA}/Zm9vLXByb2plY3Qta2V5`, writer: idA, size: c.sealedSize(sealed.directory), updatedAt: at }] },
	{ t: "ok", rid: "r2" },
	{ t: "error", rid: "r6", code: "link_failed", message: "No open link with this code." },
	{ t: "error", code: "unsupported_protocol", message: "The relay speaks protocol 1–1.", need: "update-extension" },
	{ t: "msg", id: uuid(1), from: uuid(5), to: uuid(2), ch: channel, seq: 0, part: 0, parts: 1, body: "eyJocyI6MX0" },
];
const invalidClient = [
	["unknown type", { t: "nope" }],
	["hello without sig", { t: "hello", protocol: 1, app: "vscode/2.2.0", identity: a.signedIdentity }],
	["request without rid", { t: "device.list" }],
	["envelope with from", { ...clientFrames.at(-2), from: uuid(5) }],
	["envelope part out of range", { ...clientFrames.at(-2), part: 1, parts: 1 }],
	["envelope body not base64url", { ...clientFrames.at(-2), body: "a+b=" }],
	["blob key not under a device id", { ...clientFrames[13], key: "project/x" }],
	["blob kind unknown", { ...clientFrames[13], kind: "secrets" }],
	["push category unknown", { ...clientFrames[19], category: "marketing" }],
	["link id too short", { t: "link.open", rid: "r", linkId: "abc" }],
];
const invalidRelay = [
	["envelope without from", { ...clientFrames.at(-2) }],
	["welcome with unknown state", { ...relayFrames[1], deviceState: "blocked" }],
	["error with unknown need", { t: "error", code: "x", message: "", need: "update-everything" }],
];
for (const frame of clientFrames) { if (!p.parseClientFrame(JSON.stringify(frame))) { throw new Error(`Client frame does not parse: ${frame.t}`); } }
for (const frame of relayFrames) { if (!p.parseRelayFrame(JSON.stringify(frame))) { throw new Error(`Relay frame does not parse: ${frame.t}`); } }
for (const [name, frame] of invalidClient) { if (p.parseClientFrame(JSON.stringify(frame))) { throw new Error(`Invalid client frame parses: ${name}`); } }
for (const [name, frame] of invalidRelay) { if (p.parseRelayFrame(JSON.stringify(frame))) { throw new Error(`Invalid relay frame parses: ${name}`); } }
write("frames.json", {
	about: "Every control frame and envelope of protocol v1. client: endpoint → relay; relay: relay → endpoint. invalid*: frames that must be rejected (the relay answers error bad_frame).",
	client: clientFrames,
	relay: relayFrames,
	invalidClient: invalidClient.map(([name, frame]) => ({ name, frame })),
	invalidRelay: invalidRelay.map(([name, frame]) => ({ name, frame })),
});
console.log(`Wrote fixtures to ${dir}`);
