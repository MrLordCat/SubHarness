/**
 * Linking a device through the relay's rendezvous. One device shows a secret (a code or a QR text) and opens
 * the link; the other device takes the secret and joins. Both exchange their identities under a MAC keyed
 * from the secret, which never reaches the relay, and show the same 6-digit comparison code. When the user
 * confirms on the trusted device, it endorses the new device, and the new device endorses it back.
 * Imports nothing from Node or VS Code, so the remote client uses it as well.
 */
import { RemoteRequestError, type RemoteConnection } from "./connection";
import {
	comparisonCode, deriveLinkKeys, endorseDevice, openIdentity, openLinkMessage, readEndorsement, sealLinkMessage, verifyText,
	type DeviceKeys, type LinkKeys, type LinkSecret,
} from "./crypto";
import type { DeviceDirectory } from "./devices";
import { isObject, isSignedRecord, REMOTE_LIMITS, type DeviceIdentity, type SignedRecord } from "./protocol";

export type LinkRole = "trusted" | "new";

export type LinkFailure = "declined" | "expired" | "left" | "cancelled" | "offline" | "mismatch" | "failed";

export class LinkError extends Error {
	constructor(readonly reason: LinkFailure, message: string) {
		super(message);
		this.name = "LinkError";
	}
}

export interface LinkOptions {
	connection: RemoteConnection;
	directory: DeviceDirectory;
	keys: DeviceKeys;
	secret: LinkSecret;
	/** "open": this device shows the secret; "join": the user entered or scanned it here. */
	mode: "open" | "join";
	/** "trusted": this device endorses the other one; "new": this device is the one being linked. */
	role: LinkRole;
	/**
	 * Both identities are known. The trusted side resolves true to link and false to decline; on the new side
	 * the code is only shown, and the result is ignored.
	 */
	compare(code: string, peer: DeviceIdentity): Promise<boolean>;
	/** The relay holds the rendezvous until `expiresAt` (open mode). */
	onOpened?(expiresAt: number): void;
	/** Both devices are in the rendezvous. */
	onJoined?(): void;
	signal?: AbortSignal;
	now?: () => number;
	log?: (event: string, data: Record<string, unknown>) => void;
}

export interface LinkResult {
	peer: DeviceIdentity;
}

type LinkMessage =
	| { step: "hello"; role: LinkRole; identity: SignedRecord }
	| { step: "endorsed"; endorsement: SignedRecord }
	| { step: "declined" }
	| { step: "done" };

function parseLinkMessage(text: string): LinkMessage | undefined {
	try {
		const value: unknown = JSON.parse(text);
		if (!isObject(value)) {
			return undefined;
		}
		switch (value.step) {
			case "hello": return (value.role === "trusted" || value.role === "new") && isSignedRecord(value.identity) ? value as unknown as LinkMessage : undefined;
			case "endorsed": return isSignedRecord(value.endorsement) ? value as unknown as LinkMessage : undefined;
			case "declined": case "done": return value as unknown as LinkMessage;
			default: return undefined;
		}
	} catch {
		return undefined;
	}
}

/** One rendezvous: incoming link events for its id, in order, with waiting that ends on close, abort or expiry. */
class Rendezvous {
	private readonly messages: LinkMessage[] = [];
	private joined = false;
	private ended: LinkError | undefined;
	private readonly waiters = new Set<() => void>();
	private queue: Promise<void> = Promise.resolve();
	private readonly subscriptions: Array<{ dispose(): void }> = [];
	private readonly timer: ReturnType<typeof setTimeout>;

