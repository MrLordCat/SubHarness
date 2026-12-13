import * as assert from "assert";
import { Script } from "node:vm";

import type { ModelInfoLike } from "../chat/shared/model-groups";
import type { SubagentCandidate, SubagentModelProfile, SubagentModelSettings } from "../subagent-guidance";
import { buildSubagentManagerState, renderSubagentManagerHtml } from "../ui/subagent-manager";

function candidate(
	profile: Partial<SubagentModelProfile> = {},
	overrides: Partial<Omit<SubagentCandidate, "profile">> = {}
): SubagentCandidate {
	const resolved: SubagentModelProfile = {
		id: "codex::gpt-6-luna",
		label: "GPT-6-Luna (Codex)",
		provider: "codex",
		useWhen: "Fast and affordable: small steps",
		...profile,
	};
	return {
		profile: resolved,
		enabled: true,
		defaultEnabled: true,
		defaultUseWhen: resolved.useWhen,
		isNew: false,
		...overrides,
	};
}

const lunaModel: ModelInfoLike = {
	id: "codex::gpt-6-luna",
	name: "GPT-6-Luna (Codex)",
	maxInputTokens: 128_000,
	configurationSchema: {
		properties: {
			reasoningEffort: { enum: ["low", "high", "xhigh"], default: "high" },
		},
	},
};

