/**
 * Pure client for the shared nodividin model API (https://api.nodividin.ee/v1).
 *
 * The server owns a small pool of GPUs and runs one model at a time: a model has to be
 * started and later stopped, its chat endpoint always streams, and waiting requests are
 * answered with 503/429 and Retry-After. No VS Code imports live here so the chat provider,
 * Quick Access and tests can all drive it with plain Node APIs.
 */

export const NODIVIDIN_API_URL = "https://api.nodividin.ee/v1";
export const NODIVIDIN_ACCESS_PAGE = "https://nodividin.ee/api";
export const NODIVIDIN_SOURCE_KEY = "nodividin";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_SERVER_MESSAGE_CHARS = 300;
const STARTING_WAIT_DEFAULT_MS = 5_000;
const STARTING_WAIT_MIN_MS = 2_000;
const STARTING_WAIT_MAX_MS = 30_000;
const MAX_STARTING_WAIT_MS = 15 * 60_000;
const QUEUE_WAIT_DEFAULT_MS = 5_000;
const QUEUE_WAIT_MIN_MS = 1_000;
const QUEUE_WAIT_MAX_MS = 60_000;
const MAX_QUEUE_RETRIES = 5;

/**
 * SUBHARNESS_NODIVIDIN_API (a development server) wins when it is an https URL, or an http URL on this
 * machine: the sign-in token goes with every request, so it never travels unencrypted. Trailing slashes trimmed.
 */
export function nodividinApiUrl(env: NodeJS.ProcessEnv = process.env): string {
	const raw = env.SUBHARNESS_NODIVIDIN_API?.trim();
	if (!raw) {
		return NODIVIDIN_API_URL;
	}
	try {
		const url = new URL(raw);
		const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
		if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
			return NODIVIDIN_API_URL;
		}
	} catch {
		return NODIVIDIN_API_URL;
	}
	return raw.replace(/\/+$/, "");
}

export type NodividinRuntimeState = "off" | "starting" | "ready" | "stopping" | "failed";

export interface NodividinRuntime {
	state: NodividinRuntimeState;
	stage?: string;
	model?: { id: string; name: string; variant?: string };
	context?: number;
	startedBy?: { name?: string; you: boolean; console: boolean };
	startedAt?: string;
	readyAt?: string;
	queue: { active: number; waiting: number };
	idle?: { timeoutMinutes?: number; stopsAt?: string };
	launch: { allowed: boolean; reason?: string };
	canStop: boolean;
	errorCode?: string;
}

export interface NodividinCatalogContext {
	size: number;
	tokensPerSecond?: number;
	available: boolean;
	reason?: string;
}

export interface NodividinCatalogModel {
	id: string;
	name: string;
	variant?: string;
	description?: string;
	contexts: NodividinCatalogContext[];
}

