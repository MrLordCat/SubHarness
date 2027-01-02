/**
 * Encrypted channels between two endpoints, carried in relay envelopes. One ChannelEndpoint per connection
 * answers handshakes (responder) and opens channels (initiator). A channel numbers its frames, splits large
 * ones into parts, keeps the last 2 MiB it sent for `resume`, and follows its peer to a new endpoint id after
 * a reconnect: frames are authenticated by the channel keys, not by the relay's `from`.
 * Imports nothing from Node or VS Code, so the remote client uses it as well.
 */
import type { RelayEvent, RemoteConnection } from "./connection";
import {
	answerHandshake, ChannelSequenceError, confirmHandshake, decodeHandshake, encodeHandshake, finishHandshake, startHandshake,
	type ChannelPeer, type DeviceKeys, type HandshakeMeta, type InitiatorState, type ResponderState, type SecureChannel, type TrustCheck,
} from "./crypto";
import { canDeflate } from "./deflate";
import { isObject, REMOTE_LIMITS, type DeviceIdentity, type RemoteEnvelope } from "./protocol";

/** Characters of ciphertext per envelope part; with the envelope fields a frame stays under 1 MiB. */
export const CHANNEL_PART_CHARS = 900_000;
const MAX_PARTS = 64;
const HANDSHAKE_TIMEOUT_MS = 15_000;
/** How long a peer the relay reported as gone may take to come back before its channel ends. */
const AWAY_GRACE_MS = 120_000;

/** `gone`: the relay said the peer left or cannot be reached, and it did not come back within the grace period. */
export type ChannelCloseReason = "closed" | "peer" | "resync" | "corrupt" | "revoked" | "disposed" | "rekey" | "gone";

type Listener<T> = (value: T) => void;

interface Sent {
	seq: number;
	envelopes: RemoteEnvelope[];
	size: number;
}

export interface ChannelEndpointOptions {
	connection: RemoteConnection;
	keys: DeviceKeys;
	meta: HandshakeMeta;
	/** Whether a peer device may open a channel; checked again for every handshake. */
	trusts: TrustCheck;
	log?: (event: string, data: Record<string, unknown>) => void;
	now?: () => number;
	/** Bytes of sent frames a channel keeps for resume (default 2 MiB). */
	bufferBytes?: number;
	/** How long connect() waits for the peer's answer (default 15 s). */
	handshakeTimeoutMs?: number;
	/** How long a peer reported as gone may stay silent before its channel ends (default 2 minutes). */
	awayGraceMs?: number;
}

/** One encrypted channel; messages are JSON values. */
export class Channel {
	private readonly messageListeners = new Set<Listener<unknown>>();
	private readonly closeListeners = new Set<Listener<ChannelCloseReason>>();
	private readonly sent: Sent[] = [];
	private sentBytes = 0;
	private readonly parts = new Map<string, { seq: number; parts: string[]; received: number; total: number }>();
	private receiveQueue: Promise<void> = Promise.resolve();
	private sendQueue: Promise<void> = Promise.resolve();
	private resumeAskedFor = -1;
	private closedWith: ChannelCloseReason | undefined;
	private closing = false;
	/** The peer said that it reads compressed frames; builds before 2.5.0 say nothing and get plain ones. */
	private peerInflates = false;
	private awayTimer: ReturnType<typeof setTimeout> | undefined;
	lastActivity: number;
	/** When the last authentic frame of the peer arrived (or the channel opened). */
	lastHeard: number;
	/** Since when the relay reports the peer as gone; cleared by its next frame. */
	awaySince: number | undefined;

	constructor(
		private readonly endpoint: ChannelEndpoint,
		private readonly secure: SecureChannel,
		/** Where frames go; follows the peer when it reconnects under a new endpoint id. */
		public peerEndpoint: string,
		readonly initiator: boolean,
	) {
		this.lastActivity = endpoint.now();
		this.lastHeard = this.lastActivity;
		if (canDeflate()) {
			// The first frame, so the answer to the first request is compressed already.
			void this.sendControl({ t: "accepts", deflate: true }).catch(() => undefined);
		}
	}

