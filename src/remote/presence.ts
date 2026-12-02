/**
 * What this window tells the account's other devices: its project, machine and shared chats, sealed for the
 * trusted devices (`presence.set`), and the same content as the offline `directory` blob. Chats are kept as
 * `chat` blobs: the init message a viewer would get, written after changes and deleted when a chat stops being
 * shared. Imports nothing from VS Code.
 */
import { RemoteRequestError, type RemoteConnection } from "./connection";
import { seal, sealedSize, type DeviceKeys } from "./crypto";
import type { DeviceDirectory } from "./devices";
import { REMOTE_LIMITS, REMOTE_PROTOCOL_VERSION, type BlobKind, type PresenceDescriptor, type RemoteChatSummary, type SealedBlob } from "./protocol";

const BLOB_PART_CHARS = 900_000;

export interface PresenceSource {
	projectKey: string;
	project(): string;
	machine(): string;
	app: string;
	chats(): Promise<RemoteChatSummary[]>;
	acceptTasks(): PresenceDescriptor["acceptTasks"];
	taskModels(): PresenceDescriptor["taskModels"];
	/** The init message of a shared chat, as JSON-ready data; undefined when it is no longer shared. */
	snapshot(chatId: string): Promise<unknown>;
}

export interface PresencePublisherOptions {
	connection: RemoteConnection;
	directory: DeviceDirectory;
	keys: DeviceKeys;
	source: PresenceSource;
	log?: (event: string, data: Record<string, unknown>) => void;
	/** Presence goes out at most once per this interval (default 1 s). */
	presenceMs?: number;
	/** Chat snapshots wait for this quiet time after a change (default 5 s). */
	snapshotMs?: number;
}

/** Splits sealed text into blob.put frames and uploads them; the relay stores the joined text. */
export async function putBlob(connection: RemoteConnection, kind: BlobKind, key: string, sealed: SealedBlob): Promise<void> {
	const text = JSON.stringify(sealed);
	const parts = Math.max(1, Math.ceil(text.length / BLOB_PART_CHARS));
	for (let part = 0; part < parts; part++) {
		await connection.request({ t: "blob.put", kind, key, part, parts, data: text.slice(part * BLOB_PART_CHARS, (part + 1) * BLOB_PART_CHARS) });
	}
}

/**
 * Downloads a blob: the relay answers blob.get with its parts in order under the request's rid. Parts after
 * the first arrive as events, so the listener is attached before the request goes out.
 */
export async function getBlob(connection: RemoteConnection, kind: BlobKind, key: string, timeoutMs = 60_000): Promise<string> {
	const early = new Map<string, Map<number, string>>();
	let rid: string | undefined;
	let parts: Map<number, string> | undefined;
	let wake: (() => void) | undefined;
	const subscription = connection.onEvent(event => {
		if (event.t !== "blob" || event.kind !== kind || event.key !== key) {
			return;
		}
		const target = rid === undefined ? (early.get(event.rid) ?? early.set(event.rid, new Map()).get(event.rid)!) : event.rid === rid ? parts : undefined;
		target?.set(event.part, event.data);
		wake?.();
	});
	const closed = connection.onState(state => {
		if (state.kind !== "online") {
			wake?.();
		}
	});
	try {
		const first = await connection.request({ t: "blob.get", kind, key });
		if (first.t !== "blob") {
			throw new Error(`Unexpected answer to blob.get: ${first.t}`);
		}
		rid = first.rid;
		const total = first.parts;
		parts = early.get(first.rid) ?? new Map<number, string>();
		parts.set(first.part, first.data);
		const deadline = Date.now() + timeoutMs;
		while (parts.size < total) {
			if (!connection.online) {
				throw new Error("The relay connection closed during a download.");
			}
			const left = deadline - Date.now();
			if (left <= 0) {
				throw new Error("The blob download timed out.");
			}
			await new Promise<void>(resolve => {
				const timer = setTimeout(resolve, left);
				wake = () => {
					clearTimeout(timer);
					resolve();
				};
			});
			wake = undefined;
		}
		const joined: string[] = [];
		for (let part = 0; part < total; part++) {
			joined.push(parts.get(part) ?? "");
		}
		return joined.join("");
	} finally {
		subscription.dispose();
		closed.dispose();
	}
}

