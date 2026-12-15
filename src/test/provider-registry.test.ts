import * as assert from "node:assert";
import * as vscode from "vscode";
import { ProviderRegistry, ownsHttpModel, providerSourceId, STALE_CATALOG_MAX_MS, type ProviderSourceDefinition } from "../providers/provider-registry";
import { CompositeChatModelProvider } from "../composite-provider";
import { ProviderDirectory } from "../providers/provider-directory";

const token: vscode.CancellationToken = { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => undefined) };
function adapter(id: string, fail = false): vscode.LanguageModelChatProvider {
	return {
		provideLanguageModelChatInformation: async () => { if (fail) { throw new Error("offline"); } return [{ id, name: id, family: "test", version: "1", maxInputTokens: 100, maxOutputTokens: 10, capabilities: {} }]; },
		provideLanguageModelChatResponse: async () => undefined,
		provideTokenCount: async () => 17,
	};
}
const custom: ProviderSourceDefinition = { id: "example", label: "Example", description: "Registered SDK", kind: "api", mode: "subscription", enabledSetting: "enableExample" };

suite("Provider registry contracts", () => {
	test("drops unusable conversation IDs before provider routing and foreign-session cancellation without mutating caller options", async () => {
		const seen: unknown[] = [], foreign: unknown[] = [];
		const composite = new CompositeChatModelProvider([
			{ id: "http", ownsModel: () => true, provider: { ...adapter("primary::model"), provideLanguageModelChatResponse: async (_m, _messages, options) => { seen.push(options.modelOptions?._conversationId); } } },
			{ id: "example", ownsModel: () => false, provider: adapter("example::model"), onForeignRequest: async id => { foreign.push(id); } },
		]);
		const cases: Record<string, unknown>[] = [
			{ _conversationId: "native-chat" }, { _conversationId: " " }, { _conversationId: {} }, { _conversationId: "x".repeat(513) },
		];
		try {
			for (const modelOptions of cases) {
				const snapshot = JSON.stringify(modelOptions);
				await composite.provideLanguageModelChatResponse({ id: "primary::model" } as vscode.LanguageModelChatInformation, [],
					{ toolMode: vscode.LanguageModelChatToolMode.Auto, modelOptions }, { report: () => undefined }, token);
				assert.strictEqual(JSON.stringify(modelOptions), snapshot);
			}
			assert.deepStrictEqual(seen, ["native-chat", undefined, undefined, undefined]);
			assert.deepStrictEqual(foreign, seen);
		} finally { composite.dispose(); }
	});
	test("registers a new transport without a branch in Composite", async () => {
		const composite = new CompositeChatModelProvider([{ id: custom.id, source: custom, provider: adapter("example::model"), ownsModel: id => providerSourceId(id) === custom.id }]);
		try {
			const models = await composite.provideLanguageModelChatInformation({ silent: true }, token);
			assert.strictEqual(await composite.provideTokenCount(models[0], "text", token), 17);
			await composite.provideLanguageModelChatResponse(models[0], [], { toolMode: vscode.LanguageModelChatToolMode.Auto }, { report: () => undefined }, token);
		} finally { composite.dispose(); }
	});
	test("keeps failed discovery isolated and rejects unknown or ambiguous routes", async () => {
		const registry = new ProviderRegistry([{ id: "http", provider: adapter("primary::model"), ownsModel: ownsHttpModel }, { id: "example", provider: adapter("example::model", true), ownsModel: id => providerSourceId(id) === "example" }]);
		try {
			assert.deepStrictEqual((await registry.models({ silent: true }, token)).map(model => model.id), ["primary::model"]);
			assert.strictEqual(registry.resolve("api-profile::model").id, "http");
			assert.throws(() => registry.resolve("unknown::model"), /No registered provider/);
			assert.throws(() => new ProviderRegistry([{ id: "same", provider: adapter("one"), ownsModel: () => true }, { id: "same", provider: adapter("two"), ownsModel: () => true }]), /Duplicate provider/);
		} finally { registry.dispose(); }
	});
	test("a provider whose read fails keeps its last catalog for a while, and the log says why models go and return", async () => {
		let now = 1_000_000;
		let mode: "ok" | "fail" | "empty" = "ok";
		const changed = new vscode.EventEmitter<void>();
		const flaky: vscode.LanguageModelChatProvider = {
			...adapter("example::model"),
			onDidChangeLanguageModelChatInformation: changed.event,
			provideLanguageModelChatInformation: async () => {
				if (mode === "fail") { throw new Error("credentials file is being rewritten"); }
				return mode === "empty" ? [] : [{ id: "example::model", name: "Example", family: "test", version: "1", maxInputTokens: 100, maxOutputTokens: 10, capabilities: {} }];
			},
		};
		const events: { event: string; data: Record<string, unknown> }[] = [];
		const registry = new ProviderRegistry([{ id: "example", provider: flaky, ownsModel: () => false }], { log: (event, data) => events.push({ event, data }), now: () => now });
		// Each read is a fresh catalog: an adapter change drops the shared answer.
		const read = async () => { changed.fire(); return (await registry.models({ silent: true }, token)).map(model => model.id); };
		try {
			assert.deepStrictEqual(await read(), ["example::model"]);
			mode = "fail";
			now += 60_000;
			assert.deepStrictEqual(await read(), ["example::model"], "a failed read keeps the last catalog");
			assert.deepStrictEqual(events.map(entry => entry.event), ["models.provider_failed"]);
			assert.strictEqual(events[0].data.provider, "example");
			assert.strictEqual(events[0].data.stale, true);
			assert.match(String(events[0].data.message), /being rewritten/);
			await read();
			assert.strictEqual(events.length, 1, "a run of failures is logged once in five minutes");
			now += STALE_CATALOG_MAX_MS;
			assert.deepStrictEqual(await read(), [], "a catalog older than 30 minutes is not kept");
			assert.strictEqual(events.at(-1)?.data.stale, false);
			mode = "ok";
			assert.deepStrictEqual(await read(), ["example::model"]);
			mode = "empty";
			now += 1_000;
			assert.deepStrictEqual(await read(), [], "an empty answer is the provider's decision");
			assert.deepStrictEqual(events.at(-1), { event: "models.provider_emptied", data: { provider: "example", previous: 1 } });
			mode = "ok";
			now += 4_000;
			await read();
			assert.deepStrictEqual(events.at(-1), { event: "models.provider_restored", data: { provider: "example", models: 1, afterMs: 4_000 } });
		} finally { registry.dispose(); changed.dispose(); }
	});
	test("discovers status for a registered subscription source without provider-specific getters", async () => {
		const directory = new ProviderDirectory({ getSecret: async () => undefined, getApiProfiles: async () => [], getConfigValue: (_key, fallback) => fallback, getProviderSources: () => [custom], getSubscriptionStatuses: () => new Map([[custom.id, { state: "connected", summary: "Connected" }]]), probeIntervalMs: 0 });
		try { await directory.refresh(); assert.strictEqual(directory.stateOf(custom.id), "online"); } finally { directory.dispose(); }
	});
	test("invalidates catalog ownership when an adapter changes and disposes its subscriptions", async () => {
		const changed = new vscode.EventEmitter<void>(), implementation = { ...adapter("example::model"), onDidChangeLanguageModelChatInformation: changed.event };
		const registry = new ProviderRegistry([{ id: "example", provider: implementation, ownsModel: () => false }]);
		let updates = 0; registry.onDidChange(() => updates++);
		await registry.models({ silent: true }, token); assert.strictEqual(registry.resolve("example::model").id, "example");
		changed.fire(); assert.strictEqual(updates, 1); assert.throws(() => registry.resolve("example::model"), /No registered provider/);
		registry.dispose(); changed.fire(); assert.strictEqual(updates, 1); changed.dispose();
	});
});