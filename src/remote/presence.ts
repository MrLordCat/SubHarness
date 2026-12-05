/**
 * What this window tells the account's other devices: its project, machine and shared chats, sealed for the
 * trusted devices (`presence.set`), and the same content as the offline `directory` blob. Chats are kept as
 * `chat` blobs: the init message a viewer would get, written after changes and deleted when a chat stops being
 * shared. Imports nothing from VS Code.
 */
import { RemoteRequestError, type RemoteConnection } from "./connection";
import { seal, sealedSize, type DeviceKeys } from "./crypto";
import type { DeviceDirectory } from "./devices";
import { isObject, REMOTE_LIMITS, REMOTE_PROTOCOL_VERSION, type BlobKind, type PresenceDescriptor, type RemoteChatSummary, type SealedBlob } from "./protocol";

const BLOB_PART_CHARS = 900_000;
/** The relay's limit for a sealed presence descriptor. */
const PRESENCE_MAX_BYTES = 64 * 1024;
/** JSON a shortened offline copy may hold: base64 makes the ciphertext a third larger, and the header takes some. */
const SHORT_COPY_SHARE = 0.7;

/**
 * A chat's init snapshot with only its newest messages, from the start of a turn, so its JSON stays within
 * `bytes`; a notice in front says how many were left out. Undefined when it is no init or not even the last turn
 * fits.
 */
export function shortenSnapshot(snapshot: unknown, bytes: number): { snapshot: unknown; kept: number; total: number } | undefined {
	if (!isObject(snapshot) || !Array.isArray(snapshot.messages)) {
		return undefined;
	}
	const messages = snapshot.messages as unknown[];
	const encoder = new TextEncoder();
	const size = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;
	// Room for the notice and the commas between messages.
	let budget = bytes - size({ ...snapshot, messages: [] }) - 600;
	let start = messages.length;
	for (let index = messages.length - 1; index >= 0; index--) {
		const cost = size(messages[index]) + 1;
		if (cost > budget) {
			break;
		}
		budget -= cost;
		start = index;
	}
	while (start < messages.length && !(isObject(messages[start]) && (messages[start] as Record<string, unknown>).role === "user")) {
		start++;
	}
	if (start >= messages.length) {
		return undefined;
	}
	const kept = messages.slice(start);
	const first = kept[0] as Record<string, unknown>;
	const notice = {
		id: "offline-copy-shortened", role: "assistant",
		turn: typeof first.turn === "number" ? first.turn : 0, createdAt: typeof first.createdAt === "number" ? first.createdAt : 0,
		parts: [{
			kind: "notice", level: "info",
			text: `This offline copy holds the newest ${kept.length} of ${messages.length} messages: the whole chat is too large to store. Open the chat while its window is online to see all of it.`,
		}],
	};
	return { snapshot: { ...snapshot, messages: [notice, ...kept] }, kept: kept.length, total: messages.length };
}

export interface PresenceSource {
	projectKey: string;
	project(): string;
	machine(): string;
	app: string;
	chats(): Promise<RemoteChatSummary[]>;
	acceptTasks(): PresenceDescriptor["acceptTasks"];
	taskModels(): PresenceDescriptor["taskModels"];
	/** What the project is, for the other windows' agents; undefined when it says nothing. */
	about?(): string | undefined;
	/** Where tasks may go; undefined leaves the field out (a window that takes no tasks). */
	taskTargets?(): PresenceDescriptor["taskTargets"];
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
	/** After the relay answered rate_limited, blob work waits this long (default 10 s). */
	retryMs?: number;
	/** Offline copies stopped being saved (the text says why), or work again after a reset (undefined). */
	onStorage?(problem: string | undefined): void;
	/** Largest sealed blob (default the relay's 16 MiB); tests use less. */
	blobBytes?: number;
	/** Largest sealed presence descriptor (default the relay's 64 KiB); tests use less. */
	presenceBytes?: number;
}

/** How a failed blob request is handled. */
type BlobFailure = "refused" | "full" | "tooLarge" | "rateLimited";

function blobFailure(error: unknown): BlobFailure | undefined {
	if (!(error instanceof RemoteRequestError)) {
		return undefined;
	}
	switch (error.code) {
		case "forbidden": return "refused";
		case "rate_limited": return "rateLimited";
		// "Remote storage of this account is full." and "This account stores too many blobs." hold for every blob;
		// "Blob over 16 MiB." only for this one.
		case "too_large": return /\bfull\b|too many/i.test(error.message) ? "full" : "tooLarge";
		default: return undefined;
	}
}

const GET_RETRY_DELAYS_MS = [1_000, 3_000];

/** getBlob that waits and asks again when the relay has too many downloads of this connection waiting. */
export async function getBlobPatiently(connection: RemoteConnection, kind: BlobKind, key: string, delaysMs: readonly number[] = GET_RETRY_DELAYS_MS): Promise<string> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await getBlob(connection, kind, key);
		} catch (error) {
			if (attempt >= delaysMs.length || blobFailure(error) !== "rateLimited") {
				throw error;
			}
			await new Promise<void>(resolve => setTimeout(resolve, delaysMs[attempt]));
		}
	}
}