export interface NodividinRunningModel {
	id: string;
	contextLength?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function positiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonNegativeCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** The server answered 200 but the body did not have the shape the API promises. */
export class NodividinProtocolError extends Error {
	constructor(message = "nodividin returned an invalid response.") {
		super(message);
		this.name = "NodividinProtocolError";
	}
}

const RUNTIME_STATES: readonly NodividinRuntimeState[] = ["off", "starting", "ready", "stopping", "failed"];

export function parseRuntime(body: unknown): NodividinRuntime {
	if (!isRecord(body)) {
		throw new NodividinProtocolError("nodividin returned a runtime state that is not an object.");
	}
	const state = body.state;
	if (typeof state !== "string" || !(RUNTIME_STATES as readonly string[]).includes(state)) {
		throw new NodividinProtocolError(`nodividin returned an unknown runtime state: ${String(state)}.`);
	}
	const queueRaw = isRecord(body.queue) ? body.queue : undefined;
	const launchRaw = isRecord(body.launch) ? body.launch : undefined;
	const launchReason = nonEmptyString(launchRaw?.reason);
	const runtime: NodividinRuntime = {
		state: state as NodividinRuntimeState,
		queue: {
			active: nonNegativeCount(queueRaw?.active),
			waiting: nonNegativeCount(queueRaw?.waiting),
		},
		launch: {
			allowed: launchRaw?.allowed === true,
			...(launchReason ? { reason: launchReason } : {}),
		},
		canStop: body.canStop === true,
	};

	const stage = nonEmptyString(body.stage);
	if (stage) {
		runtime.stage = stage;
	}
	const modelRaw = isRecord(body.model) ? body.model : undefined;
	const modelId = nonEmptyString(modelRaw?.id);
	if (modelId) {
		const variant = nonEmptyString(modelRaw?.variant);
		runtime.model = {
			id: modelId,
			name: nonEmptyString(modelRaw?.name) ?? modelId,
			...(variant ? { variant } : {}),
		};
	}
	const context = positiveNumber(body.context);
	if (context !== undefined) {
		runtime.context = context;
	}
	const startedByRaw = isRecord(body.startedBy) ? body.startedBy : undefined;
	if (startedByRaw) {
		const name = nonEmptyString(startedByRaw.name);
		runtime.startedBy = {
			...(name ? { name } : {}),
			you: startedByRaw.you === true,
			console: startedByRaw.console === true,
		};
	}
	const startedAt = nonEmptyString(body.startedAt);
	if (startedAt) {
		runtime.startedAt = startedAt;
	}
	const readyAt = nonEmptyString(body.readyAt);
	if (readyAt) {
		runtime.readyAt = readyAt;
	}
	const idleRaw = isRecord(body.idle) ? body.idle : undefined;
	if (idleRaw) {
		const timeoutMinutes = positiveNumber(idleRaw.timeoutMinutes);
		const stopsAt = nonEmptyString(idleRaw.stopsAt);
		if (timeoutMinutes !== undefined || stopsAt) {
			runtime.idle = {
				...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
				...(stopsAt ? { stopsAt } : {}),
			};
		}
	}
	const errorCode = nonEmptyString(body.errorCode);
	if (errorCode) {
		runtime.errorCode = errorCode;
	}
	return runtime;
}

export function parseCatalog(body: unknown): NodividinCatalogModel[] {
	const modelsRaw = isRecord(body) && Array.isArray(body.models) ? body.models : [];
	const models: NodividinCatalogModel[] = [];
	for (const entry of modelsRaw) {
		if (!isRecord(entry)) {
			continue;
		}
		const id = nonEmptyString(entry.id);
		if (!id) {
			continue;
		}
		const contextsRaw = Array.isArray(entry.contexts) ? entry.contexts : [];
		const contexts: NodividinCatalogContext[] = [];
		for (const contextRaw of contextsRaw) {
			if (!isRecord(contextRaw)) {
				continue;
			}
			const size = contextRaw.size;
			if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) {
				continue;
			}
			const tokensPerSecond = positiveNumber(contextRaw.tokensPerSecond);
			const reason = nonEmptyString(contextRaw.reason);
			contexts.push({
				size,
				...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
				available: contextRaw.available === true,
				...(reason ? { reason } : {}),
			});
		}
		contexts.sort((a, b) => a.size - b.size);
		const variant = nonEmptyString(entry.variant);
		const description = nonEmptyString(entry.description);
		models.push({
			id,
			name: nonEmptyString(entry.name) ?? id,
			...(variant ? { variant } : {}),
			...(description ? { description } : {}),
			contexts,
		});
	}
	return models;
}

export function parseRunningModels(body: unknown): NodividinRunningModel[] {
	const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
	const models: NodividinRunningModel[] = [];
	for (const entry of data) {
		if (!isRecord(entry)) {
			continue;
		}
		const id = nonEmptyString(entry.id);
		if (!id) {
			continue;
		}
		const contextLength = positiveNumber(entry.context_length);
		models.push({
			id,
			...(contextLength !== undefined ? { contextLength } : {}),
		});
	}
	return models;
}

export class NodividinApiError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly retryAfterMs?: number,
		readonly promptTokens?: number,
		readonly contextLength?: number,
		readonly serverMessage?: string,
	) {
		super(message);
		this.name = "NodividinApiError";
	}
}

interface ErrorDetails {
	code?: string;
	serverMessage?: string;
	promptTokens?: number;
	contextLength?: number;
}

function readErrorDetails(body: unknown): ErrorDetails {
	if (!isRecord(body)) {
		return {};
	}
	const raw = body.error;
	let record: Record<string, unknown> | undefined;
	let text: string | undefined;
	if (isRecord(raw)) {
		record = raw;
	} else if (typeof raw === "string") {
		text = raw;
	} else {
		return {};
	}
	const code = record ? nonEmptyString(record.code) : undefined;
	const messageRaw = record ? record.message : text;
	const serverMessage = typeof messageRaw === "string" && messageRaw.trim()
		? messageRaw.trim().slice(0, MAX_SERVER_MESSAGE_CHARS)
		: undefined;
	const promptTokens = record ? nonNegativeNumber(record.prompt_tokens) : undefined;
	const contextLength = record ? positiveNumber(record.context_length) : undefined;
	return { code, serverMessage, promptTokens, contextLength };
}

