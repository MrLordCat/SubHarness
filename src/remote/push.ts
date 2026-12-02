/**
 * Pushes from this window to the account's phones: a short notice is sealed for one receiving device and sent
 * to the relay, which delivers it through the push provider without being able to read it. Imports nothing
 * from Node or VS Code, so the remote client opens payloads with the same code.
 */
import { RemoteRequestError, type RemoteConnection } from "./connection";
import { openSealed, seal, sealedSize, type DeviceKeys } from "./crypto";
import type { DeviceDirectory } from "./devices";
import {
	checkSealedHeader, isObject, isSealedBlob, parseRecordData, PUSH_CATEGORIES, REMOTE_LIMITS,
	type DeviceIdentity, type PushCategory, type SealedBlob, type SealedHeader,
} from "./protocol";

export interface PushNotice {
	category: PushCategory;
	/** The chat the push is about; absent for task_request before a chat exists. */
	chatId?: string;
	title: string;
	text: string;
	taskId?: string;
}

/** What a phone decrypts from a push: enough to show the notification and open the chat. */
export interface PushPayload {
	v: 1;
	category: PushCategory;
	/** `<deviceId>/<projectKey>` of the window that sent it (the project ref the client uses). */
	ref: string;
	chatId?: string;
	title: string;
	text: string;
	/** Epoch ms when the window sent it. */
	at: number;
	taskId?: string;
}

export interface PushSenderOptions {
	connection: RemoteConnection;
	keys: DeviceKeys;
	directory: DeviceDirectory;
	/** This window's project ref, `<deviceId>/<projectKey>`. */
	ref(): string;
	/** Device ids that watch this window live right now: they get no push. */
	watching(): Set<string>;
	/** The llamacpp.remote.push setting; false sends nothing. */
	enabled(): boolean;
	now?(): number;
	log?(event: string, data: Record<string, unknown>): void;
}

/** The notice is cut to this before sealing: a push carries only a line or two. */
const TITLE_CHARS = 100;
const TEXT_CHARS = 500;
/** The same event is announced once per this window. */
const DEDUPE_MS = 15_000;
/** After the relay refuses a push, do not ask again for this long. */
const UNAVAILABLE_MS = 15 * 60_000;
/** Bound of the dedupe map even when the clock does not move (tests, a stuck clock). */
const DEDUPE_ENTRIES = 64;
/** Bounds openPushPayload accepts; they are wider than what send() writes. */
const LIMITS = { title: 200, text: 2_000, ref: 300, id: 100 } as const;
/** A sealed push is a few KiB; anything far larger is not ours and is not parsed. */
const MAX_SEALED_TEXT = 256 * 1024;

export class PushSender {
	/** Dedupe key → when it was sent; small, old entries are dropped on each send. */
	private readonly recent = new Map<string, number>();
	/** A relay without push refuses every send; no send is attempted before this time. */
	private pausedUntil = 0;

	constructor(private readonly options: PushSenderOptions) {}

	/** Seals the notice for every target device and sends it; resolves to the number of devices sent to. Never throws (logs failures). */
	async send(notice: PushNotice): Promise<number> {
		try {
			return await this.deliver(notice);
		} catch (error) {
			this.log("remote.push.failed", { category: notice.category, reason: messageOf(error) });
			return 0;
		}
	}

	private async deliver(notice: PushNotice): Promise<number> {
		if (!this.options.enabled() || !this.options.connection.online) {
			return 0;
		}
		const now = this.now();
		if (now < this.pausedUntil) {
			return 0;
		}
		const watching = this.options.watching();
		const self = this.options.keys.identity.deviceId;
		// Windows show the chat themselves; watching devices have it open live.
		const targets = this.options.directory.trustedIdentities().filter(identity =>
			identity.deviceId !== self && identity.kind !== "vscode" && !watching.has(identity.deviceId));
		if (targets.length === 0) {
			return 0;
		}
		if (!this.remember(`${notice.category}\n${notice.chatId ?? ""}\n${notice.taskId ?? ""}`, now)) {
			return 0;
		}
		const base: PushPayload = {
			v: 1, category: notice.category, ref: this.options.ref(), at: now,
			title: cut(notice.title, TITLE_CHARS), text: cut(notice.text, TEXT_CHARS),
			...(notice.chatId !== undefined ? { chatId: notice.chatId } : {}),
			...(notice.taskId !== undefined ? { taskId: notice.taskId } : {}),
		};
		let sent = 0;
		for (const target of targets) {
			try {
				const sealed = await this.sealFor(target, base);
				if (!sealed) {
					this.log("remote.push.failed", { category: notice.category, reason: "too_large" });
					continue;
				}
				await this.options.connection.request({ t: "push.send", toDevice: target.deviceId, category: notice.category, sealed });
				sent += 1;
			} catch (error) {
				if (error instanceof RemoteRequestError && error.code === "forbidden") {
					// The relay has no push yet: stop asking and log once per pause.
					this.pausedUntil = this.now() + UNAVAILABLE_MS;
					this.log("remote.push.unavailable", {});
					return sent;
				}
				// One unreachable phone does not stop the others; the log never carries the notice itself.
				this.log("remote.push.failed", { category: notice.category, reason: messageOf(error) });
			}
		}
		if (sent > 0) {
			this.log("remote.push.sent", { category: notice.category, devices: sent });
		}
		return sent;
	}

