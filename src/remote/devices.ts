/**
 * This device's keys and its view of the account's devices: the registry from the relay, the trust this device
 * computes itself, and the device names sealed for trusted devices. Imports nothing from Node or VS Code, so
 * the remote client uses it as well.
 */
import type { RemoteConnection } from "./connection";
import {
	addSealedReaders, computeTrust, createDeviceKeys, deviceFingerprint, endorseDevice, exportDeviceKeys, importDeviceKeys,
	openIdentity, openSealed, revokeDevice, seal, verifySealed, type DeviceKeys, type StoredDeviceKeys, type TrustView,
} from "./crypto";
import {
	checkProfile, isObject, parseRecordData, type DeviceIdentity, type DeviceKind, type DeviceProfile, type DeviceState,
	type RelayFrame, type SealedBlob,
} from "./protocol";

/** Secure storage of the device keys: SecretStorage in VS Code, SecureStore through the Host Bridge in the app. */
export interface KeyStore {
	get(name: string): Promise<string | undefined>;
	set(name: string, value: string): Promise<void>;
	delete(name: string): Promise<void>;
}

export const DEVICE_KEYS_NAME = "llamacpp.remote.device";

async function readKeys(store: KeyStore, log?: (event: string, data: Record<string, unknown>) => void): Promise<DeviceKeys | undefined> {
	const text = await store.get(DEVICE_KEYS_NAME);
	if (!text) {
		return undefined;
	}
	try {
		const value: unknown = JSON.parse(text);
		if (!isObject(value) || value.v !== 1) {
			throw new Error("unknown format");
		}
		return await importDeviceKeys(value as unknown as StoredDeviceKeys);
	} catch (error) {
		log?.("remote.device.keys_unreadable", { message: error instanceof Error ? error.message : String(error) });
		return undefined;
	}
}

/**
 * This device's keys, created on first use. Windows of one profile share them; when two windows create keys
 * at the same moment, both settle on the copy that reached the store last.
 */
export async function loadDeviceKeys(store: KeyStore, kind: DeviceKind, options: {
	settleMs?: number;
	sleep?: (ms: number) => Promise<void>;
	log?: (event: string, data: Record<string, unknown>) => void;
} = {}): Promise<DeviceKeys> {
	const existing = await readKeys(store, options.log);
	if (existing) {
		return existing;
	}
	const created = await createDeviceKeys(kind);
	await store.set(DEVICE_KEYS_NAME, JSON.stringify(await exportDeviceKeys(created)));
	options.log?.("remote.device.keys_created", { kind });
	await (options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms))))(options.settleMs ?? 300);
	return await readKeys(store, options.log) ?? created;
}

/** Forgets this device's keys; the next start creates a new device that has to be linked again. */
export async function forgetDeviceKeys(store: KeyStore): Promise<void> {
	await store.delete(DEVICE_KEYS_NAME);
}

export interface RemoteDevice {
	identity: DeviceIdentity;
	/** What the relay says; never relied on for access. */
	relayState: DeviceState;
	/** This device trusts it: the endorsement chain from this device reaches it with exactly these keys. */
	trusted: boolean;
	revoked: boolean;
	self: boolean;
	/** From the device's sealed profile, when this device can read it. */
	name?: string;
	/** SHA-256 of the signed identity, base64url. */
	fingerprint: string;
}

export interface DeviceDirectorySnapshot {
	devices: RemoteDevice[];
	trust: TrustView;
	/** The relay's state of this device: pending until a trusted device links it. */
	selfState: DeviceState;
}

type Listener<T> = (value: T) => void;
/** The relay's device list; every record in it is signed or sealed, so this device checks a stored copy again. */
export type DeviceListFrame = Extract<RelayFrame, { t: "devices" }>;

export interface DeviceDirectoryOptions {
	log?: (event: string, data: Record<string, unknown>) => void;
	now?: () => number;
}

/**
 * Devices the account's owner blocked on nodividin.ee: the relay reports them revoked, yet no signed revocation
 * exists, so this device still trusts their keys (access never relies on the relay's state).
 */
export function blockedOnServer(snapshot: DeviceDirectorySnapshot): RemoteDevice[] {
	return snapshot.devices.filter(device => !device.self && device.relayState === "revoked" && !device.revoked && device.trusted);
}

/** The account's devices as this device sees them; follows `device.changed` while the connection is up. */
export class DeviceDirectory {
	private snapshot: DeviceDirectorySnapshot | undefined;
	private readonly listeners = new Set<Listener<DeviceDirectorySnapshot>>();
	private refreshing: Promise<DeviceDirectorySnapshot> | undefined;
	private again = false;
	private readonly subscription: { dispose(): void };
	private ownProfile: { name: string; sealed: SealedBlob } | undefined;
	/** The list the snapshot was built from, for a copy on this device. */
	private listed: DeviceListFrame | undefined;
	/** The relay listed the devices since the start; until then the snapshot is a stored copy or missing. */
	private confirmed = false;