/** Error from a non-OK response; code falls back to `HTTP_<status>` when the body has none. */
export function parseApiError(status: number, text: string, retryAfter: string | null): NodividinApiError {
	let body: unknown;
	try {
		body = JSON.parse(text) as unknown;
	} catch {
		body = undefined;
	}
	const details = readErrorDetails(body);
	const code = details.code ?? `HTTP_${status}`;
	const message = nodividinErrorMessage({
		code,
		serverMessage: details.serverMessage,
		promptTokens: details.promptTokens,
		contextLength: details.contextLength,
	});
	return new NodividinApiError(
		status,
		code,
		message,
		parseRetryAfter(retryAfter),
		details.promptTokens,
		details.contextLength,
		details.serverMessage,
	);
}

const STREAMED_503_CODES: ReadonlySet<string> = new Set([
	"MODEL_STOPPING",
	"MODEL_STOPPED",
	"MODEL_NOT_RUNNING",
	"MODEL_STARTING",
]);

/** An in-stream `data: {"error":{…}}` payload (HTTP 200), or undefined when the payload is not an error. status is 200, except the codes MODEL_STOPPING/MODEL_STOPPED/MODEL_NOT_RUNNING/MODEL_STARTING get 503. */
export function streamedApiError(payload: unknown): NodividinApiError | undefined {
	if (!isRecord(payload)) {
		return undefined;
	}
	const raw = payload.error;
	if (raw === undefined || raw === null) {
		return undefined;
	}
	if (!isRecord(raw) && typeof raw !== "string") {
		return undefined;
	}
	const details = readErrorDetails(payload);
	const code = details.code ?? "HTTP_200";
	const status = STREAMED_503_CODES.has(code) ? 503 : 200;
	const message = nodividinErrorMessage({
		code,
		serverMessage: details.serverMessage,
		promptTokens: details.promptTokens,
		contextLength: details.contextLength,
	});
	return new NodividinApiError(
		status,
		code,
		message,
		undefined,
		details.promptTokens,
		details.contextLength,
		details.serverMessage,
	);
}

/** Retry-After as seconds or HTTP date → ms; undefined when absent or invalid. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
	if (value === null) {
		return undefined;
	}
	const trimmed = value.trim();
	if (!trimmed) {
		return undefined;
	}
	if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
		const seconds = Number(trimmed);
		return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
	}
	const date = Date.parse(trimmed);
	if (!Number.isFinite(date)) {
		return undefined;
	}
	return Math.max(0, date - now);
}

export type NodividinErrorAction = "start" | "wait" | "backoff" | "refresh-models" | "compact" | "sign-in" | "request-access" | "none";

export function nodividinErrorAction(code: string): NodividinErrorAction {
	switch (code) {
		case "MODEL_NOT_RUNNING":
		case "MODEL_STOPPING":
		case "MODEL_STOPPED":
			return "start";
		case "MODEL_STARTING":
			return "wait";
		case "QUEUE_FULL":
		case "TOO_MANY_REQUESTS":
			return "backoff";
		case "OTHER_MODEL_RUNNING":
		case "ALREADY_RUNNING":
		case "MODEL_NOT_FOUND":
		case "MODEL_UNAVAILABLE":
			return "refresh-models";
		case "CONTEXT_LENGTH_EXCEEDED":
			return "compact";
		case "INVALID_API_KEY":
			return "sign-in";
		case "ACCESS_DENIED":
			return "request-access";
		default:
			return "none";
	}
}

/** User-facing English text; never contains a token. */
export function nodividinErrorMessage(error: { code: string; serverMessage?: string; promptTokens?: number; contextLength?: number }): string {
	switch (error.code) {
		case "MODEL_NOT_RUNNING":
			return "No nodividin model is running. Start one with Start a nodividin model in the model picker, or in Quick Access → Providers → nodividin.";
		case "MODEL_STARTING":
			return "The nodividin model is still starting.";
		case "MODEL_STOPPING":
		case "MODEL_STOPPED":
			return "The nodividin model was stopped. Start one with Start a nodividin model in the model picker, or in Quick Access → Providers → nodividin.";
		case "OTHER_MODEL_RUNNING":
			return "Another nodividin model is running now. Pick it in the model picker to continue this chat with it.";
		// Fixed texts for the codes that arrive inside the stream: a server message must not read like a dropped
		// connection, which a subagent would send again.
		case "MODEL_NOT_FOUND":
			return "This nodividin model is not running. Pick the running model in the model picker.";
		case "MODEL_UNAVAILABLE":
			return "The nodividin model is not answering right now. Try again in a moment; Quick Access → Providers → nodividin shows its state.";
		case "UPSTREAM_UNAVAILABLE":
			return "nodividin cannot reach its model server right now. Try again in a moment.";
		case "REQUEST_CANCELLED":
			return "nodividin cancelled this request.";
		case "CONTEXT_LENGTH_EXCEEDED": {
			const promptTokens = error.promptTokens;
			const contextLength = error.contextLength;
			if (
				typeof promptTokens === "number" && Number.isFinite(promptTokens) &&
				typeof contextLength === "number" && Number.isFinite(contextLength) && contextLength > 0
			) {
				return `The prompt has ${promptTokens} tokens, more than the ${formatContextSize(contextLength)} context of the running nodividin model.`;
			}
			return "The prompt is longer than the context of the running nodividin model.";
		}
		case "QUEUE_FULL":
		case "TOO_MANY_REQUESTS":
			return "nodividin is busy with your other requests. Try again in a moment.";
		case "ALREADY_RUNNING":
			return "Somebody else started a nodividin model first; it is running now.";
		case "GPU_BUSY":
		case "LAUNCHES_DISABLED":
			return "The owner is using the GPUs, so nodividin models cannot be started right now.";
		case "NOT_RUN_OWNER":
			return "Only the person who started the nodividin model can stop it.";
		case "ACCESS_DENIED":
			return `Your nodividin account has no API access. Request it at ${NODIVIDIN_ACCESS_PAGE}.`;
		case "INVALID_API_KEY":
			return "Your nodividin sign-in has expired. Sign in again in Quick Access → Providers → nodividin.";
		default: {
			const serverMessage = error.serverMessage?.trim();
			return serverMessage ? `nodividin: ${serverMessage}` : `nodividin request failed (${error.code}).`;
		}
	}
}

