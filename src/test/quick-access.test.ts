import * as assert from "assert";
import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";

import {
	formatEndpointLabel,
	formatProviderUsageLine,
	buildCocoItem,
	buildUpdateItem,
	LlamaQuickActionsProvider,
	type QuickAccessItem,
} from "../ui/quick-access";
import type { UpdateStatus } from "../update/extension-updater";
import type { ProviderUpdateStatus } from "../update/provider-updates";
import { resolveContextControlState } from "../ui/context-control";
import { setFollowedCodexContext } from "../context/provider-handoff";
import { emptyTokenUsageAggregate, emptyTokenUsageHistorySummary } from "../token-usage-history";
import { emptyUsageExperimentSummary } from "../usage-experiment";

function labelOf(item: QuickAccessItem): string {
	return typeof item.label === "string" ? item.label : item.label?.label ?? "";
}

async function getItems(
	provider: LlamaQuickActionsProvider,
	parent?: QuickAccessItem
): Promise<QuickAccessItem[]> {
	const result = await Promise.resolve(provider.getChildren(parent));
	return result ?? [];
}

/** Builds a provider that only varies the Codex rate-limit rows. */
function providerWithCodexUsageLimits(
	limits: readonly { label: string; description: string }[],
	codexSubscriptionUsage?: string
): LlamaQuickActionsProvider {
	return new LlamaQuickActionsProvider(
		() => undefined, () => undefined, () => 0,
		undefined, undefined, undefined, undefined, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined,
		() => codexSubscriptionUsage,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined,
		undefined, undefined, undefined, undefined, undefined, undefined, undefined,
		() => limits
	);
}

