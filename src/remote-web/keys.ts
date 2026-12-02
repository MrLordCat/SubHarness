/**
 * This device's keys in the client: the host's secure storage in the app, else IndexedDB in a browser, where
 * the private keys are stored as non-extractable CryptoKeys that page scripts cannot read out.
 */
import { createDeviceKeys, exportDeviceKeys, importDeviceKeys, type DeviceKeys } from "../remote/crypto";
import { forgetDeviceKeys, loadDeviceKeys } from "../remote/devices";
import type { DeviceKind } from "../remote/protocol";
import type { SubHarnessHost } from "./host";

const DB_NAME = "subharness-remote";
const STORE = "keys";
const ENTRY = "device";

function request<T>(open: () => IDBRequest<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const pending = open();
		pending.onsuccess = () => resolve(pending.result);
		pending.onerror = () => reject(pending.error ?? new Error("IndexedDB request failed."));
	});
}

async function database(): Promise<IDBDatabase> {
	return new Promise<IDBDatabase>((resolve, reject) => {
		const opening = indexedDB.open(DB_NAME, 1);
		opening.onupgradeneeded = () => opening.result.createObjectStore(STORE);
		opening.onsuccess = () => resolve(opening.result);
		opening.onerror = () => reject(opening.error ?? new Error("IndexedDB is not available."));
	});
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
	const db = await database();
	try {
		return await request(() => run(db.transaction(STORE, mode).objectStore(STORE)));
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
	const stored = await withStore<unknown>("readonly", store => store.get(ENTRY));
	if (isDeviceKeys(stored)) {
		return stored;
	}
	// Create, then keep only a non-extractable copy.
	const created = await importDeviceKeys(await exportDeviceKeys(await createDeviceKeys(kind)), false);
	await withStore("readwrite", store => store.put(created, ENTRY));
	const settled = await withStore<unknown>("readonly", store => store.get(ENTRY));
	return isDeviceKeys(settled) ? settled : created;
}

/** Forgets this device; the next start creates a new one that has to be linked again. */
export async function forgetKeys(host: SubHarnessHost): Promise<void> {
	if (host.keyStore) {
		await forgetDeviceKeys(host.keyStore);
		return;
	}
	await withStore("readwrite", store => store.delete(ENTRY));
}
