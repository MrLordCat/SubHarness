/** Everything the client runs on: the relay connection, the device list, channels and the account's lists. */
import { ChannelEndpoint } from "../remote/channel";
import { RemoteAccountView } from "../remote/client-session";
import { isAccountReset, RemoteConnection, RemoteRequestError } from "../remote/connection";
import { formatLinkCode, newLinkCode, parseLinkSecret, type DeviceKeys } from "../remote/crypto";
import { DeviceDirectory } from "../remote/devices";
import { runLink, type LinkResult } from "../remote/linking";
import { openPushPayload, type PushPayload } from "../remote/push";
import { REMOTE_PROTOCOL_VERSION, type DeviceIdentity } from "../remote/protocol";
import { DEFAULT_RELAY_URL, type SubHarnessHost } from "./host";
import { deviceKind, loadKeys } from "./keys";

/** Version of the client bundle, set by the build. */
declare const SUBHARNESS_REMOTE_VERSION: string;
export const CLIENT_VERSION = typeof SUBHARNESS_REMOTE_VERSION === "string" ? SUBHARNESS_REMOTE_VERSION : "dev";

export class RemoteClient {
	private readonly listeners = new Set<() => void>();
	private readonly pushListeners = new Set<(payload: PushPayload) => void>();
	/** The connection the push token was last registered on; every connect registers again (tokens rotate). */
	private pushRegisteredOn: string | undefined;
	private pushRegistering = false;
	private credentialErrorText: string | undefined;

	private constructor(
		readonly host: SubHarnessHost,
		readonly keys: DeviceKeys,
		readonly connection: RemoteConnection,
		readonly directory: DeviceDirectory,
		readonly endpoint: ChannelEndpoint,
		readonly account: RemoteAccountView,
	) {
		const changed = (): void => this.notifyChanged();
		connection.onState(changed);
		directory.onDidChange(changed);
		account.onDidChange(changed);
		connection.onState(state => {
			if (isAccountReset(state)) {
				// The account starts empty: a registration made for the old one must not mask the next connect.
				this.pushRegisteredOn = undefined;
			}
		});
		connection.onState(() => void this.registerPush());
		directory.onDidChange(() => void this.registerPush());
		host.onEvent?.(event => {
			// A phone wakes up: reconnect at once instead of waiting for the next retry.
			if (event.type === "resume" && !connection.online) {
				connection.reconnectNow();
			}
			if (event.type === "push" && event.data) {
				void this.openPush(event.data);
			}
		});
	}

	/** Why getCredential() last failed, bounded; cleared when it succeeds. The signed-out screen shows it. */
	get credentialError(): string | undefined {
		return this.credentialErrorText;
	}

	private notifyChanged(): void {
		for (const listener of [...this.listeners]) {
			listener();
		}
	}

	private setCredentialError(error: unknown): void {
		const message = error instanceof Error ? error.message : error === undefined ? "" : String(error);
		const next = message.trim().slice(0, 300) || undefined;
		if (next === this.credentialErrorText) {
			return;
		}
		this.credentialErrorText = next;
		this.notifyChanged();
	}

	/** Fires when the user taps a push: the shell opens its chat. */
	onPush(listener: (payload: PushPayload) => void): () => void {
		this.pushListeners.add(listener);
		return () => this.pushListeners.delete(listener);
	}