	/**
	 * The relay said the peer left or cannot be reached. A peer that reconnects resumes the channel from its new
	 * endpoint; one that does not within the grace period is gone, and the channel ends.
	 */
	markAway(graceMs: number): void {
		if (this.closed || this.awaySince !== undefined) {
			return;
		}
		this.awaySince = this.endpoint.now();
		this.awayTimer = setTimeout(() => {
			this.awayTimer = undefined;
			if (this.awaySince !== undefined && !this.closed) {
				this.endpoint.log("remote.channel.gone", { channel: this.id });
				this.finish("gone");
			}
		}, graceMs);
		(this.awayTimer as { unref?: () => void }).unref?.();
	}

	/** Whether a frame with this envelope id was sent on this channel and is still buffered. */
	sentEnvelope(id: string): boolean {
		return this.sent.some(entry => entry.envelopes.some(envelope => envelope.id === id));
	}

	get id(): string {
		return this.secure.id;
	}

	get peer(): ChannelPeer {
		return this.secure.peer;
	}

	get closed(): boolean {
		return this.closing || this.closedWith !== undefined;
	}

	onMessage(listener: Listener<unknown>): { dispose(): void } {
		this.messageListeners.add(listener);
		return { dispose: () => { this.messageListeners.delete(listener); } };
	}

	onClose(listener: Listener<ChannelCloseReason>): { dispose(): void } {
		this.closeListeners.add(listener);
		return { dispose: () => { this.closeListeners.delete(listener); } };
	}

	/** Encrypts and sends a message in order; it is kept for resume even when the relay is unreachable right now. */
	send(message: unknown): Promise<void> {
		if (this.closing) {
			return Promise.reject(new Error("The channel is closed."));
		}
		const task = this.sendQueue.then(() => this.sendNow(JSON.stringify(message)));
		this.sendQueue = task.catch(() => undefined);
		return task;
	}

	/** Asks the peer for the frames after the last one received in order, e.g. after this side reconnected. */
	resume(peerEndpoint?: string): Promise<void> {
		if (peerEndpoint) {
			this.peerEndpoint = peerEndpoint;
		}
		return this.sendControl({ t: "resume", after: this.secure.lastReceived });
	}

	close(reason: ChannelCloseReason = "closed"): void {
		if (this.closedWith || this.closing) {
			return;
		}
		this.closing = true;
		if (reason !== "closed" && reason !== "resync" && reason !== "revoked") {
			this.finish(reason);
			return;
		}
		// The close frame goes out after everything queued before it, then the channel ends.
		const text = JSON.stringify({ $: "control", t: "close", reason });
		this.sendQueue = this.sendQueue.then(() => this.sendNow(text)).catch(() => undefined).then(() => this.finish(reason));
	}

	/** Called by the endpoint for every data envelope of this channel. */
	receive(envelope: RemoteEnvelope): void {
		if (this.closedWith) {
			return;
		}
		let body = envelope.body;
		if (envelope.parts > 1) {
			const entry = this.parts.get(envelope.id) ?? { seq: envelope.seq, parts: new Array<string>(envelope.parts), received: 0, total: envelope.parts };
			if (entry.total !== envelope.parts || entry.seq !== envelope.seq || entry.parts[envelope.part] !== undefined) {
				return;
			}
			entry.parts[envelope.part] = envelope.body;
			entry.received += 1;
			this.parts.set(envelope.id, entry);
			if (entry.received < entry.total) {
				return;
			}
			this.parts.delete(envelope.id);
			body = entry.parts.join("");
		}
		const from = envelope.from;
		this.receiveQueue = this.receiveQueue.then(() => this.open(envelope.seq, body, from)).catch(() => undefined);
	}

	/** Re-sends what the peer missed, or ends the channel when it is no longer buffered. */
	private async onResume(after: number): Promise<void> {
		if (after >= this.secure.lastSent) {
			return;
		}
		const first = this.sent[0];
		if (!first || first.seq > after + 1) {
			this.endpoint.log("remote.channel.resync", { channel: this.id });
			this.close("resync");
			return;
		}
		for (const entry of this.sent) {
			if (entry.seq > after) {
				for (const envelope of entry.envelopes) {
					this.endpoint.transmit({ ...envelope, to: this.peerEndpoint });
				}
			}
		}
		this.endpoint.log("remote.channel.resumed", { channel: this.id, frames: this.secure.lastSent - after });
	}