suite("quick access", () => {
	test("provides registered Coco recovery commands and accurate source and catalog status", () => {
		const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8")) as {
			contributes: { commands: Array<{ command: string }> };
		};
		const commands = new Set(manifest.contributes.commands.map(item => item.command));
		const item = buildCocoItem(true, {
			state: "connected", summary: "Connected", connection: "Azure SSO", modelCount: 24,
			thinkingLevels: ["Low", "Medium", "High"],
		}, 128_000);
		assert.strictEqual(item.description, "Connected");
		assert.strictEqual(item.children?.find(child => child.id?.endsWith(".connection"))?.description, "Azure SSO");
		assert.strictEqual(item.children?.find(child => child.id?.endsWith(".models"))?.description, "24 models");
		assert.ok(item.children?.every(child => child.command && commands.has(child.command.command)));
		const failed = buildCocoItem(true, { state: "unavailable", summary: "Connection failed", modelCount: 0 }, 128_000);
		assert.strictEqual(failed.description, "Connection failed");
		assert.ok(failed.children?.some(child => child.command?.command === "llamacpp.cocoSelectConnection"));
		const off = buildCocoItem(false, undefined, 128_000);
		assert.strictEqual(off.description, "Off");
		assert.strictEqual(off.children?.find(child => child.id?.endsWith(".source"))?.description, "Off");
	});

	test("formats endpoint labels without protocol noise", () => {
		assert.strictEqual(formatEndpointLabel("http://localhost:8000"), "localhost:8000");
		assert.strictEqual(formatEndpointLabel("https://api.deepseek.com/v1/"), "api.deepseek.com/v1");
		assert.strictEqual(formatEndpointLabel("not a URL"), "not a URL");
	});

	test("uses stable provider and settings groups instead of a flat command list", async () => {
		const provider = new LlamaQuickActionsProvider(
			() => "24.5 tok/s",
			() => ({ summary: "61.0% (30,000/49,152)", breakdown: "msg 20,000 + tools 2,000 + reserved 8,000" }),
			() => 3
		);
		const root = await getItems(provider);

		assert.deepStrictEqual(
			root.map(labelOf),
			["Providers", "Local LLM", "DeepSeek", "Codex", "Claude", "Coco", "Token Usage", "Usage Experiments", "Subagents", "Model Behavior", "Memory", "Diagnostics"]
		);
		assert.ok(root.every(item => item.collapsibleState === vscode.TreeItemCollapsibleState.Collapsed));
		assert.ok(root.every(item => item.id?.startsWith("llamacpp.quickAccess.")));
	});

	test("shows DeepSeek peak hours in local time with a peak marker", async () => {
	const provider = new LlamaQuickActionsProvider(
		() => undefined,
		() => undefined,
		() => 0
	);
	const deepSeek = (await getItems(provider)).find(item => labelOf(item) === "DeepSeek");
	assert.ok(deepSeek);
	assert.ok(typeof deepSeek.description === "string" && deepSeek.description.startsWith("V4 Pro"));
	const children = await getItems(provider, deepSeek);
	const peak = children.find(item => labelOf(item) === "Peak Hours");
	assert.ok(peak, "Peak Hours item must be present in the DeepSeek group");
	const peakDescription = typeof peak.description === "string" ? peak.description : "";
	assert.ok(peakDescription, "peak item must describe the current billing window");
	assert.ok(/(local)|(2×)|(½)/.test(peakDescription), `unexpected peak description: ${peakDescription}`);
	assert.ok(typeof peak.tooltip === "string" && peak.tooltip.includes("16:00 UTC"));
});

test("opens centralized API provider management from Quick Access", async () => {
		const provider = new LlamaQuickActionsProvider(
			() => undefined,
			() => undefined,
			() => 0,
			() => undefined,
			() => undefined,
			() => 0,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => [],
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => [],
			() => emptyTokenUsageHistorySummary(),
			() => emptyUsageExperimentSummary(),
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => 0,
			() => ({ total: 3, enabled: 2 })
		);
		const apiProviders = (await getItems(provider)).find(item => labelOf(item) === "Providers");
		assert.strictEqual(apiProviders?.description, "2/3 active");
		const manage = (await getItems(provider, apiProviders)).find(item => labelOf(item) === "Providers Manager");
		assert.strictEqual(manage?.command?.command, "llamacpp.openApiProviders");
	});

	test("shows the model-switch context budget next to the shared context", async () => {
		const provider = new LlamaQuickActionsProvider(() => undefined, () => undefined, () => 0);
		const apiProviders = (await getItems(provider)).find(item => labelOf(item) === "Providers");
		const switchBudget = (await getItems(provider, apiProviders)).find(item => labelOf(item) === "Context on Model Switch");
		assert.ok(switchBudget);
		assert.strictEqual(switchBudget.description, "250.0K");
		assert.strictEqual(switchBudget.command?.command, "llamacpp.openContextControl");
		assert.match(String(switchBudget.tooltip), /newest turns/);
	});

	test("keeps detailed diagnostics inside the collapsed group", async () => {
		const provider = new LlamaQuickActionsProvider(
			() => "24.5 tok/s",
			() => ({ summary: "61.0%", breakdown: "msg 20K + tools 2K + reserved 8K" }),
			() => 0,
			() => "75.0% (75/100)",
			() => "4 turns / cache 75%",
		);
		const diagnostics = (await getItems(provider)).find(item => labelOf(item) === "Diagnostics");
		assert.ok(diagnostics);

		const children = await getItems(provider, diagnostics);
		// The group row already shows the throughput; its tooltip keeps the full values.
		assert.ok(!children.some(item => labelOf(item) === "Throughput"));
		assert.ok(String(diagnostics.tooltip).includes("Throughput: 24.5 tok/s"));
		assert.ok(children.some(item => labelOf(item) === "Context Usage"));
		assert.ok(!children.some(item => labelOf(item) === "Subscription Tokens"), "it opened the same Live Report");
		const logs = children.find(item => labelOf(item) === "Logs");
		assert.deepStrictEqual(logs?.children?.map(labelOf), ["Latest Log", "Logs Folder", "Copy Latest Log Path", "File Logging", "Stream Logging"]);
		const statusBar = children.find(item => labelOf(item) === "Status Bar");
		assert.deepStrictEqual(statusBar?.children?.map(item => item.command?.command), ["llamacpp.togglePerformanceStatusBar", "llamacpp.toggleContextUsageStatusBar"]);
		assert.ok(!children.some(item => labelOf(item) === "Prompt Cache"));
		const usage = (await getItems(provider)).find(item => labelOf(item) === "Token Usage");
		assert.ok(String(usage?.tooltip).includes("Last local cache snapshot: 75.0% (75/100)"));
		assert.strictEqual(children.find(item => labelOf(item) === "Live Report")?.description, "4 turns / cache 75%");
		assert.strictEqual(
			children.find(item => labelOf(item) === "Live Report")?.command?.command,
			"llamacpp.openSessionReport"
		);
		assert.ok(!children.some(item => labelOf(item) === "Context Breakdown"));
		assert.ok(!children.some(item => labelOf(item) === "Run Health Check"));
		assert.strictEqual(
			children.find(item => labelOf(item) === "Context Usage")?.tooltip,
			"msg 20K + tools 2K + reserved 8K"
		);
	});

	test("exposes knowledge verification with the other model controls", async () => {
		const provider = new LlamaQuickActionsProvider(() => undefined, () => undefined, () => 0);
		const modelBehavior = (await getItems(provider)).find(item => labelOf(item) === "Model Behavior");
		assert.ok(modelBehavior);

		const children = await getItems(provider, modelBehavior);
		const knowledge = children.find(item => labelOf(item) === "Knowledge Verification");
		assert.ok(knowledge);
		assert.strictEqual(knowledge.command?.command, "llamacpp.setKnowledgeMode");
		const compactionTarget = children.find(item => labelOf(item) === "Compaction Target");
		assert.ok(compactionTarget);
		assert.strictEqual(compactionTarget.description, "75% retained");
		assert.strictEqual(compactionTarget.command?.command, "llamacpp.setCompactionTargetRatio");
	});

	test("shows expired memory separately with estimated context tokens", async () => {
		const provider = new LlamaQuickActionsProvider(
			() => undefined,
			() => undefined,
			() => 5,
			() => undefined,
			() => undefined,
			() => 2,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => [],
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => [],
			() => emptyTokenUsageHistorySummary(),
			() => emptyUsageExperimentSummary(),
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => 5000
		);
		const memory = (await getItems(provider)).find(item => labelOf(item) === "Memory");
		assert.strictEqual(memory?.description, "5 entries / 2 expired · ~5.0K tokens context");
	});

	test("shows workspace-visible memory entries with the total entry count", async () => {
		const provider = new LlamaQuickActionsProvider(
			() => undefined,
			() => undefined,
			() => 3,
			() => undefined,
			() => undefined,
			() => 0,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => [],
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => [],
			() => emptyTokenUsageHistorySummary(),
			() => emptyUsageExperimentSummary(),
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => 2100,
			() => ({ total: 0, enabled: 0 }),
			() => undefined,
			() => 51
		);
		const memory = (await getItems(provider)).find(item => labelOf(item) === "Memory");
		assert.strictEqual(memory?.description, "3 entries (of 51) · ~2.1K tokens context");
	});

	test("shows separate Claude subscription limit windows", async () => {
		const provider = new LlamaQuickActionsProvider(
			() => undefined,
			() => undefined,
			() => 0,
			() => undefined,
			() => undefined,
			() => 0,
			() => undefined,
			() => "Connected (Max)",
			() => undefined,
			() => undefined,
			() => [
				{ id: "fiveHour", label: "Session Limit (5h)", description: "42% used / resets 11/10/2026, 3:00:00 PM" },
				{ id: "sevenDay", label: "Weekly Limit", description: "87% used / resets 11/14/2026, 9:00:00 AM" },
				{ id: "sevenDayOpus", label: "Weekly Opus Limit", description: "12% used" },
			]
		);
		const claude = (await getItems(provider)).find(item => labelOf(item) === "Claude");
		assert.ok(claude);

		// Same layout as Codex: one row per window, the reset moment on its own child row.
		const children = await getItems(provider, claude);
		assert.ok(!children.some(item => labelOf(item) === "Subscription Limits"));
		const fiveHour = children.find(item => labelOf(item) === "Session Limit (5h)");
		assert.strictEqual(fiveHour?.description, "42% used");
		assert.strictEqual(fiveHour?.collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
		assert.strictEqual(
			(await getItems(provider, fiveHour)).find(item => labelOf(item) === "Next Reset")?.description,
			"11/10/2026, 3:00:00 PM"
		);
		const weekly = children.find(item => labelOf(item) === "Weekly Limit");
		assert.strictEqual(weekly?.description, "87% used");
		assert.strictEqual((await getItems(provider, weekly)).find(item => labelOf(item) === "Next Reset")?.description, "11/14/2026, 9:00:00 AM");
		const opus = children.find(item => labelOf(item) === "Weekly Opus Limit");
		assert.strictEqual(opus?.description, "12% used");
		assert.deepStrictEqual(await getItems(provider, opus), [], "a window without a reset time has no child row");
		assert.strictEqual(fiveHour?.command?.command, "llamacpp.claudeShowStatus");
	});

	test("shows a Claude usage placeholder before the first limit report", async () => {
		const claude = (await getItems(new LlamaQuickActionsProvider({}))).find(item => labelOf(item) === "Claude");
		assert.ok(claude);
		const placeholder = claude.children?.find(item => labelOf(item) === "Usage Limit");
		assert.strictEqual(placeholder?.description, "No data yet");
	});

	test("merges rows that repeated another row or opened the same action", async () => {
		const provider = new LlamaQuickActionsProvider({
			getCodexStatus: () => "Connected (Plus)",
			getClaudeStatus: () => "Connected (Max)",
			getCodexAccounts: () => [{ id: "", label: "Default", active: true, state: "connected", summary: "Connected (Plus)" }],
		});
		const roots = await getItems(provider);
		const child = (root: string, label: string) => roots.find(item => labelOf(item) === root)?.children?.find(item => labelOf(item) === label);
		const labels = (root: string) => roots.find(item => labelOf(item) === root)?.children?.map(labelOf) ?? [];

		assert.ok(!labels("Codex").includes("Account"), "the Codex status lives on ChatGPT Accounts");
		assert.strictEqual(child("Codex", "ChatGPT Accounts")?.command?.command, "llamacpp.codexShowStatus");
		assert.ok(String(child("Codex", "ChatGPT Accounts")?.tooltip).startsWith("Connected (Plus)"));
		const codexSettings = child("Codex", "Settings")?.children?.map(labelOf) ?? [];
		assert.deepStrictEqual(codexSettings, ["Subscription Source", "Deferred Tools", "Cache Keep-Alive", "Ignore usage-limit pause"]);

		assert.ok(!labels("Claude").includes("Account Controls"));
		assert.deepStrictEqual(child("Claude", "Account")?.children?.map(labelOf), ["Subscription Source", "Sign In"]);
		assert.strictEqual(child("Claude", "Account")?.command?.command, "llamacpp.claudeShowStatus");

		assert.strictEqual(child("Local LLM", "Endpoint")?.command?.command, "llamacpp.setLocalServerUrl");
		assert.ok(!labels("Local LLM").includes("Connection"));
		assert.strictEqual(child("DeepSeek", "Endpoint & API Key")?.command?.command, "llamacpp.configureDeepSeek");
		assert.ok(!labels("DeepSeek").includes("Connection"));

	});

	test("opens provider context sliders from Claude and Codex quick access", async () => {
		const provider = new LlamaQuickActionsProvider(() => undefined, () => undefined, () => 0);
		const roots = await getItems(provider);
		const deepSeek = roots.find(item => labelOf(item) === "DeepSeek");
		const claude = roots.find(item => labelOf(item) === "Claude");
		const codex = roots.find(item => labelOf(item) === "Codex");
		const local = roots.find(item => labelOf(item) === "Local LLM");
		assert.ok(deepSeek && claude && codex && local);

		const deepSeekLimit = (await getItems(provider, deepSeek)).find(item => labelOf(item) === "Maximum Context");
		const deepSeekOutput = (await getItems(provider, deepSeek)).find(item => labelOf(item) === "Max Output");
		const claudeLimit = (await getItems(provider, claude)).find(item => labelOf(item) === "Working Context");
		const localOutput = (await getItems(provider, local)).find(item => labelOf(item) === "Max Output");
		assert.strictEqual(deepSeekLimit?.description, "258.4K");
		assert.strictEqual(deepSeekLimit?.command?.command, "llamacpp.openContextControl");
		assert.strictEqual(deepSeekOutput?.description, "70.0K");
		assert.strictEqual(deepSeekOutput?.command?.command, "llamacpp.openContextControl");
		const semanticCompaction = (await getItems(provider, deepSeek)).find(item => labelOf(item) === "AI Compaction Summaries");
		assert.strictEqual(semanticCompaction?.description, "Off");
		assert.strictEqual(semanticCompaction?.command?.command, "llamacpp.toggleDeepSeekCompactionSummary");
		assert.strictEqual(claudeLimit?.description, "258.4K shared / 1M max");
		assert.strictEqual(claudeLimit?.command?.command, "llamacpp.openContextControl");
		const codexTarget = (await getItems(provider, codex)).find(item => labelOf(item) === "Working Context");
		assert.strictEqual(codexTarget?.description, "258.4K shared");
		assert.strictEqual(codexTarget?.command?.command, "llamacpp.openContextControl");
		assert.strictEqual(localOutput?.description, "32.8K");
		assert.strictEqual(localOutput?.command?.command, "llamacpp.openSettings");
		assert.ok(!(await getItems(provider, local)).some(item => labelOf(item) === "Maximum Context"));
	});

	test("shows live usage limits and DeepSeek balance near the providers", async () => {
		const provider = new LlamaQuickActionsProvider(
			() => undefined, () => undefined, () => 0,
			() => undefined, () => undefined, () => 0,
			() => "Connected (Max)", () => "Connected (Pro)",
			() => undefined, () => undefined, () => [],
			() => undefined, () => undefined, () => undefined, () => undefined,
			() => "87% used / resets 2.08 14:00",
			() => [], () => emptyTokenUsageHistorySummary(), () => emptyUsageExperimentSummary(),
			() => "110.00 CNY",
			() => 87,
			() => "2.08 14:00",
			() => undefined,
			() => 20,
			() => "7.08 21:45",
			() => 0,
			() => ({ total: 0, enabled: 0 }),
			() => undefined,
			() => undefined,
			async () => [],
			() => [
				{ label: "Session Limit (5h)", description: "87% used · resets 2.08 14:00" },
				{ label: "Weekly Limit", description: "20% used · resets 7.08 21:45" },
			]
		);
		const roots = await getItems(provider);
		const deepSeek = roots.find(item => labelOf(item) === "DeepSeek");
		const codex = roots.find(item => labelOf(item) === "Codex");
		const claude = roots.find(item => labelOf(item) === "Claude");
		assert.ok(deepSeek && codex && claude);

		// The usage limit and reset time are visible directly on the provider row.
		assert.strictEqual(codex.description, "Connected (Max): 87% R:2.08 14:00");
		assert.strictEqual(claude.description, "Connected (Pro): 20% R:7.08 21:45");

		const balance = (await getItems(provider, deepSeek)).find(item => labelOf(item) === "Balance");
		assert.strictEqual(balance?.description, "110.00 CNY");

		// Limit rows keep the short used summary on the parent row and show the
		// reset moment on an indented child row, so the reset time is not cut off.
		const fiveHour = (await getItems(provider, codex)).find(item => labelOf(item) === "Session Limit (5h)");
		assert.strictEqual(fiveHour?.description, "87% used");
		assert.strictEqual(
			(await getItems(provider, fiveHour)).find(item => labelOf(item) === "Next Reset")?.description,
			"2.08 14:00"
		);
		const weekly = (await getItems(provider, codex)).find(item => labelOf(item) === "Weekly Limit");
		assert.strictEqual(weekly?.description, "20% used");
		assert.strictEqual(
			(await getItems(provider, weekly)).find(item => labelOf(item) === "Next Reset")?.description,
			"7.08 21:45"
		);

		// Claude cache keep-alive toggle is visible and defaults to on.
		const keepAlive = (await getItems(provider, claude)).find(item => labelOf(item) === "Cache Keep-Alive");
		assert.strictEqual(keepAlive?.description, "On (every 45 min, up to 2 h idle)");
		assert.strictEqual(keepAlive?.command?.command, "llamacpp.toggleClaudeCacheKeepAlive");
	});

	test("offers per-account Codex sign-in, switching, adding and removal", async () => {
		const provider = new LlamaQuickActionsProvider({
			getCodexAccounts: () => [
				{ id: "", label: "Default", active: true, state: "connected", summary: "Connected (Plus)" },
				{ id: "work", label: "Work", active: false, state: "signedOut", summary: "Sign in required" },
			],
		});
		const codex = (await getItems(provider)).find(item => labelOf(item) === "Codex");
		assert.ok(codex);
		const accounts = (await getItems(provider, codex)).find(item => labelOf(item) === "ChatGPT Accounts");
		assert.ok(accounts, "the accounts group is present even with one account, so a second one can be added");
		assert.strictEqual(accounts.description, "Active: Default · 2 total");

		const children = await getItems(provider, accounts);
		assert.deepStrictEqual(children.map(labelOf), ["Default", "Work", "Add Account…"]);
		const add = children.find(item => labelOf(item) === "Add Account…");
		assert.strictEqual(add?.command?.command, "llamacpp.addCodexAccount");

		const work = children.find(item => labelOf(item) === "Work");
		assert.ok(work);
		assert.strictEqual(work.command?.command, "llamacpp.selectCodexAccount");
		assert.deepStrictEqual(work.command?.arguments, [{ accountId: "work" }]);
		const workChildren = await getItems(provider, work);
		assert.deepStrictEqual(workChildren.map(labelOf), ["Sign In", "Sign Out", "Remove Account"]);
		assert.strictEqual(workChildren[0].command?.command, "llamacpp.codexAccountSignIn");
		assert.strictEqual(workChildren[2].command?.command, "llamacpp.removeCodexAccount");

		const primary = children.find(item => labelOf(item) === "Default");
		assert.ok(primary);
		const primaryChildren = await getItems(provider, primary);
		assert.deepStrictEqual(primaryChildren.map(labelOf), ["Sign In Again", "Sign Out"],
			"the built-in account cannot be removed");
	});

	test("offers per-account Claude sign-in, switching, adding and removal", async () => {
		const provider = new LlamaQuickActionsProvider({
			getClaudeAccounts: () => [
				{ id: "", label: "Default", active: true, state: "connected", summary: "Connected (Max)" },
				{ id: "work", label: "Work", active: false, state: "signedOut", summary: "Not signed in" },
			],
		});
		const claude = (await getItems(provider)).find(item => labelOf(item) === "Claude");
		assert.ok(claude);
		const accounts = (await getItems(provider, claude)).find(item => labelOf(item) === "Claude Accounts");
		assert.ok(accounts, "the accounts group appears when a second subscription exists");
		assert.strictEqual(accounts.description, "Active: Default · 2 total");
		assert.strictEqual(accounts.command?.command, "llamacpp.claudeShowStatus");

		const children = await getItems(provider, accounts);
		assert.deepStrictEqual(children.map(labelOf), ["Default", "Work", "Add Account…"]);
		const add = children.find(item => labelOf(item) === "Add Account…");
		assert.strictEqual(add?.command?.command, "llamacpp.addClaudeAccount");

		const work = children.find(item => labelOf(item) === "Work");
		assert.ok(work);
		assert.strictEqual(work.command?.command, "llamacpp.selectClaudeAccount");
		assert.deepStrictEqual(work.command?.arguments, [{ accountId: "work" }]);
		const workChildren = await getItems(provider, work);
		assert.deepStrictEqual(workChildren.map(labelOf), ["Sign In", "Sign Out", "Remove Account"]);
		assert.strictEqual(workChildren[0].command?.command, "llamacpp.claudeAccountSignIn");
		assert.deepStrictEqual(workChildren[0].command?.arguments, [{ accountId: "work" }]);
		assert.strictEqual(workChildren[1].command?.command, "llamacpp.claudeAccountSignOut");
		assert.strictEqual(workChildren[2].command?.command, "llamacpp.removeClaudeAccount");

		const primary = children.find(item => labelOf(item) === "Default");
		assert.ok(primary);
		assert.deepStrictEqual((await getItems(provider, primary)).map(labelOf), ["Sign In Again", "Sign Out"],
			"the built-in account cannot be removed");
		// Today's Account row stays, so the subscription source and the active login stay reachable.
		const status = (await getItems(provider, claude)).find(item => labelOf(item) === "Account");
		assert.ok(status);
		assert.deepStrictEqual((await getItems(provider, status)).map(labelOf), ["Subscription Source", "Sign In"]);
	});

	test("offers only the add row with the single built-in Claude account", async () => {
		const provider = new LlamaQuickActionsProvider({
			getClaudeAccounts: () => [{ id: "", label: "Default", active: true, state: "connected", summary: "Connected (Max)" }],
		});
		const claude = (await getItems(provider)).find(item => labelOf(item) === "Claude");
		assert.ok(claude);
		const children = await getItems(provider, claude);
		assert.ok(!children.some(item => labelOf(item) === "Claude Accounts"), "the group is only needed for two accounts");
		const add = children.find(item => labelOf(item) === "Add Claude Account…");
		assert.strictEqual(add?.command?.command, "llamacpp.addClaudeAccount");
		assert.ok(children[children.length - 1]?.id?.endsWith(".claude.accounts.add"), "the add row is appended to today's Claude rows");
		assert.deepStrictEqual(children.slice(0, 2).map(labelOf), ["Account", "Working Context"]);
	});

	test("keeps the Codex Usage Limit row as an endpoint fallback only", async () => {
		// Mirrors the duplicated sidebar seen with a live Plus plan: the explicit
		// Session/Weekly rows already carry percent used and reset time.
		const withLimits = providerWithCodexUsageLimits(
			[
				{ label: "Session Limit (5h)", description: "100% used · resets 9/17/2026, 2:45:00 PM" },
				{ label: "Weekly Limit", description: "43% used · resets 9/23/2026, 2:04:49 PM" },
			],
			"5h · 100% used · resets 9/17/2026, 2:45:00 PM"
		);
		const codex = (await getItems(withLimits)).find(item => labelOf(item) === "Codex");
		assert.ok(codex);
		const labels = (await getItems(withLimits, codex)).map(labelOf);
		assert.ok(labels.includes("Session Limit (5h)"));
		assert.ok(labels.includes("Weekly Limit"));
		assert.ok(
			!labels.includes("Usage Limit"),
			"the fallback must not duplicate the explicit Session/Weekly rows"
		);

		// Fallback still renders when the endpoint returns no window data.
		const withoutLimits = providerWithCodexUsageLimits([], "5h · 100% used · resets 9/17/2026, 2:45:00 PM");
		const fallbackCodex = (await getItems(withoutLimits)).find(item => labelOf(item) === "Codex");
		assert.ok(fallbackCodex);
		const fallback = (await getItems(withoutLimits, fallbackCodex))
			.find(item => labelOf(item) === "Usage Limit");
		assert.ok(fallback, "the fallback row must appear when the endpoint returns no windows");
		assert.ok(
			typeof fallback.description === "string" && fallback.description.includes("100% used"),
			"the fallback must show the raw subscription usage summary"
		);
	});

	test("formats provider usage lines with and without a reset time", () => {
		assert.strictEqual(
			formatProviderUsageLine("Connected (Plus)", 70, "2.08 17:25"),
			"Connected (Plus): 70% R:2.08 17:25"
		);
		assert.strictEqual(formatProviderUsageLine("Connected (Plus)", 70, undefined), "Connected (Plus): 70%");
		assert.strictEqual(formatProviderUsageLine("Connected", undefined, "2.08 17:25"), "Connected");
	});

	test("caps context control values to real provider bounds", () => {
		const values = new Map<string, unknown>([
			["codexWorkingContextTarget", 500_000],
			["codexContextLength", 400_000],
			["deepSeekContextLength", 2_000_000],
			["deepSeekDefaultMaxOutputTokens", 500_000],
		]);
		const configuration = { get: <T>(key: string, fallback?: T) => values.has(key) ? values.get(key) as T : fallback };
		const codexMetrics = { modelId: "gpt-5.6-sol", contextWindowTokens: 258_400, updatedAt: Date.now() };
		const state = resolveContextControlState(configuration, codexMetrics);
		// The legacy Codex target is the shared limit while sharedContextLength is unset;
		// Claude follows the same shared limit.
		assert.strictEqual(state.sharedTarget, 500_000);
		assert.strictEqual(state.claudeTarget, 500_000);
		assert.strictEqual(state.codexTarget, 258_400);
		assert.strictEqual(state.codexMaximum, 258_400);
		assert.strictEqual(state.codexMaximumObserved, true);
		assert.strictEqual(state.deepSeekContextTarget, 1_048_576);
		assert.strictEqual(state.deepSeekMaxOutputTarget, 393_216);
		values.set("sharedContextLength", 2_000_000);
		const capped = resolveContextControlState(configuration, codexMetrics);
		assert.strictEqual(capped.sharedTarget, 1_048_576);
		assert.strictEqual(capped.claudeTarget, 967_000);
		assert.strictEqual(capped.codexTarget, 258_400);
	});

	test("shows Codex model windows and follows Sol when enabled", () => {
		const values = new Map<string, unknown>([["sharedContextLength", 440_921]]);
		const configuration = { get: <T>(key: string, fallback?: T) => values.has(key) ? values.get(key) as T : fallback };
		const codex = {
			followTarget: { modelId: "gpt-6.1-sol", reason: "latestSol" as const },
			models: [
				{ modelId: "gpt-6-sol", window: 258_400, source: "server" as const },
				{ modelId: "gpt-6.1-sol", window: 475_000, source: "catalog" as const },
				{ modelId: "unlisted", window: 600_000, source: "fallback" as const },
			],
		};
		try {
			setFollowedCodexContext({ modelId: "gpt-6.1-sol", window: 475_000 });
			const manual = resolveContextControlState(configuration, undefined, codex);
			assert.strictEqual(manual.followCodex, false);
			assert.strictEqual(manual.sharedTarget, 440_921);
			assert.strictEqual(manual.codexMaximum, 475_000);
			assert.strictEqual(manual.codexMaximumSource, "catalog");
			assert.strictEqual(manual.codexTarget, 440_921);
			assert.deepStrictEqual(manual.codexLargest, codex.models[1], "the fallback setting is not a Codex maximum");
			values.set("sharedContextFollowCodex", true);
			const followed = resolveContextControlState(configuration, undefined, codex);
			assert.strictEqual(followed.followCodex, true);
			assert.strictEqual(followed.sharedTarget, 475_000);
			assert.strictEqual(followed.manualSharedTarget, 440_921);
			assert.strictEqual(followed.followedCodexModelId, "gpt-6.1-sol");
			assert.strictEqual(followed.followedCodexReason, "latestSol");
			assert.strictEqual(followed.codexTarget, 475_000);
			assert.strictEqual(followed.claudeTarget, 475_000);
		} finally {
			setFollowedCodexContext(undefined);
		}
	});

	test("uses the Sol catalog window before any Codex request", () => {
		const values = new Map<string, unknown>([["sharedContextLength", 440_921], ["sharedContextFollowCodex", true]]);
		const configuration = { get: <T>(key: string, fallback?: T) => values.has(key) ? values.get(key) as T : fallback };
		const codex = {
			followTarget: { modelId: "gpt-6.1-sol", reason: "latestSol" as const },
			models: [{ modelId: "gpt-6.1-sol", window: 475_000, source: "catalog" as const }],
		};
		try {
			setFollowedCodexContext({ modelId: "gpt-6.1-sol", window: 475_000 });
			const state = resolveContextControlState(configuration, undefined, codex);
			assert.strictEqual(state.codexMaximum, 475_000, "not the 258.4k fallback setting");
			assert.strictEqual(state.codexMaximumSource, "catalog");
			assert.strictEqual(state.sharedTarget, 475_000);
			assert.strictEqual(state.followedCodexReason, "latestSol");
		} finally {
			setFollowedCodexContext(undefined);
		}
	});

	test("moves the same last-request metrics into Token Usage for every provider", async () => {
		const metrics = {
			modelId: "qwen3-coder",
			inputTokens: 2_000,
			outputTokens: 500,
			cachedInputTokens: 1_000,
			contextUsedTokens: 20_000,
			contextWindowTokens: 100_000,
		};
		const provider = new LlamaQuickActionsProvider(
			() => undefined, () => undefined, () => 0,
			() => undefined, () => undefined, () => 0,
			() => "Connected", () => "Connected", () => undefined, () => undefined, () => [],
			() => metrics, () => metrics, () => metrics, () => metrics
		);
		const roots = await getItems(provider);
		const usage = roots.find(item => labelOf(item) === "Token Usage");
		assert.ok(usage);
		for (const label of ["Local / Qwen", "DeepSeek", "Codex", "Claude"]) {
			const group: QuickAccessItem | undefined = (await getItems(provider, usage)).find(item => labelOf(item) === label);
			assert.ok(group);
			const lastRequest: QuickAccessItem | undefined = (await getItems(provider, group)).find(item => labelOf(item) === "Last Request");
			assert.ok(lastRequest);
			const children = await getItems(provider, lastRequest);
			assert.strictEqual(children.find(item => labelOf(item) === "Tokens (last)")?.description, "2.0K in · 500 out");
			assert.strictEqual(children.find(item => labelOf(item) === "Prompt Cache")?.description, "50.0% · 1.0K/2.0K");
			assert.strictEqual(children.find(item => labelOf(item) === "Context")?.description, "20.0% · 20.0K/100.0K");
		}
		for (const label of ["Local LLM", "DeepSeek", "Codex", "Claude"]) {
			const group = roots.find(item => labelOf(item) === label);
			assert.ok(group);
			assert.ok(!(await getItems(provider, group)).some(item => labelOf(item).startsWith("Tokens (")));
		}
	});

	test("labels active estimated metrics as live", async () => {
		const metrics = {
			modelId: "gpt-test",
			phase: "running" as const,
			estimated: true,
			inputTokens: 126_000,
			outputTokens: 320,
			cachedInputTokens: 125_000,
			contextUsedTokens: 126_320,
			contextWindowTokens: 258_400,
		};
		const provider = new LlamaQuickActionsProvider(
			() => undefined, () => undefined, () => 0,
			() => undefined, () => undefined, () => 0,
			() => "Connected", () => "Connected", () => undefined, () => undefined, () => [],
			() => undefined, () => undefined, () => metrics, () => undefined
		);
		const usage = (await getItems(provider)).find(item => labelOf(item) === "Token Usage");
		assert.ok(usage);
		const codex = (await getItems(provider, usage)).find(item => labelOf(item) === "Codex");
		assert.ok(codex);
		const current = (await getItems(provider, codex)).find(item => labelOf(item) === "Current Request");
		assert.ok(current);
		const children = await getItems(provider, current);
		assert.strictEqual(children.find(item => labelOf(item) === "Tokens (live)")?.description, "~126.0K in · ~320 out");
		assert.strictEqual(children.find(item => labelOf(item) === "Prompt Cache")?.description, "~99.2% · ~125.0K/~126.0K");
		assert.ok(String(children.find(item => labelOf(item) === "Context")?.description).startsWith("~48.9%"));
	});

	test("shows provider-specific today and weekly cache statistics", async () => {
		const history = emptyTokenUsageHistorySummary();
		Object.assign(history.today.providers.codex, {
			requests: 2,
			inputTokens: 3_000,
			outputTokens: 500,
			cachedInputTokens: 2_400,
			cacheEligibleInputTokens: 3_000,
			cacheReportedRequests: 2,
			reasoningOutputTokens: 200,
		});
		Object.assign(history.week.providers.codex, {
			requests: 8,
			inputTokens: 10_000,
			outputTokens: 2_000,
			cachedInputTokens: 7_000,
			cacheEligibleInputTokens: 10_000,
			cacheReportedRequests: 8,
		});
		const provider = new LlamaQuickActionsProvider(
			() => undefined, () => undefined, () => 0,
			() => undefined, () => undefined, () => 0,
			() => "Connected", () => "Connected", () => undefined, () => undefined, () => [],
			() => undefined, () => undefined, () => undefined, () => undefined, () => undefined,
			() => [], () => history
		);
		const usage = (await getItems(provider)).find(item => labelOf(item) === "Token Usage");
		assert.ok(usage);
		const codex = (await getItems(provider, usage)).find(item => labelOf(item) === "Codex");
		assert.ok(codex);
		const periods = await getItems(provider, codex);
		const today = periods.find(item => labelOf(item) === "Today");
		const week = periods.find(item => labelOf(item) === "Last 7 Days");
		assert.strictEqual(today?.description, "3.0K in · 500 out · cache 80.0% · 600 uncached");
		assert.strictEqual(week?.description, "10.0K in · 2.0K out · cache 70.0% · 3.0K uncached");
		const todayDetails = await getItems(provider, today);
		assert.strictEqual(todayDetails.find(item => labelOf(item) === "Cache Hit")?.description, "80.0% · 2.4K/3.0K");
		assert.strictEqual(todayDetails.find(item => labelOf(item) === "Uncached Input")?.description, "600");
		assert.strictEqual(todayDetails.find(item => labelOf(item) === "Zero Cache Reads")?.description, "0/2");
		assert.strictEqual(todayDetails.find(item => labelOf(item) === "Reasoning Output")?.description, "200");
	});

	test("shows matched experiment savings and separate child-provider usage", async () => {
		const baselineCodex = Object.assign(emptyTokenUsageAggregate(), {
			requests: 1,
			inputTokens: 1_000,
			outputTokens: 200,
			cachedInputTokens: 400,
			cacheEligibleInputTokens: 1_000,
			cacheReportedRequests: 1,
		});
		const delegatedCodex = Object.assign(emptyTokenUsageAggregate(), {
			requests: 1,
			inputTokens: 500,
			outputTokens: 100,
			cachedInputTokens: 300,
			cacheEligibleInputTokens: 500,
			cacheReportedRequests: 1,
		});
		const delegatedLocal = Object.assign(emptyTokenUsageAggregate(), {
			requests: 2,
			inputTokens: 800,
			outputTokens: 160,
		});
		const baseline = {
			id: "baseline-1",
			label: "bundle-vsix",
			variant: "baseline" as const,
			startedAt: 1,
			stoppedAt: 2,
			providers: { codex: baselineCodex },
			models: { "codex::gpt-test": baselineCodex },
		};
		const delegated = {
			id: "delegated-1",
			label: "bundle-vsix",
			variant: "delegated" as const,
			startedAt: 3,
			stoppedAt: 4,
			providers: { codex: delegatedCodex, local: delegatedLocal },
			models: { "codex::gpt-test": delegatedCodex, "local::qwen": delegatedLocal },
		};
		const provider = new LlamaQuickActionsProvider(
			() => undefined, () => undefined, () => 0,
			() => undefined, () => undefined, () => 0,
			() => undefined, () => undefined, () => undefined, () => undefined, () => [],
			() => undefined, () => undefined, () => undefined, () => undefined, () => undefined,
			() => [], () => emptyTokenUsageHistorySummary(), () => ({
				active: undefined,
				latestBaseline: baseline,
				latestDelegated: delegated,
				comparison: {
					totalSavingsPercent: 50,
					inputSavingsPercent: 50,
					uncachedInputSavingsPercent: 66.666,
					outputSavingsPercent: 50,
					delegatedCacheHitPercent: 60,
					baselineCodex,
					delegatedCodex,
					delegatedChildProviders: { local: delegatedLocal },
				},
			})
		);
		const experiments = (await getItems(provider)).find(item => labelOf(item) === "Usage Experiments");
		assert.strictEqual(experiments?.description, "Codex 50.0% saved");
		const children = await getItems(provider, experiments);
		const comparison = children.find(item => labelOf(item) === "Codex Comparison");
		assert.strictEqual(comparison?.description, "50.0% saved");
		assert.ok(children.some(item => labelOf(item) === "Latest Baseline"));
		assert.ok(children.some(item => labelOf(item) === "Latest Delegated"));
		assert.strictEqual(children.find(item => labelOf(item) === "Export Report")?.command?.command, "llamacpp.exportUsageExperiment");
		const comparisonDetails = await getItems(provider, comparison);
		assert.strictEqual(comparisonDetails.find(item => labelOf(item) === "Uncached Input")?.description, "66.7% saved");
		assert.ok(comparisonDetails.some(item => labelOf(item) === "Delegated Local / Qwen"));
	});

	test("groups advertised subagent models by provider", async () => {
		const provider = new LlamaQuickActionsProvider(
			() => undefined, () => undefined, () => 0,
			() => undefined, () => undefined, () => 0,
			() => undefined, () => undefined, () => undefined, () => undefined, () => [],
			() => undefined, () => undefined, () => undefined, () => undefined, () => undefined,
			() => [{
				id: "deepseek-v4-pro",
				label: "DeepSeek V4 Pro",
				provider: "deepseek",
				defaultEffort: "high",
				useWhen: "Focused complex tasks",
				availability: "unavailable",
				availabilityReason: "5-hour limit 100%",
				unavailableUntil: "2026-07-19T10:50:00.000Z",
			}]
		);
		const agents = (await getItems(provider)).find(item => labelOf(item) === "Subagents");
		assert.ok(agents);
		const deepSeek = (await getItems(provider, agents)).find(item => labelOf(item) === "DeepSeek");
		assert.ok(deepSeek);
		const models = await getItems(provider, deepSeek);
		assert.strictEqual(models[0].description, "Unavailable · auto reasoning");
		assert.strictEqual(models[0].command?.command, "llamacpp.openSubagents");
		assert.strictEqual(agents.command?.command, "llamacpp.openSubagents", "a click on Subagents opens the page");
		assert.strictEqual(agents.description, "1 on the list");
		assert.ok(String(models[0].tooltip).includes("Focused complex tasks"));
		assert.ok(String(models[0].tooltip).includes("5-hour limit 100%"));
		assert.ok(String(models[0].tooltip).includes("Available after:"));
	});

	test("hides enabled-but-offline providers and restores them when online", async () => {
		const stateMap: Record<string, string | undefined> = { local: "offline", deepseek: "offline", coco: "offline" };
		const provider = new LlamaQuickActionsProvider(
			() => undefined,
			() => undefined,
			() => 0,
			() => undefined,
			() => undefined,
			() => 0,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => [],
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => [],
			() => emptyTokenUsageHistorySummary(),
			() => emptyUsageExperimentSummary(),
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => undefined,
			() => 0,
			() => ({ total: 0, enabled: 0 }),
			(key: string) => (stateMap[key] as "offline" | "online" | undefined)
		);

		const labels = (await getItems(provider)).map(labelOf);
		assert.ok(!labels.includes("Local LLM"), "offline Local LLM must be hidden");
		assert.ok(!labels.includes("DeepSeek"), "offline DeepSeek must be hidden");
		assert.ok(labels.includes("Codex"), "healthy Codex must stay visible");
		assert.ok(labels.includes("Claude"), "healthy Claude must stay visible");
		assert.ok(labels.includes("Coco"), "Coco recovery controls must stay visible when offline");
		assert.ok(labels.includes("Providers"), "Providers group must stay visible for offline reasons");

		stateMap.local = "online";
		const recovered = (await getItems(provider)).map(labelOf);
		assert.ok(recovered.includes("Local LLM"), "Local LLM must reappear when online");
	});

	test("shows provider runtime updates inside the SubHarness group", () => {
		const base: UpdateStatus = { currentVersion: "2.2.7", mode: "notify", checking: false, installing: false, available: false, lastCheckAt: 1_000 };
		const providers: ProviderUpdateStatus = {
			mode: "notify", lastCheckAt: 1_000, checking: false, updating: false, reloadNeeded: false,
			updates: [
				{ kind: "extension", id: "anthropic.claude-code", name: "Claude Code", installed: "2.1.327", latest: "2.1.346" },
				{ kind: "codexCli", id: "codex-cli", name: "Codex CLI", installed: "0.171.0", latest: "0.177.4" },
			],
		};
		const item = buildUpdateItem(base, 2 * 3_600_000, providers);
		assert.strictEqual(item.description, "v2.2.7 · up to date · provider updates");
		const providerItem = item.children?.find(child => labelOf(child) === "Provider Updates");
		assert.ok(providerItem);
		assert.strictEqual(providerItem.description, "2 available");
		assert.strictEqual(providerItem.command?.command, "llamacpp.updateProviders");
		assert.match(String(providerItem.tooltip), /Claude Code 2\.1\.327 → 2\.1\.346/);
		assert.match(String(providerItem.tooltip), /Codex CLI 0\.171\.0 → 0\.177\.4/);

		const reload = buildUpdateItem(base, 2 * 3_600_000, { ...providers, updates: [], reloadNeeded: true });
		const reloadItem = reload.children?.find(child => labelOf(child) === "Provider Updates");
		assert.strictEqual(reloadItem?.description, "reload to finish");
		assert.strictEqual(reloadItem?.command?.command, "workbench.action.reloadWindow");

		const off = buildUpdateItem(base, 2 * 3_600_000, { ...providers, mode: "off", updates: [] });
		const offItem = off.children?.find(child => labelOf(child) === "Provider Updates");
		assert.strictEqual(offItem?.description, "up to date · off");
		assert.strictEqual(offItem?.command?.command, "llamacpp.checkProviderUpdates");
	});
});
