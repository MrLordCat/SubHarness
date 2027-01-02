import {
	WEBVIEW_THINKING_PREVIEW_CHARS,
	WEBVIEW_TOOL_RESULT_PREVIEW_CHARS,
	type ChatApprovalKind,
	type ChatAttachment,
	type ChatAttachmentTarget,
	type ChatChangedFile,
	type ChatChangeSet,
	type ChatContextSettings,
	type ChatMessage,
	type ChatModelGroup,
	type ChatOpenSubagent,
	type ChatPart,
	type ChatPluginInfo,
	type ChatPluginView,
	type ChatProviderQuota,
	type ChatSessionActivity,
	type ChatSessionMeta,
	type ChatSignInOffer,
	type ChatSubagentRun,
	type ChatSubagentStep,
	type ChatThinkingOptions,
	type ChatToolGroup,
	type ChatUsageTotals,
	type HostMessage,
	type WebviewMessage,
} from "../shared/protocol";
import { createHarnessDemo } from "./harness-demo";
import { HARNESS_FONTS, HARNESS_THEMES } from "./harness-themes";

interface HarnessVsCodeApi {
	postMessage(message: WebviewMessage): void;
	getState(): unknown;
	setState(state: unknown): void;
}

interface HarnessStats {
	readonly messageCount: number;
	readonly lastStreamMs: number;
	readonly theme: string;
	showSessions(): void;
	setActivity(activity: ChatSessionActivity[]): void;
}

declare global {
	interface Window {
		acquireVsCodeApi?: () => HarnessVsCodeApi;
		__harness?: HarnessStats;
	}
}

const harnessParams = new URLSearchParams(window.location.search);
// ?demo=running or ?demo=done shows the sample chat of the README screenshots instead of the test data.
const demo = createHarnessDemo(harnessParams.get("demo"));

const CODEX_THINKING: ChatThinkingOptions = {
	levels: [
		{ value: "low", label: "Low", description: "Fast answers with little deliberation." },
		{ value: "medium", label: "Medium", description: "Balanced speed and reasoning." },
		{ value: "high", label: "High", description: "More deliberation before answering." },
		{ value: "xhigh", label: "Extra high", description: "Deepest reasoning, slowest replies." },
	],
	default: "medium",
};

const DEEPSEEK_THINKING: ChatThinkingOptions = {
	levels: [
		{ value: "high", label: "High", description: "Thinks through the problem first." },
		{ value: "max", label: "Max", description: "Longest reasoning budget." },
	],
	default: "high",
};

const MODEL_GROUPS: ChatModelGroup[] = demo?.models ?? [
	{
		provider: "Codex",
		models: [
			{ id: "gpt-5.5-codex", name: "GPT-5.5", maxInputTokens: 442_232, maxOutputTokens: 32_768, thinking: CODEX_THINKING },
			{ id: "gpt-5.5-mini-codex", name: "GPT-5.5 mini", maxInputTokens: 200_000, thinking: CODEX_THINKING },
			{ id: "gpt-5-codex", name: "GPT-5", maxInputTokens: 400_000, thinking: CODEX_THINKING },
			{ id: "gpt-5.1-codex-max", name: "GPT-5.1 Codex Max", maxInputTokens: 1_000_000, thinking: CODEX_THINKING },
		],
	},
	{
		provider: "Copilot",
		models: [
			{ id: "gpt-5.5-copilot", name: "GPT-5.5", maxInputTokens: 128_000 },
			{ id: "claude-sonnet-4.6-copilot", name: "Claude Sonnet 4.6", maxInputTokens: 200_000 },
			{ id: "gemini-3-pro-copilot", name: "Gemini 3 Pro", maxInputTokens: 1_000_000 },
		],
	},
	{
		provider: "Claude",
		models: [
			{ id: "claude-opus-4.6", name: "Opus 4.6", maxInputTokens: 1_000_000 },
			{ id: "claude-sonnet-4.6", name: "Sonnet 4.6", maxInputTokens: 1_000_000 },
			{ id: "claude-haiku-4.5", name: "Haiku 4.5", maxInputTokens: 200_000 },
		],
	},
	{
		provider: "DeepSeek",
		models: [
			{ id: "deepseek-flash", name: "DeepSeek Flash", maxInputTokens: 128_000, thinking: DEEPSEEK_THINKING },
			{ id: "deepseek-pro", name: "DeepSeek Pro", maxInputTokens: 128_000, thinking: DEEPSEEK_THINKING },
			{ id: "deepseek-coder", name: "DeepSeek Coder", maxInputTokens: 64_000 },
		],
	},
];

function createQuota(): ChatProviderQuota[] {
	const now = Date.now();
	return [
		{
			provider: "Codex",
			plan: "Pro",
			windows: [
				{ label: "5h", percent: 42, resetsAt: now + 2 * 3_600_000 + 15 * 60_000 },
				{ label: "Week", percent: 12, resetsAt: now + 3 * 86_400_000 },
			],
		},
		{
			provider: "Claude",
			plan: "Max",
			windows: [{ label: "5h", percent: 91, resetsAt: now + 45 * 60_000 }],
		},
		{
			provider: "DeepSeek",
			windows: [],
			balance: "$12.30",
		},
	];
}

const TOOL_GROUPS: ChatToolGroup[] = demo?.tools ?? [
	{
		id: "files",
		label: "Files",
		tools: [
			{ name: "read_file", description: "Read a file from the workspace.", enabled: true },
			{ name: "grep_search", description: "Search file contents with a regular expression.", enabled: true },
			{ name: "file_search", description: "Find files by glob pattern.", enabled: true },
			{ name: "list_dir", description: "List the entries of a directory.", enabled: true },
		],
	},
	{
		id: "terminal",
		label: "Terminal",
		tools: [
			{ name: "run_in_terminal", description: "Run a shell command in a terminal.", enabled: true },
			{ name: "get_terminal_output", description: "Read the output of a command already running.", enabled: true },
			{ name: "kill_terminal", description: "Stop a command running in a terminal.", enabled: true },
			{ name: "terminal_last_command", description: "Show the last command run in the active terminal.", enabled: false },
		],
	},
	{
		id: "copilot",
		label: "Copilot",
		note: "VS Code may ask for confirmation before these tools run.",
		tools: [
			{ name: "copilot_apply_patch", description: "Apply a patch to workspace files.", enabled: false },
			{ name: "copilot_insert_edit", description: "Insert code at a location in a file.", enabled: false },
			{ name: "copilot_replace_string", description: "Replace an exact string in a file.", enabled: false },
			{ name: "copilot_run_task", description: "Run a VS Code task.", enabled: false },
			{ name: "copilot_get_errors", description: "Collect compile and lint errors.", enabled: false },
			{ name: "copilot_list_code_usages", description: "Find usages of a symbol across the workspace.", enabled: false },
		],
	},
];

const requestedCount = Number.parseInt(harnessParams.get("count") ?? "", 10);
const initialCount = Number.isFinite(requestedCount) && requestedCount >= 0 ? requestedCount : 5000;

const requestedTheme = harnessParams.get("theme") ?? "";
const themeKey = Object.hasOwn(HARNESS_THEMES, requestedTheme) ? requestedTheme : "dark";
const harnessTheme = HARNESS_THEMES[themeKey];
for (const [key, value] of Object.entries({ ...HARNESS_FONTS, ...harnessTheme.colors })) {
	document.documentElement.style.setProperty(`--vscode-${key}`, value);
}
document.documentElement.dataset.accent = harnessParams.get("accent") === "theme" ? "theme" : "nodividin";
document.body.classList.add(harnessTheme.kind);
// As VS Code does for its webviews: scrollbars and form controls follow the theme.
document.documentElement.style.colorScheme = harnessTheme.kind.endsWith("light") ? "light" : "dark";
if (harnessTheme.kind === "vscode-high-contrast-light") {
	document.body.classList.add("vscode-high-contrast");
}
document.body.dataset.vscodeThemeKind = harnessTheme.kind;
const host = harnessParams.get("host") === "editor" ? "editor" : "sidebar";
document.documentElement.style.background = host === "editor" ? "var(--vscode-editor-background)" : "var(--vscode-sideBar-background)";
const requestedCache = harnessParams.get("cache") ?? "";
const cacheMode = requestedCache === "low" || requestedCache === "na" ? requestedCache : "normal";