	private async open(seq: number, body: string, from: string | undefined): Promise<void> {
		if (this.closedWith) {
			return;
		}
		let text: string;
		try {
			text = await this.secure.open(seq, body);
		} catch (error) {
			if (error instanceof ChannelSequenceError) {
				// A later frame: some were lost. Ask once per gap; an earlier one is a duplicate.
				if (error.got > error.expected && this.resumeAskedFor !== error.expected) {
					this.resumeAskedFor = error.expected;
					if (from) {
						this.peerEndpoint = from;
					}
					await this.sendControl({ t: "resume", after: error.expected - 1 }).catch(() => undefined);
				}
				return;
			}
			this.endpoint.log("remote.channel.corrupt", { channel: this.id });
			this.close("corrupt");
			return;
		}
		// Authentic: the peer may have reconnected under a new endpoint id.
		if (from && from !== this.peerEndpoint) {
			this.peerEndpoint = from;
		}
		this.lastActivity = this.endpoint.now();
		this.lastHeard = this.lastActivity;
		if (this.awaySince !== undefined) {
			clearTimeout(this.awayTimer);
			this.awayTimer = undefined;
			this.awaySince = undefined;
		}
		let message: unknown;
		try {
			message = JSON.parse(text);
		} catch {
			return;
		}
		if (isObject(message) && message.$ === "control") {
			if (message.t === "resume" && typeof message.after === "number") {
				await this.onResume(message.after);
			} else if (message.t === "accepts") {
				this.peerInflates = message.deflate === true && canDeflate();
			} else if (message.t === "close") {
				this.finish(message.reason === "resync" ? "resync" : message.reason === "revoked" ? "revoked" : "peer");
			}
			return;
		}
		for (const listener of [...this.messageListeners]) {
			try {
				listener(message);
			} catch (error) {
				this.endpoint.log("remote.channel.listener_failed", { message: error instanceof Error ? error.message : String(error) });
			}
		}
	}

	private sendControl(message: { t: string; [key: string]: unknown }): Promise<void> {
		return this.send({ $: "control", ...message });
	}

	private async sendNow(text: string): Promise<void> {
		if (this.closedWith) {
			throw new Error("The channel is closed.");
		}
		const { seq, body } = await this.secure.seal(text, this.peerInflates);
		const parts = Math.max(1, Math.ceil(body.length / CHANNEL_PART_CHARS));
		if (parts > MAX_PARTS) {
			throw new Error("The message is too large for a channel.");
		}
		const id = globalThis.crypto.randomUUID();
		const envelopes: RemoteEnvelope[] = [];
		for (let part = 0; part < parts; part++) {
			envelopes.push({ t: "msg", id, to: this.peerEndpoint, ch: this.id, seq, part, parts, body: body.slice(part * CHANNEL_PART_CHARS, (part + 1) * CHANNEL_PART_CHARS) });
		}
		this.remember({ seq, envelopes, size: body.length });
		for (const envelope of envelopes) {
			this.endpoint.transmit(envelope);
		}
		this.lastActivity = this.endpoint.now();
	}

	private remember(entry: Sent): void {
		this.sent.push(entry);
		this.sentBytes += entry.size;
		// The newest frame always stays, even when it alone is over the limit.
		while (this.sent.length > 1 && this.sentBytes > this.endpoint.bufferBytes) {
			this.sentBytes -= this.sent.shift()!.size;
		}
	}

	/** Ends the channel without telling the peer. */
	finish(reason: ChannelCloseReason): void {
		if (this.closedWith) {
			return;
		}
		this.closedWith = reason;
		clearTimeout(this.awayTimer);
		this.awayTimer = undefined;
		this.sent.length = 0;
		this.parts.clear();
		this.endpoint.forget(this);
		for (const listener of [...this.closeListeners]) {
			try {
				listener(reason);
			} catch {
				// A close listener cannot stop the close.
			}
		}
		this.messageListeners.clear();
		this.closeListeners.clear();
	}
}

