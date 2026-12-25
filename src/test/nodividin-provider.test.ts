/**
 * The nodividin provider end to end: the real HTTP provider and nodividin service against the local fake API.
 * The live server is never contacted; starting a model is exercised only here.
 */
import * as assert from "node:assert";
import * as vscode from "vscode";
import { LlamaCppChatModelProvider } from "../llama-provider";
import type { LlamaLogSink } from "../logger";
import { NODIVIDIN_ACCESS_PAGE, NodividinApiError, NodividinSignedOutError } from "../nodividin/api";
import { nodividinReasoningEffort } from "../nodividin/reasoning";
import {
	NODIVIDIN_OFFER_ACCESS,
	NODIVIDIN_OFFER_SIGN_IN,
	NODIVIDIN_OFFER_START,
	NodividinService,
	type NodividinAuth,
	type NodividinUi,
} from "../nodividin/service";
import { setSubagentModelProfiles } from "../subagent-guidance";
import { buildNodividinItem, type QuickAccessNodividinStatus } from "../ui/quick-access";
import type { QuickAccessItem } from "../ui/quick-access-items";
import { startFakeNodividin, type FakeNodividin } from "./nodividin-fake-server";

class MemorySecrets implements vscode.SecretStorage {
	private readonly values = new Map<string, string>();
	get(key: string): Thenable<string | undefined> { return Promise.resolve(this.values.get(key)); }
	store(key: string, value: string): Thenable<void> { this.values.set(key, value); return Promise.resolve(); }
	delete(key: string): Thenable<void> { this.values.delete(key); return Promise.resolve(); }
	keys(): Thenable<string[]> { return Promise.resolve([...this.values.keys()]); }
	onDidChange = new vscode.EventEmitter<vscode.SecretStorageChangeEvent>().event;
}

const SESSION: vscode.AuthenticationSession = { id: "user-1", accessToken: "", account: { id: "user-1", label: "tester@example.com" }, scopes: [] };

/** The Remote sign-in as the service sees it. */
class FakeAuth implements NodividinAuth {
	/** What refresh() hands out next; undefined is a refresh token the issuer refused (signed out). */
	next: string | undefined;
	refreshes = 0;
	private readonly emitter = new vscode.EventEmitter<unknown>();
	readonly onDidChangeSessions = this.emitter.event;

	constructor(public token: string | undefined) {}

	accessToken(): Promise<string | undefined> { return Promise.resolve(this.token); }
	refresh(): Promise<string | undefined> {
		this.refreshes++;
		this.token = this.next;
		if (!this.token) {
			this.emitter.fire(undefined);
		}
		return Promise.resolve(this.token);
	}
	getSessions(): Promise<readonly vscode.AuthenticationSession[]> { return Promise.resolve(this.token ? [SESSION] : []); }
	createSession(): Promise<vscode.AuthenticationSession> {
		this.token = "tok-1";
		this.emitter.fire(undefined);
		return Promise.resolve(SESSION);
	}
	signOut(): void {
		this.token = undefined;
		this.emitter.fire(undefined);
	}
	dispose(): void { this.emitter.dispose(); }
}

class FakeUi implements NodividinUi {
	/** Answers for the next quick picks, in order; none cancels. */
	readonly picks: Array<(items: readonly vscode.QuickPickItem[]) => vscode.QuickPickItem | undefined> = [];
	readonly shownPicks: Array<{ title?: string; items: string[] }> = [];
	readonly messages: Array<{ level: "info" | "warn" | "error"; text: string }> = [];
	readonly opened: string[] = [];
	readonly progresses: Array<{ location: string; title: string; messages: string[]; done: boolean }> = [];
	readonly confirms: string[] = [];
	confirmAnswer = true;

	quickPick<T extends vscode.QuickPickItem>(items: readonly T[], options: vscode.QuickPickOptions): Promise<T | undefined> {
		this.shownPicks.push({
			...(options.title ? { title: options.title } : {}),
			items: items.map(item => `${item.kind === vscode.QuickPickItemKind.Separator ? "--" : ""}${item.label}${item.description ? ` | ${item.description}` : ""}`),
		});
		const choose = this.picks.shift();
		return Promise.resolve(choose ? choose(items) as T | undefined : undefined);
	}
	info(text: string): Promise<string | undefined> { this.messages.push({ level: "info", text }); return Promise.resolve(undefined); }
	warn(text: string): Promise<string | undefined> { this.messages.push({ level: "warn", text }); return Promise.resolve(undefined); }
	error(text: string): void { this.messages.push({ level: "error", text }); }
	confirm(message: string): Promise<boolean> { this.confirms.push(message); return Promise.resolve(this.confirmAnswer); }
	openExternal(url: string): void { this.opened.push(url); }
	async progress<T>(location: "notification" | "window", title: string, task: (report: (message: string) => void) => Promise<T>): Promise<T> {
		const entry = { location, title, messages: [] as string[], done: false };
		this.progresses.push(entry);
		try {
			return await task(message => entry.messages.push(message));
		} finally {
			entry.done = true;
		}
	}
}