	constructor(private readonly connection: RemoteConnection, private readonly keys: DeviceKeys, private readonly options: DeviceDirectoryOptions = {}) {
		this.subscription = connection.onEvent(event => {
			if (event.t === "device.changed") {
				void this.refresh().catch(error => this.log("remote.devices.refresh_failed", { message: messageOf(error) }));
			}
		});
	}

	get current(): DeviceDirectorySnapshot | undefined {
		return this.snapshot;
	}

	get self(): DeviceIdentity {
		return this.keys.identity;
	}

	get lastList(): DeviceListFrame | undefined {
		return this.listed;
	}

	/**
	 * Shows the devices of a stored list until the relay sends the current one: enough to read stored content, but
	 * `trusts()` stays false, as a device may have been revoked since. False when it does not name this device as
	 * trusted, or the relay was faster.
	 */
	async restore(list: DeviceListFrame): Promise<boolean> {
		const snapshot = await this.build(list);
		if (this.snapshot || snapshot.selfState !== "trusted") {
			return false;
		}
		this.snapshot = snapshot;
		this.listed = list;
		return true;
	}

	onDidChange(listener: Listener<DeviceDirectorySnapshot>): { dispose(): void } {
		this.listeners.add(listener);
		return { dispose: () => { this.listeners.delete(listener); } };
	}

	/** Devices this device trusts, itself included: the readers of everything it seals. */
	trustedIdentities(): DeviceIdentity[] {
		return [...(this.snapshot?.trust.trusted.values() ?? [this.keys.identity])];
	}

	/** True when this device trusts exactly this identity (same id and keys), by a list the relay sent since the start. */
	trusts(identity: DeviceIdentity): boolean {
		const known = this.confirmed ? this.snapshot?.trust.trusted.get(identity.deviceId) : undefined;
		return known !== undefined && known.signPub === identity.signPub && known.dhPub === identity.dhPub;
	}

	/** Lists the devices again; concurrent calls share one request, and a change during it lists once more. */
	refresh(): Promise<DeviceDirectorySnapshot> {
		if (this.refreshing) {
			this.again = true;
			return this.refreshing;
		}
		this.refreshing = (async () => {
			try {
				let snapshot: DeviceDirectorySnapshot;
				do {
					this.again = false;
					snapshot = await this.load();
				} while (this.again);
				return snapshot;
			} finally {
				this.refreshing = undefined;
			}
		})();
		return this.refreshing;
	}

	/**
	 * Lists the devices and, on an account without any trusted device, makes this one the first: it endorses
	 * itself. Every later device has to be linked.
	 */
	async bootstrap(): Promise<DeviceDirectorySnapshot> {
		const snapshot = await this.refresh();
		if (snapshot.selfState !== "pending" || snapshot.devices.some(device => device.relayState === "trusted")) {
			return snapshot;
		}
		this.log("remote.devices.first_device", {});
		try {
			await this.connection.request({ t: "device.endorse", endorsement: await endorseDevice(this.keys, this.keys.identity, this.now()) });
		} catch (error) {
			// Another device of the account was first; this one waits to be linked.
			this.log("remote.devices.first_device_refused", { message: messageOf(error) });
		}
		return this.refresh();
	}

	/** Names this device for the account's trusted devices; the relay only sees ciphertext. */
	async setName(name: string): Promise<void> {
		const trimmed = name.replace(/\s+/g, " ").trim().slice(0, 120);
		if (!trimmed) {
			throw new Error("A device name cannot be empty.");
		}
		const profile: DeviceProfile = { v: 1, deviceId: this.keys.identity.deviceId, name: trimmed, updatedAt: this.now() };
		const sealed = await seal(this.keys, { kind: "profile", key: "", now: this.now() }, JSON.stringify(profile), this.trustedIdentities());
		await this.connection.request({ t: "device.profile", sealed });
		this.ownProfile = { name: trimmed, sealed };
		this.log("remote.devices.named", {});
	}

	/** Records that this device vouches for `identity`; used by linking. */
	async endorse(identity: DeviceIdentity): Promise<void> {
		await this.connection.request({ t: "device.endorse", endorsement: await endorseDevice(this.keys, identity, this.now()) });
		this.log("remote.devices.endorsed", { deviceId: identity.deviceId });
	}

	/** Revokes another device of the account: every device drops it, and the relay disconnects it. */
	async revoke(deviceId: string): Promise<void> {
		if (deviceId === this.keys.identity.deviceId) {
			throw new Error("A device does not revoke itself; revoke it from another device.");
		}
		await this.connection.request({ t: "device.revoke", revocation: await revokeDevice(this.keys, deviceId, this.now()) });
		this.log("remote.devices.revoked", { deviceId });
		await this.refresh();
	}

