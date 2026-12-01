import * as assert from "node:assert";

import {
	blockingOpenCodeWindow,
	fetchOpenCodeUsage,
	isOpenCodeBase,
	isOpenCodeGoBase,
	isOpenCodeModelOffered,
	normalizeOpenCodeModelList,
	OPENCODE_GO_BASE_URL,
	OPENCODE_GO_USAGE_URL,
	openCodeHeaders,
	openCodeLimitMatch,
	parseOpenCodeCatalog,
	parseOpenCodeUsage,
	pickOpenCodeReasoningEffort,
} from "../api-providers/opencode";
import { followsSharedContext } from "../api-providers/api-provider-service";
import { openCodeUsageBalance, openCodeUsageFailure } from "../api-providers/balance";
import { findPreset } from "../api-providers/presets";
import { normalizeChatTokenUsage, mergeChatTokenUsage } from "../context/usage";
import { formatLimitNotice } from "../providers/limit-errors";
import { createReasoningConfigurationSchema } from "../reasoning";
import { getChatCompletionsEndpoint, getModelsEndpoint } from "../transport/openai-http";

/** Items shaped like GET https://opencode.ai/inference/go/v1/models (2026-12-01). */
const catalog = [
	{
		id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1017", type: "chat",
		modalities: { input: ["text", "image/jpeg", "image/png"], output: ["text"] },
		capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ["low", "high", "max"] } },
		limit: { context: 1_000_000, output: 384_000 },
		cost: { text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } } },
		go: { monthly_usage: { go: 100, "go-plus": 200 } },
	},
	{
		id: "glm-5.3", name: "GLM-5.3", type: "chat",
		modalities: { input: ["text"], output: ["text"] },
		capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ["low", "high", "max"] } },
		limit: { context: 1_000_000, output: 131_072 },
		go: { monthly_usage: { go: 200 } },
	},
	{
		id: "mimo-v2.6-flash", name: "MiMo-V2.6-Flash", type: "chat",
		modalities: { input: ["text", "audio/mpeg", "video/mp4"] },
		capabilities: { tools: { supported: true }, reasoning: { supported: true } },
		limit: { context: 1_048_576, output: 131_072 },
		go: { monthly_usage: { go: 60 } },
	},
	{
		id: "beam-free", name: "Beam Free", type: "chat",
		capabilities: { tools: { supported: true } },
		cost: { text: { input: { price: 0 }, output: { price: 0 } } },
		go: { monthly_usage: null },
	},
	{ id: "jev-1.14", type: "decision", capabilities: { tools: { supported: false } } },
	{ id: "text-embedding-3-small", type: "embedding" },
	{ id: "no-tools", type: "chat", capabilities: { tools: { supported: false } }, go: { monthly_usage: { go: 10 } } },
	{ id: "untyped", capabilities: { tools: { supported: true } }, go: { monthly_usage: { go: 10 } } },
	{ id: "tools-unknown", type: "chat", go: { monthly_usage: { go: 10 } } },
];