/** Time an upload may take per part beyond the first; the relay reads at 5 MiB/s, a phone's uplink may be slower. */
const PUT_PART_MS = 10_000;

/**
 * Splits sealed text into blob.put frames under one rid and uploads them; the relay joins them and answers once,
 * after the last part. Sealed JSON is ASCII, so characters and bytes count the same.
 */
export async function putBlob(connection: RemoteConnection, kind: BlobKind, key: string, sealed: SealedBlob): Promise<void> {
	const text = JSON.stringify(sealed);
	const parts = Math.max(1, Math.ceil(text.length / BLOB_PART_CHARS));
	const frames = Array.from({ length: parts }, (_, part) => ({
		t: "blob.put" as const, kind, key, part, parts, data: text.slice(part * BLOB_PART_CHARS, (part + 1) * BLOB_PART_CHARS),
	}));
	await connection.requestParts(frames, 15_000 + (parts - 1) * PUT_PART_MS);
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
	private retryTimer: ReturnType<typeof setTimeout> | undefined;
	private lastPresence: string | undefined;
	private lastReaders = "";
	/** What the stored directory blob was made from. */
	private lastDirectory: string | undefined;
	/** The account's storage is full: no uploads until reset(); deletes still go out. */
	private storageFull = false;
	private problem: string | undefined;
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
		this.modelsChanged();
		if (this.snapshotTimer) {
			clearTimeout(this.snapshotTimer);
		}
		this.snapshotTimer = setTimeout(() => {
			this.snapshotTimer = undefined;
			void this.publishSnapshots().catch(error => this.log("remote.snapshots.failed", { message: messageOf(error) }));
		}, this.options.snapshotMs ?? 5_000);
	}

	/** The subagent models changed: publish presence soon, without new chat snapshots. */
	modelsChanged(): void {
		if (this.stopped) {
			return;
		}
		this.presenceTimer ??= setTimeout(() => {
			this.presenceTimer = undefined;
			void this.publishPresence().catch(error => this.log("remote.presence.failed", { message: messageOf(error) }));
		}, this.options.presenceMs ?? 1_000);
	}

	/**
	 * After a reconnect or a change of trusted devices everything is sent again with the current readers. This
	 * also puts back blobs the relay dropped meanwhile (it deletes those of a device away for 90 days).
	 */
	reset(): void {
		this.lastPresence = undefined;
		this.lastReaders = "";
		this.lastDirectory = undefined;
		this.stored.clear();
		this.syncedBlobs = false;
		this.blobsUnavailable = false;
		this.storageFull = false;
		this.setProblem(undefined);
		this.changed();
	}

	/** Why offline copies are not saved, until the next reset(); undefined while they are. */
	get storageProblem(): string | undefined {
		return this.problem;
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
		if (this.retryTimer) {
			clearTimeout(this.retryTimer);
		}
		this.presenceTimer = undefined;
		this.snapshotTimer = undefined;
		this.retryTimer = undefined;
		if (this.options.connection.online) {
			this.options.connection.send({ t: "presence.set", descriptor: null });
		}
	}

	private ready(): boolean {
		return !this.stopped && this.options.connection.online && this.options.directory.current?.selfState === "trusted";
	}

	private async descriptor(): Promise<PresenceDescriptor> {
		const source = this.options.source;
		const about = source.about?.();
		const taskTargets = source.taskTargets?.();
		return {
			projectKey: source.projectKey, project: source.project(), machine: source.machine(), app: source.app, protocol: REMOTE_PROTOCOL_VERSION,
			chats: await source.chats(), acceptTasks: source.acceptTasks(), taskModels: source.taskModels(), ...(about ? { about } : {}),
			...(taskTargets?.length ? { taskTargets } : {}),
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
		if (text !== this.lastPresence || readers !== this.lastReaders) {
			let sealed = await seal(this.options.keys, { kind: "presence", key: "" }, text, this.options.directory.trustedIdentities());
			if (sealedSize(sealed) > (this.options.presenceBytes ?? PRESENCE_MAX_BYTES) && descriptor.chats.some(chat => chat.preview)) {
				// The relay keeps the old descriptor when a new one is too large: live presence goes without previews,
				// the directory blob below keeps them.
				const lean = { ...descriptor, chats: descriptor.chats.map(({ preview: _preview, ...chat }) => chat) };
				sealed = await seal(this.options.keys, { kind: "presence", key: "" }, JSON.stringify(lean), this.options.directory.trustedIdentities());
				this.log("remote.presence.previews_dropped", { size: sealedSize(sealed), chats: descriptor.chats.length });
			}
			if (this.options.connection.send({ t: "presence.set", descriptor: sealed })) {
				this.lastPresence = text;
				this.lastReaders = readers;
				this.log("remote.presence.published", { chats: descriptor.chats.length });
			}
		}
		// The directory blob carries the same content for when this window is closed.
		const made = `${readers}|${text}`;
		if (this.blobsUnavailable || this.storageFull || made === this.lastDirectory) {
			return;
		}
		try {
			await putBlob(this.options.connection, "directory", this.directoryKey(), await seal(this.options.keys, { kind: "directory", key: this.directoryKey() }, text, this.options.directory.trustedIdentities()));
			this.lastDirectory = made;
		} catch (error) {
			if (!this.blobFailed(error)) {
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
				if (blobFailure(error) === "tooLarge") {
					// A list over the relay's limit: leave the old blobs, the shared ones are still written.
					this.log("remote.snapshots.list_too_large", {});
					this.syncedBlobs = true;
				} else if (this.blobFailed(error)) {
					return;
				} else {
					throw error;
				}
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
						const failure = blobFailure(error);
						if (failure === "refused" || failure === "rateLimited") {
							// Asked again with the next pass: the chat is known as no longer shared only until then.
							this.syncedBlobs = false;
							this.blobFailed(error);
							return;
						}
						// A failed delete is not worth stopping the other snapshots for.
					}
				}
			}
		}
		for (const chat of chats) {
			if (this.storageFull) {
				return;
			}
			const key = this.chatKey(chat.id);
			const made = `${chat.updatedAt}|${chat.title}|${chat.state}|${readers}`;
			if (!key || this.stored.get(chat.id) === made || chat.state === "running") {
				continue;
			}
			const snapshot = await this.options.source.snapshot(chat.id);
			if (snapshot === undefined) {
				continue;
			}
			const limit = this.options.blobBytes ?? REMOTE_LIMITS.blobBytes;
			const text = JSON.stringify(snapshot);
			let sealed = await this.sealWithin(key, text, limit);
			if (!sealed) {
				// Too large whole: the newest turns that fit, so the chat still opens offline.
				const short = shortenSnapshot(snapshot, Math.floor(limit * SHORT_COPY_SHARE));
				sealed = short ? await this.sealWithin(key, JSON.stringify(short.snapshot), limit) : undefined;
				if (short && sealed) {
					this.log("remote.snapshots.shortened", { kept: short.kept, total: short.total, size: sealedSize(sealed) });
				}
			}
			if (!sealed) {
				this.log("remote.snapshots.too_large", { size: text.length });
				this.stored.set(chat.id, made);
				this.setProblem(`"${chat.title}" is over 16 MiB.`);
				continue;
			}
			try {
				await putBlob(this.options.connection, "chat", key, sealed);
				this.stored.set(chat.id, made);
				this.log("remote.snapshots.written", { size: sealedSize(sealed) });
			} catch (error) {
				if (blobFailure(error) === "tooLarge") {
					// This version of the chat does not fit; the next change tries again.
					this.stored.set(chat.id, made);
				}
				if (this.blobFailed(error)) {
					if (this.storageFull || blobFailure(error) !== "tooLarge") {
						return;
					}
					continue;
				}
				throw error;
			}
		}
	}

	/** The sealed text when it fits the limit; sealing never shrinks text, so text over the limit is not sealed at all. */
	private async sealWithin(key: string, text: string, limit: number): Promise<SealedBlob | undefined> {
		if (text.length > limit) {
			return undefined;
		}
		const sealed = await seal(this.options.keys, { kind: "chat", key }, text, this.options.directory.trustedIdentities());
		return sealedSize(sealed) <= limit ? sealed : undefined;
	}

	/**
	 * True when the failure is the relay's answer about blobs, handled here: a relay without blobs is skipped until
	 * reset(), a full account gets no uploads until then, a blob over the limit is reported, and rate_limited
	 * tries again after a pause.
	 */
	private blobFailed(error: unknown): boolean {
		const failure = blobFailure(error);
		switch (failure) {
			case "refused":
				if (!this.blobsUnavailable) {
					this.blobsUnavailable = true;
					this.log("remote.blobs.unavailable", {});
				}
				return true;
			case "full":
				this.storageFull = true;
				this.log("remote.blobs.storage_full", {});
				this.setProblem(messageOf(error));
				return true;
			case "tooLarge":
				this.log("remote.blobs.too_large", {});
				this.setProblem(messageOf(error));
				return true;
			case "rateLimited":
				this.log("remote.blobs.rate_limited", {});
				this.retryLater();
				return true;
			default:
				return false;
		}
	}

	private retryLater(): void {
		if (this.stopped || this.retryTimer) {
			return;
		}
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			this.changed();
		}, this.options.retryMs ?? 10_000);
	}

	private setProblem(problem: string | undefined): void {
		if (problem === this.problem) {
			return;
		}
		this.problem = problem;
		this.options.onStorage?.(problem);
	}

	private log(event: string, data: Record<string, unknown>): void {
		this.options.log?.(event, data);
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
