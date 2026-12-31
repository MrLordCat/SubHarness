/**
 * Remote protocol v1: the wire contract between a SubHarness window, the remote client and the relay.
 * Shared by the extension host, the client bundle and the development relay, so it imports nothing from
 * Node or VS Code. Encodings: binary values are base64url without padding; signed records carry the exact
 * JSON text they sign (`data`), so no side has to canonicalize JSON.
 */

export const REMOTE_PROTOCOL_VERSION = 1;
export const REMOTE_MIN_PROTOCOL_VERSION = 1;
export const REMOTE_SUBPROTOCOL = `subharness-remote.${REMOTE_PROTOCOL_VERSION}`;
export const REMOTE_WS_PATH = "/v1/ws";

export const REMOTE_LIMITS = {
	/** One WebSocket text frame, in UTF-8 bytes. */
	frameBytes: 1_048_576,
	/** One sealed blob as stored (the JSON text of SealedBlob). */
	blobBytes: 16 * 1_048_576,
	/** A push payload's sealed JSON text: Expo carries at most 4 KiB of data. */
	pushSealedBytes: 3 * 1024,
	/** What a channel sender keeps for `resume`. */
	channelBufferBytes: 2 * 1_048_576,
	heartbeatMs: 30_000,
	idleTimeoutMs: 75_000,
	helloTimeoutMs: 10_000,
	linkTtlMs: 5 * 60_000,
	/** Failed link.join attempts an account may make in linkJoinWindowMs. */
	linkJoinFailures: 5,
	linkJoinWindowMs: 10 * 60_000,
	/** A channel repeats its handshake after this long or this many frames in one direction. */
	channelRekeyMs: 24 * 60 * 60_000,
	channelRekeyFrames: 2 ** 31,
} as const;

/** WebSocket close codes the relay uses. */
export const REMOTE_CLOSE = {
	/** Credential invalid or expired: refresh it and reconnect. */
	unauthorized: 4401,
	/** No entitlement, the device is revoked, or its id belongs to other keys. */
	forbidden: 4403,
	/** Protocol outside the relay's range; the error frame's `need` names the side to update. */
	unsupportedProtocol: 4426,
	rateLimited: 4429,
} as const;

/** Reasons of a 4403 close that need more than "refused". */
export const REMOTE_CLOSE_REASON = {
	/** Revoked by a signed revocation, or blocked from the account on nodividin.ee. */
	deviceRevoked: "device revoked",
	/** The owner reset Remote on nodividin.ee: devices, records and blobs of the account are gone. */
	accountReset: "account reset",
} as const;

export type RemoteUpdateNeed = "update-extension" | "update-client" | "update-server";

export type RemoteErrorCode =
	| "bad_frame" | "unauthorized" | "forbidden" | "pending_device" | "not_found" | "conflict" | "too_large"
	| "rate_limited" | "unsupported_protocol" | "link_expired" | "link_failed" | "unreachable";

/** Domain-separation prefix of every signature, MAC and key derivation label of protocol v1. */
export const REMOTE_DOMAIN = "subharness-remote/v1/";

/** What a signature is for; the signed bytes are `${REMOTE_DOMAIN}${context}\n${text}` in UTF-8. */
export type SignatureContext =
	| "identity" | "profile" | "endorsement" | "revocation" | "hello" | "sealed"
	| "handshake-initiator" | "handshake-responder";

export type DeviceKind = "vscode" | "mobile" | "web";
export type DeviceState = "pending" | "trusted" | "revoked";

/** A record and its Ed25519 signature; `data` is the JSON text that was signed, kept byte for byte. */
export interface SignedRecord {
	data: string;
	sig: string;
}

export interface DeviceIdentity {
	v: 1;
	/** Random UUID chosen by the device. The relay refuses a second identity with the same id and other keys. */
	deviceId: string;
	kind: DeviceKind;
	/** Raw Ed25519 public key (32 bytes). */
	signPub: string;
	/** Raw X25519 public key (32 bytes). */
	dhPub: string;
	createdAt: number;
}

/** Signed by the device itself, then sealed for the account's trusted devices: the relay never sees the name. */
export interface DeviceProfile {
	v: 1;
	deviceId: string;
	name: string;
	updatedAt: number;
}

/** `by` vouches for the device with exactly these keys. The first device of an account endorses itself. */
export interface DeviceEndorsement {
	v: 1;
	deviceId: string;
	signPub: string;
	dhPub: string;
	by: string;
	at: number;
}

