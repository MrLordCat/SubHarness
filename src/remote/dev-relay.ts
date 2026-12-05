/**
 * In-memory relay for remote protocol v1, for development and tests: the same control frames, checks and
 * close codes as the nodividin relay, without a database or push delivery. `oidc.<name>` and `ticket.<name>`
 * credentials sign in as account <name> unless `authenticate` says otherwise.
 */
import { openIdentity, randomBytes, readEndorsement, readRevocation, toB64u, verifyHello, verifySealed, verifyText } from "./crypto";
import {
	credentialFromProtocols, isSealedBlob, parseClientFrame, REMOTE_CLOSE, REMOTE_CLOSE_REASON, REMOTE_LIMITS,
	REMOTE_MIN_PROTOCOL_VERSION,
	REMOTE_PROTOCOL_VERSION, REMOTE_WS_PATH,
	type BlobInfo, type BlobKind, type ClientFrame, type DeviceIdentity, type DeviceState, type PresenceEntry, type PushCategory,
	type RelayFrame, type RemoteEnvelope, type RemoteErrorCode, type SealedBlob, type SignedRecord,
} from "./protocol";
import { startWsServer } from "./ws-server";

export interface RelayConnection {
	send(text: string): void;
	close(code: number, reason: string): void;
}

export interface DevRelayOptions {
	/** Account of a credential; undefined closes with 4401. Default: the credential's value is the account. */
	authenticate?(credential: { kind: "oidc" | "ticket"; value: string }): string | undefined;
	minProtocol?: number;
	maxProtocol?: number;
	now?: () => number;
	log?: (event: string, data: Record<string, unknown>) => void;
	/** Messages an endpoint may send per second before it is closed with 4429 (default 200). */
	messagesPerSecond?: number;
	/** Sign-in fields of GET /v1/config; without them the dev relay advertises no sign-in. */
	config?: { issuer?: string; clientId?: string };
	/** Answers blob.* (or push.*) with forbidden, like a relay that has not shipped them yet. */
	unavailable?: { blobs?: boolean; push?: boolean };
	/** Storage limits; the production relay's values are the defaults. */
	blobLimits?: { accountBytes?: number; accountBlobs?: number; listBytes?: number; uploadIdleMs?: number };
}

interface Device {
	identity: DeviceIdentity;
	signed: SignedRecord;
	state: DeviceState;
	profile?: SealedBlob;
}

interface Link {
	id: string;
	opener: Endpoint;
	joiner?: Endpoint;
	expiresAt: number;
}

interface Account {
	name: string;
	devices: Map<string, Device>;
	endorsements: SignedRecord[];
	revocations: SignedRecord[];
	blobs: Map<string, { info: BlobInfo; text: string }>;
	push: Map<string, Record<string, unknown>>;
	links: Map<string, Link>;
	joinFailures: number[];
}

interface Endpoint {
	id: string;
	conn: RelayConnection;
	account: Account;
	nonce: string;
	since: number;
	lastSeen: number;
	device?: Device;
	descriptor?: SealedBlob;
	closed: boolean;
	uploads: Map<string, { kind: BlobKind; key: string; parts: number; data: string[]; size: number; lastPartAt: number }>;
	rate: { second: number; count: number };
	queue: Promise<void>;
}

/** A push the dev relay would have delivered. */
export interface DevRelayPush {
	account: string;
	toDevice: string;
	category: PushCategory;
	size: number;
	/** What the phone would decrypt; kept so tests can open it. */
	sealed: SealedBlob;
}

const encoder = new TextEncoder();
/** A blob answer part carries at most this many bytes of `data`, cut at a character boundary. */
const BLOB_PART_BYTES = 900_000;
/** Blob storage of one account, as the production relay limits it. */
const ACCOUNT_BYTES = 512 * 1_048_576;
const ACCOUNT_BLOBS = 4_096;
/** An unfinished upload without a new part for this long is dropped. */
const UPLOAD_IDLE_MS = 60_000;
/** Unfinished blob.put uploads one connection may run at once. */
const UPLOADS_PER_CONNECTION = 2;
/** Where a relay publishes its sign-in configuration. */
const CONFIG_PATH = "/v1/config";