	constructor(private readonly connection: RemoteConnection, private readonly keys: LinkKeys, signal: AbortSignal | undefined, private readonly log: (event: string, data: Record<string, unknown>) => void) {
		this.subscriptions.push(connection.onEvent(event => {
			if (!("linkId" in event) || event.linkId !== keys.linkId) {
				return;
			}
			// In arrival order: a message checked asynchronously still lands before the close that followed it.
			this.queue = this.queue.then(async () => {
				if (event.t === "link.joined") {
					this.joined = true;
				} else if (event.t === "link.closed") {
					this.end(new LinkError(event.reason === "expired" ? "expired" : "left", event.reason === "expired"
						? "The link expired. Start again with a new code."
						: "The other device left the link."));
				} else if (event.t === "link.msg") {
					const text = await openLinkMessage(keys, event.body);
					const message = text === undefined ? undefined : parseLinkMessage(text);
					if (!message) {
						// A MAC that does not verify: not from the device holding the secret.
						this.log("remote.link.bad_message", {});
						return;
					}
					this.messages.push(message);
				}
				this.poke();
			}).catch(() => undefined);
		}));
		this.subscriptions.push(connection.onState(state => {
			if (state.kind !== "online") {
				this.end(new LinkError("offline", "The connection to the relay was lost while linking."));
			}
		}));
		const abort = (): void => this.end(new LinkError("cancelled", "Linking was cancelled."));
		if (signal?.aborted) {
			abort();
		}
		signal?.addEventListener("abort", abort, { once: true });
		this.subscriptions.push({ dispose: () => signal?.removeEventListener("abort", abort) });
		// The relay expires the link after 5 minutes; this covers a relay that never says so.
		this.timer = setTimeout(() => this.end(new LinkError("expired", "The link expired. Start again with a new code.")), REMOTE_LIMITS.linkTtlMs + 15_000);
	}

	get linkId(): string {
		return this.keys.linkId;
	}

	async waitJoined(): Promise<void> {
		await this.until(() => this.joined);
	}

	async next<T extends LinkMessage["step"]>(...steps: T[]): Promise<Extract<LinkMessage, { step: T }>> {
		let found: LinkMessage | undefined;
		await this.until(() => {
			const index = this.messages.findIndex(message => (steps as string[]).includes(message.step));
			if (index >= 0) {
				found = this.messages.splice(index, 1)[0];
			}
			return found !== undefined;
		});
		return found as Extract<LinkMessage, { step: T }>;
	}

	/** Races a promise against the end of the rendezvous. */
	async race<T>(promise: Promise<T>): Promise<T> {
		let settled = false;
		let value: T | undefined;
		let failure: unknown;
		promise.then(result => { value = result; settled = true; this.poke(); }, error => { failure = error ?? new Error("failed"); settled = true; this.poke(); });
		await this.until(() => settled);
		if (failure !== undefined) {
			throw failure;
		}
		return value as T;
	}

	async send(message: LinkMessage): Promise<void> {
		const body = await sealLinkMessage(this.keys, JSON.stringify(message));
		if (!this.connection.send({ t: "link.msg", linkId: this.keys.linkId, body })) {
			throw new LinkError("offline", "The connection to the relay was lost while linking.");
		}
	}

	close(): void {
		clearTimeout(this.timer);
		for (const subscription of this.subscriptions) {
			subscription.dispose();
		}
		this.connection.send({ t: "link.close", linkId: this.keys.linkId });
	}

	private end(error: LinkError): void {
		this.ended ??= error;
		this.poke();
	}

	private poke(): void {
		const waiters = [...this.waiters];
		this.waiters.clear();
		for (const wake of waiters) {
			wake();
		}
	}

	private async until(condition: () => boolean): Promise<void> {
		for (;;) {
			if (condition()) {
				return;
			}
			if (this.ended) {
				throw this.ended;
			}
			await new Promise<void>(resolve => { this.waiters.add(resolve); });
		}
	}
}

