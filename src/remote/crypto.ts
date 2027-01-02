/**
 * Remote protocol v1 cryptography on WebCrypto only (X25519, Ed25519, HKDF-SHA256, AES-256-GCM, HMAC, PBKDF2),
 * so the same module runs in the extension host and in the remote client. Every signature, MAC and key
 * label starts with REMOTE_DOMAIN and names its purpose, so a value made for one purpose never verifies for
 * another.
 */
import { deflate, DEFLATE_MIN_BYTES, inflate, INFLATED_MAX_BYTES } from "./deflate";
import {
	checkEndorsement, checkHandshakeHello, checkIdentity, checkRevocation, checkSealedHeader, isObject, parseRecordData,
	REMOTE_DOMAIN, REMOTE_LIMITS,
	type DeviceEndorsement, type DeviceIdentity, type DeviceKind, type DeviceRevocation, type HandshakeFrame, type HandshakeHello,
	type SealedBlob, type SealedHeader, type SealedReader, type SignatureContext, type SignedRecord,
} from "./protocol";

type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const subtle = (): SubtleCrypto => globalThis.crypto.subtle;

// ---- Encoding ---------------------------------------------------------------------------------------------

export function toB64u(value: Uint8Array | ArrayBuffer): string {
	const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64u(text: string): Bytes {
	if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) { throw new Error("Invalid base64url value."); }
	const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - text.length % 4) % 4));
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) { bytes[index] = binary.charCodeAt(index); }
	return bytes;
}

export function randomBytes(length: number): Bytes {
	return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

const utf8 = (text: string): Bytes => encoder.encode(text);

async function sha256(bytes: Bytes): Promise<Bytes> {
	return new Uint8Array(await subtle().digest("SHA-256", bytes));
}

export async function sha256B64u(text: string): Promise<string> {
	return toB64u(await sha256(utf8(text)));
}

// ---- Keys and signatures ----------------------------------------------------------------------------------

const publicKeys = new Map<string, Promise<CryptoKey>>();

/** Imports a raw public key once; a bounded cache keeps the relay's repeated checks cheap. */
function importPublic(raw: string, algorithm: "Ed25519" | "X25519"): Promise<CryptoKey> {
	const cacheKey = `${algorithm}:${raw}`;
	let key = publicKeys.get(cacheKey);
	if (!key) {
		if (publicKeys.size >= 512) { publicKeys.clear(); }
		key = subtle().importKey("raw", fromB64u(raw), { name: algorithm }, true, algorithm === "Ed25519" ? ["verify"] : []);
		key.catch(() => publicKeys.delete(cacheKey));
		publicKeys.set(cacheKey, key);
	}
	return key;
}

function signingBytes(context: SignatureContext, text: string): Bytes {
	return utf8(`${REMOTE_DOMAIN}${context}\n${text}`);
}

export async function signText(key: CryptoKey, context: SignatureContext, text: string): Promise<string> {
	return toB64u(await subtle().sign({ name: "Ed25519" }, key, signingBytes(context, text)));
}

/** False for a bad signature, a bad key or malformed input; never throws. */
export async function verifyText(signPub: string, context: SignatureContext, text: string, sig: string): Promise<boolean> {
	try {
		const signature = fromB64u(sig);
		if (signature.length !== 64) { return false; }
		return await subtle().verify({ name: "Ed25519" }, await importPublic(signPub, "Ed25519"), signature, signingBytes(context, text));
	} catch {
		return false;
	}
}

export async function signRecord(key: CryptoKey, context: SignatureContext, record: object): Promise<SignedRecord> {
	const data = JSON.stringify(record);
	return { data, sig: await signText(key, context, data) };
}

async function deriveX25519(privateKey: CryptoKey, peerPub: string): Promise<Bytes> {
	const peer = await importPublic(peerPub, "X25519");
	return new Uint8Array(await subtle().deriveBits({ name: "X25519", public: peer }, privateKey, 256));
}

async function hkdf(secret: Bytes, salt: Bytes, info: string, bits: number): Promise<Bytes> {
	const key = await subtle().importKey("raw", secret, "HKDF", false, ["deriveBits"]);
	return new Uint8Array(await subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: utf8(`${REMOTE_DOMAIN}${info}`) }, key, bits));
}

