/**
 * One endpoint's connection to the relay: WebSocket, challenge and hello, heartbeat, requests with `rid`,
 * close codes and reconnects. Imports nothing from Node or VS Code, so the remote client uses it as well; the
 * WebSocket constructor, clock and timers are injectable for tests.
 */
import { signHello, type DeviceKeys } from "./crypto";
import {
	parseRelayFrame, REMOTE_CLOSE, REMOTE_CLOSE_REASON, REMOTE_LIMITS, REMOTE_PROTOCOL_VERSION, REMOTE_SUBPROTOCOL, REMOTE_WS_PATH,
	type ClientFrame, type DeviceState, type RelayFrame, type RemoteErrorCode, type RemoteUpdateNeed,
} from "./protocol";

/** The part of the WebSocket API the connection uses; browsers and Node 22+ have it as the global WebSocket. */
export interface WebSocketLike {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	onopen: ((event: unknown) => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: { code: number; reason: string }) => void) | null;
	onerror: ((event: unknown) => void) | null;
}

export type WebSocketFactory = (url: string, protocols: string[]) => WebSocketLike;

export interface RemoteCredentialSource {
	/** `oidc.<access token>` or `ticket.<ws ticket>`; undefined when signed out. */
	credential(): Promise<string | undefined>;
	/** The relay refused the credential (4401): a fresh one, or undefined when signing in again is needed. */
	refresh(): Promise<string | undefined>;
	/** A reconnect is likely within seconds: a source that fetches credentials can fetch the next one already. */
	prepare?(): void;
}

export type RemoteConnectionState =
	| { kind: "idle" }
	| { kind: "connecting"; attempt: number }
	| { kind: "online"; endpointId: string; deviceState: DeviceState; relayProtocol: number; serverTime: number }
	/** Waiting before the next attempt; `retryAt` is epoch ms. */
	| { kind: "waiting"; retryAt: number; reason: string; attempt: number }
	/** No credential: the user has to sign in. */
	| { kind: "signedOut" }
	/** The relay refused this device or this version; reconnecting will not help until something changes. */
	/** code: the relay's error code before it closed, e.g. "conflict" for keys known under another account. */
	/** closeReason: the close frame's reason, e.g. REMOTE_CLOSE_REASON.accountReset. */
	| { kind: "stopped"; reason: "forbidden" | "update"; message: string; need?: RemoteUpdateNeed; code?: string; closeReason?: string };

/** The owner reset Remote on nodividin.ee: the account starts empty, and nothing reconnects without the user. */
export function isAccountReset(state: RemoteConnectionState): boolean {
	return state.kind === "stopped" && state.reason === "forbidden" && state.closeReason === REMOTE_CLOSE_REASON.accountReset;
}

export interface RemoteConnectionOptions {
	/** Relay base URL (`https://…`, `http://127.0.0.1:8098`) or the full `ws(s)://…/v1/ws` URL. */
	url: string;
	keys: DeviceKeys;
	/** `<kind>/<version>`, e.g. "vscode/2.2.0". */
	app: string;
	credentials: RemoteCredentialSource;
	WebSocket?: WebSocketFactory;
	/** Pause after each consecutive failure; the last value repeats. */
	retryDelaysMs?: readonly number[];
	requestTimeoutMs?: number;
	now?: () => number;
	setTimeout?: (callback: () => void, ms: number) => unknown;
	clearTimeout?: (handle: unknown) => void;
	/** 0 ≤ value < 1; spreads reconnects of many windows after a relay restart. */
	random?: () => number;
	log?: (event: string, data: Record<string, unknown>) => void;
}

/** The relay answered a request with an error frame, or the request could not be answered. */
export class RemoteRequestError extends Error {
	constructor(readonly code: RemoteErrorCode | "offline" | "timeout" | "closed", message: string, readonly need?: RemoteUpdateNeed) {
		super(message);
		this.name = "RemoteRequestError";
	}
}

export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 10_000, 30_000, 60_000, 120_000, 300_000];

