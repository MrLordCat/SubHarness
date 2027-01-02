import * as assert from "node:assert";
import * as vscode from "vscode";
import type { ChatToolExecutor } from "../chat/agent-loop";
import type { ChatMemoryContext } from "../chat/memory-context";
import type { ChatMessage, ChatSubagentRun, ChatSubagentStep } from "../chat/shared/protocol";
import { staleToolResultText } from "../chat/lm-messages";
import { cleanSubagentHistory, fitSubagentHistory, runChatSubagent, SUBAGENT_CHECK_ROUNDS, SUBAGENT_INSTRUCTIONS, type SubagentCompaction, type SubagentRunOptions } from "../chat/subagent-runner";
import { createChatToolSource } from "../chat/tool-executor";
import { ChatToolCatalog, type ToolRegistry } from "../chat/tools/catalog";
import { createCloseSubagentTool, createSubagentTool, parseSubagentInput, promptDescription, SUBAGENT_TOOL_NAME, subagentLimitMessage } from "../chat/tools/subagent-tool";
import type { ChatTool, SubagentModelOption, SubagentRequest } from "../chat/tools/types";
import { limitSignalPart } from "../providers/limit-signal";

const MODELS: SubagentModelOption[] = [
	{ id: "claude::smart", label: "Smart (Claude)", useWhen: "hard tests" },
	{ id: "deepseek::flash", label: "Flash (DeepSeek)", useWhen: "quick searches" },
];

const MODEL: vscode.LanguageModelChatInformation = {
	id: "claude::smart",
	name: "Smart (Claude)",
	family: "claude",
	version: "1",
	maxInputTokens: 100_000,
	maxOutputTokens: 4_000,
	capabilities: { toolCalling: true },
};

const NONE: vscode.CancellationToken = { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => undefined) };

const READ_TOOL: vscode.LanguageModelChatTool = {
	name: "read",
	description: "Read a file",
	inputSchema: { type: "object", properties: { path: { type: "string" } } },
};

const EMPTY_REGISTRY: ToolRegistry = {
	tools: () => [],
	invoke: async () => new vscode.LanguageModelToolResult([]),
};

class FakeMemento implements vscode.Memento {
	private readonly _values = new Map<string, unknown>();

	get<T>(key: string): T | undefined;
	get<T>(key: string, defaultValue: T): T;
	get<T>(key: string, defaultValue?: T): T | undefined {
		return this._values.has(key) ? this._values.get(key) as T : defaultValue;
	}

	update(key: string, value: unknown): Thenable<void> {
		this._values.set(key, value);
		return Promise.resolve();
	}

	keys(): readonly string[] {
		return [...this._values.keys()];
	}
}

type Round = (progress: vscode.Progress<vscode.LanguageModelResponsePart>, token: vscode.CancellationToken) => void | Promise<void>;

class FakeBackend implements Pick<vscode.LanguageModelChatProvider, "provideLanguageModelChatResponse"> {
	readonly requests: Array<{ messages: readonly vscode.LanguageModelChatRequestMessage[]; options: vscode.ProvideLanguageModelChatResponseOptions }> = [];
	private readonly _rounds: Round[];

	constructor(rounds: Round[]) {
		this._rounds = [...rounds];
	}

	async provideLanguageModelChatResponse(
		_model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
	): Promise<void> {
		this.requests.push({ messages, options });
		const round = this._rounds.shift();
		if (!round) {
			throw new Error("unexpected extra round");
		}
		await round(progress, token);
	}
}

function messageText(message: vscode.LanguageModelChatRequestMessage): string {
	return message.content
		.filter((part): part is vscode.LanguageModelTextPart => part instanceof vscode.LanguageModelTextPart)
		.map(part => part.value)
		.join("");
}

function subagentRun(backend: FakeBackend, options: {
	callId?: string;
	tools?: ChatToolExecutor;
	request?: SubagentRequest;
	history?: ChatMessage[];
	memory?: ChatMemoryContext;
	cleaningBudget?: number;
	compaction?: SubagentCompaction;
	model?: vscode.LanguageModelChatInformation;
	retryDelays?: readonly number[];
	inbox?: () => string[];
	verify?: SubagentRunOptions["verify"];
	onHistory?: (history: ChatMessage[]) => void;
	onFinish: (run: ChatSubagentRun) => void;
}): Promise<string> {
	return runChatSubagent({
		backend,
		model: options.model ?? MODEL,
		request: options.request ?? { description: "Check", prompt: "Inspect a.txt", model: MODELS[0] },
		callId: options.callId ?? "call-sub",
		conversationId: "chat-1",
		tools: options.tools ?? { tools: [READ_TOOL], invoke: async () => ({ text: "ok", isError: false }) },
		token: NONE,
		onUpdate: () => undefined,
		onFinish: options.onFinish,
		history: options.history,
		memory: options.memory,
		cleaningBudget: options.cleaningBudget,
		compaction: options.compaction,
		retryDelays: options.retryDelays,
		inbox: options.inbox,
		verify: options.verify,
		onHistory: options.onHistory,
	}).then(result => result.report);
}