const aesKey = (raw: Bytes): Promise<CryptoKey> => subtle().importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);

async function aesEncrypt(key: CryptoKey, iv: Bytes, plain: Bytes, aad: string): Promise<Bytes> {
	return new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: utf8(aad) }, key, plain));
}

async function aesDecrypt(key: CryptoKey, iv: Bytes, cipher: Bytes, aad: string): Promise<Bytes> {
	return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv, additionalData: utf8(aad) }, key, cipher));
}

// ---- Devices ----------------------------------------------------------------------------------------------

/** A device's long-term keys and its self-signed identity. */
export interface DeviceKeys {
	identity: DeviceIdentity;
	signedIdentity: SignedRecord;
	signKey: CryptoKey;
	dhKey: CryptoKey;
}

/** What SecretStorage (or SecureStore) keeps: the signed identity and both private keys as JWK. */
export interface StoredDeviceKeys {
	v: 1;
	identity: SignedRecord;
	sign: JsonWebKey;
	dh: JsonWebKey;
}

export async function createDeviceKeys(kind: DeviceKind, options: { deviceId?: string; now?: number } = {}): Promise<DeviceKeys> {
	const sign = await subtle().generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
	const dh = await subtle().generateKey({ name: "X25519" }, true, ["deriveBits"]) as CryptoKeyPair;
	const identity: DeviceIdentity = {
		v: 1,
		deviceId: options.deviceId ?? globalThis.crypto.randomUUID(),
		kind,
		signPub: toB64u(await subtle().exportKey("raw", sign.publicKey)),
		dhPub: toB64u(await subtle().exportKey("raw", dh.publicKey)),
		createdAt: options.now ?? Date.now(),
	};
	return { identity, signedIdentity: await signRecord(sign.privateKey, "identity", identity), signKey: sign.privateKey, dhKey: dh.privateKey };
}

export async function exportDeviceKeys(keys: DeviceKeys): Promise<StoredDeviceKeys> {
	return { v: 1, identity: keys.signedIdentity, sign: await subtle().exportKey("jwk", keys.signKey), dh: await subtle().exportKey("jwk", keys.dhKey) };
}

/** Restores stored keys; throws when the identity does not verify or does not belong to the private keys. */
export async function importDeviceKeys(stored: StoredDeviceKeys, extractable = true): Promise<DeviceKeys> {
	const identity = await openIdentity(stored.identity);
	if (!identity || stored.sign.x !== identity.signPub || stored.dh.x !== identity.dhPub) {
		throw new Error("Stored remote device keys do not match their identity.");
	}
	return {
		identity,
		signedIdentity: stored.identity,
		signKey: await subtle().importKey("jwk", stored.sign, { name: "Ed25519" }, extractable, ["sign"]),
		dhKey: await subtle().importKey("jwk", stored.dh, { name: "X25519" }, extractable, ["deriveBits"]),
	};
}

/** The identity of a self-signed record; undefined when it is malformed or its signature does not verify. */
export async function openIdentity(signed: SignedRecord): Promise<DeviceIdentity | undefined> {
	const identity = parseRecordData<DeviceIdentity>(signed.data, checkIdentity);
	return identity && await verifyText(identity.signPub, "identity", signed.data, signed.sig) ? identity : undefined;
}

/** SHA-256 of the identity's signed text: what the user compares when in doubt about a device. */
export function deviceFingerprint(signed: SignedRecord): Promise<string> {
	return sha256B64u(signed.data);
}

/** The first 16 characters of a base64url fingerprint in groups of four, as the site shows it. */
export function formatFingerprint(fingerprint: string): string {
	return fingerprint.slice(0, 16).replace(/(.{4})/g, "$1 ").trim();
}