/** A connection heard from this recently needs no check after a wake-up. */
const WAKE_FRESH_MS = 3_000;
/** How long the relay may take to answer after a wake-up before the connection counts as dead. */
const WAKE_ANSWER_MS = 1_500;
/** Without an answer by then, the next credential is fetched already. */
const WAKE_PREPARE_MS = 500;
/** A connection attempt this old at a wake-up was started before the device slept. */
const WAKE_ATTEMPT_MS = 5_000;

/** A frame the relay pushes on its own: envelopes, registry and presence changes, link events. */
export type RelayEvent = Exclude<RelayFrame, { t: "challenge" | "welcome" | "pong" | "ok" }>;

type RequestFrame = Extract<ClientFrame, { rid: string }>;
type Distribute<T> = T extends unknown ? Omit<T, "rid"> : never;
/** A request frame without its `rid`, which the connection adds. */
export type RemoteRequest = Distribute<RequestFrame>;

interface Pending {
	resolve(frame: RelayFrame): void;
	reject(error: Error): void;
	timer: unknown;
}

type Listener<T> = (value: T) => void;

class Emitter<T> {
	private readonly listeners = new Set<Listener<T>>();

	on(listener: Listener<T>): { dispose(): void } {
		this.listeners.add(listener);
		return { dispose: () => { this.listeners.delete(listener); } };
	}

	fire(value: T, onError: (error: unknown) => void): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(value);
			} catch (error) {
				onError(error);
			}
		}
	}

	clear(): void {
		this.listeners.clear();
	}
}

/** `https://host` → `wss://host/v1/ws`; a URL that already names a ws(s) path is kept. */
export function relaySocketUrl(base: string): string {
	const url = new URL(base);
	if (url.protocol === "http:" || url.protocol === "https:") {
		url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
	}
	if (url.protocol !== "ws:" && url.protocol !== "wss:") {
		throw new Error(`Unsupported relay URL scheme: ${url.protocol}`);
	}
	if (url.pathname === "/" || url.pathname === "") {
		url.pathname = REMOTE_WS_PATH;
	}
	url.hash = "";
	return url.toString();
}

export class RemoteConnection {
	private readonly options: RemoteConnectionOptions;
	private readonly socketUrl: string;
	private readonly retryDelays: readonly number[];
	private readonly states = new Emitter<RemoteConnectionState>();
	private readonly events = new Emitter<RelayEvent>();
	private readonly pending = new Map<string, Pending>();
	private current: RemoteConnectionState = { kind: "idle" };
	private socket: WebSocketLike | undefined;
	/** Bumped for every socket; callbacks of an older socket are ignored. */
	private generation = 0;
	private running = false;
	private failures = 0;
	private refreshedAfter401 = false;
	private lastError: { code: string; message: string; need?: RemoteUpdateNeed } | undefined;
	private lastReceivedAt = 0;
	private heardBefore = 0;
	private attemptAt = 0;
	private wakeTimer: unknown;
	private heartbeat: unknown;
	private helloTimer: unknown;
	private retryTimer: unknown;
	private ridCounter = 0;
	private readonly ridPrefix = Math.random().toString(36).slice(2, 8);

	constructor(options: RemoteConnectionOptions) {
		this.options = options;
		this.socketUrl = relaySocketUrl(options.url);
		this.retryDelays = options.retryDelaysMs?.length ? options.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
	}

	get state(): RemoteConnectionState {
		return this.current;
	}

	get online(): boolean {
		return this.current.kind === "online";
	}

	get deviceId(): string {
		return this.options.keys.identity.deviceId;
	}

	/** When the relay was last heard on the connection before this one, or on the lost one while offline; 0 before the first. */
	get lastHeardBefore(): number {
		return this.heardBefore;
	}

	onState(listener: Listener<RemoteConnectionState>): { dispose(): void } {
		return this.states.on(listener);
	}

	onEvent(listener: Listener<RelayEvent>): { dispose(): void } {
		return this.events.on(listener);
	}