export interface DeviceRevocation {
	v: 1;
	revoke: string;
	by: string;
	at: number;
}

/** Content readable only by the listed devices. `data` is the signed SealedHeader JSON text. */
export interface SealedBlob {
	data: string;
	sig: string;
	/** AES-256-GCM ciphertext of the content. */
	ct: string;
}

export interface SealedReader {
	/** Reader's device id. */
	d: string;
	/** Ephemeral X25519 public key of this wrap. */
	eph: string;
	iv: string;
	/** The content key, wrapped for this reader. */
	k: string;
}

export interface SealedHeader {
	v: 1;
	/** What the content is: "presence", "directory", "chat", "profile", "push". */
	kind: string;
	/** Where it is stored, e.g. `<deviceId>/<projectKey>`; "" when not stored. */
	key: string;
	/** Device that wrote and signed it. */
	writer: string;
	at: number;
	iv: string;
	/** SHA-256 of the ciphertext bytes. */
	ctHash: string;
	readers: SealedReader[];
}

/** A chat of the presence descriptor and of the directory blob. */
export interface RemoteChatSummary {
	id: string;
	title: string;
	state: "idle" | "running" | "approval" | "question";
	updatedAt: number;
	/** Last finished message, plain text, at most 140 characters. */
	preview?: { role: "user" | "assistant"; text: string };
	/** The project whose agent started this task chat. */
	task?: { from: string };
}

export interface RemoteTaskModel {
	id: string;
	label: string;
	useWhen?: string;
	/** Epoch ms until which the model's subscription limit is used up. */
	limitedUntil?: number;
}

/** Sealed content of `presence.set`, and of the `directory` blob. */
export interface PresenceDescriptor {
	projectKey: string;
	project: string;
	machine: string;
	/** `<kind>/<version>`, e.g. "vscode/2.2.0". */
	app: string;
	protocol: number;
	chats: RemoteChatSummary[];
	acceptTasks: "off" | "ask" | "allow";
	taskModels: RemoteTaskModel[];
	/** What the project is, at most 200 characters (since 2.2.2; older readers drop it). */
	about?: string;
	/** Where a task may go (since 2.2.3): a new chat, and with "chat" an existing one. Absent means ["new"]. */
	taskTargets?: RemoteTaskTarget[];
	/** What the window can do (since 2.2.6); a window without the list has what its version brought. */
	features?: string[];
	/** Chat plugins the user shares from this computer (since 2.4.5); another window asks for one with `plugin.get`. */
	plugins?: RemotePluginOffer[];
}

export interface RemotePluginOffer {
	id: string;
	name: string;
	version: string;
	description?: string;
	/** Installed there for every project, or for some. */
	scope: "all" | "project";
}

export const REMOTE_PLUGIN_OFFERS = 30;
export const REMOTE_PLUGIN_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The offers of a descriptor that can be shown; anything malformed is left out. */
export function parsePluginOffers(value: unknown): RemotePluginOffer[] {
	const text = (field: unknown, max: number): field is string => typeof field === "string" && field.length > 0 && field.length <= max;
	return (Array.isArray(value) ? value as unknown[] : []).flatMap(item => isObject(item) && text(item.id, 40) && REMOTE_PLUGIN_ID.test(item.id) && text(item.name, 100) && text(item.version, 40)
		? [{
			id: item.id, name: item.name, version: item.version, scope: item.scope === "all" ? "all" as const : "project" as const,
			...(text(item.description, 300) ? { description: item.description } : {}),
		}]
		: []).slice(0, REMOTE_PLUGIN_OFFERS);
}

export type RemoteTaskTarget = "new" | "chat";

/**
 * What a window can do beyond protocol 1, so a peer knows before it asks: a request an older window does not know
 * goes unanswered until the asker gives up, and a viewer command it does not allow is refused without a word.
 */
export type RemoteFeature = "ping" | "diagnostics" | "task.files" | "task.chat" | "chats.list" | "file.read" | "viewer.files" | "chat.preview" | "chat.images" | "chat.compact" | "chat.manage" | "plugins.share";