export function endorseDevice(keys: DeviceKeys, device: DeviceIdentity, now = Date.now()): Promise<SignedRecord> {
	const record: DeviceEndorsement = { v: 1, deviceId: device.deviceId, signPub: device.signPub, dhPub: device.dhPub, by: keys.identity.deviceId, at: now };
	return signRecord(keys.signKey, "endorsement", record);
}

export function revokeDevice(keys: DeviceKeys, deviceId: string, now = Date.now()): Promise<SignedRecord> {
	const record: DeviceRevocation = { v: 1, revoke: deviceId, by: keys.identity.deviceId, at: now };
	return signRecord(keys.signKey, "revocation", record);
}

export function helloText(nonce: string, deviceId: string, protocol: number): string {
	return `${nonce}\n${deviceId}\n${protocol}`;
}

/** `sig` of the hello frame: proves the device key to the relay for this connection's challenge. */
export function signHello(keys: DeviceKeys, nonce: string, protocol: number): Promise<string> {
	return signText(keys.signKey, "hello", helloText(nonce, keys.identity.deviceId, protocol));
}

export function verifyHello(identity: DeviceIdentity, nonce: string, protocol: number, sig: string): Promise<boolean> {
	return verifyText(identity.signPub, "hello", helloText(nonce, identity.deviceId, protocol), sig);
}

/** Endorsement data and its signer, without checking the signature. */
export function readEndorsement(signed: SignedRecord): DeviceEndorsement | undefined {
	return parseRecordData<DeviceEndorsement>(signed.data, checkEndorsement);
}

export function readRevocation(signed: SignedRecord): DeviceRevocation | undefined {
	return parseRecordData<DeviceRevocation>(signed.data, checkRevocation);
}

// ---- Trust ------------------------------------------------------------------------------------------------

export interface DeviceRegistry {
	identities: readonly SignedRecord[];
	endorsements: readonly SignedRecord[];
	revocations: readonly SignedRecord[];
}

export interface TrustView {
	/** Devices this device trusts, itself included, by id. */
	trusted: Map<string, DeviceIdentity>;
	revoked: Set<string>;
	/** A trusted device revoked this one: it must stop using remote access. */
	selfRevoked: boolean;
}

/**
 * Which devices `self` trusts: itself, and every device endorsed (with exactly its keys) by a device it
 * trusts. Linking makes both devices endorse each other, so trust spreads both ways. A revocation signed by
 * a trusted device removes its target, and trust is computed again without it; nothing the relay adds
 * without a trusted signature can change the result.
 */
export async function computeTrust(registry: DeviceRegistry, self: DeviceIdentity): Promise<TrustView> {
	const variants = new Map<string, DeviceIdentity[]>();
	for (const signed of registry.identities) {
		const identity = await openIdentity(signed);
		if (!identity || identity.deviceId === self.deviceId) { continue; }
		const list = variants.get(identity.deviceId) ?? [];
		if (!list.some(known => known.signPub === identity.signPub && known.dhPub === identity.dhPub)) { list.push(identity); }
		variants.set(identity.deviceId, list);
	}
	variants.set(self.deviceId, [self]);
	const endorsements = registry.endorsements.flatMap(signed => {
		const record = readEndorsement(signed);
		return record ? [{ record, signed }] : [];
	});
	const revocations = registry.revocations.flatMap(signed => {
		const record = readRevocation(signed);
		return record ? [{ record, signed }] : [];
	});
	const verified = new Map<string, boolean>();
	const verify = async (signerPub: string, context: SignatureContext, signed: SignedRecord): Promise<boolean> => {
		const cacheKey = `${signerPub}:${signed.sig}`;
		let ok = verified.get(cacheKey);
		if (ok === undefined) {
			ok = await verifyText(signerPub, context, signed.data, signed.sig);
			verified.set(cacheKey, ok);
		}
		return ok;
	};
	const closure = async (revoked: Set<string>): Promise<Map<string, DeviceIdentity>> => {
		const trusted = new Map<string, DeviceIdentity>([[self.deviceId, self]]);
		for (let grew = true; grew;) {
			grew = false;
			for (const { record, signed } of endorsements) {
				const signer = trusted.get(record.by);
				if (!signer || trusted.has(record.deviceId) || revoked.has(record.deviceId) || revoked.has(record.by)) { continue; }
				const identity = variants.get(record.deviceId)?.find(known => known.signPub === record.signPub && known.dhPub === record.dhPub);
				if (identity && await verify(signer.signPub, "endorsement", signed)) {
					trusted.set(identity.deviceId, identity);
					grew = true;
				}
			}
		}
		return trusted;
	};
	const revoked = new Set<string>();
	let trusted = await closure(revoked);
	for (let grew = true; grew;) {
		grew = false;
		for (const { record, signed } of revocations) {
			const signer = trusted.get(record.by);
			if (!signer || revoked.has(record.revoke) || !await verify(signer.signPub, "revocation", signed)) { continue; }
			revoked.add(record.revoke);
			grew = true;
		}
		if (grew) { trusted = await closure(revoked); }
	}
	if (revoked.has(self.deviceId)) {
		return { trusted: new Map([[self.deviceId, self]]), revoked, selfRevoked: true };
	}
	return { trusted, revoked, selfRevoked: false };
}