/** 131072 → "128K", 262144 → "256K", 486400 → "475K", 1048576 → "1M"; otherwise Math.round(tokens / 1024) + "K". */
export function formatContextSize(tokens: number): string {
	if (tokens === 1048576) {
		return "1M";
	}
	return `${Math.round(tokens / 1024)}K`;
}

/** Short text for launch.reason: no_permission "Your account cannot start models", already_running "A model is already running", launches_disabled and gpu_busy "The owner is using the GPUs", not_configured "Starting models is not set up on the server", unavailable "The model server is unavailable right now", other/undefined "Starting is not possible right now". */
export function launchReasonText(reason: string | undefined): string {
	switch (reason) {
		case "no_permission":
			return "Your account cannot start models";
		case "already_running":
			return "A model is already running";
		case "launches_disabled":
		case "gpu_busy":
			return "The owner is using the GPUs";
		case "not_configured":
			return "Starting models is not set up on the server";
		case "unavailable":
			return "The model server is unavailable right now";
		default:
			return "Starting is not possible right now";
	}
}

/** Text for an unavailable context reason: model_limit "beyond this model's limit", not_tested "not tested yet", not_installed "not installed", disabled "turned off", other "unavailable". */
export function contextReasonText(reason: string | undefined): string {
	switch (reason) {
		case "model_limit":
			return "beyond this model's limit";
		case "not_tested":
			return "not tested yet";
		case "not_installed":
			return "not installed";
		case "disabled":
			return "turned off";
		default:
			return "unavailable";
	}
}

/** Start stage text: planning "planning", loading "loading the model", warming "warming up", other/undefined "starting". */
export function stageText(stage: string | undefined): string {
	switch (stage) {
		case "planning":
			return "planning";
		case "loading":
			return "loading the model";
		case "warming":
			return "warming up";
		default:
			return "starting";
	}
}

/**
 * One status line and a multi-line detail for Quick Access and tooltips.
 */