/** The release that brought each feature, for windows that do not list theirs (before 2.2.6). */
const FEATURE_SINCE: ReadonlyArray<readonly [RemoteFeature, number]> = [
	["ping", 20202], ["diagnostics", 20202], ["task.files", 20202],
	["task.chat", 20203], ["chats.list", 20203], ["file.read", 20203], ["viewer.files", 20203],
	["chat.preview", 20204],
	["chat.images", 20310],
	["chat.compact", 20311],
	["chat.manage", 20401],
	["plugins.share", 20405],
];

/** Every feature this build has; a window publishes them in its presence. */
export const REMOTE_FEATURES: readonly RemoteFeature[] = FEATURE_SINCE.map(([feature]) => feature);

/**
 * What a window can do: the features it lists that this build knows, else what its version brought. A build
 * without a version (development) is taken to have everything.
 */
export function remoteFeatures(app: string, listed?: readonly string[]): RemoteFeature[] {
	if (listed) {
		return REMOTE_FEATURES.filter(feature => listed.includes(feature));
	}
	const version = /^vscode\/(\d+)\.(\d+)\.(\d+)/.exec(app);
	if (!version) {
		return [...REMOTE_FEATURES];
	}
	const [major, minor, patch] = version.slice(1).map(Number);
	const number = major * 10_000 + minor * 100 + patch;
	return FEATURE_SINCE.filter(([, since]) => number >= since).map(([feature]) => feature);
}

/** "SubHarness 2.2.2" for a window's app string. */
export function appLabel(app: string): string {
	return app.startsWith("vscode/") ? `SubHarness ${app.slice("vscode/".length)}` : app;
}

export interface PresenceEntry {
	endpointId: string;
	deviceId: string;
	kind: DeviceKind;
	/** When the endpoint connected, epoch ms. */
	since: number;
	descriptor?: SealedBlob;
}

export type BlobKind = "directory" | "chat";
export const BLOB_KINDS: readonly BlobKind[] = ["directory", "chat"];

export type PushCategory = "turn_end" | "approval" | "question" | "limit" | "task_request";
export const PUSH_CATEGORIES: readonly PushCategory[] = ["turn_end", "approval", "question", "limit", "task_request"];

export interface BlobInfo {
	kind: BlobKind;
	key: string;
	writer: string;
	size: number;
	updatedAt: number;
}

/**
 * Endpoint-to-endpoint traffic; the relay never opens `body`. `from` is set by the relay. Frames with
 * seq 0 carry the channel handshake (body: base64url of a HandshakeFrame's JSON text); later frames carry
 * channel messages encrypted with the channel keys. A message too large for one frame is split: every part
 * has the same id and seq, and the parts' bodies concatenate to the whole body.
 */
export interface RemoteEnvelope {
	t: "msg";
	id: string;
	from?: string;
	/** An endpoint id, or `device:<deviceId>` for every endpoint of that device. */
	to: string;
	ch: string;
	seq: number;
	part: number;
	parts: number;
	body: string;
}

/** Endpoint → relay. `rid` correlates a request with its `ok`, `error` or response frame. */
export type ClientFrame =
	| { t: "hello"; protocol: number; app: string; identity: SignedRecord; sig: string }
	| { t: "ping" }
	| { t: "device.list"; rid: string }
	| { t: "device.endorse"; rid: string; endorsement: SignedRecord }
	| { t: "device.revoke"; rid: string; revocation: SignedRecord }
	| { t: "device.profile"; rid: string; sealed: SealedBlob }
	| { t: "link.open"; rid: string; linkId: string }
	| { t: "link.join"; rid: string; linkId: string }
	| { t: "link.msg"; linkId: string; body: string }
	| { t: "link.close"; linkId: string }
	| { t: "presence.set"; descriptor: SealedBlob | null }
	| { t: "presence.list"; rid: string }
	/** `data` of all parts concatenated is the JSON text of a SealedBlob; the key must start with `<own deviceId>/`. */
	| { t: "blob.put"; rid: string; kind: BlobKind; key: string; part: number; parts: number; data: string }
	| { t: "blob.get"; rid: string; kind: BlobKind; key: string }
	| { t: "blob.list"; rid: string; kind: BlobKind; prefix: string }
	| { t: "blob.delete"; rid: string; kind: BlobKind; key: string }
	| { t: "push.register"; rid: string; provider: "expo"; token: string }
	| { t: "push.register"; rid: string; provider: "webpush"; subscription: Record<string, unknown> }
	| { t: "push.send"; rid: string; toDevice: string; category: PushCategory; sealed: SealedBlob }
	| RemoteEnvelope;