function delay(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 2_000): Promise<void> {
	const started = Date.now();
	while (!condition()) {
		if (Date.now() - started > timeoutMs) {
			assert.fail(`timed out waiting for ${what}`);
		}
		await delay(5);
	}
}

function modelInfo(id: string): vscode.LanguageModelChatInformation {
	return {
		id: `nodividin::${id}`, name: `${id} (nodividin)`, family: "qwen", version: "1",
		maxInputTokens: 250_000, maxOutputTokens: 8_192, capabilities: {},
	} as unknown as vscode.LanguageModelChatInformation;
}

const textOf = (parts: readonly vscode.LanguageModelResponsePart[]): string =>
	parts.filter((part): part is vscode.LanguageModelTextPart => part instanceof vscode.LanguageModelTextPart).map(part => part.value).join("");

const isApiError = (code: string, message?: RegExp) => (error: unknown): boolean => {
	assert.ok(error instanceof NodividinApiError, `expected a nodividin error, got ${String(error)}`);
	assert.strictEqual(error.code, code);
	if (message) {
		assert.match(error.message, message);
	}
	return true;
};

suite("nodividin provider", () => {
	let fake: FakeNodividin;
	let auth: FakeAuth;
	let ui: FakeUi;
	let service: NodividinService;
	let provider: LlamaCppChatModelProvider;
	let logs: string[];
	let sleeps: number[];

	const chatRequests = () => fake.requests.filter(request => request.path === "/v1/chat/completions");
	const startRequests = () => fake.requests.filter(request => request.path === "/v1/runtime/start");

	setup(async () => {
		fake = await startFakeNodividin({ tokens: ["tok-1"] });
		auth = new FakeAuth("tok-1");
		ui = new FakeUi();
		logs = [];
		sleeps = [];
		service = new NodividinService({
			userAgent: "SubHarness-test",
			enabled: () => true,
			baseUrl: () => fake.url,
			log: (event, data) => logs.push(JSON.stringify({ event, data })),
			ui,
			sleep: ms => { sleeps.push(ms); return delay(1); },
			// No background reads while a request waits: each test counts the requests it caused.
			timings: { modelsReuseMs: 0, startPollMs: 5, waitPollMs: 60_000, visiblePollMs: 20, waitStatusDelayMs: 0 },
		});
		const logger: LlamaLogSink = {
			log: (event, data) => logs.push(JSON.stringify({ event, data })),
			logError: (event, error, data) => logs.push(JSON.stringify({ event, error: String(error), data })),
			shouldLogStreamChunks: () => false,
		};
		provider = new LlamaCppChatModelProvider(new MemorySecrets(), "SubHarness-test", logger);
		provider.attachNodividin(service);
		// The real source list with the nodividin source appended; the other built-in sources stay out of the test.
		const internals = provider as unknown as { getModelSources(): Promise<Array<{ key: string }>> };
		const sources = internals.getModelSources.bind(provider);
		internals.getModelSources = async () => (await sources()).filter(source => source.key === "nodividin");
		await service.attachAuth(auth);
	});

	teardown(async () => {
		service.dispose();
		provider.disposeCursorTransport();
		auth.dispose();
		await fake.close();
		for (const group of ["local", "deepseek", "api"] as const) {
			setSubagentModelProfiles(group, []);
		}
	});

	const list = () => provider.provideLanguageModelChatInformation({ silent: true }, new vscode.CancellationTokenSource().token);
	const ask = async (model: vscode.LanguageModelChatInformation, text = "hello"): Promise<vscode.LanguageModelResponsePart[]> => {
		const parts: vscode.LanguageModelResponsePart[] = [];
		await provider.provideLanguageModelChatResponse(
			model,
			[vscode.LanguageModelChatMessage.User(text)],
			{ modelOptions: { _conversationId: "chat-nodividin" }, tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
			{ report: part => parts.push(part) },
			new vscode.CancellationTokenSource().token,
		);
		return parts;
	};

	test("signed in with access: the running model is in the picker and answers, with no settings and no token in the logs", async () => {
		fake.setReady();
		const listed = await list();
		assert.deepStrictEqual(listed.map(model => model.id), ["nodividin::qwen4-35b"]);
		assert.strictEqual(listed[0].name, "Qwen4 35B (nodividin)", "the catalog's name, grouped under nodividin");
		assert.match(listed[0].detail ?? "", /ctx 262144/, "the context of this run, from /models");

		const parts = await ask(listed[0]);
		assert.strictEqual(textOf(parts), "Hello from nodividin.");
		const chats = chatRequests();
		assert.strictEqual(chats.length, 1);
		assert.strictEqual(chats[0].authorization, "Bearer tok-1");
		const body = chats[0].body as Record<string, unknown>;
		assert.strictEqual(body.stream, true);
		assert.strictEqual(body.model, "qwen4-35b");
		const allowed = new Set(["/v1/models", "/v1/runtime", "/v1/runtime/catalog", "/v1/chat/completions"]);
		assert.deepStrictEqual(fake.requests.filter(request => !allowed.has(request.path)).map(request => request.path), [],
			"no llama.cpp probes (/slots, /apply-template) and no start");
		assert.ok(logs.length > 0);
		assert.ok(!logs.some(line => line.includes("tok-1")), "the token is in no log line");
	});

	test("each thinking level sends the reasoning fields the model's template takes, never \"medium\" on qwen4", async () => {
		fake.setReady();
		const sent: Array<Record<string, unknown>> = [];
		for (const level of ["none", "low", "medium", "high"]) {
			await provider.provideLanguageModelChatResponse(
				modelInfo("qwen4-35b"),
				[vscode.LanguageModelChatMessage.User("hello")],
				{ modelOptions: { _conversationId: "chat-nodividin", reasoningEffort: level }, tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
				{ report: () => undefined },
				new vscode.CancellationTokenSource().token,
			);
			const body = chatRequests().at(-1)?.body as Record<string, unknown>;
			sent.push({ kwargs: body.chat_template_kwargs, budget: body.thinking_budget_tokens });
		}
		assert.deepStrictEqual(sent, [
			{ kwargs: { enable_thinking: false }, budget: 0 },
			{ kwargs: { enable_thinking: true, reasoning_effort: "low" }, budget: 512 },
			{ kwargs: { enable_thinking: true }, budget: 2048 },
			{ kwargs: { enable_thinking: true, reasoning_effort: "xhigh" }, budget: 16384 },
		]);
	});

	test("the reasoning_effort per model and level follows the templates on the server", () => {
		const table = (modelId: string) => (["off", "light", "balanced", "deep", "auto"] as const).map(mode => nodividinReasoningEffort(modelId, mode));
		assert.deepStrictEqual(table("qwen4-35b"), [undefined, "low", undefined, "xhigh", undefined]);
		assert.deepStrictEqual(table("qwen3.8-27b"), [undefined, "low", "medium", "high", undefined]);
		// NemoChonk ignores enable_thinking; "off" relies on the budget of 0 and asks for the least effort.
		assert.deepStrictEqual(table("nemochonk-95b"), ["low", "low", undefined, "max", undefined]);
		assert.deepStrictEqual(table("new-model-7b"), [undefined, "low", undefined, "high", undefined], "an unknown model gets only values every template takes");
	});

	test("the queue's SSE comments keep the request open; reasoning stays out of the answer", async () => {
		fake.setReady();
		fake.script.chat.push({ kind: "stream", comments: 4, commentDelayMs: 30, reasoning: "Thinking it over", text: "Queued answer" });
		const parts = await ask(modelInfo("qwen4-35b"));
		assert.strictEqual(textOf(parts), "Queued answer");
		assert.strictEqual(chatRequests().length, 1);
	});

	test("an error inside the stream after part of the answer was shown ends the turn, with no resend", async () => {
		fake.setReady();
		fake.script.chat.push({
			kind: "stream", comments: 1, text: "Partial answer",
			// The event the error cut off in the middle.
			partial: "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"and mo",
			streamError: { code: "MODEL_STOPPED", message: "the model was stopped" },
		});
		const parts: vscode.LanguageModelResponsePart[] = [];
		await assert.rejects(provider.provideLanguageModelChatResponse(modelInfo("qwen4-35b"), [vscode.LanguageModelChatMessage.User("hello")],
			{ modelOptions: { _conversationId: "chat-nodividin" }, tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
			{ report: part => parts.push(part) }, new vscode.CancellationTokenSource().token),
		isApiError("MODEL_STOPPED", /Start a nodividin model/));
		assert.strictEqual(textOf(parts), "Partial answer", "the shown part stays; the cut event is dropped");
		assert.strictEqual(chatRequests().length, 1, "not sent again");
		assert.deepStrictEqual(sleeps, []);
	});

	test("model-state errors inside the stream before the first token behave like their HTTP versions", async () => {
		fake.setReady();
		// The model began to start while the request waited in the queue: the default wait, then the answer.
		fake.script.chat.push({ kind: "error", status: 503, code: "MODEL_STARTING", inStream: true });
		assert.strictEqual(textOf(await ask(modelInfo("qwen4-35b"))), "Hello from nodividin.");
		assert.deepStrictEqual(sleeps, [5_000]);
		assert.strictEqual(chatRequests().length, 2);

		// Stopped while it waited: the turn ends at once with the start offer, nothing is sent again.
		fake.script.chat.push({ kind: "error", status: 503, code: "MODEL_STOPPED", before: "data: {\"choi" });
		await assert.rejects(ask(modelInfo("qwen4-35b")), isApiError("MODEL_STOPPED", /Start a nodividin model/));
		assert.strictEqual(chatRequests().length, 3);
		assert.deepStrictEqual(fake.streamedErrors, ["MODEL_STARTING", "MODEL_STOPPED"]);
		assert.strictEqual(startRequests().length, 0);
	});

	test("a model that is not running is reported at once; the request never starts one", async () => {
		fake.setOff(true);
		await assert.rejects(ask(modelInfo("qwen4-35b")), isApiError("MODEL_NOT_RUNNING", /Start a nodividin model/));
		assert.strictEqual(chatRequests().length, 1, "no transport retries");
		assert.strictEqual(startRequests().length, 0);
		await waitFor(() => service.offers().some(offer => offer.provider === NODIVIDIN_OFFER_START && offer.label === "Start a nodividin model"),
			"the picker's start offer");
		await delay(30);
		assert.strictEqual(startRequests().length, 0, "nothing starts a model by itself");
	});

	test("a starting model is waited for by Retry-After, with the wait in the status bar, then answers", async () => {
		fake.setReady();
		fake.script.chat.push({ kind: "error", status: 503, code: "MODEL_STARTING", retryAfterSeconds: 4 });
		const parts = await ask(modelInfo("qwen4-35b"));
		assert.strictEqual(textOf(parts), "Hello from nodividin.");
		assert.strictEqual(chatRequests().length, 2);
		assert.deepStrictEqual(sleeps, [4_000]);
		const status = ui.progresses.find(entry => entry.location === "window");
		assert.ok(status?.messages.some(message => message.startsWith("starting ")), `status bar: ${JSON.stringify(status)}`);
		await waitFor(() => status?.done === true, "the status bar entry to end with the answer");
	});

	test("a full queue backs off by Retry-After and tries again", async () => {
		fake.setReady();
		fake.script.chat.push({ kind: "error", status: 429, code: "QUEUE_FULL", retryAfterSeconds: 2 });
		fake.script.chat.push({ kind: "error", status: 429, code: "TOO_MANY_REQUESTS" });
		const parts = await ask(modelInfo("qwen4-35b"));
		assert.strictEqual(textOf(parts), "Hello from nodividin.");
		assert.deepStrictEqual(sleeps, [2_000, 5_000]);
		assert.strictEqual(chatRequests().length, 3);
	});

	test("another running model refreshes the picker and the error says to pick it", async () => {
		fake.setReady();
		let changes = 0;
		const subscription = provider.onDidChangeLanguageModelChatInformation(() => changes++);
		try {
			await assert.rejects(ask(modelInfo("qwen3.8-27b")), isApiError("OTHER_MODEL_RUNNING", /Pick it in the model picker/));
			assert.strictEqual(chatRequests().length, 1);
			await waitFor(() => changes > 0, "a model list refresh");
			assert.deepStrictEqual((await list()).map(model => model.id), ["nodividin::qwen4-35b"]);
		} finally {
			subscription.dispose();
		}
	});

	test("an overflowing prompt is compacted and sent again; a second overflow ends with nodividin's message", async () => {
		fake.setReady();
		// With `stream: true` the server reports it inside the stream, before any token.
		const overflow = { kind: "error" as const, status: 400, code: "CONTEXT_LENGTH_EXCEEDED", extra: { prompt_tokens: 300_000, context_length: 262_144 } };
		fake.script.chat.push({ ...overflow, before: "data: {\"choices\":[{\"in" });
		assert.strictEqual(textOf(await ask(modelInfo("qwen4-35b"), "x ".repeat(500))), "Hello from nodividin.");
		assert.strictEqual(chatRequests().length, 2, "the compaction retry");
		assert.deepStrictEqual(fake.streamedErrors, ["CONTEXT_LENGTH_EXCEEDED"]);

		fake.script.chat.push(overflow, overflow);
		await assert.rejects(ask(modelInfo("qwen4-35b"), "y ".repeat(500)), isApiError("CONTEXT_LENGTH_EXCEEDED", /300000 tokens, more than the 256K context/));
		assert.strictEqual(chatRequests().length, 4, "one compaction retry, then the turn ends");
		assert.deepStrictEqual(fake.streamedErrors, ["CONTEXT_LENGTH_EXCEEDED", "CONTEXT_LENGTH_EXCEEDED", "CONTEXT_LENGTH_EXCEEDED"]);
	});

	test("an expired token is refreshed once; a token still refused asks to sign in again", async () => {
		fake.setReady();
		fake.tokens.clear();
		fake.tokens.add("tok-2");
		auth.next = "tok-2";
		assert.strictEqual(textOf(await ask(modelInfo("qwen4-35b"))), "Hello from nodividin.");
		assert.strictEqual(auth.refreshes, 1);
		assert.deepStrictEqual(chatRequests().map(request => request.authorization), ["Bearer tok-1", "Bearer tok-2"]);

		fake.tokens.clear();
		auth.next = "tok-3";
		await assert.rejects(ask(modelInfo("qwen4-35b")), isApiError("INVALID_API_KEY", /Sign in again/));
		assert.strictEqual(auth.refreshes, 2, "one refresh per request");
		assert.deepStrictEqual(service.offers().map(offer => offer.provider), [NODIVIDIN_OFFER_SIGN_IN]);
		const requests = fake.requests.length;
		assert.deepStrictEqual(await list(), [], "no model while the token is refused");
		assert.strictEqual(fake.requests.length, requests, "and no new refresh for every catalog read");
		assert.ok(!logs.some(line => /tok-[123]/.test(line)));
	});

	test("an account without API access lists nothing, is not asked again at once, and is offered the access page", async () => {
		fake.accessDenied = true;
		assert.deepStrictEqual(await list(), []);
		assert.strictEqual(service.status().access, "denied");
		assert.deepStrictEqual(service.offers().map(offer => offer.provider), [NODIVIDIN_OFFER_ACCESS]);
		const requests = fake.requests.length;
		assert.deepStrictEqual(await list(), []);
		assert.strictEqual(fake.requests.length, requests, "the denial is remembered");
		await service.runOffer(NODIVIDIN_OFFER_ACCESS);
		assert.deepStrictEqual(ui.opened, [NODIVIDIN_ACCESS_PAGE]);
	});

	test("signing out removes the model and the offers; nothing is sent until the next sign-in", async () => {
		fake.setReady();
		assert.strictEqual((await list()).length, 1);
		auth.signOut();
		await waitFor(() => service.status().access === "signedOut", "the sign-out");
		const requests = fake.requests.length;
		assert.deepStrictEqual(await list(), []);
		assert.deepStrictEqual(service.offers(), []);
		await assert.rejects(ask(modelInfo("qwen4-35b")), NodividinSignedOutError);
		assert.strictEqual(fake.requests.length, requests, "a signed-out window sends nothing");

		assert.strictEqual(await service.signIn(), true);
		assert.deepStrictEqual((await list()).map(model => model.id), ["nodividin::qwen4-35b"]);
	});

	test("requests run one at a time per window", async () => {
		fake.setReady();
		const internals = provider as unknown as { acquireChatRequestSlot(...args: unknown[]): Promise<unknown> };
		const acquire = internals.acquireChatRequestSlot.bind(provider);
		const lanes: unknown[] = [];
		internals.acquireChatRequestSlot = (...args: unknown[]) => {
			lanes.push(args[3]);
			return acquire(...args);
		};
		// Counts requests between sending and the end of their answer stream.
		let active = 0;
		let peak = 0;
		const post = service.postChatCompletion.bind(service);
		service.postChatCompletion = async (...args: Parameters<NodividinService["postChatCompletion"]>) => {
			active++;
			peak = Math.max(peak, active);
			try {
				const response = await post(...args);
				const body = response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ flush: () => { active--; } }));
				return new Response(body, { status: response.status, headers: response.headers });
			} catch (error) {
				active--;
				throw error;
			}
		};
		fake.script.chat.push({ kind: "stream", comments: 3, commentDelayMs: 30, text: "first" }, { kind: "stream", comments: 3, commentDelayMs: 30, text: "second" });
		const answers = await Promise.all([ask(modelInfo("qwen4-35b")), ask(modelInfo("qwen4-35b"))]);
		assert.deepStrictEqual(answers.map(textOf).sort(), ["first", "second"]);
		assert.strictEqual(peak, 1, "the second request waited for the first");
		assert.deepStrictEqual(lanes, [{ key: "nodividin", maxActive: 1 }, { key: "nodividin", maxActive: 1 }]);
	});

	test("the user starts a model from the catalog: model, then context; the progress runs until the picker lists it", async () => {
		fake.setOff(true);
		ui.picks.push(items => items.find(item => item.label === "Qwen4 35B"), items => items.find(item => item.label === "256K"));
		await service.startModel();
		assert.deepStrictEqual(startRequests().map(request => request.body), [{ model: "qwen4-35b", context: 262_144 }]);
		assert.deepStrictEqual(ui.shownPicks[0].items, ["Qwen4 35B | A3B · Q4_K_M", "Qwen3.8 27B | Dense · Q4_K_M", "NemoChonk Nano 95B | A7B · Q4_K_XL"]);
		const progress = ui.progresses.find(entry => entry.location === "notification");
		assert.strictEqual(progress?.title, "Starting Qwen4 35B (256K) on nodividin");
		assert.ok(progress?.messages.includes("loading the model"), JSON.stringify(progress?.messages));
		assert.ok(ui.messages.some(message => /Qwen4 35B is ready/.test(message.text)));
		const listed = await list();
		assert.deepStrictEqual(listed.map(model => model.id), ["nodividin::qwen4-35b"]);
		assert.match(listed[0].detail ?? "", /ctx 262144/);
		assert.deepStrictEqual(service.offers(), [], "nothing to start while it runs");
	});

	test("models and sizes come from the catalog; an unavailable size shows its reason and is not started", async () => {
		fake.catalog = { models: [{ id: "tiny-1b", name: "Tiny 1B", contexts: [
			{ size: 65_536, tokensPerSecond: 300, available: true },
			{ size: 131_072, available: false, reason: "not_installed" },
		] }] };
		ui.picks.push(items => items[0], items => items.find(item => item.label.includes("128K")));
		await service.startModel();
		assert.deepStrictEqual(ui.shownPicks.map(pick => pick.items), [
			["Tiny 1B"],
			["64K | about 300 tokens/s", "--Not available", "$(circle-slash) 128K | not installed"],
		]);
		assert.strictEqual(startRequests().length, 0);
	});

	test("a start the server does not allow is explained and never sent", async () => {
		fake.setOff(false, "launches_disabled");
		await service.startModel();
		assert.deepStrictEqual(ui.shownPicks, []);
		assert.deepStrictEqual(ui.messages, [{ level: "warn", text: "nodividin: The owner is using the GPUs." }]);
		assert.strictEqual(startRequests().length, 0);
		assert.match(service.offers()[0]?.detail ?? "", /The owner is using the GPUs/);
	});

	test("GPU_BUSY and ALREADY_RUNNING from the start are explained", async () => {
		fake.setOff(true);
		ui.picks.push(items => { fake.setOff(false, "gpu_busy"); return items[0]; }, items => items[0]);
		await service.startModel();
		assert.deepStrictEqual(ui.messages, [{ level: "warn", text: "The owner is using the GPUs, so nodividin models cannot be started right now." }]);

		fake.setOff(true);
		ui.messages.length = 0;
		ui.picks.push(items => { fake.setReady(); return items[0]; }, items => items[0]);
		await service.startModel();
		await waitFor(() => ui.messages.length > 0, "the message");
		assert.match(ui.messages[0].text, /^Somebody else started a nodividin model first; it is running now\. Qwen4 35B is in the model picker\.$/);
		assert.deepStrictEqual((await list()).map(model => model.id), ["nodividin::qwen4-35b"]);
	});

	test("stopping asks first, and only the person who started the model may", async () => {
		fake.setReady();
		await service.stopModel();
		assert.deepStrictEqual(ui.confirms, ["Stop Qwen4 35B?"]);
		assert.strictEqual(fake.runtime.state, "off");

		fake.setReady();
		fake.runtime.canStop = false;
		ui.confirms.length = 0;
		const before = fake.requests.filter(request => request.path === "/v1/runtime/stop").length;
		await service.stopModel();
		assert.deepStrictEqual(ui.confirms, []);
		assert.deepStrictEqual(ui.messages[ui.messages.length - 1], { level: "info", text: "Only the person who started the nodividin model can stop it." });
		assert.strictEqual(fake.requests.filter(request => request.path === "/v1/runtime/stop").length, before);
	});

	test("Quick Access reads the runtime only while it is on screen", async () => {
		fake.setOff(true);
		await service.refresh();
		const reads = () => fake.requests.filter(request => request.path === "/v1/runtime").length;
		const hidden = reads();
		await delay(100);
		assert.strictEqual(reads(), hidden, "hidden: no polling");
		service.setVisible(true);
		await delay(100);
		assert.ok(reads() >= hidden + 2, `visible: polled (${reads() - hidden} reads)`);
		service.setVisible(false);
		await delay(30);
		const stopped = reads();
		await delay(100);
		assert.strictEqual(reads(), stopped, "hidden again: polling stopped");
		assert.strictEqual(service.status().summary, "No model running");
	});
});