	/** Forgets the account's devices and the trust computed from them, e.g. after the account was reset on the relay. */
	forget(): void {
		this.snapshot = undefined;
		this.listed = undefined;
		this.confirmed = false;
		this.ownProfile = undefined;
	}

	dispose(): void {
		this.subscription.dispose();
		this.listeners.clear();
	}

	private async load(): Promise<DeviceDirectorySnapshot> {
		const frame = await this.connection.request({ t: "device.list" });
		if (frame.t !== "devices") {
			throw new Error(`Unexpected answer to device.list: ${frame.t}`);
		}
		const snapshot = await this.build(frame);
		this.snapshot = snapshot;
		this.listed = frame;
		this.confirmed = true;
		for (const listener of [...this.listeners]) {
			try {
				listener(snapshot);
			} catch (error) {
				this.log("remote.devices.listener_failed", { message: messageOf(error) });
			}
		}
		void this.reshareProfile(snapshot).catch(error => this.log("remote.devices.profile_share_failed", { message: messageOf(error) }));
		return snapshot;
	}

	private async build(frame: Extract<RelayFrame, { t: "devices" }>): Promise<DeviceDirectorySnapshot> {
		const self = this.keys.identity;
		const trust = await computeTrust(frame, self);
		const states = new Map(frame.states.map(entry => [entry.deviceId, entry.state]));
		const identities = new Map<string, { identity: DeviceIdentity; fingerprint: string }>();
		for (const signed of frame.identities) {
			const identity = await openIdentity(signed);
			// Another identity under this device's id is the relay's or an attacker's doing: ignore it.
			if (!identity || identities.has(identity.deviceId) || (identity.deviceId === self.deviceId && (identity.signPub !== self.signPub || identity.dhPub !== self.dhPub))) {
				continue;
			}
			identities.set(identity.deviceId, { identity, fingerprint: await deviceFingerprint(signed) });
		}
		if (!identities.has(self.deviceId)) {
			identities.set(self.deviceId, { identity: self, fingerprint: await deviceFingerprint(this.keys.signedIdentity) });
		}
		const names = new Map<string, string>();
		for (const { deviceId, sealed } of frame.profiles) {
			const writer = trust.trusted.get(deviceId);
			if (!writer) {
				continue;
			}
			try {
				const { text } = await openSealed(this.keys, sealed, writer, { kind: "profile", key: "" });
				const profile = parseRecordData<DeviceProfile>(text, checkProfile);
				if (profile && profile.deviceId === deviceId) {
					names.set(deviceId, profile.name);
					if (deviceId === self.deviceId) {
						this.ownProfile = { name: profile.name, sealed };
					}
				}
			} catch {
				// Sealed before this device was linked; the writer shares it again when it next connects.
			}
		}
		const devices: RemoteDevice[] = [...identities.values()].map(({ identity, fingerprint }) => {
			const trusted = trust.trusted.get(identity.deviceId);
			return {
				identity,
				relayState: states.get(identity.deviceId) ?? "pending",
				trusted: trusted !== undefined && trusted.signPub === identity.signPub && trusted.dhPub === identity.dhPub,
				revoked: trust.revoked.has(identity.deviceId),
				self: identity.deviceId === self.deviceId,
				...(names.has(identity.deviceId) ? { name: names.get(identity.deviceId) } : {}),
				fingerprint,
			};
		});
		devices.sort((a, b) => Number(b.self) - Number(a.self) || Number(b.trusted) - Number(a.trusted) || a.identity.createdAt - b.identity.createdAt);
		return { devices, trust, selfState: states.get(self.deviceId) ?? "pending" };
	}

	/** A device linked after this one named itself cannot read the name yet: add it as a reader. */
	private async reshareProfile(snapshot: DeviceDirectorySnapshot): Promise<void> {
		const own = this.ownProfile;
		if (!own || snapshot.selfState === "revoked") {
			return;
		}
		const header = await verifySealed(own.sealed, this.keys.identity, { kind: "profile", key: "" });
		if (!header) {
			return;
		}
		const missing = [...snapshot.trust.trusted.values()].filter(identity => !header.readers.some(reader => reader.d === identity.deviceId));
		if (missing.length === 0) {
			return;
		}
		const sealed = await addSealedReaders(this.keys, own.sealed, missing);
		await this.connection.request({ t: "device.profile", sealed });
		this.ownProfile = { name: own.name, sealed };
		this.log("remote.devices.profile_shared", { readers: missing.length });
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}

	private log(event: string, data: Record<string, unknown>): void {
		this.options.log?.(event, data);
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