/** Relay → endpoint. */
export type RelayFrame =
	| { t: "challenge"; nonce: string }
	| { t: "welcome"; endpointId: string; deviceId: string; deviceState: DeviceState; protocol: number; minProtocol: number; serverTime: number }
	| { t: "pong" }
	| {
		t: "devices"; rid?: string; identities: SignedRecord[]; profiles: Array<{ deviceId: string; sealed: SealedBlob }>;
		endorsements: SignedRecord[]; revocations: SignedRecord[]; states: Array<{ deviceId: string; state: DeviceState }>;
	}
	/** The account's device registry changed: list it again. */
	| { t: "device.changed" }
	| { t: "link.opened"; rid: string; linkId: string; expiresAt: number }
	/** Both sides are in the rendezvous; sent to both. */
	| { t: "link.joined"; linkId: string }
	| { t: "link.msg"; linkId: string; body: string }
	| { t: "link.closed"; linkId: string; reason: "closed" | "expired" | "left" }
	| { t: "presence"; rid: string; endpoints: PresenceEntry[] }
	| { t: "presence.changed"; endpoint: PresenceEntry }
	| { t: "presence.left"; endpointId: string }
	| { t: "blob"; rid: string; kind: BlobKind; key: string; part: number; parts: number; data: string }
	| { t: "blobs"; rid: string; items: BlobInfo[] }
	| { t: "ok"; rid: string }
	| { t: "error"; rid?: string; code: RemoteErrorCode; message: string; need?: RemoteUpdateNeed }
	| RemoteEnvelope;

/** Channel handshake, carried in seq-0 envelopes. 1: initiator hello, 2: responder hello and signature, 3: initiator signature. */
export interface HandshakeFrame {
	hs: 1 | 2 | 3;
	/** JSON text of a HandshakeHello (hs 1 and 2). */
	data?: string;
	/** Signature over both hello texts (hs 2 and 3). */
	sig?: string;
}

export interface HandshakeHello {
	v: 1;
	ch: string;
	/** Ephemeral X25519 public key. */
	eph: string;
	nonce: string;
	identity: SignedRecord;
	protocol: number;
	app: string;
}

// ---- Validation -------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const B64U = /^[A-Za-z0-9_-]*$/;

export function isObject(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isUuid(value: unknown): value is string {
	return typeof value === "string" && UUID.test(value);
}

export function isB64u(value: unknown, maxLength = REMOTE_LIMITS.blobBytes * 2): value is string {
	return typeof value === "string" && value.length <= maxLength && B64U.test(value);
}

/** A raw 32-byte key or other 32-byte value in base64url. */
export function isKey32(value: unknown): value is string {
	return typeof value === "string" && value.length === 43 && B64U.test(value);
}

function isText(value: unknown, max = 4096): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= max;
}

function isInt(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

const isRid = (value: unknown): value is string => isText(value, 64);
const isKind = (value: unknown): value is DeviceKind => value === "vscode" || value === "mobile" || value === "web";
const isState = (value: unknown): value is DeviceState => value === "pending" || value === "trusted" || value === "revoked";
const isBlobKind = (value: unknown): value is BlobKind => BLOB_KINDS.includes(value as BlobKind);
const isLinkId = (value: unknown): value is string => isB64u(value, 64) && (value as string).length >= 16;

export function isSignedRecord(value: unknown): value is SignedRecord {
	return isObject(value) && isText(value.data, 64 * 1024) && isB64u(value.sig, 128) && value.sig.length === 86;
}

export function isSealedBlob(value: unknown): value is SealedBlob {
	return isObject(value) && isText(value.data, 256 * 1024) && isB64u(value.sig, 128) && value.sig.length === 86 && isB64u(value.ct);
}

function isPresenceEntry(value: unknown): value is PresenceEntry {
	return isObject(value) && isUuid(value.endpointId) && isUuid(value.deviceId) && isKind(value.kind) && isInt(value.since)
		&& (value.descriptor === undefined || isSealedBlob(value.descriptor));
}

function isEnvelope(value: Json, fromRelay: boolean): boolean {
	return value.t === "msg" && isUuid(value.id) && isUuid(value.ch) && isInt(value.seq) && isInt(value.parts, 1, 64)
		&& isInt(value.part, 0, (value.parts as number) - 1) && isB64u(value.body, REMOTE_LIMITS.frameBytes)
		&& (isUuid(value.to) || (typeof value.to === "string" && value.to.startsWith("device:") && isUuid(value.to.slice(7))))
		&& (fromRelay ? isUuid(value.from) : value.from === undefined);
}

/** A blob key a device may write: its own device id first, then 1–2 segments of safe characters. */
export function isBlobKey(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 200) { return false; }
	const segments = value.split("/");
	return segments.length >= 2 && segments.length <= 3 && isUuid(segments[0])
		&& segments.slice(1).every(segment => /^[A-Za-z0-9_-]{1,64}$/.test(segment));
}