suite("OpenCode provider", () => {
	test("recognizes OpenCode Go and pay-as-you-go bases and leaves other hosts alone", () => {
		assert.strictEqual(isOpenCodeBase(OPENCODE_GO_BASE_URL), true);
		assert.strictEqual(isOpenCodeGoBase(OPENCODE_GO_BASE_URL), true);
		assert.strictEqual(isOpenCodeBase("https://opencode.ai/inference/openai/v1"), true);
		assert.strictEqual(isOpenCodeGoBase("https://opencode.ai/inference/openai/v1"), false);
		assert.strictEqual(isOpenCodeBase("https://opencode.ai/docs"), false);
		assert.strictEqual(isOpenCodeBase("http://opencode.ai/inference/go/openai/v1"), false);
		assert.strictEqual(isOpenCodeBase("https://openrouter.ai/api/v1"), false);
	});

	test("the OpenCode Go preset reaches the catalog and chat completions of Go", () => {
		const preset = findPreset("opencode-go");
		assert.ok(preset);
		assert.strictEqual(preset.protocol, "openai");
		assert.strictEqual(getModelsEndpoint(preset.baseUrl), "https://opencode.ai/inference/go/openai/v1/models");
		assert.strictEqual(getChatCompletionsEndpoint(preset.baseUrl), "https://opencode.ai/inference/go/openai/v1/chat/completions");
	});

	test("an OpenCode profile follows the shared working context like Cursor", () => {
		assert.strictEqual(followsSharedContext({ protocol: "openai", baseUrl: OPENCODE_GO_BASE_URL }), true);
		assert.strictEqual(followsSharedContext({ protocol: "openai", baseUrl: "https://opencode.ai/inference/openai/v1" }), true);
		assert.strictEqual(followsSharedContext({ protocol: "cursor", baseUrl: "https://api.cursor.com/v1" }), true);
		assert.strictEqual(followsSharedContext({ protocol: "openai", baseUrl: "https://openrouter.ai/api/v1" }), false);
	});

	test("sends the product's own User-Agent and a stable session per conversation", () => {
		const headers = openCodeHeaders("llama-vscode-chat/2.1.7 VSCode/1.143.1", "chat-42");
		assert.deepStrictEqual(headers, {
			"User-Agent": "SubHarness/2.1.7 (llama-vscode-chat/2.1.7 VSCode/1.143.1)",
			"x-opencode-session": "subharness-chat-42",
		});
		assert.strictEqual(openCodeHeaders("custom-agent", "chat-42")["User-Agent"], "SubHarness (custom-agent)");
		assert.strictEqual(openCodeHeaders("custom-agent", undefined)["x-opencode-session"], undefined);
		assert.strictEqual(openCodeHeaders("custom-agent", "  ")["x-opencode-session"], undefined);
	});

	test("the catalog keeps paid chat models with tools and reads their limits, levels and inputs", () => {
		const models = parseOpenCodeCatalog(catalog);
		assert.deepStrictEqual(models.map(model => model.id), ["deepseek-v4.1-flash", "glm-5.3", "mimo-v2.6-flash"]);
		assert.deepStrictEqual(models[0], {
			id: "deepseek-v4.1-flash",
			displayName: "DeepSeek V4.1 Flash 1017",
			contextLength: 1_000_000,
			maxOutputTokens: 384_000,
			reasoningEfforts: ["low", "high", "max"],
			capabilities: ["tools"],
			modalities: { vision: true, audio: false },
		});
		assert.strictEqual(models[1].modalities?.vision, false);
		assert.strictEqual(models[2].reasoningEfforts, undefined);
		assert.deepStrictEqual(models[2].modalities, { vision: false, audio: true });
	});

	test("only the configured models are offered; an empty list offers them all", () => {
		assert.deepStrictEqual(normalizeOpenCodeModelList(undefined), ["deepseek-v4.1-flash"]);
		assert.deepStrictEqual(normalizeOpenCodeModelList([" GLM-5.3 ", "glm-5.3", 7, ""]), ["glm-5.3"]);
		assert.deepStrictEqual(normalizeOpenCodeModelList([]), []);
		const offered = normalizeOpenCodeModelList(["deepseek-v4.1-flash"]);
		assert.strictEqual(isOpenCodeModelOffered("deepseek-v4.1-flash", offered), true);
		assert.strictEqual(isOpenCodeModelOffered("glm-5.3", offered), false);
		assert.strictEqual(isOpenCodeModelOffered("glm-5.3", []), true);
	});

	test("reasoning_effort uses the picked level when the model has it, otherwise the nearest one", () => {
		const efforts = ["low", "high", "max"];
		assert.strictEqual(pickOpenCodeReasoningEffort("high", "deep", efforts), "high");
		assert.strictEqual(pickOpenCodeReasoningEffort("max", "deep", efforts), "max");
		assert.strictEqual(pickOpenCodeReasoningEffort(undefined, "deep", efforts), "max");
		assert.strictEqual(pickOpenCodeReasoningEffort("medium", "balanced", efforts), "high");
		assert.strictEqual(pickOpenCodeReasoningEffort(undefined, "light", efforts), "low");
		assert.strictEqual(pickOpenCodeReasoningEffort(undefined, "auto", efforts), undefined);
		assert.strictEqual(pickOpenCodeReasoningEffort("none", "off", ["none", "low", "high"]), "none");
		assert.strictEqual(pickOpenCodeReasoningEffort("high", "deep", undefined), undefined);
	});

	test("the Thinking Effort picker lists the catalog's levels", () => {
		const schema = createReasoningConfigurationSchema("deepseek", ["low", "high", "max"]).properties.reasoningEffort;
		assert.deepStrictEqual(schema.enum, ["low", "high", "max"]);
		assert.strictEqual(schema.default, "high");
		const glm = createReasoningConfigurationSchema("llama", ["none", "minimal", "xhigh"]).properties.reasoningEffort;
		assert.deepStrictEqual(glm.enum, ["none", "minimal", "xhigh"]);
		assert.strictEqual(glm.default, "minimal");
		assert.ok(glm.enumDescriptions.every(text => text.length > 0));
		assert.deepStrictEqual(createReasoningConfigurationSchema("deepseek").properties.reasoningEffort.enum, ["high", "max"]);
	});
});