suite("nodividin Quick Access", () => {
const base: QuickAccessNodividinStatus = { enabled: true, access: "ok", summary: "No model running", detail: "", canStart: true, canStop: false, starting: false };
const rows = (item: QuickAccessItem) => (item.children ?? []).map(child => `${String(child.label)}|${String(child.description ?? "")}|${child.command?.command ?? ""}`);

test("a signed-out user is offered the sign-in, and nothing else", () => {
const item = buildNodividinItem({ ...base, access: "signedOut", summary: "Signed out", canStart: false });
assert.strictEqual(item.description, "Signed out");
assert.strictEqual(item.command?.command, "llamacpp.nodividin.signIn");
assert.deepStrictEqual(rows(item), ["Source|On|llamacpp.nodividin.toggle", "Sign In to nodividin|the account Remote uses|llamacpp.nodividin.signIn"]);
});

test("no access links the access page; an expired sign-in asks to sign in again", () => {
const denied = buildNodividinItem({ ...base, access: "denied", account: "tester@example.com", summary: "No API access", canStart: false });
assert.strictEqual(denied.command?.command, "llamacpp.nodividin.requestAccess");
assert.ok(rows(denied).includes("Request API Access|nodividin.ee/api|llamacpp.nodividin.requestAccess"));
assert.ok(rows(denied).includes("Account|tester@example.com|"));
const expired = buildNodividinItem({ ...base, access: "expired", summary: "Sign-in expired", canStart: false });
assert.strictEqual(expired.command?.command, "llamacpp.nodividin.signIn");
});

test("with access it shows the model line, the start when nothing runs and the stop for the starter", () => {
const idle = buildNodividinItem(base);
assert.strictEqual(idle.command?.command, "llamacpp.nodividin.startModel");
assert.deepStrictEqual(rows(idle), [
"Source|On|llamacpp.nodividin.toggle",
"Model|No model running|",
"Start a Model…||llamacpp.nodividin.startModel",
"Refresh||llamacpp.nodividin.refresh",
]);
const running = buildNodividinItem({ ...base, summary: "Qwen4 35B · 256K · idle", canStart: false, canStop: true });
assert.deepStrictEqual(rows(running), [
"Source|On|llamacpp.nodividin.toggle",
"Model|Qwen4 35B · 256K · idle|",
"Stop Model||llamacpp.nodividin.stopModel",
"Refresh||llamacpp.nodividin.refresh",
]);
const off = buildNodividinItem({ ...base, enabled: false });
assert.strictEqual(off.description, "Off");
assert.deepStrictEqual(rows(off), ["Source|Off|llamacpp.nodividin.toggle"]);
});
});