function parse(text: string): Json | undefined {
	if (text.length > REMOTE_LIMITS.frameBytes) { return undefined; }
	try {
		const value: unknown = JSON.parse(text);
		return isObject(value) && typeof value.t === "string" ? value : undefined;
	} catch {
		return undefined;
	}
}

/** Parses and checks a frame an endpoint sent; undefined when it is malformed. */
export function parseClientFrame(text: string): ClientFrame | undefined {
	const frame = parse(text);
	if (!frame) { return undefined; }
	const ok = ((): boolean => {
		switch (frame.t) {
			case "hello": return isInt(frame.protocol, 0, 1000) && isText(frame.app, 64) && isSignedRecord(frame.identity) && isB64u(frame.sig, 128) && frame.sig.length === 86;
			case "ping": return true;
			case "device.list": case "presence.list": return isRid(frame.rid);
			case "device.endorse": return isRid(frame.rid) && isSignedRecord(frame.endorsement);
			case "device.revoke": return isRid(frame.rid) && isSignedRecord(frame.revocation);
			case "device.profile": return isRid(frame.rid) && isSealedBlob(frame.sealed);
			case "link.open": case "link.join": return isRid(frame.rid) && isLinkId(frame.linkId);
			case "link.msg": return isLinkId(frame.linkId) && isText(frame.body, 64 * 1024);
			case "link.close": return isLinkId(frame.linkId);
			case "presence.set": return frame.descriptor === null || isSealedBlob(frame.descriptor);
			case "blob.put": return isRid(frame.rid) && isBlobKind(frame.kind) && isBlobKey(frame.key) && isInt(frame.parts, 1, 64)
				&& isInt(frame.part, 0, (frame.parts as number) - 1) && typeof frame.data === "string";
			case "blob.get": case "blob.delete": return isRid(frame.rid) && isBlobKind(frame.kind) && isBlobKey(frame.key);
			case "blob.list": return isRid(frame.rid) && isBlobKind(frame.kind) && typeof frame.prefix === "string" && frame.prefix.length <= 200;
			case "push.register": return isRid(frame.rid) && (frame.provider === "expo" ? isText(frame.token, 512) : frame.provider === "webpush" && isObject(frame.subscription));
			case "push.send": return isRid(frame.rid) && isUuid(frame.toDevice) && PUSH_CATEGORIES.includes(frame.category as PushCategory) && isSealedBlob(frame.sealed);
			case "msg": return isEnvelope(frame, false);
			default: return false;
		}
	})();
	return ok ? frame as unknown as ClientFrame : undefined;
}

