import * as vscode from "vscode";
import { QuickAccessItem, command, toggleIcon, runtimeMetricItems } from "./quick-access-items";
export { QuickAccessItem } from "./quick-access-items";

import type { QuickAccessApiProvider } from "../api-providers/api-provider-service";
import { followsSharedContext } from "../api-providers/api-provider-service";
import type { ProviderState } from "../providers/provider-directory";
import { providerUsageSummary, type ProviderSnapshot } from "../providers/provider-snapshot";
import type { CocoProviderStatus } from "../coco/coco-provider";
import { cocoNativeCompactionTokens } from "../coco/model-adapter";
import { resolveClaudeContextLength } from "../claude/claude-provider";
import { resolveClaudeCodeBinary } from "../claude/app-server-client";
import { codexCliStorage, resolveBundledCodexCliPath, resolveCodexCliPath } from "../codex/app-server-client";
import { installedCodexCliPath, installedCodexCliVersion } from "../codex/cli-installer";
import { resolveClaudeKeepAliveSettings } from "../claude/keepalive-settings";
import { CONFIG_SECTION, DEFAULT_LOCAL_REASONING_BUDGET, DEFAULT_SERVER_URL, DEEPSEEK_SERVER_URL } from "../constants";
import { isDeepSeekEndpoint } from "../transport/openai-http";
import {
	DEFAULT_COMPACTION_TARGET_RATIO,
	normalizeCompactionTargetRatio,
} from "../context/context-budget";
import { resolveProviderSwitchContextTokens, resolveSharedContextLimit } from "../context/provider-handoff";
import {
	formatCompactTokenCount,
	formatProviderTokens,
	type ProviderRuntimeMetrics,
} from "../provider-metrics";
import { normalizeThinkingMode, resolveReasoningBudget } from "../reasoning";
import {
	formatDeepSeekPeakEffectiveLocal,
	resolveDeepSeekPricingSnapshot,
} from "../deepseek-peak-hours";
import type { SubagentModelProfile } from "../subagent-guidance";
import type { AutoUpdateMode, UpdateStatus } from "../update/extension-updater";
import type { ProviderUpdateStatus } from "../update/provider-updates";
import {
	emptyTokenUsageHistorySummary,
	TOKEN_USAGE_PROVIDERS,
	tokenUsageCacheHitPercent,
	type TokenUsageAggregate,
	type TokenUsageHistorySummary,
	type TokenUsageProvider,
} from "../token-usage-history";
import {
	emptyUsageExperimentSummary,
	type ExperimentRun,
	type ExperimentSummary,
} from "../usage-experiment";

export interface QuickAccessContextUsage {
	summary: string;
	breakdown: string;
}

export interface QuickAccessUsageLimit {
	id: string;
	label: string;
	description: string;
}

export interface QuickAccessApiProviderSummary {
	total: number;
	enabled: number;
}

export interface QuickAccessCocoStatus extends CocoProviderStatus {
	thinkingLevels?: readonly string[];
}

export interface QuickAccessCodexAccount {
	id: string;
	label: string;
	state: string;
	summary: string;
	/** Shown only here, so the user can tell the accounts apart; never logged. */
	email?: string;
	usagePercent?: number;
	usageReset?: string;
	limits?: readonly { label: string; description: string }[];
}

export interface QuickAccessClaudeAccount {
	id: string;
	label: string;
	state: string;
	summary: string;
	/** Shown only here, so the user can tell the accounts apart; never logged. */
	email?: string;
	usagePercent?: number;
	usageReset?: string;
	limits?: readonly QuickAccessUsageLimit[];
}

export interface QuickAccessDependencies {
	getLastThroughput?: () => string | undefined;
	getLastContextUsage?: () => QuickAccessContextUsage | undefined;
	getMemoryCount?: () => number;
	getLastPromptCache?: () => string | undefined;
	getSessionSummary?: () => string | undefined;
	getExpiredMemoryCount?: () => number;
	getCodexStatus?: () => string | undefined;
	getClaudeStatus?: () => string | undefined;
	getClaudeUsageLimits?: () => readonly QuickAccessUsageLimit[];
	getLocalMetrics?: () => ProviderRuntimeMetrics | undefined;
	getDeepSeekMetrics?: () => ProviderRuntimeMetrics | undefined;
	getCodexMetrics?: () => ProviderRuntimeMetrics | undefined;
	getClaudeMetrics?: () => ProviderRuntimeMetrics | undefined;
	getCodexSubscriptionUsage?: () => string | undefined;
	getSubagentProfiles?: () => readonly SubagentModelProfile[];
	/** Models that appeared after the user's last change to the subagent list and wait to be added. */
	getSubagentNewCount?: () => number;
	getTokenUsageHistory?: () => TokenUsageHistorySummary;
	getUsageExperiments?: () => ExperimentSummary;
	getDeepSeekBalance?: () => string | undefined;
	getCodexUsageLimitPercent?: () => number | undefined;
	getCodexUsageLimitReset?: () => string | undefined;
	getClaudeUsageLimitPercent?: () => number | undefined;
	getClaudeUsageLimitReset?: () => string | undefined;
	getMemoryContextTokens?: () => number;
	getApiProviderSummary?: () => QuickAccessApiProviderSummary;
	getProviderState?: (key: string) => ProviderState | undefined;
	getTotalMemoryCount?: () => number | undefined;
	getApiProviders?: () => Promise<readonly QuickAccessApiProvider[]>;
	getCodexUsageLimits?: () => readonly { label: string; description: string }[];
	/** Every configured Codex account; the models of each account are in the model picker. */
	getCodexAccounts?: () => readonly QuickAccessCodexAccount[];
	/** Every configured Claude account; the models of each account are in the model picker. */
	getClaudeAccounts?: () => readonly QuickAccessClaudeAccount[];
	getCocoStatus?: () => QuickAccessCocoStatus | undefined;
	/** Test seam for the Claude Code binary; production uses resolveClaudeCodeBinary. */
	resolveClaudeRuntime?: () => string | undefined;
	getProviderSnapshots?: () => ReadonlyMap<string, ProviderSnapshot>;
	getUpdateStatus?: () => UpdateStatus | undefined;
	getProviderUpdateStatus?: () => ProviderUpdateStatus | undefined;
	getRemoteStatus?: () => QuickAccessRemoteStatus | undefined;
	/** The shared nodividin model, reached with the Remote sign-in. */
	getNodividinStatus?: () => QuickAccessNodividinStatus | undefined;
}

/** The nodividin provider as Quick Access shows it. */
export interface QuickAccessNodividinStatus {
	enabled: boolean;
	access: "signedOut" | "unknown" | "ok" | "denied" | "expired" | "unreachable";
	account?: string;
	summary: string;
	detail: string;
	canStart: boolean;
	canStop: boolean;
	starting: boolean;
}

export function buildNodividinItem(status: QuickAccessNodividinStatus): QuickAccessItem {
	const children: QuickAccessItem[] = [
		new QuickAccessItem("nodividin.source", "Source", {
			description: status.enabled ? "On" : "Off",
			icon: toggleIcon(status.enabled),
			command: command("llamacpp.nodividin.toggle", "Toggle nodividin Source"),
		}),
	];
	let main = command("llamacpp.nodividin.refresh", "Refresh nodividin");
	if (status.enabled) {
		if (status.access === "signedOut") {
			main = command("llamacpp.nodividin.signIn", "Sign In to nodividin");
			children.push(new QuickAccessItem("nodividin.signIn", "Sign In to nodividin", {
				description: "the account Remote uses",
				icon: new vscode.ThemeIcon("account"),
				command: main,
			}));
		} else {
			if (status.account) {
				children.push(new QuickAccessItem("nodividin.account", "Account", {
					description: status.account,
					icon: new vscode.ThemeIcon("account"),
					tooltip: "The nodividin sign-in Remote uses. Sign out in Quick Access → Remote.",
				}));
			}
			if (status.access === "expired") {
				main = command("llamacpp.nodividin.signIn", "Sign In to nodividin Again");
				children.push(new QuickAccessItem("nodividin.signIn", "Sign In Again", { icon: new vscode.ThemeIcon("account"), command: main }));
			} else if (status.access === "denied") {
				main = command("llamacpp.nodividin.requestAccess", "Request nodividin API Access");
				children.push(new QuickAccessItem("nodividin.access", "Request API Access", {
					description: "nodividin.ee/api",
					icon: new vscode.ThemeIcon("link-external"),
					command: main,
				}));
			} else {
				children.push(new QuickAccessItem("nodividin.model", "Model", {
					description: status.summary,
					icon: new vscode.ThemeIcon(status.starting ? "loading~spin" : "symbol-class"),
					...(status.detail ? { tooltip: status.detail } : {}),
				}));
				if (status.canStart || status.starting) {
					main = command("llamacpp.nodividin.startModel", status.starting ? "Show the nodividin Start" : "Start a nodividin Model");
					children.push(new QuickAccessItem("nodividin.start", status.starting ? "Show Start Progress" : "Start a Model…", {
						icon: new vscode.ThemeIcon(status.starting ? "loading~spin" : "play"),
						tooltip: "Pick a model, then its context. Everyone with API access shares it; it stops after an hour without requests.",
						command: main,
					}));
				}
				if (status.canStop) {
					children.push(new QuickAccessItem("nodividin.stop", "Stop Model", {
						icon: new vscode.ThemeIcon("debug-stop"),
						command: command("llamacpp.nodividin.stopModel", "Stop the nodividin Model"),
					}));
				}
			}
			children.push(new QuickAccessItem("nodividin.refresh", "Refresh", {
				icon: new vscode.ThemeIcon("refresh"),
				command: command("llamacpp.nodividin.refresh", "Refresh nodividin"),
			}));
		}
	}
	return new QuickAccessItem("nodividin", "nodividin", {
		description: status.enabled ? status.summary : "Off",
		icon: new vscode.ThemeIcon("cloud"),
		tooltip: [
			"The shared model on api.nodividin.ee, with the nodividin sign-in Remote uses. Accounts with API access see the running model in the model picker.",
			status.enabled && status.detail ? status.detail : undefined,
		].filter(Boolean).join("\n"),
		command: main,
		children,
	});
}

/** SubHarness Remote as Quick Access shows it. */
export interface QuickAccessRemoteStatus {
	enabled: boolean;
	state: "off" | "connecting" | "signedOut" | "offline" | "refused" | "update" | "pending" | "online";
	summary: string;
	account?: string;
	viewers: number;
	devices: number;
	sharedChats: number;
}

export function buildRemoteItem(status: QuickAccessRemoteStatus): QuickAccessItem {
	const children: QuickAccessItem[] = [
		new QuickAccessItem("remote.enabled", "Remote Access", {
			description: status.enabled ? "On" : "Off",
			tooltip: "Connect this VS Code profile to the relay, so your linked devices can open chats marked Remote. While it is off, nothing is sent.",
			icon: toggleIcon(status.enabled),
			command: command("llamacpp.remote.toggle", "Turn Remote On or Off"),
		}),
	];
	if (status.enabled) {
		children.push(status.account
			? new QuickAccessItem("remote.account", "nodividin Account", {
				description: status.account,
				icon: new vscode.ThemeIcon("account"),
				tooltip: "Open the Remote menu to sign out of nodividin or manage this device.",
				command: command("llamacpp.remote.menu", "Show Remote Actions"),
			})
			: new QuickAccessItem("remote.signIn", "Sign In to nodividin", {
				icon: new vscode.ThemeIcon("account"),
				command: command("llamacpp.remote.signIn", "Sign In to nodividin"),
			}));
		if (status.state === "pending") {
			children.push(new QuickAccessItem("remote.linkThis", "Link This Device", { description: "shows a code", icon: new vscode.ThemeIcon("link"), command: command("llamacpp.remote.linkThisDevice", "Link This Device") }));
		}
		if (status.state === "online") {
			children.push(
				new QuickAccessItem("remote.link", "Link Another Device", { description: "enter its code", icon: new vscode.ThemeIcon("link"), command: command("llamacpp.remote.linkDevice", "Link Another Device") }),
				new QuickAccessItem("remote.devices", "Devices", { description: `${status.devices} linked`, icon: new vscode.ThemeIcon("device-mobile"), command: command("llamacpp.remote.devices", "Remote Devices") }),
				new QuickAccessItem("remote.chats", "Shared Chats", { description: String(status.sharedChats), icon: new vscode.ThemeIcon("comment-discussion"), tooltip: "Chats marked Remote in this window. Mark a chat with ⇅ in the chat history." }),
				new QuickAccessItem("remote.viewers", "Viewers", {
					description: status.viewers ? `${status.viewers} connected · disconnect all` : "none",
					icon: new vscode.ThemeIcon("debug-disconnect"),
					...(status.viewers ? { command: command("llamacpp.remote.disconnectAll", "Disconnect All Viewers") } : {}),
				}),
			);
		}
	}
	return new QuickAccessItem("remote", "Remote", {
		description: status.enabled ? status.summary : "Off",
		icon: new vscode.ThemeIcon("broadcast"),
		tooltip: "Open chats marked Remote from your phone, a browser or another VS Code. End-to-end encrypted.",
		command: command("llamacpp.remote.menu", "Show Remote Actions"),
		children,
	});
}