	/** Gives the relay this device's push token once it is linked, on every connect. */
	private async registerPush(): Promise<void> {
		const state = this.connection.state;
		if (!this.host.pushToken || this.pushRegistering || state.kind !== "online" || this.pushRegisteredOn === state.endpointId
			|| this.directory.current?.selfState !== "trusted") {
			return;
		}
		this.pushRegistering = true;
		try {
			const token = await this.host.pushToken();
			if (!token) {
				return;
			}
			if (token.provider === "expo") {
				await this.connection.request({ t: "push.register", provider: "expo", token: token.token });
			} else if (typeof token.subscription === "object" && token.subscription !== null) {
				await this.connection.request({ t: "push.register", provider: "webpush", subscription: token.subscription as Record<string, unknown> });
			} else {
				return;
			}
			this.pushRegisteredOn = state.endpointId;
		} catch (error) {
			if (error instanceof RemoteRequestError && error.code === "forbidden") {
				// The relay has no push yet: keep this endpoint handled so it is not retried on every change.
				this.pushRegisteredOn = state.endpointId;
				console.info("SubHarness Remote: push is not available on this relay yet.");
				return;
			}
			console.warn("SubHarness Remote: push registration failed:", error instanceof Error ? error.message : String(error));
		} finally {
			this.pushRegistering = false;
		}
	}

	private async openPush(data: string): Promise<void> {
		let value: unknown = data;
		try {
			value = JSON.parse(data);
		} catch {
			// openPushPayload takes the text too.
		}
		const payload = await openPushPayload(this.keys, this.directory, value);
		if (!payload) {
			return;
		}
		for (const listener of [...this.pushListeners]) {
			listener(payload);
		}
	}

	/**
	 * A page that goes away closes its channels, so the window drops its viewers. A page back from the
	 * back/forward cache has closed channels and restarts instead of showing a chat that no longer answers.
	 */
	private watchPage(): void {
		if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
			return;
		}
		window.addEventListener("pagehide", () => this.endpoint.closeAll("closed"));
		window.addEventListener("pageshow", event => {
			if (event.persisted && typeof location !== "undefined") {
				location.reload();
			}
		});
	}

	static async start(host: SubHarnessHost): Promise<RemoteClient> {
		const keys = await loadKeys(host);
		const app = `${deviceKind(host)}/${CLIENT_VERSION}`;
		// Called before every connection attempt and on every 4401: the host hands out a fresh credential each time.
		// `client` is assigned before start(), and every call here happens after that.
		const credential = async (): Promise<string | undefined> => {
			try {
				const value = await host.getCredential();
				client.setCredentialError(undefined);
				return `${value.kind}.${value.value}`;
			} catch (error) {
				client.setCredentialError(error);
				return undefined;
			}
		};
		const connection = new RemoteConnection({
			url: host.relayUrl ?? DEFAULT_RELAY_URL, keys, app,
			credentials: { credential, refresh: credential },
		});
		const directory = new DeviceDirectory(connection, keys);
		const endpoint = new ChannelEndpoint({ connection, keys, meta: { protocol: REMOTE_PROTOCOL_VERSION, app }, trusts: identity => directory.trusts(identity) });
		const account = new RemoteAccountView({ connection, directory, endpoint, keys });
		const client = new RemoteClient(host, keys, connection, directory, endpoint, account);
		client.watchPage();
		connection.start();
		return client;
	}

	onDidChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** This device is new: show the returned code; resolves when a trusted device has linked it. */
	linkThisDevice(callbacks: { code(code: string): void; comparison(code: string): void; signal: AbortSignal }): Promise<LinkResult> {
		const secret = newLinkCode();
		callbacks.code(formatLinkCode(secret.secret));
		return runLink({
			connection: this.connection, directory: this.directory, keys: this.keys, secret, mode: "open", role: "new", signal: callbacks.signal,
			compare: async code => {
				callbacks.comparison(code);
				return true;
			},
		});
	}

	/** This device is trusted: link the device that shows `typed`; `confirm` decides after comparing the codes. */
	linkAnother(typed: string, confirm: (code: string, peer: DeviceIdentity) => Promise<boolean>, signal: AbortSignal): Promise<LinkResult> {
		const secret = parseLinkSecret(typed);
		if (!secret) {
			return Promise.reject(new Error("Enter the ten letters and digits the new device shows."));
		}
		return runLink({ connection: this.connection, directory: this.directory, keys: this.keys, secret, mode: "join", role: "trusted", compare: confirm, signal });
	}
}