/** Splits text into parts of at most `maxBytes` UTF-8 bytes, never inside a character. */
function splitUtf8(text: string, maxBytes: number): string[] {
	const parts: string[] = [];
	let chars: string[] = [];
	let size = 0;
	for (const character of text) {
		const code = character.codePointAt(0)!;
		const bytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
		if (size + bytes > maxBytes && chars.length > 0) {
			parts.push(chars.join(""));
			chars = [];
			size = 0;
		}
		chars.push(character);
		size += bytes;
	}
	if (chars.length > 0 || parts.length === 0) { parts.push(chars.join("")); }
	return parts;
}

export class DevRelay {
	private readonly accounts = new Map<string, Account>();
	private readonly endpoints = new Map<string, Endpoint>();
	readonly pushes: DevRelayPush[] = [];
	private readonly now: () => number;
	private readonly minProtocol: number;
	private readonly maxProtocol: number;
	private readonly blobLimits: { accountBytes: number; accountBlobs: number; listBytes: number; uploadIdleMs: number };

	constructor(private readonly options: DevRelayOptions = {}) {
		this.now = options.now ?? Date.now;
		this.minProtocol = options.minProtocol ?? REMOTE_MIN_PROTOCOL_VERSION;
		this.maxProtocol = options.maxProtocol ?? REMOTE_PROTOCOL_VERSION;
		this.blobLimits = {
			accountBytes: options.blobLimits?.accountBytes ?? ACCOUNT_BYTES,
			accountBlobs: options.blobLimits?.accountBlobs ?? ACCOUNT_BLOBS,
			listBytes: options.blobLimits?.listBytes ?? REMOTE_LIMITS.frameBytes,
			uploadIdleMs: options.blobLimits?.uploadIdleMs ?? UPLOAD_IDLE_MS,
		};
	}

	/** Starts a connection: sends the challenge; returns the handlers the transport calls. */
	connect(conn: RelayConnection, offeredProtocols: readonly string[]): { message(text: string): void; closed(): void } {
		const credential = credentialFromProtocols(offeredProtocols);
		const name = credential && (this.options.authenticate ? this.options.authenticate(credential) : credential.value);
		if (!name) {
			conn.close(REMOTE_CLOSE.unauthorized, "credential required");
			return { message: () => undefined, closed: () => undefined };
		}
		const account = this.account(name);
		const now = this.now();
		const endpoint: Endpoint = {
			id: globalThis.crypto.randomUUID(), conn, account, nonce: toB64u(randomBytes(32)), since: now, lastSeen: now, closed: false,
			uploads: new Map(), rate: { second: Math.floor(now / 1000), count: 0 }, queue: Promise.resolve(),
		};
		this.endpoints.set(endpoint.id, endpoint);
		this.send(endpoint, { t: "challenge", nonce: endpoint.nonce });
		return {
			// Frames run one after another, so envelopes keep their order through the async checks.
			message: text => {
				endpoint.queue = endpoint.queue.then(() => this.receive(endpoint, text)).catch(error => {
					this.log("remote.relay.handler_failed", { message: error instanceof Error ? error.message : String(error) });
				});
			},
			closed: () => this.drop(endpoint),
		};
	}

	/** Closes idle connections and expires links; startDevRelay calls it every few seconds. */
	sweep(): void {
		const now = this.now();
		for (const endpoint of this.endpoints.values()) {
			for (const [rid, upload] of [...endpoint.uploads]) {
				if (now - upload.lastPartAt >= this.blobLimits.uploadIdleMs) { endpoint.uploads.delete(rid); }
			}
			const limit = endpoint.device ? REMOTE_LIMITS.idleTimeoutMs : REMOTE_LIMITS.helloTimeoutMs;
			if (now - endpoint.lastSeen >= limit) { this.close(endpoint, 1001, endpoint.device ? "idle" : "no hello"); }
		}
		for (const account of this.accounts.values()) {
			for (const link of account.links.values()) {
				if (now >= link.expiresAt) { this.endLink(account, link, "expired", undefined); }
			}
		}
	}

	/** Account state for tests. */
	deviceState(account: string, deviceId: string): DeviceState | undefined {
		return this.accounts.get(account)?.devices.get(deviceId)?.state;
	}