const AUTO_UPDATE_LABELS: Record<AutoUpdateMode, string> = { notify: "Notify", install: "Install automatically", off: "Off" };

export function buildUpdateItem(status: UpdateStatus, now = Date.now(), providers?: ProviderUpdateStatus): QuickAccessItem {
	const latest = status.latest?.version;
	const providerUpdates = providers?.updates ?? [];
	const summary = status.installing ? `installing ${latest ?? "update"}…`
		: status.installedVersion ? `${status.installedVersion} installed · reload`
			: status.available ? `update ${latest} available`
				: status.checking ? "checking…" : status.lastCheckAt ? "up to date" : "not checked yet";
	const providerSummary = providers?.updating ? "updating…"
		: providers?.checking ? "checking…"
			: providerUpdates.length > 0 ? `${providerUpdates.length} available`
				: providers?.reloadNeeded ? "reload to finish"
					: providers?.lastCheckAt ? "up to date" : "not checked yet";
	const providerTooltip = providers ? [
		...providerUpdates.map(update => `${update.name} ${update.installed} → ${update.latest}`),
		providers.lastCheckAt === undefined ? "Not checked yet." : `Last checked ${new Date(providers.lastCheckAt).toLocaleString()}.`,
		providers.error ? `Error: ${providers.error}` : undefined,
	].filter(Boolean).join("\n") : undefined;
	const providerAction = providers
		? new QuickAccessItem("update.providers", "Provider Runtime Updates", {
			description: `${providerSummary}${providers.mode === "off" ? " · off" : ""}`,
			tooltip: providerTooltip,
			icon: new vscode.ThemeIcon(providerUpdates.length > 0 ? "cloud-download" : "extensions"),
			command: providerUpdates.length > 0
				? command("llamacpp.updateProviders", "Update Provider Runtimes")
				: providers.reloadNeeded
					? command("workbench.action.reloadWindow", "Reload Window")
					: command("llamacpp.checkProviderUpdates", "Check Provider Updates"),
		})
		: undefined;
	const providerSuffix = providerUpdates.length > 0 ? " · provider updates" : "";
	if (status.distribution === "marketplace") {
		return new QuickAccessItem("update", "Updates", {
			description: `v${status.currentVersion} · Marketplace${providerSuffix}`,
			tooltip: "Installed from the VS Code Marketplace; VS Code installs SubHarness updates.",
			icon: new vscode.ThemeIcon("versions"),
			children: [
				new QuickAccessItem("update.marketplace", "SubHarness Updates", {
					description: "Through VS Code",
					tooltip: "VS Code's Extensions view installs SubHarness updates; this opens the SubHarness page there.",
					icon: new vscode.ThemeIcon("extensions"),
					command: command("llamacpp.checkForUpdates", "Check for SubHarness Updates"),
				}),
				...(providerAction ? [providerAction] : []),
			],
		});
	}
	const age = status.lastCheckAt === undefined ? undefined : Math.max(0, now - status.lastCheckAt);
	const ago = age === undefined ? "never" : age < 60_000 ? "just now" : age < 3_600_000 ? `${Math.floor(age / 60_000)} min ago` : age < 86_400_000 ? `${Math.floor(age / 3_600_000)} h ago` : `${Math.floor(age / 86_400_000)} d ago`;
	const manualWait = status.manualCheckAt === undefined ? 0 : Math.max(0, status.manualCheckAt - now);
	const action = status.installedVersion
		? new QuickAccessItem("update.reload", "Reload Window", { description: `use ${status.installedVersion}`, icon: new vscode.ThemeIcon("refresh"), command: command("workbench.action.reloadWindow", "Reload Window") })
		: status.available
			? new QuickAccessItem("update.install", "Install Update", { description: status.installing ? "installing…" : `${latest}`, tooltip: `Download ${status.latest!.asset.name}, verify its SHA-256 digest and install it.`, icon: new vscode.ThemeIcon("cloud-download"), command: command("llamacpp.installUpdate", "Install SubHarness Update") })
			: undefined;
	return new QuickAccessItem("update", "Updates", {
		description: `v${status.currentVersion} · ${summary}${providerSuffix}`,
		tooltip: `Installed version ${status.currentVersion}. Releases come from github.com/MrLordCat/SubHarness.`,
		icon: new vscode.ThemeIcon(status.available || status.installedVersion ? "cloud-download" : "versions"),
		children: [
			new QuickAccessItem("update.lastCheck", "Last Check", {
				description: status.checking ? "checking…" : status.error ? `${ago} · failed` : latest ? `${ago} · latest ${latest}` : ago,
				tooltip: [status.lastCheckAt === undefined ? "No update check yet." : `Checked ${new Date(status.lastCheckAt).toLocaleString()}.`, status.error,
					status.offline && status.mode !== "off" ? "GitHub was not reached; the automatic check retries after 30 minutes." : undefined].filter(Boolean).join("\n"),
				icon: new vscode.ThemeIcon(status.error ? "warning" : "history"),
			}),
			new QuickAccessItem("update.check", "Check for Updates", {
				description: status.checking ? "checking…" : manualWait > 0 ? `again in ${Math.ceil(manualWait / 60_000)} min` : undefined,
				tooltip: "Manual checks ask GitHub at most once every 5 minutes; a check within that time shows the last result.",
				icon: new vscode.ThemeIcon("sync"),
				command: command("llamacpp.checkForUpdates", "Check for SubHarness Updates"),
			}),
			...(action ? [action] : []),
			new QuickAccessItem("update.mode", "SubHarness Updates", {
				description: AUTO_UPDATE_LABELS[status.mode],
				tooltip: "Notify: check every 5 hours and offer new releases. Install automatically: download, verify and install them, then offer a reload. Off: only manual checks.",
				icon: toggleIcon(status.mode !== "off"),
				command: command("llamacpp.chooseAutoUpdateMode", "Choose Automatic Update Mode"),
			}),
			...(providerAction ? [providerAction] : []),
		],
	});
}

/** Capture source data once so asynchronous profile rendering cannot mix snapshots. */
function captureProviderView(dependencies: QuickAccessDependencies) {
	const snapshots = new Map(dependencies.getProviderSnapshots?.() ?? []);
	const metrics = new Map([...snapshots].map(([id, snapshot]) => [id, snapshot.metrics]));
	const accounts = new Map([...snapshots].map(([id, snapshot]) => [id, snapshot.accountSummary]));
	const legacyMetrics = { local: dependencies.getLocalMetrics, deepseek: dependencies.getDeepSeekMetrics, codex: dependencies.getCodexMetrics, claude: dependencies.getClaudeMetrics };
	for (const [id, getMetrics] of Object.entries(legacyMetrics)) { if (getMetrics) { metrics.set(id, getMetrics()); } }
	if (dependencies.getCodexStatus) { accounts.set("codex", dependencies.getCodexStatus()); }
	if (dependencies.getClaudeStatus) { accounts.set("claude", dependencies.getClaudeStatus()); }
	const states = new Map<string, ProviderState | undefined>([...snapshots].map(([id, snapshot]) => [id, snapshot.state]));
	return { snapshots, metrics, accounts, state: (id: string) => {
		if (!states.has(id) && dependencies.getProviderState) { states.set(id, dependencies.getProviderState(id)); }
		return states.get(id);
	} };
}

// Compatibility for existing consumers; production wiring uses named dependencies.
const LEGACY_QUICK_ACCESS_KEYS: readonly (keyof QuickAccessDependencies)[] = [
	"getLastThroughput", "getLastContextUsage", "getMemoryCount", "getLastPromptCache", "getSessionSummary",
	"getExpiredMemoryCount", "getCodexStatus", "getClaudeStatus", "getClaudeUsageLimits",
	"getLocalMetrics", "getDeepSeekMetrics", "getCodexMetrics", "getClaudeMetrics", "getCodexSubscriptionUsage", "getSubagentProfiles",
	"getTokenUsageHistory", "getUsageExperiments", "getDeepSeekBalance", "getCodexUsageLimitPercent", "getCodexUsageLimitReset",
	"getClaudeUsageLimitPercent", "getClaudeUsageLimitReset", "getMemoryContextTokens", "getApiProviderSummary", "getProviderState",
	"getTotalMemoryCount", "getApiProviders", "getCodexUsageLimits", "getCocoStatus",
];

const THINKING_MODE_LABELS: Record<string, string> = { auto: "Auto", off: "Off", light: "Light", balanced: "Balanced", deep: "Deep" };
const TOOL_CALLING_MODE_LABELS: Record<string, string> = { classic: "Classic", apiDirect: "API Direct" };
const TOOL_RESULT_MODE_LABELS: Record<string, string> = { auto: "Auto", tool: "Tool Role", user: "User Text" };
const KNOWLEDGE_MODE_LABELS: Record<string, string> = { off: "Off", adaptive: "Adaptive", strict: "Strict" };

function modeLabel(labels: Record<string, string>, value: string): string {
	return labels[value] ?? value;
}

/** One icon per provider across roots, usage rows, profiles and the Subagents page. */
function providerIcon(key: string, color?: vscode.ThemeColor): vscode.ThemeIcon {
	switch (key) {
		case "local":
		case "primary":
			return new vscode.ThemeIcon("vm");
		case "deepseek":
			return new vscode.ThemeIcon("cloud", color);
		case "codex":
			return new vscode.ThemeIcon("hubot");
		case "claude":
			return new vscode.ThemeIcon("sparkle");
		case "coco":
			return new vscode.ThemeIcon("snowflake");
		case "api":
			return new vscode.ThemeIcon("server-environment");
		default:
			return new vscode.ThemeIcon(key.startsWith("api-") ? "server-environment" : "cloud");
	}
}

function accountTreeKey(accountId: string): string {
	return accountId ? `account.id.${accountId}` : "account.builtin";
}

/** Description for an enabled subscription provider, including its offline and runtime states. */
function subscriptionProviderDescription(
	enabled: boolean,
	runtimeMissing: boolean,
	state: ProviderState | undefined,
	status: string | undefined,
	percent: number | undefined,
	reset: string | undefined
): string {
	if (!enabled) { return "Off"; }
	const effectiveStatus = status && status !== "Checking..." ? status : undefined;
	if (effectiveStatus && /not installed|runtime missing/i.test(effectiveStatus)) { return "Runtime missing"; }
	if (runtimeMissing && !effectiveStatus) { return "Runtime missing"; }
	if (state === "offline") { return "Offline"; }
	if (effectiveStatus) { return formatProviderUsageLine(effectiveStatus, percent, reset); }
	if (state === "unconfigured") { return "Not signed in"; }
	if (state === "online") { return "Connected"; }
	return runtimeMissing ? "Runtime missing" : "Checking...";
}

/** A subscription account as the account rows need it (Codex and Claude share the layout). */
interface SubscriptionAccountRow {
	id: string;
	label: string;
	state: string;
	summary: string;
	email?: string;
	usagePercent?: number;
}

function subscriptionAccountDescription(account: SubscriptionAccountRow): string {
	return [
		account.email,
		account.summary,
		account.usagePercent !== undefined ? `${account.usagePercent}%` : undefined,
	].filter(Boolean).join(" · ");
}

function subscriptionAccountTooltip(account: SubscriptionAccountRow): string {
	const heading = account.email ? `${account.label} (${account.email})` : account.label;
	return `${heading}: ${account.summary}.\nSubagents try the account with the most limit left first.`;
}