export function describeRuntime(runtime: NodividinRuntime, now: number = Date.now()): { summary: string; detail: string } {
	const queue = runtime.queue ?? { active: 0, waiting: 0 };
	const modelName = runtime.model?.name;
	let summary: string;
	switch (runtime.state) {
		case "off": {
			summary = "No model running";
			if (runtime.launch?.allowed === false) {
				summary += ` · ${launchReasonText(runtime.launch.reason)}`;
			}
			break;
		}
		case "starting":
			summary = `Starting ${modelName ?? "a model"} · ${stageText(runtime.stage)}`;
			break;
		case "ready": {
			const parts = [modelName ?? "a model"];
			if (typeof runtime.context === "number" && Number.isFinite(runtime.context) && runtime.context > 0) {
				parts.push(formatContextSize(runtime.context));
			}
			parts.push(queue.active + queue.waiting <= 0 ? "idle" : `${queue.active} running, ${queue.waiting} waiting`);
			const stopsAt = runtime.idle?.stopsAt ? Date.parse(runtime.idle.stopsAt) : Number.NaN;
			if (Number.isFinite(stopsAt) && stopsAt > now) {
				parts.push(`stops in ${Math.ceil((stopsAt - now) / 60_000)} min`);
			}
			summary = parts.join(" · ");
			break;
		}
		case "stopping":
			summary = `Stopping ${modelName ?? "a model"}`;
			break;
		case "failed":
			summary = `Start failed${runtime.errorCode ? ` (${runtime.errorCode})` : ""}`;
			break;
	}

	const lines: string[] = [];
	if (runtime.model?.name) {
		lines.push(runtime.model.variant ? `${runtime.model.name} (${runtime.model.variant})` : runtime.model.name);
	}
	if (typeof runtime.context === "number" && Number.isFinite(runtime.context) && runtime.context > 0) {
		lines.push(`Context: ${formatContextSize(runtime.context)}`);
	}
	if (runtime.startedBy) {
		if (runtime.startedBy.you) {
			lines.push("Started by you");
		} else if (runtime.startedBy.console) {
			lines.push("Started from the console");
		} else if (runtime.startedBy.name) {
			lines.push(`Started by ${runtime.startedBy.name}`);
		}
	}
	lines.push(`Queue: ${queue.active} running, ${queue.waiting} waiting`);
	const timeoutMinutes = runtime.idle?.timeoutMinutes;
	if (typeof timeoutMinutes === "number" && Number.isFinite(timeoutMinutes)) {
		lines.push(`Stops after ${timeoutMinutes} min without requests`);
	}
	if ((runtime.state === "off" || runtime.state === "failed") && runtime.launch?.allowed === false) {
		lines.push(`Starting: ${launchReasonText(runtime.launch.reason)}`);
	}
	return { summary, detail: lines.join("\n") };
}

export interface NodividinClientDeps {
	baseUrl(): string;
	/** The current access token; undefined when signed out. */
	token(): Promise<string | undefined>;
	/** A new token after the server rejected the current one; undefined when the sign-in is gone. */
	refreshToken(): Promise<string | undefined>;
	fetch?: typeof fetch;
	/** Per HTTP request until the response headers arrive; default 15000. */
	timeoutMs?: number;
	userAgent?: string;
	/** Tests replace the wait between attempts. */
	sleep?(ms: number, signal?: AbortSignal): Promise<void>;
}

/** name "NodividinSignedOutError"; message "Sign in to nodividin to use its models." */
export class NodividinSignedOutError extends Error {
	constructor(message = "Sign in to nodividin to use its models.") {
		super(message);
		this.name = "NodividinSignedOutError";
	}
}

export interface NodividinChatWait {
	code: "MODEL_STARTING" | "QUEUE_FULL" | "TOO_MANY_REQUESTS";
	delayMs: number;
	attempt: number;
}

interface FetchedResponse {
	response: Response;
	detach(): void;
}

function abortError(): Error {
	const error = new Error("The operation was aborted.");
	error.name = "AbortError";
	return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) {
		throw abortError();
	}
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), max);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(abortError());
	}
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(abortError());
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Bytes of a chat stream read before its first answer chunk; past this the stream is handed on as it is. */
const STREAM_PEEK_LIMIT = 256 * 1024;

type ChatStreamStart =
	| { kind: "answer"; response: Response }
	| { kind: "error"; error: NodividinApiError; body: string };

/** A chunk that shows nothing yet: the assistant role or empty content, with no reasoning, tool call or finish. */
function isBlankChunk(chunk: Record<string, unknown>): boolean {
	if (!Array.isArray(chunk.choices) || chunk.choices.length === 0) {
		return false;
	}
	return chunk.choices.every(choice => {
		if (!isRecord(choice) || (choice.finish_reason !== undefined && choice.finish_reason !== null)) {
			return false;
		}
		const delta = isRecord(choice.delta) ? choice.delta : {};
		return Object.entries(delta).every(([key, value]) =>
			key === "role" || value === null || value === "" || (Array.isArray(value) && value.length === 0));
	});
}