/** Parses and checks a frame the relay sent; undefined when it is malformed. */
export function parseRelayFrame(text: string): RelayFrame | undefined {
	const frame = parse(text);
	if (!frame) { return undefined; }
	const list = (value: unknown, check: (item: unknown) => boolean) => Array.isArray(value) && value.every(check);
	const ok = ((): boolean => {
		switch (frame.t) {
			case "challenge": return isB64u(frame.nonce, 128) && (frame.nonce as string).length >= 22;
			case "welcome": return isUuid(frame.endpointId) && isUuid(frame.deviceId) && isState(frame.deviceState)
				&& isInt(frame.protocol) && isInt(frame.minProtocol) && isInt(frame.serverTime);
			case "pong": case "device.changed": return true;
			case "devices": return (frame.rid === undefined || isRid(frame.rid)) && list(frame.identities, isSignedRecord)
				&& list(frame.profiles, item => isObject(item) && isUuid(item.deviceId) && isSealedBlob(item.sealed))
				&& list(frame.endorsements, isSignedRecord) && list(frame.revocations, isSignedRecord)
				&& list(frame.states, item => isObject(item) && isUuid(item.deviceId) && isState(item.state));
			case "link.opened": return isRid(frame.rid) && isLinkId(frame.linkId) && isInt(frame.expiresAt);
			case "link.joined": return isLinkId(frame.linkId);
			case "link.msg": return isLinkId(frame.linkId) && isText(frame.body, 64 * 1024);
			case "link.closed": return isLinkId(frame.linkId) && (frame.reason === "closed" || frame.reason === "expired" || frame.reason === "left");
			case "presence": return isRid(frame.rid) && list(frame.endpoints, isPresenceEntry);
			case "presence.changed": return isPresenceEntry(frame.endpoint);
			case "presence.left": return isUuid(frame.endpointId);
			case "blob": return isRid(frame.rid) && isBlobKind(frame.kind) && isBlobKey(frame.key) && isInt(frame.parts, 1, 64)
				&& isInt(frame.part, 0, (frame.parts as number) - 1) && typeof frame.data === "string";
			case "blobs": return isRid(frame.rid) && list(frame.items, item => isObject(item) && isBlobKind(item.kind) && isBlobKey(item.key)
				&& isUuid(item.writer) && isInt(item.size) && isInt(item.updatedAt));
			case "ok": return isRid(frame.rid);
			case "error": return (frame.rid === undefined || isRid(frame.rid)) && isText(frame.code, 64) && typeof frame.message === "string"
				&& (frame.need === undefined || frame.need === "update-extension" || frame.need === "update-client" || frame.need === "update-server");
			case "msg": return isEnvelope(frame, true);
			default: return false;
		}
	})();
	return ok ? frame as unknown as RelayFrame : undefined;
}

/** Parses a signed record's data into a typed value; undefined when it is not valid JSON or fails the check. */
export function parseRecordData<T>(data: string, check: (value: Json) => boolean): T | undefined {
	try {
		const value: unknown = JSON.parse(data);
		return isObject(value) && check(value) ? value as T : undefined;
	} catch {
		return undefined;
	}
}

export const checkIdentity = (value: Json): boolean => value.v === 1 && isUuid(value.deviceId) && isKind(value.kind)
	&& isKey32(value.signPub) && isKey32(value.dhPub) && isInt(value.createdAt);
export const checkEndorsement = (value: Json): boolean => value.v === 1 && isUuid(value.deviceId) && isKey32(value.signPub)
	&& isKey32(value.dhPub) && isUuid(value.by) && isInt(value.at);
export const checkRevocation = (value: Json): boolean => value.v === 1 && isUuid(value.revoke) && isUuid(value.by) && isInt(value.at);
export const checkProfile = (value: Json): boolean => value.v === 1 && isUuid(value.deviceId) && isText(value.name, 120) && isInt(value.updatedAt);
export const checkSealedHeader = (value: Json): boolean => value.v === 1 && isText(value.kind, 32) && typeof value.key === "string"
	&& value.key.length <= 200 && isUuid(value.writer) && isInt(value.at) && isB64u(value.iv, 32) && isKey32(value.ctHash)
	&& Array.isArray(value.readers) && value.readers.length >= 1 && value.readers.length <= 64
	&& value.readers.every(reader => isObject(reader) && isUuid(reader.d) && isKey32(reader.eph) && isB64u(reader.iv, 32) && isB64u(reader.k, 128));
export const checkHandshakeHello = (value: Json): boolean => value.v === 1 && isUuid(value.ch) && isKey32(value.eph)
	&& isB64u(value.nonce, 64) && isSignedRecord(value.identity) && isInt(value.protocol, 0, 1000) && isText(value.app, 64);

/** The credential an endpoint passes in its WebSocket subprotocols: `oidc.<access token>` or `ticket.<ws ticket>`. */
export function credentialFromProtocols(offered: readonly string[]): { kind: "oidc" | "ticket"; value: string } | undefined {
	for (const protocol of offered) {
		if (protocol.startsWith("oidc.") && protocol.length > 5) { return { kind: "oidc", value: protocol.slice(5) }; }
		if (protocol.startsWith("ticket.") && protocol.length > 7) { return { kind: "ticket", value: protocol.slice(7) }; }
	}
	return undefined;
}

/** Which side must update when a peer speaks `peer` and this side supports [min, max]; undefined when compatible. */
export function protocolMismatch(peer: number, min: number, max: number): "peer" | "self" | undefined {
	return peer < min ? "peer" : peer > max ? "self" : undefined;
}
