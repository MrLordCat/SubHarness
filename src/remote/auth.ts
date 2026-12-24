/**
 * Sign-in to the nodividin account (OIDC authorization code + PKCE, public native client) as a VS Code
 * authentication provider. The relay accepts the access token; nothing here touches the network until the
 * user signs in or the remote connection asks for a token. The relay's `GET /v1/config` names the issuer and
 * the client id (ZITADEL generates the id), and the stored session keeps both, so a refresh or a sign-out
 * works while the relay is unreachable.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as vscode from "vscode";
import { readGeneration, withFileLock, writeGeneration } from "./refresh-lock";

export const NODIVIDIN_AUTH_ID = "nodividin";
export const NODIVIDIN_AUTH_LABEL = "nodividin";
export const DEFAULT_NODIVIDIN_ISSUER = "https://id.nodividin.ee";
export const NODIVIDIN_SCOPES: readonly string[] = ["openid", "profile", "email", "offline_access"];
/** `service` of a nodividin Remote relay in its `/v1/config`. */
export const NODIVIDIN_RELAY_SERVICE = "nodividin-remote";
/** Path of the vscode:// redirect the identity server sends the browser back to. */
export const REMOTE_CALLBACK_PATH = "/remote/callback";
/** The nodividin page a production loopback sign-in sends the browser to instead of a bare local page. */
export const NODIVIDIN_SIGNED_IN_PAGE = "https://nodividin.ee/remote/signed-in";
/** Secret with the signed-in session, shared by every window of the profile. */
export const NODIVIDIN_SESSION_SECRET = "llamacpp.remote.nodividin.session";
/** Secret through which the window that got the vscode:// callback hands it to the window that signs in. */
export const NODIVIDIN_CALLBACK_SECRET = "llamacpp.remote.nodividin.callback";

const EXTENSION_ID = "mrlordcat.llama-vscode-chat";
const FETCH_TIMEOUT_MS = 15_000;
const REVOKE_TIMEOUT_MS = 5_000;
const DEFAULT_SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const CALLBACK_MAX_AGE_MS = 10 * 60_000;
const EXPIRY_MARGIN_MS = 60_000;
const DEFAULT_EXPIRES_IN_S = 3600;
/** The relay serves /v1/config with `Cache-Control: max-age=300`. */
const RELAY_CONFIG_TTL_MS = 5 * 60_000;
/** Name of the lock and generation files in the profile-wide lock folder. */
const REFRESH_LOCK_NAME = "nodividin-refresh";
/** A session another window wrote this recently may not have reached this window's view of the secrets yet. */
const GENERATION_FRESH_MS = 60_000;
const GENERATION_WAIT_MS = 3_000;
const GENERATION_POLL_MS = 50;

/** SUBHARNESS_REMOTE_ISSUER: a development issuer that wins over the relay's; undefined when unset. */
export function nodividinIssuerOverride(): string | undefined {
	const value = process.env.SUBHARNESS_REMOTE_ISSUER?.trim();
	return value ? value.replace(/\/+$/, "") : undefined;
}

/** What the provider needs from VS Code and the network; everything is injectable for tests. */
export interface NodividinAuthDeps {
	/** Profile-wide secret storage; its onDidChange fires in every window. */
	secrets: Pick<vscode.SecretStorage, "get" | "store" | "delete" | "onDidChange">;
	/** Relay base URL (llamacpp.remote.serverUrl); its `/v1/config` names the issuer and the client id. */
	relayUrl(): string;
	/** A development issuer (SUBHARNESS_REMOTE_ISSUER) that wins over the relay's; undefined for the relay's. */
	issuer?(): string | undefined;
	/** Tests: a client id that wins over the relay's. */
	clientId?: string;
	fetch?: typeof fetch;
	openExternal(uri: string): Thenable<boolean>;
	/** `vscode.env.uriScheme`: "vscode", "vscode-insiders". */
	uriScheme(): string;
	now?: () => number;
	/** Events `remote.auth.*`; data never holds tokens, codes, verifiers or user names. */
	log?: (event: string, data: Record<string, unknown>) => void;
	/** Sign-in timeout, 5 minutes by default. */
	timeoutMs?: number;
	/** Shown after the browser opens: "another" starts the loopback flow, "cancel" stops the sign-in. */
	waiting?: () => Promise<"another" | "cancel" | undefined>;
	/**
	 * A folder every window of the profile shares (global storage). A refresh holds a lock file there, so two
	 * windows never send the same rotating refresh token; without it only this window's refreshes are serialized.
	 */
	lockDir?: string;
	/** Tests: lock timings. */
	lockTimings?: { staleMs?: number; waitMs?: number; pollMs?: number };
}

interface Discovery {
	authorizationEndpoint: string;
	tokenEndpoint: string;
	revocationEndpoint?: string;
	endSessionEndpoint?: string;
}

/** What the relay's `/v1/config` says about signing in; both are optional there. */
export interface RelaySignInConfig {
	issuer?: string;
	clientId?: string;
	/** Scopes the relay needs in the token; a sign-in asks for them along with NODIVIDIN_SCOPES. */
	scopes?: string[];
}