// ---- Channels ---------------------------------------------------------------------------------------------

export function encodeHandshake(frame: HandshakeFrame): string {
	return toB64u(utf8(JSON.stringify(frame)));
}

export function decodeHandshake(body: string): HandshakeFrame | undefined {
	try {
		const value: unknown = JSON.parse(decoder.decode(fromB64u(body)));
		if (!isObject(value) || (value.hs !== 1 && value.hs !== 2 && value.hs !== 3)) { return undefined; }
		if (value.data !== undefined && typeof value.data !== "string") { return undefined; }
		if (value.sig !== undefined && typeof value.sig !== "string") { return undefined; }
		return value as unknown as HandshakeFrame;
	} catch {
		return undefined;
	}
}

export interface ChannelPeer {
	identity: DeviceIdentity;
	protocol: number;
	app: string;
}

/** Decides whether a peer device may open a channel; the caller passes its current TrustView. */
export type TrustCheck = (identity: DeviceIdentity) => boolean;

export interface HandshakeMeta {
	protocol: number;
	app: string;
}

export interface InitiatorState {
	keys: DeviceKeys;
	channel: string;
	eph: CryptoKeyPair;
	hello: string;
}

export interface ResponderState {
	channel: string;
	transcript: string;
	peer: ChannelPeer;
	sendKey: CryptoKey;
	receiveKey: CryptoKey;
}

/** Thrown for a frame that does not continue the channel's sequence; `got > expected` means frames were lost. */
export class ChannelSequenceError extends Error {
	constructor(readonly expected: number, readonly got: number) {
		super(got < expected ? `Channel frame ${got} was already received.` : `Channel frames ${expected}–${got - 1} are missing.`);
	}
}

/**
 * An established channel. Frames are numbered from 1 in each direction; the number is the AES-GCM nonce and
 * part of the additional data, and a frame is accepted only as the next one, so a replayed, reordered or
 * dropped frame is detected.
 */
export class SecureChannel {
	private sent = 0;
	private received = 0;
	readonly openedAt: number;

	constructor(
		readonly id: string,
		readonly peer: ChannelPeer,
		private readonly sendKey: CryptoKey,
		private readonly receiveKey: CryptoKey,
		now = Date.now(),
	) {
		this.openedAt = now;
	}

	/** The last frame number received in order; `resume {after}` asks the peer for what follows. */
	get lastReceived(): number {
		return this.received;
	}

	get lastSent(): number {
		return this.sent;
	}

	/** `compress` only when the peer said it accepts compressed frames. */
	async seal(text: string, compress = false): Promise<{ seq: number; body: string }> {
		const seq = ++this.sent;
		const plain = compress ? await packFrame(utf8(text)) : utf8(text);
		return { seq, body: toB64u(await aesEncrypt(this.sendKey, frameNonce(seq), plain, frameAad(this.id, seq))) };
	}

