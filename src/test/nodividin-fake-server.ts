/**
 * In-process nodividin API stand-in for unit tests (and later integration tests): it follows the
 * same contract as https://api.nodividin.ee/v1, including the single shared runtime, the start
 * stages, bearer tokens, queue/starting retries and the always-streaming chat endpoint.
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { parseCatalog, type NodividinCatalogModel, type NodividinRuntime } from "../nodividin/api";

export interface FakeNodividinScript {
	/** Responses for the next chat requests, consumed in order; when empty a normal answer is streamed. */
	chat: FakeChatStep[];
}

export type FakeChatStep =
	| {
		kind: "error"; status: number; code: string; message?: string; retryAfterSeconds?: number; extra?: Record<string, unknown>;
		/**
		 * Send the error inside an open stream (HTTP 200) before any token, as the server does for a state that
		 * changed while the request waited in the queue. Default: in the stream for `stream: true` requests and
		 * the codes the server only learns after it opened the stream (IN_STREAM_CODES).
		 */
		inStream?: boolean;
		/** Raw text written into the stream right before the error event, e.g. an incomplete `data:` line. */
		before?: string;
	}
	| {
		kind: "stream"; comments?: number; commentDelayMs?: number; reasoning?: string; text?: string; toolCall?: { name: string; arguments: string };
		/** Ends the stream with this error event after the reasoning and text above. */
		streamError?: { code: string; message?: string; extra?: Record<string, unknown> };
		/** Raw text written right before the error event, e.g. an incomplete `data:` line. */
		partial?: string;
	};

/** With `stream: true` the server opens the stream before it takes a slot and calls llama-server; these come inside it. */
export const IN_STREAM_CODES: ReadonlySet<string> = new Set([
	"CONTEXT_LENGTH_EXCEEDED", "MODEL_UNAVAILABLE", "UPSTREAM_UNAVAILABLE", "MODEL_STOPPED", "REQUEST_CANCELLED",
]);

export interface FakeNodividin {
	url: string; // e.g. http://127.0.0.1:12345/v1
	tokens: Set<string>; // accepted bearer tokens; others get 401 INVALID_API_KEY
	accessDenied: boolean; // every route answers 403 ACCESS_DENIED
	runtime: NodividinRuntime; // current state, mutable by tests
	catalog: unknown; // body of GET /runtime/catalog (default: the live catalog above)
	/** start → state "starting" stage "planning"; every later GET /runtime advances planning → loading → warming → ready. */
	startSteps: number; // default 3
	script: FakeNodividinScript;
	/** Codes of the error events sent inside a stream, in order. */
	streamedErrors: string[];
	requests: Array<{ method: string; path: string; authorization?: string; body?: unknown }>; // record every request (store the Authorization header value so tests can assert which token was used)
	setReady(model?: { id: string; name: string; variant?: string }, context?: number): void; // default qwen4-35b / "Qwen4 35B" / "A3B · Q4_K_M", 262144; launch {allowed:false, reason:"already_running"}, canStop true, startedBy {name:"Tester", you:true, console:false}
	setOff(launchAllowed?: boolean, reason?: string): void;
	close(): Promise<void>;
}

/** The live catalog body of GET /runtime/catalog (verified 2026-12-24). */
const DEFAULT_CATALOG = {
	models: [
		{
			id: "qwen4-35b",
			name: "Qwen4 35B",
			variant: "A3B · Q4_K_M",
			description: "Fast mixture-of-experts model for coding agents and long contexts.",
			contexts: [
				{ size: 131072, tokensPerSecond: 123, available: true },
				{ size: 262144, tokensPerSecond: 110, available: true },
				{ size: 486400, tokensPerSecond: 75, available: true },
			],
		},
		{
			id: "qwen3.8-27b",
			name: "Qwen3.8 27B",
			variant: "Dense · Q4_K_M",
			description: "Dense model: slower, but steady on tasks that need careful answers.",
			contexts: [
				{ size: 131072, tokensPerSecond: 48, available: true },
				{ size: 262144, tokensPerSecond: 23, available: true },
				{ size: 486400, available: false, reason: "model_limit" },
			],
		},
		{
			id: "nemochonk-95b",
			name: "NemoChonk Nano 95B",
			variant: "A7B · Q4_K_XL",
			description: "The largest model here. It always reasons before it answers.",
			contexts: [
				{ size: 131072, tokensPerSecond: 42, available: true },
				{ size: 262144, tokensPerSecond: 40, available: true },
				{ size: 486400, available: false, reason: "not_tested" },
			],
		},
	],
};

