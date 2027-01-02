/**
 * This device's keys in the client: the host's secure storage in the app, else IndexedDB in a browser, where
 * the private keys are stored as non-extractable CryptoKeys that page scripts cannot read out.
 */
import type { RemoteListCache } from "../remote/client-session";
import { createDeviceKeys, exportDeviceKeys, importDeviceKeys, type DeviceKeys } from "../remote/crypto";
import { forgetDeviceKeys, loadDeviceKeys } from "../remote/devices";
import type { DeviceKind } from "../remote/protocol";
import type { SubHarnessHost } from "./host";

interface Place {
	database: string;
	store: string;
}

const KEYS: Place = { database: "subharness-remote", store: "keys" };
/** A database of its own: a new version of the one with the keys would lock out an older client after a rollback. */
const LISTS: Place = { database: "subharness-remote-lists", store: "lists" };
const ENTRY = "device";

function request<T>(open: () => IDBRequest<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const pending = open();
		pending.onsuccess = () => resolve(pending.result);
		pending.onerror = () => reject(pending.error ?? new Error("IndexedDB request failed."));
	});
}

async function database(place: Place): Promise<IDBDatabase> {
	return new Promise<IDBDatabase>((resolve, reject) => {
		const opening = indexedDB.open(place.database, 1);
		opening.onupgradeneeded = () => opening.result.createObjectStore(place.store);
		opening.onsuccess = () => resolve(opening.result);
		opening.onerror = () => reject(opening.error ?? new Error("IndexedDB is not available."));
	});
}

async function withStore<T>(place: Place, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
	const db = await database(place);
	try {
		return await request(() => run(db.transaction(place.store, mode).objectStore(place.store)));
	} finally {
		db.close();
	}
}

function isDeviceKeys(value: unknown): value is DeviceKeys {
	const keys = value as Partial<DeviceKeys> | undefined;
	return !!keys && typeof keys === "object" && !!keys.identity && !!keys.signedIdentity && keys.signKey instanceof CryptoKey && keys.dhKey instanceof CryptoKey;
}

export function deviceKind(host: SubHarnessHost): DeviceKind {
	return host.platform === "web" ? "web" : "mobile";
}

export async function loadKeys(host: SubHarnessHost): Promise<DeviceKeys> {
	const kind = deviceKind(host);
	if (host.keyStore) {
		return loadDeviceKeys(host.keyStore, kind);
	}
	const stored = await withStore<unknown>(KEYS, "readonly", store => store.get(ENTRY));
	if (isDeviceKeys(stored)) {
		return stored;
	}
	// Create, then keep only a non-extractable copy.
	const created = await importDeviceKeys(await exportDeviceKeys(await createDeviceKeys(kind)), false);
	await withStore(KEYS, "readwrite", store => store.put(created, ENTRY));
	const settled = await withStore<unknown>(KEYS, "readonly", store => store.get(ENTRY));
	return isDeviceKeys(settled) ? settled : created;
}

/** Forgets this device; the next start creates a new one that has to be linked again. */
export async function forgetKeys(host: SubHarnessHost): Promise<void> {
	await listCache(host)?.write(undefined).catch(() => undefined);
	if (host.keyStore) {
		await forgetDeviceKeys(host.keyStore);
		return;
	}
	await withStore(KEYS, "readwrite", store => store.delete(ENTRY));
}

/** The account's last lists on this device, when the host names the account; only one account's are kept. */
export function listCache(host: SubHarnessHost): RemoteListCache | undefined {
	const scope = host.cacheScope;
	if (typeof scope !== "string" || !/^[\w.:-]{8,128}$/.test(scope) || typeof indexedDB === "undefined") {
		return undefined;
	}
	return {
		read: async () => {
			const text = await withStore<unknown>(LISTS, "readonly", store => store.get(scope));
			return typeof text === "string" ? text : undefined;
		},
		write: async text => {
			await withStore(LISTS, "readwrite", store => {
				const cleared = store.clear();
				return text === undefined ? cleared : store.put(text, scope) as IDBRequest<unknown> as IDBRequest<undefined>;
			});
		},
	};
}