suite("subagent manager", () => {
	test("joins candidates with reasoning levels from the chat catalog", () => {
		const luna = candidate(
			{ useWhen: "Custom Luna text" },
			{ enabled: false, defaultEnabled: true, defaultUseWhen: "Provider Luna text", isNew: true }
		);
		const deepSeek = candidate(
			{ id: "deepseek::deepseek-v4-flash", label: "DeepSeek V4.1 Flash", provider: "deepseek", useWhen: "DeepSeek text" },
			{ enabled: true, defaultEnabled: true, isNew: false }
		);
		const settings: SubagentModelSettings = {
			"GPT-6-Luna (Codex)": { enabled: false, useWhen: "Custom Luna text", reasoning: "low" },
			"Retired model": { enabled: false },
		};

		const state = buildSubagentManagerState([luna, deepSeek], settings, [lunaModel]);

		assert.strictEqual(state.configured, true);
		assert.deepStrictEqual(state.rows.map(row => row.label), ["GPT-6-Luna (Codex)", "DeepSeek V4.1 Flash"]);

		const lunaRow = state.rows[0];
		assert.strictEqual(lunaRow.id, "codex::gpt-6-luna");
		assert.strictEqual(lunaRow.provider, "codex");
		assert.strictEqual(lunaRow.providerLabel, "Codex");
		assert.strictEqual(lunaRow.enabled, false);
		assert.strictEqual(lunaRow.defaultEnabled, true);
		assert.strictEqual(lunaRow.isNew, true);
		assert.strictEqual(lunaRow.useWhen, "Custom Luna text");
		assert.strictEqual(lunaRow.defaultUseWhen, "Provider Luna text");
		assert.strictEqual(lunaRow.customUseWhen, true);
		assert.strictEqual(lunaRow.reasoning, "low");
		assert.deepStrictEqual(lunaRow.levels, [
			{ value: "low", label: "Low" },
			{ value: "high", label: "High" },
			{ value: "xhigh", label: "Xhigh" },
		]);
		assert.strictEqual(lunaRow.autoLevel, "xhigh", "Codex subagents take the deepest level unless the user picks one");
		assert.strictEqual(lunaRow.availability, "unknown");

		const deepSeekRow = state.rows[1];
		assert.strictEqual(deepSeekRow.providerLabel, "DeepSeek");
		assert.deepStrictEqual(deepSeekRow.levels, [], "a model no catalog lists has no reasoning levels");
		assert.strictEqual(deepSeekRow.autoLevel, undefined);
		assert.strictEqual(deepSeekRow.customUseWhen, false);
		assert.strictEqual(deepSeekRow.reasoning, undefined);

		assert.deepStrictEqual(state.missing, [{ label: "Retired model", enabled: false }]);
	});

	test("keeps candidate order and carries availability details", () => {
		const unavailable = candidate(
			{
				id: "claude::opus",
				label: "Opus",
				provider: "claude",
				availability: "unavailable",
				availabilityReason: "Limit used up",
				unavailableUntil: "2026-12-14T00:00:00.000Z",
			},
			{ enabled: false }
		);
		const local = candidate({
			id: "local::qwen",
			label: "Qwen",
			provider: "local",
			availability: "available",
		});

		const state = buildSubagentManagerState([unavailable, local], {}, []);

		assert.strictEqual(state.configured, false, "descriptions alone do not fix the on/off list");
		assert.deepStrictEqual(state.rows.map(row => row.label), ["Opus", "Qwen"]);
		assert.strictEqual(state.rows[0].providerLabel, "Claude");
		assert.strictEqual(state.rows[0].enabled, false);
		assert.strictEqual(state.rows[0].availability, "unavailable");
		assert.strictEqual(state.rows[0].availabilityReason, "Limit used up");
		assert.strictEqual(state.rows[0].unavailableUntil, "2026-12-14T00:00:00.000Z");
		assert.strictEqual(state.rows[1].providerLabel, "Local");
		assert.strictEqual(state.rows[1].availability, "available");
		assert.deepStrictEqual(state.missing, []);
	});

	test("labels every provider for the group headings", () => {
		const providers = [
			candidate({ id: "local::qwen", label: "Qwen", provider: "local" }),
			candidate({ id: "deepseek::flash", label: "Flash", provider: "deepseek" }),
			candidate({ id: "codex::luna", label: "Luna", provider: "codex" }),
			candidate({ id: "claude::sonnet", label: "Sonnet", provider: "claude" }),
			candidate({ id: "api::gpt", label: "API GPT", provider: "api" }),
		];

		const state = buildSubagentManagerState(providers, {}, []);

		assert.deepStrictEqual(state.rows.map(row => row.providerLabel), ["Local", "DeepSeek", "Codex", "Claude", "API"]);
	});

	test("renders a CSP page with the embedded state escaped against script break-out", () => {
		const hostile = "x</script><script>alert(1)</script>";
		const state = buildSubagentManagerState(
			[candidate({ label: hostile, useWhen: "Use </script> carefully" })],
			{},
			[]
		);

		const html = renderSubagentManagerHtml(state, "vscode-webview://test");

		assert.match(
			html,
			/default-src 'none'; style-src vscode-webview:\/\/test 'unsafe-inline'; script-src 'nonce-[^']+';/
		);
		const nonce = html.match(/script-src 'nonce-([^']+)'/)?.[1];
		assert.ok(nonce, "the page must carry a nonce");
		assert.ok(html.includes(`<script nonce="${nonce}">`), "the script must use the nonce");

		assert.ok(!html.includes(hostile), "a label must not reach the document as markup");
		assert.ok(!html.includes("</script><script>alert(1)</script>"));
		assert.strictEqual((html.match(/<script/g) ?? []).length, 1, "the page has one script element");
		assert.strictEqual((html.match(/<\/script>/g) ?? []).length, 1, "the embedded state cannot close the script element");
		assert.ok(html.includes("\\u003c/script"), "the label is escaped inside the embedded state");

		assert.match(html, /id="filter"/);
		assert.match(html, /id="reset"/);
		assert.match(html, /id="rows"/);
		assert.match(html, /id="missing"/);

		const embedded = html.match(/const initialState = (.*);/)?.[1];
		assert.ok(embedded, "the state should be embedded for the first render");
		const parsed = JSON.parse(embedded) as typeof state;
		assert.strictEqual(parsed.rows[0].label, hostile, "the escaped state still parses back to the original text");
	});

	test("describes the default list and the new models waiting on an explicit list", () => {
		const defaults = renderSubagentManagerHtml(
			buildSubagentManagerState([candidate()], {}, []),
			"vscode-webview://test"
		);
		assert.ok(defaults.includes("Your first change fixes the list"));
		assert.ok(defaults.includes("paid API models are off"));

		const configured = buildSubagentManagerState(
			[candidate({}, { isNew: true })],
			{ "GPT-6-Luna (Codex)": { enabled: true } },
			[]
		);
		const configuredHtml = renderSubagentManagerHtml(configured, "vscode-webview://test");
		assert.ok(configuredHtml.includes("Models that appear later stay off until you add them."));
		assert.ok(configuredHtml.includes("new models are waiting below."));
	});

	test("renders an embedded script that parses", () => {
		const html = renderSubagentManagerHtml(
			buildSubagentManagerState([candidate()], {}, [lunaModel]),
			"vscode-webview://test"
		);
		const script = html.match(/<script nonce="[^"]*">([\s\S]*?)<\/script>/)?.[1];
		assert.ok(script, "expected an embedded manager script");
		assert.doesNotThrow(() => new Script(script));
	});
});
