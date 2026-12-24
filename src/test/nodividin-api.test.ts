import * as assert from "node:assert";
import {
	contextReasonText,
	describeRuntime,
	formatContextSize,
	launchReasonText,
	NODIVIDIN_ACCESS_PAGE,
	NODIVIDIN_API_URL,
	NODIVIDIN_SOURCE_KEY,
	NodividinApiError,
	NodividinClient,
	type NodividinChatWait,
	type NodividinClientDeps,
	NodividinProtocolError,
	type NodividinRuntime,
	NodividinSignedOutError,
	nodividinApiUrl,
	nodividinErrorAction,
	nodividinErrorMessage,
	parseApiError,
	parseCatalog,
	parseRetryAfter,
	parseRunningModels,
	parseRuntime,
	stageText,
	streamedApiError,
} from "../nodividin/api";
import { startFakeNodividin, type FakeNodividin } from "./nodividin-fake-server";

const LIVE_OFF_BODY = {
	state: "off",
	queue: { active: 0, waiting: 0 },
	idle: { timeoutMinutes: 60 },
	launch: { allowed: false, reason: "launches_disabled" },
	canStop: false,
};

const LIVE_CATALOG_BODY = {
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

async function withFake(run: (fake: FakeNodividin) => Promise<void>, tokens: string[] = ["token-a"]): Promise<void> {
	const fake = await startFakeNodividin({ tokens });
	try {
		await run(fake);
	} finally {
		await fake.close();
	}
}

function recordingClient(
	fake: FakeNodividin,
	delays: number[] = [],
	options: {
		token?: () => Promise<string | undefined>;
		refreshToken?: () => Promise<string | undefined>;
	} = {},
): NodividinClient {
	const deps: NodividinClientDeps = {
		baseUrl: () => fake.url,
		token: options.token ?? (async () => "token-a"),
		refreshToken: options.refreshToken ?? (async () => undefined),
		userAgent: "SubHarness test",
		sleep: async (ms: number) => {
			delays.push(ms);
		},
	};
	return new NodividinClient(deps);
}

async function rejectsApiError(promise: Promise<unknown>, status: number, code: string): Promise<NodividinApiError> {
	try {
		await promise;
	} catch (error: unknown) {
		assert.ok(error instanceof NodividinApiError, `expected NodividinApiError, got ${String(error)}`);
		assert.strictEqual(error.name, "NodividinApiError");
		assert.strictEqual(error.status, status);
		assert.strictEqual(error.code, code);
		assert.strictEqual(error.message, nodividinErrorMessage({ code, serverMessage: error.serverMessage }));
		return error;
	}
	assert.fail(`expected the request to fail with ${status} ${code}`);
}

suite("nodividin API", () => {
	test("parseRuntime reads the live off state and a full ready state", () => {
		assert.deepStrictEqual(parseRuntime(LIVE_OFF_BODY), {
			state: "off",
			queue: { active: 0, waiting: 0 },
			idle: { timeoutMinutes: 60 },
			launch: { allowed: false, reason: "launches_disabled" },
			canStop: false,
		});

		const ready = {
			state: "ready",
			model: { id: "qwen4-35b", name: "Qwen4 35B", variant: "A3B · Q4_K_M" },
			context: 262144,
			startedBy: { name: "Kristian", you: false, console: false },
			startedAt: "2026-12-24T10:00:00.000Z",
			readyAt: "2026-12-24T10:02:00.000Z",
			queue: { active: 1, waiting: 2 },
			idle: { timeoutMinutes: 60, stopsAt: "2026-12-24T11:02:00.000Z" },
			launch: { allowed: false, reason: "already_running" },
			canStop: true,
		};
		assert.deepStrictEqual(parseRuntime(ready), ready);
	});

	test("parseRuntime reads starting stages and defaults missing fields", () => {
		assert.deepStrictEqual(parseRuntime({ state: "starting", stage: "loading", model: { id: "qwen4-35b" } }), {
			state: "starting",
			stage: "loading",
			model: { id: "qwen4-35b", name: "qwen4-35b" },
			queue: { active: 0, waiting: 0 },
			launch: { allowed: false },
			canStop: false,
		});
		assert.deepStrictEqual(parseRuntime({ state: "failed", errorCode: "LOAD_FAILED" }), {
			state: "failed",
			errorCode: "LOAD_FAILED",
			queue: { active: 0, waiting: 0 },
			launch: { allowed: false },
			canStop: false,
		});
	});

	test("parseRuntime ignores malformed optional fields instead of throwing", () => {
		const runtime = parseRuntime({
			state: "ready",
			stage: 42,
			model: { id: 7, name: "wrong" },
			context: "262144",
			startedBy: "someone",
			startedAt: 12,
			readyAt: null,
			queue: { active: "1", waiting: 2 },
			idle: "soon",
			launch: "no",
			canStop: "yes",
			errorCode: 9,
		});
		assert.deepStrictEqual(runtime, {
			state: "ready",
			queue: { active: 0, waiting: 2 },
			launch: { allowed: false },
			canStop: false,
		});

		const clamped = parseRuntime({
			state: "off",
			queue: { active: -1, waiting: Number.NaN },
			launch: { allowed: true },
			canStop: true,
		});
		assert.deepStrictEqual(clamped, {
			state: "off",
			queue: { active: 0, waiting: 0 },
			launch: { allowed: true },
			canStop: true,
		});
	});

	test("parseRuntime rejects non-objects and unknown states", () => {
		for (const body of [null, undefined, "off", 42, [], {}]) {
			assert.throws(() => parseRuntime(body), (error: unknown) => {
				assert.ok(error instanceof NodividinProtocolError);
				assert.strictEqual(error.name, "NodividinProtocolError");
				return true;
			});
		}
		assert.throws(() => parseRuntime({ state: "sleeping" }), NodividinProtocolError);
	});

	test("parseCatalog reads the live catalog, keeps unavailable reasons and sorts contexts", () => {
		const models = parseCatalog(LIVE_CATALOG_BODY);
		assert.strictEqual(models.length, 3);
		assert.deepStrictEqual(models.map(model => model.id), ["qwen4-35b", "qwen3.8-27b", "nemochonk-95b"]);
		assert.strictEqual(models[0].name, "Qwen4 35B");
		assert.strictEqual(models[0].variant, "A3B · Q4_K_M");
		assert.strictEqual(models[0].description, "Fast mixture-of-experts model for coding agents and long contexts.");
		assert.deepStrictEqual(models[0].contexts, [
			{ size: 131072, tokensPerSecond: 123, available: true },
			{ size: 262144, tokensPerSecond: 110, available: true },
			{ size: 486400, tokensPerSecond: 75, available: true },
		]);
		assert.deepStrictEqual(models[1].contexts[2], { size: 486400, available: false, reason: "model_limit" });
		assert.deepStrictEqual(models[2].contexts[2], { size: 486400, available: false, reason: "not_tested" });
	});

	test("parseCatalog skips malformed entries and unusable contexts, sorting by size", () => {
		const models = parseCatalog({
			models: [
				null,
				{ id: 7, contexts: [] },
				"bad",
				{
					id: "x",
					contexts: [
						{ size: 486400, available: true },
						{ size: 131072, tokensPerSecond: 5, available: true },
						{ size: 0, available: true },
						{ size: 12.5, available: true },
						{ size: "262144", available: true },
						{ size: 262144 },
						null,
					],
				},
				{ id: "y", name: 42, contexts: "none" },
			],
		});
		assert.deepStrictEqual(models, [
			{
				id: "x",
				name: "x",
				contexts: [
					{ size: 131072, tokensPerSecond: 5, available: true },
					{ size: 262144, available: false },
					{ size: 486400, available: true },
				],
			},
			{ id: "y", name: "y", contexts: [] },
		]);
		assert.deepStrictEqual(parseCatalog(null), []);
		assert.deepStrictEqual(parseCatalog({ models: "none" }), []);
	});

	test("parseRunningModels reads running models and ignores malformed entries", () => {
		assert.deepStrictEqual(
			parseRunningModels({ object: "list", data: [{ id: "qwen4-35b", object: "model", context_length: 262144 }] }),
			[{ id: "qwen4-35b", contextLength: 262144 }],
		);
		assert.deepStrictEqual(parseRunningModels({ object: "list", data: [] }), []);
		assert.deepStrictEqual(
			parseRunningModels({
				data: [
					{ id: "ok", context_length: 131072 },
					{ id: "negative", context_length: -1 },
					{ id: "string", context_length: "5" },
					{ id: 42 },
					{},
					null,
					{ id: "noctx" },
				],
			}),
			[{ id: "ok", contextLength: 131072 }, { id: "negative" }, { id: "string" }, { id: "noctx" }],
		);
		assert.deepStrictEqual(parseRunningModels(null), []);
	});

	test("formatContextSize formats token counts", () => {
		assert.strictEqual(formatContextSize(131072), "128K");
		assert.strictEqual(formatContextSize(262144), "256K");
		assert.strictEqual(formatContextSize(486400), "475K");
		assert.strictEqual(formatContextSize(1048576), "1M");
		assert.strictEqual(formatContextSize(65536), "64K");
	});

	test("describeRuntime covers off, starting, ready, stopping and failed", () => {
		assert.deepStrictEqual(describeRuntime(parseRuntime(LIVE_OFF_BODY)), {
			summary: "No model running · The owner is using the GPUs",
			detail: "Queue: 0 running, 0 waiting\nStops after 60 min without requests\nStarting: The owner is using the GPUs",
		});
		assert.deepStrictEqual(describeRuntime({ state: "off", queue: { active: 0, waiting: 0 }, launch: { allowed: true }, canStop: false }), {
			summary: "No model running",
			detail: "Queue: 0 running, 0 waiting",
		});

		const starting: NodividinRuntime = {
			state: "starting",
			stage: "planning",
			model: { id: "qwen4-35b", name: "Qwen4 35B", variant: "A3B · Q4_K_M" },
			context: 262144,
			startedBy: { name: "Tester", you: true, console: false },
			queue: { active: 0, waiting: 0 },
			launch: { allowed: false, reason: "already_running" },
			canStop: true,
		};
		assert.deepStrictEqual(describeRuntime(starting), {
			summary: "Starting Qwen4 35B · planning",
			detail: "Qwen4 35B (A3B · Q4_K_M)\nContext: 256K\nStarted by you\nQueue: 0 running, 0 waiting",
		});
		assert.strictEqual(
			describeRuntime({ state: "starting", queue: { active: 0, waiting: 0 }, launch: { allowed: true }, canStop: false }).summary,
			"Starting a model · starting",
		);

		const now = Date.UTC(2026, 11, 24, 12, 0, 0);
		const stopsAt = new Date(now + 10 * 60_000 - 15_000).toISOString();
		const ready: NodividinRuntime = {
			state: "ready",
			model: { id: "qwen4-35b", name: "Qwen4 35B", variant: "A3B · Q4_K_M" },
			context: 262144,
			startedBy: { name: "Kristian", you: false, console: false },
			queue: { active: 1, waiting: 2 },
			idle: { timeoutMinutes: 60, stopsAt },
			launch: { allowed: false, reason: "already_running" },
			canStop: true,
		};
		assert.deepStrictEqual(describeRuntime(ready, now), {
			summary: "Qwen4 35B · 256K · 1 running, 2 waiting · stops in 10 min",
			detail: "Qwen4 35B (A3B · Q4_K_M)\nContext: 256K\nStarted by Kristian\nQueue: 1 running, 2 waiting\nStops after 60 min without requests",
		});

		const readyIdle: NodividinRuntime = {
			state: "ready",
			model: { id: "qwen4-35b", name: "Qwen4 35B" },
			context: 131072,
			startedBy: { name: "Ops", you: false, console: true },
			queue: { active: 0, waiting: 0 },
			idle: { timeoutMinutes: 30, stopsAt: new Date(now - 60_000).toISOString() },
			launch: { allowed: false, reason: "already_running" },
			canStop: true,
		};
		assert.deepStrictEqual(describeRuntime(readyIdle, now), {
			summary: "Qwen4 35B · 128K · idle",
			detail: "Qwen4 35B\nContext: 128K\nStarted from the console\nQueue: 0 running, 0 waiting\nStops after 30 min without requests",
		});

		const stopping: NodividinRuntime = {
			state: "stopping",
			model: { id: "qwen4-35b", name: "Qwen4 35B" },
			queue: { active: 0, waiting: 0 },
			launch: { allowed: false, reason: "already_running" },
			canStop: true,
		};
		assert.deepStrictEqual(describeRuntime(stopping), {
			summary: "Stopping Qwen4 35B",
			detail: "Qwen4 35B\nQueue: 0 running, 0 waiting",
		});

		const failed: NodividinRuntime = {
			state: "failed",
			errorCode: "MODEL_LOAD_FAILED",
			queue: { active: 0, waiting: 0 },
			launch: { allowed: false, reason: "unavailable" },
			canStop: false,
		};
		assert.deepStrictEqual(describeRuntime(failed), {
			summary: "Start failed (MODEL_LOAD_FAILED)",
			detail: "Queue: 0 running, 0 waiting\nStarting: The model server is unavailable right now",
		});
		assert.strictEqual(
			describeRuntime({ state: "failed", queue: { active: 0, waiting: 0 }, launch: { allowed: true }, canStop: false }).summary,
			"Start failed",
		);
	});

	test("launchReasonText, contextReasonText and stageText map server values", () => {
		assert.strictEqual(launchReasonText("no_permission"), "Your account cannot start models");
		assert.strictEqual(launchReasonText("already_running"), "A model is already running");
		assert.strictEqual(launchReasonText("launches_disabled"), "The owner is using the GPUs");
		assert.strictEqual(launchReasonText("gpu_busy"), "The owner is using the GPUs");
		assert.strictEqual(launchReasonText("not_configured"), "Starting models is not set up on the server");
		assert.strictEqual(launchReasonText("unavailable"), "The model server is unavailable right now");
		assert.strictEqual(launchReasonText("something"), "Starting is not possible right now");
		assert.strictEqual(launchReasonText(undefined), "Starting is not possible right now");

		assert.strictEqual(contextReasonText("model_limit"), "beyond this model's limit");
		assert.strictEqual(contextReasonText("not_tested"), "not tested yet");
		assert.strictEqual(contextReasonText("not_installed"), "not installed");
		assert.strictEqual(contextReasonText("disabled"), "turned off");
		assert.strictEqual(contextReasonText("other"), "unavailable");
		assert.strictEqual(contextReasonText(undefined), "unavailable");

		assert.strictEqual(stageText("planning"), "planning");
		assert.strictEqual(stageText("loading"), "loading the model");
		assert.strictEqual(stageText("warming"), "warming up");
		assert.strictEqual(stageText("other"), "starting");
		assert.strictEqual(stageText(undefined), "starting");
	});

	test("nodividinErrorMessage uses the exact user-facing sentences", () => {
		const stopped = "The nodividin model was stopped. Start one with Start a nodividin model in the model picker, or in Quick Access → Providers → nodividin.";
		const expected: Array<[string, string]> = [
			["MODEL_NOT_RUNNING", "No nodividin model is running. Start one with Start a nodividin model in the model picker, or in Quick Access → Providers → nodividin."],
			["MODEL_STARTING", "The nodividin model is still starting."],
			["MODEL_STOPPING", stopped],
			["MODEL_STOPPED", stopped],
			["OTHER_MODEL_RUNNING", "Another nodividin model is running now. Pick it in the model picker to continue this chat with it."],
			["QUEUE_FULL", "nodividin is busy with your other requests. Try again in a moment."],
			["TOO_MANY_REQUESTS", "nodividin is busy with your other requests. Try again in a moment."],
			["ALREADY_RUNNING", "Somebody else started a nodividin model first; it is running now."],
			["GPU_BUSY", "The owner is using the GPUs, so nodividin models cannot be started right now."],
			["LAUNCHES_DISABLED", "The owner is using the GPUs, so nodividin models cannot be started right now."],
			["NOT_RUN_OWNER", "Only the person who started the nodividin model can stop it."],
			["ACCESS_DENIED", "Your nodividin account has no API access. Request it at https://nodividin.ee/api."],
			["INVALID_API_KEY", "Your nodividin sign-in has expired. Sign in again in Quick Access → Providers → nodividin."],
		];
		for (const [code, message] of expected) {
			assert.strictEqual(nodividinErrorMessage({ code, serverMessage: "server detail" }), message, code);
		}
		assert.strictEqual(
			nodividinErrorMessage({ code: "CONTEXT_LENGTH_EXCEEDED" }),
			"The prompt is longer than the context of the running nodividin model.",
		);
		assert.strictEqual(
			nodividinErrorMessage({ code: "CONTEXT_LENGTH_EXCEEDED", promptTokens: 300000, contextLength: 262144 }),
			"The prompt has 300000 tokens, more than the 256K context of the running nodividin model.",
		);
		assert.strictEqual(
			nodividinErrorMessage({ code: "CONTEXT_LENGTH_EXCEEDED", promptTokens: 300000 }),
			"The prompt is longer than the context of the running nodividin model.",
		);
		assert.strictEqual(nodividinErrorMessage({ code: "WEIRD_CODE", serverMessage: "boom" }), "nodividin: boom");
		assert.strictEqual(nodividinErrorMessage({ code: "WEIRD_CODE" }), "nodividin request failed (WEIRD_CODE).");
	});

	test("nodividinErrorAction maps every error code to its action", () => {
		const actions: Array<[string, string]> = [
			["MODEL_NOT_RUNNING", "start"],
			["MODEL_STOPPING", "start"],
			["MODEL_STOPPED", "start"],
			["MODEL_STARTING", "wait"],
			["QUEUE_FULL", "backoff"],
			["TOO_MANY_REQUESTS", "backoff"],
			["OTHER_MODEL_RUNNING", "refresh-models"],
			["ALREADY_RUNNING", "refresh-models"],
			["MODEL_NOT_FOUND", "refresh-models"],
			["MODEL_UNAVAILABLE", "refresh-models"],
			["UPSTREAM_UNAVAILABLE", "none"],
			["REQUEST_CANCELLED", "none"],
			["CONTEXT_LENGTH_EXCEEDED", "compact"],
			["INVALID_API_KEY", "sign-in"],
			["ACCESS_DENIED", "request-access"],
			["GPU_BUSY", "none"],
			["LAUNCHES_DISABLED", "none"],
			["NOT_RUN_OWNER", "none"],
			["SOMETHING_ELSE", "none"],
		];
		for (const [code, action] of actions) {
			assert.strictEqual(nodividinErrorAction(code), action, code);
		}
	});

	test("parseApiError handles every error code and its details", () => {
		const table: Array<[number, string]> = [
			[503, "MODEL_NOT_RUNNING"],
			[503, "MODEL_STARTING"],
			[503, "MODEL_STOPPING"],
			[503, "MODEL_STOPPED"],
			[409, "OTHER_MODEL_RUNNING"],
			[400, "CONTEXT_LENGTH_EXCEEDED"],
			[429, "QUEUE_FULL"],
			[429, "TOO_MANY_REQUESTS"],
			[409, "ALREADY_RUNNING"],
			[409, "GPU_BUSY"],
			[403, "LAUNCHES_DISABLED"],
			[403, "NOT_RUN_OWNER"],
			[403, "ACCESS_DENIED"],
			[401, "INVALID_API_KEY"],
		];
		for (const [status, code] of table) {
			const serverMessage = `server says ${code}`;
			const error = parseApiError(status, JSON.stringify({ error: { code, message: serverMessage, type: "test" } }), null);
			assert.ok(error instanceof NodividinApiError, code);
			assert.strictEqual(error.name, "NodividinApiError");
			assert.strictEqual(error.status, status, code);
			assert.strictEqual(error.code, code, code);
			assert.strictEqual(error.message, nodividinErrorMessage({ code, serverMessage }), code);
			assert.strictEqual(error.serverMessage, serverMessage, code);
			assert.strictEqual(error.retryAfterMs, undefined, code);
		}

		const long = parseApiError(400, JSON.stringify({
			error: {
				code: "CONTEXT_LENGTH_EXCEEDED",
				message: "prompt too long",
				type: "invalid_request_error",
				prompt_tokens: 300000,
				context_length: 262144,
			},
		}), null);
		assert.strictEqual(long.promptTokens, 300000);
		assert.strictEqual(long.contextLength, 262144);
		assert.strictEqual(long.serverMessage, "prompt too long");
		assert.strictEqual(long.message, "The prompt has 300000 tokens, more than the 256K context of the running nodividin model.");

		const throttled = parseApiError(429, JSON.stringify({ error: { code: "QUEUE_FULL", message: "busy", type: "rate_limit_error" } }), "3");
		assert.strictEqual(throttled.retryAfterMs, 3000);
		const now = Date.now();
		const throttledDate = parseApiError(
			429,
			JSON.stringify({ error: { code: "TOO_MANY_REQUESTS", message: "wait", type: "rate_limit_error" } }),
			new Date(now + 30_000).toUTCString(),
		);
		assert.ok(
			throttledDate.retryAfterMs !== undefined && throttledDate.retryAfterMs >= 28_000 && throttledDate.retryAfterMs <= 31_000,
			`retryAfterMs ${String(throttledDate.retryAfterMs)}`,
		);

		const noCode = parseApiError(502, JSON.stringify({ error: { message: "bad gateway" } }), null);
		assert.strictEqual(noCode.code, "HTTP_502");
		assert.strictEqual(noCode.message, "nodividin: bad gateway");
		assert.strictEqual(noCode.serverMessage, "bad gateway");
		assert.strictEqual(noCode.retryAfterMs, undefined);

		const nonJson = parseApiError(502, "<html>bad gateway</html>", null);
		assert.strictEqual(nonJson.code, "HTTP_502");
		assert.strictEqual(nonJson.message, "nodividin request failed (HTTP_502).");
		assert.strictEqual(nonJson.serverMessage, undefined);

		const longMessage = parseApiError(500, JSON.stringify({ error: { code: "WEIRD", message: "x".repeat(400) } }), null);
		assert.strictEqual(longMessage.serverMessage?.length, 300);
		assert.strictEqual(longMessage.message, `nodividin: ${"x".repeat(300)}`);

		const invalidKey = parseApiError(
			401,
			JSON.stringify({ error: { code: "INVALID_API_KEY", message: "invalid or expired token", type: "authentication_error" } }),
			null,
		);
		assert.strictEqual(invalidKey.message, "Your nodividin sign-in has expired. Sign in again in Quick Access → Providers → nodividin.");
		assert.strictEqual(invalidKey.serverMessage, "invalid or expired token");
	});

	test("parseRetryAfter reads seconds and HTTP dates", () => {
		const base = Date.UTC(2026, 11, 24, 12, 0, 0);
		assert.strictEqual(parseRetryAfter("3"), 3000);
		assert.strictEqual(parseRetryAfter(" 3 ", base), 3000);
		assert.strictEqual(parseRetryAfter("0", base), 0);
		assert.strictEqual(parseRetryAfter("1.5", base), 1500);
		assert.strictEqual(parseRetryAfter(new Date(base + 5000).toUTCString(), base), 5000);
		assert.strictEqual(parseRetryAfter(new Date(base - 5000).toUTCString(), base), 0);
		assert.strictEqual(parseRetryAfter(null, base), undefined);
		assert.strictEqual(parseRetryAfter("", base), undefined);
		assert.strictEqual(parseRetryAfter("soon", base), undefined);
		assert.strictEqual(parseRetryAfter("-5", base), undefined);
	});

	test("streamedApiError reads in-stream errors and ignores normal chunks", () => {
		assert.strictEqual(streamedApiError({ choices: [{ index: 0, delta: { content: "hi" } }] }), undefined);
		assert.strictEqual(streamedApiError(null), undefined);
		assert.strictEqual(streamedApiError("error"), undefined);
		assert.strictEqual(streamedApiError({}), undefined);
		assert.strictEqual(streamedApiError({ error: null }), undefined);

		const streamed = streamedApiError({
			error: {
				code: "CONTEXT_LENGTH_EXCEEDED",
				message: "too long",
				type: "invalid_request_error",
				prompt_tokens: 400000,
				context_length: 262144,
			},
		});
		assert.ok(streamed instanceof NodividinApiError);
		assert.strictEqual(streamed.name, "NodividinApiError");
		assert.strictEqual(streamed.status, 200);
		assert.strictEqual(streamed.code, "CONTEXT_LENGTH_EXCEEDED");
		assert.strictEqual(streamed.message, "The prompt has 400000 tokens, more than the 256K context of the running nodividin model.");
		assert.strictEqual(streamed.promptTokens, 400000);
		assert.strictEqual(streamed.contextLength, 262144);
		assert.strictEqual(streamed.serverMessage, "too long");
		assert.strictEqual(streamed.retryAfterMs, undefined);

		for (const code of ["MODEL_STOPPING", "MODEL_STOPPED", "MODEL_NOT_RUNNING", "MODEL_STARTING"]) {
			const error = streamedApiError({ error: { code, message: "server message", type: "server_error" } });
			assert.ok(error, code);
			assert.strictEqual(error.status, 503, code);
			assert.strictEqual(error.code, code, code);
			assert.strictEqual(error.message, nodividinErrorMessage({ code, serverMessage: "server message" }), code);
		}
		const queued = streamedApiError({ error: { code: "TOO_MANY_REQUESTS", message: "slow down" } });
		assert.ok(queued);
		assert.strictEqual(queued.status, 200);
		assert.strictEqual(queued.code, "TOO_MANY_REQUESTS");
		assert.strictEqual(queued.message, "nodividin is busy with your other requests. Try again in a moment.");
		const unknown = streamedApiError({ error: { code: "WEIRD", message: "odd" } });
		assert.ok(unknown);
		assert.strictEqual(unknown.status, 200);
		assert.strictEqual(unknown.message, "nodividin: odd");
	});

	test("nodividinApiUrl uses the production URL unless a valid http(s) override is set", () => {
		assert.strictEqual(NODIVIDIN_API_URL, "https://api.nodividin.ee/v1");
		assert.strictEqual(NODIVIDIN_ACCESS_PAGE, "https://nodividin.ee/api");
		assert.strictEqual(NODIVIDIN_SOURCE_KEY, "nodividin");
		assert.strictEqual(nodividinApiUrl({}), NODIVIDIN_API_URL);
		assert.strictEqual(nodividinApiUrl({ SUBHARNESS_NODIVIDIN_API: "  http://127.0.0.1:8080/v1///  " }), "http://127.0.0.1:8080/v1");
		assert.strictEqual(nodividinApiUrl({ SUBHARNESS_NODIVIDIN_API: "https://staging.nodividin.ee/v1/" }), "https://staging.nodividin.ee/v1");
		assert.strictEqual(nodividinApiUrl({ SUBHARNESS_NODIVIDIN_API: "not a url" }), NODIVIDIN_API_URL);
		assert.strictEqual(nodividinApiUrl({ SUBHARNESS_NODIVIDIN_API: "ftp://example.test/v1" }), NODIVIDIN_API_URL);
		// The sign-in token goes with every request: plain http only to this machine.
		assert.strictEqual(nodividinApiUrl({ SUBHARNESS_NODIVIDIN_API: "http://staging.nodividin.ee/v1" }), NODIVIDIN_API_URL);
		assert.strictEqual(nodividinApiUrl({ SUBHARNESS_NODIVIDIN_API: "http://localhost:9000/v1" }), "http://localhost:9000/v1");
		assert.strictEqual(nodividinApiUrl({ SUBHARNESS_NODIVIDIN_API: "   " }), NODIVIDIN_API_URL);

		const saved = process.env.SUBHARNESS_NODIVIDIN_API;
		delete process.env.SUBHARNESS_NODIVIDIN_API;
		try {
			assert.strictEqual(nodividinApiUrl(), NODIVIDIN_API_URL);
		} finally {
			if (saved !== undefined) {
				process.env.SUBHARNESS_NODIVIDIN_API = saved;
			}
		}
	});

	test("NodividinClient reads models, runtime and catalog with a bearer token", async () => {
		await withFake(async fake => {
			fake.setReady();
			const client = recordingClient(fake);
			assert.deepStrictEqual(await client.models(), [{ id: "qwen4-35b", contextLength: 262144 }]);
			assert.deepStrictEqual(await client.runtime(), fake.runtime);
			const catalog = await client.catalog();
			assert.strictEqual(catalog.length, 3);
			assert.strictEqual(catalog[0].id, "qwen4-35b");
			assert.deepStrictEqual(catalog[0].contexts.map(context => context.size), [131072, 262144, 486400]);
			assert.deepStrictEqual(fake.requests, [
				{ method: "GET", path: "/v1/models", authorization: "Bearer token-a" },
				{ method: "GET", path: "/v1/runtime", authorization: "Bearer token-a" },
				{ method: "GET", path: "/v1/runtime/catalog", authorization: "Bearer token-a" },
			]);
		});
	});

	test("NodividinClient refreshes once after 401 INVALID_API_KEY and retries with the new token", async () => {
		await withFake(async fake => {
			fake.tokens.clear();
			fake.tokens.add("fresh-token");
			fake.setReady();
			let refreshes = 0;
			const client = recordingClient(fake, [], {
				token: async () => "stale-token",
				refreshToken: async () => {
					refreshes += 1;
					return "fresh-token";
				},
			});
			assert.deepStrictEqual(await client.models(), [{ id: "qwen4-35b", contextLength: 262144 }]);
			assert.strictEqual(refreshes, 1);
			assert.deepStrictEqual(fake.requests, [
				{ method: "GET", path: "/v1/models", authorization: "Bearer stale-token" },
				{ method: "GET", path: "/v1/models", authorization: "Bearer fresh-token" },
			]);
		});
	});

	test("NodividinClient throws INVALID_API_KEY after a second 401 or without a new token", async () => {
		await withFake(async fake => {
			fake.tokens.clear();
			let refreshes = 0;
			const client = recordingClient(fake, [], {
				token: async () => "stale-token",
				refreshToken: async () => {
					refreshes += 1;
					return "still-bad-token";
				},
			});
			const error = await rejectsApiError(client.models(), 401, "INVALID_API_KEY");
			assert.strictEqual(error.message, "Your nodividin sign-in has expired. Sign in again in Quick Access → Providers → nodividin.");
			assert.strictEqual(refreshes, 1);
			assert.ok(!error.message.includes("stale-token") && !error.message.includes("still-bad-token"));
			assert.deepStrictEqual(fake.requests, [
				{ method: "GET", path: "/v1/models", authorization: "Bearer stale-token" },
				{ method: "GET", path: "/v1/models", authorization: "Bearer still-bad-token" },
			]);
		});
		await withFake(async fake => {
			fake.tokens.clear();
			let refreshes = 0;
			const client = recordingClient(fake, [], {
				token: async () => "stale-token",
				refreshToken: async () => {
					refreshes += 1;
					return undefined;
				},
			});
			await rejectsApiError(client.runtime(), 401, "INVALID_API_KEY");
			assert.strictEqual(refreshes, 1);
			assert.strictEqual(fake.requests.length, 1);
		});
	});

	test("NodividinClient throws NodividinSignedOutError before any request", async () => {
		let fetchCalls = 0;
		let refreshes = 0;
		const client = new NodividinClient({
			baseUrl: () => "http://127.0.0.1:1/v1",
			token: async () => undefined,
			refreshToken: async () => {
				refreshes += 1;
				return undefined;
			},
			fetch: async () => {
				fetchCalls += 1;
				throw new Error("fetch must not be called");
			},
		});
		const actions: Array<() => Promise<unknown>> = [
			() => client.models(),
			() => client.runtime(),
			() => client.catalog(),
			() => client.start("qwen4-35b", 262144),
			() => client.stop(),
			() => client.postChatCompletion({}, { model: "qwen4-35b", stream: true }),
		];
		for (const action of actions) {
			await assert.rejects(action(), (error: unknown) => {
				assert.ok(error instanceof NodividinSignedOutError);
				assert.strictEqual(error.name, "NodividinSignedOutError");
				assert.strictEqual(error.message, "Sign in to nodividin to use its models.");
				return true;
			});
		}
		assert.strictEqual(fetchCalls, 0);
		assert.strictEqual(refreshes, 0);
	});

	test("NodividinClient starts a model, polls it to ready and stops it", async () => {
		await withFake(async fake => {
			fake.setOff(true);
			const client = recordingClient(fake);
			const starting = await client.start("qwen4-35b", 262144);
			assert.strictEqual(starting.state, "starting");
			assert.strictEqual(starting.stage, "planning");
			assert.deepStrictEqual(starting.model, { id: "qwen4-35b", name: "Qwen4 35B", variant: "A3B · Q4_K_M" });
			assert.strictEqual(starting.context, 262144);
			assert.deepStrictEqual(starting.startedBy, { name: "Tester", you: true, console: false });
			assert.strictEqual(starting.canStop, true);
			assert.deepStrictEqual(starting.launch, { allowed: false, reason: "already_running" });
			assert.deepStrictEqual(fake.requests[0], {
				method: "POST",
				path: "/v1/runtime/start",
				authorization: "Bearer token-a",
				body: { model: "qwen4-35b", context: 262144 },
			});

			assert.deepStrictEqual(await client.models(), []);
			const loading = await client.runtime();
			assert.strictEqual(loading.state, "starting");
			assert.strictEqual(loading.stage, "loading");
			const warming = await client.runtime();
			assert.strictEqual(warming.state, "starting");
			assert.strictEqual(warming.stage, "warming");
			const ready = await client.runtime();
			assert.strictEqual(ready.state, "ready");
			assert.strictEqual(ready.stage, undefined);
			assert.strictEqual(typeof ready.readyAt, "string");
			assert.strictEqual(ready.canStop, true);
			assert.deepStrictEqual(await client.models(), [{ id: "qwen4-35b", contextLength: 262144 }]);

			const off = await client.stop();
			assert.strictEqual(off.state, "off");
			assert.deepStrictEqual(off.launch, { allowed: true });
			assert.strictEqual(off.canStop, false);
			assert.deepStrictEqual(fake.requests.at(-1), {
				method: "POST",
				path: "/v1/runtime/stop",
				authorization: "Bearer token-a",
				body: {},
			});
		});
	});

	test("NodividinClient reports start and stop refusals", async () => {
		await withFake(async fake => {
			const client = recordingClient(fake);
			fake.setOff(false, "launches_disabled");
			const disabled = await rejectsApiError(client.start("qwen4-35b", 262144), 403, "LAUNCHES_DISABLED");
			assert.strictEqual(disabled.message, "The owner is using the GPUs, so nodividin models cannot be started right now.");

			fake.setOff(false, "gpu_busy");
			const busy = await rejectsApiError(client.start("qwen4-35b", 262144), 409, "GPU_BUSY");
			assert.strictEqual(busy.message, "The owner is using the GPUs, so nodividin models cannot be started right now.");

			fake.setOff(true);
			const unavailable = await rejectsApiError(client.start("qwen3.8-27b", 486400), 400, "INVALID_REQUEST");
			assert.strictEqual(unavailable.message, "nodividin: unknown model or unavailable context");
			const unknown = await rejectsApiError(client.start("no-such-model", 262144), 400, "INVALID_REQUEST");
			assert.strictEqual(unknown.message, "nodividin: unknown model or unavailable context");

			fake.setReady();
			const running = await rejectsApiError(client.start("qwen4-35b", 262144), 409, "ALREADY_RUNNING");
			assert.strictEqual(running.message, "Somebody else started a nodividin model first; it is running now.");

			fake.runtime.canStop = false;
			const notOwner = await rejectsApiError(client.stop(), 403, "NOT_RUN_OWNER");
			assert.strictEqual(notOwner.message, "Only the person who started the nodividin model can stop it.");
			assert.strictEqual(fake.runtime.state, "ready");

			fake.setOff(true);
			const notRunning = await rejectsApiError(client.stop(), 409, "MODEL_NOT_RUNNING");
			assert.strictEqual(
				notRunning.message,
				"No nodividin model is running. Start one with Start a nodividin model in the model picker, or in Quick Access → Providers → nodividin.",
			);
		});
	});

	test("NodividinClient reports ACCESS_DENIED", async () => {
		await withFake(async fake => {
			fake.accessDenied = true;
			const client = recordingClient(fake);
			const error = await rejectsApiError(client.catalog(), 403, "ACCESS_DENIED");
			assert.strictEqual(error.message, "Your nodividin account has no API access. Request it at https://nodividin.ee/api.");
			const chatError = await rejectsApiError(client.postChatCompletion({}, { model: "qwen4-35b", stream: true }), 403, "ACCESS_DENIED");
			assert.strictEqual(chatError.message, error.message);
		});
	});

	test("NodividinClient builds shared request headers and accepts 200 from /runtime/start", async () => {
		const seen: Array<{ url: string; method?: string; headers?: Record<string, string>; body?: unknown }> = [];
		let refreshes = 0;
		const runtimeBody = {
			state: "starting",
			queue: { active: 0, waiting: 0 },
			launch: { allowed: false, reason: "already_running" },
			canStop: true,
		};
		const client = new NodividinClient({
			baseUrl: () => "http://fake.local/v1///",
			token: async () => "secret-token",
			refreshToken: async () => {
				refreshes += 1;
				return undefined;
			},
			userAgent: "SubHarness/2.3.5",
			fetch: async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				const headers = init?.headers as unknown as Record<string, string> | undefined;
				const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
				seen.push({ url, method: init?.method, headers, body });
				return new Response(JSON.stringify(runtimeBody), { status: 200, headers: { "Content-Type": "application/json" } });
			},
		});
		const runtime = await client.start("qwen4-35b", 262144);
		assert.strictEqual(runtime.state, "starting");
		assert.strictEqual(refreshes, 0);
		assert.deepStrictEqual(seen, [{
			url: "http://fake.local/v1/runtime/start",
			method: "POST",
			headers: {
				Accept: "application/json",
				Authorization: "Bearer secret-token",
				"User-Agent": "SubHarness/2.3.5",
				"Content-Type": "application/json",
			},
			body: { model: "qwen4-35b", context: 262144 },
		}]);
	});

	test("postChatCompletion streams the answer with queue comments, reasoning, text and tool call", async () => {
		await withFake(async fake => {
			fake.setReady();
			fake.script.chat = [{
				kind: "stream",
				comments: 2,
				commentDelayMs: 1,
				reasoning: "thinking about it",
				text: "Reading the file.",
				toolCall: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" },
			}];
			const delays: number[] = [];
			const client = recordingClient(fake, delays);
			const response = await client.postChatCompletion({ "X-Test": "1" }, { model: "qwen4-35b", stream: true, messages: [] });
			assert.strictEqual(response.status, 200);
			assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
			const text = await response.text();
			assert.ok(text.startsWith(": nodividin stream connected\n\n"));
			assert.strictEqual((text.match(/: nodividin keepalive/g) ?? []).length, 2);
			assert.ok(text.includes("reasoning_content"));
			assert.ok(text.includes("thinking about it"));
			assert.ok(text.includes("Reading the file."));
			assert.ok(text.includes("\"tool_calls\""));
			assert.ok(text.includes("\"id\":\"call_1\""));
			assert.ok(text.includes("\"name\":\"read_file\""));
			assert.ok(text.includes("a.ts"));
			assert.ok(text.includes("\"finish_reason\":\"tool_calls\""));
			assert.ok(text.includes("\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,\"total_tokens\":15}"));
			assert.ok(text.endsWith("data: [DONE]\n\n"));
			assert.deepStrictEqual(delays, []);
			assert.deepStrictEqual(fake.requests.at(-1), {
				method: "POST",
				path: "/v1/chat/completions",
				authorization: "Bearer token-a",
				body: { model: "qwen4-35b", stream: true, messages: [] },
			});

			const normal = await client.postChatCompletion({}, { model: "qwen4-35b", stream: true });
			assert.strictEqual(normal.status, 200);
			const normalText = await normal.text();
			assert.ok(normalText.includes("Hello from nodividin."));
			assert.ok(normalText.includes("\"finish_reason\":\"stop\""));
			assert.ok(normalText.endsWith("data: [DONE]\n\n"));
		});
	});

	test("postChatCompletion waits for MODEL_STARTING with clamped Retry-After delays", async () => {
		await withFake(async fake => {
			fake.script.chat = [
				{ kind: "error", status: 503, code: "MODEL_STARTING", retryAfterSeconds: 1 },
				{ kind: "error", status: 503, code: "MODEL_STARTING" },
				{ kind: "stream", text: "Ready now." },
			];
			const delays: number[] = [];
			const waits: NodividinChatWait[] = [];
			const client = recordingClient(fake, delays);
			const response = await client.postChatCompletion({}, { model: "qwen4-35b", stream: true }, { onWait: wait => waits.push(wait) });
			assert.strictEqual(response.status, 200);
			assert.ok((await response.text()).includes("Ready now."));
			assert.deepStrictEqual(waits, [
				{ code: "MODEL_STARTING", delayMs: 2000, attempt: 1 },
				{ code: "MODEL_STARTING", delayMs: 5000, attempt: 2 },
			]);
			assert.deepStrictEqual(delays, [2000, 5000]);
		});
	});

	test("postChatCompletion clamps a long MODEL_STARTING wait and gives up past maxStartingWaitMs", async () => {
		await withFake(async fake => {
			fake.script.chat = [
				{ kind: "error", status: 503, code: "MODEL_STARTING", retryAfterSeconds: 120 },
				{ kind: "stream", text: "After long wait." },
			];
			const delays: number[] = [];
			const waits: NodividinChatWait[] = [];
			const client = recordingClient(fake, delays);
			const response = await client.postChatCompletion({}, { model: "qwen4-35b", stream: true }, { onWait: wait => waits.push(wait) });
			assert.ok((await response.text()).includes("After long wait."));
			assert.deepStrictEqual(waits, [{ code: "MODEL_STARTING", delayMs: 30000, attempt: 1 }]);
			assert.deepStrictEqual(delays, [30000]);
		});
		await withFake(async fake => {
			fake.script.chat = [
				{ kind: "error", status: 503, code: "MODEL_STARTING", retryAfterSeconds: 1 },
				{ kind: "error", status: 503, code: "MODEL_STARTING", retryAfterSeconds: 1 },
				{ kind: "error", status: 503, code: "MODEL_STARTING", retryAfterSeconds: 1 },
			];
			const delays: number[] = [];
			const waits: NodividinChatWait[] = [];
			const client = recordingClient(fake, delays);
			await rejectsApiError(
				client.postChatCompletion({}, { model: "qwen4-35b", stream: true }, {
					onWait: wait => waits.push(wait),
					maxStartingWaitMs: 5000,
				}),
				503,
				"MODEL_STARTING",
			);
			assert.deepStrictEqual(waits, [
				{ code: "MODEL_STARTING", delayMs: 2000, attempt: 1 },
				{ code: "MODEL_STARTING", delayMs: 2000, attempt: 2 },
			]);
			assert.deepStrictEqual(delays, [2000, 2000]);
		});
	});

	test("postChatCompletion retries QUEUE_FULL and TOO_MANY_REQUESTS with clamped delays", async () => {
		await withFake(async fake => {
			fake.setReady();
			fake.script.chat = [
				{ kind: "error", status: 429, code: "QUEUE_FULL", retryAfterSeconds: 3 },
				{ kind: "error", status: 429, code: "TOO_MANY_REQUESTS" },
				{ kind: "error", status: 429, code: "TOO_MANY_REQUESTS", retryAfterSeconds: 0 },
				{ kind: "error", status: 429, code: "QUEUE_FULL", retryAfterSeconds: 600 },
				{ kind: "stream", text: "Finally." },
			];
			const delays: number[] = [];
			const waits: NodividinChatWait[] = [];
			const client = recordingClient(fake, delays);
			const response = await client.postChatCompletion({}, { model: "qwen4-35b", stream: true }, { onWait: wait => waits.push(wait) });
			assert.strictEqual(response.status, 200);
			assert.ok((await response.text()).includes("Finally."));
			assert.deepStrictEqual(waits, [
				{ code: "QUEUE_FULL", delayMs: 3000, attempt: 1 },
				{ code: "TOO_MANY_REQUESTS", delayMs: 5000, attempt: 2 },
				{ code: "TOO_MANY_REQUESTS", delayMs: 1000, attempt: 3 },
				{ code: "QUEUE_FULL", delayMs: 60000, attempt: 4 },
			]);
			assert.deepStrictEqual(delays, [3000, 5000, 1000, 60000]);
		});
	});

	test("postChatCompletion throws when queue retries run out", async () => {
		await withFake(async fake => {
			fake.setReady();
			fake.script.chat = [
				{ kind: "error", status: 429, code: "QUEUE_FULL", retryAfterSeconds: 1 },
				{ kind: "error", status: 429, code: "QUEUE_FULL", retryAfterSeconds: 1 },
				{ kind: "error", status: 429, code: "QUEUE_FULL", retryAfterSeconds: 1 },
				{ kind: "error", status: 429, code: "QUEUE_FULL", retryAfterSeconds: 1 },
				{ kind: "error", status: 429, code: "QUEUE_FULL", retryAfterSeconds: 1 },
				{ kind: "error", status: 429, code: "QUEUE_FULL", retryAfterSeconds: 1 },
			];
			const delays: number[] = [];
			const waits: NodividinChatWait[] = [];
			const client = recordingClient(fake, delays);
			const error = await rejectsApiError(
				client.postChatCompletion({}, { model: "qwen4-35b", stream: true }, { onWait: wait => waits.push(wait) }),
				429,
				"QUEUE_FULL",
			);
			assert.strictEqual(error.message, "nodividin is busy with your other requests. Try again in a moment.");
			assert.strictEqual(waits.length, 5);
			assert.deepStrictEqual(waits.map(wait => wait.attempt), [1, 2, 3, 4, 5]);
			assert.deepStrictEqual(delays, [1000, 1000, 1000, 1000, 1000]);
			const chatRequests = fake.requests.filter(request => request.path === "/v1/chat/completions");
			assert.strictEqual(chatRequests.length, 6);
		});
	});

	test("postChatCompletion fails at once for MODEL_NOT_RUNNING, MODEL_STARTING and OTHER_MODEL_RUNNING", async () => {
		await withFake(async fake => {
			fake.setOff(true);
			const delays: number[] = [];
			const waits: NodividinChatWait[] = [];
			const client = recordingClient(fake, delays);
			const notRunning = await rejectsApiError(
				client.postChatCompletion({}, { model: "qwen4-35b", stream: true }, { onWait: wait => waits.push(wait) }),
				503,
				"MODEL_NOT_RUNNING",
			);
			assert.strictEqual(
				notRunning.message,
				"No nodividin model is running. Start one with Start a nodividin model in the model picker, or in Quick Access → Providers → nodividin.",
			);
			assert.strictEqual(delays.length, 0);
			assert.strictEqual(waits.length, 0);
			assert.strictEqual(fake.requests.length, 1);

			fake.runtime = {
				state: "starting",
				stage: "planning",
				queue: { active: 0, waiting: 0 },
				launch: { allowed: false, reason: "already_running" },
				canStop: true,
			};
			await rejectsApiError(
				client.postChatCompletion({}, { model: "qwen4-35b", stream: true }, { onWait: wait => waits.push(wait), maxStartingWaitMs: 0 }),
				503,
				"MODEL_STARTING",
			);
			assert.strictEqual(delays.length, 0);
			assert.strictEqual(waits.length, 0);

			fake.setReady();
			const other = await rejectsApiError(
				client.postChatCompletion({}, { model: "qwen3.8-27b", stream: true }, { onWait: wait => waits.push(wait) }),
				409,
				"OTHER_MODEL_RUNNING",
			);
			assert.strictEqual(
				other.message,
				"Another nodividin model is running now. Pick it in the model picker to continue this chat with it.",
			);
			assert.strictEqual(delays.length, 0);
			assert.strictEqual(waits.length, 0);
		});
	});

	test("postChatCompletion returns the server's 400 response for CONTEXT_LENGTH_EXCEEDED", async () => {
		await withFake(async fake => {
			fake.setReady();
			fake.script.chat = [{
				kind: "error",
				status: 400,
				code: "CONTEXT_LENGTH_EXCEEDED",
				message: "prompt is too long",
				extra: { prompt_tokens: 400000, context_length: 262144 },
			}];
			const delays: number[] = [];
			const client = recordingClient(fake, delays);
			const response = await client.postChatCompletion({}, { model: "qwen4-35b", stream: true });
			assert.strictEqual(response.status, 400);
			assert.match(response.headers.get("content-type") ?? "", /application\/json/);
			const text = await response.text();
			assert.ok(text.includes("CONTEXT_LENGTH_EXCEEDED"));
			const error = parseApiError(response.status, text, null);
			assert.strictEqual(error.code, "CONTEXT_LENGTH_EXCEEDED");
			assert.strictEqual(error.message, "The prompt has 400000 tokens, more than the 256K context of the running nodividin model.");
			assert.strictEqual(error.promptTokens, 400000);
			assert.strictEqual(error.contextLength, 262144);
			assert.strictEqual(error.serverMessage, "prompt is too long");
			assert.deepStrictEqual(delays, []);
		});
	});

	test("CONTEXT_LENGTH_EXCEEDED inside the stream before any token becomes the same 400 response", async () => {
		await withFake(async fake => {
			fake.setReady();
			fake.script.chat = [{ kind: "error", status: 400, code: "CONTEXT_LENGTH_EXCEEDED", message: "prompt is too long", extra: { prompt_tokens: 400000, context_length: 262144 } }];
			const delays: number[] = [];
			const response = await recordingClient(fake, delays).postChatCompletion({}, { model: "qwen4-35b", stream: true });
			assert.deepStrictEqual(fake.streamedErrors, ["CONTEXT_LENGTH_EXCEEDED"], "the server sent it inside the stream");
			assert.strictEqual(response.status, 400);
			const error = parseApiError(response.status, await response.text(), null);
			assert.strictEqual(error.code, "CONTEXT_LENGTH_EXCEEDED");
			assert.strictEqual(error.promptTokens, 400000);
			assert.strictEqual(error.contextLength, 262144);
			assert.deepStrictEqual(delays, []);
		});
	});

	test("model-state codes inside the stream before any token behave like their HTTP versions, with the default wait", async () => {
		await withFake(async fake => {
			fake.setReady();
			fake.script.chat = [
				{ kind: "error", status: 503, code: "MODEL_STARTING", inStream: true },
				{ kind: "error", status: 429, code: "QUEUE_FULL", inStream: true },
			];
			const delays: number[] = [];
			const waits: NodividinChatWait[] = [];
			const response = await recordingClient(fake, delays).postChatCompletion({}, { model: "qwen4-35b", stream: true }, { onWait: wait => waits.push(wait) });
			assert.strictEqual(response.status, 200);
			assert.ok((await response.text()).includes("Hello from nodividin."));
			assert.deepStrictEqual(fake.streamedErrors, ["MODEL_STARTING", "QUEUE_FULL"]);
			assert.deepStrictEqual(delays, [5000, 5000], "no Retry-After inside a stream: the default waits");
			assert.deepStrictEqual(waits.map(wait => wait.code), ["MODEL_STARTING", "QUEUE_FULL"]);

			for (const code of ["MODEL_NOT_RUNNING", "MODEL_STOPPED", "MODEL_STOPPING", "MODEL_UNAVAILABLE", "UPSTREAM_UNAVAILABLE", "REQUEST_CANCELLED", "ACCESS_DENIED"]) {
				fake.script.chat = [{ kind: "error", status: 503, code, inStream: true, message: "upstream returned 503: terminated" }];
				const requests = fake.requests.length;
				const error = await rejectsApiError(recordingClient(fake).postChatCompletion({}, { model: "qwen4-35b", stream: true }),
					["MODEL_NOT_RUNNING", "MODEL_STOPPED", "MODEL_STOPPING"].includes(code) ? 503 : 200, code);
				assert.strictEqual(fake.requests.length, requests + 1, `${code}: not sent again`);
				assert.doesNotMatch(error.message, /503|terminated/, `${code}: the message never reads like a dropped connection`);
			}
		});
	});

	test("an incomplete data line right before the error event does not hide the error", async () => {
		await withFake(async fake => {
			fake.setReady();
			fake.script.chat = [{ kind: "error", status: 503, code: "MODEL_UNAVAILABLE", inStream: true, before: "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Hel" }];
			await rejectsApiError(recordingClient(fake).postChatCompletion({}, { model: "qwen4-35b", stream: true }), 200, "MODEL_UNAVAILABLE");
			fake.script.chat = [{ kind: "error", status: 400, code: "CONTEXT_LENGTH_EXCEEDED", before: "data: {\"choi", extra: { prompt_tokens: 300000, context_length: 262144 } }];
			const response = await recordingClient(fake).postChatCompletion({}, { model: "qwen4-35b", stream: true });
			assert.strictEqual(response.status, 400);
		});
	});

	test("after the first answer chunk the stream is handed on unchanged, a later error included", async () => {
		await withFake(async fake => {
			fake.setReady();
			fake.script.chat = [{ kind: "stream", comments: 1, text: "Partial answer", partial: "data: {\"choices\":[{\"del", streamError: { code: "MODEL_STOPPED" } }];
			const delays: number[] = [];
			const response = await recordingClient(fake, delays).postChatCompletion({}, { model: "qwen4-35b", stream: true });
			assert.strictEqual(response.status, 200);
			const text = await response.text();
			assert.ok(text.startsWith(": nodividin stream connected\n\n: nodividin keepalive\n\n"), "every byte, the read part first");
			assert.ok(text.includes("Partial answer"));
			assert.ok(text.includes("data: {\"choices\":[{\"del\n\ndata: {\"error\":{\"code\":\"MODEL_STOPPED\""));
			assert.ok(text.endsWith("data: [DONE]\n\n"));
			assert.strictEqual(fake.requests.length, 1);
			assert.deepStrictEqual(delays, []);
		});
	});

	test("postChatCompletion refreshes an expired token once and then streams", async () => {
		await withFake(async fake => {
			fake.tokens.clear();
			fake.tokens.add("fresh-token");
			fake.setReady();
			let refreshes = 0;
			const delays: number[] = [];
			const client = recordingClient(fake, delays, {
				token: async () => "stale-token",
				refreshToken: async () => {
					refreshes += 1;
					return "fresh-token";
				},
			});
			const response = await client.postChatCompletion({}, { model: "qwen4-35b", stream: true });
			assert.strictEqual(response.status, 200);
			const text = await response.text();
			assert.ok(text.includes("Hello from nodividin."));
			assert.ok(text.includes("data: [DONE]"));
			assert.strictEqual(refreshes, 1);
			assert.deepStrictEqual(
				fake.requests.map(request => ({ path: request.path, authorization: request.authorization })),
				[
					{ path: "/v1/chat/completions", authorization: "Bearer stale-token" },
					{ path: "/v1/chat/completions", authorization: "Bearer fresh-token" },
				],
			);
		});
	});

	test("postChatCompletion throws INVALID_API_KEY when the token cannot be refreshed", async () => {
		await withFake(async fake => {
			fake.tokens.clear();
			let refreshes = 0;
			const client = recordingClient(fake, [], {
				token: async () => "stale-token",
				refreshToken: async () => {
					refreshes += 1;
					return undefined;
				},
			});
			const error = await rejectsApiError(client.postChatCompletion({}, { model: "qwen4-35b", stream: true }), 401, "INVALID_API_KEY");
			assert.ok(!error.message.includes("stale-token"));
			assert.strictEqual(refreshes, 1);
			assert.strictEqual(fake.requests.length, 1);
		});
	});

	test("postChatCompletion aborts during a wait with AbortError", async () => {
		await withFake(async fake => {
			fake.script.chat = [{ kind: "error", status: 429, code: "QUEUE_FULL", retryAfterSeconds: 5 }];
			const client = new NodividinClient({
				baseUrl: () => fake.url,
				token: async () => "token-a",
				refreshToken: async () => undefined,
			});
			const controller = new AbortController();
			const started = Date.now();
			const pending = client.postChatCompletion({}, { model: "qwen4-35b", stream: true }, {
				signal: controller.signal,
				onWait: () => {
					setTimeout(() => controller.abort(), 20);
				},
			});
			await assert.rejects(pending, (error: unknown) => {
				assert.ok(error instanceof Error);
				assert.strictEqual(error.name, "AbortError");
				return true;
			});
			assert.ok(Date.now() - started < 2000, "the abort interrupts the wait");

			const before = fake.requests.length;
			const aborted = new AbortController();
			aborted.abort();
			await assert.rejects(client.models(aborted.signal), (error: unknown) => {
				assert.ok(error instanceof Error);
				assert.strictEqual(error.name, "AbortError");
				return true;
			});
			assert.strictEqual(fake.requests.length, before);
		});
	});
});
