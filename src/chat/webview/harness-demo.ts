import type {
	ChatChangeSet,
	ChatContextSettings,
	ChatMessage,
	ChatModelGroup,
	ChatPart,
	ChatProviderQuota,
	ChatSessionActivity,
	ChatSubagentRun,
	ChatSubagentStep,
	ChatThinkingOptions,
	ChatToolGroup,
} from "../shared/protocol";

/**
 * Sample data for the README screenshots (?demo=running or ?demo=done): an invented project with the providers and
 * tools SubHarness really has. Keep the model names current; scripts/chat-harness-shots.mjs --readme takes the shots.
 */
export interface HarnessDemo {
	title: string;
	models: ChatModelGroup[];
	selectedModelId: string;
	selectedThinking: string;
	favoriteModels: string[];
	tools: ChatToolGroup[];
	quota: ChatProviderQuota[];
	contextSettings: ChatContextSettings;
	messages: ChatMessage[];
	changes: ChatChangeSet;
	activity: ChatSessionActivity[];
	files: string[];
	/** Set while the sample answer is still being written. */
	liveRun?: { messageId: string; run: ChatSubagentRun };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const OPUS = "claude::opus-5-6";
const FLASH = "opencode::deepseek-v4.1-flash";
const LUNA = "codex::gpt-6-luna";
const TERRA = "codex::gpt-6.1-terra";

function levels(...values: string[]): ChatThinkingOptions {
	return {
		levels: values.map(value => ({ value, label: value === "xhigh" ? "Extra High" : value.charAt(0).toUpperCase() + value.slice(1) })),
		default: "high",
	};
}

const EFFORTS = levels("low", "medium", "high", "xhigh");

const MODELS: ChatModelGroup[] = [
	{
		provider: "Codex",
		models: [
			{ id: "codex::gpt-6.2-sol", name: "GPT-6.2-Sol", maxInputTokens: 442_232, maxOutputTokens: 32_768, thinking: EFFORTS },
			{ id: TERRA, name: "GPT-6.1 Terra", maxInputTokens: 353_400, thinking: EFFORTS },
			{ id: LUNA, name: "GPT-6-Luna", maxInputTokens: 258_400, thinking: EFFORTS },
		],
	},
	{
		provider: "Claude",
		models: [
			{ id: OPUS, name: "Opus 5.6", maxInputTokens: 442_232, maxOutputTokens: 32_768, thinking: EFFORTS },
			{ id: "claude::sonnet-5-6", name: "Sonnet 5.6", maxInputTokens: 442_232, maxOutputTokens: 32_768, thinking: EFFORTS },
		],
	},
	{ provider: "DeepSeek", models: [{ id: "deepseek::deepseek-flash", name: "deepseek-flash", maxInputTokens: 1_000_000, thinking: levels("high", "max") }] },
	{ provider: "OpenCode Go", models: [{ id: FLASH, name: "DeepSeek V4.1 Flash", maxInputTokens: 1_000_000 }] },
	{ provider: "nodividin", models: [{ id: "nodividin::qwen4-35b", name: "Qwen4 35B", maxInputTokens: 262_144, thinking: levels("low", "medium", "high") }] },
	{ provider: "Local", models: [{ id: "local::qwen3.8-27b", name: "Qwen3.8 27B", maxInputTokens: 131_072 }] },
];

function toolGroup(id: string, label: string, names: string[]): ChatToolGroup {
	return { id, label, tools: names.map(name => ({ name, description: "", enabled: true })) };
}

const TOOLS: ChatToolGroup[] = [
	toolGroup("files", "Files", ["read_file", "list_dir", "create_file", "replace_string_in_file", "multi_replace_string_in_file", "delete_file", "view_image"]),
	toolGroup("search", "Search", ["grep_search", "file_search", "workspace_symbols", "list_code_usages"]),
	toolGroup("terminal", "Terminal", ["run_in_terminal", "read_terminal", "send_to_terminal", "kill_terminal"]),
	toolGroup("diagnostics", "Diagnostics", ["get_errors", "run_checks", "changes_diff"]),
	toolGroup("planning", "Planning and questions", ["manage_todo_list", "ask_questions"]),
	toolGroup("agents", "Subagents", ["subagent", "wait_subagents", "close_subagent"]),
];

const FILES = [
	"src/middleware/rate-limit.ts",
	"src/middleware/rate-limit-store.ts",
	"test/rate-limit.test.ts",
	"docs/rate-limits.md",
	"src/server/router.ts",
];

function call(callId: string, name: string, input: unknown, text: string): ChatPart[] {
	return [{ kind: "toolCall", callId, name, input }, { kind: "toolResult", callId, text }];
}

function tool(name: string, input: Record<string, unknown>): ChatSubagentStep {
	return { kind: "tool", name, summary: JSON.stringify(input) };
}

interface DemoSubagent {
	callId: string;
	description: string;
	prompt: string;
	modelId: string;
	modelName: string;
	durationMs: number;
	steps: ChatSubagentStep[];
	report: string;
}

const SUBAGENTS: DemoSubagent[] = [
	{
		callId: "sub-tests",
		description: "Write the limiter tests",
		prompt: "Cover the token bucket in `test/rate-limit.test.ts`: a burst, a refill and separate keys.",
		modelId: FLASH,
		modelName: "DeepSeek V4.1 Flash (OpenCode)",
		durationMs: 96_000,
		steps: [
			tool("read_file", { filePath: "src/middleware/rate-limit.ts" }),
			tool("file_search", { query: "test/*.test.ts" }),
			tool("read_file", { filePath: "test/auth.test.ts" }),
			tool("create_file", { filePath: "test/rate-limit.test.ts" }),
			tool("run_in_terminal", { command: "npm test -- rate-limit" }),
		],
		report: "Added 9 tests in `test/rate-limit.test.ts`: burst, refill, separate keys and the `Retry-After` header. All pass.",
	},
	{
		callId: "sub-docs",
		description: "Document the limits",
		prompt: "Describe the limits and the 429 answer in `docs/rate-limits.md`.",
		modelId: LUNA,
		modelName: "GPT-6-Luna (Codex)",
		durationMs: 41_000,
		steps: [
			tool("read_file", { filePath: "docs/api.md" }),
			tool("create_file", { filePath: "docs/rate-limits.md" }),
			tool("replace_string_in_file", { filePath: "docs/api.md" }),
		],
		report: "Wrote `docs/rate-limits.md` with the limit of each route group and a 429 example, and linked it from the API guide.",
	},
	{
		callId: "sub-clients",
		description: "Check the API clients for retries",
		prompt: "Find every internal client of the public API and report whether it handles a 429 answer.",
		modelId: FLASH,
		modelName: "DeepSeek V4.1 Flash (OpenCode)",
		durationMs: 73_000,
		steps: [
			tool("grep_search", { query: "fetchApi(", includePattern: "src/**/*.ts" }),
			tool("read_file", { filePath: "src/clients/search.ts" }),
			tool("read_file", { filePath: "src/clients/export.ts" }),
			tool("read_file", { filePath: "src/clients/billing.ts" }),
		],
		report: "Three clients call the API. `billing.ts` and `search.ts` already retry after a 429; `export.ts` does not.",
	},
];

function subagentCall(agent: DemoSubagent): ChatPart {
	return { kind: "toolCall", callId: agent.callId, name: "subagent", input: { description: agent.description, prompt: agent.prompt, model: agent.modelName } };
}

function subagentRun(agent: DemoSubagent, now: number, running: boolean): ChatSubagentRun {
	return {
		callId: agent.callId,
		description: agent.description,
		modelId: agent.modelId,
		modelName: agent.modelName,
		status: running ? "running" : "done",
		steps: agent.steps,
		startedAt: now - agent.durationMs,
		...(running ? {} : { durationMs: agent.durationMs }),
	};
}

function todoCall(done: number): ChatPart[] {
	const titles = ["Map the routes and middleware", "Write the token bucket", "Hand tests and docs to subagents", "Wire the limiter into the router", "Run the tests"];
	const todoList = titles.map((title, index) => ({ id: index + 1, title, status: index < done ? "completed" : index === done ? "in-progress" : "not-started" }));
	return call("todo", "manage_todo_list", { todoList }, "Updated the todo list.");
}

export function createHarnessDemo(scene: string | null): HarnessDemo | undefined {
	if (scene !== "running" && scene !== "done") {
		return undefined;
	}
	const running = scene === "running";
	const now = Date.now();
	const live = running ? SUBAGENTS.at(-1) : undefined;
	const startedAt = now - (running ? 3 * MINUTE + 12_000 : 6 * MINUTE);
	const parts: ChatPart[] = [
		{ kind: "thinking", text: "The limiter belongs before the route groups, and the health check must stay outside of it." },
		...call("read-router", "read_file", { filePath: "src/server/router.ts" }, "File: src/server/router.ts (lines 1-88 of 88)"),
		...call("search", "grep_search", { query: "use(", includePattern: "src/server/**" }, "src/server/router.ts:21: router.use(auth)"),
		...call("read-auth", "read_file", { filePath: "src/middleware/auth.ts" }, "File: src/middleware/auth.ts (lines 1-54 of 54)"),
		...call("create", "create_file", { filePath: "src/middleware/rate-limit.ts" }, "Created src/middleware/rate-limit.ts (74 lines)."),
		...todoCall(running ? 3 : 5),
		{ kind: "text", text: "`router.ts` runs every route through one middleware stack, so one limiter in front of it is enough. The limiter is written; the tests, the docs and the client check go to cheaper models." },
		...SUBAGENTS.flatMap((agent): ChatPart[] => agent === live
			? [subagentCall(agent)]
			: [subagentCall(agent), { kind: "subagent", ...subagentRun(agent, now, false) }, { kind: "toolResult", callId: agent.callId, text: agent.report }]),
		...call("wire", "replace_string_in_file", { filePath: "src/server/router.ts" }, "Edited src/server/router.ts: replaced 1 occurrence."),
	];
	if (running) {
		parts.push({ kind: "toolCall", callId: "checks", name: "run_in_terminal", input: { command: "npm test" } });
	} else {
		parts.push(
			...call("checks", "run_in_terminal", { command: "npm test" }, "148 passing"),
			{ kind: "text", text: "The public API is rate limited, and `/health` stays open. All 148 tests pass.\n\n| Routes | Limit | Key |\n| --- | ---: | --- |\n| `/v1/search` | 60 per minute | API key |\n| `/v1/export` | 10 per minute | API key |\n| everything else | 300 per minute | client address |\n\nOne thing to decide: `src/clients/export.ts` does not retry after a 429. Should I add that?" },
		);
	}
	const promptTokens = 118_000;
	const answer: ChatMessage = {
		id: "demo-answer",
		role: "assistant",
		turn: 1,
		createdAt: startedAt,
		modelId: OPUS,
		parts,
		usage: { promptTokens, completionTokens: 2_400, totalTokens: promptTokens + 2_400, cachedTokens: 113_000 },
		usageTotals: { requests: 6, promptTokens: 540_000, cachedTokens: 513_000, completionTokens: 9_800, cacheReported: 6 },
	};
	return {
		title: "Rate limit the public API",
		models: MODELS,
		selectedModelId: OPUS,
		selectedThinking: "high",
		favoriteModels: ["codex::gpt-6.2-sol", TERRA, OPUS, "claude::sonnet-5-6", FLASH, "nodividin::qwen4-35b", "local::qwen3.8-27b"],
		tools: TOOLS,
		quota: [
			{ provider: "Codex", plan: "plus", windows: [{ label: "5h", percent: 18, resetsAt: now + 3 * HOUR + 40 * MINUTE }, { label: "Week", percent: 46, resetsAt: now + 4 * DAY }] },
			{ provider: "Claude", plan: "max", windows: [{ label: "5h", percent: 34, resetsAt: now + 2 * HOUR + 15 * MINUTE }, { label: "Week", percent: 27, resetsAt: now + 5 * DAY + 6 * HOUR }] },
			{ provider: "DeepSeek", windows: [], balance: "12.30 USD" },
		],
		contextSettings: {
			shared: 475_000, sharedMin: 131_072, sharedMax: 1_048_576, followCodex: true, codexModel: "gpt-6.2-sol", codexWindow: 475_000,
			switchTokens: 250_000, switchMin: 32_768, switchMax: 1_048_576, compactionModel: "",
			cleaningTarget: 60, cleaningTargetMin: 20, cleaningTargetMax: 80, cleaningBudget: 1_048_576,
		},
		messages: [
			{
				id: "demo-question",
				role: "user",
				turn: 1,
				createdAt: startedAt,
				parts: [{ kind: "text", text: "Add rate limiting to the public API, but keep the health check open. The routes are in @src/server/router.ts" }],
				attachments: [{ id: "demo-file", kind: "file", path: "src/server/router.ts", uri: "file:///src/server/router.ts", languageId: "typescript" }],
			},
			answer,
		],
		changes: {
			files: [
				{ id: "change-limit", path: "src/middleware/rate-limit.ts", status: "added", additions: 74 },
				{ id: "change-router", path: "src/server/router.ts", status: "modified", additions: 6, deletions: 1 },
				{ id: "change-test", path: "test/rate-limit.test.ts", status: "added", additions: 112 },
				{ id: "change-docs", path: "docs/rate-limits.md", status: "added", additions: 38 },
			],
			sinceTurn: [{ turn: 1, files: 4 }],
		},
		activity: [],
		files: FILES,
		...(live ? { liveRun: { messageId: answer.id, run: subagentRun(live, now, true) } } : {}),
	};
}