	/**
	 * Test hook: the owner blocked the device on nodividin.ee. Unlike a signed revocation, no revocation record is
	 * stored; its connections close, and its blobs and push registration are deleted.
	 */
	blockDevice(accountName: string, deviceId: string): void {
		const account = this.accounts.get(accountName);
		const device = account?.devices.get(deviceId);
		if (!account || !device) { return; }
		device.state = "revoked";
		for (const [stored, blob] of [...account.blobs]) {
			if (blob.info.key.startsWith(`${deviceId}/`)) { account.blobs.delete(stored); }
		}
		account.push.delete(deviceId);
		this.log("remote.relay.blocked", { account: accountName, deviceId });
		for (const endpoint of [...this.endpoints.values()]) {
			if (endpoint.device === device) { this.close(endpoint, REMOTE_CLOSE.forbidden, REMOTE_CLOSE_REASON.deviceRevoked); }
		}
		this.notifyDevicesChanged(account);
	}

	/** Test hook: the owner reset Remote on nodividin.ee; every connection closes and the account starts empty. */
	resetAccount(accountName: string): void {
		const account = this.accounts.get(accountName);
		if (!account) { return; }
		this.accounts.delete(accountName);
		this.log("remote.relay.reset", { account: accountName });
		for (const endpoint of [...this.endpoints.values()]) {
			if (endpoint.account === account) { this.close(endpoint, REMOTE_CLOSE.forbidden, REMOTE_CLOSE_REASON.accountReset); }
		}
	}

	private account(name: string): Account {
		let account = this.accounts.get(name);
		if (!account) {
			account = { name, devices: new Map(), endorsements: [], revocations: [], blobs: new Map(), push: new Map(), links: new Map(), joinFailures: [] };
			this.accounts.set(name, account);
		}
		return account;
	}