const FINISHED_SUBAGENT_CALL_ID = "call-subagent-finished";
const LIVE_SUBAGENT_CALL_ID = "call-subagent-live";
const LIVE_SUBAGENT_STARTED_AT = Date.now() - 12_000;
const LIVE_SUBAGENT_STEPS: ChatSubagentStep[] = [
	{ kind: "text", text: "Reading the store and the message list." },
	{ kind: "tool", name: "read_file", summary: "{\"filePath\":\"src/chat/webview/store.ts\",\"startLine\":1,\"endLine\":80}" },
	{ kind: "tool", name: "grep_search", summary: "{\"query\":\"subagent\"}" },
	{ kind: "tool", name: "get_errors", summary: "{\"filePaths\":[\"src/chat/webview/message.tsx\"]}" },
];
let liveSubagentMessageId: string | undefined;
let liveSubagentStarted = false;
let liveSubagentTimer: number | undefined;

// ?details=1 shows what opened tool calls look like, one of them still running.
const showDetails = harnessParams.get("details") === "1";
let messages = showDetails ? createDetailsMessages() : demo?.messages ?? createMessages(initialCount);
const limitLast = harnessParams.get("limitLast") === "1";
const limitLastMessageId = "harness-limit-last";
if (limitLast) {
	const limitPart = createLimitPart();
	messages.push({ id: limitLastMessageId, role: "assistant", turn: Math.ceil(messages.length / 2) + 1, createdAt: Date.now(), modelId: "gpt-5.5-codex", parts: [limitPart] });
}
let openSubagents: ChatOpenSubagent[] = harnessParams.get("subagents") === "1" ? [
	{ id: "sa-1a2b", description: "Fix chat tests", modelName: "GPT-6.1 Terra", status: "running", task: "Fix the failing chat tests", activity: "run_in_terminal npm test", updatedAt: Date.now() },
	{ id: "sa-3c4d", description: "Review terminal manager", modelName: "GPT-6-Luna", status: "idle", task: "Review the terminal manager", report: "All four cases pass; two edge cases left open for review.", updatedAt: Date.now() },
] : [];
const SESSION_ID = "harness-session";
const SESSION_CREATED_AT = Date.now() - messages.length * 1000;
let activeSessionId = SESSION_ID;
let nextSessionId = 0;
let selectedModelId = demo?.selectedModelId ?? "gpt-5.5-codex";
const thinkingByModel: Record<string, string> = demo ? { [demo.selectedModelId]: demo.selectedThinking } : {};
let quota = demo?.quota ?? createQuota();
// ?accounts=1: one Claude sign-in ends soon, another ended, and a Codex account was never signed in.
const signInOffers: ChatSignInOffer[] = harnessParams.get("accounts") === "1" ? [
	{ provider: "claude", label: "Sign in to Claude 1", account: "Claude 1", expired: true, detail: "The sign-in expired: Anthropic asks for a new one from time to time" },
	{ provider: "codex:work", label: "Sign in to Codex 2", account: "Codex 2", detail: "ChatGPT subscription" },
] : [];
if (signInOffers.length > 0) {
	quota = quota.map(entry => entry.provider === "Claude" ? { ...entry, signInEndsAt: Date.now() + 3 * 3_600_000 } : entry);
}
// ?favorites=id,id stars models in the picker.
let favoriteModels = demo?.favoriteModels ?? (harnessParams.get("favorites") ?? "").split(",").filter(id => id.length > 0);
let contextSettings: ChatContextSettings = demo?.contextSettings ?? {
	shared: 258_400, sharedMin: 131_072, sharedMax: 1_048_576,
	followCodex: harnessParams.get("followCodex") !== "0", codexModel: "gpt-6.2-sol", codexWindow: 475_000,
	switchTokens: 250_000, switchMin: 32_768, switchMax: 1_048_576,
	cleaningTarget: 60, cleaningTargetMin: 20, cleaningTargetMax: 80, cleaningBudget: 1_048_576,
	// ?summaryModel=deepseek-flash picks the compaction writer; "chat" for the chat model.
	compactionModel: harnessParams.get("summaryModel") ?? "",
};
let nextId = 0;
let turn = Math.ceil(messages.length / 2);
let streamTimer: number | undefined;
let streamStarted = 0;
let lastStreamMs = 0;
let approvalSeq = 0;
let activity: ChatSessionActivity[] = demo?.activity ?? [
	{ id: "harness-terminal", title: "Fix flaky terminal test", state: "running" },
	{ id: "harness-picker", title: "Refactor model picker", state: "approval" },
	{ id: "harness-quota", title: "Investigate quota refresh", state: "finished" },
];
const activityTimers = new Map<string, number>();
const sampleApprovalKinds: ChatApprovalKind[] = [{ key: "command:git-push-force", label: "git push --force, --delete, --mirror or --prune" }];
let alwaysAllowed: ChatApprovalKind[] = [];
let pendingApproval: { id: string; assistantId: string; callId: string } | undefined;

interface HarnessSession {
	id: string;
	title: string;
	autoContinue?: { messageId: string; at: number; enabled: boolean; attempts: number };
	createdAt: number;
	updatedAt: number;
	messages: ChatMessage[];
}

function minutesAgo(minutes: number): number {
	return Date.now() - minutes * 60_000;
}

function daysAgo(days: number): number {
	const date = new Date();
	date.setDate(date.getDate() - days);
	return date.getTime();
}

const fakeSessions: HarnessSession[] = [
	{
		id: SESSION_ID,
		title: demo?.title ?? `Harness session — ${messages.length} messages`,
		createdAt: SESSION_CREATED_AT,
		updatedAt: Date.now(),
		messages,
		...(limitLast ? { autoContinue: { messageId: limitLastMessageId, at: Date.now() + 2 * 3_600_000 + 6 * 60_000, enabled: true, attempts: 0 } } : {}),
	},
	{ id: "harness-terminal", title: "Fix flaky terminal test", createdAt: minutesAgo(60), updatedAt: minutesAgo(10), messages: createMessages(8) },
	{ id: "harness-empty", title: "Empty chat", createdAt: minutesAgo(20), updatedAt: minutesAgo(15), messages: [] },
	{ id: "harness-picker", title: "Refactor model picker", createdAt: minutesAgo(300), updatedAt: minutesAgo(180), messages: createMessages(6) },
	{ id: "harness-quota", title: "Investigate quota refresh", createdAt: daysAgo(2), updatedAt: daysAgo(1), messages: createMessages(10) },
	{ id: "harness-compaction", title: "Add compaction summary", createdAt: daysAgo(4), updatedAt: daysAgo(3), messages: createMessages(12) },
	{ id: "harness-old", title: "Old experiment", createdAt: daysAgo(30), updatedAt: daysAgo(20), messages: createMessages(5) },
];
liveSubagentMessageId = messages[13]?.role === "assistant" ? messages[13].id : undefined;

const HARNESS_CHANGED_FILES: ChatChangedFile[] = [
	{ id: "change-added", path: "src/chat/webview/changes-panel.tsx", status: "added", additions: 128 },
	{ id: "change-store", path: "src/chat/webview/store.ts", status: "modified", additions: 14, deletions: 2 },
	{ id: "change-protocol", path: "src/chat/shared/protocol.ts", status: "modified" },
	{ id: "change-deleted", path: "src/chat/webview/old-panel.tsx", status: "deleted", deletions: 96 },
];

let currentChanges: ChatChangeSet = demo?.changes ?? {
	files: HARNESS_CHANGED_FILES.map(file => ({ ...file })),
	sinceTurn: [
		{ turn: Math.max(1, turn - 3), files: 2 },
		{ turn: Math.max(1, turn - 2), files: 3 },
		{ turn: Math.max(1, turn - 1), files: 4 },
		{ turn, files: 4 },
	],
};

let samplePlugins: ChatPluginInfo[] = [
	{ id: "llama-server", name: "llama.cpp server", version: "1.4.0", description: "See server speed, memory use and active slots in the chat.", effects: ["shows a view", "changes calls of run_in_terminal"], state: "running", scope: "all", update: "1.5.0", previous: "1.3.2", shared: true },
	{ id: "gpu-meter", name: "GPU meter", version: "1.1.0", description: "Shows the memory and load of the GPU.", state: "available", scope: "all", from: "Chris" },
	{ id: "shortcuts", name: "Project shortcuts", version: "0.8.1", description: "Run common project commands from the chat.", state: "ready", scope: "project" },
	{ id: "notes", name: "Project notes and diagnostics", version: "2.0.1", description: "Keeps project notes and checks their links.", state: "failed", scope: "project",
		problem: ["Error: Could not read the project notes", "  at loadNotes (plugins/notes/index.js:42:11)", "  at async start (plugins/notes/index.js:18:5)", "", "The notes folder was moved while the plugin was running.", "Expected: .subharness/notes", "Check that the folder exists and that this project can read it.", "The plugin was turned off to keep the chat working.", "", "Additional details:", "ENOENT: no such file or directory", "  open '.subharness/notes/index.json'"].join("\n") },
	{ id: "terminal-summary", name: "Terminal summary", version: "0.5.0", description: "Summarizes long terminal output.", state: "off", scope: "all" },
	{ id: "build-status", name: "Build status", version: "1.0.0", description: "Show the latest build beside the answer.", state: "available", scope: "project" },
	{ id: "review", name: "Code review helpers with a very long plugin name", version: "0.2.0", description: "Adds project review tools.", state: "available", scope: "project", problem: "This plugin needs a newer version of SubHarness." },
];