const DEFAULT_STREAM_TEXT = "Hello from nodividin.";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function offRuntime(launchAllowed: boolean, reason?: string): NodividinRuntime {
	const launch: { allowed: boolean; reason?: string } = { allowed: launchAllowed };
	if (reason) {
		launch.reason = reason;
	}
	return {
		state: "off",
		queue: { active: 0, waiting: 0 },
		idle: { timeoutMinutes: 60 },
		launch,
		canStop: false,
	};
}

function errorType(status: number): string {
	switch (status) {
		case 400:
			return "invalid_request_error";
		case 401:
			return "authentication_error";
		case 403:
			return "permission_error";
		case 409:
			return "conflict_error";
		case 429:
			return "rate_limit_error";
		default:
			return status >= 500 ? "server_error" : "api_error";
	}
}

function readBody(request: http.IncomingMessage): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		request.on("error", reject);
	});
}

function delay(ms: number): Promise<void> {
	return new Promise<void>(resolve => setTimeout(resolve, ms));
}

function safeWrite(response: http.ServerResponse, chunk: string): boolean {
	if (response.destroyed || response.writableEnded) {
		return false;
	}
	try {
		response.write(chunk);
		return true;
	} catch {
		return false;
	}
}

function safeEnd(response: http.ServerResponse): void {
	if (!response.destroyed && !response.writableEnded) {
		response.end();
	}
}

interface RequestRecord {
	method: string;
	path: string;
	authorization?: string;
	body?: unknown;
}

type StreamStep = Extract<FakeChatStep, { kind: "stream" }>;

class FakeNodividinServer implements FakeNodividin {
	url = "";
	readonly tokens: Set<string>;
	accessDenied = false;
	runtime: NodividinRuntime;
	catalog: unknown = structuredClone(DEFAULT_CATALOG);
	startSteps = 3;
	script: FakeNodividinScript = { chat: [] };
	streamedErrors: string[] = [];
	requests: RequestRecord[] = [];
	private readonly server: http.Server;
	private startRemaining = 0;

	constructor(tokens: Set<string>) {
		this.tokens = tokens;
		this.runtime = offRuntime(true);
		this.server = http.createServer((request, response) => {
			void this.handle(request, response);
		});
	}

	setReady(
		model: { id: string; name: string; variant?: string } = { id: "qwen4-35b", name: "Qwen4 35B", variant: "A3B · Q4_K_M" },
		context = 262144,
	): void {
		const now = Date.now();
		this.runtime = {
			state: "ready",
			model: model.variant
				? { id: model.id, name: model.name, variant: model.variant }
				: { id: model.id, name: model.name },
			context,
			startedBy: { name: "Tester", you: true, console: false },
			startedAt: new Date(now).toISOString(),
			readyAt: new Date(now).toISOString(),
			queue: { active: 0, waiting: 0 },
			idle: { timeoutMinutes: 60, stopsAt: new Date(now + 60 * 60_000).toISOString() },
			launch: { allowed: false, reason: "already_running" },
			canStop: true,
		};
		this.startRemaining = 0;
	}

	setOff(launchAllowed = true, reason?: string): void {
		this.runtime = offRuntime(launchAllowed, reason);
		this.startRemaining = 0;
	}

	async close(): Promise<void> {
		this.server.closeAllConnections();
		await new Promise<void>(resolve => this.server.close(() => resolve()));
	}