	private async receive(endpoint: Endpoint, text: string): Promise<void> {
		if (endpoint.closed) { return; }
		const now = this.now();
		endpoint.lastSeen = now;
		const second = Math.floor(now / 1000);
		if (second !== endpoint.rate.second) { endpoint.rate = { second, count: 0 }; }
		if (++endpoint.rate.count > (this.options.messagesPerSecond ?? 200)) {
			this.fail(endpoint, undefined, "rate_limited", "Too many messages.");
			this.close(endpoint, REMOTE_CLOSE.rateLimited, "rate limit");
			return;
		}
		if (encoder.encode(text).length > REMOTE_LIMITS.frameBytes) {
			this.fail(endpoint, undefined, "too_large", "Frame over 1 MiB.");
			this.close(endpoint, 1009, "frame too large");
			return;
		}
		const frame = parseClientFrame(text);
		if (!frame) {
			this.fail(endpoint, undefined, "bad_frame", "Malformed frame.");
			return;
		}
		if (!endpoint.device) {
			if (frame.t !== "hello") {
				this.fail(endpoint, undefined, "bad_frame", "The first frame must be hello.");
				this.close(endpoint, 1008, "hello expected");
				return;
			}
			await this.hello(endpoint, frame);
			return;
		}
		const device = endpoint.device;
		if (device.state === "revoked") {
			this.close(endpoint, REMOTE_CLOSE.forbidden, REMOTE_CLOSE_REASON.deviceRevoked);
			return;
		}
		const rid = "rid" in frame ? frame.rid : undefined;
		const pendingAllowed = frame.t === "ping" || frame.t === "device.list" || frame.t === "device.profile" || frame.t === "device.endorse"
			|| frame.t.startsWith("link.");
		if (device.state !== "trusted" && !pendingAllowed) {
			this.fail(endpoint, rid, "pending_device", "This device must be linked by a trusted device first.");
			return;
		}
		// The production relay ships live chats first; offline blobs and push come later.
		if ((frame.t.startsWith("blob.") && this.options.unavailable?.blobs)
			|| (frame.t.startsWith("push.") && this.options.unavailable?.push)) {
			this.fail(endpoint, rid, "forbidden", "not available on this relay yet");
			return;
		}
		switch (frame.t) {
			case "hello": this.fail(endpoint, undefined, "bad_frame", "Already said hello."); return;
			case "ping": this.send(endpoint, { t: "pong" }); return;
			case "device.list": this.send(endpoint, this.devicesFrame(endpoint.account, frame.rid)); return;
			case "device.endorse": await this.endorse(endpoint, device, frame.rid, frame.endorsement); return;
			case "device.revoke": await this.revoke(endpoint, device, frame.rid, frame.revocation); return;
			case "device.profile":
				if (!await verifySealed(frame.sealed, device.identity, { kind: "profile", key: "" })) {
					this.fail(endpoint, frame.rid, "bad_frame", "The profile does not verify.");
					return;
				}
				device.profile = frame.sealed;
				this.ok(endpoint, frame.rid);
				this.notifyDevicesChanged(endpoint.account);
				return;
			case "link.open": this.openLink(endpoint, frame.rid, frame.linkId); return;
			case "link.join": this.joinLink(endpoint, frame.rid, frame.linkId); return;
			case "link.msg": {
				const link = endpoint.account.links.get(frame.linkId);
				const other = link && (link.opener === endpoint ? link.joiner : link.joiner === endpoint ? link.opener : undefined);
				if (!other) {
					this.fail(endpoint, undefined, "link_failed", "No such link with another device.");
					return;
				}
				this.send(other, { t: "link.msg", linkId: frame.linkId, body: frame.body });
				return;
			}
			case "link.close": {
				const link = endpoint.account.links.get(frame.linkId);
				if (link && (link.opener === endpoint || link.joiner === endpoint)) { this.endLink(endpoint.account, link, "closed", endpoint); }
				return;
			}
			case "presence.set":
				if (frame.descriptor && !await verifySealed(frame.descriptor, device.identity, { kind: "presence", key: "" })) {
					this.fail(endpoint, undefined, "bad_frame", "The presence descriptor does not verify.");
					return;
				}
				endpoint.descriptor = frame.descriptor ?? undefined;
				this.broadcast(endpoint.account, { t: "presence.changed", endpoint: this.presenceEntry(endpoint) }, endpoint);
				return;
			case "presence.list":
				this.send(endpoint, { t: "presence", rid: frame.rid, endpoints: this.trustedEndpoints(endpoint.account).map(entry => this.presenceEntry(entry)) });
				return;
			case "blob.put": await this.putBlob(endpoint, device, frame); return;
			case "blob.get": this.getBlob(endpoint, frame.rid, frame.kind, frame.key); return;
			case "blob.list": {
				const items = [...endpoint.account.blobs.values()].map(blob => blob.info).filter(info => info.kind === frame.kind && info.key.startsWith(frame.prefix));
				const answer: RelayFrame = { t: "blobs", rid: frame.rid, items };
				if (encoder.encode(JSON.stringify(answer)).length > this.blobLimits.listBytes) {
					this.fail(endpoint, frame.rid, "too_large", "The blob list is over 1 MiB; use a longer prefix.");
					return;
				}
				this.send(endpoint, answer);
				return;
			}
			case "blob.delete":
				if (!frame.key.startsWith(`${device.identity.deviceId}/`)) {
					this.fail(endpoint, frame.rid, "forbidden", "A device deletes only its own blobs.");
					return;
				}
				endpoint.account.blobs.delete(`${frame.kind}:${frame.key}`);
				this.ok(endpoint, frame.rid);
				return;
			case "push.register":
				endpoint.account.push.set(device.identity.deviceId, frame.provider === "expo" ? { provider: "expo", token: frame.token } : { provider: "webpush", subscription: frame.subscription });
				this.ok(endpoint, frame.rid);
				return;
			case "push.send": await this.sendPush(endpoint, device, frame); return;
			case "msg": this.route(endpoint, frame); return;
		}
	}