export class PresencePublisher {
	private presenceTimer: ReturnType<typeof setTimeout> | undefined;
	private snapshotTimer: ReturnType<typeof setTimeout> | undefined;
	private lastPresence: string | undefined;
	private lastReaders = "";
	/** chatId → what the stored blob was made from. */
	private readonly stored = new Map<string, string>();
	private syncedBlobs = false;
	/** A relay may ship live chats before offline blobs; until reset() it gets no blob work. */
	private blobsUnavailable = false;
	private running: Promise<void> | undefined;
	private stopped = false;

	constructor(private readonly options: PresencePublisherOptions) {}

	/** Something changed: publish presence soon, and snapshots after a quiet moment. */
	changed(): void {
		if (this.stopped) {
			return;
		}
		this.presenceTimer ??= setTimeout(() => {
			this.presenceTimer = undefined;
			void this.publishPresence().catch(error => this.log("remote.presence.failed", { message: messageOf(error) }));
		}, this.options.presenceMs ?? 1_000);
		if (this.snapshotTimer) {
			clearTimeout(this.snapshotTimer);
		}
		this.snapshotTimer = setTimeout(() => {
			this.snapshotTimer = undefined;
			void this.publishSnapshots().catch(error => this.log("remote.snapshots.failed", { message: messageOf(error) }));
		}, this.options.snapshotMs ?? 5_000);
	}

	/** After a reconnect or a change of trusted devices everything is sent again with the current readers. */
	reset(): void {
		this.lastPresence = undefined;
		this.lastReaders = "";
		this.stored.clear();
		this.syncedBlobs = false;
		this.blobsUnavailable = false;
		this.changed();
	}

	/** Publishes at once, e.g. before the window closes; resolves when done. */
	async flush(): Promise<void> {
		await this.publishPresence();
		await this.publishSnapshots();
	}

	/** Leaves presence; the directory and chat blobs stay for the offline view. */
	stop(): void {
		this.stopped = true;
		if (this.presenceTimer) {
			clearTimeout(this.presenceTimer);
		}
		if (this.snapshotTimer) {
			clearTimeout(this.snapshotTimer);
		}
		this.presenceTimer = undefined;
		this.snapshotTimer = undefined;
		if (this.options.connection.online) {
			this.options.connection.send({ t: "presence.set", descriptor: null });
		}
	}

	private ready(): boolean {
		return !this.stopped && this.options.connection.online && this.options.directory.current?.selfState === "trusted";
	}

	private async descriptor(): Promise<PresenceDescriptor> {
		const source = this.options.source;
		return {
			projectKey: source.projectKey, project: source.project(), machine: source.machine(), app: source.app, protocol: REMOTE_PROTOCOL_VERSION,
			chats: await source.chats(), acceptTasks: source.acceptTasks(), taskModels: source.taskModels(),
		};
	}

	private readersKey(): string {
		return this.options.directory.trustedIdentities().map(identity => identity.deviceId).sort().join(",");
	}

	private async publishPresence(): Promise<void> {
		if (!this.ready()) {
			return;
		}
		const descriptor = await this.descriptor();
		const text = JSON.stringify(descriptor);
		const readers = this.readersKey();
		if (text === this.lastPresence && readers === this.lastReaders) {
			return;
		}
		const sealed = await seal(this.options.keys, { kind: "presence", key: "" }, text, this.options.directory.trustedIdentities());
		if (this.options.connection.send({ t: "presence.set", descriptor: sealed })) {
			this.lastPresence = text;
			this.lastReaders = readers;
			this.log("remote.presence.published", { chats: descriptor.chats.length });
		}
		// The directory blob carries the same content for when this window is closed.
		if (this.blobsUnavailable) {
			return;
		}
		try {
			await putBlob(this.options.connection, "directory", this.directoryKey(), await seal(this.options.keys, { kind: "directory", key: this.directoryKey() }, text, this.options.directory.trustedIdentities()));
		} catch (error) {
			if (!this.blobRefused(error)) {
				throw error;
			}
		}
	}