suite("chat subagent", () => {
	test("continues and closes open subagents", async () => {
		assert.deepStrictEqual(parseSubagentInput({ subagentId: " id ", prompt: "fix", model: "bad", keepOpen: true }, MODELS), { subagentId: "id", prompt: "fix", description: "", keepOpen: true });
		assert.throws(() => parseSubagentInput({ subagentId: "id" }, MODELS), /prompt is required/);
		assert.strictEqual(parseSubagentInput({ prompt: "x", model: MODELS[0].id, keepOpen: true }, MODELS).keepOpen, true);
		const tool = createCloseSubagentTool({ models: () => MODELS });
		await assert.rejects(tool.invoke({ subagentId: "id" }, NONE), /Only the main agent/);
		await assert.rejects(tool.invoke({}, NONE, { closeSubagent: async () => "ok" }), /subagentId is required/);
		assert.strictEqual(await tool.invoke({ subagentId: "id" }, NONE, { closeSubagent: async id => `closed ${id}` }), "closed id");
	});

	test("preserves history across tasks and failures", async () => {
		const backend = new FakeBackend([p => p.report(new vscode.LanguageModelTextPart("answer"))]);
		let history: ChatMessage[] = [];
		await subagentRun(backend, { onFinish: () => undefined, onHistory: value => { history = value; } });
		assert.deepStrictEqual(history.map(m => m.role), ["user", "assistant"]);
		assert.deepStrictEqual(history[1].parts, [{ kind: "text", text: "answer" }]);
		const next = new FakeBackend([p => p.report(new vscode.LanguageModelTextPart("next"))]);
		await subagentRun(next, { history, onFinish: () => undefined, onHistory: value => { history = value; } });
		assert.strictEqual(history[2].turn, 2);
		assert.ok(next.requests[0].messages.length >= 4);
		await assert.rejects(subagentRun(new FakeBackend([() => { throw new Error("failed"); }]), { history, onFinish: () => undefined, onHistory: value => { history = value; } }), /failed/);
		assert.strictEqual(history.length, 6);
	});

	test("bounds open subagent context", () => {
		const old: ChatMessage = { id: "a", role: "assistant", turn: 1, createdAt: 1, parts: [{ kind: "toolResult", callId: "c", text: "x".repeat(30000) }] };
		const recent: ChatMessage = { id: "b", role: "user", turn: 2, createdAt: 1, parts: [{ kind: "text", text: "hi" }] };
		const fitted = fitSubagentHistory([old, recent, recent, recent], 10000);
		assert.ok(JSON.stringify(fitted[0]).length < JSON.stringify(old).length);
		assert.throws(() => fitSubagentHistory([recent, { ...recent, parts: [{ kind: "text", text: "x".repeat(30000) }] }], 1000), /context is nearly full/);
	});
	test("an open subagent's stale results of earlier tasks are cleaned once it is over the budget", () => {
		const task = (id: string): ChatMessage => ({ id, role: "user", turn: 1, createdAt: 1, parts: [{ kind: "text", text: `task ${id}` }] });
		const lookup: ChatMessage = { id: "a1", role: "assistant", turn: 1, createdAt: 1, parts: [
			{ kind: "toolCall", callId: "grep-1", name: "grep_search", input: { query: "x" } },
			{ kind: "toolResult", callId: "grep-1", text: "match\n".repeat(4_000) },
			{ kind: "text", text: "found" },
		] };
		const history = [task("t1"), lookup, task("t2")];
		const part = cleanSubagentHistory(history, 1_000, 100_000);
		assert.ok(part);
		assert.deepStrictEqual(part.staleResults, ["grep-1"]);
		assert.strictEqual(part.method, "none");
		assert.strictEqual(cleanSubagentHistory(history, 0, 100_000), undefined, "a budget of 0 turns cleaning off");
		assert.strictEqual(cleanSubagentHistory(history, 1_000_000, 1_000_000), undefined, "a history under the budget stays");
		assert.strictEqual(cleanSubagentHistory([task("t1"), lookup], 1_000, 100_000), undefined, "results of the current task are kept");
		assert.ok(cleanSubagentHistory(history, 1_000_000, 2_000), "half the model's context bounds a larger budget");
	});
	test("the next task of an open subagent sends the cleaned history and starts the provider session again", async () => {
		const first = new FakeBackend([
			p => p.report(new vscode.LanguageModelToolCallPart("grep-1", "read", { path: "a.txt" })),
			p => p.report(new vscode.LanguageModelTextPart("first report")),
		]);
		const big = "line of output\n".repeat(2_000);
		let history: ChatMessage[] = [];
		await subagentRun(first, {
			tools: { tools: [READ_TOOL], invoke: async () => ({ text: big, isError: false }) },
			onFinish: () => undefined, onHistory: value => { history = value; },
		});
		// Large results go stale two tasks later, so a third task finds the first one's result stale.
		const second = new FakeBackend([p => p.report(new vscode.LanguageModelTextPart("second report"))]);
		await subagentRun(second, { callId: "call-2", history, onFinish: () => undefined, onHistory: value => { history = value; } });
		const third = new FakeBackend([p => p.report(new vscode.LanguageModelTextPart("third report"))]);
		let finished: ChatSubagentRun | undefined;
		await subagentRun(third, { callId: "call-3", history, cleaningBudget: 1_000, onFinish: run => { finished = run; }, onHistory: value => { history = value; } });
		const sent = third.requests[0];
		const results = sent.messages.flatMap(message => message.content)
			.filter((content): content is vscode.LanguageModelToolResultPart => content instanceof vscode.LanguageModelToolResultPart);
		assert.strictEqual(results.length, 1);
		assert.strictEqual((results[0].content[0] as vscode.LanguageModelTextPart).value, staleToolResultText(big));
		assert.strictEqual(sent.options.modelOptions?._aabHistoryReset, true, "the provider replays the cleaned history into a new session");
		assert.strictEqual(history.at(-1)?.parts[0].kind, "compaction", "the cleaning part stays with the task's answer");
		const stored = history.flatMap(message => message.parts).find(part => part.kind === "toolResult");
		assert.ok(stored?.kind === "toolResult" && stored.text === big, "the history keeps the full result");
		assert.ok(finished?.steps.some(step => step.kind === "notice" && step.level === "info" && step.text.startsWith("Earlier tasks cleaned: 1 stale tool result replaced with a stub")));
	});
	test("parseSubagentInput matches the model by label, id or label case and derives a description", () => {
		const byLabel = parseSubagentInput({ description: "  Check files  ", prompt: "Inspect a.txt", model: "Smart (Claude)" }, MODELS);
		assert.strictEqual(byLabel.model!.id, "claude::smart");
		assert.strictEqual(byLabel.description, "Check files");
		assert.strictEqual(byLabel.prompt, "Inspect a.txt");

		const byId = parseSubagentInput({ prompt: "x", model: "deepseek::flash" }, MODELS);
		assert.strictEqual(byId.model!.label, "Flash (DeepSeek)");

		const byCase = parseSubagentInput({ prompt: "x", model: "smart (claude)" }, MODELS);
		assert.strictEqual(byCase.model!.id, "claude::smart");

		const fallback = parseSubagentInput({ prompt: "First line\nsecond line", model: "Smart (Claude)" }, MODELS);
		assert.strictEqual(fallback.description, "First line");
	});

	test("a derived description takes the first non-empty line and cuts long prompts at a word boundary", () => {
		assert.strictEqual(promptDescription("\n  \t\n  First   line\twith  spaces\nSecond line"), "First line with spaces");
		assert.strictEqual(promptDescription("Short line"), "Short line");

		const longWords = promptDescription("word ".repeat(20));
		assert.strictEqual(longWords, Array(11).fill("word").join(" ") + "…");
		assert.ok(longWords.length <= 60);

		const hardCut = promptDescription("a " + "x".repeat(100));
		assert.strictEqual(hardCut, "a " + "x".repeat(57) + "…");
		assert.strictEqual(hardCut.length, 60);

		const surrogate = promptDescription("a".repeat(58) + "😀" + "b".repeat(10));
		assert.strictEqual(surrogate, "a".repeat(58) + "…");

		const derived = parseSubagentInput({ prompt: "word ".repeat(20), model: "Smart (Claude)" }, MODELS);
		assert.strictEqual(derived.description, longWords);
		const remote = parseSubagentInput({ prompt: "word ".repeat(20), project: "Other" }, MODELS);
		assert.strictEqual(remote.description, longWords);
	});

	test("parseSubagentInput accepts a model name without the provider suffix or punctuation", () => {
		const models: SubagentModelOption[] = [
			{ id: "deepseek::deepseek-flash", label: "deepseek-flash (DeepSeek)", useWhen: "cheap" },
			{ id: "deepseek::deepseek-pro", label: "deepseek-pro (DeepSeek)", useWhen: "reasoning" },
		];
		for (const wanted of ["deepseek-flash", "DeepSeek Flash", "deepseek_flash (DeepSeek) (llamacpp)"]) {
			assert.strictEqual(parseSubagentInput({ prompt: "x", model: wanted }, models).model!.id, "deepseek::deepseek-flash", wanted);
		}
		const twins: SubagentModelOption[] = [
			{ id: "codex::gpt-5.6-terra", label: "GPT-5.6 Terra (Codex)", useWhen: "a" },
			{ id: "codex-work::gpt-5.6-terra", label: "GPT-5.6 Terra (Codex) · work", useWhen: "b" },
		];
		assert.throws(() => parseSubagentInput({ prompt: "x", model: "gpt 5.6 terra" }, twins), /Unknown subagent model/);
	});

	test("parseSubagentInput reports a missing prompt and lists the labels for an unknown model", () => {
		assert.throws(() => parseSubagentInput({ model: "Smart (Claude)" }, MODELS), /prompt is required/);
		assert.throws(
			() => parseSubagentInput({ prompt: "x", model: "Missing" }, MODELS),
			(error: unknown) => error instanceof Error
				&& error.message.includes('Unknown subagent model "Missing"')
				&& error.message.includes('"Smart (Claude)"')
				&& error.message.includes('"Flash (DeepSeek)"'),
		);
	});

	test("a call to a model whose limit is used up is answered with the reset instead of starting", () => {
		const now = new Date(2026, 10, 25, 14, 0).getTime();
		const limited = [{ id: "codex::gpt-6-luna", label: "GPT-6-Luna (Codex)", reason: "Codex 1: ChatGPT subscription limit reached (100%).", until: new Date(2026, 10, 25, 18, 40).getTime() }];
		assert.strictEqual(subagentLimitMessage(limited[0], MODELS, now),
			'"GPT-6-Luna (Codex)" cannot start: Codex 1: ChatGPT subscription limit reached (100%). It resets at about 18:40. No subagent was started. Choose another model: "Smart (Claude)", "Flash (DeepSeek)".');
		assert.match(subagentLimitMessage({ ...limited[0], until: new Date(2026, 10, 28, 9, 5).getTime() }, [], now), /resets at about Nov 28, 09:05\. No subagent was started\. No other subagent model is available now; do the step yourself\.$/);
		assert.ok(!subagentLimitMessage({ ...limited[0], until: now - 1 }, MODELS, now).includes("resets"), "a past reset is left out");
		for (const wanted of ["GPT-6-Luna (Codex)", "gpt-6-luna", "codex::gpt-6-luna"]) {
			assert.throws(() => parseSubagentInput({ prompt: "x", model: wanted }, MODELS, limited), /"GPT-6-Luna \(Codex\)" cannot start: .*No subagent was started/, wanted);
		}
		assert.throws(() => parseSubagentInput({ prompt: "x", model: "Missing" }, MODELS, limited), /Unknown subagent model "Missing"/);
		const tool = createSubagentTool({ models: () => MODELS, unavailable: () => limited });
		assert.ok(tool.description.endsWith('\nLimit used up now, a call returns at once with the reset time: "GPT-6-Luna (Codex)".'));
		assert.ok(!createSubagentTool({ models: () => MODELS }).description.includes("Limit used up"));
	});

	test("createSubagentTool hides itself without models and builds the schema from the labels", () => {
		const unavailable = createSubagentTool({ models: () => [] });
		assert.strictEqual(unavailable.available?.(), false);

		const duplicated: SubagentModelOption[] = [
			...MODELS,
			{ id: "claude::smart-copy", label: "Smart (Claude)", useWhen: "duplicate label" },
		];
		const tool = createSubagentTool({ models: () => duplicated });
		assert.strictEqual(tool.name, SUBAGENT_TOOL_NAME);
		assert.strictEqual(tool.group, "agents");
		assert.strictEqual(tool.available?.(), true);
		const schema = tool.inputSchema as { properties: { model: { enum?: string[]; description: string } }; required: string[] };
		// An enum would let a provider's schema check drop the whole response over a near-miss name.
		assert.strictEqual(schema.properties.model.enum, undefined);
		// Providers may keep an old copy of the schema, so it must not change with the model list.
		assert.deepStrictEqual(createSubagentTool({ models: () => MODELS.slice(0, 1) }).inputSchema, tool.inputSchema);
		assert.ok(tool.description.includes('- "Smart (Claude)": '));
		assert.ok(tool.description.includes('- "Flash (DeepSeek)": '));
		assert.deepStrictEqual(schema.required, ["prompt"]);
		assert.ok(tool.description.includes("hard tests"));
		assert.ok(tool.description.includes("quick searches"));
		assert.ok(tool.description.includes("duplicate label"));
	});

	test("createSubagentTool invokes the controller's runner with the parsed request", async () => {
		const tool = createSubagentTool({ models: () => MODELS });
		await assert.rejects(tool.invoke({ prompt: "x", model: "Smart (Claude)" }, NONE), /cannot start another subagent/);

		const requests: SubagentRequest[] = [];
		const text = await tool.invoke({ description: "Check", prompt: "Inspect a.txt", model: "Smart (Claude)" }, NONE, {
			runSubagent: async (request, token) => {
				assert.strictEqual(token, NONE);
				requests.push(request);
				return "REPORT";
			},
		});
		assert.strictEqual(text, "REPORT");
		assert.deepStrictEqual(requests.map(request => ({ description: request.description, prompt: request.prompt, id: request.model!.id })), [
			{ description: "Check", prompt: "Inspect a.txt", id: "claude::smart" },
		]);
	});

	test("the catalog leaves unavailable builtins out and labels the agents group Subagents", () => {
		const hidden: ChatTool = {
			name: "whenever",
			description: "Hidden.",
			inputSchema: { type: "object", properties: {} },
			group: "agents",
			available: () => false,
			invoke: async () => "",
		};
		const subagent = createSubagentTool({ models: () => MODELS });
		const catalog = new ChatToolCatalog({ builtins: [hidden, subagent], state: new FakeMemento(), registry: EMPTY_REGISTRY });
		assert.deepStrictEqual(catalog.enabledTools().map(tool => tool.name), [SUBAGENT_TOOL_NAME]);
		const groups = catalog.groups();
		assert.deepStrictEqual(groups.map(group => group.label), ["Subagents"]);
		assert.deepStrictEqual(groups[0].tools.map(tool => tool.name), [SUBAGENT_TOOL_NAME]);
	});

	test("createChatToolSource passes the call id and the subagent runner to the tool", async () => {
		const runSubagent = async (): Promise<string> => "report";
		const seen: Array<{ input: unknown; callId?: string; runner?: boolean }> = [];
		const tool: ChatTool = {
			name: "probe",
			description: "Probe.",
			inputSchema: { type: "object", properties: {} },
			group: "files",
			invoke: async (input, _token, context) => {
				seen.push({ input, callId: context?.callId, runner: context?.runSubagent === runSubagent });
				return "ok";
			},
		};
		const source = createChatToolSource({ enabledTools: () => [tool], groups: () => [], setEnabled: async () => undefined });
		const result = await source.invoke("probe", { path: "a.txt" }, NONE, { callId: "call-7", approve: async () => true, runSubagent });
		assert.deepStrictEqual(result, { text: "ok", isError: false });
		assert.deepStrictEqual(seen, [{ input: { path: "a.txt" }, callId: "call-7", runner: true }]);
	});

	test("runs a nested turn and finishes with the text after the last tool call", async () => {
		const backend = new FakeBackend([
			progress => {
				progress.report(new vscode.LanguageModelTextPart("Looking."));
				progress.report(new vscode.LanguageModelToolCallPart("call-read", "read", { path: "a.txt" }));
			},
			progress => progress.report(new vscode.LanguageModelTextPart("REPORT")),
		]);
		const toolCalls: string[] = [];
		const finishes: ChatSubagentRun[] = [];
		let history: ChatMessage[] = [];
		const text = await subagentRun(backend, {
			onHistory: value => { history = value; },
			tools: {
				tools: [READ_TOOL],
				invoke: async name => {
					toolCalls.push(name);
					return { text: "boom", isError: true };
				},
			},
			onFinish: run => finishes.push(run),
		});

		assert.strictEqual(text, "REPORT");
		assert.deepStrictEqual(history[1].parts.map(part => part.kind), ["text", "toolCall", "toolResult", "text"]);
		assert.deepStrictEqual(toolCalls, ["read"]);
		assert.strictEqual(backend.requests.length, 2);
		const first = backend.requests[0];
		assert.strictEqual(first.messages.length, 2);
		assert.strictEqual(first.messages[0].role as number, 3);
		assert.ok(messageText(first.messages[0]).includes(SUBAGENT_INSTRUCTIONS));
		assert.strictEqual(first.messages[1].role, vscode.LanguageModelChatMessageRole.User);
		assert.strictEqual(messageText(first.messages[1]), "Inspect a.txt");
		assert.strictEqual(first.options.modelOptions?._subagentInvocationId, "chat-subagent-call-sub");
		assert.strictEqual(first.options.modelOptions?._aabSkipSharedMemory, true);

		assert.strictEqual(finishes.length, 1);
		const run = finishes[0];
		assert.strictEqual(run.status, "done");
		assert.strictEqual(run.callId, "call-sub");
		assert.strictEqual(run.modelId, "claude::smart");
		assert.ok((run.durationMs ?? -1) >= 0);
		assert.deepStrictEqual(run.steps.map(step => step.kind === "tool"
			? `tool:${step.name}:${step.summary}:${step.isError ? "error" : "ok"}`
			: `${step.kind}:${step.text}`), [
			"text:Looking.",
			'tool:read:{"path":"a.txt"}:error',
			"text:REPORT",
		]);
	});

	test("puts memory into the task once and keeps the task text the same every round", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-read", "read", { path: "a.txt" })),
			progress => progress.report(new vscode.LanguageModelTextPart("REPORT")),
		]);
		let history: ChatMessage[] = [];
		const block = "<memory>\n- [m1] Fact\n</memory>";
		await subagentRun(backend, {
			memory: { text: block, revisions: [{ id: "m1", revision: "r1" }] },
			onHistory: value => { history = value; },
			onFinish: () => undefined,
		});

		assert.strictEqual(backend.requests.length, 2);
		const taskText = messageText(backend.requests[0].messages[1]);
		assert.strictEqual(taskText, `${block}\n<userRequest>\nInspect a.txt\n</userRequest>`);
		assert.strictEqual(messageText(backend.requests[1].messages[1]), taskText, "a tool round must not change the task, or the cache breaks right after it");
		assert.ok(backend.requests.every(request => request.options.modelOptions?._aabSkipSharedMemory === true));
		assert.strictEqual(history[0].memoryContext, block);
		assert.deepStrictEqual(history[0].memoryRevisions, [{ id: "m1", revision: "r1" }]);
	});

	test("tool steps keep the formatted input and the start of the output", async () => {
		const longPath = "p".repeat(5_000);
		const output = "y".repeat(2_500);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-one", "read", { path: "a.txt" })),
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-two", "read", { path: longPath })),
			progress => progress.report(new vscode.LanguageModelTextPart("REPORT")),
		]);
		const finishes: ChatSubagentRun[] = [];
		await subagentRun(backend, {
			tools: { tools: [READ_TOOL], invoke: async () => ({ text: output, isError: false }) },
			onFinish: run => finishes.push(run),
		});

		const steps = finishes[0].steps.filter((step): step is Extract<ChatSubagentStep, { kind: "tool" }> => step.kind === "tool");
		assert.strictEqual(steps.length, 2);
		assert.strictEqual(steps[0].input, JSON.stringify({ path: "a.txt" }, null, 2));
		assert.strictEqual(steps[0].output, output.slice(0, 2_000));
		assert.strictEqual(steps[0].outputChars, output.length);
		assert.strictEqual(steps[0].isError, undefined);
		assert.strictEqual(steps[1].input?.length, 4_000);
		assert.ok(steps[1].input?.startsWith("{"));
		assert.ok(steps[1].input?.endsWith("…"));
	});

	test("reports a backend failure and adds an error notice step", async () => {
		const backend = new FakeBackend([() => { throw new Error("backend is down"); }]);
		const finishes: ChatSubagentRun[] = [];
		await assert.rejects(
			subagentRun(backend, { onFinish: run => finishes.push(run) }),
			(error: unknown) => error instanceof Error && error.message === "backend is down",
		);

		assert.strictEqual(finishes.length, 1);
		assert.strictEqual(finishes[0].status, "failed");
		assert.ok(finishes[0].steps.some(step => step.kind === "notice" && step.level === "error" && step.text === "backend is down"));
	});

	test("a cancelled run stops without an error notice", async () => {
		const backend = new FakeBackend([() => { throw new vscode.CancellationError(); }]);
		const finishes: ChatSubagentRun[] = [];
		await assert.rejects(subagentRun(backend, { onFinish: run => finishes.push(run) }), vscode.CancellationError);

		assert.strictEqual(finishes.length, 1);
		assert.strictEqual(finishes[0].status, "stopped");
		assert.deepStrictEqual(finishes[0].steps, []);
	});

	test("a round with only a limit notice fails with the notice text", async () => {
		const backend = new FakeBackend([
			progress => {
				progress.report(limitSignalPart({ kind: "limit", provider: "Codex", text: "Codex limit reached.", window: "5-hour" }));
				progress.report(new vscode.LanguageModelTextPart("Codex limit reached."));
			},
		]);
		const finishes: ChatSubagentRun[] = [];
		await assert.rejects(
			subagentRun(backend, { onFinish: run => finishes.push(run) }),
			(error: unknown) => error instanceof Error && error.message === "The subagent did not finish: Codex limit reached.",
		);

		assert.strictEqual(finishes.length, 1);
		assert.strictEqual(finishes[0].status, "failed");
		assert.ok(finishes[0].steps.some(step => step.kind === "notice" && step.level === "warning" && step.text === "Codex limit reached."));
	});

	test("a DeepSeek subagent asks for the deepest reasoning level, a Claude one for none", async () => {
		const deepseek: vscode.LanguageModelChatInformation = {
			...MODEL, id: "deepseek::flash", name: "Flash (DeepSeek)", family: "deepseek",
			configurationSchema: { properties: { reasoningEffort: { type: "string", enum: ["high", "max"], default: "high" } } },
		} as vscode.LanguageModelChatInformation;
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("REPORT"))]);
		await runChatSubagent({
			backend, model: deepseek, request: { description: "Check", prompt: "Inspect a.txt" }, callId: "call-deep", conversationId: "chat-1",
			tools: { tools: [], invoke: async () => ({ text: "ok", isError: false }) }, token: NONE, onUpdate: () => undefined, onFinish: () => undefined,
		});
		assert.strictEqual(backend.requests[0].options.modelOptions?.reasoningEffort, "max");

		const claude = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("REPORT"))]);
		await subagentRun(claude, { onFinish: () => undefined });
		assert.strictEqual(claude.requests[0].options.modelOptions?.reasoningEffort, undefined);
	});

	test("in-run cleaning stubs results of the running answer once it grows past half the model window", async () => {
		const toolResults = 21;
		const big = "match\n".repeat(400);
		const rounds: Round[] = [];
		for (let index = 0; index < toolResults; index++) {
			rounds.push(progress => progress.report(new vscode.LanguageModelToolCallPart(`call-${index + 1}`, "grep_search", { query: "x" })));
		}
		rounds.push(progress => progress.report(new vscode.LanguageModelTextPart("REPORT")));
		const backend = new FakeBackend(rounds);
		const finishes: ChatSubagentRun[] = [];
		let history: ChatMessage[] = [];
		const small: vscode.LanguageModelChatInformation = { ...MODEL, maxInputTokens: 4_000, maxOutputTokens: 1_000 };
		const text = await subagentRun(backend, {
			model: small,
			tools: { tools: [READ_TOOL], invoke: async () => ({ text: big, isError: false }) },
			onHistory: value => { history = value; },
			onFinish: run => finishes.push(run),
		});
		assert.strictEqual(text, "REPORT");
		assert.strictEqual(backend.requests.length, toolResults + 1);
		const toolResultsOf = (messages: readonly vscode.LanguageModelChatRequestMessage[]): Map<string, string> => {
			const found = new Map<string, string>();
			for (const message of messages) {
				for (const content of message.content) {
					if (content instanceof vscode.LanguageModelToolResultPart) {
						found.set(content.callId, (content.content[0] as vscode.LanguageModelTextPart).value);
					}
				}
			}
			return found;
		};
		assert.strictEqual(toolResultsOf(backend.requests[toolResults - 1].messages).get("call-1"), big, "no cleaning before enough results followed");
		const cleanedResults = toolResultsOf(backend.requests[toolResults].messages);
		assert.strictEqual(cleanedResults.get("call-1"), staleToolResultText(big), "the oldest result reaches the model as its stub");
		assert.strictEqual(cleanedResults.get("call-2"), big);
		const answer = history.at(-1);
		assert.ok(answer);
		const compaction = answer.parts.find(part => part.kind === "compaction");
		assert.ok(compaction?.kind === "compaction");
		assert.deepStrictEqual(compaction.staleResults, ["call-1"]);
		assert.strictEqual(compaction.cleaning?.staleResults, 1);
		const stored = answer.parts.find(part => part.kind === "toolResult" && part.callId === "call-1");
		assert.ok(stored?.kind === "toolResult");
		assert.strictEqual(stored.text, big, "the history keeps the full result");
		const notice = finishes[0].steps.find(step => step.kind === "notice" && step.text.startsWith("Context cleaned during the run:"));
		assert.ok(notice?.kind === "notice");
		assert.strictEqual(notice.level, "info");
		assert.match(notice.text, /^Context cleaned during the run: 1 older tool result replaced with stubs; about [\d,]+ → [\d,]+ tokens\.$/);
	});

	test("in-run cleaning stays off while the running answer fits the model budget", async () => {
		const toolResults = 21;
		const big = "match\n".repeat(250);
		const rounds: Round[] = [];
		for (let index = 0; index < toolResults; index++) {
			rounds.push(progress => progress.report(new vscode.LanguageModelToolCallPart(`call-${index + 1}`, "grep_search", { query: "x" })));
		}
		rounds.push(progress => progress.report(new vscode.LanguageModelTextPart("REPORT")));
		const backend = new FakeBackend(rounds);
		const finishes: ChatSubagentRun[] = [];
		let history: ChatMessage[] = [];
		const text = await subagentRun(backend, {
			tools: { tools: [READ_TOOL], invoke: async () => ({ text: big, isError: false }) },
			onHistory: value => { history = value; },
			onFinish: run => finishes.push(run),
		});
		assert.strictEqual(text, "REPORT");
		assert.strictEqual(backend.requests.length, toolResults + 1);
		for (const request of backend.requests) {
			assert.ok(!JSON.stringify(request.messages).includes(staleToolResultText(big)), "no result is stubbed under the budget");
		}
		assert.ok(!history.at(-1)?.parts.some(part => part.kind === "compaction"));
		assert.ok(!finishes[0].steps.some(step => step.kind === "notice" && step.text.startsWith("Context cleaned during the run:")));
	});

	suite("summary of the earlier work", () => {
		const WINDOW: vscode.LanguageModelChatInformation = { ...MODEL, maxInputTokens: 40_000, maxOutputTokens: 4_000 };
		/** About 3,500 estimated tokens each; below the size at which a result goes stale by its length. */
		const RESULT = "0123456789abcdef".repeat(440);
		const reads = (count: number, from = 1): Round[] => Array.from({ length: count }, (_, index) =>
			progress => progress.report(new vscode.LanguageModelToolCallPart(`call-${from + index}`, "read", { path: `f${from + index}.txt` })));
		const report = (text: string): Round => progress => progress.report(new vscode.LanguageModelTextPart(text));
		const tools: ChatToolExecutor = { tools: [READ_TOOL], invoke: async () => ({ text: RESULT, isError: false }) };
		const callsIn = (messages: readonly vscode.LanguageModelChatRequestMessage[]): string[] => messages.flatMap(message => message.content)
			.filter((part): part is vscode.LanguageModelToolCallPart => part instanceof vscode.LanguageModelToolCallPart).map(part => part.callId);
		const resultsIn = (messages: readonly vscode.LanguageModelChatRequestMessage[]): string[] => messages.flatMap(message => message.content)
			.filter((part): part is vscode.LanguageModelToolResultPart => part instanceof vscode.LanguageModelToolResultPart).map(part => part.callId);

		test("a long run summarizes its first rounds and goes on with the newest ones", async () => {
			const backend = new FakeBackend([...reads(20), report("REPORT")]);
			const compacted: boolean[] = [];
			let written = 0;
			let sawOriginalResult = false;
			let history: ChatMessage[] = [];
			let finished: ChatSubagentRun | undefined;
			const text = await subagentRun(backend, {
				model: WINDOW, tools,
				compaction: {
					summarize: async () => { written++; return { summary: "SUMMARY-OF-THE-START", method: "model", summaryModel: "Fake" }; },
					workState: async (messages, part) => {
						sawOriginalResult = messages.some(message => message.parts.some(item => item.kind === "toolResult" && item.text === RESULT));
						assert.ok(part.keepFromMessageId);
						return "FACT-FROM-ORIGINAL";
					},
					onCompacted: (_part, info) => compacted.push(info.duringRun),
				},
				onHistory: value => { history = value; },
				onFinish: run => { finished = run; },
			});
			assert.strictEqual(text, "REPORT");
			assert.strictEqual(written, 1, "one summary, not one per round");
			assert.deepStrictEqual(compacted, [true]);
			const resets = backend.requests.map((request, index) => request.options.modelOptions?._aabHistoryReset === true ? index : -1).filter(index => index >= 0);
			assert.strictEqual(resets.length, 1, "the native session starts again once");
			const after = backend.requests[resets[0]].messages;
			assert.ok(after.some(message => messageText(message).includes("SUMMARY-OF-THE-START")));
			assert.ok(sawOriginalResult && after.some(message => messageText(message).includes("FACT-FROM-ORIGINAL")));
			assert.ok(after.some(message => messageText(message).includes("Inspect a.txt")), "the task itself stays");
			assert.ok(!callsIn(after).includes("call-1") && callsIn(after).includes(`call-${resets[0]}`), "the newest rounds stay verbatim");
			assert.deepStrictEqual(callsIn(after), resultsIn(after), "every kept call keeps its result");
			assert.strictEqual(resultsIn(backend.requests.at(-1)!.messages).at(-1), "call-20");
			assert.strictEqual(history.flatMap(message => message.parts).filter(part => part.kind === "toolResult").length, 20, "the history keeps everything");
			assert.ok(finished?.steps.some(step => step.kind === "notice" && step.text.startsWith("Earlier work summarized; about")));
		});

		test("the next task of a full open subagent starts from a summary instead of being turned away", async () => {
			let history: ChatMessage[] = [];
			await subagentRun(new FakeBackend([...reads(19), report("first")]), { model: WINDOW, tools, onFinish: () => undefined, onHistory: value => { history = value; } });
			const next = new FakeBackend([report("second")]);
			const text = await subagentRun(next, {
				callId: "call-next", model: WINDOW, tools, history, request: { description: "Next", prompt: "Now fix b.txt", model: MODELS[0] },
				compaction: { summarize: async () => ({ summary: "SUMMARY-OF-TASK-ONE", method: "model", summaryModel: "Fake" }) },
				onFinish: () => undefined, onHistory: value => { history = value; },
			});
			assert.strictEqual(text, "second");
			const sent = next.requests[0].messages;
			assert.ok(sent.some(message => messageText(message).includes("SUMMARY-OF-TASK-ONE")));
			assert.ok(messageText(sent.at(-1)!).includes("Now fix b.txt"));
			assert.ok(!callsIn(sent).includes("call-1"));
			assert.strictEqual(next.requests[0].options.modelOptions?._aabHistoryReset, true);
		});

		test("a failing summary is not tried again before every round", async () => {
			const backend = new FakeBackend([...reads(20), report("REPORT")]);
			let tried = 0;
			let finished: ChatSubagentRun | undefined;
			const text = await subagentRun(backend, {
				model: WINDOW, tools, onFinish: run => { finished = run; },
				compaction: { summarize: async () => { tried++; throw new Error("no writer"); } },
			});
			assert.strictEqual(text, "REPORT");
			assert.ok(tried >= 1 && tried <= 2, `${tried} attempts`);
			assert.ok(finished?.steps.some(step => step.kind === "notice" && step.level === "warning" && step.text.includes("no writer")));
		});

		test("the window is measured in the provider's tokens, not in the higher estimate", () => {
			const history: ChatMessage[] = [
				{ id: "t1", role: "user", turn: 1, createdAt: 1, parts: [{ kind: "text", text: "x".repeat(18_000) }] },
				{ id: "t2", role: "user", turn: 2, createdAt: 1, parts: [{ kind: "text", text: "next" }] },
			];
			assert.throws(() => fitSubagentHistory(history, 10_000), /context is nearly full/);
			assert.strictEqual(fitSubagentHistory(history, 10_000, undefined, 0.5), history);
		});
	});

	test("a dropped connection is retried and the failed attempt's partial text is discarded", async () => {
		const backend = new FakeBackend([
			progress => {
				progress.report(new vscode.LanguageModelTextPart("partial answer "));
				throw new TypeError("terminated");
			},
			progress => progress.report(new vscode.LanguageModelTextPart("REPORT")),
		]);
		let history: ChatMessage[] = [];
		const finishes: ChatSubagentRun[] = [];
		const text = await subagentRun(backend, {
			retryDelays: [20],
			onHistory: value => { history = value; },
			onFinish: run => finishes.push(run),
		});
		assert.strictEqual(text, "REPORT");
		assert.strictEqual(backend.requests.length, 2);
		assert.ok(!JSON.stringify(backend.requests[1].messages).includes("partial answer"), "the retried request replays the round from its start");
		assert.deepStrictEqual(history.at(-1)?.parts, [{ kind: "text", text: "REPORT" }]);
		const notice = finishes[0].steps.find(step => step.kind === "notice");
		assert.ok(notice?.kind === "notice");
		assert.strictEqual(notice.level, "warning");
		assert.strictEqual(notice.text, "Connection lost (terminated); retrying in 20 ms (attempt 1 of 3).");
	});

	test("failed checks go back to the subagent twice at most, and the report keeps its content", async () => {
		const say = (text: string): Round => progress => progress.report(new vscode.LanguageModelTextPart(text));
		const repaired = new FakeBackend([say("Added query() to store.ts and exported its types."), say("Fixed the import.")]);
		const attempts: number[] = [];
		let finished: ChatSubagentRun | undefined;
		const report = await subagentRun(repaired, {
			verify: async (attempt, onStart) => {
				attempts.push(attempt);
				onStart("Checking the changes: compile…");
				return attempt === 0 ? { summary: "compile FAILED (exit 2)", feedback: "compile failed: TS1" } : { summary: "compile PASSED" };
			},
			onFinish: run => { finished = run; },
		});
		assert.deepStrictEqual(attempts, [0, 1]);
		assert.ok(repaired.requests[1].messages.some(message => messageText(message).includes("compile failed: TS1") && !messageText(message).includes("Message from the agent")));
		assert.strictEqual(report, "Fixed the import.\n\nIts report before the checks:\nAdded query() to store.ts and exported its types.\n\nChecks run by the host after its last edit: compile PASSED.");
		assert.deepStrictEqual(finished?.steps.flatMap(step => step.kind === "notice" ? [`${step.level}: ${step.text}`] : []), [
			"info: Checking the changes: compile…", "warning: Checks: compile FAILED (exit 2).", "info: Checking the changes: compile…", "info: Checks: compile PASSED.",
		]);

		const stubborn = new FakeBackend([say("One"), say("Two, longer"), say("Three, the whole report")]);
		const failed = await subagentRun(stubborn, { verify: async () => ({ summary: "lint FAILED (exit 1)", feedback: "lint failed" }), onFinish: () => undefined });
		assert.strictEqual(stubborn.requests.length, 1 + SUBAGENT_CHECK_ROUNDS);
		assert.strictEqual(failed, "Three, the whole report\n\nChecks run by the host after its last edit: lint FAILED (exit 1). It was shown the errors and did not repair them.");

		const broken = await subagentRun(new FakeBackend([say("The whole report"), () => { throw new Error("no such model"); }]), {
			verify: async () => ({ summary: "lint FAILED (exit 1)", feedback: "lint failed" }), onFinish: run => { finished = run; },
		});
		assert.strictEqual(broken, "The whole report\n\nChecks run by the host after its last edit: lint FAILED (exit 1). Its repair broke off: no such model");
		assert.strictEqual(finished?.status, "done");

		const nothing = await subagentRun(new FakeBackend([say("Only read")]), { verify: async () => undefined, onFinish: () => undefined });
		assert.strictEqual(nothing, "Only read");
	});

	test("a message that comes while the checks run is still read", async () => {
		const pending: string[] = [];
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("First")),
			progress => progress.report(new vscode.LanguageModelTextPart("Second")),
			progress => progress.report(new vscode.LanguageModelTextPart("Third")),
		]);
		const report = await subagentRun(backend, {
			inbox: () => pending.splice(0),
			verify: async attempt => {
				if (backend.requests.length < 3) { pending.push(`Also part ${backend.requests.length}`); }
				return backend.requests.length === 1 ? { summary: "compile FAILED (exit 2)", feedback: `errors ${attempt}` } : { summary: "compile PASSED" };
			},
			onFinish: () => undefined,
		});
		assert.ok(backend.requests[1].messages.some(message => messageText(message).includes("errors 0\n\nMessage from the agent that started you:\n\nAlso part 1")));
		assert.ok(backend.requests[2].messages.some(message => messageText(message).includes("Message from the agent that started you:\n\nAlso part 2")));
		assert.ok(report.startsWith("Third"));
	});

	test("files name what a task is about, in this project and in another", () => {
		assert.deepStrictEqual(parseSubagentInput({ prompt: "x", model: "Smart (Claude)", files: [" src/a.ts:10-20 "] }, MODELS).files, ["src/a.ts:10-20"]);
		assert.deepStrictEqual(parseSubagentInput({ prompt: "x", subagentId: "sa-1", files: ["a.ts"] }, MODELS).files, ["a.ts"]);
		assert.deepStrictEqual(parseSubagentInput({ prompt: "x", project: "Other", files: ["C:\\x\\a.ts:1-9", "C:\\x\\a.ts:20", "b.ts"] }, MODELS).files, ["C:\\x\\a.ts", "b.ts"], "another window gets whole files");
		assert.strictEqual(parseSubagentInput({ prompt: "x", model: "Smart (Claude)", files: [] }, MODELS).files, undefined);
		assert.throws(() => parseSubagentInput({ prompt: "x", model: "Smart (Claude)", files: "a.ts" }, MODELS), /files must be an array/);
		assert.throws(() => parseSubagentInput({ prompt: "x", model: "Smart (Claude)", files: Array(21).fill("a.ts") }, MODELS), /at most 20 files/);
		assert.throws(() => parseSubagentInput({ prompt: "x", subagentId: "remote:pk:chat-9", files: ["a.ts"] }, MODELS), /files cannot go with a follow-up/);
	});

	test("an inbox message yields after the current tool round and starts a new segment", async () => {
		const pending = ["Wrap up and report what you did"];
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-read", "read", { path: "a.txt" })),
			progress => progress.report(new vscode.LanguageModelTextPart("Final report")),
		]);
		let history: ChatMessage[] = [];
		const finishes: ChatSubagentRun[] = [];
		const text = await subagentRun(backend, {
			inbox: () => pending.splice(0),
			onHistory: value => { history = value; },
			onFinish: run => finishes.push(run),
		});
		assert.strictEqual(text, "Final report");
		assert.strictEqual(backend.requests.length, 2);
		assert.ok(backend.requests[1].messages.some(message => messageText(message).includes("Message from the agent that started you:\n\nWrap up and report what you did")));
		assert.ok(backend.requests[1].messages.some(message => message.content.some(part => part instanceof vscode.LanguageModelToolResultPart && part.callId === "call-read")), "the new segment keeps the earlier work");
		assert.deepStrictEqual(history.map(message => `${message.role}:${message.turn}`), ["user:1", "assistant:1", "user:2", "assistant:2"]);
		assert.deepStrictEqual(history[1].parts.map(part => part.kind), ["toolCall", "toolResult"]);
		assert.deepStrictEqual(history[2].parts, [{ kind: "text", text: "Message from the agent that started you:\n\nWrap up and report what you did" }]);
		assert.deepStrictEqual(history[3].parts, [{ kind: "text", text: "Final report" }]);
		const notice = finishes[0].steps.find(step => step.kind === "notice");
		assert.ok(notice?.kind === "notice");
		assert.strictEqual(notice.level, "info");
		assert.strictEqual(notice.text, "Message from the parent agent: Wrap up and report what you did");
		assert.strictEqual(finishes[0].status, "done");
		assert.strictEqual(finishes[0].totalSteps, finishes[0].steps.length);
	});

	test("a message that arrives as a no-tool turn finishes still gets its own segment", async () => {
		const pending: string[] = [];
		const backend = new FakeBackend([
			progress => {
				progress.report(new vscode.LanguageModelTextPart("First answer"));
				pending.push("One more thing\nwith a second line");
			},
			progress => progress.report(new vscode.LanguageModelTextPart("Second answer")),
		]);
		let history: ChatMessage[] = [];
		const finishes: ChatSubagentRun[] = [];
		const text = await subagentRun(backend, {
			inbox: () => pending.splice(0),
			onHistory: value => { history = value; },
			onFinish: run => finishes.push(run),
		});
		assert.strictEqual(text, "Second answer");
		assert.strictEqual(backend.requests.length, 2);
		assert.ok(backend.requests[1].messages.some(message => messageText(message).includes("Message from the agent that started you:\n\nOne more thing\nwith a second line")));
		assert.ok(backend.requests[1].messages.some(message => messageText(message).includes("First answer")));
		assert.deepStrictEqual(history.map(message => message.role), ["user", "assistant", "user", "assistant"]);
		assert.deepStrictEqual(history[1].parts, [{ kind: "text", text: "First answer" }]);
		assert.deepStrictEqual(history[3].parts, [{ kind: "text", text: "Second answer" }]);
		const notice = finishes[0].steps.find(step => step.kind === "notice");
		assert.ok(notice?.kind === "notice");
		assert.strictEqual(notice.text, "Message from the parent agent: One more thing");
	});

	test("totalSteps counts every step while steps keeps the newest 200", async () => {
		const calls = 205;
		const backend = new FakeBackend([
			progress => {
				for (let index = 0; index < calls; index += 1) {
					progress.report(new vscode.LanguageModelToolCallPart(`call-${index}`, "read", { path: `f-${index}.txt` }));
				}
			},
			progress => progress.report(new vscode.LanguageModelTextPart("REPORT")),
		]);
		const finishes: ChatSubagentRun[] = [];
		const text = await subagentRun(backend, {
			tools: { tools: [READ_TOOL], invoke: async () => ({ text: "ok", isError: false }) },
			onFinish: run => finishes.push(run),
		});
		assert.strictEqual(text, "REPORT");
		const run = finishes[0];
		assert.strictEqual(run.steps.length, 200);
		assert.strictEqual(run.totalSteps, calls + 1);
		assert.strictEqual(run.steps[0].kind, "tool");
		assert.ok(run.steps[0].kind === "tool" && run.steps[0].summary.includes(`f-${calls - 200 + 1}.txt`));
		assert.deepStrictEqual(run.steps.at(-1), { kind: "text", text: "REPORT" });
	});
});