interface StoredSession {
	v: 2;
	/** The relay the session was made for; another relay URL does not see it. */
	relay: string;
	issuer: string;
	/** The client id the tokens were issued to; refresh and revocation send it. */
	clientId: string;
	sub: string;
	label: string;
	accessToken: string;
	refreshToken?: string;
	expiresAt: number;
	scopes: string[];
	/** Random id of this write; the generation file names it so other windows know which write to wait for. */
	gen?: string;
}

interface CallbackParams {
	code?: string;
	error?: string;
	errorDescription?: string;
}

interface CallbackRecord {
	state: string;
	code?: string;
	error?: string;
	error_description?: string;
	at: number;
}

interface FlowParams {
	kind: "uri" | "loopback";
	state: string;
	verifier: string;
	nonce: string;
	redirectUri: string;
}

interface TokenResponse {
	accessToken: string;
	refreshToken?: string;
	expiresIn: number;
	idToken?: string;
}

/** An HTTP error from the token endpoint; the message holds the OAuth error code, never a token. */
class TokenRequestError extends Error {
	constructor(readonly status: number, readonly code: string | undefined, message: string) {
		super(message);
		this.name = "TokenRequestError";
	}
}

/** The relay's sign-in configuration could not be read or does not allow signing in. */
class RelayConfigError extends Error {
	constructor(readonly reason: "unreachable" | "unavailable" | "invalid", message: string) {
		super(message);
		this.name = "RelayConfigError";
	}
}

class SignInTimeoutError extends Error {
	constructor() {
		super("Signing in to nodividin timed out.");
		this.name = "SignInTimeoutError";
	}
}

function randomToken(size: number): string {
	return randomBytes(size).toString("base64url");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopbackHost(hostname: string): boolean {
	return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

/** An endpoint URL: https, or http on a loopback host (development and tests). */
function checkUrl(value: unknown, name: string): string {
	if (typeof value !== "string" || !value) {
		throw new Error(`The nodividin discovery document has no ${name}.`);
	}
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`The nodividin ${name} is not a valid URL.`);
	}
	if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
		throw new Error(`The nodividin ${name} must use https.`);
	}
	return value;
}

function optionalUrl(value: unknown, name: string): string | undefined {
	return value === undefined || value === null ? undefined : checkUrl(value, name);
}

/** The sign-in page's language: the site has English, Estonian and Russian; VS Code's language picks one. */
export function signInLocale(language: string): "en" | "et" | "ru" {
	const base = language.toLowerCase().split(/[-_]/)[0];
	return base === "et" || base === "ru" ? base : "en";
}