	private directoryKey(): string {
		return `${this.options.keys.identity.deviceId}/${this.options.source.projectKey}`;
	}

	private chatKey(chatId: string): string | undefined {
		const key = `${this.directoryKey()}/${chatId}`;
		return /^[A-Za-z0-9_-]{1,64}$/.test(chatId) ? key : undefined;
	}

	private publishSnapshots(): Promise<void> {
		this.running ??= this.writeSnapshots().finally(() => { this.running = undefined; });
		return this.running;
	}

	private async writeSnapshots(): Promise<void> {
		if (!this.ready() || this.blobsUnavailable) {
			return;
		}
		const chats = await this.options.source.chats();
		const shared = new Set(chats.map(chat => chat.id));
		const readers = this.readersKey();
		if (!this.syncedBlobs) {
			// Blobs of chats that stopped being shared while this window was closed.
			try {
				const listed = await this.options.connection.request({ t: "blob.list", kind: "chat", prefix: `${this.directoryKey()}/` });
				if (listed.t === "blobs") {
					for (const item of listed.items) {
						const chatId = item.key.split("/")[2];
						if (chatId && !shared.has(chatId)) {
							await this.options.connection.request({ t: "blob.delete", kind: "chat", key: item.key });
						}
					}
				}
				this.syncedBlobs = true;
			} catch (error) {
				if (this.blobRefused(error)) {
					return;
				}
				throw error;
			}
		}
		for (const chatId of [...this.stored.keys()]) {
			if (!shared.has(chatId)) {
				const key = this.chatKey(chatId);
				this.stored.delete(chatId);
				if (key) {
					try {
						await this.options.connection.request({ t: "blob.delete", kind: "chat", key });
						this.log("remote.snapshots.deleted", {});
					} catch (error) {
						if (this.blobRefused(error)) {
							return;
						}
						// A failed delete is not worth stopping the other snapshots for.
					}
				}
			}
		}
		for (const chat of chats) {
			const key = this.chatKey(chat.id);
			const made = `${chat.updatedAt}|${chat.title}|${chat.state}|${readers}`;
			if (!key || this.stored.get(chat.id) === made || chat.state === "running") {
				continue;
			}
			const snapshot = await this.options.source.snapshot(chat.id);
			if (snapshot === undefined) {
				continue;
			}
			const sealed = await seal(this.options.keys, { kind: "chat", key }, JSON.stringify(snapshot), this.options.directory.trustedIdentities());
			if (sealedSize(sealed) > REMOTE_LIMITS.blobBytes) {
				this.log("remote.snapshots.too_large", { size: sealedSize(sealed) });
				this.stored.set(chat.id, made);
				continue;
			}
			try {
				await putBlob(this.options.connection, "chat", key, sealed);
				this.stored.set(chat.id, made);
				this.log("remote.snapshots.written", { size: sealedSize(sealed) });
			} catch (error) {
				if (this.blobRefused(error)) {
					return;
				}
				throw error;
			}
		}
	}

	/** True when the relay refused blob work: remember it so this connection skips blobs until reset(). */
	private blobRefused(error: unknown): boolean {
		if (!(error instanceof RemoteRequestError && error.code === "forbidden")) {
			return false;
		}
		if (!this.blobsUnavailable) {
			this.blobsUnavailable = true;
			this.log("remote.blobs.unavailable", {});
		}
		return true;
	}

	private log(event: string, data: Record<string, unknown>): void {
		this.options.log?.(event, data);
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
