import * as assert from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as vscode from "vscode";
import {
	NODIVIDIN_CALLBACK_SECRET,
	NODIVIDIN_SESSION_SECRET,
	NodividinAuthProvider,
	REMOTE_CALLBACK_PATH,
	type NodividinAuthDeps,
} from "../remote/auth";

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

/** A fake OpenID provider: discovery, authorization code with PKCE, rotating refresh tokens and revocation. */
class FakeOidcServer {
	readonly codes = new Map<string, IssuedCode>();
	readonly refreshTokens = new Set<string>();
	readonly revoked: string[] = [];
	readonly checks: TokenCheck[] = [];
	readonly requests = { discovery: 0, token: 0, revoke: 0 };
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
	function harness(waiting: () => Promise<Answer> = keepWaiting, options: { now?: () => number; timeoutMs?: number } = {}): Harness {
		const opened: string[] = [];
		const logs: Array<[string, Record<string, unknown>]> = [];
		const deps: NodividinAuthDeps = {
			secrets,
			issuer: () => server.origin,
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
		assert.strictEqual(params.get("client_id"), "subharness-vscode");
		assert.strictEqual(params.get("redirect_uri"), "vscode://mrlordcat.llama-vscode-chat/remote/callback");
		assert.strictEqual(params.get("code_challenge_method"), "S256");
		assert.strictEqual(params.get("scope"), "openid profile offline_access");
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
		assert.strictEqual(storedSession(await secrets.get(NODIVIDIN_SESSION_SECRET)).accessToken, session.accessToken);
		const sessions = await provider.getSessions();
		assert.deepStrictEqual(sessions.map(value => value.accessToken), [session.accessToken]);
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
		assert.deepStrictEqual(server.requests, { discovery: 0, token: 0, revoke: 0 });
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
});