function subscriptionAccountsSectionDescription(accounts: readonly SubscriptionAccountRow[]): string {
	const signedIn = accounts.filter(account => account.state === "connected").length;
	return `${accounts.length} ${accounts.length === 1 ? "account" : "accounts"} · ${signedIn} signed in`;
}

/** With several accounts the provider row lists each account's usage instead of one shared percent. */
function subscriptionProviderAccountsDescription(
	enabled: boolean,
	runtimeMissing: boolean,
	state: ProviderState | undefined,
	status: string | undefined,
	percent: number | undefined,
	reset: string | undefined,
	accounts: readonly { label: string; usagePercent?: number }[]
): string {
	if (accounts.length < 2) {
		return subscriptionProviderDescription(enabled, runtimeMissing, state, status, percent, reset);
	}
	const base = subscriptionProviderDescription(enabled, runtimeMissing, state, status, undefined, undefined);
	if (base === "Off" || base === "Offline" || base === "Not signed in" || base === "Checking..." || base === "Runtime missing") {
		return base;
	}
	const usage = accounts.flatMap(account =>
		account.usagePercent === undefined ? [] : [`${account.label} ${account.usagePercent}%`]);
	if (usage.length === 0) {
		return subscriptionProviderDescription(enabled, runtimeMissing, state, status, percent, reset);
	}
	return [base, ...usage].join(" · ");
}

/** Explains the "70% R:..." usage line in provider tooltips instead of leaving "R:" cryptic. */
function usageLineTooltip(status: string | undefined, percent: number | undefined, reset: string | undefined, hint: string): string {
	const lines: string[] = [];
	const clean = status && status !== "Checking..." ? status.replace(/\.$/, "") : undefined;
	if (clean) { lines.push(`${clean}.`); }
	if (percent !== undefined) {
		lines.push(`${percent}% of the 5-hour window used${reset ? `; resets ${reset}` : ""}.`);
		if (reset) { lines.push("R: on the row is that reset time in local time."); }
	}
	lines.push(hint);
	return lines.join("\n");
}

/** Where the Codex CLI in use comes from; cheap enough for every tree render. */
function codexCliDescription(): string {
	const configured = String(vscode.workspace.getConfiguration(CONFIG_SECTION).get("codexCliPath") ?? "").trim();
	if (configured) { return "Configured path"; }
	if (resolveBundledCodexCliPath()) { return "From the OpenAI extension"; }
	const root = codexCliStorage();
	if (root) {
		const executable = installedCodexCliPath(root);
		if (executable) {
			const version = installedCodexCliVersion(root);
			return version ? `Downloaded ${version}` : "Downloaded";
		}
	}
	if (resolveCodexCliPath()) { return "On PATH"; }
	return "Install or update";
}

function formatUsageDuration(durationMs: number): string {
	if (durationMs < 1_000) {
		return `${durationMs} ms`;
	}
	if (durationMs < 60_000) {
		return `${(durationMs / 1_000).toFixed(1)} s`;
	}
	return `${(durationMs / 60_000).toFixed(1)} min`;
}

function formatUsageHeadline(usage: TokenUsageAggregate): string {
	if (usage.requests === 0) {
		return "No data yet";
	}
	const cacheHit = tokenUsageCacheHitPercent(usage);
	const uncached = Math.max(0, usage.cacheEligibleInputTokens - usage.cachedInputTokens);
	return `${formatCompactTokenCount(usage.inputTokens)} in · ${formatCompactTokenCount(usage.outputTokens)} out · cache ${cacheHit === undefined ? "n/a" : `${cacheHit.toFixed(1)}%`}${cacheHit === undefined ? "" : ` · ${formatCompactTokenCount(uncached)} uncached`}`;
}

function usagePeriodItem(id: string, label: string, usage: TokenUsageAggregate): QuickAccessItem {
	const details = [
		new QuickAccessItem(`${id}.uncached`, "Uncached Input", {
			description: usage.cacheReportedRequests > 0
				? formatCompactTokenCount(Math.max(0, usage.cacheEligibleInputTokens - usage.cachedInputTokens))
				: "Not reported",
			tooltip: "Input tokens not served from the provider prompt cache",
			icon: new vscode.ThemeIcon("circle-outline"),
		}),
		new QuickAccessItem(`${id}.zeroCacheReads`, "Zero Cache Reads", {
			description: usage.cacheReportedRequests > 0
				? `${usage.zeroCacheReadRequests}/${usage.cacheReportedRequests}`
				: "Not reported",
			tooltip: "Completed requests where cache telemetry was reported but cached input was zero",
			icon: new vscode.ThemeIcon(usage.zeroCacheReadRequests > 0 ? "warning" : "pass"),
		}),
	];
	if (usage.cacheWriteInputTokens > 0) {
		details.push(new QuickAccessItem(`${id}.cacheWrites`, "Cache Writes", {
			description: formatCompactTokenCount(usage.cacheWriteInputTokens),
			tooltip: "Input tokens written to the provider prompt cache (reported by Claude)",
			icon: new vscode.ThemeIcon("save"),
		}));
	}
	if (usage.reasoningOutputTokens > 0) {
		details.push(new QuickAccessItem(`${id}.reasoning`, "Reasoning Output", {
			description: formatCompactTokenCount(usage.reasoningOutputTokens),
			icon: new vscode.ThemeIcon("lightbulb"),
		}));
	}
	if (usage.modelTurns > 0) {
		details.push(new QuickAccessItem(`${id}.turns`, "Model Turns", {
			description: String(usage.modelTurns),
			icon: new vscode.ThemeIcon("git-pull-request-go-to-changes"),
		}));
	}
	if (usage.durationMs > 0) {
		details.push(new QuickAccessItem(`${id}.duration`, "Provider Time", {
			description: formatUsageDuration(usage.durationMs),
			icon: new vscode.ThemeIcon("clock"),
		}));
	}
	const children = [
		new QuickAccessItem(`${id}.requests`, "Requests", {
			description: `${usage.requests}${usage.estimatedRequests > 0 ? ` · ${usage.estimatedRequests} estimated` : ""}`,
			tooltip: "Completed provider requests recorded by this extension",
			icon: new vscode.ThemeIcon("list-numbered"),
		}),
		new QuickAccessItem(`${id}.input`, "Input Tokens", {
			description: formatCompactTokenCount(usage.inputTokens),
			icon: new vscode.ThemeIcon("arrow-right"),
		}),
		new QuickAccessItem(`${id}.output`, "Output Tokens", {
			description: formatCompactTokenCount(usage.outputTokens),
			icon: new vscode.ThemeIcon("arrow-left"),
		}),
		new QuickAccessItem(`${id}.cache`, "Cache Hit", {
			description: usage.cacheReportedRequests > 0
				? `${tokenUsageCacheHitPercent(usage)?.toFixed(1) ?? "0.0"}% · ${formatCompactTokenCount(usage.cachedInputTokens)}/${formatCompactTokenCount(usage.cacheEligibleInputTokens)}`
				: "Not reported",
			tooltip: "Cache-read tokens divided by input tokens for requests where the provider reported cache telemetry",
			icon: new vscode.ThemeIcon("database"),
		}),
		new QuickAccessItem(`${id}.details`, "Details", {
			tooltip: "Uncached input, zero-cache reads and extra provider counters",
			icon: new vscode.ThemeIcon("list-tree"),
			children: details,
		}),
	];
	return new QuickAccessItem(id, label, {
		description: formatUsageHeadline(usage),
		icon: new vscode.ThemeIcon(label === "Today" ? "calendar" : "history"),
		children,
	});
}

function usageProviderItem(
	provider: TokenUsageProvider,
	label: string,
	usage: TokenUsageHistorySummary,
	metrics: ProviderRuntimeMetrics | undefined
): QuickAccessItem {
	const children = [
		usagePeriodItem(`usage.${provider}.today`, "Today", usage.today.providers[provider]),
		usagePeriodItem(`usage.${provider}.week`, "Last 7 Days", usage.week.providers[provider]),
		...(provider === "api" ? [] : [new QuickAccessItem(`usage.${provider}.current`, metrics?.phase === "running" ? "Current Request" : "Last Request", {
			description: formatProviderTokens(metrics),
			icon: new vscode.ThemeIcon("pulse"),
			children: runtimeMetricItems(`usage.${provider}.current`, metrics, undefined),
		})]),
	];
	return new QuickAccessItem(`usage.${provider}`, label, {
		description: formatUsageHeadline(usage.today.providers[provider]),
		icon: providerIcon(provider),
		children,
	});
}

const usageProviderLabels: Record<TokenUsageProvider, string> = {
	local: "Local",
	deepseek: "DeepSeek",
	codex: "Codex",
	claude: "Claude",
	coco: "Coco",
	api: "API profiles",
};

function formatExperimentSavings(value: number | undefined): string {
	if (value === undefined) {
		return "n/a";
	}
	return value >= 0 ? `${value.toFixed(1)}% saved` : `${Math.abs(value).toFixed(1)}% more`;
}

function experimentRunItem(id: string, label: string, run: ExperimentRun): QuickAccessItem {
	const codex = run.providers.codex;
	const providerItems = TOKEN_USAGE_PROVIDERS
		.filter(provider => run.providers[provider]?.requests > 0)
		.map(provider => usagePeriodItem(`${id}.${provider}`, usageProviderLabels[provider], run.providers[provider]));
	const modelItems = Object.entries(run.models)
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([model, usage]) => new QuickAccessItem(`${id}.model.${model}`, model, {
			description: formatUsageHeadline(usage),
			tooltip: `${usage.requests} completed requests`,
			icon: new vscode.ThemeIcon("symbol-method"),
		}));
	return new QuickAccessItem(id, label, {
		description: codex ? `Codex ${formatCompactTokenCount(codex.inputTokens)} in · ${formatCompactTokenCount(codex.outputTokens)} out` : `${run.variant} · no Codex requests`,
		tooltip: `${run.label}\nStarted: ${new Date(run.startedAt).toLocaleString()}${run.stoppedAt ? `\nStopped: ${new Date(run.stoppedAt).toLocaleString()}` : ""}`,
		icon: new vscode.ThemeIcon(run.variant === "baseline" ? "beaker" : "organization"),
		children: [
			...providerItems,
			new QuickAccessItem(`${id}.models`, "Models", {
				description: `${modelItems.length} recorded`,
				icon: new vscode.ThemeIcon("list-tree"),
				children: modelItems.length > 0
					? modelItems
					: [new QuickAccessItem(`${id}.models.none`, "No model samples", { icon: new vscode.ThemeIcon("info") })],
			}),
		],
	});
}

export function formatEndpointLabel(value: string): string {
	try {
		const url = new URL(value);
		const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
		return `${url.host}${path}`;
	} catch {
		return value.length > 36 ? `${value.slice(0, 33)}...` : value;
	}
}

/**
 * One-line provider status with the live usage limit, e.g.
 * `Connected (Plus): 70% R:2.08 17:25`. The `R` is the window reset time in
 * `D.MM HH:MM` form so reset moments are visible without expanding the group.
 */
export function formatProviderUsageLine(
	status: string,
	percent: number | undefined,
	resetLabel: string | undefined
): string {
	if (percent === undefined) {
		return status;
	}
	return resetLabel
		? `${status}: ${percent}% R:${resetLabel}`
		: `${status}: ${percent}%`;
}

/** Separates the used percentage from the reset moment: Codex writes "· resets", Claude "/ resets". */
const USAGE_LIMIT_RESET_MARKER = /\s+[·/]\s+resets\s+/;

interface UsageLimitSource {
	tooltip: string;
	resetTooltip: string;
	command: vscode.Command;
}

/**
 * Subscription window row: the short "87% used" summary stays on the parent
 * row and the reset moment moves to an indented child row. The combined
 * "87% used · resets 9/23/2026, 3:11:00 PM" text did not fit the sidebar width
 * and was truncated exactly where the reset time starts.
 */