/** All channels of one relay connection. */
export class ChannelEndpoint {
	private readonly channels = new Map<string, Channel>();
	private readonly responding = new Map<string, { state: ResponderState; from: string; at: number }>();
	private readonly initiating = new Map<string, { state: InitiatorState; resolve(channel: Channel): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
	private readonly channelListeners = new Set<Listener<Channel>>();
	private readonly subscription: { dispose(): void };
	private readonly stateSubscription: { dispose(): void };
	/** This side's endpoint id on the relay while online; a new one after every reconnect. */
	private ownEndpoint: string | undefined;
	private queue: Promise<void> = Promise.resolve();
	readonly bufferBytes: number;

	constructor(private readonly options: ChannelEndpointOptions) {
		this.bufferBytes = options.bufferBytes ?? REMOTE_LIMITS.channelBufferBytes;
		this.subscription = options.connection.onEvent(event => this.onEvent(event));
		const state = options.connection.state;
		this.ownEndpoint = state.kind === "online" ? state.endpointId : undefined;
		this.stateSubscription = options.connection.onState(next => {
			if (next.kind !== "online" || next.endpointId === this.ownEndpoint) {
				return;
			}
			const reconnected = this.ownEndpoint !== undefined;
			this.ownEndpoint = next.endpointId;
			if (reconnected) {
				this.reconnected();
			}
		});
	}

	/** Channels that peers opened to this endpoint, once their handshake completes. */
	onChannel(listener: Listener<Channel>): { dispose(): void } {
		this.channelListeners.add(listener);
		return { dispose: () => { this.channelListeners.delete(listener); } };
	}

	/** Open channels, both directions. */
	get open(): Channel[] {
		return [...this.channels.values()];
	}

	/** Opens a channel to another endpoint; rejects when the peer does not answer or is not trusted. */
	async connect(peerEndpoint: string): Promise<Channel> {
		const ch = globalThis.crypto.randomUUID();
		const { frame, state } = await startHandshake(this.options.keys, ch, this.options.meta);
		return new Promise<Channel>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.initiating.delete(ch);
				reject(new Error("The other window did not answer."));
			}, this.options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
			(timer as { unref?: () => void }).unref?.();
			this.initiating.set(ch, { state, resolve, reject, timer });
			if (!this.transmit({ t: "msg", id: globalThis.crypto.randomUUID(), to: peerEndpoint, ch, seq: 0, part: 0, parts: 1, body: encodeHandshake(frame) })) {
				clearTimeout(timer);
				this.initiating.delete(ch);
				reject(new Error("Not connected to the relay."));
			}
		});
	}

	/** Closes every channel whose peer device is no longer trusted. */
	dropUntrusted(): void {
		for (const channel of this.open) {
			if (!this.options.trusts(channel.peer.identity)) {
				this.log("remote.channel.untrusted", { channel: channel.id });
				channel.close("revoked");
			}
		}
	}

	closeAll(reason: ChannelCloseReason = "closed"): void {
		for (const channel of this.open) {
			channel.close(reason);
		}
	}

	dispose(): void {
		this.subscription.dispose();
		this.stateSubscription.dispose();
		for (const pending of this.initiating.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error("The connection closed."));
		}
		this.initiating.clear();
		this.responding.clear();
		for (const channel of this.open) {
			channel.finish("disposed");
		}
		this.channelListeners.clear();
	}

	/** @internal */
	transmit(envelope: RemoteEnvelope): boolean {
		try {
			return this.options.connection.send(envelope);
		} catch (error) {
			this.log("remote.channel.send_failed", { message: error instanceof Error ? error.message : String(error) });
			return false;
		}
	}

	/** @internal */
	forget(channel: Channel): void {
		this.channels.delete(channel.id);
	}

	/** @internal */
	now(): number {
		return (this.options.now ?? Date.now)();
	}

	/** @internal */
	log(event: string, data: Record<string, unknown>): void {
		this.options.log?.(event, data);
	}

	private onEvent(event: RelayEvent): void {
		if (event.t === "msg") {
			// One queue for handshakes and data: the first frame of a channel can arrive while its handshake is
			// still being checked.
			if (event.seq === 0) {
				this.queue = this.queue.then(() => this.handshake(event)).catch(error => {
					this.log("remote.channel.handshake_failed", { message: error instanceof Error ? error.message : String(error) });
				});
			} else {
				this.queue = this.queue.then(() => this.channels.get(event.ch)?.receive(event));
			}
		} else if (event.t === "error" && event.code === "unreachable") {
			// The peer left; its channel waits for it to come back and resume, for a while. Logged once per absence.
			const channel = event.rid ? this.open.find(candidate => candidate.sentEnvelope(event.rid!)) : undefined;
			if (channel && channel.awaySince === undefined) {
				this.log("remote.channel.unreachable", { channel: channel.id });
				channel.markAway(this.awayGraceMs);
			}
		} else if (event.t === "presence.left") {
			for (const channel of this.open) {
				if (channel.peerEndpoint === event.endpointId) {
					channel.markAway(this.awayGraceMs);
				}
			}
		}
	}

	private get awayGraceMs(): number {
		return this.options.awayGraceMs ?? AWAY_GRACE_MS;
	}

	/**
	 * This side came back under a new endpoint id, and its peers still send to the old one. A channel this side
	 * opened asks its peer to resume: that tells the peer the new id and brings what was missed meanwhile. A viewer
	 * of this side reopens its chat once it sees the new id, so channels opened by peers end now instead of waiting
	 * for a close frame that went to the old id.
	 */
	private reconnected(): void {
		let resumed = 0;
		let closed = 0;
		for (const channel of this.open) {
			if (channel.initiator) {
				resumed += 1;
				void channel.resume().catch(() => undefined);
			} else {
				closed += 1;
				channel.close("closed");
			}
		}
		if (resumed + closed > 0) {
			this.log("remote.channel.reconnected", { resumed, closed });
		}
	}

	private async handshake(envelope: RemoteEnvelope): Promise<void> {
		const frame = decodeHandshake(envelope.body);
		const from = envelope.from;
		if (!frame || !from) {
			return;
		}
		const trusts = (identity: DeviceIdentity): boolean => this.options.trusts(identity);
		if (frame.hs === 1) {
			const answer = await answerHandshake(this.options.keys, frame, this.options.meta, trusts);
			this.sweepResponding();
			this.responding.set(answer.state.channel, { state: answer.state, from, at: this.now() });
			this.transmit({ t: "msg", id: globalThis.crypto.randomUUID(), to: from, ch: answer.state.channel, seq: 0, part: 0, parts: 1, body: encodeHandshake(answer.frame) });
			return;
		}
		if (frame.hs === 2) {
			const pending = this.initiating.get(envelope.ch);
			if (!pending) {
				return;
			}
			this.initiating.delete(envelope.ch);
			clearTimeout(pending.timer);
			try {
				const finished = await finishHandshake(pending.state, frame, trusts);
				this.transmit({ t: "msg", id: globalThis.crypto.randomUUID(), to: from, ch: envelope.ch, seq: 0, part: 0, parts: 1, body: encodeHandshake(finished.frame) });
				const channel = new Channel(this, finished.channel, from, true);
				this.channels.set(channel.id, channel);
				this.log("remote.channel.opened", { channel: channel.id, initiator: true, peerKind: channel.peer.identity.kind });
				pending.resolve(channel);
			} catch (error) {
				pending.reject(error instanceof Error ? error : new Error(String(error)));
			}
			return;
		}
		const responding = this.responding.get(envelope.ch);
		if (!responding || responding.from !== from) {
			return;
		}
		this.responding.delete(envelope.ch);
		const secure = await confirmHandshake(responding.state, frame);
		const channel = new Channel(this, secure, from, false);
		this.channels.set(channel.id, channel);
		this.log("remote.channel.opened", { channel: channel.id, initiator: false, peerKind: channel.peer.identity.kind });
		for (const listener of [...this.channelListeners]) {
			try {
				listener(channel);
			} catch (error) {
				this.log("remote.channel.listener_failed", { message: error instanceof Error ? error.message : String(error) });
			}
		}
	}

	/** Half-finished handshakes are dropped after the handshake timeout. */
	private sweepResponding(): void {
		const now = this.now();
		for (const [id, entry] of this.responding) {
			if (now - entry.at > HANDSHAKE_TIMEOUT_MS) {
				this.responding.delete(id);
			}
		}
	}
}
