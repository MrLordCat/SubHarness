import * as assert from "assert";
import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";

import {
	formatEndpointLabel,
	formatProviderUsageLine,
	buildCocoItem,
	buildRemoteItem,
	buildUpdateItem,
	LlamaQuickActionsProvider,
	type QuickAccessItem,
} from "../ui/quick-access";
import type { UpdateStatus } from "../update/extension-updater";
import type { ProviderUpdateStatus } from "../update/provider-updates";
import type { ProviderSnapshot } from "../providers/provider-snapshot";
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

async function rootItem(provider: LlamaQuickActionsProvider, label: string): Promise<QuickAccessItem> {
	const item = (await getItems(provider)).find(candidate => labelOf(candidate) === label);
	assert.ok(item, `missing root ${label}`);
	return item;
}

async function childByLabel(provider: LlamaQuickActionsProvider, parent: QuickAccessItem, label: string): Promise<QuickAccessItem> {
	const item = (await getItems(provider, parent)).find(candidate => labelOf(candidate) === label);
	assert.ok(item, `missing child ${label}`);
	return item;
}

async function providerGroup(provider: LlamaQuickActionsProvider, label: string): Promise<QuickAccessItem> {
	return childByLabel(provider, await rootItem(provider, "Providers"), label);
}

/** Builds a provider that only varies the Codex rate-limit rows. */
function providerWithCodexUsageLimits(
	limits: readonly { label: string; description: string }[],
	codexSubscriptionUsage?: string
): LlamaQuickActionsProvider {
	return new LlamaQuickActionsProvider({
		getCodexSubscriptionUsage: () => codexSubscriptionUsage,
		getCodexUsageLimits: () => limits,
	});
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
		assert.strictEqual(item.command?.command, "llamacpp.cocoShowStatus");
		assert.strictEqual(item.children?.find(child => child.id?.endsWith(".connection"))?.description, "Azure SSO");
		assert.strictEqual(item.children?.find(child => child.id?.endsWith(".models"))?.description, "24 models");
		assert.ok(item.children?.filter(child => child.command).every(child => commands.has(child.command!.command)));
		const contextWindow = item.children?.find(child => labelOf(child) === "Context Window");
		assert.ok(typeof contextWindow?.description === "string" && /128(?:\.0+)?K fallback/.test(contextWindow.description));
		assert.strictEqual(contextWindow?.command, undefined, "the context window row is informational");
		assert.ok(!item.children?.some(child => labelOf(child) === "Connection Status"), "the root row opens the status check");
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
			["Providers", "Subagents", "Usage", "Models & Context", "Memory", "Diagnostics"]
		);
		for (const label of ["Providers", "Usage", "Models & Context", "Memory", "Diagnostics"]) {
			assert.strictEqual(root.find(item => labelOf(item) === label)?.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed, label);
		}
	});

	test("orders all root groups when Remote and Updates are available", async () => {
		const provider = new LlamaQuickActionsProvider({
			getRemoteStatus: () => ({ enabled: false, state: "off", summary: "Off", viewers: 0, devices: 0, sharedChats: 0 }),
			getUpdateStatus: () => ({ currentVersion: "2.3.0", mode: "notify", checking: false, installing: false, available: false }),
		});
		const root = await getItems(provider);
		assert.deepStrictEqual(root.map(labelOf), [
			"Providers", "Subagents", "Usage", "Models & Context", "Memory", "Remote", "Diagnostics", "Updates",
		]);
	});

	test("shows DeepSeek state and peak hours in local time with a peak marker", async () => {
		const provider = new LlamaQuickActionsProvider({
			getProviderSnapshots: () => new Map<string, ProviderSnapshot>([
				["deepseek", { sourceId: "deepseek", label: "DeepSeek", state: "online", summary: "Reachable." }],
			]),
		});
		const deepSeek = await providerGroup(provider, "DeepSeek");
		assert.match(String(deepSeek.description), /^Connected(?: · peak)?$/);
		assert.strictEqual((await providerGroup(new LlamaQuickActionsProvider({}), "DeepSeek")).description, "Checking...");
		assert.ok(!String(deepSeek.description).includes("V4 Pro"), "no hardcoded model name");
		const children = await getItems(provider, deepSeek);
		const peak = children.find(item => labelOf(item) === "Peak Hours");
		assert.ok(peak, "Peak Hours item must be present in the DeepSeek group");
		const peakDescription = typeof peak.description === "string" ? peak.description : "";
		assert.ok(peakDescription, "peak item must describe the current billing window");
		assert.ok(/(local)|(2×)|(½)/.test(peakDescription), `unexpected peak description: ${peakDescription}`);
		assert.ok(typeof peak.tooltip === "string" && peak.tooltip.includes("16:00 UTC"));
		assert.strictEqual(peak.command, undefined, "informational rows have no command");
		assert.strictEqual(children.find(item => labelOf(item) === "Balance")?.command, undefined);
		assert.ok(!children.some(item => labelOf(item) === "Maximum Context" || labelOf(item) === "Max Output"));
		assert.ok(String(deepSeek.tooltip).includes("Maximum context:") && String(deepSeek.tooltip).includes("Max output:"));
	});

	test("opens centralized API provider management from Quick Access", async () => {
		const profile = (id: string, name: string) => ({
			id, name, baseUrl: `https://${id}.example/v1`, protocol: "openai" as const, llamaCppCompat: false, enabled: true, hasApiKey: true,
		});
		const provider = new LlamaQuickActionsProvider({
			getApiProviderSummary: () => ({ total: 3, enabled: 2 }),
			getApiProviders: async () => [profile("one", "One"), profile("two", "Two")],
			getProviderState: () => "online",
		});
		const providers = await rootItem(provider, "Providers");
		assert.strictEqual(providers.description, "5 online · 2 API profiles");
		const children = await getItems(provider, providers);
		assert.deepStrictEqual(children.map(labelOf), [
			"Local LLM", "DeepSeek", "Codex", "Claude", "Coco", "One", "Two", "Manage API Providers…", "Refresh Models",
		]);
		const manage = children.find(item => labelOf(item) === "Manage API Providers…");
		assert.strictEqual(manage?.command?.command, "llamacpp.openApiProviders");
		assert.strictEqual(manage?.description, "3 configured");
		assert.strictEqual(children.find(item => labelOf(item) === "Refresh Models")?.command?.command, "llamacpp.refreshModels");
		assert.strictEqual(children.find(item => labelOf(item) === "One")?.command?.command, "llamacpp.openApiProviders");
	});

	test("shows the model-switch context budget next to the shared context", async () => {
		const provider = new LlamaQuickActionsProvider({});
		const models = await rootItem(provider, "Models & Context");
		const context = await childByLabel(provider, models, "Context");
		const switchBudget = (await getItems(provider, context)).find(item => labelOf(item) === "Context on Model Switch");
		assert.ok(switchBudget);
		assert.strictEqual(switchBudget.description, "250.0K");
		assert.strictEqual(switchBudget.command?.command, "llamacpp.openContextControl");
		assert.match(String(switchBudget.tooltip), /newest turns/);
	});

	test("keeps logs and status bar in Diagnostics and reports and metrics in Usage", async () => {
		const provider = new LlamaQuickActionsProvider({
			getLastThroughput: () => "24.5 tok/s",
			getLastContextUsage: () => ({ summary: "61.0%", breakdown: "msg 20K + tools 2K + reserved 8K" }),
			getLastPromptCache: () => "75.0% (75/100)",
			getSessionSummary: () => "4 turns / cache 75%",
		});
		const diagnostics = await rootItem(provider, "Diagnostics");
		const children = await getItems(provider, diagnostics);
		// The group row already shows the throughput; its tooltip keeps the full values.
		assert.ok(String(diagnostics.tooltip).includes("Throughput: 24.5 tok/s"));
		assert.deepStrictEqual(children.map(labelOf), ["Logs", "Status Bar"]);
		const logs = await childByLabel(provider, diagnostics, "Logs");
		assert.deepStrictEqual(logs.children?.map(labelOf), ["Latest Log", "Logs Folder", "Copy Latest Log Path", "File Logging", "Stream Logging"]);
		const statusBar = await childByLabel(provider, diagnostics, "Status Bar");
		assert.deepStrictEqual(statusBar.children?.map(item => item.command?.command), ["llamacpp.togglePerformanceStatusBar", "llamacpp.toggleContextUsageStatusBar"]);
		const usage = await rootItem(provider, "Usage");
		assert.ok(String(usage.tooltip).includes("Last local cache snapshot: 75.0% (75/100)"));
		const liveReport = await childByLabel(provider, usage, "Live Report");
		assert.strictEqual(liveReport.description, "4 turns / cache 75%");
		assert.strictEqual(liveReport.command?.command, "llamacpp.openSessionReport");
		assert.strictEqual(usage.children?.find(item => labelOf(item) === "Reset Session Metrics")?.command?.command, "llamacpp.resetSessionReport");
	});

	test("exposes model defaults with readable labels and context controls in Models & Context", async () => {
		const provider = new LlamaQuickActionsProvider({});
		const models = await rootItem(provider, "Models & Context");
		assert.strictEqual(models.description, "Auto / API Direct / Adaptive");
		const context = await childByLabel(provider, models, "Context");
		assert.deepStrictEqual(context.children?.map(labelOf), ["Shared Context", "Context on Model Switch", "Compaction Target"]);
		const compactionTarget = await childByLabel(provider, context, "Compaction Target");
		assert.strictEqual(compactionTarget.description, "75% retained");
		assert.strictEqual(compactionTarget.command?.command, "llamacpp.setCompactionTargetRatio");
		const defaults = await childByLabel(provider, models, "Model Defaults");
		assert.deepStrictEqual(defaults.children?.map(labelOf), [
			"Thinking Mode", "Local Reasoning Cap", "Tool Calling Mode", "Tool Result Format", "Knowledge Verification",
		]);
		const knowledge = await childByLabel(provider, defaults, "Knowledge Verification");
		assert.strictEqual(knowledge.description, "Adaptive");
		assert.strictEqual(knowledge.command?.command, "llamacpp.setKnowledgeMode");
		assert.strictEqual((await childByLabel(provider, defaults, "Thinking Mode")).description, "Auto");
		assert.strictEqual((await childByLabel(provider, defaults, "Tool Calling Mode")).description, "API Direct");
		assert.strictEqual((await childByLabel(provider, defaults, "Tool Result Format")).description, "Auto");
	});

	test("shows expired memory separately with estimated context tokens", async () => {
		const provider = new LlamaQuickActionsProvider({
			getMemoryCount: () => 5,
			getExpiredMemoryCount: () => 2,
			getMemoryContextTokens: () => 5000,
		});
		const memory = await rootItem(provider, "Memory");
		assert.strictEqual(memory.description, "5 entries / 2 expired · ~5.0K tokens context");
		assert.strictEqual(memory.command?.command, "llamacpp.openMemory");
		assert.ok(!(await getItems(provider, memory)).some(item => labelOf(item) === "Shared Memory"));
	});

	test("shows workspace-visible memory entries with the total entry count", async () => {
		const provider = new LlamaQuickActionsProvider({
			getMemoryCount: () => 3,
			getMemoryContextTokens: () => 2100,
			getTotalMemoryCount: () => 51,
		});
		const memory = await rootItem(provider, "Memory");
		assert.strictEqual(memory.description, "3 entries (of 51) · ~2.1K tokens context");
	});

	test("shows separate Claude subscription limit windows", async () => {
		const provider = new LlamaQuickActionsProvider({
			getClaudeStatus: () => "Connected (Max)",
			getClaudeUsageLimits: () => [
				{ id: "fiveHour", label: "Session Limit (5h)", description: "42% used / resets 11/10/2026, 3:00:00 PM" },
				{ id: "sevenDay", label: "Weekly Limit", description: "87% used / resets 11/14/2026, 9:00:00 AM" },
				{ id: "sevenDayOpus", label: "Weekly Opus Limit", description: "12% used" },
			],
		});
		const claude = await providerGroup(provider, "Claude");

		// Same layout as Codex: one row per window, the reset moment on its own child row.
		const children = await getItems(provider, claude);
		assert.ok(children.some(item => labelOf(item) === "Claude Accounts"), "Claude Accounts is always present");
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
		const claude = await providerGroup(new LlamaQuickActionsProvider({}), "Claude");
		const placeholder = claude.children?.find(item => labelOf(item) === "Usage Limit");
		assert.strictEqual(placeholder?.description, "No data yet");
	});

	test("merges rows that repeated another row or opened the same action", async () => {
		const provider = new LlamaQuickActionsProvider({
			getCodexStatus: () => "Connected (Plus)",
			getClaudeStatus: () => "Connected (Max)",
			getCodexAccounts: () => [{ id: "", label: "Default", email: "default@example.test", state: "connected", summary: "Connected (Plus)" }],
			getClaudeAccounts: () => [{ id: "", label: "Default", email: "default@example.test", state: "connected", summary: "Connected (Max)" }],
		});
		const codex = await providerGroup(provider, "Codex");
		const claude = await providerGroup(provider, "Claude");
		const local = await providerGroup(provider, "Local LLM");
		const deepSeek = await providerGroup(provider, "DeepSeek");
		const labels = async (item: QuickAccessItem) => (await getItems(provider, item)).map(labelOf);

		assert.ok(!(await labels(codex)).includes("Account"), "the Codex status lives on ChatGPT Accounts");
		const codexAccounts = await childByLabel(provider, codex, "ChatGPT Accounts");
		assert.strictEqual(codexAccounts.command?.command, "llamacpp.codexShowStatus");
		assert.ok(String(codexAccounts.tooltip).startsWith("Connected (Plus)"));
		const codexSettings = await childByLabel(provider, codex, "Settings");
		assert.deepStrictEqual(codexSettings.children?.map(labelOf), ["Subscription Source", "Deferred Tools", "Cache Keep-Alive"]);
		const codexKeepAlive = await childByLabel(provider, codexSettings, "Cache Keep-Alive");
		assert.deepStrictEqual(codexKeepAlive.children?.map(labelOf), ["Ignore Usage-Limit Pause"]);
		assert.ok(String(codexSettings.tooltip).includes("Subscription Source") && String(codexSettings.tooltip).includes("Ignore Usage-Limit Pause"));
		assert.ok(String((await childByLabel(provider, codexSettings, "Deferred Tools")).tooltip).includes("VS Code tools"));

		assert.ok(!(await labels(claude)).includes("Account"));
		const claudeAccounts = await childByLabel(provider, claude, "Claude Accounts");
		assert.strictEqual(claudeAccounts.command?.command, "llamacpp.claudeShowStatus");
		assert.ok((await labels(claudeAccounts)).includes("Subscription Source"));
		assert.ok(!(await labels(claudeAccounts)).includes("Sign In"), "each account row has its own Sign In");
		assert.ok((await labels(claudeAccounts)).includes("Default"));
		const claudeKeepAlive = await childByLabel(provider, claude, "Cache Keep-Alive");
		assert.deepStrictEqual(claudeKeepAlive.children?.map(labelOf), ["Ignore Usage-Limit Pause"]);

		assert.strictEqual((await childByLabel(provider, local, "Endpoint")).command?.command, "llamacpp.setLocalServerUrl");
		assert.ok(!(await labels(local)).includes("Connection"));
		assert.strictEqual((await childByLabel(provider, deepSeek, "Endpoint & API Key")).command?.command, "llamacpp.configureDeepSeek");
		assert.ok(!(await labels(deepSeek)).includes("Connection"));
	});

	test("keeps context controls in Models & Context without per-provider duplicates", async () => {
		const provider = new LlamaQuickActionsProvider({});
		const deepSeek = await providerGroup(provider, "DeepSeek");
		const claude = await providerGroup(provider, "Claude");
		const codex = await providerGroup(provider, "Codex");
		const local = await providerGroup(provider, "Local LLM");

		const deepSeekLabels = (await getItems(provider, deepSeek)).map(labelOf);
		assert.ok(!deepSeekLabels.includes("Maximum Context") && !deepSeekLabels.includes("Max Output"));
		const semanticCompaction = await childByLabel(provider, deepSeek, "AI Compaction Summaries");
		assert.strictEqual(semanticCompaction.description, "Off");
		assert.strictEqual(semanticCompaction.command?.command, "llamacpp.toggleDeepSeekCompactionSummary");
		assert.ok(!(await getItems(provider, claude)).some(item => labelOf(item) === "Working Context"));
		assert.ok(!(await getItems(provider, codex)).some(item => labelOf(item) === "Working Context"));
		assert.ok(String(codex.tooltip).includes("Working context: 258.4K shared"));
		assert.ok(String(claude.tooltip).includes("Working context: 258.4K shared / 1M max"));
		const localOutput = await childByLabel(provider, local, "Max Output");
		assert.strictEqual(localOutput.description, "32.8K");
		assert.strictEqual(localOutput.command?.command, "workbench.action.openSettings");
		assert.deepStrictEqual(localOutput.command?.arguments, ["@id:llamacpp.localDefaultMaxOutputTokens"]);
		assert.ok(!(await getItems(provider, local)).some(item => labelOf(item) === "Maximum Context"));

		const models = await rootItem(provider, "Models & Context");
		const context = await childByLabel(provider, models, "Context");
		assert.deepStrictEqual(context.children?.map(item => item.command?.command), [
			"llamacpp.openContextControl", "llamacpp.openContextControl", "llamacpp.setCompactionTargetRatio",
		]);
	});

	test("shows live usage limits and DeepSeek balance near the providers", async () => {
		const provider = new LlamaQuickActionsProvider({
			getCodexStatus: () => "Connected (Max)",
			getClaudeStatus: () => "Connected (Pro)",
			getClaudeUsageLimits: () => [],
			getCodexSubscriptionUsage: () => "87% used / resets 2.08 14:00",
			getTokenUsageHistory: () => emptyTokenUsageHistorySummary(),
			getUsageExperiments: () => emptyUsageExperimentSummary(),
			getDeepSeekBalance: () => "110.00 CNY",
			getCodexUsageLimitPercent: () => 87,
			getCodexUsageLimitReset: () => "2.08 14:00",
			getClaudeUsageLimitPercent: () => 20,
			getClaudeUsageLimitReset: () => "7.08 21:45",
			getCodexUsageLimits: () => [
				{ label: "Session Limit (5h)", description: "87% used · resets 2.08 14:00" },
				{ label: "Weekly Limit", description: "20% used · resets 7.08 21:45" },
			],
		});
		const deepSeek = await providerGroup(provider, "DeepSeek");
		const codex = await providerGroup(provider, "Codex");
		const claude = await providerGroup(provider, "Claude");

		// The usage limit and reset time are visible directly on the provider row.
		assert.strictEqual(codex.description, "Connected (Max): 87% R:2.08 14:00");
		assert.strictEqual(claude.description, "Connected (Pro): 20% R:7.08 21:45");
		// The tooltip explains the percent and reset abbreviation.
		assert.ok(String(codex.tooltip).includes("87% of the 5-hour window used; resets 2.08 14:00"));
		assert.ok(String(claude.tooltip).includes("20% of the 5-hour window used; resets 7.08 21:45"));

		const balance = (await getItems(provider, deepSeek)).find(item => labelOf(item) === "Balance");
		assert.strictEqual(balance?.description, "110.00 CNY");
		assert.strictEqual(balance?.command, undefined);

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
		assert.strictEqual(keepAlive?.children?.[0]?.label, "Ignore Usage-Limit Pause");
		assert.strictEqual(keepAlive?.children?.[0]?.command?.command, "llamacpp.toggleClaudeCacheKeepAliveIgnoreUsageLimit");
	});

	test("offers per-account Codex status, sign-in, adding and removal", async () => {
		const provider = new LlamaQuickActionsProvider({
			getCodexStatus: () => "Connected",
			getCodexUsageLimitPercent: () => 40,
			getCodexUsageLimitReset: () => "2.08 14:00",
			getCodexUsageLimits: () => [{ label: "Session Limit (5h)", description: "40% used · resets 2.08 14:00" }],
			getCodexAccounts: () => [
				{
					id: "", label: "Default", email: "default@example.test", state: "connected", summary: "Connected (Plus)",
					usagePercent: 0, usageReset: "2.08 14:00",
					limits: [{ label: "Session Limit (5h)", description: "0% used · resets 2.08 14:00" }],
				},
				{ id: "work", label: "Work", state: "signedOut", summary: "Sign in required" },
			],
		});
		const codex = await providerGroup(provider, "Codex");
		assert.strictEqual(codex.description, "Connected · Default 0%", "accounts without a usage percent are left out");
		const codexChildren = await getItems(provider, codex);
		assert.ok(!codexChildren.some(item => labelOf(item) === "Session Limit (5h)"), "usage windows move under each account");

		const accounts = codexChildren.find(item => labelOf(item) === "ChatGPT Accounts");
		assert.ok(accounts, "the accounts group is present even with one account, so a second one can be added");
		assert.strictEqual(accounts.description, "2 accounts · 1 signed in");

		const children = await getItems(provider, accounts);
		assert.deepStrictEqual(children.map(labelOf), ["Default", "Work", "Add Account…"]);
		const add = children.find(item => labelOf(item) === "Add Account…");
		assert.strictEqual(add?.command?.command, "llamacpp.addCodexAccount");

		const work = children.find(item => labelOf(item) === "Work");
		assert.ok(work);
		assert.strictEqual(work.description, "Sign in required");
		assert.strictEqual(work.command?.command, "llamacpp.codexShowStatus");
		assert.strictEqual(work.command?.title, "Show Status of Work");
		assert.deepStrictEqual(work.command?.arguments, [{ accountId: "work" }]);
		assert.strictEqual((work.iconPath as vscode.ThemeIcon).id, "warning");
		assert.ok(String(work.tooltip).includes("Work: Sign in required."));
		assert.ok(String(work.tooltip).includes("Subagents try the account with the most limit left first."));
		const workChildren = await getItems(provider, work);
		assert.deepStrictEqual(workChildren.map(labelOf), ["Sign In", "Sign Out", "Remove Account"]);
		assert.strictEqual(workChildren[0].command?.command, "llamacpp.codexAccountSignIn");
		assert.strictEqual(workChildren[2].command?.command, "llamacpp.removeCodexAccount");

		const primary = children.find(item => labelOf(item) === "Default");
		assert.ok(primary);
		assert.strictEqual(primary.description, "default@example.test · Connected (Plus) · 0%");
		assert.strictEqual(primary.command?.command, "llamacpp.codexShowStatus");
		assert.strictEqual(primary.command?.title, "Show Status of Default");
		assert.deepStrictEqual(primary.command?.arguments, [{ accountId: "" }]);
		assert.strictEqual((primary.iconPath as vscode.ThemeIcon).id, "account");
		assert.strictEqual(
			primary.tooltip,
			"Default (default@example.test): Connected (Plus).\nSubagents try the account with the most limit left first."
		);
		const primaryChildren = await getItems(provider, primary);
		assert.deepStrictEqual(primaryChildren.map(labelOf), ["Session Limit (5h)", "Sign In Again", "Sign Out"],
			"the built-in account cannot be removed");
		assert.strictEqual(primaryChildren[0].id, "llamacpp.quickAccess.codex.account.builtin.usageLimit.0");
		assert.strictEqual(primaryChildren[0].description, "0% used");
	});

	test("offers per-account Claude status, sign-in, adding and removal", async () => {
		const provider = new LlamaQuickActionsProvider({
			getClaudeStatus: () => "Connected (Max)",
			getClaudeUsageLimitPercent: () => 25,
			getClaudeUsageLimitReset: () => "7.08 21:45",
			getClaudeUsageLimits: () => [{ id: "fiveHour", label: "Session Limit (5h)", description: "25% used / resets 7.08 21:45" }],
			getClaudeAccounts: () => [
				{
					id: "", label: "Default", email: "default@example.test", state: "connected", summary: "Connected (Max)",
					usagePercent: 12, usageReset: "7.08 21:45",
					limits: [{ id: "fiveHour", label: "Session Limit (5h)", description: "12% used / resets 7.08 21:45" }],
				},
				{ id: "work", label: "Work", state: "signedOut", summary: "Not signed in" },
			],
		});
		const claude = await providerGroup(provider, "Claude");
		assert.strictEqual(claude.description, "Connected (Max) · Default 12%");
		const claudeChildren = await getItems(provider, claude);
		assert.ok(!claudeChildren.some(item => labelOf(item) === "Session Limit (5h)"), "usage windows move under each account");
		assert.ok(!claudeChildren.some(item => labelOf(item) === "Usage Limit"), "the root placeholder is hidden with several accounts");

		const accounts = claudeChildren.find(item => labelOf(item) === "Claude Accounts");
		assert.ok(accounts, "the accounts group is always present");
		assert.strictEqual(accounts.description, "2 accounts · 1 signed in");
		assert.strictEqual(accounts.command?.command, "llamacpp.claudeShowStatus");

		const children = await getItems(provider, accounts);
		assert.deepStrictEqual(children.map(labelOf), ["Default", "Work", "Add Account…", "Subscription Source"]);
		const add = children.find(item => labelOf(item) === "Add Account…");
		assert.strictEqual(add?.command?.command, "llamacpp.addClaudeAccount");

		const work = children.find(item => labelOf(item) === "Work");
		assert.ok(work);
		assert.strictEqual(work.description, "Not signed in");
		assert.strictEqual(work.command?.command, "llamacpp.claudeShowStatus");
		assert.strictEqual(work.command?.title, "Show Status of Work");
		assert.deepStrictEqual(work.command?.arguments, [{ accountId: "work" }]);
		assert.strictEqual((work.iconPath as vscode.ThemeIcon).id, "warning");
		assert.ok(String(work.tooltip).includes("Work: Not signed in."));
		const workChildren = await getItems(provider, work);
		assert.deepStrictEqual(workChildren.map(labelOf), ["Sign In", "Sign Out", "Remove Account"]);
		assert.strictEqual(workChildren[0].command?.command, "llamacpp.claudeAccountSignIn");
		assert.deepStrictEqual(workChildren[0].command?.arguments, [{ accountId: "work" }]);
		assert.strictEqual(workChildren[1].command?.command, "llamacpp.claudeAccountSignOut");
		assert.strictEqual(workChildren[2].command?.command, "llamacpp.removeClaudeAccount");

		const primary = children.find(item => labelOf(item) === "Default");
		assert.ok(primary);
		assert.strictEqual(primary.description, "default@example.test · Connected (Max) · 12%");
		assert.strictEqual(primary.command?.command, "llamacpp.claudeShowStatus");
		assert.strictEqual(primary.command?.title, "Show Status of Default");
		assert.deepStrictEqual(primary.command?.arguments, [{ accountId: "" }]);
		assert.strictEqual(
			primary.tooltip,
			"Default (default@example.test): Connected (Max).\nSubagents try the account with the most limit left first."
		);
		const primaryChildren = await getItems(provider, primary);
		assert.deepStrictEqual(primaryChildren.map(labelOf), ["Session Limit (5h)", "Sign In Again", "Sign Out"],
			"the built-in account cannot be removed");
		assert.strictEqual(primaryChildren[0].id, "llamacpp.quickAccess.claude.account.builtin.limit.fiveHour");
		assert.strictEqual(primaryChildren[0].description, "12% used");
		assert.ok(!(await getItems(provider, claude)).some(item => labelOf(item) === "Account"), "the separate Account row is gone");
	});

	test("keeps root usage rows with one account and nests them with several", async () => {
		const limits = {
			codex: [{ label: "Session Limit (5h)", description: "87% used · resets 2.08 14:00" }],
			claude: [{ id: "fiveHour", label: "Session Limit (5h)", description: "42% used / resets 7.08 21:45" }],
		};
		const provider = new LlamaQuickActionsProvider({
			getCodexStatus: () => "Connected (Plus)",
			getCodexUsageLimitPercent: () => 87,
			getCodexUsageLimitReset: () => "2.08 14:00",
			getCodexUsageLimits: () => limits.codex,
			getClaudeStatus: () => "Connected (Max)",
			getClaudeUsageLimits: () => limits.claude,
			getCodexAccounts: () => [{
				id: "", label: "Default", email: "me@example.test", state: "connected", summary: "Connected (Plus)",
				usagePercent: 87, limits: limits.codex,
			}],
			getClaudeAccounts: () => [{
				id: "", label: "Default", state: "connected", summary: "Connected (Max)", limits: limits.claude,
			}],
		});
		const codex = await providerGroup(provider, "Codex");
		assert.strictEqual(codex.description, "Connected (Plus): 87% R:2.08 14:00");
		const codexChildren = await getItems(provider, codex);
		assert.deepStrictEqual(codexChildren.map(labelOf).slice(0, 3), ["ChatGPT Accounts", "Codex CLI", "Session Limit (5h)"]);
		const codexAccounts = await childByLabel(provider, codex, "ChatGPT Accounts");
		assert.strictEqual(codexAccounts.description, "1 account · 1 signed in");
		const codexAccount = await childByLabel(provider, codexAccounts, "Default");
		assert.strictEqual(codexAccount.description, "me@example.test · Connected (Plus) · 87%");
		assert.ok(String(codexAccount.tooltip).includes("Default (me@example.test): Connected (Plus)."));
		assert.deepStrictEqual((await getItems(provider, codexAccount)).map(labelOf), ["Sign In Again", "Sign Out"],
			"the single account keeps its usage windows on the provider row");

		const claude = await providerGroup(provider, "Claude");
		assert.deepStrictEqual((await getItems(provider, claude)).map(labelOf).slice(0, 2), ["Claude Accounts", "Session Limit (5h)"]);
		const claudeAccounts = await childByLabel(provider, claude, "Claude Accounts");
		assert.strictEqual(claudeAccounts.description, "1 account · 1 signed in");
		const claudeAccount = await childByLabel(provider, claudeAccounts, "Default");
		assert.deepStrictEqual((await getItems(provider, claudeAccount)).map(labelOf), ["Sign In Again", "Sign Out"]);
	});

	test("falls back to the provider usage line and plain states with several accounts", async () => {
		const accounts = [
			{ id: "", label: "Default", state: "connected", summary: "Connected (Plus)" },
			{ id: "work", label: "Work", state: "signedOut", summary: "Sign in required" },
		];
		const provider = new LlamaQuickActionsProvider({
			getCodexStatus: () => "Connected (Plus)",
			getCodexUsageLimitPercent: () => 87,
			getCodexUsageLimitReset: () => "2.08 14:00",
			getCodexAccounts: () => accounts,
			getClaudeAccounts: () => accounts,
		});
		assert.strictEqual((await providerGroup(provider, "Codex")).description, "Connected (Plus): 87% R:2.08 14:00");

		let offline = true;
		const states = new LlamaQuickActionsProvider({
			getProviderSnapshots: () => new Map<string, ProviderSnapshot>([
				["codex", { sourceId: "codex", label: "Codex", state: offline ? "offline" : "online", summary: "Codex unavailable" }],
				["claude", { sourceId: "claude", label: "Claude", state: offline ? "offline" : "online", summary: "Claude unavailable" }],
			]),
			getCodexAccounts: () => accounts.map(account => ({ ...account, usagePercent: 10 })),
			getClaudeAccounts: () => accounts.map(account => ({ ...account, usagePercent: 10 })),
			// A known status and runtime keep the result independent of the CLIs on the test machine.
			getCodexStatus: () => "Connected",
			getClaudeStatus: () => "Connected",
			resolveClaudeRuntime: () => "claude",
		});
		assert.strictEqual((await providerGroup(states, "Codex")).description, "Offline");
		assert.strictEqual((await providerGroup(states, "Claude")).description, "Offline");
		offline = false;
		assert.strictEqual((await providerGroup(states, "Codex")).description, "Connected · Default 10% · Work 10%");
	});

	test("keeps built-in and extra accounts with id default on distinct tree ids", async () => {
		const accounts = [
			{ id: "", label: "Built-in", state: "connected", summary: "Connected" },
			{ id: "default", label: "Default", state: "connected", summary: "Connected" },
		];
		const provider = new LlamaQuickActionsProvider({
			getCodexAccounts: () => accounts,
			getClaudeAccounts: () => accounts,
		});
		for (const [groupLabel, sectionLabel, prefix] of [
			["Codex", "ChatGPT Accounts", "codex"],
			["Claude", "Claude Accounts", "claude"],
		] as const) {
			const group = await providerGroup(provider, groupLabel);
			const section = await childByLabel(provider, group, sectionLabel);
			const builtin = await childByLabel(provider, section, "Built-in");
			const extra = await childByLabel(provider, section, "Default");
			assert.strictEqual(builtin.id, `llamacpp.quickAccess.${prefix}.account.builtin`);
			assert.strictEqual(extra.id, `llamacpp.quickAccess.${prefix}.account.id.default`);
			assert.notStrictEqual(builtin.id, extra.id);
			const builtinChildren = (await getItems(provider, builtin)).map(item => item.id);
			const extraChildren = (await getItems(provider, extra)).map(item => item.id);
			assert.ok(builtinChildren.every(id => id?.startsWith(`${builtin.id}.`)));
			assert.ok(extraChildren.every(id => id?.startsWith(`${extra.id}.`)));
			assert.strictEqual(new Set([...builtinChildren, ...extraChildren]).size, builtinChildren.length + extraChildren.length);
			assert.ok(!builtinChildren.some(id => id?.endsWith(".remove")));
			assert.ok(extraChildren.some(id => id?.endsWith(".remove")));
		}
	});

	test("always shows Claude Accounts with the single built-in account", async () => {
		const provider = new LlamaQuickActionsProvider({
			getClaudeAccounts: () => [{ id: "", label: "Default", state: "connected", summary: "Connected (Max)" }],
		});
		const claude = await providerGroup(provider, "Claude");
		const children = await getItems(provider, claude);
		const accounts = children.find(item => labelOf(item) === "Claude Accounts");
		assert.ok(accounts, "the accounts group is always present, even with one account");
		assert.strictEqual(accounts.description, "1 account · 1 signed in");
		assert.deepStrictEqual((await getItems(provider, accounts)).map(labelOf), ["Default", "Add Account…", "Subscription Source"]);
		assert.ok(!children.some(item => labelOf(item) === "Add Claude Account…"), "the loose add row is gone");
		assert.deepStrictEqual(children.map(labelOf).slice(0, 2), ["Claude Accounts", "Usage Limit"]);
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
		const codex = await providerGroup(withLimits, "Codex");
		const labels = (await getItems(withLimits, codex)).map(labelOf);
		assert.ok(labels.includes("Session Limit (5h)"));
		assert.ok(labels.includes("Weekly Limit"));
		assert.ok(
			!labels.includes("Usage Limit"),
			"the fallback must not duplicate the explicit Session/Weekly rows"
		);

		// Fallback still renders when the endpoint returns no window data.
		const withoutLimits = providerWithCodexUsageLimits([], "5h · 100% used · resets 9/17/2026, 2:45:00 PM");
		const fallbackCodex = await providerGroup(withoutLimits, "Codex");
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

	test("moves the same last-request metrics into Usage for every provider", async () => {
		const metrics = {
			modelId: "qwen3-coder",
			inputTokens: 2_000,
			outputTokens: 500,
			cachedInputTokens: 1_000,
			contextUsedTokens: 20_000,
			contextWindowTokens: 100_000,
		};
		const provider = new LlamaQuickActionsProvider({
			getCodexStatus: () => "Connected",
			getClaudeStatus: () => "Connected",
			getClaudeUsageLimits: () => [],
			getLocalMetrics: () => metrics,
			getDeepSeekMetrics: () => metrics,
			getCodexMetrics: () => metrics,
			getClaudeMetrics: () => metrics,
		});
		const usage = await rootItem(provider, "Usage");
		for (const label of ["Local", "DeepSeek", "Codex", "Claude"]) {
			const group = await childByLabel(provider, usage, label);
			const lastRequest = await childByLabel(provider, group, "Last Request");
			assert.strictEqual(lastRequest.command, undefined, "metric rows have no command");
			const children = await getItems(provider, lastRequest);
			assert.ok(children.every(item => item.command === undefined));
			assert.strictEqual(children.find(item => labelOf(item) === "Tokens (last)")?.description, "2.0K in · 500 out");
			assert.strictEqual(children.find(item => labelOf(item) === "Prompt Cache")?.description, "50.0% · 1.0K/2.0K");
			assert.strictEqual(children.find(item => labelOf(item) === "Context")?.description, "20.0% · 20.0K/100.0K");
			const today = await childByLabel(provider, group, "Today");
			assert.deepStrictEqual(today.children?.map(labelOf), ["Requests", "Input Tokens", "Output Tokens", "Cache Hit", "Details"]);
		}
		for (const label of ["Local LLM", "DeepSeek", "Codex", "Claude"]) {
			const group = await providerGroup(provider, label);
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
		const provider = new LlamaQuickActionsProvider({
			getCodexStatus: () => "Connected",
			getClaudeStatus: () => "Connected",
			getClaudeUsageLimits: () => [],
			getCodexMetrics: () => metrics,
		});
		const usage = await rootItem(provider, "Usage");
		const codex = await childByLabel(provider, usage, "Codex");
		const current = await childByLabel(provider, codex, "Current Request");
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
		const provider = new LlamaQuickActionsProvider({
			getCodexStatus: () => "Connected",
			getClaudeStatus: () => "Connected",
			getClaudeUsageLimits: () => [],
			getTokenUsageHistory: () => history,
		});
		const usage = await rootItem(provider, "Usage");
		const codex = await childByLabel(provider, usage, "Codex");
		const periods = await getItems(provider, codex);
		const today = periods.find(item => labelOf(item) === "Today");
		const week = periods.find(item => labelOf(item) === "Last 7 Days");
		assert.strictEqual(today?.description, "3.0K in · 500 out · cache 80.0% · 600 uncached");
		assert.strictEqual(week?.description, "10.0K in · 2.0K out · cache 70.0% · 3.0K uncached");
		const todayChildren = await getItems(provider, today);
		assert.deepStrictEqual(todayChildren.map(labelOf), ["Requests", "Input Tokens", "Output Tokens", "Cache Hit", "Details"]);
		assert.strictEqual(todayChildren.find(item => labelOf(item) === "Cache Hit")?.description, "80.0% · 2.4K/3.0K");
		const details = todayChildren.find(item => labelOf(item) === "Details");
		assert.ok(details?.children?.length);
		assert.strictEqual(details?.children?.find(item => labelOf(item) === "Uncached Input")?.description, "600");
		assert.strictEqual(details?.children?.find(item => labelOf(item) === "Zero Cache Reads")?.description, "0/2");
		assert.strictEqual(details?.children?.find(item => labelOf(item) === "Reasoning Output")?.description, "200");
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
		const provider = new LlamaQuickActionsProvider({
			getSubagentProfiles: () => [],
			getTokenUsageHistory: () => emptyTokenUsageHistorySummary(),
			getUsageExperiments: () => ({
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
			}),
		});
		const usage = await rootItem(provider, "Usage");
		const experiments = await childByLabel(provider, usage, "Experiments");
		assert.strictEqual(experiments.description, "Codex 50.0% saved");
		const children = await getItems(provider, experiments);
		const comparison = children.find(item => labelOf(item) === "Codex Comparison");
		assert.strictEqual(comparison?.description, "50.0% saved");
		assert.ok(children.some(item => labelOf(item) === "Latest Baseline"));
		assert.ok(children.some(item => labelOf(item) === "Latest Delegated"));
		assert.strictEqual(children.find(item => labelOf(item) === "Export Report")?.command?.command, "llamacpp.exportUsageExperiment");
		const comparisonDetails = await getItems(provider, comparison);
		assert.strictEqual(comparisonDetails.find(item => labelOf(item) === "Uncached Input")?.description, "66.7% saved");
		assert.ok(comparisonDetails.some(item => labelOf(item) === "Delegated Local"));
	});

	test("groups advertised subagent models by provider", async () => {
		const provider = new LlamaQuickActionsProvider({
			getSubagentProfiles: () => [{
				id: "deepseek-v4-pro",
				label: "DeepSeek V4 Pro",
				provider: "deepseek",
				defaultEffort: "high",
				useWhen: "Focused complex tasks",
				availability: "unavailable",
				availabilityReason: "5-hour limit 100%",
				unavailableUntil: "2026-07-19T10:50:00.000Z",
			}],
		});
		const agents = await rootItem(provider, "Subagents");
		const deepSeek = await childByLabel(provider, agents, "DeepSeek");
		const models = await getItems(provider, deepSeek);
		assert.strictEqual(models[0].description, "Unavailable · auto reasoning");
		assert.strictEqual(models[0].command?.command, "llamacpp.openSubagents");
		assert.strictEqual(agents.command?.command, "llamacpp.openSubagents", "a click on Subagents opens the page");
		assert.strictEqual(agents.description, "1 on the list");
		assert.ok(!(await getItems(provider, agents)).some(item => labelOf(item) === "Manage Subagents"));
		assert.ok(String(models[0].tooltip).includes("Focused complex tasks"));
		assert.ok(String(models[0].tooltip).includes("5-hour limit 100%"));
		assert.ok(String(models[0].tooltip).includes("Available after:"));
	});

	test("summarizes online, offline and checking providers separately", async () => {
		const snapshots = new Map<string, ProviderSnapshot>([
			["local", { sourceId: "local", label: "Local LLM", state: "online", summary: "Reachable." }],
			["deepseek", { sourceId: "deepseek", label: "DeepSeek", state: "unconfigured", summary: "No API key saved." }],
			["codex", { sourceId: "codex", label: "Codex", state: "offline", summary: "Codex unavailable" }],
			["claude", { sourceId: "claude", label: "Claude", state: "paused", summary: "Paused at usage limit" }],
			["coco", { sourceId: "coco", label: "Coco", state: "checking", summary: "Checking..." }],
		]);
		const provider = new LlamaQuickActionsProvider({ getProviderSnapshots: () => snapshots });
		assert.strictEqual((await rootItem(provider, "Providers")).description, "1 online · 3 offline · 1 checking");

		snapshots.set("deepseek", { sourceId: "deepseek", label: "DeepSeek", state: "online", summary: "Reachable." });
		snapshots.set("codex", { sourceId: "codex", label: "Codex", state: "checking", summary: "Checking..." });
		snapshots.delete("claude");
		snapshots.set("coco", { sourceId: "coco", label: "Coco", state: "off", summary: "Disabled in settings." });
		assert.strictEqual((await rootItem(provider, "Providers")).description, "2 online · 2 checking");
	});

	test("keeps offline providers visible with their recovery actions", async () => {
		const snapshots = new Map<string, ProviderSnapshot>([
			["local", { sourceId: "local", label: "Local LLM", state: "online", summary: "Reachable at http://localhost:8000." }],
			["deepseek", { sourceId: "deepseek", label: "DeepSeek", state: "unconfigured", summary: "No API key saved. Run Configure DeepSeek." }],
			["codex", { sourceId: "codex", label: "Codex", state: "offline", summary: "Codex unavailable", accountSummary: "Codex unavailable" }],
			["claude", { sourceId: "claude", label: "Claude", state: "unconfigured", summary: "Not signed in" }],
			["coco", { sourceId: "coco", label: "Coco", state: "offline", summary: "Connection failed" }],
		]);
		let claudeRuntime: string | undefined = "claude-code";
		const provider = new LlamaQuickActionsProvider({
			getProviderSnapshots: () => snapshots,
			getCocoStatus: () => ({ state: "unavailable", summary: "Connection failed", modelCount: 0 }),
			getCodexAccounts: () => [{ id: "", label: "Default", state: "signedOut", summary: "Sign in required" }],
			getClaudeAccounts: () => [{ id: "", label: "Default", state: "signedOut", summary: "Not signed in" }],
			resolveClaudeRuntime: () => claudeRuntime,
		});

		const providers = await rootItem(provider, "Providers");
		assert.strictEqual(providers.description, "1 online · 4 offline");
		const labels = (await getItems(provider, providers)).map(labelOf);
		for (const label of ["Local LLM", "DeepSeek", "Codex", "Claude", "Coco"]) {
			assert.ok(labels.includes(label), `${label} stays visible`);
		}
		const local = await providerGroup(provider, "Local LLM");
		assert.notStrictEqual(local.description, "Offline");
		assert.strictEqual((await childByLabel(provider, local, "Endpoint")).command?.command, "llamacpp.setLocalServerUrl");
		const deepSeek = await providerGroup(provider, "DeepSeek");
		assert.strictEqual(deepSeek.description, "No API key");
		assert.strictEqual((await childByLabel(provider, deepSeek, "Endpoint & API Key")).command?.command, "llamacpp.configureDeepSeek");
		const codex = await providerGroup(provider, "Codex");
		assert.strictEqual(codex.description, "Offline");
		const codexAccounts = await childByLabel(provider, codex, "ChatGPT Accounts");
		const codexAccount = await childByLabel(provider, codexAccounts, "Default");
		assert.strictEqual((await childByLabel(provider, codexAccount, "Sign In")).command?.command, "llamacpp.codexAccountSignIn");
		const claude = await providerGroup(provider, "Claude");
		assert.strictEqual(claude.description, "Not signed in");
		const claudeAccounts = await childByLabel(provider, claude, "Claude Accounts");
		const claudeAccount = await childByLabel(provider, claudeAccounts, "Default");
		assert.strictEqual((await childByLabel(provider, claudeAccount, "Sign In")).command?.command, "llamacpp.claudeAccountSignIn");
		assert.ok(!(await getItems(provider, claude)).some(item => labelOf(item) === "Claude Runtime"), "an installed runtime needs no row");
		const coco = await providerGroup(provider, "Coco");
		assert.strictEqual(coco.description, "Connection failed");
		assert.strictEqual(coco.command?.command, "llamacpp.cocoShowStatus");

		snapshots.set("claude", { sourceId: "claude", label: "Claude", state: "unconfigured", summary: "Runtime not installed", accountSummary: "Runtime not installed" });
		claudeRuntime = undefined;
		const claudeMissing = await providerGroup(provider, "Claude");
		assert.strictEqual(claudeMissing.description, "Runtime missing");
		const runtime = await childByLabel(provider, claudeMissing, "Claude Runtime");
		assert.strictEqual(runtime.description, "Runtime missing");
		assert.strictEqual(runtime.command?.command, "llamacpp.claudeInstallRuntime");
		const missingAccount = await childByLabel(provider, await childByLabel(provider, claudeMissing, "Claude Accounts"), "Default");
		const signIn = await childByLabel(provider, missingAccount, "Sign In");
		assert.strictEqual(signIn.command?.command, "llamacpp.claudeAccountSignIn");
	});

	test("shows provider runtime updates inside the Updates group", () => {
		const base: UpdateStatus = { currentVersion: "2.2.7", mode: "notify", checking: false, installing: false, available: false, lastCheckAt: 1_000 };
		const providers: ProviderUpdateStatus = {
			mode: "notify", lastCheckAt: 1_000, checking: false, updating: false, reloadNeeded: false,
			updates: [
				{ kind: "extension", id: "anthropic.claude-code", name: "Claude Code", installed: "2.1.327", latest: "2.1.346" },
				{ kind: "codexCli", id: "codex-cli", name: "Codex CLI", installed: "0.171.0", latest: "0.177.4" },
			],
		};
		const item = buildUpdateItem(base, 2 * 3_600_000, providers);
		assert.strictEqual(item.label, "Updates");
		assert.strictEqual(item.description, "v2.2.7 · up to date · provider updates");
		assert.ok(!item.children?.some(child => child.id?.endsWith("update.current")), "Current Version is gone; the version stays in the root description");
		assert.strictEqual(item.children?.find(child => labelOf(child) === "SubHarness Updates")?.description, "Notify");
		const providerItem = item.children?.find(child => labelOf(child) === "Provider Runtime Updates");
		assert.ok(providerItem);
		assert.strictEqual(providerItem.description, "2 available");
		assert.strictEqual(providerItem.command?.command, "llamacpp.updateProviders");
		assert.match(String(providerItem.tooltip), /Claude Code 2\.1\.327 → 2\.1\.346/);
		assert.match(String(providerItem.tooltip), /Codex CLI 0\.171\.0 → 0\.177\.4/);

		const reload = buildUpdateItem(base, 2 * 3_600_000, { ...providers, updates: [], reloadNeeded: true });
		const reloadItem = reload.children?.find(child => labelOf(child) === "Provider Runtime Updates");
		assert.strictEqual(reloadItem?.description, "reload to finish");
		assert.strictEqual(reloadItem?.command?.command, "workbench.action.reloadWindow");

		const off = buildUpdateItem(base, 2 * 3_600_000, { ...providers, mode: "off", updates: [] });
		const offItem = off.children?.find(child => labelOf(child) === "Provider Runtime Updates");
		assert.strictEqual(offItem?.description, "up to date · off");
		assert.strictEqual(offItem?.command?.command, "llamacpp.checkProviderUpdates");
	});

	test("shows a Marketplace variant of Updates without GitHub check or install rows", () => {
		const providers: ProviderUpdateStatus = {
			mode: "notify", lastCheckAt: 1_000, checking: false, updating: false, reloadNeeded: false,
			updates: [{ kind: "codexCli", id: "codex-cli", name: "Codex CLI", installed: "0.171.0", latest: "0.177.4" }],
		};
		const marketplace: UpdateStatus = {
			currentVersion: "2.3.0", distribution: "marketplace", mode: "notify", checking: false, installing: false, available: false, lastCheckAt: 1_000,
		};
		const item = buildUpdateItem(marketplace, 2 * 3_600_000, providers);
		assert.strictEqual(item.description, "v2.3.0 · Marketplace · provider updates");
		assert.strictEqual(item.tooltip, "Installed from the VS Code Marketplace; VS Code installs SubHarness updates.");
		assert.deepStrictEqual(item.children?.map(labelOf), ["SubHarness Updates", "Provider Runtime Updates"]);
		const updates = item.children![0];
		assert.strictEqual(updates.description, "Through VS Code");
		assert.strictEqual(updates.command?.command, "llamacpp.checkForUpdates");
		assert.match(String(updates.tooltip), /Extensions view/);
		assert.strictEqual(item.children![1].command?.command, "llamacpp.updateProviders");
		assert.strictEqual(item.children![1].description, "1 available");
		assert.strictEqual(buildUpdateItem(marketplace, 2 * 3_600_000).children?.map(labelOf).join("|"), "SubHarness Updates");
		assert.strictEqual(buildUpdateItem(marketplace, 2 * 3_600_000, { ...providers, updates: [] }).description, "v2.3.0 · Marketplace");
		const github = buildUpdateItem({ ...marketplace, distribution: "github" }, 2 * 3_600_000, providers);
		assert.strictEqual(github.description, "v2.3.0 · up to date · provider updates");
		assert.deepStrictEqual(github.children?.map(labelOf), ["Last Check", "Check for Updates", "SubHarness Updates", "Provider Runtime Updates"]);
	});

	test("Remote root opens the menu and the account row does not sign out", () => {
		const item = buildRemoteItem({ enabled: true, state: "online", summary: "Online", account: "user@example.test", viewers: 1, devices: 2, sharedChats: 3 });
		assert.strictEqual(item.command?.command, "llamacpp.remote.menu");
		assert.ok(!item.children?.some(child => labelOf(child) === "Status"));
		const account = item.children?.find(child => labelOf(child) === "nodividin Account");
		assert.strictEqual(account?.description, "user@example.test");
		assert.strictEqual(account?.command?.command, "llamacpp.remote.menu");
	});
});