function usageLimitItem(id: string, label: string, description: string, source: UsageLimitSource): QuickAccessItem {
	const marker = USAGE_LIMIT_RESET_MARKER.exec(description);
	const used = marker ? description.slice(0, marker.index) : description;
	const reset = marker ? description.slice(marker.index + marker[0].length).trim() : "";
	return new QuickAccessItem(id, label, {
		description: used,
		tooltip: source.tooltip,
		icon: new vscode.ThemeIcon("dashboard"),
		command: source.command,
		expanded: true,
		children: reset
			? [new QuickAccessItem(`${id}.reset`, "Next Reset", {
				description: reset,
				tooltip: source.resetTooltip,
				icon: new vscode.ThemeIcon("clock"),
			})]
			: undefined,
	});
}

function codexUsageLimitItem(id: string, label: string, description: string): QuickAccessItem {
	return usageLimitItem(id, label, description, {
		tooltip: "ChatGPT subscription usage windows from the official Codex rate-limits endpoint (5-hour and weekly windows on Plus/Pro plans). Refreshes after each request, when Quick Access opens, after a reset and every 15 minutes.",
		resetTooltip: "Reset moment of this subscription window (local time), reported by the Codex rate-limits endpoint.",
		command: command("llamacpp.codexShowStatus", "Show Codex Subscription Status"),
	});
}

function claudeUsageLimitItem(id: string, label: string, description: string): QuickAccessItem {
	return usageLimitItem(id, label, description, {
		tooltip: "Claude subscription rate-limit window reported by the Claude Agent SDK. Refreshes automatically, so you can see when each limit resets.",
		resetTooltip: "Reset moment of this subscription window (local time), reported by the Claude Agent SDK.",
		command: command("llamacpp.claudeShowStatus", "Show Claude Subscription Status"),
	});
}

/**
 * Quick Access card for one enabled API profile: source state, provider
 * balance (OpenRouter / Cloudflare) and the configured context window.
 */
export function buildApiProfileItem(
	profile: QuickAccessApiProvider,
	state: ProviderState | undefined,
	metrics?: ProviderRuntimeMetrics,
	detail?: string,
	sharedContext?: number
): QuickAccessItem {
	const id = `api.${profile.id}`;
	const balance = profile.protocol === "cursor" ? undefined : profile.balance;
	// Cursor and OpenCode follow the shared working context, not the profile slider.
	const shared = sharedContext !== undefined && followsSharedContext(profile) ? sharedContext : undefined;
	const sharedWorking = shared === undefined ? undefined : Math.min(shared, profile.maximumContextLength ?? shared);
	const workingText = sharedWorking !== undefined
		? `${formatCompactTokenCount(sharedWorking)} shared`
		: profile.contextLength === undefined ? undefined : formatCompactTokenCount(profile.contextLength);
	const openManager = command("llamacpp.openApiProviders", "Manage API Providers");
	return new QuickAccessItem(id, profile.name, {
		description: state === "unsupported" ? "Unsupported API" : state === "offline" ? "Offline" : profile.hasApiKey ? "API provider" : "No API key",
		icon: providerIcon("api"),
		tooltip: [profile.baseUrl, detail, workingText ? `Working context: ${workingText}` : undefined].filter(Boolean).join("\n"),
		command: openManager,
		children: [
			...providerRuntimeItems(id, metrics),
			...(balance ? [new QuickAccessItem(`${id}.balance`, balance.label ?? "Balance", {
				description: balance.usage ? providerUsageSummary(balance.usage) : balance.summary,
				tooltip: balance.tooltip + (profile.balanceUpdating ? "\nRefreshing cached values…" : ""), icon: new vscode.ThemeIcon("credit-card"), expanded: true,
				children: balance.rows?.length ? balance.rows.map(row => new QuickAccessItem(`${id}.balance.${row.id}`, row.label, { description: row.summary, tooltip: row.tooltip, icon: new vscode.ThemeIcon("credit-card") })) : undefined,
			})] : []),
			new QuickAccessItem(`${id}.context`, "Maximum Context", {
				description: profile.maximumContextLength === undefined ? "Detecting" : formatCompactTokenCount(profile.maximumContextLength),
				tooltip: profile.contextMaximumReported ? "Maximum context discovered from the provider's models." : "The API has not reported a maximum; discovery may use a fallback.",
				icon: new vscode.ThemeIcon("symbol-numeric"),
			}),
		],
	});
}

export function providerRuntimeItems(id: string, metrics?: ProviderRuntimeMetrics): QuickAccessItem[] {
	if (!metrics) { return []; }
	return runtimeMetricItems(id, metrics, undefined, "runtimeContext");
}

export function buildProviderSnapshotItem(snapshot: ProviderSnapshot): QuickAccessItem {
	return new QuickAccessItem(`provider.${snapshot.sourceId}`, snapshot.label, {
		description: snapshot.accountSummary ?? snapshot.state, tooltip: snapshot.summary, icon: providerIcon(snapshot.sourceId),
		children: [...providerRuntimeItems(`provider.${snapshot.sourceId}`, snapshot.metrics),
			...(snapshot.usage ? [new QuickAccessItem(`provider.${snapshot.sourceId}.usage`, "Usage", { description: providerUsageSummary(snapshot.usage), tooltip: snapshot.usage.origin })] : []),
		],
	});
}
export function buildCocoItem(
	enabled: boolean, status: QuickAccessCocoStatus | undefined, contextLength: number, metrics?: ProviderRuntimeMetrics, sharedContext?: number
): QuickAccessItem {
	const summary = enabled ? status?.summary ?? "Checking..." : "Off";
	const measuredWindow = metrics?.contextWindowTokens;
	const window = measuredWindow ?? contextLength;
	const tooltip = [
		"Snowflake Cortex Code connection checked through ACP; no model request is sent.",
		status?.checkedAt ? `Last check: ${new Date(status.checkedAt).toLocaleString()}` : undefined,
		sharedContext !== undefined
			? `Shared working context: ${formatCompactTokenCount(Math.min(sharedContext, window))} (capped by the ${formatCompactTokenCount(window)} model window; Coco CLI auto-compacts natively at about ${formatCompactTokenCount(cocoNativeCompactionTokens(sharedContext, window))}).`
			: undefined,
	].filter(Boolean).join("\n");
	return new QuickAccessItem("coco", "Coco", {
		description: summary,
		icon: providerIcon("coco"),
		tooltip,
		command: command("llamacpp.cocoShowStatus", "Check Coco Connection Status"),
		children: [
			...providerRuntimeItems("coco", metrics),
			new QuickAccessItem("coco.source", "Source", {
				description: enabled ? "On" : "Off", icon: toggleIcon(enabled),
				command: command("llamacpp.toggleCoco", "Toggle Coco Source"),
			}),
			new QuickAccessItem("coco.connection", "Snowflake Connection", {
				description: status?.connection ?? "Automatic / CLI default", icon: new vscode.ThemeIcon("plug"),
				command: command("llamacpp.cocoSelectConnection", "Select Coco Snowflake Connection"),
			}),
			new QuickAccessItem("coco.models", "Refresh Models", {
				description: status?.modelCount ? `${status.modelCount} models` : "Catalog not loaded",
				icon: new vscode.ThemeIcon("refresh"),
				command: command("llamacpp.cocoRefreshModels", "Refresh Coco Models"),
			}),
			new QuickAccessItem("coco.context", "Context Window", {
				description: `${formatCompactTokenCount(window)} ${measuredWindow !== undefined ? "measured" : "fallback"}`,
				icon: new vscode.ThemeIcon("symbol-numeric"),
				tooltip: measuredWindow !== undefined
					? "The last measured model window; exact model baselines and live windows are used in the model picker."
					: "The global fallback Coco context window. Exact model baselines and live windows are used in the model picker.",
			}),
			new QuickAccessItem("coco.settings", "Coco Settings", {
				icon: new vscode.ThemeIcon("settings-gear"),
				command: command("llamacpp.cocoOpenSettings", "Open Coco Settings"),
			}),
			new QuickAccessItem("coco.snowflake", "Open Snowflake Coco", {
				tooltip: "Open the Snowflake Coco panel, or find the Snowflake extension if it is not installed.",
				icon: new vscode.ThemeIcon("link-external"),
				command: command("llamacpp.cocoOpenSnowflake", "Open Snowflake Coco"),
			}),
		],
	});
}

const QUICK_ACCESS_REFRESH_DELAY_MS = 200;
export class LlamaQuickActionsProvider implements vscode.TreeDataProvider<QuickAccessItem>, vscode.Disposable {
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
	private refreshTimer: ReturnType<typeof setTimeout> | undefined;

	private readonly dependencies: QuickAccessDependencies;
	constructor(dependencies: QuickAccessDependencies | (() => string | undefined) = {}, ...legacy: unknown[]) {
		this.dependencies = typeof dependencies === "function"
			? Object.fromEntries(LEGACY_QUICK_ACCESS_KEYS.map((key, index) => [key, [dependencies, ...legacy][index]]).filter(([, value]) => value !== undefined)) as QuickAccessDependencies
			: dependencies;
	}
	private get getLastThroughput() { return this.dependencies.getLastThroughput ?? (() => undefined); }
	private get getLastContextUsage() { return this.dependencies.getLastContextUsage ?? (() => undefined); }
	private get getMemoryCount() { return this.dependencies.getMemoryCount ?? (() => 0); }
	private get getLastPromptCache() { return this.dependencies.getLastPromptCache ?? (() => undefined); }
	private get getSessionSummary() { return this.dependencies.getSessionSummary ?? (() => undefined); }
	private get getExpiredMemoryCount() { return this.dependencies.getExpiredMemoryCount ?? (() => 0); }
	private get getClaudeUsageLimits() { return this.dependencies.getClaudeUsageLimits ?? (() => []); }
	private get getCodexSubscriptionUsage() { return this.dependencies.getCodexSubscriptionUsage ?? (() => undefined); }
	private get getSubagentProfiles() { return this.dependencies.getSubagentProfiles ?? (() => []); }
	private get getSubagentNewCount() { return this.dependencies.getSubagentNewCount ?? (() => 0); }
	private get getTokenUsageHistory() { return this.dependencies.getTokenUsageHistory ?? emptyTokenUsageHistorySummary; }
	private get getUsageExperiments() { return this.dependencies.getUsageExperiments ?? emptyUsageExperimentSummary; }
	private get getDeepSeekBalance() { return this.dependencies.getDeepSeekBalance ?? (() => undefined); }
	private get getCodexUsageLimitPercent() { return this.dependencies.getCodexUsageLimitPercent ?? (() => undefined); }
	private get getCodexUsageLimitReset() { return this.dependencies.getCodexUsageLimitReset ?? (() => undefined); }
	private get getClaudeUsageLimitPercent() { return this.dependencies.getClaudeUsageLimitPercent ?? (() => undefined); }
	private get getClaudeUsageLimitReset() { return this.dependencies.getClaudeUsageLimitReset ?? (() => undefined); }
	private get getMemoryContextTokens() { return this.dependencies.getMemoryContextTokens ?? (() => 0); }
	private get getApiProviderSummary() { return this.dependencies.getApiProviderSummary ?? (() => ({ total: 0, enabled: 0 })); }
	private get getTotalMemoryCount() { return this.dependencies.getTotalMemoryCount ?? (() => undefined); }
	private get getApiProviders() { return this.dependencies.getApiProviders ?? (async () => []); }
	private get getCodexUsageLimits() { return this.dependencies.getCodexUsageLimits ?? (() => []); }
	private get getCodexAccounts() { return this.dependencies.getCodexAccounts ?? (() => []); }
	private get getClaudeAccounts() { return this.dependencies.getClaudeAccounts ?? (() => []); }
	private get getCocoStatus() { return this.dependencies.getCocoStatus ?? (() => undefined); }

