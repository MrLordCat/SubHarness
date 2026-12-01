import * as assert from "node:assert";
import * as vscode from "vscode";
import { OPENCODE_GO_BASE_URL } from "../api-providers/opencode";
import { LlamaCppChatModelProvider } from "../llama-provider";
import type { LimitMatch } from "../providers/limit-errors";
import { parseLimitSignal } from "../providers/limit-signal";

class MemorySecrets implements vscode.SecretStorage {
	private readonly values = new Map<string, string>();
	get(key: string): Thenable<string | undefined> { return Promise.resolve(this.values.get(key)); }
	store(key: string, value: string): Thenable<void> { this.values.set(key, value); return Promise.resolve(); }
	delete(key: string): Thenable<void> { this.values.delete(key); return Promise.resolve(); }
	keys(): Thenable<string[]> { return Promise.resolve([...this.values.keys()]); }
	onDidChange = new vscode.EventEmitter<vscode.SecretStorageChangeEvent>().event;
}

interface Internals {
	getModelSources: () => Promise<unknown[]>;
	getRuntimeContextLengthWithCache: () => Promise<number | undefined>;
	getAnyCachedModels: () => unknown[] | undefined;
	acquireChatRequestSlot: () => Promise<{ release: () => void; waitMs: number }>;
	sendChatCompletion: (serverUrl: string, headers: Record<string, string>, body: Record<string, unknown>) => Promise<Response>;
	processStreamingResponse: (body: unknown, progress: vscode.Progress<vscode.LanguageModelResponsePart>) => Promise<void>;
	openCodeBlockingLimit: () => Promise<LimitMatch | undefined>;
	serverTokenCounter: { countChatPrompt: () => Promise<number | undefined>; clear: () => void };
}

const model = {
	id: "api-oc::deepseek-v4.1-flash",
	name: "DeepSeek V4.1 Flash 1017 (OpenCode Go)",
	family: "deepseek",
	version: "1",
	maxInputTokens: 200_000,
	maxOutputTokens: 8_192,
	capabilities: {},
} as unknown as vscode.LanguageModelChatInformation;