	private async hello(endpoint: Endpoint, frame: Extract<ClientFrame, { t: "hello" }>): Promise<void> {
		const identity = await openIdentity(frame.identity);
		if (frame.protocol < this.minProtocol || frame.protocol > this.maxProtocol) {
			const need = frame.protocol > this.maxProtocol ? "update-server" : identity?.kind === "vscode" ? "update-extension" : "update-client";
			this.send(endpoint, { t: "error", code: "unsupported_protocol", message: `The relay speaks protocol ${this.minProtocol}–${this.maxProtocol}.`, need });
			this.close(endpoint, REMOTE_CLOSE.unsupportedProtocol, need);
			return;
		}
		if (!identity || !await verifyHello(identity, endpoint.nonce, frame.protocol, frame.sig)) {
			this.fail(endpoint, undefined, "forbidden", "The hello signature does not verify.");
			this.close(endpoint, REMOTE_CLOSE.forbidden, "bad signature");
			return;
		}
		const account = endpoint.account;
		let device = account.devices.get(identity.deviceId);
		if (device && (device.identity.signPub !== identity.signPub || device.identity.dhPub !== identity.dhPub)) {
			this.fail(endpoint, undefined, "conflict", "This device id belongs to other keys.");
			this.close(endpoint, REMOTE_CLOSE.forbidden, "device id conflict");
			return;
		}
		if (device?.state === "revoked") {
			this.close(endpoint, REMOTE_CLOSE.forbidden, REMOTE_CLOSE_REASON.deviceRevoked);
			return;
		}
		const added = !device;
		if (!device) {
			device = { identity, signed: frame.identity, state: "pending" };
			account.devices.set(identity.deviceId, device);
		}
		endpoint.device = device;
		this.log("remote.relay.hello", { account: account.name, deviceId: identity.deviceId, state: device.state, endpointId: endpoint.id });
		this.send(endpoint, {
			t: "welcome", endpointId: endpoint.id, deviceId: identity.deviceId, deviceState: device.state,
			protocol: this.maxProtocol, minProtocol: this.minProtocol, serverTime: this.now(),
		});
		if (added) { this.notifyDevicesChanged(account, endpoint); }
		if (device.state === "trusted") { this.broadcast(account, { t: "presence.changed", endpoint: this.presenceEntry(endpoint) }, endpoint); }
	}

	private async endorse(endpoint: Endpoint, device: Device, rid: string, signed: SignedRecord): Promise<void> {
		const account = endpoint.account;
		const record = readEndorsement(signed);
		const target = record && account.devices.get(record.deviceId);
		if (!record || !target || target.identity.signPub !== record.signPub || target.identity.dhPub !== record.dhPub) {
			this.fail(endpoint, rid, "not_found", "The endorsement names no registered device with these keys.");
			return;
		}
		// A device submits only its own endorsements, signed with its own key.
		if (record.by !== device.identity.deviceId || !await verifyText(device.identity.signPub, "endorsement", signed.data, signed.sig)) {
			this.fail(endpoint, rid, "forbidden", "The endorsement is not signed by this device.");
			return;
		}
		const selfEndorsement = record.deviceId === record.by;
		const anyTrusted = [...account.devices.values()].some(candidate => candidate.state === "trusted");
		if (selfEndorsement && anyTrusted) {
			this.fail(endpoint, rid, "forbidden", "Only the first device of an account endorses itself.");
			return;
		}
		// A pending device endorses only itself, and only as the account's first device.
		if (!selfEndorsement && device.state !== "trusted") {
			this.fail(endpoint, rid, "pending_device", "This device must be linked by a trusted device first.");
			return;
		}
		if (!account.endorsements.some(known => known.sig === signed.sig)) { account.endorsements.push(signed); }
		if (target.state === "pending" && (selfEndorsement || device.state === "trusted")) {
			target.state = "trusted";
			this.log("remote.relay.trusted", { account: account.name, deviceId: target.identity.deviceId, by: record.by });
			for (const other of this.endpoints.values()) {
				if (other.device === target) { this.broadcast(account, { t: "presence.changed", endpoint: this.presenceEntry(other) }, other); }
			}
		}
		this.ok(endpoint, rid);
		this.notifyDevicesChanged(account);
	}

	private async revoke(endpoint: Endpoint, device: Device, rid: string, signed: SignedRecord): Promise<void> {
		const account = endpoint.account;
		const record = readRevocation(signed);
		const target = record && account.devices.get(record.revoke);
		if (!record || !target) {
			this.fail(endpoint, rid, "not_found", "No such device.");
			return;
		}
		if (record.by !== device.identity.deviceId || !await verifyText(device.identity.signPub, "revocation", signed.data, signed.sig)) {
			this.fail(endpoint, rid, "forbidden", "The revocation is not signed by this device.");
			return;
		}
		target.state = "revoked";
		account.revocations.push(signed);
		account.push.delete(target.identity.deviceId);
		this.log("remote.relay.revoked", { account: account.name, deviceId: target.identity.deviceId, by: record.by });
		this.ok(endpoint, rid);
		for (const other of [...this.endpoints.values()]) {
			if (other.device === target) { this.close(other, REMOTE_CLOSE.forbidden, REMOTE_CLOSE_REASON.deviceRevoked); }
		}
		this.notifyDevicesChanged(account);
	}