const HARNESS_PLUGIN_LAYOUT = {
	html: `<div class="card">
	<header><span class="dot"></span><b>{{model}}</b><span class="muted">{{uptime|duration}}</span><span class="push"></span><button data-action="stop">Stop</button></header>
	<div class="grid">
		<section class="speed"><div class="big">{{tps|1}}<small>tok/s</small></div><sh-spark values="history"></sh-spark></section>
		<section><div class="row"><span>Context</span><span class="num">{{context|percent}}</span></div><sh-bar value="context"></sh-bar>
			<div class="row"><span>VRAM</span><span class="num">{{vram|bytes}} / {{vramTotal|bytes}}</span></div><sh-bar class="warm" value="vramShare"></sh-bar></section>
	</div>
	<div class="slots"><span class="slot {{item.state}}" data-each="slots">{{item.name}}<i data-if="item.tokens">{{item.tokens|0}}</i></span></div>
</div>`,
	css: `
.card { padding: 10px 12px; border-radius: 8px; border: 1px solid var(--vscode-widget-border, #8884); background: linear-gradient(135deg, color-mix(in srgb, var(--vscode-charts-green) 9%, transparent), transparent 60%); }
header { display: flex; align-items: center; gap: 8px; }
.push { flex: 1; }
.muted, .row { color: var(--vscode-descriptionForeground); font-size: 0.9em; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vscode-charts-green); animation: pulse 1.6s ease-in-out infinite; }
@keyframes pulse { 50% { box-shadow: 0 0 0 5px color-mix(in srgb, var(--vscode-charts-green) 25%, transparent); } }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 14px; margin: 8px 0; }
.big { font-size: 1.9em; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1.1; }
.big small { font-size: 0.45em; font-weight: 400; margin-left: 5px; color: var(--vscode-descriptionForeground); }
.row { display: flex; justify-content: space-between; margin: 4px 0 3px; }
.num { font-variant-numeric: tabular-nums; }
.warm { color: var(--vscode-charts-orange, #d18616); }
.slots { display: flex; gap: 6px; flex-wrap: wrap; }
.slot { font-size: 0.85em; padding: 1px 8px; border-radius: 10px; border: 1px solid var(--vscode-widget-border, #8884); }
.slot.busy { border-color: var(--vscode-charts-green); }
.slot i { margin-left: 5px; opacity: 0.7; }`,
};
const harnessPluginData = (step = 0) => ({
	model: "qwen3-32b-q4_k_m", uptime: 754 + step, tps: 41.83 + step, context: 0.62, vram: 15_139_995_648, vramTotal: 17_179_869_184, vramShare: 0.88,
	history: Array.from({ length: 60 }, (_, index) => 30 + 9 * Math.sin((index + step) / 5) + 4 * Math.sin(index * 1.7)),
	slots: [{ name: "slot 0", state: "busy", tokens: 1204 + step }, { name: "slot 1", state: "idle", tokens: 0 }],
});

/** ?plugintheme=1: the colours of a theme plugin. */
const HARNESS_PLUGIN_THEME = harnessParams.get("plugintheme") === "1" ? {
	all: { "--vscode-button-background": "#b4557a", "--vscode-button-secondaryBackground": "#6b3a55", "--aab-accent-text": "#d0628f" },
	dark: { "--vscode-sideBar-background": "#1d1524", "--vscode-editor-background": "#1d1524", "--vscode-input-background": "#2a1f33", "--vscode-foreground": "#f3e9f7" },
	light: { "--vscode-sideBar-background": "#fdf3f7", "--vscode-editor-background": "#fdf3f7" },
} : undefined;

const HARNESS_PLUGIN_VIEW: ChatPluginView = {
	key: "demo/1",
	pluginId: "llama-server",
	name: "llama.cpp server",
	place: "answer",
	layout: HARNESS_PLUGIN_LAYOUT,
	data: harnessPluginData(),
};

window.__harness = {
	get messageCount(): number {
		return messages.length;
	},
	setActivity(list: ChatSessionActivity[]): void {
		activity = list.map(entry => ({ ...entry }));
		emitActivity();
	},
	get lastStreamMs(): number {
		return lastStreamMs;
	},
	get theme(): string {
		return themeKey;
	},
	showSessions(): void {
		emit({ type: "showSessions" });
	},
};

window.acquireVsCodeApi = () => ({
	postMessage: handleWebviewMessage,
	getState: () => undefined,
	setState: () => undefined,
});

function emit(message: HostMessage): void {
	window.postMessage(message, "*");
}