	/** One blob per device: a reader list of its own keeps a push from opening on any other device. */
	private async sealFor(target: DeviceIdentity, base: PushPayload): Promise<SealedBlob | undefined> {
		let payload = base;
		for (;;) {
			// seal() always adds the writer as a reader.
			const sealed = await seal(this.options.keys, { kind: "push", key: "", now: this.now() }, JSON.stringify(payload), [target]);
			if (sealedSize(sealed) <= REMOTE_LIMITS.pushSealedBytes) {
				return sealed;
			}
			const previous = payload.text;
			payload = { ...payload, text: halve(previous) };
			if (payload.text === "" || payload.text === previous) {
				return undefined;
			}
		}
	}

	/** True when this event was not announced in the last 15 s; records it. */
	private remember(key: string, now: number): boolean {
		for (const [seen, at] of this.recent) {
			if (now - at >= DEDUPE_MS) {
				this.recent.delete(seen);
			}
		}
		const last = this.recent.get(key);
		if (last !== undefined && now - last < DEDUPE_MS) {
			return false;
		}
		this.recent.set(key, now);
		while (this.recent.size > DEDUPE_ENTRIES) {
			const oldest = this.recent.keys().next();
			if (oldest.done) {
				break;
			}
			this.recent.delete(oldest.value);
		}
		return true;
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}

	private log(event: string, data: Record<string, unknown>): void {
		this.options.log?.(event, data);
	}
}

/** Opens a push's data (`{ sealed }` as the relay delivers it, or the sealed blob itself, or its JSON text) from a trusted writer; undefined when it does not open or is malformed. */
export async function openPushPayload(keys: DeviceKeys, directory: DeviceDirectory, data: unknown): Promise<PushPayload | undefined> {
	const sealed = readSealed(data);
	if (!sealed) {
		return undefined;
	}
	// The writer is named in the signed header; only a device this one trusts may speak for it.
	const header = parseRecordData<SealedHeader>(sealed.data, checkSealedHeader);
	const writer = header && directory.trustedIdentities().find(identity => identity.deviceId === header.writer);
	if (!writer) {
		return undefined;
	}
	try {
		const { text } = await openSealed(keys, sealed, writer, { kind: "push", key: "" });
		const value: unknown = JSON.parse(text);
		return isPayload(value) ? value : undefined;
	} catch {
		// Forged, altered or sealed for another device.
		return undefined;
	}
}

function readSealed(data: unknown): SealedBlob | undefined {
	let value: unknown = data;
	if (typeof value === "string") {
		if (value.length > MAX_SEALED_TEXT) {
			return undefined;
		}
		try {
			value = JSON.parse(value);
		} catch {
			return undefined;
		}
	}
	if (isSealedBlob(value)) {
		return value;
	}
	return isObject(value) && isSealedBlob(value.sealed) ? value.sealed : undefined;
}

const bounded = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;

function isPayload(value: unknown): value is PushPayload {
	if (!isObject(value)) {
		return false;
	}
	return value.v === 1 && PUSH_CATEGORIES.includes(value.category as PushCategory)
		&& bounded(value.title, LIMITS.title) && bounded(value.text, LIMITS.text) && bounded(value.ref, LIMITS.ref)
		&& (value.chatId === undefined || bounded(value.chatId, LIMITS.id))
		&& (value.taskId === undefined || bounded(value.taskId, LIMITS.id))
		&& typeof value.at === "number" && Number.isFinite(value.at);
}

/** Cuts to `max` code points, so a surrogate pair is never split and the text stays valid UTF-8. */
function cut(text: string, max: number): string {
	if (text.length <= max) {
		return text;
	}
	const points = Array.from(text);
	return points.length <= max ? text : points.slice(0, max).join("");
}

/** Half of the text with an ellipsis; "" when there is nothing left to cut. */
function halve(text: string): string {
	const points = Array.from(text);
	if (points.length <= 1) {
		return "";
	}
	return `${points.slice(0, Math.floor(points.length / 2)).join("")}…`;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