suite("OpenCode requests", () => {
	let provider: LlamaCppChatModelProvider;
	let internals: Internals;
	let sent: Array<{ headers: Record<string, string>; body: Record<string, unknown> }>;
	let tokenCounts: number;

	setup(() => {
		provider = new LlamaCppChatModelProvider(new MemorySecrets(), "llama-vscode-chat/2.1.7 VSCode/1.143.1");
		internals = provider as unknown as Internals;
		sent = [];
		tokenCounts = 0;
		internals.getModelSources = async () => [{
			key: "api-oc", label: "OpenCode Go", serverUrl: OPENCODE_GO_BASE_URL, apiKey: "oc_sk_test",
			protocol: "openai", familyOverride: "auto", contextLengthFallback: 131_072,
		}];
		internals.getRuntimeContextLengthWithCache = async () => undefined;
		internals.getAnyCachedModels = () => [{ id: "deepseek-v4.1-flash", contextLength: 1_000_000, reasoningEfforts: ["low", "high", "max"] }];
		internals.acquireChatRequestSlot = async () => ({ release: () => undefined, waitMs: 0 });
		internals.serverTokenCounter = { countChatPrompt: async () => { tokenCounts++; return 100; }, clear: () => undefined };
		internals.processStreamingResponse = async (_body, progress) => { progress.report(new vscode.LanguageModelTextPart("answer")); };
	});

	teardown(() => provider.disposeCursorTransport());

	const ask = async (): Promise<vscode.LanguageModelResponsePart[]> => {
		const parts: vscode.LanguageModelResponsePart[] = [];
		await provider.provideLanguageModelChatResponse(
			model,
			[vscode.LanguageModelChatMessage.User("hello")],
			{ modelOptions: { reasoningEffort: "high", _conversationId: "chat-1" }, tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
			{ report: part => parts.push(part) },
			new vscode.CancellationTokenSource().token
		);
		return parts;
	};

	test("a request names its session, the product and the picked reasoning level", async () => {
		internals.sendChatCompletion = async (_serverUrl, headers, body) => {
			sent.push({ headers: { ...headers }, body: JSON.parse(JSON.stringify(body)) as Record<string, unknown> });
			return new Response(new ReadableStream<Uint8Array>({ start: controller => controller.close() }), { status: 200 });
		};
		await ask();
		assert.strictEqual(sent.length, 1);
		assert.strictEqual(sent[0].headers["x-opencode-session"], "subharness-chat-1");
		assert.match(sent[0].headers["User-Agent"], /^SubHarness\/2\.1\.7 /);
		assert.strictEqual(sent[0].headers.Authorization, "Bearer oc_sk_test");
		assert.strictEqual(sent[0].body.model, "deepseek-v4.1-flash");
		assert.strictEqual(sent[0].body.reasoning_effort, "high");
		assert.strictEqual(sent[0].body.chat_template_kwargs, undefined, "no llama.cpp fields");
		assert.strictEqual(tokenCounts, 0, "OpenCode has no /apply-template to count tokens with");
	});

	test("a subagent run has its own session and runs at high reasoning", async () => {
		internals.sendChatCompletion = async (_serverUrl, headers, body) => {
			sent.push({ headers: { ...headers }, body: JSON.parse(JSON.stringify(body)) as Record<string, unknown> });
			return new Response(new ReadableStream<Uint8Array>({ start: controller => controller.close() }), { status: 200 });
		};
		await provider.provideLanguageModelChatResponse(
			model,
			[vscode.LanguageModelChatMessage.User("hello")],
			{ modelOptions: { _subagentInvocationId: "chat-subagent-7" }, tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto },
			{ report: () => undefined },
			new vscode.CancellationTokenSource().token
		);
		assert.strictEqual(sent[0].headers["x-opencode-session"], "subharness-chat-subagent-7");
		assert.strictEqual(sent[0].body.reasoning_effort, "high");
	});

	test("a subagent run keys its own requests together and keeps that state in memory only", async () => {
		const scopeInternals = provider as unknown as {
			cachePrefixScope: (modelId: string, options: vscode.ProvideLanguageModelChatResponseOptions) => string | undefined;
			cachePrefixSnapshots: Map<string, { requestId: string }>;
			pendingPrefixSnapshots: Map<string, unknown>;
		};
		const options = (modelOptions: Record<string, unknown>) => ({ modelOptions, tools: [], toolMode: vscode.LanguageModelChatToolMode.Auto });
		const run = scopeInternals.cachePrefixScope(model.id, options({ _subagentInvocationId: "run-1", _conversationId: "chat-1" }));
		assert.ok(run, "a subagent run has a cache scope");
		assert.notStrictEqual(run, scopeInternals.cachePrefixScope(model.id, options({ _conversationId: "chat-1" })), "not the parent chat's");
		assert.notStrictEqual(run, scopeInternals.cachePrefixScope(model.id, options({ _subagentInvocationId: "run-2" })));

		internals.sendChatCompletion = async () => new Response(new ReadableStream<Uint8Array>({ start: controller => controller.close() }), { status: 200 });
		const step = (text: string) => provider.provideLanguageModelChatResponse(
			model,
			[vscode.LanguageModelChatMessage.User(text)],
			options({ _subagentInvocationId: "run-1" }),
			{ report: () => undefined },
			new vscode.CancellationTokenSource().token
		);
		await step("task");
		const runKey = (id: string) => [...scopeInternals.cachePrefixSnapshots.keys()].find(key => key.endsWith(`\0subagent\0${id}`));
		const stored = runKey("run-1");
		assert.ok(stored, "the first step leaves a prefix snapshot for the next one to compare against");
		const first = scopeInternals.cachePrefixSnapshots.get(stored)?.requestId;
		await step("task");
		const second = scopeInternals.cachePrefixSnapshots.get(stored)?.requestId;
		assert.ok(second && second !== first, "the second step compared against and replaced the first");
		assert.strictEqual(scopeInternals.pendingPrefixSnapshots.has(stored), false, "nothing is queued for disk");

		for (let index = 2; index <= 9; index++) {
			await provider.provideLanguageModelChatResponse(model, [vscode.LanguageModelChatMessage.User("task")],
				options({ _subagentInvocationId: `run-${index}` }), { report: () => undefined }, new vscode.CancellationTokenSource().token);
		}
		assert.strictEqual(runKey("run-1"), undefined, "the oldest run is forgotten after eight newer ones");
		assert.ok(runKey("run-9"));
	});

	test("a used-up Go window ends the request with a limit notice and refuses the next one at once", async () => {
		const resetAt = new Date(Date.now() + 3 * 3_600_000);
		internals.openCodeBlockingLimit = async () => ({ provider: "opencode", window: "weekly", resetAt, reason: "usage limit" });
		internals.sendChatCompletion = async () => {
			sent.push({ headers: {}, body: {} });
			return new Response(JSON.stringify({ type: "error", error: { type: "RateLimitError", message: "Usage limit reached" } }), { status: 429 });
		};
		const first = await ask();
		assert.strictEqual(sent.length, 1, "a used-up window is not retried");
		const signal = first.map(parseLimitSignal).find(value => value !== undefined);
		assert.ok(signal, "the chat gets a limit signal to wait for the reset");
		assert.strictEqual(signal.provider, "OpenCode Go");
		assert.strictEqual(signal.window, "weekly");
		assert.strictEqual(signal.resetAt, resetAt.getTime());
		assert.ok(first.some(part => part instanceof vscode.LanguageModelTextPart && /^OpenCode Go weekly limit reached\./.test(part.value)));
		assert.strictEqual(provider.openCodeLimit()?.window, "weekly");

		const second = await ask();
		assert.strictEqual(sent.length, 1, "the next request is refused without reaching OpenCode");
		assert.ok(second.some(part => part instanceof vscode.LanguageModelTextPart && /limit reached/.test(part.value)));
	});

	test("pay-as-you-go credits are not gated by Go's usage meters", async function () {
		this.timeout(15_000); // an ordinary 429 keeps its two short transient retries
		internals.getModelSources = async () => [{
			key: "api-oc", label: "OpenCode", serverUrl: "https://opencode.ai/inference/openai/v1", apiKey: "oc_sk_test",
			protocol: "openai", familyOverride: "auto", contextLengthFallback: 131_072,
		}];
		let meterReads = 0;
		internals.openCodeBlockingLimit = async () => { meterReads++; return { provider: "opencode", window: "weekly", reason: "usage limit" }; };
		internals.sendChatCompletion = async (_serverUrl, headers) => {
			sent.push({ headers: { ...headers }, body: {} });
			return new Response(JSON.stringify({ error: { message: "Too many requests" } }), { status: 429 });
		};
		await assert.rejects(ask(), /429/);
		assert.strictEqual(meterReads, 0);
		assert.strictEqual(provider.openCodeLimit(), undefined);
		assert.strictEqual(sent[0].headers["x-opencode-session"], "subharness-chat-1", "the session header still goes to every OpenCode base");
	});

	test("a refusal that is not a limit keeps OpenCode's explanation", async () => {
		internals.openCodeBlockingLimit = async () => undefined;
		internals.sendChatCompletion = async () => new Response(JSON.stringify({
			type: "error", error: { type: "ForbiddenError", message: "Model deepseek-v4.1-flash is not available in your workspace regions." },
		}), { status: 403 });
		await assert.rejects(ask(), /403.*OpenCode: Model deepseek-v4\.1-flash is not available in your workspace regions\./s);
		assert.strictEqual(provider.openCodeLimit(), undefined);
	});
});