/** One SSE line before the first answer chunk: skipped, the answer's start, or an error event. */
function readStreamStartLine(raw: string): "answer" | { error: NodividinApiError; body: string } | undefined {
	const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
	// Comments (`: nodividin keepalive`), blank lines and other fields.
	if (!line.startsWith("data:")) {
		return undefined;
	}
	const data = line.slice(5).trim();
	if (!data) {
		return undefined;
	}
	if (data === "[DONE]") {
		return "answer";
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(data) as unknown;
	} catch {
		// An event cut off in the middle; the server closes it with a blank line and sends its error next.
		return undefined;
	}
	if (!isRecord(parsed)) {
		return undefined;
	}
	const error = streamedApiError(parsed);
	if (error) {
		return { error, body: data };
	}
	return isBlankChunk(parsed) ? undefined : "answer";
}

/** The read chunks first, then the rest of the stream. */
function replayStream(chunks: Uint8Array[], reader: ReadableStreamDefaultReader<Uint8Array> | undefined): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			const next = chunks.shift();
			if (next) {
				controller.enqueue(next);
				return;
			}
			if (!reader) {
				controller.close();
				return;
			}
			try {
				const { done, value } = await reader.read();
				if (done) {
					controller.close();
				} else {
					controller.enqueue(value);
				}
			} catch (error) {
				controller.error(error);
			}
		},
		cancel(reason) {
			return reader?.cancel(reason);
		},
	});
}

/**
 * Reads an open chat stream up to its first answer chunk. nodividin opens the stream (HTTP 200) before the
 * request reaches the model, so the queue's comments come first, and a refusal found later
 * (`CONTEXT_LENGTH_EXCEEDED`, a model that stopped or is starting) arrives as an error event before any token.
 * Once an answer chunk arrived, the stream is handed on unchanged and a later error ends the answer.
 */
async function openChatStream(response: Response): Promise<ChatStreamStart> {
	const body = response.body;
	if (!body) {
		return { kind: "answer", response };
	}
	const reader = body.getReader();
	const decoder = new TextDecoder();
	const chunks: Uint8Array[] = [];
	let size = 0;
	let pending = "";
	const handOn = (rest: ReadableStreamDefaultReader<Uint8Array> | undefined): ChatStreamStart => ({
		kind: "answer",
		response: new Response(replayStream(chunks, rest), { status: response.status, statusText: response.statusText, headers: response.headers }),
	});
	const refuse = async (verdict: { error: NodividinApiError; body: string }): Promise<ChatStreamStart> => {
		await reader.cancel().catch(() => undefined);
		return { kind: "error", ...verdict };
	};
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			const verdict = readStreamStartLine(pending + decoder.decode());
			return verdict && verdict !== "answer" ? refuse(verdict) : handOn(undefined);
		}
		chunks.push(value);
		size += value.byteLength;
		pending += decoder.decode(value, { stream: true });
		const lines = pending.split("\n");
		pending = lines.pop() ?? "";
		for (const line of lines) {
			const verdict = readStreamStartLine(line);
			if (verdict === "answer") {
				return handOn(reader);
			}
			if (verdict) {
				return refuse(verdict);
			}
		}
		if (size > STREAM_PEEK_LIMIT) {
			return handOn(reader);
		}
	}
}

export class NodividinClient {
	constructor(private readonly deps: NodividinClientDeps) {}

	models(signal?: AbortSignal): Promise<NodividinRunningModel[]> {
		return this.requestJson("GET", "/models", undefined, parseRunningModels, signal);
	}

	runtime(signal?: AbortSignal): Promise<NodividinRuntime> {
		return this.requestJson("GET", "/runtime", undefined, parseRuntime, signal);
	}

	catalog(signal?: AbortSignal): Promise<NodividinCatalogModel[]> {
		return this.requestJson("GET", "/runtime/catalog", undefined, parseCatalog, signal);
	}

	start(model: string, context: number): Promise<NodividinRuntime> {
		return this.requestJson("POST", "/runtime/start", { model, context }, parseRuntime);
	}

	stop(): Promise<NodividinRuntime> {
		return this.requestJson("POST", "/runtime/stop", {}, parseRuntime);
	}