/** Runs one linking from start to end; rejects with LinkError. */
export async function runLink(options: LinkOptions): Promise<LinkResult> {
	const log = (event: string, data: Record<string, unknown>): void => options.log?.(event, data);
	const now = (): number => (options.now ?? Date.now)();
	const linkKeys = await deriveLinkKeys(options.secret);
	const rendezvous = new Rendezvous(options.connection, linkKeys, options.signal, log);
	let result: LinkResult | undefined;
	try {
		try {
			if (options.mode === "open") {
				const opened = await options.connection.request({ t: "link.open", linkId: linkKeys.linkId });
				if (opened.t === "link.opened") {
					options.onOpened?.(opened.expiresAt);
				}
			} else {
				await options.connection.request({ t: "link.join", linkId: linkKeys.linkId });
			}
		} catch (error) {
			throw linkFailure(error);
		}
		log("remote.link.started", { mode: options.mode, role: options.role });
		await rendezvous.waitJoined();
		options.onJoined?.();
		await rendezvous.send({ step: "hello", role: options.role, identity: options.keys.signedIdentity });
		const hello = await rendezvous.next("hello");
		const peer = await openIdentity(hello.identity);
		if (!peer) {
			throw new LinkError("failed", "The other device sent an identity that does not verify.");
		}
		if (peer.deviceId === options.keys.identity.deviceId) {
			throw new LinkError("failed", "A device cannot link itself.");
		}
		if (hello.role === options.role) {
			throw new LinkError("mismatch", options.role === "new"
				? "Neither device is linked to your account yet. Enter the code on a device that is already linked."
				: "Both devices are already linked to your account.");
		}
		const code = await comparisonCode(linkKeys, options.keys.signedIdentity, hello.identity);
		if (options.role === "trusted") {
			const confirmed = await rendezvous.race(options.compare(code, peer));
			if (!confirmed) {
				await rendezvous.send({ step: "declined" }).catch(() => undefined);
				throw new LinkError("declined", "Linking was declined.");
			}
			try {
				await options.directory.endorse(peer);
			} catch (error) {
				throw linkFailure(error);
			}
			await rendezvous.send({ step: "endorsed", endorsement: await endorseDevice(options.keys, peer, now()) });
			// The new device endorses this one back; its "done" says so. Trust already holds on this side.
			await rendezvous.race(Promise.race([rendezvous.next("done"), delay(30_000)])).catch(() => undefined);
		} else {
			void options.compare(code, peer).catch(() => undefined);
			const answer = await rendezvous.next("endorsed", "declined");
			if (answer.step === "declined") {
				throw new LinkError("declined", "Linking was declined on the other device.");
			}
			const record = readEndorsement(answer.endorsement);
			const self = options.keys.identity;
			if (!record || record.deviceId !== self.deviceId || record.signPub !== self.signPub || record.dhPub !== self.dhPub
				|| record.by !== peer.deviceId || !await verifyText(peer.signPub, "endorsement", answer.endorsement.data, answer.endorsement.sig)) {
				throw new LinkError("failed", "The other device's endorsement does not verify.");
			}
			await endorseBack(options, rendezvous, peer);
			await rendezvous.send({ step: "done" }).catch(() => undefined);
		}
		log("remote.link.linked", { role: options.role, peerKind: peer.kind });
		result = { peer };
	} finally {
		rendezvous.close();
	}
	await options.directory.refresh().catch(error => log("remote.link.refresh_failed", { message: error instanceof Error ? error.message : String(error) }));
	return result;
}

/** The relay marks this device trusted when the other device's endorsement arrives; until then it refuses. */
async function endorseBack(options: LinkOptions, rendezvous: Rendezvous, peer: DeviceIdentity): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await options.directory.endorse(peer);
			return;
		} catch (error) {
			if (!(error instanceof RemoteRequestError && error.code === "pending_device") || attempt >= 5) {
				throw error instanceof RemoteRequestError && error.code === "pending_device"
					? new LinkError("failed", "The other device is not linked to your account, so it cannot link this one.")
					: linkFailure(error);
			}
			await rendezvous.race(delay(300 * (attempt + 1)));
		}
	}
}

function linkFailure(error: unknown): LinkError {
	if (error instanceof LinkError) {
		return error;
	}
	if (error instanceof RemoteRequestError) {
		switch (error.code) {
			case "link_expired": return new LinkError("expired", "The code expired. Start again with a new code.");
			case "link_failed": case "not_found": return new LinkError("failed", "No device is waiting with this code. Check the code, or start again.");
			case "rate_limited": return new LinkError("failed", "Too many wrong codes. Wait 10 minutes and try again.");
			case "offline": case "closed": case "timeout": return new LinkError("offline", "The relay is not reachable.");
			default: return new LinkError("failed", error.message);
		}
	}
	return new LinkError("failed", error instanceof Error ? error.message : String(error));
}

function delay(ms: number): Promise<void> {
	return new Promise<void>(resolve => {
		const timer = setTimeout(resolve, ms);
		(timer as { unref?: () => void }).unref?.();
	});
}