	/** Connects and keeps reconnecting until stop(). */
	start(): void {
		if (this.running) {
			return;
		}
		this.running = true;
		this.failures = 0;
		void this.connect();
	}

	/** Closes the connection and stops reconnecting. */
	stop(): void {
		this.running = false;
		this.clearRetry();
		this.closeSocket(1000, "stopped");
		this.setState({ kind: "idle" });
	}

	/** Connects at once, skipping a pending pause; also leaves the signedOut and stopped states. */
	reconnectNow(): void {
		this.running = true;
		this.failures = 0;
		this.clearRetry();
		this.closeSocket(1000, "reconnect");
		void this.connect();
	}

	/**
	 * The device woke up, the page came to the front or the network changed. Connects at once when the connection is
	 * down or silent for longer than a live one can be; else asks the relay and reconnects when it does not answer.
	 * With `moved` (another network) it asks even when the relay was heard a moment ago: that was on the old one.
	 */
	wake(moved = false): void {
		if (this.current.kind === "waiting" || (this.current.kind === "connecting" && this.now() - this.attemptAt >= WAKE_ATTEMPT_MS)) {
			this.reconnectNow();
			return;
		}
		const heard = this.lastReceivedAt;
		const silent = this.now() - heard;
		if (!this.online || this.wakeTimer !== undefined || (silent < WAKE_FRESH_MS && !moved)) {
			return;
		}
		if (silent >= REMOTE_LIMITS.idleTimeoutMs) {
			this.log("remote.connection.slept", {});
			this.reconnectNow();
			return;
		}
		this.send({ t: "ping" });
		this.wakeTimer = this.timeout(() => {
			this.wakeTimer = undefined;
			if (this.lastReceivedAt !== heard) {
				return;
			}
			this.options.credentials.prepare?.();
			this.wakeTimer = this.timeout(() => {
				this.wakeTimer = undefined;
				if (this.lastReceivedAt === heard) {
					this.log("remote.connection.no_answer", {});
					this.reconnectNow();
				}
			}, WAKE_ANSWER_MS - WAKE_PREPARE_MS);
		}, WAKE_PREPARE_MS);
	}

	dispose(): void {
		this.stop();
		this.states.clear();
		this.events.clear();
	}

	/** Sends a frame that has no answer (envelopes, link messages, presence); false when offline. */
	send(frame: ClientFrame): boolean {
		if (!this.online || !this.socket) {
			return false;
		}
		const text = JSON.stringify(frame);
		if (utf8Length(text) > REMOTE_LIMITS.frameBytes) {
			throw new RemoteRequestError("too_large", "The frame is larger than the relay accepts.");
		}
		try {
			this.socket.send(text);
			return true;
		} catch {
			return false;
		}
	}