	/** Binds before returning so `url` is usable; only `startFakeNodividin` calls it. */
	async listen(): Promise<void> {
		await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
		const address = this.server.address() as AddressInfo;
		this.url = `http://127.0.0.1:${address.port}/v1`;
	}

	private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
		try {
			const method = request.method ?? "GET";
			const url = new URL(request.url ?? "/", "http://127.0.0.1");
			const raw = await readBody(request);
			let body: unknown;
			if (raw.length > 0) {
				try {
					body = JSON.parse(raw) as unknown;
				} catch {
					body = raw;
				}
			}
			const auth = request.headers.authorization;
			const record: RequestRecord = { method, path: url.pathname };
			if (typeof auth === "string") {
				record.authorization = auth;
			}
			if (raw.length > 0) {
				record.body = body;
			}
			this.requests.push(record);

			if (!url.pathname.startsWith("/v1/")) {
				this.respondError(response, 404, "NOT_FOUND", "unknown route");
				return;
			}
			if (!this.isAuthorized(auth)) {
				this.respondError(response, 401, "INVALID_API_KEY", "invalid or expired token");
				return;
			}
			if (this.accessDenied) {
				this.respondError(response, 403, "ACCESS_DENIED", "the account has no API access");
				return;
			}

			if (method === "GET" && url.pathname === "/v1/models") {
				this.handleModels(response);
				return;
			}
			if (method === "GET" && url.pathname === "/v1/runtime") {
				this.advanceStart();
				this.sendJson(response, 200, this.runtime);
				return;
			}
			if (method === "GET" && url.pathname === "/v1/runtime/catalog") {
				this.sendJson(response, 200, this.catalog);
				return;
			}
			if (method === "POST" && url.pathname === "/v1/runtime/start") {
				this.handleStart(response, body);
				return;
			}
			if (method === "POST" && url.pathname === "/v1/runtime/stop") {
				this.handleStop(response);
				return;
			}
			if (method === "POST" && url.pathname === "/v1/chat/completions") {
				await this.handleChat(response, body);
				return;
			}
			this.respondError(response, 404, "NOT_FOUND", "unknown route");
		} catch (error) {
			if (!response.headersSent) {
				this.respondError(response, 500, "INTERNAL_ERROR", error instanceof Error ? error.message : String(error));
			} else {
				safeEnd(response);
			}
		}
	}

	private isAuthorized(header: string | undefined): boolean {
		if (typeof header !== "string") {
			return false;
		}
		const match = /^Bearer\s+(.+)$/i.exec(header.trim());
		return match !== null && this.tokens.has(match[1]);
	}

	private sendJson(response: http.ServerResponse, status: number, body: unknown): void {
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(JSON.stringify(body));
	}

	private respondError(
		response: http.ServerResponse,
		status: number,
		code: string,
		message: string,
		extraHeaders: Record<string, string> = {},
	): void {
		response.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
		response.end(JSON.stringify({ error: { code, message, type: errorType(status) } }));
	}

	private catalogModels(): NodividinCatalogModel[] {
		return parseCatalog(this.catalog);
	}

	private handleModels(response: http.ServerResponse): void {
		const runtime = this.runtime;
		if (runtime.state === "ready" && runtime.model?.id) {
			const model: Record<string, unknown> = { id: runtime.model.id, object: "model" };
			if (typeof runtime.context === "number") {
				model.context_length = runtime.context;
			}
			this.sendJson(response, 200, { object: "list", data: [model] });
			return;
		}
		this.sendJson(response, 200, { object: "list", data: [] });
	}

	private advanceStart(): void {
		if (this.runtime.state !== "starting") {
			return;
		}
		this.startRemaining = Math.max(0, this.startRemaining - 1);
		if (this.startRemaining <= 0) {
			const current = this.runtime;
			const now = Date.now();
			this.runtime = {
				state: "ready",
				...(current.model ? { model: current.model } : {}),
				...(typeof current.context === "number" ? { context: current.context } : {}),
				...(current.startedBy ? { startedBy: current.startedBy } : {}),
				...(current.startedAt ? { startedAt: current.startedAt } : {}),
				readyAt: new Date(now).toISOString(),
				queue: { active: 0, waiting: 0 },
				idle: { timeoutMinutes: 60, stopsAt: new Date(now + 60 * 60_000).toISOString() },
				launch: { allowed: false, reason: "already_running" },
				canStop: true,
			};
			return;
		}
		this.runtime = { ...this.runtime, stage: this.startRemaining === 1 ? "warming" : "loading" };
	}

	private handleStart(response: http.ServerResponse, body: unknown): void {
		const launch = this.runtime.launch ?? { allowed: false };
		if (!launch.allowed && launch.reason !== "already_running") {
			if (launch.reason === "gpu_busy") {
				this.respondError(response, 409, "GPU_BUSY", "the owner is using the GPUs");
				return;
			}
			this.respondError(response, 403, "LAUNCHES_DISABLED", "starting models is disabled for this account");
			return;
		}
		if (this.runtime.state === "ready" || this.runtime.state === "starting") {
			this.respondError(response, 409, "ALREADY_RUNNING", "a model is already running");
			return;
		}
		if (!launch.allowed) {
			this.respondError(response, 409, "ALREADY_RUNNING", "a model is already running");
			return;
		}

		const record = isRecord(body) ? body : {};
		const modelId = typeof record.model === "string" ? record.model : "";
		const context = typeof record.context === "number" && Number.isFinite(record.context) ? record.context : Number.NaN;
		const entry = this.catalogModels().find(candidate => candidate.id === modelId);
		const contextEntry = entry?.contexts.find(candidate => candidate.size === context && candidate.available);
		if (!entry || !contextEntry) {
			this.respondError(response, 400, "INVALID_REQUEST", "unknown model or unavailable context");
			return;
		}

		this.startRemaining = Math.max(0, this.startSteps);
		this.runtime = {
			state: "starting",
			stage: "planning",
			model: entry.variant
				? { id: entry.id, name: entry.name, variant: entry.variant }
				: { id: entry.id, name: entry.name },
			context,
			startedBy: { name: "Tester", you: true, console: false },
			startedAt: new Date().toISOString(),
			queue: { active: 0, waiting: 0 },
			launch: { allowed: false, reason: "already_running" },
			canStop: true,
		};
		this.sendJson(response, 202, this.runtime);
	}

	private handleStop(response: http.ServerResponse): void {
		if (this.runtime.state !== "ready") {
			this.respondError(response, 409, "MODEL_NOT_RUNNING", "no model is running");
			return;
		}
		if (!this.runtime.canStop) {
			this.respondError(response, 403, "NOT_RUN_OWNER", "only the person who started the model can stop it");
			return;
		}
		this.setOff(true);
		this.sendJson(response, 200, this.runtime);
	}

	private async handleChat(response: http.ServerResponse, body: unknown): Promise<void> {
		const step = this.script.chat.shift();
		if (step) {
			const streaming = isRecord(body) && body.stream === true;
			if (step.kind === "error" && streaming && (step.inStream ?? IN_STREAM_CODES.has(step.code))) {
				this.openStream(response);
				if (step.before !== undefined) {
					safeWrite(response, step.before);
				}
				this.endWithStreamError(response, step.code, step.message, step.extra);
			} else if (step.kind === "error") {
				this.sendScriptedError(response, step);
			} else {
				await this.streamChat(response, step);
			}
			return;
		}

		const runtime = this.runtime;
		if (runtime.state === "off") {
			this.respondError(response, 503, "MODEL_NOT_RUNNING", "no model is running");
			return;
		}
		if (runtime.state === "starting") {
			this.respondError(response, 503, "MODEL_STARTING", "the model is starting", { "Retry-After": "1" });
			return;
		}
		const requestedModel = isRecord(body) ? body.model : undefined;
		if (runtime.state === "ready" && requestedModel !== runtime.model?.id) {
			this.respondError(response, 409, "OTHER_MODEL_RUNNING", "another model is running");
			return;
		}
		await this.streamChat(response, { kind: "stream" });
	}

	private sendScriptedError(response: http.ServerResponse, step: Extract<FakeChatStep, { kind: "error" }>): void {
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		if (step.retryAfterSeconds !== undefined) {
			headers["Retry-After"] = String(step.retryAfterSeconds);
		}
		const error: Record<string, unknown> = {
			code: step.code,
			message: step.message ?? step.code,
			type: errorType(step.status),
			...(step.extra ?? {}),
		};
		response.writeHead(step.status, headers);
		response.end(JSON.stringify({ error }));
	}

	/** Like the server: HTTP 200 and the connect comment before the request reaches the model. */
	private openStream(response: http.ServerResponse): void {
		response.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			"Connection": "keep-alive",
		});
		response.flushHeaders();
		safeWrite(response, ": nodividin stream connected\n\n");
	}

	/**
	 * The server's error event: a blank line first (it closes an event that may have been cut in the middle),
	 * the error with its details, then `[DONE]`.
	 */
	private endWithStreamError(response: http.ServerResponse, code: string, message?: string, extra?: Record<string, unknown>): void {
		this.streamedErrors.push(code);
		const payload = { error: { code, message: message ?? code, type: "server_error", ...(extra ?? {}) } };
		safeWrite(response, `\n\ndata: ${JSON.stringify(payload)}\n\ndata: [DONE]\n\n`);
		safeEnd(response);
	}

	private async streamChat(response: http.ServerResponse, step: StreamStep): Promise<void> {
		this.openStream(response);

		const comments = step.comments ?? 0;
		const commentDelayMs = step.commentDelayMs ?? 0;
		for (let index = 0; index < comments; index += 1) {
			if (index > 0 && commentDelayMs > 0) {
				await delay(commentDelayMs);
				if (response.destroyed) {
					return;
				}
			}
			if (!safeWrite(response, ": nodividin keepalive\n\n")) {
				return;
			}
		}

		// llama-server opens its answer with the assistant role and no content.
		if (!safeWrite(response, `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: null } }] })}\n\n`)) {
			return;
		}

		if (typeof step.reasoning === "string") {
			const chunk = { choices: [{ index: 0, delta: { reasoning_content: step.reasoning } }] };
			if (!safeWrite(response, `data: ${JSON.stringify(chunk)}\n\n`)) {
				return;
			}
		}

		if (step.streamError) {
			if (step.text) {
				safeWrite(response, `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: step.text } }] })}\n\n`);
			}
			if (step.partial !== undefined) {
				safeWrite(response, step.partial);
			}
			this.endWithStreamError(response, step.streamError.code, step.streamError.message, step.streamError.extra);
			return;
		}

		const text = step.text ?? DEFAULT_STREAM_TEXT;
		if (text.length > 0) {
			const chunk = { choices: [{ index: 0, delta: { content: text } }] };
			if (!safeWrite(response, `data: ${JSON.stringify(chunk)}\n\n`)) {
				return;
			}
		}

		if (step.toolCall) {
			const toolCall = step.toolCall;
			const chunk = {
				choices: [{
					index: 0,
					delta: {
						tool_calls: [{
							index: 0,
							id: "call_1",
							type: "function",
							function: { name: toolCall.name, arguments: toolCall.arguments },
						}],
					},
				}],
			};
			if (!safeWrite(response, `data: ${JSON.stringify(chunk)}\n\n`)) {
				return;
			}
		}

		const finalChunk = {
			choices: [{ index: 0, delta: {}, finish_reason: step.toolCall ? "tool_calls" : "stop" }],
			usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
		};
		if (!safeWrite(response, `data: ${JSON.stringify(finalChunk)}\n\n`)) {
			return;
		}
		safeWrite(response, "data: [DONE]\n\n");
		safeEnd(response);
	}
}

export async function startFakeNodividin(options?: { tokens?: string[] }): Promise<FakeNodividin> {
	const fake = new FakeNodividinServer(new Set(options?.tokens ?? []));
	await fake.listen();
	return fake;
}