	private openLink(endpoint: Endpoint, rid: string, linkId: string): void {
		const account = endpoint.account;
		if (account.links.has(linkId)) {
			this.fail(endpoint, rid, "conflict", "This link id is in use.");
			return;
		}
		const link: Link = { id: linkId, opener: endpoint, expiresAt: this.now() + REMOTE_LIMITS.linkTtlMs };
		account.links.set(linkId, link);
		this.send(endpoint, { t: "link.opened", rid, linkId, expiresAt: link.expiresAt });
	}

	private joinLink(endpoint: Endpoint, rid: string, linkId: string): void {
		const account = endpoint.account;
		const now = this.now();
		account.joinFailures = account.joinFailures.filter(at => now - at < REMOTE_LIMITS.linkJoinWindowMs);
		if (account.joinFailures.length >= REMOTE_LIMITS.linkJoinFailures) {
			this.fail(endpoint, rid, "rate_limited", "Too many failed link attempts; wait a few minutes.");
			return;
		}
		const link = account.links.get(linkId);
		if (!link || link.joiner || link.opener === endpoint || now >= link.expiresAt) {
			account.joinFailures.push(now);
			this.fail(endpoint, rid, "link_failed", "No open link with this code.");
			return;
		}
		link.joiner = endpoint;
		this.ok(endpoint, rid);
		this.send(link.opener, { t: "link.joined", linkId });
		this.send(endpoint, { t: "link.joined", linkId });
	}

	private endLink(account: Account, link: Link, reason: "closed" | "expired" | "left", by: Endpoint | undefined): void {
		account.links.delete(link.id);
		for (const party of [link.opener, link.joiner]) {
			if (party && party !== by) { this.send(party, { t: "link.closed", linkId: link.id, reason }); }
		}
	}

	private async putBlob(endpoint: Endpoint, device: Device, frame: Extract<ClientFrame, { t: "blob.put" }>): Promise<void> {
		if (!frame.key.startsWith(`${device.identity.deviceId}/`)) {
			this.fail(endpoint, frame.rid, "forbidden", "A device writes only blobs under its own device id.");
			return;
		}
		let upload = endpoint.uploads.get(frame.rid);
		if (frame.part === 0) {
			if (!upload && endpoint.uploads.size >= UPLOADS_PER_CONNECTION) {
				this.fail(endpoint, frame.rid, "rate_limited", "Too many uploads at once.");
				return;
			}
			upload = { kind: frame.kind, key: frame.key, parts: frame.parts, data: [], size: 0, lastPartAt: this.now() };
			endpoint.uploads.set(frame.rid, upload);
		}
		if (!upload || upload.kind !== frame.kind || upload.key !== frame.key || upload.parts !== frame.parts || upload.data.length !== frame.part) {
			endpoint.uploads.delete(frame.rid);
			this.fail(endpoint, frame.rid, "bad_frame", "Blob parts must arrive in order.");
			return;
		}
		upload.lastPartAt = this.now();
		upload.data.push(frame.data);
		upload.size += encoder.encode(frame.data).length;
		if (upload.size > REMOTE_LIMITS.blobBytes) {
			endpoint.uploads.delete(frame.rid);
			this.fail(endpoint, frame.rid, "too_large", "Blob over 16 MiB.");
			return;
		}
		if (upload.data.length < upload.parts) { return; }
		endpoint.uploads.delete(frame.rid);
		const text = upload.data.join("");
		let sealed: unknown;
		try { sealed = JSON.parse(text); } catch { sealed = undefined; }
		if (!isSealedBlob(sealed) || !await verifySealed(sealed, device.identity, { kind: upload.kind, key: upload.key })) {
			this.fail(endpoint, frame.rid, "bad_frame", "The blob does not verify.");
			return;
		}
		const stored = `${upload.kind}:${upload.key}`;
		const usage = this.blobUsage(endpoint.account, stored);
		if (usage.bytes + upload.size > this.blobLimits.accountBytes) {
			this.fail(endpoint, frame.rid, "too_large", "Remote storage of this account is full.");
			return;
		}
		if (usage.count + 1 > this.blobLimits.accountBlobs) {
			this.fail(endpoint, frame.rid, "too_large", "This account stores too many blobs.");
			return;
		}
		endpoint.account.blobs.set(stored, {
			info: { kind: upload.kind, key: upload.key, writer: device.identity.deviceId, size: upload.size, updatedAt: this.now() }, text,
		});
		this.ok(endpoint, frame.rid);
	}