	async postChatCompletion(
		headers: Record<string, string>,
		body: unknown,
		options: {
			signal?: AbortSignal;
			onWait?(wait: NodividinChatWait): void;
			maxStartingWaitMs?: number;
			maxQueueRetries?: number;
		} = {},
	): Promise<Response> {
		const signal = options.signal;
		const maxStartingWaitMs = options.maxStartingWaitMs ?? MAX_STARTING_WAIT_MS;
		const maxQueueRetries = options.maxQueueRetries ?? MAX_QUEUE_RETRIES;
		throwIfAborted(signal);
		let token = await this.currentToken();
		const requestHeaders = this.chatHeaders(headers, token);
		const payload = JSON.stringify(body);
		const url = `${this.baseUrl()}/chat/completions`;
		let refreshed = false;
		let startingWaitedMs = 0;
		let startingAttempts = 0;
		let queueWaits = 0;

		for (;;) {
			throwIfAborted(signal);
			requestHeaders["Authorization"] = `Bearer ${token}`;
			const init: Omit<RequestInit, "signal"> = { method: "POST", headers: requestHeaders };
			if (payload !== undefined) {
				init.body = payload;
			}
			const attempt = await this.fetchOnce(url, init, signal);
			const { response } = attempt;
			let error: NodividinApiError;
			let errorBody: string;
			if (response.ok) {
				let start: ChatStreamStart;
				try {
					start = await openChatStream(response);
				} catch (failure) {
					attempt.detach();
					if (signal?.aborted) {
						throw abortError();
					}
					throw failure;
				}
				if (start.kind === "answer") {
					// Leave the caller's abort wired to the response stream; its body is not ours to read.
					return start.response;
				}
				attempt.detach();
				// Refused before the first token: handled like the same code sent as an HTTP status.
				error = start.error;
				errorBody = start.body;
			} else {
				try {
					errorBody = await response.text();
				} finally {
					attempt.detach();
				}
				error = parseApiError(response.status, errorBody, response.headers.get("retry-after"));
			}
			if (error.code === "CONTEXT_LENGTH_EXCEEDED") {
				// The caller compacts the prompt and sends it again. With `stream: true` the server reports this
				// inside the stream, so it is handed on as the 400 response the caller knows.
				return new Response(errorBody, {
					status: 400,
					statusText: "Bad Request",
					headers: { "Content-Type": "application/json" },
				});
			}
			if (error.code === "INVALID_API_KEY" && !refreshed) {
				refreshed = true;
				const next = await this.deps.refreshToken();
				if (!next) {
					throw error;
				}
				token = next;
				continue;
			}
			// The same waits whether the state was known when the request arrived (HTTP 503/429 with Retry-After)
			// or changed while it waited in the queue (an error event before the first token, default wait).
			if (error.code === "MODEL_STARTING") {
				const delayMs = clamp(error.retryAfterMs ?? STARTING_WAIT_DEFAULT_MS, STARTING_WAIT_MIN_MS, STARTING_WAIT_MAX_MS);
				if (startingWaitedMs + delayMs > maxStartingWaitMs) {
					throw error;
				}
				startingWaitedMs += delayMs;
				startingAttempts += 1;
				options.onWait?.({ code: "MODEL_STARTING", delayMs, attempt: startingAttempts });
				await this.wait(delayMs, signal);
				continue;
			}
			if (error.code === "QUEUE_FULL" || error.code === "TOO_MANY_REQUESTS") {
				const delayMs = clamp(error.retryAfterMs ?? QUEUE_WAIT_DEFAULT_MS, QUEUE_WAIT_MIN_MS, QUEUE_WAIT_MAX_MS);
				if (queueWaits >= maxQueueRetries) {
					throw error;
				}
				queueWaits += 1;
				options.onWait?.({ code: error.code, delayMs, attempt: queueWaits });
				await this.wait(delayMs, signal);
				continue;
			}
			throw error;
		}
	}

	private baseUrl(): string {
		return this.deps.baseUrl().trim().replace(/\/+$/, "");
	}

	private async currentToken(): Promise<string> {
		const token = await this.deps.token();
		if (!token) {
			throw new NodividinSignedOutError();
		}
		return token;
	}

	private sharedHeaders(token: string, hasBody: boolean): Record<string, string> {
		const headers: Record<string, string> = {
			Accept: "application/json",
			Authorization: `Bearer ${token}`,
		};
		if (this.deps.userAgent) {
			headers["User-Agent"] = this.deps.userAgent;
		}
		if (hasBody) {
			headers["Content-Type"] = "application/json";
		}
		return headers;
	}