	async open(seq: number, body: string): Promise<string> {
		if (!Number.isSafeInteger(seq) || seq !== this.received + 1) { throw new ChannelSequenceError(this.received + 1, seq); }
		const plain = await aesDecrypt(this.receiveKey, frameNonce(seq), fromB64u(body), frameAad(this.id, seq));
		const text = decoder.decode(plain[0] === DEFLATED_FRAME ? await inflate(plain.subarray(1)) : plain);
		this.received = seq;
		return text;
	}

	needsRekey(now = Date.now()): boolean {
		return now - this.openedAt >= REMOTE_LIMITS.channelRekeyMs || this.sent >= REMOTE_LIMITS.channelRekeyFrames;
	}
}

/** First byte of a compressed frame; the JSON text of a plain one never starts with it. */
const DEFLATED_FRAME = 0;

async function packFrame(plain: Bytes): Promise<Bytes> {
	if (plain.length < DEFLATE_MIN_BYTES || plain.length > INFLATED_MAX_BYTES) { return plain; }
	const packed = await deflate(plain);
	if (packed.length + 1 >= plain.length) { return plain; }
	const frame = new Uint8Array(packed.length + 1);
	frame[0] = DEFLATED_FRAME;
	frame.set(packed, 1);
	return frame;
}

function frameNonce(seq: number): Bytes {
	const nonce = new Uint8Array(12);
	new DataView(nonce.buffer).setBigUint64(4, BigInt(seq));
	return nonce;
}

const frameAad = (channel: string, seq: number): string => `${REMOTE_DOMAIN}frame\n${channel}\n${seq}`;

async function helloFor(keys: DeviceKeys, channel: string, eph: CryptoKeyPair, meta: HandshakeMeta): Promise<string> {
	const hello: HandshakeHello = {
		v: 1, ch: channel, eph: toB64u(await subtle().exportKey("raw", eph.publicKey)), nonce: toB64u(randomBytes(16)),
		identity: keys.signedIdentity, protocol: meta.protocol, app: meta.app,
	};
	return JSON.stringify(hello);
}

async function readHello(data: string | undefined, channel: string | undefined, trusts: TrustCheck): Promise<{ hello: HandshakeHello; peer: ChannelPeer }> {
	const hello = data === undefined ? undefined : parseRecordData<HandshakeHello>(data, checkHandshakeHello);
	if (!hello || (channel !== undefined && hello.ch !== channel)) { throw new Error("Malformed channel handshake."); }
	const identity = await openIdentity(hello.identity);
	if (!identity) { throw new Error("The peer's identity does not verify."); }
	if (!trusts(identity)) { throw new Error(`Device ${identity.deviceId} is not trusted.`); }
	return { hello, peer: { identity, protocol: hello.protocol, app: hello.app } };
}

/** Initiator to responder (i2r) and responder to initiator (r2i) keys of one handshake. */
async function channelKeys(ephPrivate: CryptoKey, peerEph: string, transcript: string): Promise<{ i2r: CryptoKey; r2i: CryptoKey }> {
	const shared = await deriveX25519(ephPrivate, peerEph);
	const bits = await hkdf(shared, await sha256(utf8(transcript)), "channel", 512);
	return { i2r: await aesKey(bits.slice(0, 32)), r2i: await aesKey(bits.slice(32, 64)) };
}

/** Step 1, initiator: a fresh ephemeral key and the initiator's hello. */
export async function startHandshake(keys: DeviceKeys, channel: string, meta: HandshakeMeta): Promise<{ frame: HandshakeFrame; state: InitiatorState }> {
	const eph = await subtle().generateKey({ name: "X25519" }, false, ["deriveBits"]) as CryptoKeyPair;
	const hello = await helloFor(keys, channel, eph, meta);
	return { frame: { hs: 1, data: hello }, state: { keys, channel, eph, hello } };
}