	/** Bytes and blobs an account stores, not counting the one a put replaces. */
	private blobUsage(account: Account, replacing: string): { bytes: number; count: number } {
		let bytes = 0;
		let count = 0;
		for (const [stored, blob] of account.blobs) {
			if (stored === replacing) { continue; }
			bytes += blob.info.size;
			count++;
		}
		return { bytes, count };
	}

	private getBlob(endpoint: Endpoint, rid: string, kind: BlobKind, key: string): void {
		const blob = endpoint.account.blobs.get(`${kind}:${key}`);
		if (!blob) {
			this.fail(endpoint, rid, "not_found", "No such blob.");
			return;
		}
		const parts = splitUtf8(blob.text, BLOB_PART_BYTES);
		for (let part = 0; part < parts.length; part++) {
			this.send(endpoint, { t: "blob", rid, kind, key, part, parts: parts.length, data: parts[part] });
		}
	}

	private async sendPush(endpoint: Endpoint, device: Device, frame: Extract<ClientFrame, { t: "push.send" }>): Promise<void> {
		const account = endpoint.account;
		const size = encoder.encode(JSON.stringify(frame.sealed)).length;
		if (account.devices.get(frame.toDevice)?.state !== "trusted") {
			this.fail(endpoint, frame.rid, "not_found", "No trusted device with this id.");
			return;
		}
		if (size > REMOTE_LIMITS.pushSealedBytes) {
			this.fail(endpoint, frame.rid, "too_large", "Push payload over 3 KiB.");
			return;
		}
		if (!await verifySealed(frame.sealed, device.identity, { kind: "push", key: "" })) {
			this.fail(endpoint, frame.rid, "bad_frame", "The push payload does not verify.");
			return;
		}
		this.pushes.push({ account: account.name, toDevice: frame.toDevice, category: frame.category, size, sealed: frame.sealed });
		this.log("remote.relay.push", { account: account.name, toDevice: frame.toDevice, category: frame.category, registered: account.push.has(frame.toDevice) });
		this.ok(endpoint, frame.rid);
	}

	private route(endpoint: Endpoint, frame: RemoteEnvelope): void {
		const account = endpoint.account;
		const targets = frame.to.startsWith("device:")
			? this.trustedEndpoints(account).filter(candidate => candidate.device?.identity.deviceId === frame.to.slice(7) && candidate !== endpoint)
			: this.trustedEndpoints(account).filter(candidate => candidate.id === frame.to);
		if (targets.length === 0) {
			this.fail(endpoint, frame.id, "unreachable", "The target endpoint is not connected.");
			return;
		}
		const forwarded: RemoteEnvelope = { ...frame, from: endpoint.id };
		for (const target of targets) { this.send(target, forwarded); }
	}

	private devicesFrame(account: Account, rid: string): RelayFrame {
		const devices = [...account.devices.values()];
		return {
			t: "devices", rid,
			identities: devices.map(device => device.signed),
			profiles: devices.flatMap(device => device.profile ? [{ deviceId: device.identity.deviceId, sealed: device.profile }] : []),
			endorsements: [...account.endorsements],
			revocations: [...account.revocations],
			states: devices.map(device => ({ deviceId: device.identity.deviceId, state: device.state })),
		};
	}

	private trustedEndpoints(account: Account): Endpoint[] {
		return [...this.endpoints.values()].filter(endpoint => endpoint.account === account && !endpoint.closed && endpoint.device?.state === "trusted");
	}

	private presenceEntry(endpoint: Endpoint): PresenceEntry {
		const identity = endpoint.device!.identity;
		return {
			endpointId: endpoint.id, deviceId: identity.deviceId, kind: identity.kind, since: endpoint.since,
			...(endpoint.descriptor ? { descriptor: endpoint.descriptor } : {}),
		};
	}