	/** Sends a request and resolves with its `ok` or response frame; rejects with RemoteRequestError. */
	request(frame: RemoteRequest, timeoutMs = this.options.requestTimeoutMs ?? 15_000): Promise<RelayFrame> {
		if (!this.online || !this.socket) {
			return Promise.reject(new RemoteRequestError("offline", "Not connected to the relay."));
		}
		const rid = `${this.ridPrefix}${(++this.ridCounter).toString(36)}`;
		return new Promise<RelayFrame>((resolve, reject) => {
			const timer = this.timeout(() => {
				this.pending.delete(rid);
				reject(new RemoteRequestError("timeout", `The relay did not answer ${frame.t}.`));
			}, timeoutMs);
			this.pending.set(rid, { resolve, reject, timer });
			try {
				if (!this.send({ ...frame, rid } as ClientFrame)) {
					throw new RemoteRequestError("offline", "Not connected to the relay.");
				}
			} catch (error) {
				this.pending.delete(rid);
				this.clear(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	/**
	 * Sends the parts of one request under a single `rid`, which the relay joins, and resolves with the one answer
	 * after the last part. An answer before that (a refusal) settles it, and the remaining parts are not sent.
	 */
	requestParts(frames: readonly RemoteRequest[], timeoutMs = this.options.requestTimeoutMs ?? 15_000): Promise<RelayFrame> {
		if (frames.length === 1) {
			return this.request(frames[0], timeoutMs);
		}
		if (frames.length === 0 || !this.online || !this.socket) {
			return Promise.reject(new RemoteRequestError(frames.length === 0 ? "bad_frame" : "offline", frames.length === 0 ? "Nothing to send." : "Not connected to the relay."));
		}
		const rid = `${this.ridPrefix}${(++this.ridCounter).toString(36)}`;
		return new Promise<RelayFrame>((resolve, reject) => {
			const timer = this.timeout(() => {
				this.pending.delete(rid);
				reject(new RemoteRequestError("timeout", `The relay did not answer ${frames[0].t}.`));
			}, timeoutMs);
			this.pending.set(rid, { resolve, reject, timer });
			const fail = (error: unknown): void => {
				if (this.pending.delete(rid)) {
					this.clear(timer);
					reject(error instanceof Error ? error : new Error(String(error)));
				}
			};
			void (async () => {
				for (const frame of frames) {
					if (!this.pending.has(rid)) {
						return;
					}
					if (!this.send({ ...frame, rid } as ClientFrame)) {
						throw new RemoteRequestError("offline", "Not connected to the relay.");
					}
					// Lets an early refusal arrive before the next part goes out.
					await new Promise<void>(next => setTimeout(next, 0));
				}
			})().catch(fail);
		});
	}

	private async connect(): Promise<void> {
		if (!this.running) {
			return;
		}
		const generation = ++this.generation;
		const attempt = this.failures + 1;
		this.attemptAt = this.now();
		this.setState({ kind: "connecting", attempt });
		let credential: string | undefined;
		try {
			credential = await this.options.credentials.credential();
		} catch (error) {
			if (generation === this.generation) {
				this.retry(`credential failed: ${messageOf(error)}`);
			}
			return;
		}
		if (generation !== this.generation || !this.running) {
			return;
		}
		if (!credential) {
			this.setState({ kind: "signedOut" });
			return;
		}
		this.open(generation, credential);
	}

	private open(generation: number, credential: string): void {
		const factory = this.options.WebSocket ?? defaultWebSocket();
		let socket: WebSocketLike;
		try {
			socket = factory(this.socketUrl, [REMOTE_SUBPROTOCOL, credential]);
		} catch (error) {
			this.retry(`socket failed: ${messageOf(error)}`);
			return;
		}
		this.socket = socket;
		this.lastError = undefined;
		this.lastReceivedAt = this.now();
		// The relay sends its challenge first; without it in time the connection is dead.
		this.helloTimer = this.timeout(() => {
			if (generation === this.generation && !this.online) {
				this.log("remote.connection.hello_timeout", {});
				this.closeSocket(1000, "no welcome");
				this.retry("no welcome from the relay");
			}
		}, REMOTE_LIMITS.helloTimeoutMs + 5_000);
		socket.onmessage = event => {
			if (generation === this.generation) {
				void this.receive(generation, event.data);
			}
		};
		socket.onclose = event => {
			if (generation === this.generation) {
				this.closed(event.code, event.reason);
			}
		};
		socket.onerror = () => {
			// onclose follows with the code.
		};
	}

	private async receive(generation: number, data: unknown): Promise<void> {
		if (typeof data !== "string") {
			this.log("remote.connection.binary_frame", {});
			return;
		}
		this.lastReceivedAt = this.now();
		const frame = parseRelayFrame(data);
		if (!frame) {
			this.log("remote.connection.bad_frame", { length: data.length });
			return;
		}
		switch (frame.t) {
			case "challenge": {
				const sig = await signHello(this.options.keys, frame.nonce, REMOTE_PROTOCOL_VERSION);
				if (generation !== this.generation || !this.socket) {
					return;
				}
				this.socket.send(JSON.stringify({
					t: "hello", protocol: REMOTE_PROTOCOL_VERSION, app: this.options.app, identity: this.options.keys.signedIdentity, sig,
				} satisfies ClientFrame));
				return;
			}
			case "welcome":
				this.welcome(frame);
				return;
			case "pong":
				return;
			case "ok":
				this.settle(frame.rid, frame);
				return;
			case "error":
				if (frame.rid !== undefined && this.pending.has(frame.rid)) {
					this.settle(frame.rid, frame);
					return;
				}
				this.lastError = { code: frame.code, message: frame.message, ...(frame.need ? { need: frame.need } : {}) };
				// An envelope to a peer that left comes back for every frame; the channels log that once per absence.
				if (frame.code !== "unreachable") {
					this.log("remote.connection.error", { code: frame.code, ...(frame.need ? { need: frame.need } : {}) });
				}
				this.events.fire(frame, error => this.listenerFailed(error));
				return;
			default:
				if ("rid" in frame && typeof frame.rid === "string" && this.pending.has(frame.rid)) {
					this.settle(frame.rid, frame);
					return;
				}
				this.events.fire(frame, error => this.listenerFailed(error));
		}
	}

	private welcome(frame: Extract<RelayFrame, { t: "welcome" }>): void {
		this.clear(this.helloTimer);
		this.failures = 0;
		this.refreshedAfter401 = false;
		this.log("remote.connection.online", { deviceState: frame.deviceState, relayProtocol: frame.protocol });
		this.setState({ kind: "online", endpointId: frame.endpointId, deviceState: frame.deviceState, relayProtocol: frame.protocol, serverTime: frame.serverTime });
		this.scheduleHeartbeat(this.generation);
	}

	private scheduleHeartbeat(generation: number): void {
		this.clear(this.heartbeat);
		this.heartbeat = this.timeout(() => {
			if (generation !== this.generation || !this.online) {
				return;
			}
			if (this.now() - this.lastReceivedAt >= REMOTE_LIMITS.idleTimeoutMs) {
				this.log("remote.connection.idle", {});
				this.closeSocket(1000, "idle");
				this.retry("the relay went silent");
				return;
			}
			this.send({ t: "ping" });
			this.scheduleHeartbeat(generation);
		}, REMOTE_LIMITS.heartbeatMs);
	}

	private closed(code: number, reason: string): void {
		this.socket = undefined;
		this.keepHeard();
		this.clearSocketTimers();
		this.rejectPending(new RemoteRequestError("closed", "The relay connection closed."));
		this.log("remote.connection.closed", { code });
		if (!this.running) {
			this.setState({ kind: "idle" });
			return;
		}
		switch (code) {
			case REMOTE_CLOSE.unauthorized:
				void this.reauthorize();
				return;
			case REMOTE_CLOSE.forbidden:
				this.setState({
					kind: "stopped", reason: "forbidden", message: this.lastError?.message ?? (reason || "The relay refused this device."),
					...(this.lastError?.code ? { code: this.lastError.code } : {}),
					...(reason ? { closeReason: reason.slice(0, 123) } : {}),
				});
				return;
			case REMOTE_CLOSE.unsupportedProtocol: {
				const need = this.lastError?.need ?? (isNeed(reason) ? reason : undefined);
				this.setState({ kind: "stopped", reason: "update", message: this.lastError?.message ?? "The relay does not support this protocol version.", ...(need ? { need } : {}) });
				return;
			}
			case REMOTE_CLOSE.rateLimited:
				// Too many messages: wait at least the second step of the schedule.
				this.failures = Math.max(this.failures, 1);
				this.retry("rate limited");
				return;
			default:
				this.retry(reason || `closed with ${code}`);
		}
	}

	/** One refresh per 4401; a second 4401 right after it waits like any failure. */
	private async reauthorize(): Promise<void> {
		const generation = this.generation;
		if (this.refreshedAfter401) {
			this.retry("credential refused again");
			return;
		}
		this.refreshedAfter401 = true;
		let credential: string | undefined;
		try {
			credential = await this.options.credentials.refresh();
		} catch (error) {
			if (generation === this.generation) {
				this.retry(`credential refresh failed: ${messageOf(error)}`);
			}
			return;
		}
		if (generation !== this.generation || !this.running) {
			return;
		}
		if (!credential) {
			this.setState({ kind: "signedOut" });
			return;
		}
		const next = ++this.generation;
		this.attemptAt = this.now();
		this.setState({ kind: "connecting", attempt: this.failures + 1 });
		this.open(next, credential);
	}

	private retry(reason: string): void {
		if (!this.running) {
			return;
		}
		this.clearRetry();
		const base = this.retryDelays[Math.min(this.failures, this.retryDelays.length - 1)];
		this.failures += 1;
		// ±20% so that windows do not reconnect in lockstep.
		const delay = Math.round(base * (0.8 + 0.4 * (this.options.random ?? Math.random)()));
		const retryAt = this.now() + delay;
		this.log("remote.connection.retry", { attempt: this.failures, delayMs: delay });
		this.setState({ kind: "waiting", retryAt, reason, attempt: this.failures });
		this.retryTimer = this.timeout(() => {
			this.retryTimer = undefined;
			void this.connect();
		}, delay);
	}

	private settle(rid: string, frame: RelayFrame): void {
		const pending = this.pending.get(rid);
		if (!pending) {
			return;
		}
		this.pending.delete(rid);
		this.clear(pending.timer);
		if (frame.t === "error") {
			pending.reject(new RemoteRequestError(frame.code, frame.message, frame.need));
		} else {
			pending.resolve(frame);
		}
	}

	private rejectPending(error: Error): void {
		for (const pending of this.pending.values()) {
			this.clear(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
	}

	/** Called before the state leaves online. */
	private keepHeard(): void {
		if (this.online) {
			this.heardBefore = this.lastReceivedAt;
		}
	}

	private closeSocket(code: number, reason: string): void {
		const socket = this.socket;
		this.socket = undefined;
		this.keepHeard();
		this.generation += 1;
		this.clearSocketTimers();
		this.rejectPending(new RemoteRequestError("closed", "The relay connection closed."));
		if (socket) {
			socket.onmessage = null;
			socket.onclose = null;
			try {
				socket.close(code, reason);
			} catch {
				// Already closed.
			}
		}
	}

	private clearSocketTimers(): void {
		this.clear(this.heartbeat);
		this.clear(this.helloTimer);
		this.clear(this.wakeTimer);
		this.heartbeat = undefined;
		this.helloTimer = undefined;
		this.wakeTimer = undefined;
	}

	private clearRetry(): void {
		this.clear(this.retryTimer);
		this.retryTimer = undefined;
	}

	private setState(state: RemoteConnectionState): void {
		this.current = state;
		this.states.fire(state, error => this.listenerFailed(error));
	}

	private listenerFailed(error: unknown): void {
		this.log("remote.connection.listener_failed", { message: messageOf(error) });
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}

	private timeout(callback: () => void, ms: number): unknown {
		const handle = (this.options.setTimeout ?? ((cb: () => void, delay: number) => setTimeout(cb, delay)))(callback, ms);
		(handle as { unref?: () => void } | undefined)?.unref?.();
		return handle;
	}

	private clear(handle: unknown): void {
		if (handle !== undefined) {
			(this.options.clearTimeout ?? ((value: unknown) => clearTimeout(value as ReturnType<typeof setTimeout>)))(handle);
		}
	}

	private log(event: string, data: Record<string, unknown>): void {
		this.options.log?.(event, data);
	}
}

function defaultWebSocket(): WebSocketFactory {
	const ctor = (globalThis as { WebSocket?: new (url: string, protocols: string[]) => WebSocketLike }).WebSocket;
	if (!ctor) {
		throw new Error("This runtime has no WebSocket.");
	}
	return (url, protocols) => new ctor(url, protocols);
}

function isNeed(value: string): value is RemoteUpdateNeed {
	return value === "update-extension" || value === "update-client" || value === "update-server";
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function utf8Length(text: string): number {
	let bytes = 0;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			bytes += 4;
			index++;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}