/** Step 2, responder: checks the initiator, answers with its own hello signed over both hellos. */
export async function answerHandshake(keys: DeviceKeys, frame: HandshakeFrame, meta: HandshakeMeta, trusts: TrustCheck): Promise<{ frame: HandshakeFrame; state: ResponderState }> {
	if (frame.hs !== 1) { throw new Error("Expected the first handshake frame."); }
	const { hello, peer } = await readHello(frame.data, undefined, trusts);
	const eph = await subtle().generateKey({ name: "X25519" }, false, ["deriveBits"]) as CryptoKeyPair;
	const answer = await helloFor(keys, hello.ch, eph, meta);
	const transcript = `${frame.data}\n${answer}`;
	const { i2r, r2i } = await channelKeys(eph.privateKey, hello.eph, transcript);
	return {
		frame: { hs: 2, data: answer, sig: await signText(keys.signKey, "handshake-responder", transcript) },
		state: { channel: hello.ch, transcript, peer, sendKey: r2i, receiveKey: i2r },
	};
}

/** Step 3, initiator: checks the responder's signature, signs the transcript and opens the channel. */
export async function finishHandshake(state: InitiatorState, frame: HandshakeFrame, trusts: TrustCheck): Promise<{ frame: HandshakeFrame; channel: SecureChannel }> {
	if (frame.hs !== 2 || frame.sig === undefined) { throw new Error("Expected the second handshake frame."); }
	const { hello, peer } = await readHello(frame.data, state.channel, trusts);
	const transcript = `${state.hello}\n${frame.data}`;
	if (!await verifyText(peer.identity.signPub, "handshake-responder", transcript, frame.sig)) {
		throw new Error("The responder's handshake signature does not verify.");
	}
	const { i2r, r2i } = await channelKeys(state.eph.privateKey, hello.eph, transcript);
	return {
		frame: { hs: 3, sig: await signText(state.keys.signKey, "handshake-initiator", transcript) },
		channel: new SecureChannel(state.channel, peer, i2r, r2i),
	};
}

/** Step 3, responder: checks the initiator's signature and opens the channel. */
export async function confirmHandshake(state: ResponderState, frame: HandshakeFrame): Promise<SecureChannel> {
	if (frame.hs !== 3 || frame.sig === undefined
		|| !await verifyText(state.peer.identity.signPub, "handshake-initiator", state.transcript, frame.sig)) {
		throw new Error("The initiator's handshake signature does not verify.");
	}
	return new SecureChannel(state.channel, state.peer, state.sendKey, state.receiveKey);
}

// ---- Sealed blobs -----------------------------------------------------------------------------------------

export interface SealTarget {
	kind: string;
	/** Storage key, "" for content that is not stored (presence, push). */
	key?: string;
	now?: number;
}

const contentAad = (kind: string, key: string): string => `${REMOTE_DOMAIN}sealed\n${kind}\n${key}`;
const wrapAad = (kind: string, key: string, deviceId: string): string => `${REMOTE_DOMAIN}wrap\n${kind}\n${key}\n${deviceId}`;

async function wrapFor(contentKey: Bytes, reader: DeviceIdentity, kind: string, key: string): Promise<SealedReader> {
	const eph = await subtle().generateKey({ name: "X25519" }, true, ["deriveBits"]) as CryptoKeyPair;
	const ephPub = toB64u(await subtle().exportKey("raw", eph.publicKey));
	const shared = await deriveX25519(eph.privateKey, reader.dhPub);
	const wrapKey = await aesKey(await hkdf(shared, utf8(`${ephPub}.${reader.dhPub}`), "wrap", 256));
	const iv = randomBytes(12);
	const wrapped = await aesEncrypt(wrapKey, iv, contentKey, wrapAad(kind, key, reader.deviceId));
	return { d: reader.deviceId, eph: ephPub, iv: toB64u(iv), k: toB64u(wrapped) };
}

async function unwrap(reader: DeviceKeys, header: SealedHeader): Promise<Bytes> {
	const entry = header.readers.find(candidate => candidate.d === reader.identity.deviceId);
	if (!entry) { throw new Error("This device is not a reader of the sealed content."); }
	const shared = await deriveX25519(reader.dhKey, entry.eph);
	const wrapKey = await aesKey(await hkdf(shared, utf8(`${entry.eph}.${reader.identity.dhPub}`), "wrap", 256));
	return aesDecrypt(wrapKey, fromB64u(entry.iv), fromB64u(entry.k), wrapAad(header.kind, header.key, reader.identity.deviceId));
}

