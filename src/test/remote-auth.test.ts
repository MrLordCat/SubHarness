import * as assert from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
	DEFAULT_NODIVIDIN_ISSUER,
	NODIVIDIN_CALLBACK_SECRET,
	NODIVIDIN_SESSION_SECRET,
	NODIVIDIN_SIGNED_IN_PAGE,
	NodividinAuthProvider,
	parseRelayConfig,
	signInLocale,
	REMOTE_CALLBACK_PATH,
	type NodividinAuthDeps,
} from "../remote/auth";
import { withFileLock } from "../remote/refresh-lock";

type Answer = "another" | "cancel" | undefined;

async function until(condition: () => boolean, what: string, ms = 3_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await new Promise<void>(resolve => setTimeout(resolve, 5));
	}
}

/** The sign-in stays open until the callback arrives or the test's timeout fires. */
function keepWaiting(): Promise<Answer> {
	return new Promise<Answer>(() => undefined);
}

function readBody(request: http.IncomingMessage): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		request.on("error", reject);
	});
}

interface IssuedCode {
	challenge: string;
	redirectUri: string;
	nonce: string;
}

interface TokenCheck {
	pkce: boolean;
	redirectUri: boolean;
}

interface StoredSession {
	relay: string;
	issuer: string;
	clientId: string;
	sub: string;
	label: string;
	accessToken: string;
	refreshToken?: string;
	expiresAt: number;
}

function storedSession(text: string | undefined): StoredSession {
	assert.ok(text, "a session is stored");
	return JSON.parse(text) as StoredSession;
}