	private notifyDevicesChanged(account: Account, except?: Endpoint): void {
		for (const endpoint of this.endpoints.values()) {
			if (endpoint.account === account && endpoint !== except && endpoint.device && !endpoint.closed) { this.send(endpoint, { t: "device.changed" }); }
		}
	}

	/** Sends to the account's other trusted endpoints. */
	private broadcast(account: Account, frame: RelayFrame, except: Endpoint): void {
		for (const endpoint of this.trustedEndpoints(account)) {
			if (endpoint !== except) { this.send(endpoint, frame); }
		}
	}

	private drop(endpoint: Endpoint): void {
		if (!this.endpoints.delete(endpoint.id)) { return; }
		const wasTrusted = endpoint.device?.state === "trusted";
		endpoint.closed = true;
		for (const link of [...endpoint.account.links.values()]) {
			if (link.opener === endpoint || link.joiner === endpoint) { this.endLink(endpoint.account, link, "left", endpoint); }
		}
		if (wasTrusted) { this.broadcast(endpoint.account, { t: "presence.left", endpointId: endpoint.id }, endpoint); }
		this.log("remote.relay.left", { account: endpoint.account.name, endpointId: endpoint.id });
	}

	private close(endpoint: Endpoint, code: number, reason: string): void {
		if (endpoint.closed) { return; }
		endpoint.conn.close(code, reason);
		this.drop(endpoint);
	}

	private send(endpoint: Endpoint, frame: RelayFrame): void {
		if (!endpoint.closed) { endpoint.conn.send(JSON.stringify(frame)); }
	}

	private ok(endpoint: Endpoint, rid: string): void {
		this.send(endpoint, { t: "ok", rid });
	}

	private fail(endpoint: Endpoint, rid: string | undefined, code: RemoteErrorCode, message: string): void {
		this.send(endpoint, { t: "error", ...(rid ? { rid } : {}), code, message });
	}

	private log(event: string, data: Record<string, unknown>): void {
		this.options.log?.(event, data);
	}
}

/** Serves a DevRelay over WebSocket at `ws://host:port/v1/ws`. */
export async function startDevRelay(options: DevRelayOptions & { port?: number; host?: string } = {}): Promise<{ relay: DevRelay; url: string; port: number; close(): Promise<void> }> {
	const relay = new DevRelay(options);
	const server = await startWsServer({
		port: options.port ?? 0,
		host: options.host ?? "127.0.0.1",
		path: REMOTE_WS_PATH,
		maxMessageBytes: REMOTE_LIMITS.frameBytes,
		// Any protocol version is accepted at the WebSocket level; hello answers a mismatch with 4426.
		selectProtocol: offered => offered.find(protocol => protocol === `subharness-remote.${REMOTE_PROTOCOL_VERSION}`)
			?? offered.find(protocol => protocol.startsWith("subharness-remote.")),
		// The sign-in configuration of protocol v1; the dev relay has no sign-in unless configured.
		httpRequest: (request, response) => {
			if (request.method !== "GET" || (request.url ?? "").split("?")[0] !== CONFIG_PATH) {
				return false;
			}
			const text = JSON.stringify({
				service: "nodividin-remote",
				...(options.config?.issuer ? { issuer: options.config.issuer } : {}),
				...(options.config?.clientId ? { clientId: options.config.clientId } : {}),
				scopes: ["openid", "profile", "email", "offline_access"],
				protocol: REMOTE_PROTOCOL_VERSION,
				minProtocol: REMOTE_MIN_PROTOCOL_VERSION,
			});
			response.writeHead(200, {
				"Content-Type": "application/json",
				"Cache-Control": "public, max-age=300",
				"Content-Length": Buffer.byteLength(text),
			});
			response.end(text);
			return true;
		},
		onConnection: connection => {
			const handlers = relay.connect({ send: text => connection.send(text), close: (code, reason) => connection.close(code, reason) }, connection.offeredProtocols);
			connection.onMessage(text => handlers.message(text));
			connection.onClose(() => handlers.closed());
		},
	});
	const timer = setInterval(() => relay.sweep(), 5_000);
	timer.unref?.();
	return {
		relay, url: server.url, port: server.port,
		close: async () => {
			clearInterval(timer);
			await server.close();
		},
	};
}