	refresh(): void {
		// Live turns, provider ticks and status probes ask for a refresh several
		// times a second while an agent runs; one rebuild per window is enough.
		if (this.refreshTimer) {
			return;
		}
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			this._onDidChangeTreeData.fire();
		}, QUICK_ACCESS_REFRESH_DELAY_MS);
	}

	dispose(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = undefined;
		}
		this._onDidChangeTreeData.dispose();
	}

	getTreeItem(element: QuickAccessItem): vscode.TreeItem {
		return element;
	}

	getChildren(element?: QuickAccessItem): vscode.ProviderResult<QuickAccessItem[]> {
		if (element) {
			return element.children ?? [];
		}
		return this.buildRootItems();
	}

	private async buildRootItems(): Promise<QuickAccessItem[]> {
		const view = captureProviderView(this.dependencies);
		const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
		// One provider-snapshot read per render: await the profile list before
		// building the Providers group; view stays the captured snapshot.
		let apiProfiles: readonly QuickAccessApiProvider[] = [];
		let apiProfilesUnavailable = false;
		try { apiProfiles = await this.getApiProviders(); }
		catch { apiProfilesUnavailable = true; }
		const serverUrl = String(config.get("serverUrl", DEFAULT_SERVER_URL) || DEFAULT_SERVER_URL);
		const deepSeekServerUrl = isDeepSeekEndpoint(serverUrl) ? serverUrl : DEEPSEEK_SERVER_URL;
		const localServerUrl = String(config.get("localServerUrl", DEFAULT_SERVER_URL) || DEFAULT_SERVER_URL);
		const localServerEnabled = config.get<boolean>("enableLocalServer", true) !== false;
		const configuredLocalOutput = Number(config.get("localDefaultMaxOutputTokens", 32768));
		const configuredOutputCap = Number(config.get("maxOutputTokensCap", 131072));
		const localOutputCap = Math.min(
			Number.isFinite(configuredLocalOutput)
				? Math.min(131072, Math.max(1024, Math.floor(configuredLocalOutput)))
				: 32768,
			Number.isFinite(configuredOutputCap)
				? Math.min(393216, Math.max(128, Math.floor(configuredOutputCap)))
				: 131072,
			32768,
		);
		const deepSeekEnabled = config.get<boolean>("enableDeepSeek", true) !== false;
		const deepSeekCompactionSummary = config.get<boolean>("deepSeekCompactionSummary", false) === true;
		const compactionTargetRatio = normalizeCompactionTargetRatio(
			config.get("compactionTargetRatio", DEFAULT_COMPACTION_TARGET_RATIO)
		);
		const deepSeekContextLength = Number(config.get("deepSeekContextLength", 258_400)) || 258_400;
		const deepSeekMaxOutputTokens = Number(config.get("deepSeekDefaultMaxOutputTokens", 70_000)) || 70_000;
		const deepSeekPricing = resolveDeepSeekPricingSnapshot();
		const codexEnabled = config.get<boolean>("enableCodexSubscription", true) !== false;
		const codexDeferredToolsEnabled = config.get<boolean>("codexDeferNonCoreTools", true) !== false;
		const codexCacheKeepAliveEnabled = config.get<boolean>("codexCacheKeepAliveEnabled", false) === true;
		const codexCacheKeepAliveMs = Math.max(
			60_000,
			Math.min(3_600_000, Number(config.get("codexCacheKeepAliveMs", 45 * 60_000)) || 45 * 60_000)
		);
		const sharedContext = resolveSharedContextLimit(config);
		const claudeEnabled = config.get<boolean>("enableClaudeSubscription", true) !== false;
		const claudeContextLength = resolveClaudeContextLength(sharedContext);
		const cocoEnabled = config.get<boolean>("enableCoco", true) !== false;
		const thinkingMode = String(config.get("thinkingMode", "auto"));
		const reasoningBudget = Number(config.get("reasoningBudget", DEFAULT_LOCAL_REASONING_BUDGET));
		const effectiveReasoningBudget = resolveReasoningBudget(
			normalizeThinkingMode(thinkingMode),
			Number.isFinite(reasoningBudget) ? reasoningBudget : DEFAULT_LOCAL_REASONING_BUDGET
		);
		const toolResultMode = String(config.get("toolResultMode", "auto"));
		const toolCallingMode = String(config.get("toolCallingMode", "apiDirect"));
		const knowledgeMode = String(config.get("knowledgeMode", "adaptive"));
		const fileLoggingEnabled = config.get<boolean>("enableFileLogging", true) !== false;
		const streamChunkLoggingEnabled = config.get<boolean>("logStreamChunks", false) === true;
		const performanceStatusBarEnabled = config.get<boolean>("showPerformanceStatusBar", true) !== false;
		const contextUsageStatusBarEnabled = config.get<boolean>("showContextUsageStatusBar", true) !== false;
		const memoryEnabled = config.get<boolean>("memoryEnabled", true) !== false;
		const memoryCount = this.getMemoryCount();
		const expiredMemoryCount = this.getExpiredMemoryCount();
		const memoryContextTokens = this.getMemoryContextTokens();
		const totalMemoryCount = this.getTotalMemoryCount();
		const memoryDescription = memoryEnabled
			? `${memoryCount} entries${totalMemoryCount !== undefined && totalMemoryCount > memoryCount ? ` (of ${totalMemoryCount})` : ""}${expiredMemoryCount > 0 ? ` / ${expiredMemoryCount} expired` : ""} · ~${formatCompactTokenCount(memoryContextTokens)} tokens context`
			: "Off";
		const lastThroughput = this.getLastThroughput();
		const lastContextUsage = this.getLastContextUsage();
		const lastPromptCache = this.getLastPromptCache();
		const sessionSummary = this.getSessionSummary();
		const codexStatus = view.accounts.get("codex");
		const claudeStatus = view.accounts.get("claude");
		const codexUsageLimitPercent = this.getCodexUsageLimitPercent();
		const codexUsageLimitReset = this.getCodexUsageLimitReset();
		const claudeUsageLimitPercent = this.getClaudeUsageLimitPercent();
		const claudeUsageLimitReset = this.getClaudeUsageLimitReset();
		const claudeKeepAlive = resolveClaudeKeepAliveSettings(config);
		const claudeCacheKeepAliveEnabled = claudeKeepAlive.enabled;
		const claudeUsageLimits = this.getClaudeUsageLimits();
		const localMetrics = view.metrics.get("local");
		const deepSeekMetrics = view.metrics.get("deepseek");
		const codexMetrics = view.metrics.get("codex");
		const claudeMetrics = view.metrics.get("claude");
		const subagentProfiles = this.getSubagentProfiles();
		const tokenUsageHistory = this.getTokenUsageHistory();
		const usageExperiments = this.getUsageExperiments();
		const apiProviderSummary = this.getApiProviderSummary();

		const localState = view.state("local");
		const local = new QuickAccessItem("local", "Local LLM", {
			description: !localServerEnabled ? "Off" : localState === "offline" ? "Offline" : formatEndpointLabel(localServerUrl),
			tooltip: [localServerUrl, view.snapshots.get("local")?.summary].filter(Boolean).join("\n"),
			icon: providerIcon("local"),
			children: [
				new QuickAccessItem("local.source", "Source", {
					description: localServerEnabled ? "On" : "Off",
					tooltip: "Enable or disable the dedicated local model source",
					icon: toggleIcon(localServerEnabled),
					command: command("llamacpp.toggleLocalServer", "Toggle Local Server Source"),
				}),
				new QuickAccessItem("local.maxOutput", "Max Output", {
					description: formatCompactTokenCount(localOutputCap),
					tooltip: "Effective default max_tokens for local models: the lower of localDefaultMaxOutputTokens, maxOutputTokensCap, and the provider's 32K local output limit. A specific model or server may impose a lower limit.",
					icon: new vscode.ThemeIcon("output"),
					command: command("workbench.action.openSettings", "Open Local Output Setting", "@id:llamacpp.localDefaultMaxOutputTokens"),
				}),
				new QuickAccessItem("local.endpoint", "Endpoint", {
					description: formatEndpointLabel(localServerUrl),
					tooltip: localServerUrl,
					icon: new vscode.ThemeIcon("link"),
					command: command("llamacpp.setLocalServerUrl", "Set Local Server URL"),
				}),
			],
		});

		const deepSeekState = view.state("deepseek");
		const deepSeek = new QuickAccessItem("deepseek", "DeepSeek", {
			description: !deepSeekEnabled ? "Off"
				: deepSeekState === "offline" ? "Offline"
					: deepSeekState === "unconfigured" ? "No API key"
						: deepSeekState === "online"
							? `Connected${deepSeekPricing.isPeak ? " · peak" : ""}`
							: "Checking...",
			icon: providerIcon("deepseek", deepSeekEnabled && deepSeekPricing.isPeak ? new vscode.ThemeColor("charts.orange") : undefined),
			tooltip: [
				`DeepSeek API at ${formatEndpointLabel(deepSeekServerUrl)}`,
				`Maximum context: ${formatCompactTokenCount(deepSeekContextLength)} · Max output: ${formatCompactTokenCount(deepSeekMaxOutputTokens)}`,
				deepSeekState === "offline" ? view.snapshots.get("deepseek")?.summary : undefined,
			].filter(Boolean).join("\n"),
			children: [
				new QuickAccessItem("deepseek.source", "Source", {
					description: deepSeekEnabled ? "On" : "Off",
					tooltip: "Enable or disable the dedicated DeepSeek source",
					icon: toggleIcon(deepSeekEnabled),
					command: command("llamacpp.toggleDeepSeek", "Toggle DeepSeek Source"),
				}),
				new QuickAccessItem("deepseek.balance", "Balance", {
					description: this.getDeepSeekBalance() ?? "n/a",
					tooltip: "DeepSeek account balance from the official /user/balance endpoint. Refreshes after each DeepSeek request, when Quick Access opens and every 15 minutes.",
					icon: new vscode.ThemeIcon("credit-card"),
				}),
				new QuickAccessItem("deepseek.peakHours", "Peak Hours", {
					description: deepSeekPricing.state === "flat"
						? `Starts ${formatDeepSeekPeakEffectiveLocal()} (local)`
						: deepSeekPricing.isPeak
							? `Peak · 2× price · until ${deepSeekPricing.nextTransitionLocal} (local)`
							: `Off-peak · ½ price · next peak ${deepSeekPricing.nextTransitionLocal} (local)`,
					tooltip: [
						"DeepSeek peak/off-peak billing from 16:00 UTC, Aug 16 2026. Peak: 01:00–04:00 and 06:00–10:00 UTC, Monday–Friday; weekends and all other hours are off-peak (half the peak rate).",
						`Local peak windows: ${deepSeekPricing.peakWindowsLocal}.`,
						"v4-pro per 1M tokens (cache miss / output): off-peak $0.66 / $1.98, peak $1.32 / $3.96.",
					].join("\n"),
					icon: new vscode.ThemeIcon(
						deepSeekPricing.state === "flat" ? "calendar" : deepSeekPricing.isPeak ? "flame" : "moon",
						deepSeekPricing.isPeak ? new vscode.ThemeColor("charts.orange") : undefined
					),
				}),
				new QuickAccessItem("deepseek.compactionSummary", "AI Compaction Summaries", {
					description: deepSeekCompactionSummary ? "On (paid)" : "Off",
					tooltip: "Use deepseek-v4-flash for semantic summaries when local or DeepSeek HTTP history is compacted. Each compaction makes a separate paid API request; failures use the local fallback. Chat compaction follows llamacpp.chat.compactionModel first; Claude and Codex keep their native compaction paths.",
					icon: toggleIcon(deepSeekCompactionSummary),
					command: command("llamacpp.toggleDeepSeekCompactionSummary", "Toggle DeepSeek Compaction Summaries"),
				}),
				// The endpoint and the API key are set in the same dialog.
				new QuickAccessItem("deepseek.endpoint", "Endpoint & API Key", {
					description: formatEndpointLabel(deepSeekServerUrl),
					tooltip: deepSeekServerUrl,
					icon: new vscode.ThemeIcon("key"),
					command: command("llamacpp.configureDeepSeek", "Configure DeepSeek"),
				}),
			],
		});

		// «Usage Limit» is only a fallback for when the rate-limits endpoint has no
		// window data — otherwise it repeats the explicit Session/Weekly rows.
		const codexUsageLimits = this.getCodexUsageLimits();
		const codexAccounts = this.getCodexAccounts();
		const codexHasMultipleAccounts = codexAccounts.length > 1;
		const codexAccountItems = codexAccounts.map(account => {
			const accountId = account.id;
			const signedIn = account.state === "connected";
			const treeId = `codex.${accountTreeKey(account.id)}`;
			return new QuickAccessItem(treeId, account.label, {
				description: subscriptionAccountDescription(account),
				tooltip: subscriptionAccountTooltip(account),
				icon: new vscode.ThemeIcon(signedIn ? "account" : "warning"),
				command: command("llamacpp.codexShowStatus", `Show Status of ${account.label}`, { accountId }),
				children: [
					...(codexHasMultipleAccounts
						? (account.limits ?? []).map((limit, index) =>
							codexUsageLimitItem(`${treeId}.usageLimit.${index}`, limit.label, limit.description))
						: []),
					new QuickAccessItem(`${treeId}.signIn`, signedIn ? "Sign In Again" : "Sign In", {
						icon: new vscode.ThemeIcon("sign-in"),
						tooltip: signedIn
							? "Sign in again to this Codex home; the current login of this account is replaced."
							: "Open the ChatGPT sign-in flow for this account in your browser",
						command: command("llamacpp.codexAccountSignIn", `Sign In to ${account.label}`, { accountId }),
					}),
					new QuickAccessItem(`${treeId}.signOut`, "Sign Out", {
						icon: new vscode.ThemeIcon("sign-out"),
						tooltip: "Sign out of this account only; the other ChatGPT account stays signed in",
						command: command("llamacpp.codexAccountSignOut", `Sign Out of ${account.label}`, { accountId }),
					}),
					...(account.id
						? [new QuickAccessItem(`${treeId}.remove`, "Remove Account", {
							icon: new vscode.ThemeIcon("trash"),
							tooltip: "Remove this account from Quick Access. Its ~/.codex-<id> folder and login stay on disk, so adding the same id again restores it.",
							command: command("llamacpp.removeCodexAccount", `Remove Codex Account ${account.label}`, { accountId }),
						})]
						: []),
				],
			});
		});
		const codexState = view.state("codex");
		const codexCli = codexCliDescription();
		const codexRuntimeMissing = codexCli === "Install or update";
		const codex = new QuickAccessItem("codex", "Codex", {
			description: subscriptionProviderAccountsDescription(codexEnabled, codexRuntimeMissing, codexState, codexStatus, codexUsageLimitPercent, codexUsageLimitReset, codexAccounts),
			icon: providerIcon("codex"),
			tooltip: [
				usageLineTooltip(codexStatus, codexUsageLimitPercent, codexUsageLimitReset, "Expand for accounts, CLI, usage windows and settings; ChatGPT Accounts opens the subscription status."),
				codexState === "offline" ? view.snapshots.get("codex")?.summary : undefined,
				`Working context: ${codexMetrics?.contextWindowTokens ? `${formatCompactTokenCount(Math.min(sharedContext, codexMetrics.contextWindowTokens))} shared / ${formatCompactTokenCount(codexMetrics.contextWindowTokens)} max` : `${formatCompactTokenCount(sharedContext)} shared`}.`,
			].filter(Boolean).join("\n"),
			children: [
				// Always present: adding a second subscription starts here, and each
				// account keeps its own sign-in without editing settings by hand.
				new QuickAccessItem("codex.accounts", "ChatGPT Accounts", {
					description: subscriptionAccountsSectionDescription(codexAccounts),
					tooltip: `${codexStatus ?? "Checking..."}\nClick for the subscription status. Expand to sign in to or add ChatGPT subscriptions; each account keeps its own Codex home, login, threads and usage windows, the picker shows every account's models in its own group, and subagents try the account with the most limit left first.`,
					icon: new vscode.ThemeIcon("account"),
					command: command("llamacpp.codexShowStatus", "Show Codex Subscription Status"),
					children: [
						...codexAccountItems,
						new QuickAccessItem("codex.accounts.add", "Add Account…", {
							description: "Second ChatGPT subscription",
							tooltip: "Create a new Codex account with its own home (~/.codex-<id>), then sign in to it. The window reloads so the account joins the picker.",
							icon: new vscode.ThemeIcon("add"),
							command: command("llamacpp.addCodexAccount", "Add Codex Account"),
						}),
					],
				}),
				new QuickAccessItem("codex.cli", "Codex CLI", {
					description: codexCli,
					tooltip: `Currently: ${codexCli}. Downloads the official Codex CLI from npm (checked against its sha512) into the extension's storage. Lookup order: configured path, OpenAI extension binary, downloaded CLI, codex on PATH.`,
					icon: new vscode.ThemeIcon("cloud-download"),
					command: command("llamacpp.codexInstallCli", "Install or Update Codex CLI"),
				}),
				...(codexHasMultipleAccounts
					? []
					: codexUsageLimits.length > 0
						? codexUsageLimits.map((limit, index) =>
							codexUsageLimitItem(`codex.usageLimit.${index}`, limit.label, limit.description)
						)
						: [
							// Fallback only: keeps the subscription window visible when the
							// endpoint returns no primary/secondary rate-limit data.
							codexUsageLimitItem(
								"codex.usageLimit",
								"Usage Limit",
								this.getCodexSubscriptionUsage() ?? "Usage unavailable"
							),
						]),
				new QuickAccessItem("codex.settings", "Settings", {
					description: `deferred ${codexDeferredToolsEnabled ? "on" : "off"} · keep-alive ${codexCacheKeepAliveEnabled ? "on" : "off"}`,
					tooltip: [
						"Subscription Source: use the ChatGPT subscription.",
						"Deferred Tools: keep Codex on VS Code tools and load uncommon tool schemas on demand.",
						"Cache Keep-Alive: refresh the server-side prompt cache while idle; pauses at 90% subscription usage.",
						"Ignore Usage-Limit Pause: keep the keep-alive running past that pause.",
					].join("\n"),
					icon: new vscode.ThemeIcon("settings-gear"),
					children: [
						new QuickAccessItem("codex.source", "Subscription Source", {
							description: codexEnabled ? "On" : "Off",
							icon: toggleIcon(codexEnabled),
							command: command("llamacpp.toggleCodexSubscription", "Toggle Codex Subscription Source"),
						}),
						new QuickAccessItem("codex.deferredTools", "Deferred Tools", {
							description: codexDeferredToolsEnabled ? "On" : "Off",
							icon: toggleIcon(codexDeferredToolsEnabled),
							tooltip: "Codex works only through VS Code tools: its built-in command, file, web, MCP, browser, plugin and subagent actions are blocked, so every action uses a native VS Code tool card. Uncommon extension, MCP and chat tool schemas load on demand through Codex tool search, which reduces repeated prompt tokens.",
							command: command("llamacpp.toggleCodexDeferredTools", "Toggle Codex Deferred Tools"),
						}),
						new QuickAccessItem("codex.cacheKeepAlive", "Cache Keep-Alive", {
							description: codexCacheKeepAliveEnabled
								? `On (${Math.round(codexCacheKeepAliveMs / 60_000)} min)`
								: "Off",
							tooltip: "Refreshes the Codex server-side prompt cache while idle so the next turn after a pause stays warm. Billed per token, so disabled by default. Pauses at 90% subscription usage.",
							icon: toggleIcon(codexCacheKeepAliveEnabled),
							command: command("llamacpp.toggleCodexCacheKeepAlive", "Toggle Codex Cache Keep-Alive"),
							children: [
								new QuickAccessItem("codex.cacheKeepAliveIgnoreUsage", "Ignore Usage-Limit Pause", {
									description: config.get<boolean>("codexCacheKeepAliveIgnoreUsageLimit", false) === true
										? "On"
										: "Off",
									tooltip: "When on, the Codex keep-alive continues even when the subscription usage limit reaches 90%.",
									icon: toggleIcon(config.get<boolean>("codexCacheKeepAliveIgnoreUsageLimit", false) === true),
									command: command("llamacpp.toggleCodexCacheKeepAliveIgnoreUsageLimit", "Toggle Codex Ignore Usage-Limit Pause"),
								}),
							],
						}),
					],
				}),
			],
		});

		const claudeAccounts = this.getClaudeAccounts();
		const claudeHasMultipleAccounts = claudeAccounts.length > 1;
		const claudeRuntime = (this.dependencies.resolveClaudeRuntime ?? resolveClaudeCodeBinary)();
		const claudeAccountItems = claudeAccounts.map(account => {
			const accountId = account.id;
			const signedIn = account.state === "connected";
			const treeId = `claude.${accountTreeKey(account.id)}`;
			return new QuickAccessItem(treeId, account.label, {
				description: subscriptionAccountDescription(account),
				tooltip: subscriptionAccountTooltip(account),
				icon: new vscode.ThemeIcon(signedIn ? "account" : "warning"),
				command: command("llamacpp.claudeShowStatus", `Show Status of ${account.label}`, { accountId }),
				children: [
					...(claudeHasMultipleAccounts
						? (account.limits ?? []).map(limit =>
							claudeUsageLimitItem(`${treeId}.limit.${limit.id}`, limit.label, limit.description))
						: []),
					new QuickAccessItem(`${treeId}.signIn`, signedIn ? "Sign In Again" : "Sign In", {
						icon: new vscode.ThemeIcon("sign-in"),
						tooltip: signedIn
							? "Sign in again to this Claude config folder; the current login of this account is replaced."
							: "Open the Claude sign-in flow for this account in your browser",
						command: command("llamacpp.claudeAccountSignIn", `Sign In to ${account.label}`, { accountId }),
					}),
					new QuickAccessItem(`${treeId}.signOut`, "Sign Out", {
						icon: new vscode.ThemeIcon("sign-out"),
						tooltip: "Sign out of this account only; the other Claude accounts stay signed in",
						command: command("llamacpp.claudeAccountSignOut", `Sign Out of ${account.label}`, { accountId }),
					}),
					...(account.id
						? [new QuickAccessItem(`${treeId}.remove`, "Remove Account", {
							icon: new vscode.ThemeIcon("trash"),
							tooltip: "Remove this account from Quick Access. Its ~/.claude-<id> folder and login stay on disk, so adding the same id again restores it. Its stored chat sessions are cleared.",
							command: command("llamacpp.removeClaudeAccount", `Remove Claude Account ${account.label}`, { accountId }),
						})]
						: []),
				],
			});
		});
		const addClaudeAccountItem = (label: string): QuickAccessItem => new QuickAccessItem("claude.accounts.add", label, {
			description: "Second Claude subscription",
			tooltip: "Create a new Claude account with its own config folder (~/.claude-<id>), then sign in to it. The window reloads so the account joins the picker.",
			icon: new vscode.ThemeIcon("add"),
			command: command("llamacpp.addClaudeAccount", "Add Claude Account"),
		});
		const claudeAccountsSection = new QuickAccessItem("claude.accounts", "Claude Accounts", {
			description: subscriptionAccountsSectionDescription(claudeAccounts),
			tooltip: `${claudeStatus ?? "Checking..."}\nExpand to sign in to or add Claude subscriptions; each account keeps its own CLAUDE_CONFIG_DIR, login, sessions and usage windows, the picker shows every account's models in its own group, and subagents try the account with the most limit left first.`,
			icon: new vscode.ThemeIcon("account"),
			command: command("llamacpp.claudeShowStatus", "Show Claude Subscription Status"),
			children: [
				...claudeAccountItems,
				addClaudeAccountItem("Add Account…"),
				new QuickAccessItem("claude.source", "Subscription Source", {
					description: claudeEnabled ? "On" : "Off",
					icon: toggleIcon(claudeEnabled),
					command: command("llamacpp.toggleClaudeSubscription", "Toggle Claude Subscription Source"),
				}),
			],
		});
		const claudeState = view.state("claude");
		const claude = new QuickAccessItem("claude", "Claude", {
			description: subscriptionProviderAccountsDescription(claudeEnabled, !claudeRuntime, claudeState, claudeStatus, claudeUsageLimitPercent, claudeUsageLimitReset, claudeAccounts),
			icon: providerIcon("claude"),
			tooltip: [
				usageLineTooltip(claudeStatus, claudeUsageLimitPercent, claudeUsageLimitReset, "Expand for accounts, usage limits, cache keep-alive and runtime; Claude Accounts opens the subscription status."),
				claudeState === "offline" ? view.snapshots.get("claude")?.summary : undefined,
				`Working context: ${formatCompactTokenCount(claudeContextLength)} shared / 1M max.`,
			].filter(Boolean).join("\n"),
			children: [
				claudeAccountsSection,
				// Shown only while the runtime is missing: an installed one needs no attention.
				...(claudeRuntime ? [] : [new QuickAccessItem("claude.runtime", "Claude Runtime", {
					description: "Runtime missing",
					tooltip: "Downloads the Claude Code runtime that matches the installed Agent SDK from npm (sha512 checked) into the extension's storage.",
					icon: new vscode.ThemeIcon("cloud-download"),
					command: command("llamacpp.claudeInstallRuntime", "Install Claude Runtime"),
				})]),
				...(claudeHasMultipleAccounts
					? []
					: claudeUsageLimits.length > 0
						? claudeUsageLimits.map(limit => claudeUsageLimitItem(`claude.limit.${limit.id}`, limit.label, limit.description))
						: [new QuickAccessItem("claude.limit.none", "Usage Limit", {
							description: "No data yet",
							tooltip: "Subscription limits appear after the first Claude request in this session",
							icon: new vscode.ThemeIcon("dashboard"),
							command: command("llamacpp.claudeShowStatus", "Show Claude Subscription Status"),
						})]),
				new QuickAccessItem("claude.cacheKeepAlive", "Cache Keep-Alive", {
					description: claudeCacheKeepAliveEnabled
						? `On (every ${Math.round(claudeKeepAlive.intervalMs / 60_000)} min, up to ${Number((claudeKeepAlive.maxIdleMs / 3_600_000).toFixed(1))} h idle)`
						: "Off",
					tooltip: "Refreshes the Anthropic prompt cache while you are idle so the next turn after a pause stays warm. Runs only for a Claude session with a 100K+ token prefix used in this window, stops after the idle limit (llamacpp.claudeCacheKeepAliveMaxIdleMs), and pauses automatically at 90% usage limit.",
					icon: toggleIcon(claudeCacheKeepAliveEnabled),
					command: command("llamacpp.toggleClaudeCacheKeepAlive", "Toggle Claude Cache Keep-Alive"),
					children: [
						new QuickAccessItem("claude.cacheKeepAliveIgnoreUsage", "Ignore Usage-Limit Pause", {
							description: config.get<boolean>("claudeCacheKeepAliveIgnoreUsageLimit", false) === true
								? "On"
								: "Off",
							tooltip: "When on, keep-alive continues even when the 5-hour usage limit reaches 90%. Useful when you need the prefix cache to survive across the usage-limit window.",
							icon: toggleIcon(config.get<boolean>("claudeCacheKeepAliveIgnoreUsageLimit", false) === true),
							command: command("llamacpp.toggleClaudeCacheKeepAliveIgnoreUsageLimit", "Toggle Claude Ignore Usage-Limit Pause"),
						}),
					],
				}),
			],
		});

		const experimentComparison = usageExperiments.comparison;
		const experimentChildren: QuickAccessItem[] = [];
		if (usageExperiments.active) {
			experimentChildren.push(
				experimentRunItem("experiments.active", "Active Run", usageExperiments.active),
				new QuickAccessItem("experiments.stop", "Stop & Export", {
					icon: new vscode.ThemeIcon("debug-stop"),
					command: command("llamacpp.stopUsageExperiment", "Stop and Export Usage Experiment"),
				})
			);
		} else {
			experimentChildren.push(
				new QuickAccessItem("experiments.startBaseline", "Start Baseline", {
					tooltip: "Record a run where Codex performs the task without delegated model work",
					icon: new vscode.ThemeIcon("beaker"),
					command: command("llamacpp.startBaselineUsageExperiment", "Start Baseline Usage Experiment"),
				}),
				new QuickAccessItem("experiments.startDelegated", "Start Delegated", {
					tooltip: "Record the same task label while work is delegated to other models",
					icon: new vscode.ThemeIcon("organization"),
					command: command("llamacpp.startDelegatedUsageExperiment", "Start Delegated Usage Experiment"),
				})
			);
		}
		if (experimentComparison) {
			experimentChildren.push(new QuickAccessItem("experiments.comparison", "Codex Comparison", {
				description: formatExperimentSavings(experimentComparison.totalSavingsPercent),
				tooltip: "Observed Codex-only difference for matched task labels. Child-provider tokens are excluded and shown separately.",
				icon: new vscode.ThemeIcon(experimentComparison.totalSavingsPercent !== undefined && experimentComparison.totalSavingsPercent >= 0 ? "arrow-down" : "arrow-up"),
				children: [
					new QuickAccessItem("experiments.comparison.total", "Total Tokens", { description: formatExperimentSavings(experimentComparison.totalSavingsPercent) }),
					new QuickAccessItem("experiments.comparison.input", "Input", { description: formatExperimentSavings(experimentComparison.inputSavingsPercent) }),
					new QuickAccessItem("experiments.comparison.uncached", "Uncached Input", { description: formatExperimentSavings(experimentComparison.uncachedInputSavingsPercent) }),
					new QuickAccessItem("experiments.comparison.output", "Output", { description: formatExperimentSavings(experimentComparison.outputSavingsPercent) }),
					...TOKEN_USAGE_PROVIDERS
						.filter(provider => provider !== "codex" && experimentComparison.delegatedChildProviders[provider]?.requests > 0)
						.map(provider => usagePeriodItem(`experiments.comparison.child.${provider}`, `Delegated ${usageProviderLabels[provider]}`, experimentComparison.delegatedChildProviders[provider])),
				],
			}));
		}
		if (usageExperiments.latestBaseline) {
			experimentChildren.push(experimentRunItem("experiments.baseline", "Latest Baseline", usageExperiments.latestBaseline));
		}
		if (usageExperiments.latestDelegated) {
			experimentChildren.push(experimentRunItem("experiments.delegated", "Latest Delegated", usageExperiments.latestDelegated));
		}
		if (usageExperiments.latestBaseline || usageExperiments.latestDelegated) {
			experimentChildren.push(
				new QuickAccessItem("experiments.export", "Export Report", {
					icon: new vscode.ThemeIcon("export"),
					command: command("llamacpp.exportUsageExperiment", "Export Usage Experiment Report"),
				}),
				new QuickAccessItem("experiments.clear", "Clear Experiments", {
					icon: new vscode.ThemeIcon("trash"),
					command: command("llamacpp.clearUsageExperiments", "Clear Usage Experiments"),
				})
			);
		}
		const experiments = new QuickAccessItem("experiments", "Experiments", {
			description: usageExperiments.active
				? `${usageExperiments.active.variant} · ${usageExperiments.active.label}`
				: experimentComparison
					? `Codex ${formatExperimentSavings(experimentComparison.totalSavingsPercent)}`
					: "Ready",
			tooltip: "Controlled baseline/delegated runs. Use the same task label and repository state; Codex savings exclude child-provider tokens.",
			icon: new vscode.ThemeIcon("beaker"),
			children: experimentChildren,
		});

		const providerMetrics: Record<TokenUsageProvider, ProviderRuntimeMetrics | undefined> = {
			local: localMetrics,
			deepseek: deepSeekMetrics,
			codex: codexMetrics,
			claude: claudeMetrics,
			coco: view.metrics.get("coco"),
			api: undefined,
		};
		const usage = new QuickAccessItem("usage", "Usage", {
			description: `${formatCompactTokenCount(tokenUsageHistory.today.total.inputTokens + tokenUsageHistory.today.total.outputTokens)} today · ${formatCompactTokenCount(tokenUsageHistory.week.total.inputTokens + tokenUsageHistory.week.total.outputTokens)} / 7d`,
			tooltip: [
				"Persistent provider token and prompt-cache statistics recorded by this extension. History starts when this version is installed.",
				lastPromptCache ? `Last local cache snapshot: ${lastPromptCache}` : undefined,
			].filter((value): value is string => Boolean(value)).join("\n"),
			icon: new vscode.ThemeIcon("graph-line"),
			children: [
				new QuickAccessItem("usage.liveReport", "Live Report", {
					description: sessionSummary ?? "No turns",
					tooltip: "Cache, performance, errors and provider health in one live webview. Its Subscriptions tab shows input, output, cache hits and misses per 5-hour and weekly Codex and Claude window.",
					icon: new vscode.ThemeIcon("graph"),
					command: command("llamacpp.openSessionReport", "Open Live Report"),
				}),
				new QuickAccessItem("usage.resetSession", "Reset Session Metrics", {
					icon: new vscode.ThemeIcon("clear-all"),
					command: command("llamacpp.resetSessionReport", "Reset Session Metrics"),
				}),
				...TOKEN_USAGE_PROVIDERS.map(provider => usageProviderItem(provider, usageProviderLabels[provider], tokenUsageHistory, providerMetrics[provider])),
				experiments,
				new QuickAccessItem("usage.clear", "Clear Usage History", {
					tooltip: "Delete the locally recorded daily token statistics",
					icon: new vscode.ThemeIcon("trash"),
					command: command("llamacpp.clearTokenUsageHistory", "Clear Token Usage History"),
				}),
			],
		});

		// The subagent list as the subagent tool offers it; every entry opens the Subagents page, where models are
		// added and removed and their descriptions and reasoning change.
		const openSubagents = command("llamacpp.openSubagents", "Open Subagents");
		const subagentNewCount = this.getSubagentNewCount();
		const profileGroup = (provider: SubagentModelProfile["provider"], label: string): QuickAccessItem | undefined => {
			const profiles = subagentProfiles.filter(profile => profile.provider === provider);
			if (profiles.length === 0) {
				return undefined;
			}
			const availableCount = profiles.filter(profile => profile.availability === "available").length;
			const unavailableCount = profiles.filter(profile => profile.availability === "unavailable").length;
			return new QuickAccessItem(`agents.${provider}`, label, {
				description: `${availableCount} available${unavailableCount > 0 ? ` · ${unavailableCount} unavailable` : ""}`,
				icon: providerIcon(provider),
				children: profiles.map(profile => {
					const availability = profile.availability ?? "unknown";
					const availabilityLabel = availability === "available"
						? "Available"
						: availability === "unavailable"
							? "Unavailable"
							: "Availability unknown";
					const reset = profile.unavailableUntil
						? `\nAvailable after: ${new Date(profile.unavailableUntil).toLocaleString()}`
						: "";
					const reasoning = profile.reasoning ? `${profile.reasoning} reasoning` : "auto reasoning";
					return new QuickAccessItem(`agents.${provider}.${profile.id}`, profile.label, {
						description: `${availabilityLabel} · ${reasoning}`,
						tooltip: `${profile.useWhen}\n\nReasoning: ${profile.reasoning ?? "auto"}\n${profile.id}\n${profile.availabilityReason ?? "Availability was not checked"}${reset}`,
						icon: new vscode.ThemeIcon(
							availability === "available" ? "pass-filled" : availability === "unavailable" ? "circle-slash" : "question"
						),
						command: openSubagents,
					});
				}),
			});
		};
		const subagentGroups = [
			profileGroup("local", "Local"),
			profileGroup("deepseek", "DeepSeek"),
			profileGroup("codex", "Codex"),
			profileGroup("claude", "Claude"),
			profileGroup("api", "API profiles"),
		].filter((group): group is QuickAccessItem => group !== undefined);
		const agents = new QuickAccessItem("agents", "Subagents", {
			description: `${subagentProfiles.length} on the list${subagentNewCount > 0 ? ` · ${subagentNewCount} new` : ""}`,
			tooltip: `Models the subagent tool offers, with their descriptions and reasoning. Open the Subagents page to add or remove models and change both.${subagentNewCount > 0 ? "\nModels that appeared after your last change wait on the Subagents page until you add them." : ""}`,
			icon: new vscode.ThemeIcon("organization"),
			command: openSubagents,
			children: subagentGroups,
		});

		const contextGroup = new QuickAccessItem("modelsContext.context", "Context", {
			description: `${formatCompactTokenCount(sharedContext)} shared · ${Math.round(compactionTargetRatio * 100)}% retained`,
			icon: new vscode.ThemeIcon("symbol-numeric"),
			children: [
				new QuickAccessItem("apiProviders.sharedContext", "Shared Context", {
					description: config.get<boolean>("sharedContextFollowCodex", false) === true
						? `${formatCompactTokenCount(sharedContext)} · follows Codex Sol`
						: formatCompactTokenCount(sharedContext),
					tooltip: "One working context for Codex, Claude, Coco and Cursor. Each provider caps it to its real model window and uses it as the native auto-compaction threshold. It can follow the window of the newest Codex Sol model with a known window.",
					icon: new vscode.ThemeIcon("symbol-numeric"),
					command: command("llamacpp.openContextControl", "Open Provider Context Control"),
				}),
				new QuickAccessItem("apiProviders.switchContext", "Context on Model Switch", {
					description: formatCompactTokenCount(resolveProviderSwitchContextTokens()),
					tooltip: "Maximum context a model receives when it takes over a chat from another model. Only the newest turns that fit are transferred, so a switch does not replay the whole chat. Change it with the slider in Provider Context.",
					icon: new vscode.ThemeIcon("arrow-swap"),
					command: command("llamacpp.openContextControl", "Open Provider Context Control"),
				}),
				new QuickAccessItem("modelBehavior.compactionTarget", "Compaction Target", {
					description: `${Math.round(compactionTargetRatio * 100)}% retained`,
					tooltip: "Share of the message context, at most the soft input target, retained by proactive and overflow compaction. 25% is extreme compression and works best with DeepSeek AI summaries.",
					icon: new vscode.ThemeIcon("fold-down"),
					command: command("llamacpp.setCompactionTargetRatio", "Set Compaction Target"),
				}),
			],
		});
		const modelDefaults = new QuickAccessItem("modelsContext.defaults", "Model Defaults", {
			description: `${modeLabel(THINKING_MODE_LABELS, thinkingMode)} · ${modeLabel(TOOL_CALLING_MODE_LABELS, toolCallingMode)}`,
			icon: new vscode.ThemeIcon("settings-gear"),
			children: [
				new QuickAccessItem("modelBehavior.thinking", "Thinking Mode", {
					description: modeLabel(THINKING_MODE_LABELS, thinkingMode),
					tooltip: "Global default. The native chat-session selector overrides it when available.",
					icon: new vscode.ThemeIcon("lightbulb"),
					command: command("llamacpp.setThinkingMode", "Set Thinking Mode"),
				}),
				new QuickAccessItem("modelBehavior.reasoningBudget", "Local Reasoning Cap", {
					description: `${effectiveReasoningBudget} tokens`,
					tooltip: "Maximum hidden reasoning tokens for local models; this is separate from Max Output. Light uses up to 512, Balanced up to 2048, Deep/Auto use this cap. DeepSeek uses High/Max effort instead.",
					icon: new vscode.ThemeIcon("symbol-numeric"),
					command: command("llamacpp.setReasoningBudget", "Set Reasoning Budget"),
				}),
				new QuickAccessItem("modelBehavior.toolCalling", "Tool Calling Mode", {
					description: modeLabel(TOOL_CALLING_MODE_LABELS, toolCallingMode),
					tooltip: "Classic sends full tool schemas; API Direct sends a compact prioritized subset to reduce token cost.",
					icon: new vscode.ThemeIcon("tools"),
					command: command("llamacpp.setToolCallingMode", "Set Tool Calling Mode"),
				}),
				new QuickAccessItem("modelBehavior.toolResults", "Tool Result Format", {
					description: modeLabel(TOOL_RESULT_MODE_LABELS, toolResultMode),
					tooltip: "Auto prefers the OpenAI tool role and falls back to user text; Tool Role always uses the tool role; User Text always flattens results into user text.",
					icon: new vscode.ThemeIcon("output"),
					command: command("llamacpp.setToolResultMode", "Set Tool Result Mode"),
				}),
				new QuickAccessItem("modelBehavior.knowledge", "Knowledge Verification", {
					description: modeLabel(KNOWLEDGE_MODE_LABELS, knowledgeMode),
					tooltip: "Controls when the model verifies changing external knowledge with primary sources.",
					icon: new vscode.ThemeIcon("book"),
					command: command("llamacpp.setKnowledgeMode", "Set Knowledge Verification"),
				}),
			],
		});
		const modelBehavior = new QuickAccessItem("modelsContext", "Models & Context", {
			description: `${modeLabel(THINKING_MODE_LABELS, thinkingMode)} / ${modeLabel(TOOL_CALLING_MODE_LABELS, toolCallingMode)} / ${modeLabel(KNOWLEDGE_MODE_LABELS, knowledgeMode)}`,
			icon: new vscode.ThemeIcon("settings-gear"),
			children: [contextGroup, modelDefaults],
		});

		const memoryChildren = [
			new QuickAccessItem("memory.health", "Memory Health", {
				description: "Stats · longest · duplicates",
				tooltip: "Shows entry count, size distribution, the five longest entries and duplicate candidates (similarity ≥ 80%).",
				icon: new vscode.ThemeIcon("sparkle"),
				command: command("llamacpp.memoryHealth", "Check Memory Health"),
			}),
			new QuickAccessItem("memory.review", "Review with the Agent", {
				description: "Merge duplicates · drop outdated",
				tooltip: "Starts a chat that cleans up this project's shared memory. A backup is made first. The agent is asked for the same when the memory outgrows llamacpp.memoryReviewTokens.",
				icon: new vscode.ThemeIcon("checklist"),
				command: command("llamacpp.reviewMemory", "Review Shared Memory"),
			}),
			new QuickAccessItem("memory.restore", "Restore Entries", {
				description: "From the backups",
				tooltip: "Lists entries of the backups that were deleted or changed since.",
				icon: new vscode.ThemeIcon("history"),
				command: command("llamacpp.restoreMemory", "Restore Shared Memory"),
			}),
		];
		if ((totalMemoryCount ?? memoryCount) > 0) {
			memoryChildren.push(
				new QuickAccessItem("memory.clear", "Clear All Entries", {
					icon: new vscode.ThemeIcon("trash"),
					command: command("llamacpp.clearMemory", "Clear Shared Memory"),
				})
			);
		}
		const memory = new QuickAccessItem("memory", "Memory", {
			description: memoryDescription,
			icon: new vscode.ThemeIcon("database"),
			command: command("llamacpp.openMemory", "Open Shared Memory"),
			children: memoryChildren,
		});

		const diagnostics = new QuickAccessItem("diagnostics", "Diagnostics", {
			description: `${lastThroughput ?? "n/a"} · ctx ${lastContextUsage?.summary ?? "n/a"}`,
			tooltip: [`Throughput: ${lastThroughput ?? "n/a"}`, `Context: ${lastContextUsage?.summary ?? "n/a"}`, lastContextUsage?.breakdown]
				.filter(Boolean).join("\n"),
			icon: new vscode.ThemeIcon("pulse"),
			children: [
				new QuickAccessItem("diagnostics.logs", "Logs", {
					description: `file ${fileLoggingEnabled ? "on" : "off"} · stream ${streamChunkLoggingEnabled ? "on" : "off"}`,
					icon: new vscode.ThemeIcon("file-text"),
					children: [
						new QuickAccessItem("diagnostics.latestLog", "Latest Log", {
							icon: new vscode.ThemeIcon("file-text"),
							command: command("llamacpp.openLatestLog", "Open Latest Log"),
						}),
						new QuickAccessItem("diagnostics.logsFolder", "Logs Folder", {
							icon: new vscode.ThemeIcon("folder-opened"),
							command: command("llamacpp.openLogsFolder", "Open Logs Folder"),
						}),
						new QuickAccessItem("diagnostics.copyLogPath", "Copy Latest Log Path", {
							icon: new vscode.ThemeIcon("copy"),
							command: command("llamacpp.copyLatestLogPath", "Copy Latest Log Path"),
						}),
						new QuickAccessItem("diagnostics.fileLogging", "File Logging", {
							description: fileLoggingEnabled ? "On" : "Off",
							icon: toggleIcon(fileLoggingEnabled),
							command: command("llamacpp.toggleFileLogging", "Toggle File Logging"),
						}),
						new QuickAccessItem("diagnostics.streamLogging", "Stream Logging", {
							description: streamChunkLoggingEnabled ? "On" : "Off",
							icon: toggleIcon(streamChunkLoggingEnabled),
							command: command("llamacpp.toggleStreamChunkLogging", "Toggle Stream Chunk Logging"),
						}),
					],
				}),
				new QuickAccessItem("diagnostics.statusBar", "Status Bar", {
					description: `throughput ${performanceStatusBarEnabled ? "on" : "off"} · context ${contextUsageStatusBarEnabled ? "on" : "off"}`,
					icon: new vscode.ThemeIcon("layout-statusbar"),
					children: [
						new QuickAccessItem("diagnostics.performanceStatus", "Throughput", {
							description: performanceStatusBarEnabled ? "On" : "Off",
							icon: toggleIcon(performanceStatusBarEnabled),
							command: command("llamacpp.togglePerformanceStatusBar", "Toggle Throughput Status Bar"),
						}),
						new QuickAccessItem("diagnostics.contextStatus", "Context", {
							description: contextUsageStatusBarEnabled ? "On" : "Off",
							icon: toggleIcon(contextUsageStatusBarEnabled),
							command: command("llamacpp.toggleContextUsageStatusBar", "Toggle Context Status Bar"),
						}),
					],
				}),
			],
		});

		const coco = buildCocoItem(cocoEnabled, this.getCocoStatus(), config.get<number>("cocoContextLength", 128_000), view.metrics.get("coco"), sharedContext);
		const apiProfileItems = apiProfiles.map(profile => {
			const key = `api-${profile.id}`;
			return buildApiProfileItem(profile, view.state(key), view.metrics.get(key), view.snapshots.get(key)?.summary, sharedContext);
		});
		const genericProviders = [...view.snapshots.values()]
			.filter(snapshot => !["primary", "local", "deepseek", "codex", "claude", "coco", "nodividin"].includes(snapshot.sourceId) && !snapshot.sourceId.startsWith("api-") && snapshot.state !== "offline")
			.map(buildProviderSnapshotItem);
		const nodividinStatus = this.dependencies.getNodividinStatus?.();
		const builtinProviders = [
			{ key: "local", enabled: localServerEnabled },
			{ key: "deepseek", enabled: deepSeekEnabled },
			{ key: "codex", enabled: codexEnabled },
			{ key: "claude", enabled: claudeEnabled },
			{ key: "coco", enabled: cocoEnabled },
		];
		let onlineCount = 0;
		let offlineCount = 0;
		let checkingCount = 0;
		for (const { key, enabled } of builtinProviders) {
			if (!enabled) { continue; }
			const state = view.state(key);
			if (state === "online") { onlineCount++; }
			else if (state === "offline" || state === "unconfigured" || state === "paused") { offlineCount++; }
			else if (state === "checking" || state === undefined) { checkingCount++; }
		}
		const providerSummary = [`${onlineCount} online`];
		if (offlineCount > 0) { providerSummary.push(`${offlineCount} offline`); }
		if (checkingCount > 0) { providerSummary.push(`${checkingCount} checking`); }
		if (apiProfiles.length > 0) { providerSummary.push(`${apiProfiles.length} API profile${apiProfiles.length === 1 ? "" : "s"}`); }
		const providers = new QuickAccessItem("providers", "Providers", {
			description: apiProfilesUnavailable ? "Profiles unavailable" : providerSummary.join(" · "),
			icon: new vscode.ThemeIcon("server-environment"),
			tooltip: apiProfilesUnavailable
				? "Unable to read API profiles. Open Providers Manager to check their configuration."
				: "Local, subscription and API model sources. API keys are stored in VS Code SecretStorage. Providers stay visible while offline so their setup and recovery actions remain reachable.",
			children: [
				local,
				deepSeek,
				codex,
				claude,
				coco,
				...(nodividinStatus ? [buildNodividinItem(nodividinStatus)] : []),
				...apiProfileItems,
				...genericProviders,
				new QuickAccessItem("providers.manage", "Manage API Providers…", {
					description: apiProviderSummary.total > 0 ? `${apiProviderSummary.total} configured` : "Add, edit or remove",
					icon: new vscode.ThemeIcon("server-process"),
					command: command("llamacpp.openApiProviders", "Manage API Providers"),
				}),
				new QuickAccessItem("providers.refresh", "Refresh Models", {
					icon: new vscode.ThemeIcon("refresh"),
					command: command("llamacpp.refreshModels", "Refresh Models"),
				}),
			],
		});
		const updateStatus = this.dependencies.getUpdateStatus?.();
		const remoteStatus = this.dependencies.getRemoteStatus?.();
		return [
			providers,
			agents,
			usage,
			modelBehavior,
			memory,
			...(remoteStatus ? [buildRemoteItem(remoteStatus)] : []),
			diagnostics,
			...(updateStatus ? [buildUpdateItem(updateStatus, Date.now(), this.dependencies.getProviderUpdateStatus?.())] : []),
		];
	}
}