/** An unsigned JWT shaped like an ID token: the provider reads the payload and never checks the signature. */
function unsignedJwt(payload: Record<string, unknown>): string {
	const encode = (value: Record<string, unknown>): string => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.sig`;
}

/**
 * Discovery and token answers of the production identity server; everything else (the fake relay's
 * `/v1/config`) goes to the real fetch, so the test never leaves this machine for the identity server.
 */
function productionFetch(): typeof fetch {
	const real = globalThis.fetch;
	return (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url === `${DEFAULT_NODIVIDIN_ISSUER}/.well-known/openid-configuration`) {
			return Promise.resolve(new Response(JSON.stringify({
				issuer: DEFAULT_NODIVIDIN_ISSUER,
				authorization_endpoint: `${DEFAULT_NODIVIDIN_ISSUER}/oauth/v2/authorize`,
				token_endpoint: `${DEFAULT_NODIVIDIN_ISSUER}/oauth/v2/token`,
			}), { status: 200, headers: { "Content-Type": "application/json" } }));
		}
		if (url === `${DEFAULT_NODIVIDIN_ISSUER}/oauth/v2/token`) {
			return Promise.resolve(new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "Content-Type": "application/json" } }));
		}
		return real(input, init);
	};
}

/** Starts a sign-in, chooses the loopback flow on the first question and answers with its flow parameters. */
async function loopbackFlow(opened: string[]): Promise<{ redirectUri: string; challenge: string; nonce: string; state: string }> {
	await until(() => opened.length === 2, "loopback authorization URL");
	const params = new URL(opened[1]).searchParams;
	const redirectUri = params.get("redirect_uri");
	const challenge = params.get("code_challenge");
	const nonce = params.get("nonce");
	const state = params.get("state");
	assert.ok(redirectUri && challenge && nonce && state, "state, nonce, challenge and redirect URI");
	assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
	return { redirectUri, challenge, nonce, state };
}

/**
 * A fake relay config endpoint and OpenID provider in one server: `/v1/config`, discovery, authorization code
 * with PKCE, rotating refresh tokens and revocation.
 */
class FakeOidcServer {
	readonly codes = new Map<string, IssuedCode>();
	readonly refreshTokens = new Set<string>();
	readonly revoked: string[] = [];
	readonly checks: TokenCheck[] = [];
	readonly requests = { config: 0, discovery: 0, token: 0, revoke: 0 };
	/** client_id of every token and revocation request. */
	readonly clientIds: string[] = [];
	/** ZITADEL generates numeric client ids; the relay publishes this one. */
	clientId = "312345678901234567";
	/** Replaces the relay's answer to /v1/config. */
	config: { status: number; body: unknown } | undefined;
	username = "alice@example.test";
	subject = "user-1";
	/** Leaves the nonce out of the ID token. */
	dropNonce = false;
	/** Holds refresh answers until it resolves. */
	refreshGate: Promise<void> | undefined;
	lastAccessToken: string | undefined;
	lastRefreshToken: string | undefined;
	lastCodeVerifier: string | undefined;
	private readonly issued: string[] = [];
	private serial = 0;
	private address = "";
	private readonly server: http.Server;

	constructor() {
		this.server = http.createServer((request, response) => {
			void this.handle(request, response).catch((error: unknown) => {
				response.writeHead(500, { "Content-Type": "application/json" });
				response.end(JSON.stringify({ error: String(error) }));
			});
		});
	}

	get origin(): string {
		return this.address;
	}

	async start(): Promise<void> {
		await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
		this.address = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
	}

	async close(): Promise<void> {
		this.server.closeAllConnections();
		await new Promise<void>(resolve => this.server.close(() => resolve()));
	}

	resetRequests(): void {
		this.requests.config = 0;
		this.requests.discovery = 0;
		this.requests.token = 0;
		this.requests.revoke = 0;
	}

	/** Every token the server handed out, for the log-leak test. */
	secrets(): string[] {
		return [...this.issued];
	}

	private json(response: http.ServerResponse, status: number, body: unknown): void {
		response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
		response.end(JSON.stringify(body));
	}

	private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		if (request.method === "GET" && url.pathname === "/v1/config") {
			this.requests.config += 1;
			const answer = this.config ?? {
				status: 200,
				body: { service: "nodividin-remote", issuer: this.origin, clientId: this.clientId, scopes: ["openid", "profile", "offline_access", "groups"], protocol: 1, minProtocol: 1 },
			};
			response.writeHead(answer.status, { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" });
			response.end(JSON.stringify(answer.body));
			return;
		}
		if (request.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
			this.requests.discovery += 1;
			this.json(response, 200, {
				issuer: this.origin,
				authorization_endpoint: `${this.origin}/authorize`,
				token_endpoint: `${this.origin}/token`,
				revocation_endpoint: `${this.origin}/revoke`,
			});
			return;
		}
		if (request.method === "POST" && url.pathname === "/token") {
			this.requests.token += 1;
			await this.token(request, response);
			return;
		}
		if (request.method === "POST" && url.pathname === "/revoke") {
			this.requests.revoke += 1;
			const form = new URLSearchParams(await readBody(request));
			this.clientIds.push(form.get("client_id") ?? "");
			const token = form.get("token");
			if (token) {
				this.revoked.push(token);
			}
			this.json(response, 200, {});
			return;
		}
		this.json(response, 404, { error: "not_found" });
	}

	private async token(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
		const form = new URLSearchParams(await readBody(request));
		this.clientIds.push(form.get("client_id") ?? "");
		const grant = form.get("grant_type");
		if (grant === "authorization_code") {
			const code = form.get("code") ?? "";
			const record = this.codes.get(code);
			if (!record) {
				this.json(response, 400, { error: "invalid_grant" });
				return;
			}
			this.codes.delete(code);
			const verifier = form.get("code_verifier") ?? "";
			this.lastCodeVerifier = verifier;
			const pkce = createHash("sha256").update(verifier).digest("base64url") === record.challenge;
			const redirectUri = form.get("redirect_uri") === record.redirectUri;
			this.checks.push({ pkce, redirectUri });
			if (!pkce || !redirectUri) {
				this.json(response, 400, { error: "invalid_grant" });
				return;
			}
			this.json(response, 200, this.issue(record.nonce));
			return;
		}
		if (grant === "refresh_token") {
			await this.refreshGate;
			const refresh = form.get("refresh_token") ?? "";
			if (!this.refreshTokens.delete(refresh)) {
				this.json(response, 400, { error: "invalid_grant" });
				return;
			}
			this.json(response, 200, this.issue(undefined));
			return;
		}
		this.json(response, 400, { error: "unsupported_grant_type" });
	}

	private issue(nonce: string | undefined): Record<string, unknown> {
		this.serial += 1;
		const accessToken = `access-${this.serial}-${randomUUID()}`;
		const refreshToken = `refresh-${this.serial}-${randomUUID()}`;
		this.refreshTokens.add(refreshToken);
		this.lastAccessToken = accessToken;
		this.lastRefreshToken = refreshToken;
		this.issued.push(accessToken, refreshToken);
		const payload: Record<string, unknown> = { sub: this.subject, preferred_username: this.username };
		if (nonce !== undefined && !this.dropNonce) {
			payload.nonce = nonce;
		}
		return { access_token: accessToken, refresh_token: refreshToken, expires_in: 3600, id_token: unsignedJwt(payload) };
	}
}

/** One profile-wide secret storage, shared by every provider that simulates a window. */
class FakeSecrets implements Pick<vscode.SecretStorage, "get" | "store" | "delete" | "onDidChange"> {
	private readonly values = new Map<string, string>();
	private readonly changes = new vscode.EventEmitter<vscode.SecretStorageChangeEvent>();
	readonly onDidChange = this.changes.event;

	async get(key: string): Promise<string | undefined> {
		return this.values.get(key);
	}

	async store(key: string, value: string): Promise<void> {
		this.values.set(key, value);
		this.changes.fire({ key });
	}

	async delete(key: string): Promise<void> {
		this.values.delete(key);
		this.changes.fire({ key });
	}

	dispose(): void {
		this.changes.dispose();
	}
}

/**
 * One window's view of the profile's secrets. As in VS Code, its own writes show at once and another
 * window's writes reach it a little later.
 */
class WindowSecrets implements Pick<vscode.SecretStorage, "get" | "store" | "delete" | "onDidChange"> {
	private readonly view = new Map<string, string | undefined>();
	private readonly own = new Set<string>();
	private readonly changes = new vscode.EventEmitter<vscode.SecretStorageChangeEvent>();
	private readonly timers = new Set<NodeJS.Timeout>();
	private readonly subscription: vscode.Disposable;
	readonly onDidChange = this.changes.event;

	constructor(private readonly shared: FakeSecrets, private readonly lagMs: number) {
		this.subscription = shared.onDidChange(event => {
			if (this.own.delete(event.key)) {
				return;
			}
			const timer = setTimeout(() => {
				this.timers.delete(timer);
				void shared.get(event.key).then(value => {
					this.view.set(event.key, value);
					this.changes.fire(event);
				});
			}, this.lagMs);
			this.timers.add(timer);
		});
	}

	async get(key: string): Promise<string | undefined> {
		return this.view.has(key) ? this.view.get(key) : this.shared.get(key);
	}

	async store(key: string, value: string): Promise<void> {
		this.view.set(key, value);
		this.own.add(key);
		await this.shared.store(key, value);
	}

	async delete(key: string): Promise<void> {
		this.view.set(key, undefined);
		this.own.add(key);
		await this.shared.delete(key);
	}

	dispose(): void {
		for (const timer of this.timers) {
			clearTimeout(timer);
		}
		this.subscription.dispose();
		this.changes.dispose();
	}
}

interface Harness {
	provider: NodividinAuthProvider;
	opened: string[];
	logs: Array<[string, Record<string, unknown>]>;
}

suite("Remote auth", () => {
	let server: FakeOidcServer;
	let secrets: FakeSecrets;
	const providers: NodividinAuthProvider[] = [];

	setup(async () => {
		server = new FakeOidcServer();
		await server.start();
		secrets = new FakeSecrets();
	});

	teardown(async () => {
		for (const provider of providers.splice(0)) {
			provider.dispose();
		}
		secrets.dispose();
		await server.close();
	});

	/** One provider with its own browser and log, sharing the suite's secret storage. */
	function harness(waiting: () => Promise<Answer> = keepWaiting, options: {
		now?: () => number;
		timeoutMs?: number;
		relay?: string;
		issuer?: string;
		fetch?: typeof fetch;
		secrets?: NodividinAuthDeps["secrets"];
		lockDir?: string;
		lockTimings?: NodividinAuthDeps["lockTimings"];
	} = {}): Harness {
		const opened: string[] = [];
		const logs: Array<[string, Record<string, unknown>]> = [];
		const deps: NodividinAuthDeps = {
			secrets: options.secrets ?? secrets,
			lockDir: options.lockDir,
			lockTimings: options.lockTimings,
			// The fake serves the relay's /v1/config as well as the identity provider.
			relayUrl: () => options.relay ?? server.origin,
			issuer: () => options.issuer,
			...(options.fetch ? { fetch: options.fetch } : {}),
			openExternal: async uri => {
				opened.push(uri);
				return true;
			},
			uriScheme: () => "vscode",
			now: options.now,
			log: (event, data) => {
				logs.push([event, data]);
			},
			timeoutMs: options.timeoutMs,
			waiting,
		};
		const provider = new NodividinAuthProvider(deps);
		providers.push(provider);
		return { provider, opened, logs };
	}

	/** Starts a sign-in, answers the captured authorization URL with the matching code and returns the session. */
	async function signIn(provider: NodividinAuthProvider, opened: string[], code = randomUUID()): Promise<{ session: vscode.AuthenticationSession; code: string }> {
		const pending = provider.createSession([]);
		const index = opened.length;
		await until(() => opened.length === index + 1, "authorization URL");
		const params = new URL(opened[index]).searchParams;
		const redirectUri = params.get("redirect_uri");
		const challenge = params.get("code_challenge");
		const nonce = params.get("nonce");
		const state = params.get("state");
		assert.ok(redirectUri && challenge && nonce && state, "the authorization URL carries the PKCE and state parameters");
		server.codes.set(code, { challenge, redirectUri, nonce });
		assert.strictEqual(await provider.handleUri({ path: REMOTE_CALLBACK_PATH, query: new URLSearchParams({ code, state }).toString() }), true);
		return { session: await pending, code };
	}

	test("signs in end to end through the vscode:// callback", async () => {
		const { provider, opened } = harness();
		const pending = provider.createSession([]);
		await until(() => opened.length === 1, "authorization URL");
		const authorization = new URL(opened[0]);
		assert.strictEqual(`${authorization.origin}${authorization.pathname}`, `${server.origin}/authorize`);
		const params = authorization.searchParams;
		assert.strictEqual(params.get("response_type"), "code");
		assert.strictEqual(params.get("client_id"), server.clientId, "the client id the relay publishes");
		assert.strictEqual(params.get("redirect_uri"), "vscode://mrlordcat.llama-vscode-chat/remote/callback");
		assert.strictEqual(params.get("code_challenge_method"), "S256");
		assert.ok(["en", "et", "ru"].includes(params.get("ui_locales") ?? ""), "the sign-in page in a language of the site");
		assert.strictEqual(params.get("scope"), "openid profile email offline_access groups", "the defaults with what the relay asks for");
		const state = params.get("state");
		const nonce = params.get("nonce");
		const challenge = params.get("code_challenge");
		const redirectUri = params.get("redirect_uri");
		assert.ok(state && nonce && challenge && redirectUri, "state, nonce, challenge and redirect URI");
		server.codes.set("code-uri", { challenge, redirectUri, nonce });

		assert.strictEqual(await provider.handleUri({ path: REMOTE_CALLBACK_PATH, query: new URLSearchParams({ code: "code-uri", state }).toString() }), true);
		const session = await pending;
		assert.strictEqual(session.account.id, "user-1");
		assert.strictEqual(session.account.label, "alice@example.test");
		assert.strictEqual(server.requests.token, 1);
		assert.deepStrictEqual(server.checks, [{ pkce: true, redirectUri: true }]);
		assert.deepStrictEqual(server.clientIds, [server.clientId]);
		const stored = storedSession(await secrets.get(NODIVIDIN_SESSION_SECRET));
		assert.strictEqual(stored.accessToken, session.accessToken);
		assert.deepStrictEqual({ relay: stored.relay, issuer: stored.issuer, clientId: stored.clientId }, { relay: server.origin, issuer: server.origin, clientId: server.clientId });
		const sessions = await provider.getSessions();
		assert.deepStrictEqual(sessions.map(value => value.accessToken), [session.accessToken]);
	});

	test("reads the relay's sign-in configuration once per five minutes", async () => {
		const clock = { now: 1_700_000_000_000 };
		const { provider, opened } = harness(keepWaiting, { now: () => clock.now });
		await signIn(provider, opened);
		await signIn(provider, opened);
		assert.strictEqual(server.requests.config, 1);
		clock.now += 5 * 60_000;
		server.clientId = "999";
		await signIn(provider, opened);
		assert.strictEqual(server.requests.config, 2);
		assert.strictEqual(new URL(opened.at(-1)!).searchParams.get("client_id"), "999");
		assert.strictEqual(storedSession(await secrets.get(NODIVIDIN_SESSION_SECRET)).clientId, "999");
	});

	test("a relay without sign-in, a foreign server and an unreachable relay fail the sign-in clearly", async () => {
		const cases: Array<{ answer: { status: number; body: unknown } | "unreachable"; error: RegExp }> = [
			{ answer: { status: 503, body: { error: { code: "CONFIG_UNAVAILABLE", message: "sign-in is not configured on this relay" } } }, error: /Sign-in is not configured on this server/ },
			// The dev relay publishes no client id: it signs in through SUBHARNESS_REMOTE_DEV_ACCOUNT.
			{ answer: { status: 200, body: { service: "nodividin-remote", protocol: 1, minProtocol: 1 } }, error: /Sign-in is not configured on this server.*SUBHARNESS_REMOTE_DEV_ACCOUNT/ },
			{ answer: { status: 200, body: { service: "something-else", clientId: "1" } }, error: /is not a SubHarness Remote server/ },
			{ answer: { status: 200, body: { service: "nodividin-remote", clientId: "has space" } }, error: /invalid client id/ },
			{ answer: { status: 500, body: {} }, error: /HTTP 500/ },
			{ answer: "unreachable", error: /Could not reach the Remote server/ },
		];
		for (const { answer, error } of cases) {
			server.config = answer === "unreachable" ? undefined : answer;
			const offline = (() => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
			const { provider, opened, logs } = harness(keepWaiting, answer === "unreachable" ? { fetch: offline } : {});
			await assert.rejects(provider.createSession([]), error);
			assert.strictEqual(opened.length, 0, "no browser opens");
			assert.ok(logs.some(([event, data]) => event === "remote.auth.signin.failed" && String(data.reason).startsWith("config:")), JSON.stringify(logs));
		}
		assert.strictEqual(server.requests.discovery, 0);
	});

	test("parses the relay's configuration strictly", () => {
		assert.deepStrictEqual(parseRelayConfig({ service: "nodividin-remote", issuer: "https://id.example/", clientId: "42", protocol: 1 }, "https://relay"), { issuer: "https://id.example", clientId: "42" });
		assert.deepStrictEqual(parseRelayConfig({ service: "nodividin-remote" }, "https://relay"), {});
		assert.deepStrictEqual(["ru", "et-EE", "en-US", "de", "zh-cn"].map(signInLocale), ["ru", "et", "en", "en", "en"]);
		assert.deepStrictEqual(parseRelayConfig({ service: "nodividin-remote", scopes: ["openid", "email", "bad scope", 7, "q\"uote"] }, "https://relay"), { scopes: ["openid", "email"] });
		assert.throws(() => parseRelayConfig({ service: "nodividin-remote", issuer: "http://id.example" }, "https://relay"), /must use https/);
		assert.throws(() => parseRelayConfig({ service: "nodividin-remote", clientId: "" }, "https://relay"), /invalid client id/);
		assert.throws(() => parseRelayConfig({ service: "nodividin-remote", clientId: 42 }, "https://relay"), /invalid client id/);
		assert.throws(() => parseRelayConfig([], "https://relay"), /not a SubHarness Remote server/);
	});

	test("refresh and sign-out use the stored client id while the relay's configuration is unavailable", async () => {
		const clock = { now: 1_700_000_000_000 };
		const { provider, opened } = harness(keepWaiting, { now: () => clock.now });
		const { session } = await signIn(provider, opened);
		const issued = server.clientId;
		server.config = { status: 503, body: { error: { code: "CONFIG_UNAVAILABLE" } } };
		server.clientId = "changed-later";
		server.resetRequests();
		clock.now += 3600_000;
		const refreshed = await provider.accessToken();
		assert.ok(refreshed && refreshed !== session.accessToken, "a refreshed token");
		await provider.removeSession(session.id);
		assert.strictEqual(server.requests.config, 0, "the relay was not asked");
		assert.deepStrictEqual(server.clientIds.slice(-2), [issued, issued]);
		assert.strictEqual(server.requests.revoke, 1);
	});

	test("the development issuer wins over the relay's, and each relay keeps its own session", async () => {
		server.config = { status: 200, body: { service: "nodividin-remote", issuer: "https://id.elsewhere.example", clientId: "7" } };
		const { provider, opened } = harness(keepWaiting, { issuer: `${server.origin}/` });
		const { session } = await signIn(provider, opened);
		assert.strictEqual(server.requests.discovery, 1, "discovery at the development issuer");
		assert.strictEqual(new URL(opened[0]).searchParams.get("client_id"), "7");
		assert.strictEqual(storedSession(await secrets.get(NODIVIDIN_SESSION_SECRET)).issuer, server.origin);
		assert.deepStrictEqual((await provider.getSessions()).map(value => value.id), [session.id]);
		const otherRelay = harness(keepWaiting, { issuer: server.origin, relay: "https://relay.other.example" });
		assert.deepStrictEqual(await otherRelay.provider.getSessions(), [], "another relay does not see the session");
		const otherIssuer = harness(keepWaiting, { issuer: "https://id.other.example" });
		assert.deepStrictEqual(await otherIssuer.provider.getSessions(), [], "another development issuer does not see it");
	});

	test("hands a callback from another window to the window that is signing in", async () => {
		const first = harness();
		const second = harness();
		const pending = first.provider.createSession([]);
		await until(() => first.opened.length === 1, "authorization URL");
		const params = new URL(first.opened[0]).searchParams;
		const state = params.get("state");
		const nonce = params.get("nonce");
		const challenge = params.get("code_challenge");
		const redirectUri = params.get("redirect_uri");
		assert.ok(state && nonce && challenge && redirectUri, "state, nonce, challenge and redirect URI");
		server.codes.set("code-forwarded", { challenge, redirectUri, nonce });

		assert.strictEqual(await second.provider.handleUri({ path: REMOTE_CALLBACK_PATH, query: new URLSearchParams({ code: "code-forwarded", state }).toString() }), true);
		const session = await pending;
		assert.strictEqual(session.account.label, "alice@example.test");
		assert.strictEqual(await secrets.get(NODIVIDIN_CALLBACK_SECRET), undefined);
		assert.deepStrictEqual((await second.provider.getSessions()).map(value => value.accessToken), [session.accessToken]);
	});

	test("falls back to a loopback redirect for a second try", async () => {
		let asked = 0;
		const { provider, opened } = harness(() => {
			asked += 1;
			return asked === 1 ? Promise.resolve<Answer>("another") : keepWaiting();
		});
		const pending = provider.createSession([]);
		await until(() => opened.length === 2, "loopback authorization URL");
		const params = new URL(opened[1]).searchParams;
		const redirectUri = params.get("redirect_uri");
		const challenge = params.get("code_challenge");
		const nonce = params.get("nonce");
		const state = params.get("state");
		assert.ok(redirectUri && challenge && nonce && state, "state, nonce, challenge and redirect URI");
		assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
		server.codes.set("code-loopback", { challenge, redirectUri, nonce });

		const wrong = await fetch(`${redirectUri}?code=code-loopback&state=wrong`);
		assert.strictEqual(wrong.status, 404);
		await wrong.text();
		const good = await fetch(`${redirectUri}?code=code-loopback&state=${encodeURIComponent(state)}`);
		assert.strictEqual(good.status, 200);
		assert.match(await good.text(), /Signed in/);

		const session = await pending;
		assert.strictEqual(session.account.label, "alice@example.test");
		assert.deepStrictEqual(server.checks, [{ pkce: true, redirectUri: true }]);
	});

	test("a production sign-in redirects the loopback callback to the nodividin page", async () => {
		server.config = { status: 200, body: { service: "nodividin-remote", issuer: DEFAULT_NODIVIDIN_ISSUER, clientId: server.clientId } };
		let asked = 0;
		const { provider, opened } = harness(() => {
			asked += 1;
			return asked === 1 ? Promise.resolve<Answer>("another") : keepWaiting();
		}, { fetch: productionFetch() });
		const pending = provider.createSession([]);
		// The callback carries a code, so the sign-in goes on to the (fake) token endpoint, which refuses it.
		const failure = assert.rejects(pending, /HTTP 400 invalid_grant/);
		const { redirectUri, state } = await loopbackFlow(opened);

		const response = await fetch(`${redirectUri}?code=code-production&state=${encodeURIComponent(state)}`, { redirect: "manual" });
		assert.strictEqual(response.status, 302);
		assert.strictEqual(response.headers.get("location"), NODIVIDIN_SIGNED_IN_PAGE);
		assert.strictEqual(response.headers.get("cache-control"), "no-store");
		await failure;
	});

	test("a callback error redirects with a bounded message that never carries the state", async () => {
		server.config = { status: 200, body: { service: "nodividin-remote", issuer: DEFAULT_NODIVIDIN_ISSUER, clientId: server.clientId } };
		let asked = 0;
		const { provider, opened } = harness(() => {
			asked += 1;
			return asked === 1 ? Promise.resolve<Answer>("another") : keepWaiting();
		}, { fetch: productionFetch() });
		const pending = provider.createSession([]);
		const failure = assert.rejects(pending, /Signing in to nodividin failed/);
		const { redirectUri, state } = await loopbackFlow(opened);

		const description = "x".repeat(250);
		const response = await fetch(`${redirectUri}?error=access_denied&error_description=${encodeURIComponent(description)}&state=${encodeURIComponent(state)}`, { redirect: "manual" });
		assert.strictEqual(response.status, 302);
		const location = response.headers.get("location");
		assert.ok(location, "a redirect location");
		const target = new URL(location);
		assert.strictEqual(`${target.origin}${target.pathname}`, NODIVIDIN_SIGNED_IN_PAGE);
		assert.strictEqual(response.headers.get("cache-control"), "no-store");
		const text = target.searchParams.get("error");
		assert.ok(text, "the redirect carries the error text");
		assert.ok(text.length <= 200, `the text is at most 200 characters, got ${text.length}`);
		assert.match(text, /Signing in to nodividin failed/);
		assert.ok(!text.includes(state), "the state is not in the redirect");
		await failure;
	});

	test("a development issuer keeps the local sign-in page", async () => {
		// The relay names the production issuer, but SUBHARNESS_REMOTE_ISSUER (here: the injected dep) wins.
		server.config = { status: 200, body: { service: "nodividin-remote", issuer: DEFAULT_NODIVIDIN_ISSUER, clientId: server.clientId } };
		let asked = 0;
		const { provider, opened } = harness(() => {
			asked += 1;
			return asked === 1 ? Promise.resolve<Answer>("another") : keepWaiting();
		}, { issuer: server.origin });
		const pending = provider.createSession([]);
		const { redirectUri, challenge, nonce, state } = await loopbackFlow(opened);
		server.codes.set("code-dev", { challenge, redirectUri, nonce });

		const response = await fetch(`${redirectUri}?code=code-dev&state=${encodeURIComponent(state)}`);
		assert.strictEqual(response.status, 200);
		assert.match(await response.text(), /Signed in/);
		const session = await pending;
		assert.strictEqual(session.account.label, "alice@example.test");
	});

	test("cancels the sign-in when the user chooses cancel", async () => {
		const { provider } = harness(async () => "cancel");
		await assert.rejects(provider.createSession([]), (error: unknown) => error instanceof vscode.CancellationError);
	});

	test("times out a sign-in that nobody finishes", async () => {
		const { provider } = harness(keepWaiting, { timeoutMs: 50 });
		await assert.rejects(provider.createSession([]), /timed out/);
	});

	test("fails the sign-in with the error the callback carries", async () => {
		const { provider, opened } = harness();
		const pending = provider.createSession([]);
		const failure = assert.rejects(pending, (error: unknown) => error instanceof Error && error.message.includes("Nope"));
		await until(() => opened.length === 1, "authorization URL");
		const state = new URL(opened[0]).searchParams.get("state");
		assert.ok(state);
		assert.strictEqual(
			await provider.handleUri({ path: REMOTE_CALLBACK_PATH, query: new URLSearchParams({ error: "access_denied", error_description: "Nope", state }).toString() }),
			true
		);
		await failure;
	});

	test("rejects an ID token issued for another nonce", async () => {
		const { provider, opened } = harness();
		const pending = provider.createSession([]);
		const failure = assert.rejects(pending, /nonce/);
		await until(() => opened.length === 1, "authorization URL");
		const params = new URL(opened[0]).searchParams;
		const state = params.get("state");
		const challenge = params.get("code_challenge");
		const redirectUri = params.get("redirect_uri");
		assert.ok(state && challenge && redirectUri, "state, challenge and redirect URI");
		server.codes.set("code-nonce", { challenge, redirectUri, nonce: "not-the-nonce" });
		await provider.handleUri({ path: REMOTE_CALLBACK_PATH, query: new URLSearchParams({ code: "code-nonce", state }).toString() });
		await failure;
	});

	test("rejects an ID token without the nonce the sign-in sent", async () => {
		const { provider, opened } = harness();
		server.dropNonce = true;
		await assert.rejects(signIn(provider, opened), /nonce/);
	});

	test("a refresh never deletes or overwrites a newer sign-in of another account", async () => {
		const clock = { now: 1_700_000_000_000 };
		const first = harness(keepWaiting, { now: () => clock.now });
		const second = harness(keepWaiting, { now: () => clock.now });
		await signIn(first.provider, first.opened);
		for (const outcome of ["success", "invalid_grant"] as const) {
			let release!: () => void;
			server.refreshGate = new Promise<void>(resolve => { release = resolve; });
			clock.now += 3600_000;
			const before = server.requests.token;
			const refreshing = second.provider.accessToken();
			await until(() => server.requests.token > before, "refresh in flight");
			// Meanwhile the first window signs in as another account.
			server.subject = outcome === "success" ? "user-2" : "user-3";
			server.refreshGate = undefined;
			const { session } = await signIn(first.provider, first.opened);
			if (outcome === "invalid_grant") {
				for (const token of [...server.refreshTokens]) {
					if (token !== storedSession(await secrets.get(NODIVIDIN_SESSION_SECRET)).refreshToken) {
						server.refreshTokens.delete(token);
					}
				}
			}
			release();
			assert.strictEqual(await refreshing, session.accessToken, `${outcome}: the newer account's token`);
			const stored = storedSession(await secrets.get(NODIVIDIN_SESSION_SECRET));
			assert.strictEqual(stored.sub, server.subject, `${outcome}: the newer sign-in stays`);
			assert.strictEqual(stored.accessToken, session.accessToken);
			server.resetRequests();
		}
	});

	test("getSessions never touches the network", async () => {
		const clock = { now: 1_700_000_000_000 };
		const { provider, opened } = harness(keepWaiting, { now: () => clock.now });
		const { session } = await signIn(provider, opened);
		server.resetRequests();
		clock.now += 30 * 24 * 3600_000;
		const sessions = await provider.getSessions();
		assert.deepStrictEqual(sessions.map(value => value.id), [session.id]);
		assert.strictEqual(sessions[0].accessToken, session.accessToken);
		assert.deepStrictEqual(server.requests, { config: 0, discovery: 0, token: 0, revoke: 0 });
	});

	test("refreshes an expiring token once and announces the change", async () => {
		const clock = { now: 1_700_000_000_000 };
		const { provider, opened } = harness(keepWaiting, { now: () => clock.now });
		const { session } = await signIn(provider, opened);
		const changes: vscode.AuthenticationProviderAuthenticationSessionsChangeEvent[] = [];
		provider.onDidChangeSessions(event => changes.push(event));
		clock.now += 3600_000;
		const refreshed = await provider.accessToken();
		assert.ok(refreshed, "a refreshed token");
		assert.notStrictEqual(refreshed, session.accessToken);
		assert.strictEqual(server.requests.token, 2);
		const stored = storedSession(await secrets.get(NODIVIDIN_SESSION_SECRET));
		assert.strictEqual(stored.accessToken, refreshed);
		assert.strictEqual(stored.refreshToken, server.lastRefreshToken);
		assert.ok(changes.some(event => event.changed?.some(value => value.accessToken === refreshed)), "onDidChangeSessions fired changed");
		assert.strictEqual(await provider.accessToken(), refreshed);
		assert.strictEqual(server.requests.token, 2);
	});

	test("adopts the token another window refreshed", async () => {
		const clock = { now: 1_700_000_000_000 };
		const first = harness(keepWaiting, { now: () => clock.now });
		const second = harness(keepWaiting, { now: () => clock.now });
		const { session } = await signIn(first.provider, first.opened);
		assert.strictEqual(await second.provider.accessToken(), session.accessToken);
		clock.now += 3600_000;
		const refreshed = await first.provider.refresh();
		assert.ok(refreshed, "a refreshed token");
		assert.notStrictEqual(refreshed, session.accessToken);
		assert.strictEqual(server.requests.token, 2);
		assert.strictEqual(await second.provider.refresh(), refreshed);
		assert.strictEqual(server.requests.token, 2);
		assert.strictEqual(server.revoked.length, 0);
		assert.deepStrictEqual((await second.provider.getSessions()).map(value => value.accessToken), [refreshed]);
	});

	test("signs out when invalid_grant repeats the same refresh token", async () => {
		const clock = { now: 1_700_000_000_000 };
		const { provider, opened } = harness(keepWaiting, { now: () => clock.now });
		const { session } = await signIn(provider, opened);
		const changes: vscode.AuthenticationProviderAuthenticationSessionsChangeEvent[] = [];
		provider.onDidChangeSessions(event => changes.push(event));
		server.refreshTokens.clear();
		clock.now += 3600_000;
		assert.strictEqual(await provider.accessToken(), undefined);
		assert.strictEqual(await secrets.get(NODIVIDIN_SESSION_SECRET), undefined);
		assert.ok(changes.some(event => event.removed?.some(value => value.id === session.id)), "onDidChangeSessions fired removed");
		assert.deepStrictEqual(await provider.getSessions(), []);
	});

	test("removes the session, revoking the refresh token", async () => {
		const { provider, opened } = harness();
		const { session } = await signIn(provider, opened);
		const stored = storedSession(await secrets.get(NODIVIDIN_SESSION_SECRET));
		const changes: vscode.AuthenticationProviderAuthenticationSessionsChangeEvent[] = [];
		provider.onDidChangeSessions(event => changes.push(event));
		await provider.removeSession(session.id);
		assert.deepStrictEqual(server.revoked, [stored.refreshToken]);
		assert.strictEqual(server.requests.revoke, 1);
		assert.strictEqual(await secrets.get(NODIVIDIN_SESSION_SECRET), undefined);
		assert.ok(changes.some(event => event.removed?.some(value => value.id === session.id)), "onDidChangeSessions fired removed");
	});

	test("keeps tokens, codes, the verifier and the account name out of the logs", async () => {
		const clock = { now: 1_700_000_000_000 };
		const { provider, opened, logs } = harness(keepWaiting, { now: () => clock.now });
		const { session, code } = await signIn(provider, opened);
		clock.now += 3600_000;
		const refreshed = await provider.accessToken();
		assert.ok(refreshed, "a refreshed token");
		const verifier = server.lastCodeVerifier;
		assert.ok(verifier, "the token request carried the PKCE verifier");
		assert.ok(logs.length > 0, "the sign-in was logged");
		const text = JSON.stringify(logs);
		for (const secret of [...server.secrets(), code, verifier, session.accessToken, session.account.label]) {
			assert.ok(secret.length > 0);
			assert.ok(!text.includes(secret), `the logs leaked ${secret.slice(0, 4)}…`);
		}
		assert.ok(text.includes("remote.auth.signin.ok"));
		assert.ok(text.includes("remote.auth.refresh.ok"));
	});

	suite("refresh from several windows", () => {
		let lockDir: string;
		const views: WindowSecrets[] = [];

		setup(async () => {
			lockDir = await fs.mkdtemp(path.join(os.tmpdir(), "subharness-auth-lock-"));
		});

		teardown(async () => {
			for (const view of views.splice(0)) {
				view.dispose();
			}
			await fs.rm(lockDir, { recursive: true, force: true });
		});

		/** A window with its own lagging view of the shared secrets and the profile's lock folder. */
		function window(clock: { now: number }, lagMs = 250, lockTimings?: NodividinAuthDeps["lockTimings"]): Harness {
			const view = new WindowSecrets(secrets, lagMs);
			views.push(view);
			return harness(keepWaiting, { now: () => clock.now, secrets: view, lockDir, lockTimings });
		}

		test("two windows refreshing at once send the rotating refresh token once and both keep the session", async () => {
			const clock = { now: 1_700_000_000_000 };
			const first = window(clock);
			const second = window(clock);
			const { session } = await signIn(first.provider, first.opened);
			// The second window sees the sign-in only after its view catches up.
			await new Promise<void>(resolve => setTimeout(resolve, 400));
			assert.strictEqual(await second.provider.accessToken(), session.accessToken);
			const signInRefresh = storedSession(await secrets.get(NODIVIDIN_SESSION_SECRET)).refreshToken;

			clock.now += 3600_000;
			server.resetRequests();
			let release!: () => void;
			server.refreshGate = new Promise<void>(resolve => { release = resolve; });
			const firstToken = first.provider.accessToken();
			const secondToken = second.provider.accessToken();
			await until(() => server.requests.token === 1, "the first refresh at the identity server");
			// The second window waits for the lock instead of sending the same refresh token.
			await new Promise<void>(resolve => setTimeout(resolve, 150));
			assert.strictEqual(server.requests.token, 1);
			release();

			const [a, b] = await Promise.all([firstToken, secondToken]);
			assert.ok(a, "the first window got a token");
			assert.notStrictEqual(a, session.accessToken);
			assert.strictEqual(b, a, "the second window adopted the refreshed token");
			assert.strictEqual(server.requests.token, 1, "the refresh token went to the identity server once");
			const stored = storedSession(await secrets.get(NODIVIDIN_SESSION_SECRET));
			assert.strictEqual(stored.accessToken, a);
			assert.notStrictEqual(stored.refreshToken, signInRefresh);
			assert.ok(server.refreshTokens.has(stored.refreshToken!), "the stored refresh token is the live one");
			assert.strictEqual(server.revoked.length, 0);
			for (const harnessed of [first, second]) {
				assert.ok(!harnessed.logs.some(([event]) => event === "remote.auth.signout"), "nobody was signed out");
			}
			// Only random ids are on disk, nothing derived from a token.
			for (const name of await fs.readdir(lockDir)) {
				const text = await fs.readFile(path.join(lockDir, name), "utf8");
				for (const secret of server.secrets()) {
					assert.ok(!text.includes(secret), `${name} holds a token`);
				}
			}
		});

		test("a window whose token the API rejected adopts the one another window refreshed meanwhile", async () => {
			const clock = { now: 1_700_000_000_000 };
			const first = window(clock);
			const second = window(clock);
			const { session } = await signIn(first.provider, first.opened);
			await new Promise<void>(resolve => setTimeout(resolve, 400));
			assert.strictEqual(await second.provider.accessToken(), session.accessToken);
			server.resetRequests();
			const refreshed = await first.provider.refresh();
			assert.ok(refreshed);
			// The second window's view has not caught up yet when its own API call is rejected.
			const adopted = await second.provider.refresh();
			assert.strictEqual(adopted, refreshed);
			assert.strictEqual(server.requests.token, 1);
		});

		test("takes over a lock left by a window that crashed", async () => {
			const clock = { now: 1_700_000_000_000 };
			const only = window(clock, 0, { staleMs: 1_000, waitMs: 5_000, pollMs: 20 });
			await signIn(only.provider, only.opened);
			await fs.writeFile(path.join(lockDir, "nodividin-refresh.lock"), JSON.stringify({ id: "crashed", pid: 1, at: Date.now() - 10_000 }));
			clock.now += 3600_000;
			const started = Date.now();
			assert.ok(await only.provider.accessToken(), "refreshed");
			assert.ok(Date.now() - started < 2_000, "did not wait for the dead window");
			await assert.rejects(fs.access(path.join(lockDir, "nodividin-refresh.lock")), "the lock was released");
		});

		test("goes ahead without the lock when a live holder never lets go", async () => {
			const clock = { now: 1_700_000_000_000 };
			const only = window(clock, 0, { staleMs: 60_000, waitMs: 300, pollMs: 20 });
			await signIn(only.provider, only.opened);
			await fs.writeFile(path.join(lockDir, "nodividin-refresh.lock"), JSON.stringify({ id: "stuck", pid: 1, at: Date.now() }));
			clock.now += 3600_000;
			assert.ok(await only.provider.accessToken(), "refreshed");
			assert.ok(only.logs.some(([event, data]) => event === "remote.auth.refresh.lock" && data.acquired === false));
			const held = JSON.parse(await fs.readFile(path.join(lockDir, "nodividin-refresh.lock"), "utf8")) as { id: string };
			assert.strictEqual(held.id, "stuck", "another holder's lock is never removed");
		});

		test("the lock runs one holder at a time", async () => {
			const order: string[] = [];
			const run = (name: string) => withFileLock({ dir: lockDir, name: "unit", pollMs: 5 }, async () => {
				order.push(`${name}:in`);
				await new Promise<void>(resolve => setTimeout(resolve, 40));
				order.push(`${name}:out`);
				return name;
			});
			const results = await Promise.all([run("a"), run("b"), run("c")]);
			assert.deepStrictEqual(results.map(result => result.value), ["a", "b", "c"]);
			assert.ok(results.every(result => result.acquired));
			for (let index = 0; index < order.length; index += 2) {
				assert.strictEqual(order[index].split(":")[0], order[index + 1].split(":")[0], `overlap in ${order.join(", ")}`);
			}
		});
	});
});