function uniqueReaders(readers: readonly DeviceIdentity[]): DeviceIdentity[] {
	const seen = new Set<string>();
	return readers.filter(reader => !seen.has(reader.deviceId) && seen.add(reader.deviceId));
}

/** Encrypts text for the readers (the writer is always one) and signs the header with the writer's key. */
export async function seal(writer: DeviceKeys, target: SealTarget, text: string, readers: readonly DeviceIdentity[]): Promise<SealedBlob> {
	const kind = target.kind, key = target.key ?? "";
	const contentKey = randomBytes(32);
	const iv = randomBytes(12);
	const ct = await aesEncrypt(await aesKey(contentKey), iv, utf8(text), contentAad(kind, key));
	const header: SealedHeader = {
		v: 1, kind, key, writer: writer.identity.deviceId, at: target.now ?? Date.now(), iv: toB64u(iv), ctHash: toB64u(await sha256(ct)),
		readers: await Promise.all(uniqueReaders([writer.identity, ...readers]).map(reader => wrapFor(contentKey, reader, kind, key))),
	};
	const data = JSON.stringify(header);
	return { data, sig: await signText(writer.signKey, "sealed", data), ct: toB64u(ct) };
}

/** The header when the writer's signature and the ciphertext hash check out; the relay can call this too. */
export async function verifySealed(sealed: SealedBlob, writer: DeviceIdentity, expect: { kind?: string; key?: string } = {}): Promise<SealedHeader | undefined> {
	const header = parseRecordData<SealedHeader>(sealed.data, checkSealedHeader);
	if (!header || header.writer !== writer.deviceId) { return undefined; }
	if ((expect.kind !== undefined && header.kind !== expect.kind) || (expect.key !== undefined && header.key !== expect.key)) { return undefined; }
	if (!await verifyText(writer.signPub, "sealed", sealed.data, sealed.sig)) { return undefined; }
	try {
		return toB64u(await sha256(fromB64u(sealed.ct))) === header.ctHash ? header : undefined;
	} catch {
		return undefined;
	}
}

/** Checks and decrypts sealed content for this device; throws when it is forged, altered or not for it. */
export async function openSealed(reader: DeviceKeys, sealed: SealedBlob, writer: DeviceIdentity, expect: { kind?: string; key?: string } = {}): Promise<{ header: SealedHeader; text: string }> {
	const header = await verifySealed(sealed, writer, expect);
	if (!header) { throw new Error("Sealed content does not verify."); }
	const contentKey = await unwrap(reader, header);
	const plain = await aesDecrypt(await aesKey(contentKey), fromB64u(header.iv), fromB64u(sealed.ct), contentAad(header.kind, header.key));
	return { header, text: decoder.decode(plain) };
}

/** Lets more devices read content this device sealed, for example a device linked later; the ciphertext stays. */
export async function addSealedReaders(writer: DeviceKeys, sealed: SealedBlob, readers: readonly DeviceIdentity[]): Promise<SealedBlob> {
	const header = await verifySealed(sealed, writer.identity);
	if (!header) { throw new Error("Sealed content does not verify."); }
	const added = uniqueReaders(readers).filter(reader => !header.readers.some(entry => entry.d === reader.deviceId));
	if (added.length === 0) { return sealed; }
	const contentKey = await unwrap(writer, header);
	const next: SealedHeader = { ...header, readers: [...header.readers, ...await Promise.all(added.map(reader => wrapFor(contentKey, reader, header.kind, header.key)))] };
	const data = JSON.stringify(next);
	return { data, sig: await signText(writer.signKey, "sealed", data), ct: sealed.ct };
}

/** Size of sealed content as it travels and is stored (UTF-8 bytes of its JSON text). */
export function sealedSize(sealed: SealedBlob): number {
	return utf8(JSON.stringify(sealed)).length;
}