function handleWebviewMessage(message: WebviewMessage): void {
	switch (message.type) {
		case "ready":
			emitInit();
			break;
		case "listPlugins":
			emit({ type: "plugins", plugins: samplePlugins.map(plugin => ({ ...plugin })), theme: HARNESS_PLUGIN_THEME });
			break;
		case "managePlugin": {
			const selected = samplePlugins.find(plugin => plugin.id === message.id);
			if (selected) {
				switch (message.change) {
					case "enable":
						selected.state = "ready";
						selected.problem = undefined;
						break;
					case "disable":
						selected.state = "off";
						break;
					case "install":
						if (selected.state === "available" && !selected.problem) {
							selected.state = "ready";
						} else if (selected.update) {
							selected.previous = selected.version;
							selected.version = selected.update;
							selected.update = undefined;
						}
						break;
					case "rollback":
						if (selected.previous) {
							const version = selected.version;
							selected.version = selected.previous;
							selected.previous = version;
						}
						break;
					case "remove":
						samplePlugins = samplePlugins.filter(plugin => plugin.id !== selected.id);
						break;
					case "log":
					case "fix":
						break;
				}
			}
			emit({ type: "plugins", plugins: samplePlugins.map(plugin => ({ ...plugin })) });
			break;
		}
		case "closeSubagent":
			if (message.sessionId === activeSessionId) {
				openSubagents = openSubagents.filter(agent => agent.id !== message.subagentId);
				emit({ type: "subagents", sessionId: message.sessionId, subagents: openSubagents });
			}
			break;
		case "send":
			handleSend(message.text, message.attachments);
			break;
		case "pickAttachments":
			emitPickerAttachments(message.target);
			break;
		case "addAttachments":
			emitDroppedAttachments(message.uris, message.target);
			break;
		case "searchFiles": {
			const paths = demo?.files ?? ["src/chat/webview/composer.tsx", "src/chat/webview/composer-menu.tsx", "src/chat/webview/composer-tokens.ts", "src/chat/webview/composer-actions.ts", "docs/CHAT.md", "README.md"];
			emit({ type: "fileMatches", seq: message.seq, files: paths.filter(path => path.toLowerCase().includes(message.query.toLowerCase())).map(path => ({ path, uri: `file:///${path}` })) });
			break;
		}
		case "compactChat":
			console.info("harness: compact");
			break;
		case "pasteFiles":
			emitDroppedAttachments(message.files.map(file => file.name), message.target);
			break;
		case "openFileReference":
			console.info(`harness: open file ${message.target}`);
			break;
		case "loadImage": {
			const { source } = message;
			if (source.kind === "file" && source.target.includes("missing")) {
				emit({ type: "imageLoaded", source, openable: true, reason: "The image file was not found." });
				break;
			}
			const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="700"><rect width="1200" height="700" fill="#507d68"/><rect x="60" y="60" width="1080" height="580" rx="24" fill="#f2f7f4"/><text x="120" y="380" font-size="90" font-family="sans-serif" fill="#1a221d">Screenshot</text></svg>`;
			setTimeout(() => emit({ type: "imageLoaded", source, openable: true, image: { mimeType: "image/svg+xml", data: btoa(svg) } }), 60);
			break;
		}
		case "openToolImage":
			console.info(`harness: open image ${message.messageId} ${message.callId} ${message.index}`);
			break;
		case "openAttachment":
			console.info(`harness: open attachment ${message.attachment.path}`);
			break;
		case "stop":
			if (streamTimer !== undefined) {
				stopStream();
				lastStreamMs = Math.round(performance.now() - streamStarted);
			}
			emit({ type: "run", run: { running: false } });
			break;
		case "selectModel":
			selectedModelId = message.modelId;
			emit({ type: "models", models: MODEL_GROUPS, selectedModelId, selectedThinking: thinkingFor(selectedModelId) });
			break;
		case "selectThinking":
			if (offerThinking(selectedModelId, message.value)) {
				thinkingByModel[selectedModelId] = message.value;
				emit({ type: "models", models: MODEL_GROUPS, selectedModelId, selectedThinking: message.value });
			}
			break;
		case "refreshQuota":
			quota = refreshedQuota(quota);
			emit({ type: "quota", quota });
			break;
		case "saveContextSettings":
			contextSettings = { ...contextSettings, ...message.change };
			emit({ type: "contextSettings", settings: contextSettings });
			break;
		case "setFavoriteModel":
			favoriteModels = message.favorite
				? [...favoriteModels.filter(id => id !== message.modelId), message.modelId]
				: favoriteModels.filter(id => id !== message.modelId);
			emit({ type: "models", models: MODEL_GROUPS, selectedModelId, selectedThinking: thinkingFor(selectedModelId), favoriteModels });
			break;
		case "setToolsEnabled":
			applyToolsEnabled(message.names, message.enabled);
			emit({ type: "tools", tools: TOOL_GROUPS });
			break;
		case "editMessage":
			handleEdit(message.messageId, message.text, message.undoChanges, message.attachments);
			break;
		case "retryTurn":
			handleRetryTurn(message.messageId);
			break;
		case "setAutoContinue": {
			const session = fakeSessions.find(candidate => candidate.id === message.sessionId);
			if (session?.autoContinue?.messageId === message.messageId) {
				session.autoContinue.enabled = message.enabled;
				if (message.enabled) {
					session.autoContinue.attempts = 0;
				}
				emit({ type: "session", session: sessionMeta() });
			}
			break;
		}
		case "keepChanges":
			handleKeepChanges(message.ids);
			break;
		case "undoChanges":
			handleUndoChanges(message.ids);
			break;
		case "openChange":
			console.log(`harness: open change ${message.id}`);
			break;
		case "approve":
			handleApprove(message.id, message.allow, message.always);
			break;
		case "revokeAlwaysAllow":
			alwaysAllowed = alwaysAllowed.filter(kind => kind.key !== message.key);
			emit({ type: "alwaysAllowed", kinds: alwaysAllowed });
			break;
		case "loadToolResult":
			handleLoadToolResult(message.messageId, message.callId);
			break;
		case "loadPartText":
			handleLoadPartText(message.messageId, message.index);
			break;
		case "newChat":
			createHarnessChat();
			break;
		case "listSessions":
			emitSessions();
			break;
		case "openSession":
			openHarnessSession(message.sessionId);
			break;
		case "renameSession": {
			const session = fakeSessions.find(item => item.id === message.sessionId);
			if (session) { session.title = message.title.replace(/\s+/g, " ").trim().slice(0, 120) || "New chat"; }
			emitSessions();
			break;
		}
		case "exportSession":
			break;
		case "deleteSession":
			deleteHarnessSession(message.sessionId);
			break;
	}
}

function createHarnessChat(): void {
	parkVisibleStream();
	pendingApproval = undefined;
	messages = [];
	const id = `harness-chat-${nextSessionId++}`;
	activeSessionId = id;
	fakeSessions.unshift({ id, title: "New chat", createdAt: Date.now(), updatedAt: Date.now(), messages });
	emitInit();
	emitSessions();
}

function openHarnessSession(sessionId: string): void {
	if (sessionId === activeSessionId) {
		return;
	}
	const index = fakeSessions.findIndex(session => session.id === sessionId);
	const target = fakeSessions[index];
	if (!target) {
		return;
	}
	parkVisibleStream();
	pendingApproval = undefined;
	const entry = takeActivity(target.id);
	activeSessionId = target.id;
	target.updatedAt = Date.now();
	target.messages = createMessages(4 + index);
	messages = target.messages;
	emitInit();
	emitSessions();
	if (entry) {
		emitActivity();
	}
	if (entry?.state === "running") {
		startCurrentStream();
	} else if (entry?.state === "approval") {
		startApproval(currentAssistantMessage());
	}
}

function deleteHarnessSession(sessionId: string): void {
	const index = fakeSessions.findIndex(session => session.id === sessionId);
	if (index < 0) {
		return;
	}
	const wasActive = fakeSessions[index].id === activeSessionId;
	fakeSessions.splice(index, 1);
	const removedActivity = takeActivity(sessionId);
	if (wasActive) {
		const next = [...fakeSessions].sort((left, right) => right.updatedAt - left.updatedAt)[0];
		if (next) {
			activeSessionId = next.id;
			messages = next.messages;
			emitInit();
		}
	}
	emitSessions();
	if (removedActivity) {
		emitActivity();
	}
}

function activeSession(): HarnessSession {
	return fakeSessions.find(session => session.id === activeSessionId) ?? fakeSessions[0];
}

function emitSessions(): void {
	const sessions = fakeSessions
		.map(session => ({
			id: session.id,
			title: session.title,
			createdAt: session.createdAt,
			updatedAt: session.id === activeSessionId ? Date.now() : session.updatedAt,
			modelId: selectedModelId,
			messageCount: session.messages.length,
		}))
		.filter(session => session.messageCount > 0 || session.id === activeSessionId)
		.sort((left, right) => right.updatedAt - left.updatedAt);
	emit({ type: "sessions", sessions: [...sessions, ...taskSessions()], activeId: activeSessionId });
}

/** ?tasks=1: chats another project's agent started here. */
function taskSessions(): ChatSessionMeta[] {
	if (harnessParams.get("tasks") !== "1") {
		return [];
	}
	return ["Locate the chat list UI", "Subagent timing statistics", "Read-only investigation of the relay log"].map((title, index) => ({
		id: `task-${index}`, title: `⇄ ${title}`, createdAt: Date.now() - 7_200_000, updatedAt: Date.now() - (index + 1) * 1_800_000,
		messageCount: 4, delegatedFrom: { project: index === 1 ? "WorksStuff" : "llama-vscode-chat", machine: "Workstation" },
	}));
}

function emitInit(): void {
	emit({
		type: "init",
		session: sessionMeta(),
		messages,
		models: MODEL_GROUPS,
		selectedModelId,
		selectedThinking: thinkingFor(selectedModelId),
		run: { running: demo?.liveRun !== undefined },
		tools: TOOL_GROUPS,
		approvals: [],
		alwaysAllowed,
		subagents: openSubagents,
		plugins: samplePlugins.map(plugin => ({ ...plugin })),
		pluginTheme: HARNESS_PLUGIN_THEME,
		...(harnessParams.get("plugins") === "1" ? { pluginViews: [HARNESS_PLUGIN_VIEW] } : {}),
		...(showDetails ? { liveCommands: [{ callId: "details-live", startedAt: Date.now() - 83_000, output: Array.from({ length: 12 }, (_, index) => `  ✔ case ${index + 1} (${index * 3 + 2}ms)`).join("\n") }] } : {}),
		changes: currentChanges,
		// ?queued=1 shows messages that wait for the running tool call.
		queued: harnessParams.get("queued") === "1" ? [{ id: "queued-1", text: "Then update the changelog" }, { id: "queued-2", text: "And check that the health route answers without a key, also when the bucket of the client is empty" }] : [],
		quota,
		activity: activity.map(entry => ({ ...entry })),
		contextSettings,
		favoriteModels,
		signIn: signInOffers,
	});
	if (demo?.liveRun) {
		emit({ type: "subagent", ...demo.liveRun });
	}
	startLiveSubagent();
	// ?openContext=1 opens the context popup, ?openModels=1 the model picker, for screenshots.
	if (harnessParams.get("openContext") === "1") {
		setTimeout(() => document.querySelector<HTMLButtonElement>(".composer .context-trigger")?.click(), 300);
	}
	if (harnessParams.get("openModels") === "1") {
		setTimeout(() => document.querySelector<HTMLButtonElement>(".composer .model-picker .picker-trigger")?.click(), 300);
	}
}

function emitActivity(): void {
	emit({ type: "activity", activity: activity.map(entry => ({ ...entry })) });
}

function setActivityEntry(entry: ChatSessionActivity): void {
	const index = activity.findIndex(candidate => candidate.id === entry.id);
	if (index >= 0) {
		activity = activity.map((candidate, position) => position === index ? entry : candidate);
	} else {
		activity = [...activity, entry];
	}
}

function clearActivityTimer(sessionId: string): void {
	const timer = activityTimers.get(sessionId);
	if (timer !== undefined) {
		window.clearTimeout(timer);
		activityTimers.delete(sessionId);
	}
}

function takeActivity(sessionId: string): ChatSessionActivity | undefined {
	const index = activity.findIndex(candidate => candidate.id === sessionId);
	if (index < 0) {
		return undefined;
	}
	clearActivityTimer(sessionId);
	const [entry] = activity.splice(index, 1);
	return entry;
}

function parkVisibleStream(): void {
	if (streamTimer === undefined) {
		return;
	}
	stopStream();
	const active = activeSession();
	setActivityEntry({ id: active.id, title: active.title, state: "running" });
	emitActivity();
	clearActivityTimer(active.id);
	activityTimers.set(active.id, window.setTimeout(() => {
		activityTimers.delete(active.id);
		const entry = activity.find(candidate => candidate.id === active.id);
		if (entry?.state === "running") {
			entry.state = "finished";
			emitActivity();
		}
	}, 3_000));
}

function currentAssistantMessage(): ChatMessage {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message?.role === "assistant") {
			return message;
		}
	}
	const lastUser = [...messages].reverse().find(message => message.role === "user");
	const assistant: ChatMessage = {
		id: `sent-assistant-${nextId++}`,
		role: "assistant",
		turn: lastUser?.turn ?? Math.max(1, turn),
		createdAt: Date.now(),
		modelId: selectedModelId,
		parts: [],
	};
	messages.push(assistant);
	emit({ type: "messageAdded", message: assistant });
	return assistant;
}

function startCurrentStream(): void {
	const assistant = currentAssistantMessage();
	emit({ type: "run", run: { running: true, detail: "Streaming reply…" } });
	startStream(assistant.id);
}

function modelById(modelId: string) {
	return MODEL_GROUPS.flatMap(group => group.models).find(model => model.id === modelId);
}

function offerThinking(modelId: string, value: string): boolean {
	return modelById(modelId)?.thinking?.levels.some(level => level.value === value) === true;
}

function thinkingFor(modelId: string): string | undefined {
	const stored = thinkingByModel[modelId];
	return stored !== undefined && offerThinking(modelId, stored) ? stored : undefined;
}

/** A refresh that visibly moves the numbers, so the chip reacts. */
function refreshedQuota(current: ChatProviderQuota[]): ChatProviderQuota[] {
	return current.map(entry => entry.windows.length === 0 ? { ...entry } : {
		...entry,
		windows: entry.windows.map(window => ({ ...window, percent: Math.min(100, window.percent + 1) })),
	});
}

function startLiveSubagent(): void {
	if (liveSubagentStarted || liveSubagentMessageId === undefined) {
		return;
	}
	liveSubagentStarted = true;
	const messageId = liveSubagentMessageId;
	const publish = (index: number): void => {
		const run: ChatSubagentRun = {
			callId: LIVE_SUBAGENT_CALL_ID,
			description: "Map the subagent flow",
			modelId: "deepseek-flash",
			modelName: "DeepSeek Flash",
			status: "running",
			steps: LIVE_SUBAGENT_STEPS.slice(0, index),
			startedAt: LIVE_SUBAGENT_STARTED_AT,
		};
		emit({ type: "subagent", messageId, run });
	};
	let shown = 1;
	publish(shown);
	liveSubagentTimer = window.setInterval(() => {
		shown += 1;
		publish(Math.min(shown, LIVE_SUBAGENT_STEPS.length));
		if (shown >= LIVE_SUBAGENT_STEPS.length && liveSubagentTimer !== undefined) {
			window.clearInterval(liveSubagentTimer);
			liveSubagentTimer = undefined;
		}
	}, 1_200);
}

function sessionMeta(): ChatSessionMeta {
	const active = activeSession();
	return {
		id: active.id,
		title: active.title,
		createdAt: active.createdAt,
		updatedAt: Date.now(),
		modelId: selectedModelId,
		messageCount: messages.length,
		autoContinue: active.autoContinue,
	};
}

/** User messages keep only the display info of their attachments, never the selection text. */
function displayAttachments(attachments: readonly ChatAttachment[]): ChatAttachment[] {
	return attachments.map(attachment => ({
		id: attachment.id,
		kind: attachment.kind,
		path: attachment.path,
		uri: attachment.uri,
		...(attachment.startLine !== undefined ? { startLine: attachment.startLine } : {}),
		...(attachment.endLine !== undefined ? { endLine: attachment.endLine } : {}),
		...(attachment.languageId !== undefined ? { languageId: attachment.languageId } : {}),
	}));
}

function emitPickerAttachments(target?: ChatAttachmentTarget): void {
	emit({
		type: "attachmentsAdded",
		...(target ? { target } : {}),
		attachments: [
			{ id: `attachment-${nextId++}`, kind: "file", path: "artifacts/shot.png", uri: "file:///artifacts/shot.png" },
			{
				id: `attachment-${nextId++}`,
				kind: "file",
				path: "src/chat/chat-controller.ts",
				uri: "file:///src/chat/chat-controller.ts",
				languageId: "typescript",
			},
			{
				id: `attachment-${nextId++}`,
				kind: "selection",
				path: "src/chat/webview/composer.tsx",
				uri: "file:///src/chat/webview/composer.tsx",
				startLine: 40,
				endLine: 58,
				text: [
					"const canSend = text.trim().length > 0 && !run.running;",
					"const submit = () => {",
					"\tif (!canSend) {",
					"\t\treturn;",
					"\t}",
					"\tonSend(text);",
					"\tsetText(\"\");",
					"};",
				].join("\n"),
				languageId: "typescriptreact",
			},
		],
	});
}

function harnessAttachmentPath(uri: string): string {
	const segments = uri
		.replace(/^[a-z][a-z0-9+.-]*:/i, "")
		.split(/[\\/]/)
		.filter(segment => segment.length > 0);
	return segments.slice(-3).join("/") || uri;
}

function emitDroppedAttachments(uris: readonly string[], target?: ChatAttachmentTarget): void {
	const attachments: ChatAttachment[] = uris.map(uri => ({
		id: `attachment-${nextId++}`,
		kind: "file",
		path: harnessAttachmentPath(uri),
		uri,
	}));
	if (attachments.length > 0) {
		emit({ type: "attachmentsAdded", attachments, ...(target ? { target } : {}) });
	}
}

function handleSend(text: string, attachments?: readonly ChatAttachment[]): void {
	stopStream();
	turn += 1;
	const userId = `sent-user-${nextId++}`;
	const assistantId = `sent-assistant-${nextId++}`;
	const now = Date.now();
	const display = attachments && attachments.length > 0 ? displayAttachments(attachments) : undefined;
	const user: ChatMessage = {
		id: userId,
		role: "user",
		turn,
		createdAt: now,
		parts: [{ kind: "text", text }],
		...(display ? { attachments: display } : {}),
	};
	const assistant: ChatMessage = { id: assistantId, role: "assistant", turn, createdAt: now, modelId: selectedModelId, parts: [] };
	messages.push(user, assistant);
	emit({ type: "messageAdded", message: user });
	emit({ type: "run", run: { running: true, detail: "Streaming reply…" } });
	emit({ type: "messageAdded", message: assistant });

	if (/\bdanger\b/i.test(text)) {
		startApproval(assistant);
		return;
	}
	startStream(assistantId);
}

function startStream(assistantId: string): void {
	const chunks = splitText(streamText(), 300).filter(chunk => chunk.length > 0);
	const steps = [
		{ promptTokens: 12_400, cachedTokens: 6_200, completionTokens: 700 },
		{ promptTokens: 25_600, cachedTokens: 19_200, completionTokens: 1_500 },
		{ promptTokens: 38_900, cachedTokens: 35_800, completionTokens: 2_400 },
	];
	const totals: ChatUsageTotals = { requests: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, cacheReported: 0 };
	const reportUsage = (step: typeof steps[number]): void => {
		totals.requests += 1;
		totals.promptTokens += step.promptTokens;
		totals.cachedTokens += step.cachedTokens;
		totals.completionTokens += step.completionTokens;
		totals.cacheReported += 1;
		const usage = {
			promptTokens: step.promptTokens,
			completionTokens: step.completionTokens,
			totalTokens: step.promptTokens + step.completionTokens,
			cachedTokens: step.cachedTokens,
		};
		emit({ type: "usage", messageId: assistantId, usage, totals: { ...totals } });
	};
	const stepSpacing = Math.max(1, Math.floor(chunks.length / (steps.length + 1)));
	let stepIndex = 0;
	let index = 0;
	streamStarted = performance.now();
	streamTimer = window.setInterval(() => {
		if (index >= chunks.length) {
			stopStream();
			lastStreamMs = Math.round(performance.now() - streamStarted);
			while (stepIndex < steps.length) {
				reportUsage(steps[stepIndex]);
				stepIndex += 1;
			}
			emit({ type: "run", run: { running: false } });
			return;
		}
		emit({ type: "textDelta", messageId: assistantId, kind: "text", text: chunks[index] });
		index += 1;
		if (index % stepSpacing === 0 && stepIndex < steps.length) {
			reportUsage(steps[stepIndex]);
			stepIndex += 1;
		}
	}, 16);
}

function startApproval(assistant: ChatMessage): void {
	const id = `harness-approval-${approvalSeq++}`;
	const callId = `call-approval-${id}`;
	const part: ChatPart = { kind: "toolCall", callId, name: "run_in_terminal", input: { command: "git push --force origin main" } };
	assistant.parts.push(part);
	emit({ type: "partAdded", messageId: assistant.id, part });
	pendingApproval = { id, assistantId: assistant.id, callId };
	emit({
		type: "approval",
		request: {
			id,
			messageId: assistant.id,
			callId,
			toolName: "run_in_terminal",
			title: "Run a dangerous command",
			detail: "git push --force origin main",
			reason: "Matches the dangerous-command rule: git push --force",
			kinds: sampleApprovalKinds,
		},
	});
	emit({ type: "run", run: { running: true, detail: "Waiting for approval…" } });
}

function handleApprove(id: string, allow: boolean, always?: boolean): void {
	const pending = pendingApproval;
	if (!pending || pending.id !== id) {
		return;
	}
	pendingApproval = undefined;
	if (allow && always) {
		alwaysAllowed = [...alwaysAllowed.filter(kind => !sampleApprovalKinds.some(sample => sample.key === kind.key)), ...sampleApprovalKinds];
		emit({ type: "alwaysAllowed", kinds: alwaysAllowed });
	}
	emit({ type: "approvalResolved", id, allowed: allow });
	const result: ChatPart = {
		kind: "toolResult",
		callId: pending.callId,
		text: allow ? "Approved by the user." : "Denied by the user.",
		isError: !allow,
	};
	const message = messages.find(candidate => candidate.id === pending.assistantId);
	if (message) {
		message.parts.push(result);
	}
	emit({ type: "partAdded", messageId: pending.assistantId, part: result });
	const text = allow ? "Allowed: the dangerous command would run now." : "Denied: the dangerous command was not run.";
	emit({ type: "textDelta", messageId: pending.assistantId, kind: "text", text });
	emit({ type: "run", run: { running: false } });
}

function handleEdit(messageId: string, text: string, undoChanges: boolean | undefined, attachments?: readonly ChatAttachment[]): void {
	const index = messages.findIndex(candidate => candidate.id === messageId);
	const target = index >= 0 ? messages[index] : undefined;
	const editsFirstUser = target?.role === "user" && messages.find(candidate => candidate.role === "user")?.id === messageId;
	stopStream();
	pendingApproval = undefined;
	emit({ type: "truncated", messageId });
	if (index >= 0) {
		messages.splice(index);
	}
	if (undoChanges && target) {
		const count = filesChangedSince(target.turn);
		if (count > 0) {
			currentChanges = { files: [], sinceTurn: [], notice: `Undid ${pluralFiles(count)}.` };
			emit({ type: "changes", changes: currentChanges });
		}
	}
	handleSend(text, attachments);
	if (editsFirstUser) {
		activeSession().title = titleFromText(text);
		emit({ type: "session", session: sessionMeta() });
	}
}

/** Keeps the failed answer, adds the continuation marker and replays a short fake answer. */
function handleRetryTurn(messageId: string): void {
	const failed = messages.at(-1);
	if (!failed || failed.id !== messageId || failed.role !== "assistant") {
		return;
	}
	const notice = [...failed.parts].reverse().find(part => part.kind === "notice" && part.retryable);
	stopStream();
	pendingApproval = undefined;
	turn += 1;
	const now = Date.now();
	const continuation: ChatMessage = {
		id: `sent-user-${nextId++}`, role: "user", turn, createdAt: now,
		parts: [{ kind: "text", text: "Continue the same task from where it stopped." }],
		continuation: notice?.kind === "notice" ? { error: notice.text } : {},
	};
	const assistant: ChatMessage = { id: `sent-assistant-${nextId++}`, role: "assistant", turn, createdAt: now, modelId: selectedModelId, parts: [] };
	messages.push(continuation, assistant);
	emit({ type: "messageAdded", message: continuation });
	emit({ type: "messageAdded", message: assistant });
	emit({ type: "run", run: { running: true } });
	emit({ type: "textDelta", messageId: assistant.id, kind: "text", text: "Retry: this is a short fake answer that continues the task." });
	emit({ type: "run", run: { running: false } });
}

function handleKeepChanges(ids?: string[]): void {
	if (!ids && currentChanges.files.length === 0) {
		return;
	}
	const targets = ids ? new Set(ids) : undefined;
	const remaining = targets ? currentChanges.files.filter(file => !targets.has(file.id)) : [];
	const kept = currentChanges.files.length - remaining.length;
	if (kept === 0) {
		return;
	}
	currentChanges = { ...currentChanges, files: remaining, notice: `Kept ${pluralFiles(kept)}.` };
	emit({ type: "changes", changes: currentChanges });
}

function handleUndoChanges(ids?: string[]): void {
	if (!ids && currentChanges.files.length === 0) {
		return;
	}
	const targets = ids ? new Set(ids) : undefined;
	const remaining = targets ? currentChanges.files.filter(file => !targets.has(file.id)) : [];
	const undone = currentChanges.files.length - remaining.length;
	if (undone === 0) {
		return;
	}
	currentChanges = { ...currentChanges, files: remaining, notice: `Undid ${pluralFiles(undone)}.` };
	emit({ type: "changes", changes: currentChanges });
}

function filesChangedSince(targetTurn: number): number {
	let result = 0;
	let nearest = Number.POSITIVE_INFINITY;
	for (const entry of currentChanges.sinceTurn) {
		if (entry.turn === targetTurn) {
			return entry.files;
		}
		if (entry.turn > targetTurn && entry.turn < nearest) {
			nearest = entry.turn;
			result = entry.files;
		}
	}
	return result;
}

function pluralFiles(count: number): string {
	return count === 1 ? "1 file" : `${count} files`;
}

function titleFromText(text: string): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	return singleLine.length > 60 ? `${singleLine.slice(0, 59)}…` : singleLine;
}

function applyToolsEnabled(names: string[], enabled: boolean): void {
	const targets = new Set(names);
	for (const group of TOOL_GROUPS) {
		for (const tool of group.tools) {
			if (targets.has(tool.name)) {
				tool.enabled = enabled;
			}
		}
	}
}

function stopStream(): void {
	if (streamTimer !== undefined) {
		window.clearInterval(streamTimer);
		streamTimer = undefined;
	}
}

function handleLoadToolResult(messageId: string, callId: string): void {
	const text = longToolResult(callId);
	const message = messages.find(candidate => candidate.id === messageId);
	const part = message?.parts.find(candidate => candidate.kind === "toolResult" && candidate.callId === callId);
	if (part && part.kind === "toolResult") {
		part.text = text;
		part.preview = false;
	}
	emit({ type: "toolResultFull", messageId, callId, text });
}

function handleLoadPartText(messageId: string, index: number): void {
	const message = messages.find(candidate => candidate.id === messageId);
	const part = message?.parts[index];
	if (part && (part.kind === "thinking" || part.kind === "text") && part.preview === true) {
		const text = longThinkingText();
		part.text = text;
		part.preview = false;
		emit({ type: "partTextFull", messageId, index, text });
	}
}

function createMessages(count: number): ChatMessage[] {
	const random = makeRandom(42);
	const result: ChatMessage[] = [];
	let currentTurn = 0;
	for (let index = 0; index < count; index += 1) {
		const user = index % 2 === 0;
		if (user) {
			currentTurn += 1;
			result.push({
				id: `message-${index}`,
				role: "user",
				turn: currentTurn,
				createdAt: 1_700_000_000_000 + index * 1000,
				parts: [{ kind: "text", text: userText(index, random) }],
			});
			continue;
		}
		result.push({
			id: `message-${index}`,
			role: "assistant",
			turn: currentTurn,
			createdAt: 1_700_000_000_000 + index * 1000,
			modelId: MODEL_GROUPS[index % 2].models[0].id,
			parts: assistantParts(index, random),
			usage: { promptTokens: 12_000 + (index % 40) * 250, completionTokens: 400 + (index % 17) * 30, totalTokens: 16_000 + index },
		});
	}
	// The newest turns ran on the default model, so the cache indicator has a streak to show.
	const recent = result.filter(message => message.role === "assistant").slice(-4);
	for (let offset = 0; offset < recent.length; offset += 1) {
		const message = recent[offset];
		const promptTokens = 12_000 + offset * 1_500;
		const cachedTokens = cacheMode === "low" ? Math.round(promptTokens * 0.1) : Math.round(promptTokens * (0.82 + offset * 0.02));
		message.modelId = "gpt-5.5-codex";
		message.usage = cacheMode === "na"
			? { promptTokens, completionTokens: 1_400, totalTokens: promptTokens + 1_400 }
			: { promptTokens, completionTokens: 1_400, totalTokens: promptTokens + 1_400, cachedTokens };
		message.usageTotals = cacheMode === "na"
			? { requests: 2, promptTokens: promptTokens * 2, cachedTokens: 0, completionTokens: 2_800, cacheReported: 0 }
			: { requests: 2, promptTokens: promptTokens * 2, cachedTokens: cachedTokens * 2, completionTokens: 2_800, cacheReported: 2 };
	}
	const compacted = result[3];
	const kept = result[6];
	if (compacted?.role === "assistant" && kept) {
		compacted.parts.unshift(createCompactionPart(kept.id));
		// Self-cleanings keep the same window: one only stubs results, one also summarizes.
		const stubbed = result[5];
		const summarized = result[7];
		if (stubbed?.role === "assistant" && summarized?.role === "assistant") {
			stubbed.parts.unshift({ ...createCompactionPart(kept.id), tokensBefore: 236_000, tokensAfter: 171_000, staleResults: ["harness-stale"],
				cleaning: { staleResults: 34, summary: false, summarizedMessages: 0, budgetTokens: 200_000 } } as ChatPart);
			summarized.parts.unshift({ ...createCompactionPart(kept.id), method: "deepseek", fallbackReason: undefined, tokensBefore: 228_000, tokensAfter: 118_000,
				cleaning: { staleResults: 12, summary: true, summarizedMessages: 4, budgetTokens: 200_000 } } as ChatPart);
		}
	}
	const limited = result[1];
	if (limited?.role === "assistant") {
		limited.parts.push(createLimitPart());
	}
	const finished = result[9];
	if (finished?.role === "assistant") {
		addFinishedSubagent(finished);
	}
	const live = result[13];
	if (live?.role === "assistant") {
		liveSubagentMessageId = live.id;
		live.parts.push({
			kind: "toolCall",
			callId: LIVE_SUBAGENT_CALL_ID,
			name: "subagent",
			input: { description: "Map the subagent flow", prompt: "Trace every place that mentions subagent and report the call chain.", model: "DeepSeek Flash" },
		});
	}
	const attachedFile = result[2];
	if (attachedFile?.role === "user") {
		attachedFile.attachments = [{
			id: "message-attachment-image",
			kind: "file",
			path: "artifacts/shot.png",
			uri: "file:///artifacts/shot.png",
		}, {
			id: "message-attachment-file",
			kind: "file",
			path: "src/chat/webview/store.ts",
			uri: "file:///src/chat/webview/store.ts",
			languageId: "typescript",
		}];
	}
	const attachedSelection = result[8];
	if (attachedSelection?.role === "user") {
		attachedSelection.attachments = [{
			id: "message-attachment-selection",
			kind: "selection",
			path: "src/chat/webview/composer.tsx",
			uri: "file:///src/chat/webview/composer.tsx",
			startLine: 40,
			endLine: 58,
			languageId: "typescriptreact",
		}];
	}
	const failing = result.at(-1);
	if (failing?.role === "assistant") {
		failing.parts.push({ kind: "notice", level: "error", text: "The provider stopped before the answer finished.", retryable: true });
		// ?continued=1 shows the answer after Retry: the continuation marker and the rest of the work.
		if (harnessParams.get("continued") === "1") {
			const next = failing.turn + 1;
			result.push(
				{
					id: "continued-user", role: "user", turn: next, createdAt: failing.createdAt + 1,
					parts: [{ kind: "text", text: "Continue the same task from where it stopped." }],
					continuation: { error: "The provider stopped before the answer finished." },
				},
				{ id: "continued-assistant", role: "assistant", turn: next, createdAt: failing.createdAt + 2, modelId: failing.modelId, parts: [{ kind: "text", text: "Picking up where it stopped: the remaining edit is done." }] },
			);
		}
	}
	return result;
}

/** A finished run: the subagent part sits right before the tool result, as the host sends them. */
function addFinishedSubagent(message: ChatMessage): void {
	message.parts.push(
		{
			kind: "toolCall",
			callId: FINISHED_SUBAGENT_CALL_ID,
			name: "subagent",
			input: { description: "Audit the subagent UI", prompt: "Check how the store keeps live runs and whether the card shows steps and the report.", model: "DeepSeek Flash" },
		},
		{
			kind: "subagent",
			callId: FINISHED_SUBAGENT_CALL_ID,
			description: "Audit the subagent UI",
			modelId: "deepseek-flash",
			modelName: "DeepSeek Flash",
			status: "done",
			steps: [
				{ kind: "text", text: "Checking how the store keeps live runs." },
				{ kind: "tool", name: "read_file", summary: "{\"filePath\":\"src/chat/webview/store.ts\",\"startLine\":90,\"endLine\":130}" },
				{ kind: "tool", name: "grep_search", summary: "{\"query\":\"subagent\",\"includePattern\":\"src/chat/webview/*.tsx\"}" },
				{ kind: "tool", name: "run_in_terminal", summary: "{\"command\":\"npm run compile\"}", isError: true },
				{ kind: "text", text: "The store drops a live run when its `subagent` part arrives." },
				{ kind: "notice", level: "info", text: "Finished in 5 s." },
			],
			startedAt: Date.now() - 5_200,
			durationMs: 5_200,
			usage: { promptTokens: 9_800, completionTokens: 640, totalTokens: 10_440 },
		},
		{
			kind: "toolResult",
			callId: FINISHED_SUBAGENT_CALL_ID,
			text: [
				"**Report**",
				"",
				"- `store.ts` keeps live runs in a map and drops each one when its finished part arrives.",
				"- The tool call renders as a `Subagent` card with the model, the description and its steps.",
				"- The report reuses the tool result preview and full-load behaviour.",
				"",
				"Nothing else changed.",
			].join("\n"),
		},
	);
}

function createLimitPart(): ChatPart {
	return {
		kind: "notice",
		level: "warning",
		text: "You hit your 5-hour limit. Wait for the reset, then send the message again. No retry was made.",
		limit: {
			kind: "limit",
			provider: "Codex",
			window: "5-hour",
			resetAt: Date.now() + 2 * 3_600_000 + 5 * 60_000,
		},
	};
}

/** The host sends a compaction part as the first part of an assistant message. */
function createCompactionPart(keepFromMessageId: string): ChatPart {
	return {
		kind: "compaction",
		summary: [
			"## Objective",
			"",
			"Keep the chat list responsive with thousands of messages and finish the compaction UI.",
			"",
			"## Completed",
			"",
			"- Virtual layout with a measured height per message.",
			"- One `ResizeObserver` for the scroller and every visible message.",
			"- Markdown rendering without raw HTML injection.",
			"",
			"## Open",
			"",
			"- Show the summary card and the divider above the kept messages.",
		].join("\n"),
		keepFromMessageId,
		summarizedMessages: 5,
		tokensBefore: 312_000,
		tokensAfter: 104_000,
		method: "model",
		summaryModel: "GPT-5.5 \u00b7 Codex",
		fallbackReason: "DeepSeek compaction request failed (402 Payment Required)",
		workState: "Collected 2026-12-31 14:03 (local time).\n\nFiles edited with tools in the summarized part, newest first:\n- src/chat/webview/message.tsx (3 edits)\n\nLast commands of the summarized part, oldest first:\n- npm test\n  State: completed, exit code 0\n    42 passing",
		trimmedTurn: { messageId: "harness-trimmed", fromPart: 6, rounds: 3 },
		requests: [
			"Can you check why the chat list slows down with thousands of messages?",
			"Please add the virtual layout and make sure typing stays smooth.",
		],
	};
}

function userText(index: number, random: () => number): string {
	const requests = [
		"Can you check why the chat list slows down with thousands of messages?",
		"Please add the virtual layout and make sure typing stays smooth.",
		"Show me the failing test output and fix the cause.",
		"Update the Markdown renderer so it never injects raw HTML.",
		"What does the ResizeObserver callback do when an item changes height?",
	];
	return `${requests[Math.floor(random() * requests.length)]} (#${index})`;
}

function assistantParts(index: number, random: () => number): ChatPart[] {
	const parts: ChatPart[] = [];
	const variant = index % 8;
	if (variant === 1 || variant === 6) {
		parts.push(variant === 1
			? { kind: "thinking", text: previewThinkingText(), preview: true }
			: {
				kind: "thinking",
				text: [
					"Looking at the request, then at the rendered message heights.",
					"The heights come from one ResizeObserver per visible message.",
					"Only the changed message should re-render, so the list stays cheap.",
				].join("\n"),
			});
	}
	if (variant === 2 || variant === 5) {
		const callId = `call-${index}`;
		const preview = variant === 5;
		parts.push({
			kind: "toolCall",
			callId,
			name: preview ? "read_file" : "grep_search",
			input: { path: "src/chat/webview/message-list.tsx", query: "ResizeObserver", maxResults: 20, offset: index },
		});
		const text = preview ? previewToolResult(index) : `Found 2 matches for "ResizeObserver" in src/chat/webview/message-list.tsx.`;
		parts.push({ kind: "toolResult", callId, text, isError: preview && index % 40 === 5, preview, truncated: preview });
	}
	parts.push({ kind: "text", text: assistantMarkdown(index, random) });
	if (variant === 3) {
		addToolCallGroup(parts, index);
	}
	if (variant === 4) {
		parts.push({ kind: "notice", level: index % 16 === 4 ? "warning" : "info", text: "The harness generated this message for performance testing." });
	}
	if (variant === 7) {
		parts.push({ kind: "toolResult", callId: `orphan-${index}`, text: "Compiled with 0 errors.", isError: false, images: [{ mimeType: "image/png", byteLength: 48_213, name: "screenshot.png" }] });
	}
	return parts;
}

function createDetailsMessages(): ChatMessage[] {
	const terminal = (code: number, output: string): string => `Terminal: Chat 1 (terminalId: bca314b2)\nState: completed, exit code ${code}\nTime: started 2026-12-31 20:51:53, took 3.9 s\nOutput:\n${output}`;
	const calls: Array<[string, string, unknown, string | undefined]> = [
		["details-run", "run_in_terminal", { command: "git -c core.fsmonitor=false status --short; git log --oneline -2; git fetch -q; gh run list --limit 4 --json databaseId,name | ConvertFrom-Json | Format-Table | Out-String", cwd: "d:\\GitHub\\llama-vscode-chat", timeoutMs: 60000 },
			terminal(1, "1b3f513 (HEAD -> main, tag: v2.4.5) SubHarness 2.4.5: phones and browsers show plugins\n\nconclusion  databaseId headBranch name    status\n----------  ---------- ---------- ----    ------\n           53020210539 v2.4.5     Release in_progress\nsuccess    53016200020 v2.4.4     Release completed\n\nsrc/chat/index.ts(3,7): error TS2304: Cannot find name 'x'.")],
		["details-edit", "replace_string_in_file", { filePath: "src/chat/webview/message.tsx", oldString: "const a = 1;\nconst old = 2;\nreturn a;", newString: "const a = 1;\nconst next = 3;\nconst more = 4;\nreturn a;" }, "Edited src/chat/webview/message.tsx: replaced 1 occurrence (lines 411-413)."],
		["details-grep", "grep_search", { query: "tool-row", includePattern: "src/**/*.css", isRegexp: false }, "src/chat/webview/chat.css:860: .tool-row {\nsrc/chat/webview/chat.css:864: .tool-row-toggle {"],
		["details-live", "run_in_terminal", { command: "npm test" }, undefined],
	];
	return [
		{ id: "details-user", role: "user", turn: 1, createdAt: Date.now(), parts: [{ kind: "text", text: "Check the release" }] },
		{
			id: "details-answer", role: "assistant", turn: 1, createdAt: Date.now(),
			parts: calls.flatMap(([callId, name, input, text]): ChatPart[] => [
				{ kind: "toolCall", callId, name, input }, ...(text === undefined ? [] : [{ kind: "toolResult" as const, callId, text }]), { kind: "text", text: "Next step." },
			]),
		},
	];
}

/** Four consecutive calls: a read with lines, a grep, a failing command and an edit. */
function addToolCallGroup(parts: ChatPart[], index: number): void {
	const group = `group-${index}`;
	const calls: Array<{ name: string; input: unknown; text: string; isError?: boolean }> = [
		{
			name: "read_file",
			input: { filePath: "src/chat/webview/message.tsx", startLine: 210, endLine: 260 },
			text: "File: src/chat/webview/message.tsx (lines 210-260 of 640)\n…",
		},
		{
			name: "grep_search",
			input: { query: "tool-row", includePattern: "src/chat/webview/*.css" },
			text: "src/chat/webview/chat.css:440: .tool-row {",
		},
		{
			name: "run_in_terminal",
			input: { command: "npm run compile" },
			text: "exitCode: 1\nError: the tool call is a fixture",
			isError: true,
		},
		{
			name: "replace_string_in_file",
			input: { filePath: "src/chat/webview/message.tsx", oldString: "old row", newString: "new row" },
			text: "Edited src/chat/webview/message.tsx: replaced 1 occurrence (lines 411-413).",
		},
	];
	calls.forEach((call, position) => {
		const callId = `${group}-${position}`;
		parts.push({ kind: "toolCall", callId, name: call.name, input: call.input });
		parts.push({
			kind: "toolResult",
			callId,
			text: call.text,
			...(call.isError ? { isError: true } : {}),
		});
	});
}

function assistantMarkdown(index: number, random: () => number): string {
	const samples = [
		`### Answer ${index}\n\nThe layout keeps a height per message and rebuilds prefix sums lazily.\n\n- Virtualized list\n- One ResizeObserver\n  - Heights feed \`setHeight\`\n- Sticky bottom only within 40 px\n\n\`\`\`ts\nconst layout = new VirtualLayout(80);\nlayout.setCount(5000);\n\`\`\``,
		"Here is a short summary with **strong text**, *emphasis*, `inline code`, `src/chat/webview/store.ts`, [markdown.tsx](src/chat/webview/markdown.tsx#L40) and a [safe link](https://example.com).\n\n> A blockquote line.\n\n---\n\nThat is all.",
		"| Metric | Budget | Notes |\n| --- | ---: | --- |\n| Typing latency | 16 ms | measured with **long** messages |\n| Rendered messages | ~20 | `OVERSCAN` keeps a margin |\n| Estimates | 80 px | |\n\n- [x] Tables copy as cells\n- [ ] Selection toolbar",
		"1. First step\n2. Second step\n   - nested bullet\n   - another bullet\n3. Third step",
	];
	if (harnessParams.get("images") === "1" && index % 8 === 7) {
		return "Before and after:\n\n![The narrow panel](artifacts/after.png)\n\n![Lost shot](artifacts/missing.png)\n\n![A chart on the web](https://example.com/chart.png)\n\nThe same file as a link: [after.png](artifacts/after.png).";
	}
	const sample = samples[Math.floor(index / 2) % samples.length];
	if (index % 13 === 3) {
		return `${sample}\n\nA little extra text to vary the measured height: ${"word ".repeat(Math.floor(random() * 40) + 5)}`;
	}
	return sample;
}

function previewToolResult(index: number): string {
	const line = `line ${index}: this is a generated tool output line used to measure long result rendering.\n`;
	let text = "";
	while (text.length < WEBVIEW_TOOL_RESULT_PREVIEW_CHARS) {
		text += line;
	}
	return text.slice(0, WEBVIEW_TOOL_RESULT_PREVIEW_CHARS);
}

function longToolResult(callId: string): string {
	const line = `full output for ${callId}: a much longer tool result body served on demand.\n`;
	return line.repeat(400);
}

function longThinkingText(): string {
	const line = "Checking the store, the virtual layout and the visible message heights.\n";
	return line.repeat(40) + "Only the changed message should re-render, so the list stays cheap.";
}

function previewThinkingText(): string {
	return longThinkingText().slice(-WEBVIEW_THINKING_PREVIEW_CHARS);
}

function streamText(): string {
	const paragraph = "The streamed reply keeps **arriving** in small chunks. Each delta appends to the last text part, so the message list keeps its scroll position while the Markdown grows.\n\n";
	const list = "- one\n- two\n- three\n\n```ts\nconst chunk = 16;\n```\n\n";
	return `${paragraph}${paragraph}${list}${paragraph}${paragraph}${list}${paragraph}`;
}

function splitText(text: string, parts: number): string[] {
	const size = Math.max(1, Math.ceil(text.length / parts));
	const chunks: string[] = [];
	for (let offset = 0; offset < text.length; offset += size) {
		chunks.push(text.slice(offset, offset + size));
	}
	return chunks;
}

function makeRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 0x1_0000_0000;
	};
}