suite("OpenCode Go usage", () => {
	const body = {
		usage: {
			rolling: { status: "ok", percent: 30, resetsAt: "2026-11-21T15:00:00.000Z" },
			weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-11-23T00:00:00.000Z" },
			monthly: { status: "ok", percent: 50, resetsAt: "2026-12-01T00:00:00.000Z" },
		},
	};

	test("reads the three meters and picks the used-up window that resets last", () => {
		const windows = parseOpenCodeUsage(body);
		assert.deepStrictEqual(windows.map(window => [window.id, window.usedPercent, window.limited]), [
			["rolling", 30, false], ["weekly", 100, true], ["monthly", 50, false],
		]);
		assert.strictEqual(blockingOpenCodeWindow(windows)?.id, "weekly");
		assert.strictEqual(blockingOpenCodeWindow(windows.filter(window => window.id !== "weekly")), undefined);
		assert.deepStrictEqual(parseOpenCodeUsage({ usage: {} }), []);
		assert.deepStrictEqual(parseOpenCodeUsage("nope"), []);
		const match = openCodeLimitMatch(windows[1]);
		assert.strictEqual(match.provider, "opencode");
		assert.strictEqual(match.window, "weekly");
		assert.strictEqual(match.resetAt?.toISOString(), "2026-11-23T00:00:00.000Z");
		assert.strictEqual(openCodeLimitMatch(windows[0]).window, "5-hour");
	});

	test("the limit notice names OpenCode Go, the window and the reset", () => {
		const match = openCodeLimitMatch(parseOpenCodeUsage(body)[1]);
		const notice = formatLimitNotice("opencode", match, new Date("2026-11-22T12:00:00.000Z"));
		assert.match(notice, /^OpenCode Go weekly limit reached\. It resets at /);
		assert.match(notice, /No retry was made\.$/);
	});

	test("Quick Access shows every window and leads with the used-up one", () => {
		const info = openCodeUsageBalance(parseOpenCodeUsage(body));
		assert.strictEqual(info.label, "Go usage");
		assert.match(info.summary, /^Weekly limit used up/);
		assert.deepStrictEqual(info.rows?.map(row => row.id), ["rolling", "weekly", "monthly"]);
		assert.match(info.rows?.[0].summary ?? "", /^30% used/);
		assert.match(info.rows?.[1].summary ?? "", /^used up/);
		const open = openCodeUsageBalance(parseOpenCodeUsage({ usage: { rolling: { status: "ok", percent: 4 }, weekly: { status: "ok", percent: 12 } } }));
		assert.strictEqual(open.summary, "5h 4% · week 12%");
	});

	test("the chat's limits popup gets the windows labelled like Codex and Claude", () => {
		const info = openCodeUsageBalance(parseOpenCodeUsage(body));
		assert.deepStrictEqual(info.quotaWindows, [
			{ label: "5h", percent: 30, resetsAt: Date.parse("2026-11-21T15:00:00.000Z") },
			{ label: "Week", percent: 100, resetsAt: Date.parse("2026-11-23T00:00:00.000Z") },
			{ label: "Month", percent: 50, resetsAt: Date.parse("2026-12-01T00:00:00.000Z") },
		]);
		const limited = openCodeUsageBalance(parseOpenCodeUsage({ usage: { rolling: { status: "rate-limited", percent: 97 } } }));
		assert.strictEqual(limited.quotaWindows?.[0].percent, 100, "a rate-limited window shows as used up");
		assert.strictEqual(openCodeUsageFailure({ message: "offline" }).quotaWindows, undefined);
	});

	test("a refused usage read tells a missing subscription from a key without Usage access", () => {
		assert.strictEqual(openCodeUsageFailure({ status: 403, message: "OpenCode Go subscription required." }).summary, "No Go subscription");
		const restricted = openCodeUsageFailure({ status: 403, message: "Forbidden" });
		assert.strictEqual(restricted.summary, "Key cannot read usage");
		assert.match(restricted.tooltip, /Usage › Read/);
		assert.strictEqual(openCodeUsageFailure({ status: 401, message: "Unauthorized" }).summary, "Key rejected");
		assert.strictEqual(openCodeUsageFailure({ message: "offline" }).summary, "n/a");
	});

	test("fetches the meters with the key and explains a refusal", async () => {
		const calls: Array<{ url: string; headers: Record<string, string> }> = [];
		const ok = (async (url: string, init?: RequestInit) => {
			calls.push({ url, headers: init?.headers as Record<string, string> });
			return new Response(JSON.stringify(body), { status: 200 });
		}) as typeof fetch;
		const result = await fetchOpenCodeUsage("oc_sk_test", "llama-vscode-chat/2.1.7", ok);
		assert.strictEqual(result.ok, true);
		assert.strictEqual(calls[0].url, OPENCODE_GO_USAGE_URL);
		assert.strictEqual(calls[0].headers.Authorization, "Bearer oc_sk_test");
		assert.match(calls[0].headers["User-Agent"], /^SubHarness\/2\.1\.7/);

		const refused = (async () => new Response(JSON.stringify({
			type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." },
		}), { status: 403 })) as typeof fetch;
		assert.deepStrictEqual(await fetchOpenCodeUsage("oc_sk_test", "ua", refused), {
			ok: false, status: 403, message: "OpenCode Go subscription required.",
		});
		const broken = (async () => { throw new Error("offline"); }) as typeof fetch;
		assert.deepStrictEqual(await fetchOpenCodeUsage("oc_sk_test", "ua", broken), { ok: false, message: "offline" });
	});

	test("response usage reads OpenCode's cache reads, cost and allowance", () => {
		const usage = normalizeChatTokenUsage({
			prompt_tokens: 1200,
			completion_tokens: 300,
			cost: 0,
			opencode: { billing_source: "go", allowance: 0.0042, tokens: { input: 200, output: 300, cache_read: 1000 } },
		});
		assert.deepStrictEqual(usage, {
			prompt_tokens: 1200,
			completion_tokens: 300,
			total_tokens: 1500,
			prompt_tokens_details: { cached_tokens: 1000 },
			cost_usd: 0,
			allowance_usd: 0.0042,
		});
		const merged = mergeChatTokenUsage(usage!, { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11, allowance_usd: 0.001 });
		assert.strictEqual(merged.cost_usd, 0);
		assert.ok(Math.abs((merged.allowance_usd ?? 0) - 0.0052) < 1e-9);
	});
});