	private chatHeaders(input: Record<string, string>, token: string): Record<string, string> {
		const headers: Record<string, string> = {};
		let hasContentType = false;
		let hasUserAgent = false;
		for (const [key, value] of Object.entries(input)) {
			const lower = key.toLowerCase();
			// The caller's Authorization is always replaced by the current token.
			if (lower === "authorization") {
				continue;
			}
			if (lower === "content-type") {
				hasContentType = true;
			}
			if (lower === "user-agent") {
				hasUserAgent = true;
			}
			headers[key] = value;
		}
		if (!hasContentType) {
			headers["Content-Type"] = "application/json";
		}
		if (!hasUserAgent && this.deps.userAgent) {
			headers["User-Agent"] = this.deps.userAgent;
		}
		headers["Authorization"] = `Bearer ${token}`;
		return headers;
	}

	private async requestJson<T>(
		method: "GET" | "POST",
		path: string,
		body: unknown,
		parse: (value: unknown) => T,
		signal?: AbortSignal,
	): Promise<T> {
		throwIfAborted(signal);
		let token = await this.currentToken();
		let refreshed = false;
		const url = `${this.baseUrl()}${path}`;
		for (;;) {
			throwIfAborted(signal);
			const init: Omit<RequestInit, "signal"> = {
				method,
				headers: this.sharedHeaders(token, body !== undefined),
			};
			if (body !== undefined) {
				init.body = JSON.stringify(body);
			}
			const attempt = await this.fetchOnce(url, init, signal);
			try {
				const { response } = attempt;
				if (!response.ok) {
					const text = await response.text();
					const error = parseApiError(response.status, text, response.headers.get("retry-after"));
					if (response.status === 401 && error.code === "INVALID_API_KEY" && !refreshed) {
						refreshed = true;
						const next = await this.deps.refreshToken();
						if (!next) {
							throw error;
						}
						token = next;
						continue;
					}
					throw error;
				}
				const text = await response.text();
				return parse(this.parseJson(text));
			} finally {
				attempt.detach();
			}
		}
	}

	private parseJson(text: string): unknown {
		try {
			return JSON.parse(text) as unknown;
		} catch {
			throw new NodividinProtocolError("nodividin returned invalid JSON.");
		}
	}

	private async fetchOnce(url: string, init: Omit<RequestInit, "signal">, signal?: AbortSignal): Promise<FetchedResponse> {
		throwIfAborted(signal);
		const controller = new AbortController();
		const timeoutMs = this.deps.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		let timeoutError: Error | undefined;
		const onAbort = () => {
			controller.abort(abortError());
		};
		if (signal) {
			signal.addEventListener("abort", onAbort, { once: true });
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
			timer = setTimeout(() => {
				timeoutError = new Error(`nodividin request timed out after ${timeoutMs} ms`);
				timeoutError.name = "TimeoutError";
				controller.abort(timeoutError);
			}, timeoutMs);
		}
		const clearTimer = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
		};
		const detach = () => {
			clearTimer();
			if (signal) {
				signal.removeEventListener("abort", onAbort);
			}
		};
		try {
			const doFetch: typeof fetch = this.deps.fetch ?? ((input, requestInit) => globalThis.fetch(input, requestInit));
			const response = await doFetch(url, { ...init, signal: controller.signal });
			// The timeout only covers waiting for the response headers; the body may stream for minutes.
			clearTimer();
			return { response, detach };
		} catch (error) {
			clearTimer();
			if (signal) {
				signal.removeEventListener("abort", onAbort);
			}
			if (signal?.aborted) {
				throw abortError();
			}
			if (timeoutError) {
				throw timeoutError;
			}
			throw error;
		}
	}

	private async wait(ms: number, signal?: AbortSignal): Promise<void> {
		throwIfAborted(signal);
		const sleep = this.deps.sleep;
		if (!sleep) {
			await defaultSleep(ms, signal);
			return;
		}
		if (!signal) {
			await sleep.call(this.deps, ms);
			return;
		}
		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const onAbort = () => {
				if (settled) {
					return;
				}
				settled = true;
				reject(abortError());
			};
			signal.addEventListener("abort", onAbort, { once: true });
			Promise.resolve(sleep.call(this.deps, ms, signal)).then(
				() => {
					if (settled) {
						return;
					}
					settled = true;
					signal.removeEventListener("abort", onAbort);
					resolve();
				},
				(error: unknown) => {
					if (settled) {
						return;
					}
					settled = true;
					signal.removeEventListener("abort", onAbort);
					reject(error instanceof Error ? error : new Error(String(error)));
				},
			);
		});
	}
}