// ---- Linking ----------------------------------------------------------------------------------------------

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LINK_QR_PREFIX = "SHLINK1.";
const LINK_ITERATIONS = 200_000;

export interface LinkSecret {
	kind: "code" | "qr";
	secret: string;
}

/** A 10-character code (50 random bits) the new device shows and the user types on a trusted device. */
export function newLinkCode(): LinkSecret {
	return { kind: "code", secret: [...randomBytes(10)].map(byte => CROCKFORD[byte & 31]).join("") };
}

/** QR content with a 128-bit secret, for linking with a camera. */
export function newLinkQr(): LinkSecret {
	return { kind: "qr", secret: `${LINK_QR_PREFIX}${toB64u(randomBytes(16))}` };
}

export function formatLinkCode(code: string): string {
	return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** Reads a typed code (any case, spaces and dashes, O for 0 and I or L for 1) or a scanned QR text. */
export function parseLinkSecret(input: string): LinkSecret | undefined {
	const text = input.trim();
	if (text.startsWith(LINK_QR_PREFIX)) {
		const secret = text.slice(LINK_QR_PREFIX.length);
		return secret.length === 22 && /^[A-Za-z0-9_-]+$/.test(secret) ? { kind: "qr", secret: text } : undefined;
	}
	const code = text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
	return code.length === 10 && [...code].every(character => CROCKFORD.includes(character)) ? { kind: "code", secret: code } : undefined;
}

export interface LinkKeys {
	/** Rendezvous id the relay sees; it cannot be turned back into the secret within the link's lifetime. */
	linkId: string;
	macKey: CryptoKey;
	sasKey: CryptoKey;
}

/** Both devices derive the same keys from the secret; PBKDF2 makes guessing a 50-bit code from the link id impractical. */
export async function deriveLinkKeys(link: LinkSecret): Promise<LinkKeys> {
	const password = await subtle().importKey("raw", utf8(link.secret), "PBKDF2", false, ["deriveBits"]);
	const bits = new Uint8Array(await subtle().deriveBits(
		{ name: "PBKDF2", hash: "SHA-256", salt: utf8(`${REMOTE_DOMAIN}link-${link.kind}`), iterations: LINK_ITERATIONS }, password, 512,
	));
	const hmac = (raw: Bytes) => subtle().importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
	return { linkId: toB64u(bits.slice(0, 16)), macKey: await hmac(bits.slice(16, 40)), sasKey: await hmac(bits.slice(40, 64)) };
}

const linkMacText = (linkId: string, data: string): Bytes => utf8(`${REMOTE_DOMAIN}link\n${linkId}\n${data}`);

/** The body of a link.msg: the message and a MAC only the two devices holding the secret can make. */
export async function sealLinkMessage(keys: LinkKeys, data: string): Promise<string> {
	const mac = toB64u(await subtle().sign("HMAC", keys.macKey, linkMacText(keys.linkId, data)));
	return JSON.stringify({ data, mac });
}

/** The message of a link.msg body, or undefined when its MAC does not verify. */
export async function openLinkMessage(keys: LinkKeys, body: string): Promise<string | undefined> {
	try {
		const value: unknown = JSON.parse(body);
		if (!isObject(value) || typeof value.data !== "string" || typeof value.mac !== "string") { return undefined; }
		return await subtle().verify("HMAC", keys.macKey, fromB64u(value.mac), linkMacText(keys.linkId, value.data)) ? value.data : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The 6-digit code both devices show before the trusted one endorses the new one. It depends on both
 * identities and on the link secret, so a relay that swapped an identity cannot make the codes match.
 */
export async function comparisonCode(keys: LinkKeys, first: SignedRecord, second: SignedRecord): Promise<string> {
	const [a, b] = [first.data, second.data].sort();
	const mac = new Uint8Array(await subtle().sign("HMAC", keys.sasKey, utf8(`${REMOTE_DOMAIN}sas\n${a}\n${b}`)));
	const value = new DataView(mac.buffer).getUint32(0) % 1_000_000;
	return value.toString().padStart(6, "0");
}