/** Checks the body of the relay's `/v1/config`; throws a message the user can act on. */
export function parseRelayConfig(body: unknown, relay: string): RelaySignInConfig {
	if (!isRecord(body) || body.service !== NODIVIDIN_RELAY_SERVICE) {
		throw new RelayConfigError("invalid", `${relay} is not a SubHarness Remote server: its /v1/config does not name the ${NODIVIDIN_RELAY_SERVICE} service. Check the llamacpp.remote.serverUrl setting.`);
	}
	const config: RelaySignInConfig = {};
	if (body.issuer !== undefined && body.issuer !== null) {
		try {
			config.issuer = checkUrl(body.issuer, "issuer").replace(/\/+$/, "");
		} catch (error) {
			throw new RelayConfigError("invalid", `The sign-in configuration of ${relay} is invalid: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (body.clientId !== undefined && body.clientId !== null) {
		if (typeof body.clientId !== "string" || !/^\S{1,200}$/.test(body.clientId)) {
			throw new RelayConfigError("invalid", `The sign-in configuration of ${relay} has an invalid client id.`);
		}
		config.clientId = body.clientId;
	}
	if (Array.isArray(body.scopes)) {
		// RFC 6749 scope tokens; anything else is left out rather than sent to the issuer.
		const scopes = body.scopes.filter((scope): scope is string => typeof scope === "string" && /^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/.test(scope)).slice(0, 20);
		if (scopes.length > 0) {
			config.scopes = scopes;
		}
	}
	return config;
}

/** Server text for a message: a bounded single line. */
function shortText(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim()) {
		return undefined;
	}
	return value.replace(/\p{Cc}+/gu, " ").trim().slice(0, 300);
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}

function callbackError(params: CallbackParams): Error | undefined {
	if (params.error) {
		return new Error(`Signing in to nodividin failed: ${shortText(params.errorDescription) ?? shortText(params.error) ?? "unknown error"}.`);
	}
	if (!params.code) {
		return new Error("Signing in to nodividin failed: the callback has no authorization code.");
	}
	return undefined;
}

function callbackPage(params: CallbackParams): string {
	const error = callbackError(params);
	const text = error ? error.message : "Signed in to nodividin. You can close this tab.";
	return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>nodividin</title></head><body><p>${escapeHtml(text)}</p></body></html>`;
}

function readCallbackParams(query: URLSearchParams): CallbackParams {
	return {
		code: query.get("code") ?? undefined,
		error: query.get("error") ?? undefined,
		errorDescription: query.get("error_description") ?? undefined,
	};
}

function decodeJwtPayload(token: string): Record<string, unknown> {
	const part = token.split(".")[1];
	let payload: unknown;
	try {
		payload = part ? JSON.parse(Buffer.from(part, "base64url").toString("utf8")) : undefined;
	} catch {
		payload = undefined;
	}
	if (!isRecord(payload)) {
		throw new Error("nodividin returned an unreadable ID token.");
	}
	return payload;
}

/** Account of an ID token. It came straight from the token endpoint over TLS, so its signature is not checked. */
function readIdentity(idToken: string, nonce: string | undefined): { sub: string; label: string } {
	const payload = decodeJwtPayload(idToken);
	const sub = payload.sub;
	if (typeof sub !== "string" || !sub) {
		throw new Error("The nodividin ID token has no subject.");
	}
	// The sign-in sent a nonce, so the token must carry the same one (OIDC Core 3.1.3.7).
	if (nonce !== undefined && payload.nonce !== nonce) {
		throw new Error("The nodividin ID token does not belong to this sign-in (nonce mismatch).");
	}
	const label = [payload.preferred_username, payload.name, payload.email].find((value): value is string => typeof value === "string" && value.trim() !== "");
	return { sub, label: label ?? sub };
}

/** The stored session for this relay (and the development issuer, when one is set); older formats are dropped. */
function parseStored(text: string | undefined, relay: string, issuerOverride: string | undefined): StoredSession | undefined {
	if (!text) {
		return undefined;
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isRecord(value) || value.v !== 2 || value.relay !== relay) {
		return undefined;
	}
	const { issuer, clientId, sub, label, accessToken, refreshToken, expiresAt, scopes, gen } = value;
	if (typeof issuer !== "string" || !issuer || (issuerOverride !== undefined && issuer !== issuerOverride) || typeof clientId !== "string" || !clientId) {
		return undefined;
	}
	if (typeof sub !== "string" || !sub || typeof accessToken !== "string" || !accessToken || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
		return undefined;
	}
	return {
		v: 2,
		relay,
		issuer,
		clientId,
		sub,
		label: typeof label === "string" && label ? label : sub,
		accessToken,
		refreshToken: typeof refreshToken === "string" && refreshToken ? refreshToken : undefined,
		expiresAt,
		scopes: Array.isArray(scopes) ? scopes.filter((scope): scope is string => typeof scope === "string") : [...NODIVIDIN_SCOPES],
		...(typeof gen === "string" && gen ? { gen } : {}),
	};
}

function sessionOf(stored: StoredSession): vscode.AuthenticationSession {
	return { id: stored.sub, accessToken: stored.accessToken, account: { id: stored.sub, label: stored.label }, scopes: stored.scopes };
}

function failureReason(error: unknown): string {
	if (error instanceof vscode.CancellationError) {
		return "cancelled";
	}
	if (error instanceof SignInTimeoutError) {
		return "timeout";
	}
	if (error instanceof RelayConfigError) {
		return `config:${error.reason}`;
	}
	if (error instanceof TokenRequestError) {
		return error.code ? `token:${error.code}` : `token:http_${error.status}`;
	}
	if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError" || error.name === "TypeError")) {
		return "network";
	}
	return "error";
}

async function defaultWaiting(): Promise<"another" | "cancel" | undefined> {
	const choice = await vscode.window.showInformationMessage("Finish signing in to nodividin in your browser.", "Try Another Way", "Cancel");
	return choice === "Try Another Way" ? "another" : choice === "Cancel" ? "cancel" : undefined;
}

/** VS Code authentication provider for the nodividin account (one account at a time). */
export class NodividinAuthProvider implements vscode.AuthenticationProvider, vscode.Disposable {
	private readonly changeEmitter = new vscode.EventEmitter<vscode.AuthenticationProviderAuthenticationSessionsChangeEvent>();
	readonly onDidChangeSessions = this.changeEmitter.event;
	private readonly discoveries = new Map<string, Promise<Discovery>>();
	/** relay → its sign-in configuration, kept as long as the relay allows caching it. */
	private readonly relayConfigs = new Map<string, { at: number; config: Promise<RelaySignInConfig> }>();
	private readonly pending = new Map<string, (params: CallbackParams) => void>();
	private readonly signIns = new Set<(error: Error) => void>();
	private readonly servers = new Set<http.Server>();
	private readonly subscriptions: vscode.Disposable[] = [];
	private readonly ready: Promise<void>;
	private known: StoredSession | undefined;
	private knownSet = false;
	private refreshing: Promise<string | undefined> | undefined;
	private handedOut: string | undefined;
	private disposed = false;

	constructor(private readonly deps: NodividinAuthDeps) {
		this.subscriptions.push(this.changeEmitter, deps.secrets.onDidChange(event => {
			if (event.key === NODIVIDIN_SESSION_SECRET) {
				void this.syncFromStorage().catch(() => undefined);
			} else if (event.key === NODIVIDIN_CALLBACK_SECRET) {
				void this.readForwardedCallback().catch(() => undefined);
			}
		}));
		this.ready = this.readStored().then(stored => {
			if (!this.knownSet) {
				this.known = stored;
				this.knownSet = true;
			}
		}, () => undefined);
	}

	/** The stored session, without any network I/O; its token may be stale. */
	async getSessions(scopes?: readonly string[]): Promise<vscode.AuthenticationSession[]> {
		const stored = await this.readStored();
		if (!stored || (scopes && !scopes.every(scope => stored.scopes.includes(scope)))) {
			return [];
		}
		return [sessionOf(stored)];
	}

	/** Signs in through the browser and stores the session for every window. */
	async createSession(scopes: readonly string[]): Promise<vscode.AuthenticationSession> {
		const relay = this.relay();
		let wanted = [...new Set([...NODIVIDIN_SCOPES, ...scopes])];
		this.log("remote.auth.signin.start", { scopes: wanted.length });
		try {
			const { issuer, clientId, scopes: required } = await this.signInTarget(relay);
			wanted = [...new Set([...wanted, ...required])];
			const discovery = await this.discover(issuer);
			const { code, flow } = await this.authorize(discovery, wanted, clientId, issuer);
			const tokens = await this.requestToken(discovery, {
				grant_type: "authorization_code",
				code,
				redirect_uri: flow.redirectUri,
				client_id: clientId,
				code_verifier: flow.verifier,
			});
			if (!tokens.idToken) {
				throw new Error("nodividin did not return an ID token.");
			}
			const identity = readIdentity(tokens.idToken, flow.nonce);
			const stored: StoredSession = {
				v: 2,
				relay,
				issuer,
				clientId,
				sub: identity.sub,
				label: identity.label,
				accessToken: tokens.accessToken,
				refreshToken: tokens.refreshToken,
				expiresAt: this.now() + tokens.expiresIn * 1000,
				scopes: wanted,
				gen: randomUUID(),
			};
			await this.writeStored(stored);
			this.handedOut = stored.accessToken;
			this.log("remote.auth.signin.ok", { flow: flow.kind, refreshable: stored.refreshToken !== undefined });
			return sessionOf(stored);
		} catch (error) {
			this.log("remote.auth.signin.failed", { reason: failureReason(error) });
			throw error;
		}
	}

	/** Signs out: revokes the refresh token (best effort, at most 5 s) and deletes the session. */
	async removeSession(sessionId: string): Promise<void> {
		await this.ready;
		const stored = await this.readStored();
		if (!stored || stored.sub !== sessionId) {
			return;
		}
		await new Promise<void>(resolve => {
			const timer = setTimeout(resolve, REVOKE_TIMEOUT_MS);
			void this.revoke(stored).finally(() => {
				clearTimeout(timer);
				resolve();
			});
		});
		this.known = stored;
		this.knownSet = true;
		await this.writeStored(undefined);
		this.handedOut = undefined;
		this.log("remote.auth.signout", { reason: "removed" });
	}

	/**
	 * Handles a `vscode://…/remote/callback` URI that VS Code delivered to this window. Completes this
	 * window's sign-in, or hands the callback to the other windows through the secret storage.
	 */
	async handleUri(uri: { path: string; query: string }): Promise<boolean> {
		if (uri.path !== REMOTE_CALLBACK_PATH) {
			return false;
		}
		const query = new URLSearchParams(uri.query);
		const state = query.get("state");
		if (!state) {
			this.log("remote.auth.callback.ignored", { reason: "no_state" });
			return true;
		}
		const params = readCallbackParams(query);
		const deliver = this.pending.get(state);
		if (deliver) {
			this.log("remote.auth.callback", { delivery: "direct" });
			deliver(params);
			return true;
		}
		const record: CallbackRecord = { state, code: params.code, error: params.error, error_description: params.errorDescription, at: this.now() };
		await this.deps.secrets.store(NODIVIDIN_CALLBACK_SECRET, JSON.stringify(record));
		this.log("remote.auth.callback", { delivery: "forwarded" });
		return true;
	}

	/** An access token without any UI: the stored one if it lives more than a minute, else a refreshed one. */
	async accessToken(): Promise<string | undefined> {
		const stored = await this.readStored();
		if (!stored) {
			return undefined;
		}
		if (stored.expiresAt - this.now() > EXPIRY_MARGIN_MS) {
			this.handedOut = stored.accessToken;
			return stored.accessToken;
		}
		return this.refreshOnce(false);
	}

	/** A new access token even if the stored one has not expired (the relay rejected it). */
	refresh(): Promise<string | undefined> {
		return this.refreshOnce(true);
	}

	/** The relay URL changed: each relay has its own session, so this window's view of it changes too. */
	async relayChanged(): Promise<void> {
		await this.syncFromStorage();
	}

	dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		for (const abort of [...this.signIns]) {
			abort(new vscode.CancellationError());
		}
		for (const server of [...this.servers]) {
			server.close();
			server.closeAllConnections();
		}
		this.servers.clear();
		for (const subscription of this.subscriptions) {
			subscription.dispose();
		}
	}

	/** Relay base URL without a trailing slash; sessions are kept per relay. */
	private relay(): string {
		return this.deps.relayUrl().trim().replace(/\/+$/, "");
	}

	private issuerOverride(): string | undefined {
		const value = this.deps.issuer?.()?.trim();
		return value ? value.replace(/\/+$/, "") : undefined;
	}

	/** The issuer and client id of a new sign-in: the overrides first, then the relay's `/v1/config`. */
	private async signInTarget(relay: string): Promise<{ issuer: string; clientId: string; scopes: string[] }> {
		const override = this.issuerOverride();
		if (override && this.deps.clientId) {
			return { issuer: override, clientId: this.deps.clientId, scopes: [] };
		}
		const config = await this.relayConfig(relay);
		const clientId = this.deps.clientId ?? config.clientId;
		if (!clientId) {
			let loopback = false;
			try {
				loopback = isLoopbackHost(new URL(relay).hostname);
			} catch {
				// checked in relayConfig already
			}
			throw new RelayConfigError("unavailable", `Sign-in is not configured on this server (${relay}).${loopback ? " A development relay signs in through the SUBHARNESS_REMOTE_DEV_ACCOUNT environment variable instead." : ""}`);
		}
		return { issuer: override ?? config.issuer ?? DEFAULT_NODIVIDIN_ISSUER, clientId, scopes: config.scopes ?? [] };
	}

	private relayConfig(relay: string): Promise<RelaySignInConfig> {
		const cached = this.relayConfigs.get(relay);
		if (cached && this.now() - cached.at < RELAY_CONFIG_TTL_MS) {
			return cached.config;
		}
		const config = this.fetchRelayConfig(relay);
		const entry = { at: this.now(), config };
		this.relayConfigs.set(relay, entry);
		config.catch(() => {
			if (this.relayConfigs.get(relay) === entry) {
				this.relayConfigs.delete(relay);
			}
		});
		return config;
	}

	private async fetchRelayConfig(relay: string): Promise<RelaySignInConfig> {
		try {
			checkUrl(relay, "relay URL");
		} catch (error) {
			throw new RelayConfigError("invalid", `${error instanceof Error ? error.message : String(error)} Check the llamacpp.remote.serverUrl setting.`);
		}
		let response: Response;
		try {
			response = await this.request(`${relay}/v1/config`, { headers: { Accept: "application/json" } });
		} catch (error) {
			this.log("remote.auth.config.failed", { reason: failureReason(error) });
			throw new RelayConfigError("unreachable", `Could not reach the Remote server ${relay} to sign in. Check the connection and the llamacpp.remote.serverUrl setting.`);
		}
		const body: unknown = await response.json().catch(() => undefined);
		if (response.status === 503) {
			this.log("remote.auth.config.failed", { reason: "unavailable" });
			throw new RelayConfigError("unavailable", `Sign-in is not configured on this server (${relay}).`);
		}
		if (!response.ok) {
			this.log("remote.auth.config.failed", { reason: `http_${response.status}` });
			throw new RelayConfigError("unreachable", `Could not read the sign-in configuration of ${relay}: HTTP ${response.status}.`);
		}
		const config = parseRelayConfig(body, relay);
		this.log("remote.auth.config", { issuer: config.issuer !== undefined, clientId: config.clientId !== undefined });
		return config;
	}

	private now(): number {
		return (this.deps.now ?? Date.now)();
	}

	private log(event: string, data: Record<string, unknown>): void {
		this.deps.log?.(event, data);
	}

	private request(url: string, init: RequestInit, timeoutMs = FETCH_TIMEOUT_MS): Promise<Response> {
		const fetchImpl = this.deps.fetch ?? globalThis.fetch;
		return fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
	}

	private discover(issuer: string): Promise<Discovery> {
		let cached = this.discoveries.get(issuer);
		if (!cached) {
			cached = this.fetchDiscovery(issuer);
			this.discoveries.set(issuer, cached);
			cached.catch(() => this.discoveries.delete(issuer));
		}
		return cached;
	}

	private async fetchDiscovery(issuer: string): Promise<Discovery> {
		checkUrl(issuer, "issuer");
		const response = await this.request(`${issuer}/.well-known/openid-configuration`, { headers: { Accept: "application/json" } });
		if (!response.ok) {
			throw new Error(`nodividin discovery failed: HTTP ${response.status}.`);
		}
		const body: unknown = await response.json().catch(() => undefined);
		if (!isRecord(body)) {
			throw new Error("nodividin discovery returned no JSON document.");
		}
		return {
			authorizationEndpoint: checkUrl(body.authorization_endpoint, "authorization_endpoint"),
			tokenEndpoint: checkUrl(body.token_endpoint, "token_endpoint"),
			revocationEndpoint: optionalUrl(body.revocation_endpoint, "revocation_endpoint"),
			endSessionEndpoint: optionalUrl(body.end_session_endpoint, "end_session_endpoint"),
		};
	}

	/** Runs the browser part of the sign-in and resolves with the authorization code and the flow it belongs to. */
	private authorize(discovery: Discovery, scopes: string[], clientId: string, issuer: string): Promise<{ code: string; flow: FlowParams }> {
		return new Promise<{ code: string; flow: FlowParams }>((resolve, reject) => {
			let finished = false;
			let loopbackStarted = false;
			const cleanups: (() => void)[] = [];
			const finish = (result: { error: Error } | { code: string; flow: FlowParams }): void => {
				if (finished) {
					return;
				}
				finished = true;
				for (const cleanup of cleanups) {
					cleanup();
				}
				if ("error" in result) {
					reject(result.error);
				} else {
					resolve(result);
				}
			};
			const fail = (error: unknown): void => finish({ error: error instanceof Error ? error : new Error(String(error)) });
			if (this.disposed) {
				fail(new vscode.CancellationError());
				return;
			}
			const abort = (error: Error): void => finish({ error });
			this.signIns.add(abort);
			cleanups.push(() => this.signIns.delete(abort));
			const timer = setTimeout(() => fail(new SignInTimeoutError()), this.deps.timeoutMs ?? DEFAULT_SIGN_IN_TIMEOUT_MS);
			cleanups.push(() => clearTimeout(timer));

			const complete = (flow: FlowParams, params: CallbackParams): void => {
				const error = callbackError(params);
				if (error) {
					fail(error);
				} else if (params.code) {
					finish({ code: params.code, flow });
				}
			};
			/** Registers the flow's state, opens the browser; returns a function that abandons the flow. */
			const start = async (flow: FlowParams): Promise<() => void> => {
				this.pending.set(flow.state, params => complete(flow, params));
				const forget = (): void => {
					this.pending.delete(flow.state);
				};
				cleanups.push(forget);
				this.log("remote.auth.browser", { flow: flow.kind });
				await this.deps.openExternal(this.authorizationUrl(discovery, flow, scopes, clientId));
				return forget;
			};
			const newFlow = (kind: FlowParams["kind"], redirectUri: string, state = randomToken(16)): FlowParams => ({
				kind,
				state,
				verifier: randomToken(32),
				nonce: randomToken(16),
				redirectUri,
			});
			const startLoopback = async (): Promise<void> => {
				const state = randomToken(16);
				/** The production identity server has a sign-in page on nodividin.ee; a development issuer keeps the local one. */
				const production = issuer === DEFAULT_NODIVIDIN_ISSUER && this.issuerOverride() === undefined;
				/** Set once the port is known; the server answers 404 before that. */
				const loopback: { flow?: FlowParams } = {};
				const server = http.createServer((request, response) => {
					const url = new URL(request.url ?? "/", "http://127.0.0.1");
					const flow = loopback.flow;
					if (request.method !== "GET" || url.pathname !== "/callback" || url.searchParams.get("state") !== state || !flow) {
						response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
						response.end("Not found");
						return;
					}
					const params = readCallbackParams(url.searchParams);
					if (production) {
						// The message holds no code, state or token: only what the callback's error said, bounded.
						const error = callbackError(params);
						const location = error
							? `${NODIVIDIN_SIGNED_IN_PAGE}?error=${encodeURIComponent(error.message.slice(0, 200))}`
							: NODIVIDIN_SIGNED_IN_PAGE;
						response.writeHead(302, { Location: location, "Cache-Control": "no-store" });
						response.end(() => this.closeServer(server));
					} else {
						response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
						response.end(callbackPage(params), () => this.closeServer(server));
					}
					complete(flow, params);
				});
				this.servers.add(server);
				cleanups.push(() => this.closeServer(server));
				await new Promise<void>((resolveListen, rejectListen) => {
					server.once("error", rejectListen);
					server.listen(0, "127.0.0.1", () => {
						server.off("error", rejectListen);
						resolveListen();
					});
				});
				if (finished) {
					return;
				}
				const port = (server.address() as AddressInfo).port;
				loopback.flow = newFlow("loopback", `http://127.0.0.1:${port}/callback`, state);
				await start(loopback.flow);
			};
			const ask = async (): Promise<void> => {
				const choice = await (this.deps.waiting ?? defaultWaiting)();
				if (finished) {
					return;
				}
				if (choice === "cancel") {
					fail(new vscode.CancellationError());
				} else if (choice === "another" && !loopbackStarted) {
					loopbackStarted = true;
					abandonUri();
					await startLoopback();
					if (!finished) {
						await ask();
					}
				}
			};

			let abandonUri: () => void = () => undefined;
			const uriFlow = newFlow("uri", `${this.deps.uriScheme()}://${EXTENSION_ID}${REMOTE_CALLBACK_PATH}`);
			start(uriFlow).then(forget => {
				abandonUri = forget;
				return finished ? undefined : ask();
			}).catch(fail);
		});
	}

	private authorizationUrl(discovery: Discovery, flow: FlowParams, scopes: string[], clientId: string): string {
		const url = new URL(discovery.authorizationEndpoint);
		const challenge = createHash("sha256").update(flow.verifier).digest("base64url");
		const params: Record<string, string> = {
			response_type: "code",
			client_id: clientId,
			redirect_uri: flow.redirectUri,
			scope: scopes.join(" "),
			state: flow.state,
			nonce: flow.nonce,
			code_challenge: challenge,
			code_challenge_method: "S256",
			ui_locales: signInLocale(vscode.env.language),
		};
		for (const [name, value] of Object.entries(params)) {
			url.searchParams.set(name, value);
		}
		return url.toString();
	}

	private closeServer(server: http.Server): void {
		if (!this.servers.delete(server)) {
			return;
		}
		server.close();
		server.closeIdleConnections();
	}

	/** Completes this window's sign-in from a callback another window forwarded. */
	private async readForwardedCallback(): Promise<void> {
		const text = await this.deps.secrets.get(NODIVIDIN_CALLBACK_SECRET);
		if (!text) {
			return;
		}
		let record: unknown;
		try {
			record = JSON.parse(text);
		} catch {
			return;
		}
		if (!isRecord(record) || typeof record.state !== "string" || typeof record.at !== "number") {
			return;
		}
		if (Math.abs(this.now() - record.at) > CALLBACK_MAX_AGE_MS) {
			return;
		}
		const deliver = this.pending.get(record.state);
		if (!deliver) {
			return;
		}
		await this.deps.secrets.delete(NODIVIDIN_CALLBACK_SECRET);
		this.log("remote.auth.callback", { delivery: "received" });
		deliver({
			code: typeof record.code === "string" ? record.code : undefined,
			error: typeof record.error === "string" ? record.error : undefined,
			errorDescription: typeof record.error_description === "string" ? record.error_description : undefined,
		});
	}

	private async requestToken(discovery: Discovery, form: Record<string, string>): Promise<TokenResponse> {
		const response = await this.request(discovery.tokenEndpoint, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
			body: new URLSearchParams(form).toString(),
		});
		const body: unknown = await response.json().catch(() => undefined);
		if (!response.ok) {
			const code = isRecord(body) ? shortText(body.error) : undefined;
			const description = isRecord(body) ? shortText(body.error_description) : undefined;
			throw new TokenRequestError(response.status, code, `nodividin token request failed: HTTP ${response.status}${code ? ` ${code}` : ""}${description ? ` (${description})` : ""}.`);
		}
		if (!isRecord(body) || typeof body.access_token !== "string" || !body.access_token) {
			throw new Error("nodividin returned no access token.");
		}
		const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : DEFAULT_EXPIRES_IN_S;
		return {
			accessToken: body.access_token,
			refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : undefined,
			expiresIn,
			idToken: typeof body.id_token === "string" && body.id_token ? body.id_token : undefined,
		};
	}

	private refreshOnce(force: boolean): Promise<string | undefined> {
		if (!this.refreshing) {
			this.refreshing = this.lockedRefresh(force).finally(() => {
				this.refreshing = undefined;
			});
		}
		return this.refreshing;
	}

	/**
	 * One window at a time refreshes. Under the lock the stored session is read again, after this window's
	 * view of the secrets has caught up with the last write of another window, so a token another window
	 * just refreshed is adopted instead of spending the rotated refresh token a second time.
	 */
	private async lockedRefresh(force: boolean): Promise<string | undefined> {
		const lockDir = this.deps.lockDir;
		if (!lockDir) {
			return this.doRefresh(force);
		}
		const outcome = await withFileLock({ dir: lockDir, name: REFRESH_LOCK_NAME, ...this.deps.lockTimings }, async () => {
			await this.awaitLatestWrite(lockDir);
			return this.doRefresh(force);
		});
		if (!outcome.acquired || outcome.waitedMs >= 1_000) {
			this.log("remote.auth.refresh.lock", { acquired: outcome.acquired, waitedMs: outcome.waitedMs });
		}
		return outcome.value;
	}

	/** Waits up to 3 s until this window reads the session another window wrote in the last minute. */
	private async awaitLatestWrite(lockDir: string): Promise<void> {
		const latest = await readGeneration(lockDir, REFRESH_LOCK_NAME);
		if (!latest || latest.relay !== this.relay() || Date.now() - latest.at > GENERATION_FRESH_MS) {
			return;
		}
		const deadline = Date.now() + GENERATION_WAIT_MS;
		for (;;) {
			const stored = await this.readStored();
			if ((stored?.gen ?? "none") === latest.gen) {
				return;
			}
			if (Date.now() >= deadline) {
				this.log("remote.auth.refresh.stale_view", { waitedMs: GENERATION_WAIT_MS });
				return;
			}
			await new Promise<void>(resolve => setTimeout(resolve, GENERATION_POLL_MS));
		}
	}

	private async doRefresh(force: boolean): Promise<string | undefined> {
		await this.ready;
		const stored = await this.readStored();
		if (!stored) {
			this.sync(undefined);
			return undefined;
		}
		// Another window may have refreshed already: ZITADEL rotates refresh tokens, so reuse its result.
		if (stored.expiresAt - this.now() > EXPIRY_MARGIN_MS && (!force || stored.accessToken !== this.handedOut)) {
			this.log("remote.auth.refresh.adopted", { reason: "stored" });
			this.sync(stored);
			this.handedOut = stored.accessToken;
			return stored.accessToken;
		}
		if (!stored.refreshToken) {
			await this.signOut("no_refresh_token");
			return undefined;
		}
		const discovery = await this.discover(stored.issuer);
		let tokens: TokenResponse;
		try {
			// The client id the tokens were issued to: the relay need not be reachable for a refresh.
			tokens = await this.requestToken(discovery, { grant_type: "refresh_token", refresh_token: stored.refreshToken, client_id: stored.clientId });
		} catch (error) {
			if (!(error instanceof TokenRequestError && error.status === 400 && error.code === "invalid_grant")) {
				this.log("remote.auth.refresh.failed", { reason: failureReason(error) });
				throw error;
			}
			const latest = await this.readStored();
			if (!latest) {
				this.sync(undefined);
				this.handedOut = undefined;
				return undefined;
			}
			// Another window refreshed (rotation) or signed in as someone else meanwhile: its session stays.
			if (latest.sub !== stored.sub || latest.refreshToken !== stored.refreshToken) {
				this.log("remote.auth.refresh.adopted", { reason: latest.sub === stored.sub ? "rotated" : "other_account" });
				this.sync(latest);
				this.handedOut = latest.accessToken;
				return latest.accessToken;
			}
			await this.signOut("invalid_grant");
			return undefined;
		}
		let label = stored.label;
		if (tokens.idToken) {
			try {
				const identity = readIdentity(tokens.idToken, undefined);
				if (identity.sub === stored.sub) {
					label = identity.label;
				}
			} catch {
				// The refreshed ID token is optional; keep the stored account name.
			}
		}
		const next: StoredSession = {
			...stored,
			label,
			accessToken: tokens.accessToken,
			refreshToken: tokens.refreshToken ?? stored.refreshToken,
			expiresAt: this.now() + tokens.expiresIn * 1000,
			gen: randomUUID(),
		};
		// A sign-out or a sign-in as another account in another window during the request wins over this result.
		const latest = await this.readStored();
		if (!latest || latest.sub !== stored.sub) {
			this.log("remote.auth.refresh.discarded", { reason: latest ? "other_account" : "signed_out" });
			this.sync(latest);
			this.handedOut = latest?.accessToken;
			return latest?.accessToken;
		}
		await this.writeStored(next);
		this.handedOut = next.accessToken;
		this.log("remote.auth.refresh.ok", { rotated: tokens.refreshToken !== undefined });
		return next.accessToken;
	}

	private async signOut(reason: string): Promise<void> {
		await this.writeStored(undefined);
		this.handedOut = undefined;
		this.log("remote.auth.signout", { reason });
	}

	private async revoke(stored: StoredSession): Promise<void> {
		try {
			const discovery = await this.discover(stored.issuer);
			if (!discovery.revocationEndpoint) {
				return;
			}
			const token = stored.refreshToken ?? stored.accessToken;
			const response = await this.request(discovery.revocationEndpoint, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					token,
					token_type_hint: stored.refreshToken ? "refresh_token" : "access_token",
					client_id: stored.clientId,
				}).toString(),
			}, REVOKE_TIMEOUT_MS);
			this.log("remote.auth.revoke", { status: response.status });
		} catch (error) {
			this.log("remote.auth.revoke.failed", { reason: failureReason(error) });
		}
	}

	private async readStored(): Promise<StoredSession | undefined> {
		return parseStored(await this.deps.secrets.get(NODIVIDIN_SESSION_SECRET), this.relay(), this.issuerOverride());
	}

	private async writeStored(stored: StoredSession | undefined): Promise<void> {
		if (stored) {
			await this.deps.secrets.store(NODIVIDIN_SESSION_SECRET, JSON.stringify(stored));
		} else {
			await this.deps.secrets.delete(NODIVIDIN_SESSION_SECRET);
		}
		if (this.deps.lockDir) {
			// Only a random id goes to disk, never anything derived from a token.
			await writeGeneration(this.deps.lockDir, REFRESH_LOCK_NAME, { gen: stored?.gen ?? "none", relay: this.relay() });
		}
		this.sync(stored);
	}

	private async syncFromStorage(): Promise<void> {
		await this.ready;
		const stored = await this.readStored();
		if (!stored || stored.sub !== this.known?.sub) {
			this.handedOut = undefined;
		}
		this.sync(stored);
	}

	/** Records the session this window knows and fires onDidChangeSessions for the difference. */
	private sync(next: StoredSession | undefined): void {
		const previous = this.known;
		this.known = next;
		this.knownSet = true;
		if (this.disposed) {
			return;
		}
		const added: vscode.AuthenticationSession[] = [];
		const removed: vscode.AuthenticationSession[] = [];
		const changed: vscode.AuthenticationSession[] = [];
		if (previous && (!next || next.sub !== previous.sub)) {
			removed.push(sessionOf(previous));
		}
		if (next && (!previous || next.sub !== previous.sub)) {
			added.push(sessionOf(next));
		} else if (next && previous && (next.accessToken !== previous.accessToken || next.label !== previous.label)) {
			changed.push(sessionOf(next));
		}
		if (added.length || removed.length || changed.length) {
			this.changeEmitter.fire({ added, removed, changed });
		}
	}
}

/** Registers the provider with vscode.authentication (supportsMultipleAccounts: false) and returns it plus a disposable. */
export function registerNodividinAuth(deps: NodividinAuthDeps): { provider: NodividinAuthProvider; registration: vscode.Disposable } {
	const provider = new NodividinAuthProvider(deps);
	const registered = vscode.authentication.registerAuthenticationProvider(NODIVIDIN_AUTH_ID, NODIVIDIN_AUTH_LABEL, provider, { supportsMultipleAccounts: false });
	return { provider, registration: vscode.Disposable.from(registered, provider) };
}
