import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { AlwaysAllowStore } from "../chat/approvals";
import { renderAttachments, type AttachmentContent } from "../chat/attachments";
import type { ChatChangeDiffOptions, ChatChangeTrackerLike, TurnSnapshot } from "../chat/changes/change-tracker";
import { CHANGES_DIFF_TOOL_NAME, createChangesDiffTool } from "../chat/tools/changes-tools";
import { ChatController, continuationRequest, type ChatAccountSource, type ChatAttachmentsDeps, type ChatControllerDeps, type ChatPluginSource, type ChatQuotaSource, type RemoteChatViewer, type RemoteSubagentHooks, type RemoteSubagentRunner } from "../chat/chat-controller";
import { interruptedAnswerDigest } from "../chat/retry-digest";
import { createChatSummarizer, type ChatCompactionPlan } from "../chat/compaction";
import { compactionSummaryText } from "../chat/lm-messages";
import type { ChatMemoryContext, ChatMemorySource } from "../chat/memory-context";
import type { ChatMemoryStore } from "../chat/memory-store";
import { ChatSessionStore } from "../chat/session-store";
import { groupModels } from "../chat/shared/model-groups";
import {
	applyHostUpdate,
	CHAT_MEMORY_CONTENT_MAX_CHARS,
	CHAT_MEMORY_TITLE_MAX_CHARS,
	WEBVIEW_THINKING_PREVIEW_CHARS,
	WEBVIEW_TOOL_RESULT_PREVIEW_CHARS,
	type ChatAttachment,
	type ChatChangeSet,
	type ChatContextSettings,
	type ChatContextSettingsChange,
	type ChatMemoryEntry,
	type ChatMemorySaveInput,
	type ChatMessage,
	type ChatPastedFile,
	type ChatPluginChange,
	type ChatPluginInfo,
	type ChatLiveCommand,
	type ChatPluginView,
	type ChatProviderQuota,
	type ChatSignInOffer,
	type ChatToolGroup,
	type ChatToolImage,
	type HostMessage,
	type ChatImageSource,
} from "../chat/shared/protocol";
import { createChatToolSource, DENIED_TOOL_RESULT, type ChatToolSource } from "../chat/tool-executor";
import { ASK_QUESTIONS_TOOL_NAME, createAskQuestionsTool, createTodoTool, TODO_TOOL_NAME } from "../chat/tools/interaction-tools";
import { CLOSE_SUBAGENT_TOOL_NAME, createCloseSubagentTool, createSubagentTool, createWaitSubagentsTool, SUBAGENT_TOOL_NAME, WAIT_SUBAGENTS_TOOL_NAME } from "../chat/tools/subagent-tool";
import { createToolAccessTools, LIST_TOOLS_TOOL_NAME, REQUEST_TOOLS_TOOL_NAME } from "../chat/tools/tool-access-tools";
import type { ChatTool, SubagentRequest } from "../chat/tools/types";
import { promptCacheSignalPart } from "../providers/prompt-cache-signal";
import { limitSignalPart } from "../providers/limit-signal";

function withThinking(
	model: vscode.LanguageModelChatInformation,
	values: string[],
	labels: string[],
	descriptions: string[],
	defaultValue: string,
): vscode.LanguageModelChatInformation {
	return Object.assign(model, {
		configurationSchema: {
			type: "object",
			properties: {
				reasoningEffort: { type: "string", title: "Reasoning effort", enum: values, enumItemLabels: labels, enumDescriptions: descriptions, default: defaultValue },
			},
		},
	});
}

const MODELS: vscode.LanguageModelChatInformation[] = [
	withThinking(
		{ id: "codex::fast", name: "Fast (Codex)", family: "codex", version: "1", maxInputTokens: 100_000, maxOutputTokens: 4_000, capabilities: { toolCalling: true } },
		["low", "medium", "high", "xhigh"],
		["Low", "Medium", "High", "Extra high"],
		["Quick answer.", "Balanced.", "More deliberation.", "Deepest reasoning."],
		"medium",
	),
	withThinking(
		{ id: "claude::smart", name: "Smart (Claude)", family: "claude", version: "1", maxInputTokens: 200_000, maxOutputTokens: 8_000, capabilities: { toolCalling: true } },
		["low", "high"],
		["Low", "High"],
		["Quick answer.", "Deepest reasoning."],
		"low",
	),
];

const NEVER_FIRES: vscode.Event<void> = () => new vscode.Disposable(() => undefined);

/** The always-allow setting in memory; changes fire like a settings edit. */
function memoryAlwaysAllow(initial: string[] = []): AlwaysAllowStore & { keys(): string[] } {
	let keys = [...initial];
	const changes = new vscode.EventEmitter<void>();
	return {
		keys: () => [...keys],
		add: async added => { keys = [...keys, ...added.filter(key => !keys.includes(key))]; changes.fire(); },
		remove: async key => { keys = keys.filter(entry => entry !== key); changes.fire(); },
		onDidChange: changes.event,
	};
}
const ACTIVE_SESSION_KEY = "llamacpp.chat.activeSession";
const LAST_MODEL_KEY = "llamacpp.chat.lastModel";
const THINKING_KEY = "llamacpp.chat.thinking";
const DRAFTS_KEY = "llamacpp.chat.drafts";
const INTERRUPTED_TEXT = "This answer was interrupted: VS Code closed or reloaded while it was running.";

type Round = (progress: vscode.Progress<vscode.LanguageModelResponsePart>, token: vscode.CancellationToken) => void | Promise<void>;

class FakeBackend implements Pick<vscode.LanguageModelChatProvider, "provideLanguageModelChatResponse" | "provideLanguageModelChatInformation"> {
	readonly requests: Array<{ modelId: string; messages: readonly vscode.LanguageModelChatRequestMessage[]; options: vscode.ProvideLanguageModelChatResponseOptions }> = [];
	modelInfoRequests = 0;
	private readonly _rounds: Round[];
	private readonly _models: vscode.LanguageModelChatInformation[];

	constructor(rounds: Round[] = [], models: vscode.LanguageModelChatInformation[] = MODELS) {
		this._rounds = [...rounds];
		this._models = models;
	}

	provideLanguageModelChatInformation(): Promise<vscode.LanguageModelChatInformation[]> {
		this.modelInfoRequests += 1;
		return Promise.resolve(this._models);
	}

	async provideLanguageModelChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
	): Promise<void> {
		this.requests.push({ modelId: model.id, messages, options });
		const round = this._rounds.shift();
		if (!round) {
			throw new Error("unexpected extra round");
		}
		await round(progress, token);
	}
}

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

interface FakeQuota {
	source: ChatQuotaSource;
	readonly refreshes: number;
	current: ChatProviderQuota[];
	set(next: ChatProviderQuota[]): void;
	fire(): void;
	dispose(): void;
}

function fakeQuota(initial: ChatProviderQuota[]): FakeQuota {
	const emitter = new vscode.EventEmitter<void>();
	let refreshes = 0;
	const fake: FakeQuota = {
		current: initial,
		get refreshes(): number {
			return refreshes;
		},
		source: {
			snapshot: () => fake.current,
			refresh: async () => {
				refreshes += 1;
			},
			onDidChange: emitter.event,
		},
		set(next) {
			fake.current = next;
		},
		fire() {
			emitter.fire();
		},
		dispose() {
			emitter.dispose();
		},
	};
	return fake;
}

interface FakeAccounts {
	source: ChatAccountSource;
	current: ChatSignInOffer[];
	readonly signIns: string[];
	/** Runs inside signIn, e.g. to drop the offer the way a finished sign-in does. */
	onSignIn?: (provider: string) => void;
	fire(): void;
	dispose(): void;
}

function fakeAccounts(initial: ChatSignInOffer[]): FakeAccounts {
	const emitter = new vscode.EventEmitter<void>();
	const fake: FakeAccounts = {
		current: initial,
		signIns: [],
		source: {
			offers: () => fake.current,
			signIn: async provider => {
				fake.signIns.push(provider);
				fake.onSignIn?.(provider);
			},
			onDidChange: emitter.event,
		},
		fire() {
			emitter.fire();
		},
		dispose() {
			emitter.dispose();
		},
	};
	return fake;
}

const CODEX_OFFER: ChatSignInOffer = { provider: "codex", label: "Sign in to Codex", detail: "ChatGPT subscription" };
const CLAUDE_OFFER: ChatSignInOffer = { provider: "claude", label: "Sign in to Claude" };

class FakeAttachments implements ChatAttachmentsDeps {
	readonly reads: ChatAttachment[][] = [];
	readonly opened: ChatAttachment[] = [];
	readonly fromUriCalls: string[][] = [];
	picked: ChatAttachment[] = [];
	contents: AttachmentContent[] = [];
	from: ChatAttachment[] = [];

	async pick(): Promise<ChatAttachment[]> {
		return this.picked;
	}

	async fromUris(uris: readonly string[]): Promise<ChatAttachment[]> {
		this.fromUriCalls.push([...uris]);
		return this.from;
	}

	async read(attachments: readonly ChatAttachment[]): Promise<AttachmentContent[]> {
		this.reads.push([...attachments]);
		return this.contents;
	}

	async open(attachment: ChatAttachment): Promise<void> {
		this.opened.push(attachment);
	}

	readonly pastes: ChatPastedFile[][] = [];
	pasted: ChatAttachment[] = [];

	async savePasted(files: readonly ChatPastedFile[]): Promise<ChatAttachment[]> {
		this.pastes.push([...files]);
		return this.pasted;
	}
}

class FakeMemory implements ChatMemorySource {
	readonly calls: Array<{ query: string; known: Map<string, string> }> = [];
	current: ChatMemoryContext | undefined;
	enabledValue = true;

	enabled(): boolean {
		return this.enabledValue;
	}

	async context(query: string, known: ReadonlyMap<string, string>): Promise<ChatMemoryContext | undefined> {
		this.calls.push({ query, known: new Map(known) });
		return this.current;
	}
}

class FakeMemoryStore implements ChatMemoryStore {
	enabledValue = true;
	projectLabelValue: string | undefined = "Project A";
	entries: ChatMemoryEntry[] = [];
	readonly saved: ChatMemorySaveInput[] = [];
	readonly removed: string[] = [];
	fail: string | undefined;
	removeResult = true;
	private readonly emitter = new vscode.EventEmitter<void>();
	readonly onDidChange = this.emitter.event;

	enabled(): boolean {
		return this.enabledValue;
	}

	projectLabel(): string | undefined {
		return this.projectLabelValue;
	}

	list(): ChatMemoryEntry[] {
		return this.entries;
	}

	async save(input: ChatMemorySaveInput): Promise<ChatMemoryEntry> {
		if (this.fail) {
			throw new Error(this.fail);
		}
		this.saved.push(input);
		const entry: ChatMemoryEntry = {
			id: input.id ?? `mem-${this.saved.length}`,
			title: input.title,
			content: input.content,
			kind: input.kind,
			scope: input.scope,
			pinned: input.pinned,
			tags: [],
			updatedAt: Date.now(),
			expired: false,
		};
		this.entries = [...this.entries.filter(candidate => candidate.id !== entry.id), entry];
		return entry;
	}

	async remove(id: string): Promise<boolean> {
		this.removed.push(id);
		if (!this.removeResult) {
			return false;
		}
		this.entries = this.entries.filter(entry => entry.id !== id);
		return true;
	}

	fire(): void {
		this.emitter.fire();
	}

	dispose(): void {
		this.emitter.dispose();
	}
}

const ATTACHMENT: ChatAttachment = {
	id: "att-1",
	kind: "selection",
	path: "src/a.ts",
	uri: "file:///src/a.ts",
	startLine: 1,
	endLine: 2,
	text: "const a = 1;",
	languageId: "typescript",
};

const STORED_ATTACHMENT: ChatAttachment = {
	id: "att-1",
	kind: "selection",
	path: "src/a.ts",
	uri: "file:///src/a.ts",
	startLine: 1,
	endLine: 2,
	languageId: "typescript",
};

const FILE_ATTACHMENT: ChatAttachment = {
	id: "att-2",
	kind: "file",
	path: "src/b.ts",
	uri: "file:///src/b.ts",
};

class FakeWebview {
	readonly messages: HostMessage[] = [];
	private readonly _emitter = new vscode.EventEmitter<unknown>();
	readonly onDidReceiveMessage = this._emitter.event;

	postMessage(message: unknown): Thenable<boolean> {
		this.messages.push(message as HostMessage);
		return Promise.resolve(true);
	}

	receive(message: unknown): void {
		this._emitter.fire(message);
	}

	ofType<T extends HostMessage["type"]>(type: T): Array<Extract<HostMessage, { type: T }>> {
		return this.messages.filter((message): message is Extract<HostMessage, { type: T }> => message.type === type);
	}

	asWebview(): vscode.Webview {
		return this as unknown as vscode.Webview;
	}

	dispose(): void {
		this._emitter.dispose();
	}
}

interface Harness {
	controller: ChatController;
	webview: FakeWebview;
	state: FakeMemento;
	store: ChatSessionStore;
}

function fakeTools(handler: (name: string, input: unknown) => { text: string; isError: boolean; images?: ChatToolImage[] }): { executor: ChatToolSource; invocations: Array<{ name: string; input: unknown }> } {
	const invocations: Array<{ name: string; input: unknown }> = [];
	return {
		invocations,
		executor: {
			tools: [],
			invoke: async (name, input) => {
				invocations.push({ name, input });
				return handler(name, input);
			},
		},
	};
}

/** A one-tool catalog whose `guarded` tool always asks for approval; input.kinds lists the call's kinds. */
function guardedCatalog(): { source: ChatToolSource; runs: unknown[]; toggles: Array<{ names: readonly string[]; enabled: boolean }> } {
	const runs: unknown[] = [];
	const toggles: Array<{ names: readonly string[]; enabled: boolean }> = [];
	const tool: ChatTool = {
		name: "guarded",
		description: "Needs approval.",
		inputSchema: { type: "object", properties: {} },
		group: "terminal",
		needsConfirmation: input => {
			const keys = (input as { kinds?: string[] } | undefined)?.kinds;
			return {
				title: "Run a dangerous command",
				detail: "git push --force",
				reason: "Matches a rule.",
				...(keys ? { kinds: keys.map(key => ({ key, label: `Label of ${key}` })) } : {}),
			};
		},
		invoke: async input => {
			runs.push(input);
			return "ran";
		},
	};
	let enabled = true;
	const groups = (): ChatToolGroup[] => [{ id: "terminal", label: "Terminal", tools: [{ name: tool.name, description: tool.description, enabled }] }];
	const source = createChatToolSource({
		enabledTools: () => enabled ? [tool] : [],
		groups,
		setEnabled: async (names, value) => {
			toggles.push({ names, enabled: value });
			enabled = value;
		},
	});
	return { source, runs, toggles };
}

interface PlanningCatalog {
	source: ChatToolSource;
	toggles: Array<{ names: readonly string[]; enabled: boolean }>;
}

/** The planning and tool-access tools plus disabled external tools (`mcp_probe`, then `mcp_extra_1`…), which the controller wires to the chat. */
function planningCatalog(extraTools = 0): PlanningCatalog {
	const toggles: Array<{ names: readonly string[]; enabled: boolean }> = [];
	let externalEnabled = false;
	const extraNames = Array.from({ length: extraTools }, (_, index) => `mcp_extra_${index + 1}`);
	const extraEnabled = new Set<string>();
	const external: ChatTool = {
		name: "mcp_probe",
		description: "Reads a probe from an MCP server. Requires the server.",
		inputSchema: { type: "object", properties: {} },
		group: "ext:mcp",
		readOnly: true,
		invoke: async () => "probed",
	};
	const planning: ChatTool[] = [createTodoTool(), createAskQuestionsTool(), ...createToolAccessTools()];
	const groups = (): ChatToolGroup[] => [
		{
			id: "planning",
			label: "Planning and questions",
			tools: planning.map(tool => ({ name: tool.name, description: tool.description, enabled: true })),
		},
		{
			id: "ext:mcp",
			label: "MCP servers",
			note: "Run through VS Code, which may ask for confirmation in a dialog.",
			tools: [
				{ name: external.name, description: external.description, enabled: externalEnabled },
				...extraNames.map(name => ({ name, description: `Extra tool ${name}`, enabled: extraEnabled.has(name) })),
			],
		},
	];
	return {
		toggles,
		source: createChatToolSource({
			enabledTools: () => [...planning, ...(externalEnabled ? [external] : [])],
			groups,
			setEnabled: async (names, enabled) => {
				toggles.push({ names, enabled });
				if (names.includes(external.name)) {
					externalEnabled = enabled;
				}
				for (const name of names.filter(candidate => extraNames.includes(candidate))) {
					if (enabled) {
						extraEnabled.add(name);
					} else {
						extraEnabled.delete(name);
					}
				}
			},
		}),
	};
}

/** Records the controller's calls in one log shared with the tools, so the order is visible. */
class FakeTracker implements ChatChangeTrackerLike {
	set: ChatChangeSet = { files: [], sinceTurn: [] };
	constructor(readonly calls: string[]) {}
	async beginTurn(): Promise<TurnSnapshot | undefined> {
		this.calls.push("begin");
		return new Map([["root", { tree: "tree-before", ignoredLimitReached: false }]]);
	}
	async endTurn(_sessionId: string, turn: number, begin: TurnSnapshot): Promise<void> {
		this.calls.push(`end:${turn}:${begin.get("root")?.tree}`);
		this.set = { files: [{ id: "f1", path: "a.txt", status: "modified" }], sinceTurn: [{ turn, files: 1 }] };
	}
	async changeSet(): Promise<ChatChangeSet> {
		return this.set;
	}
	async keep(_sessionId: string, ids?: readonly string[]): Promise<void> {
		this.calls.push(`keep:${ids?.join(",") ?? "all"}`);
		this.set = { files: [], sinceTurn: [], notice: "Kept 1 file." };
	}
	async undo(_sessionId: string, ids?: readonly string[]): Promise<void> {
		this.calls.push(`undo:${ids?.join(",") ?? "all"}`);
		this.set = { files: [], sinceTurn: [], notice: "Undid 1 file." };
	}
	async undoSinceTurn(_sessionId: string, turn: number): Promise<void> {
		this.calls.push(`undoSince:${turn}`);
	}
	async forgetTurnsFrom(_sessionId: string, turn: number): Promise<void> {
		this.calls.push(`forget:${turn}`);
	}
	async original(): Promise<undefined> {
		return undefined;
	}
}

class FakeForgettingTracker extends FakeTracker {
	readonly forgotten: string[] = [];
	async forgetSession(sessionId: string): Promise<void> {
		this.forgotten.push(sessionId);
	}
}

/** A tracker that answers live snapshots while the turn is still running. */
class FakeLiveTracker extends FakeTracker {
	readonly liveTurns: number[] = [];
	async liveChangeSet(_sessionId: string, turn: number): Promise<ChatChangeSet> {
		this.liveTurns.push(turn);
		return { files: [{ id: "live-f1", path: "live.txt", status: "added" }], sinceTurn: [{ turn, files: 1 }] };
	}
}

class FakeRecoveringTracker extends FakeTracker {
	readonly recovered: string[] = [];
	async markOpen(_sessionId: string, turn: number): Promise<void> {
		this.calls.push(`markOpen:${turn}`);
	}
	async recoverInterrupted(sessionId: string): Promise<void> {
		this.recovered.push(sessionId);
	}
}

/** A writer and a read-only reader that log their runs into the shared call list. */
function loggingTools(calls: string[]): ChatToolSource {
	return {
		tools: [],
		invoke: async name => {
			calls.push(`tool:${name}`);
			return { text: "ok", isError: false };
		},
		isReadOnly: name => name === "reader",
	};
}

function createHarness(
	root: string,
	backend: FakeBackend,
	tools?: ChatToolSource,
	changes?: ChatChangeTrackerLike,
	extra?: Pick<ChatControllerDeps, "prompt" | "compaction" | "abandonConversation" | "quota" | "accounts" | "log" | "confirm" | "notify" | "osNotify" | "alwaysAllow" | "attachments" | "memory" | "memoryStore" | "contextSettings" | "globalState" | "saveExport" | "openImage" | "readImage" | "openFileReference" | "terminals" | "now" | "setTimer" | "maxRequests" | "remoteInitBytes" | "subagentStandIn" | "subagentBlocked" | "subagentModels" | "remote" | "remoteTasks" | "plugins" | "liveCommands" | "autoChecks">,
): Harness {
	const store = new ChatSessionStore(root);
	const state = new FakeMemento();
	const controller = new ChatController({
		backend,
		onDidChangeModels: NEVER_FIRES,
		store,
		tools: tools ?? fakeTools(() => ({ text: "", isError: false })).executor,
		state,
		changes,
		...extra,
	});
	const webview = new FakeWebview();
	controller.attach(webview.asWebview());
	return { controller, webview, state, store };
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await new Promise<void>(resolve => setTimeout(resolve, 10));
	}
}

async function waitForAsync(condition: () => Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!(await condition())) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await new Promise<void>(resolve => setTimeout(resolve, 10));
	}
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let release = (): void => undefined;
	const promise = new Promise<void>(resolve => {
		release = resolve;
	});
	return { promise, resolve: () => release() };
}

function messageText(message: vscode.LanguageModelChatRequestMessage): string {
	return message.content
		.filter((part): part is vscode.LanguageModelTextPart => part instanceof vscode.LanguageModelTextPart)
		.map(part => part.value)
		.join("");
}

function assistantText(messages: readonly ChatMessage[]): string {
	return messages
		.filter(message => message.role === "assistant")
		.flatMap(message => message.parts)
		.filter(part => part.kind === "text")
		.map(part => part.kind === "text" ? part.text : "")
		.join("");
}

suite("chat controller", () => {
	let root = "";
	let harness: Harness | undefined;

	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "chat-controller-"));
	});

	teardown(async () => {
		harness?.controller.dispose();
		harness?.webview.dispose();
		await harness?.store.flush();
		harness = undefined;
		// A cancelled turn may still write its end marker after the flush.
		await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});

	function autoClock(): { timers: Array<{ callback: () => void; ms: number; disposed: boolean }>; now: () => number; setTimer: NonNullable<ChatControllerDeps["setTimer"]>; advance: (value: number) => void } {
		let clock = 1_800_000_000_000;
		const timers: Array<{ callback: () => void; ms: number; disposed: boolean }> = [];
		return {
			timers,
			now: () => clock,
			advance: value => { clock = value; },
			setTimer: (callback, ms) => {
				const entry = { callback, ms, disposed: false };
				timers.push(entry);
				return { dispose: () => { entry.disposed = true; } };
			},
		};
	}

	function limitRound(resetAt: number): Round {
		return progress => progress.report(limitSignalPart({ kind: "limit", provider: "Codex", text: "Codex limit reached.", window: "5-hour", resetAt }));
	}

	async function startLimited(current: Harness): Promise<string> {
		current.webview.receive({ type: "send", text: "Question" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "limited turn");
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		return sessionId;
	}

	test("auto-continue stores a limit and schedules its reset", async () => {
		const clock = autoClock();
		const resetAt = clock.now() + 5 * 3_600_000;
		const current = createHarness(root, new FakeBackend([limitRound(resetAt)]), undefined, undefined, clock);
		harness = current;
		const id = await startLimited(current);
		await waitFor(() => clock.timers.length === 1, "timer");
		const answer = (await current.store.load(id)).at(-1);
		assert.deepStrictEqual((await current.store.get(id))?.autoContinue, { messageId: answer?.id, at: resetAt + 60_000, enabled: true, attempts: 0 });
		assert.strictEqual(clock.timers[0].ms, resetAt + 60_000 - clock.now());
	});

	test("auto-continue continues a background chat", async () => {
		const clock = autoClock();
		const resetAt = clock.now() + 3_600_000;
		const backend = new FakeBackend([limitRound(resetAt), progress => progress.report(new vscode.LanguageModelTextPart("Done"))]);
		const current = createHarness(root, backend, undefined, undefined, clock);
		harness = current;
		const id = await startLimited(current);
		await waitFor(() => clock.timers.length === 1, "timer");
		await current.controller.newChat();
		clock.advance(resetAt + 60_000);
		clock.timers[0].callback();
		await waitFor(() => backend.requests.length === 2, "background request");
		await waitForAsync(async () => (await current.store.load(id)).length === 4 && !(await current.store.get(id))?.autoContinue, "background continuation");
		assert.ok((await current.store.load(id)).some(message => message.role === "user" && message.continuation));
	});

	test("auto-continue can be disabled and enabled", async () => {
		const clock = autoClock();
		const backend = new FakeBackend([limitRound(clock.now() + 3_600_000)]);
		const events: string[] = [];
		const current = createHarness(root, backend, undefined, undefined, { ...clock, log: event => events.push(event) });
		harness = current;
		const id = await startLimited(current);
		await waitFor(() => clock.timers.length === 1, "timer");
		const entry = (await current.store.get(id))!.autoContinue!;
		current.webview.receive({ type: "setAutoContinue", sessionId: id, messageId: entry.messageId, enabled: false });
		await waitForAsync(async () => (await current.store.get(id))?.autoContinue?.enabled === false, "disabled");
		assert.strictEqual(clock.timers[0].disposed, true);
		clock.timers[0].callback();
		await waitFor(() => events.includes("chat.auto_continue.skipped"), "old callback");
		assert.strictEqual(backend.requests.length, 1);
		clock.advance(entry.at + 1);
		current.webview.receive({ type: "setAutoContinue", sessionId: id, messageId: entry.messageId, enabled: true });
		await waitFor(() => clock.timers.length === 2, "new timer");
		assert.deepStrictEqual((await current.store.get(id))?.autoContinue, { ...entry, enabled: true, attempts: 0, at: clock.now() + 10_000 });
		assert.strictEqual(clock.timers[1].ms, 10_000);
	});

	test("auto-continue is cleared by a normal new turn", async () => {
		const clock = autoClock();
		const current = createHarness(root, new FakeBackend([limitRound(clock.now() + 3_600_000), progress => progress.report(new vscode.LanguageModelTextPart("Done"))]), undefined, undefined, clock);
		harness = current;
		const id = await startLimited(current);
		await waitFor(() => clock.timers.length === 1, "timer");
		current.webview.receive({ type: "send", text: "Another question" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "normal turn");
		await waitForAsync(async () => !(await current.store.get(id))?.autoContinue, "cleared schedule");
		assert.strictEqual(clock.timers[0].disposed, true);
	});

	test("Continue on another subscription switches the chat to that model and continues the answer", async () => {
		const clock = autoClock();
		const models = [...MODELS, { ...MODELS[0], id: "codex::work::fast", name: "Fast (Codex 2)" }];
		const backend = new FakeBackend([
			limitRound(clock.now() + 3_600_000),
			progress => progress.report(new vscode.LanguageModelTextPart("Done on Codex 2")),
		], models);
		const current = createHarness(root, backend, undefined, undefined, clock);
		harness = current;
		const id = await startLimited(current);
		const answer = (await current.store.load(id)).at(-1)!;
		assert.strictEqual(backend.requests[0].modelId, "codex::fast");
		current.webview.receive({ type: "continueOnModel", messageId: "another-message", modelId: "codex::work::fast" });
		current.webview.receive({ type: "continueOnModel", messageId: answer.id, modelId: "codex::gone::fast" });
		current.webview.receive({ type: "continueOnModel", messageId: answer.id, modelId: "codex::work::fast" });
		await waitFor(() => backend.requests.length === 2, "continuation");
		assert.strictEqual(backend.requests[1].modelId, "codex::work::fast", "the other subscription's model continues");
		await waitForAsync(async () => (await current.store.get(id))?.modelId === "codex::work::fast", "the chat keeps that model");
		await waitForAsync(async () => (await current.store.load(id)).some(message => message.role === "user" && message.continuation), "a continuation like Retry");
		await waitForAsync(async () => !(await current.store.get(id))?.autoContinue, "the pending auto-continue is replaced");
	});

	test("auto-continue offers a weekly reset switched off; a balance signal clears it", async () => {
		const clock = autoClock();
		const resetAt = clock.now() + 3 * 24 * 3_600_000;
		const current = createHarness(root, new FakeBackend([
			limitRound(resetAt),
			progress => progress.report(limitSignalPart({ kind: "balance", provider: "Codex", text: "Balance exhausted." })),
		]), undefined, undefined, clock);
		harness = current;
		const id = await startLimited(current);
		await waitForAsync(async () => (await current.store.get(id))?.autoContinue !== undefined, "stored entry");
		const entry = (await current.store.get(id))!.autoContinue!;
		assert.deepStrictEqual(entry, { messageId: entry.messageId, at: resetAt + 60_000, enabled: false, attempts: 0 }, "days away: the box is there, unticked");
		assert.strictEqual(clock.timers.length, 0);

		current.webview.receive({ type: "setAutoContinue", sessionId: id, messageId: entry.messageId, enabled: true });
		await waitFor(() => clock.timers.length === 1, "timer after ticking the box");
		assert.strictEqual((await current.store.get(id))?.autoContinue?.at, resetAt + 60_000);

		current.webview.receive({ type: "send", text: "Again" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "balance turn");
		await waitForAsync(async () => (await current.store.get(id))?.autoContinue === undefined, "cleared by the balance turn");
		assert.strictEqual(clock.timers[0].disposed, true);
	});

	test("auto-continue stops after three limited continuations", async () => {
		const clock = autoClock();
		const resetAt = clock.now() + 3_600_000;
		const current = createHarness(root, new FakeBackend(Array.from({ length: 4 }, () => limitRound(resetAt))), undefined, undefined, clock);
		harness = current;
		const id = await startLimited(current);
		for (let i = 0; i < 3; i++) {
			await waitFor(() => clock.timers.length === i + 1, "continuation timer");
			clock.advance(resetAt + (i + 1) * 60_000);
			clock.timers[i].callback();
			await waitForAsync(async () => (await current.store.get(id))?.autoContinue?.attempts === i + 1, "continuation attempt");
		}
		const entry = (await current.store.get(id))?.autoContinue;
		assert.strictEqual(entry?.enabled, false);
		assert.strictEqual(entry?.attempts, 3);
		assert.strictEqual(clock.timers.length, 3);
	});

	test("auto-continue restores recent schedules and clears stale ones", async () => {
		const clock = autoClock();
		const store = new ChatSessionStore(root);
		const recent = await store.create("codex::fast");
		const stale = await store.create("codex::fast");
		for (const meta of [recent, stale]) {
			await store.appendMessage(meta.id, { id: "u1", role: "user", turn: 1, createdAt: 1, parts: [{ kind: "text", text: "Question" }] });
			await store.appendMessage(meta.id, { id: "a1", role: "assistant", turn: 1, createdAt: 1, parts: [{ kind: "text", text: "Answer" }] });
			await store.endMessage(meta.id, "a1");
			await store.updateMeta(meta.id, { autoContinue: { messageId: "a1", at: clock.now() - (meta.id === recent.id ? 3_600_000 : 25 * 3_600_000), enabled: true, attempts: 0 } });
		}
		await store.flush();
		const current = createHarness(root, new FakeBackend(), undefined, undefined, clock);
		harness = current;
		await waitFor(() => clock.timers.length === 1, "restored timer");
		await waitForAsync(async () => !(await current.store.get(stale.id))?.autoContinue, "stale schedule cleared");
		assert.strictEqual(clock.timers[0].ms, 10_000);
		assert.ok((await current.store.get(recent.id))?.autoContinue);
	});

	test("sends init with grouped models and a selected model when the webview is ready", async () => {
		const backend = new FakeBackend();
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");

		const init = current.webview.ofType("init")[0];
		assert.deepStrictEqual(init.models, groupModels(MODELS));
		assert.strictEqual(init.selectedModelId, "codex::fast");
		assert.strictEqual(init.selectedThinking, undefined);
		assert.deepStrictEqual(init.quota, []);
		assert.strictEqual(init.session.modelId, "codex::fast");
		assert.deepStrictEqual(init.messages, []);
		assert.deepStrictEqual(init.run, { running: false });
		assert.deepStrictEqual(init.activity, []);
		assert.deepStrictEqual(init.signIn, []);
		assert.strictEqual(backend.modelInfoRequests, 1);
		assert.strictEqual(current.state.get<string>(ACTIVE_SESSION_KEY), init.session.id);
	});

	test("streams a turn, persists it and replays the same messages from a new store", async () => {
		const tools = fakeTools(() => ({ text: "tool body", isError: false }));
		const backend = new FakeBackend([
			progress => {
				progress.report(new vscode.LanguageModelTextPart("Checking."));
				progress.report(new vscode.LanguageModelToolCallPart("call-1", "llamacpp_probe", { path: "a.txt" }));
			},
			progress => {
				progress.report(new vscode.LanguageModelTextPart("All done."));
				progress.report(new vscode.LanguageModelDataPart(new TextEncoder().encode(JSON.stringify({
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
				})), "usage"));
			},
		]);
		const current = createHarness(root, backend, tools.executor);
		harness = current;
		current.webview.receive({ type: "send", text: "Inspect the file" });
		const isRunning = (): boolean => current.webview.ofType("run").map(message => message.run.running).at(-1) === false;
		await waitFor(() => current.webview.ofType("run").length >= 2 && isRunning(), "turn end");

		const added = current.webview.ofType("messageAdded");
		assert.strictEqual(added.length, 2);
		assert.strictEqual(added[0].message.role, "user");
		assert.strictEqual(added[0].message.turn, 1);
		assert.deepStrictEqual(added[0].message.parts, [{ kind: "text", text: "Inspect the file" }]);
		assert.strictEqual(added[1].message.role, "assistant");
		assert.strictEqual(added[1].message.turn, 1);
		assert.strictEqual(added[1].message.modelId, "codex::fast");

		const parts = current.webview.ofType("partAdded");
		assert.deepStrictEqual(parts.map(message => message.part.kind), ["toolCall", "toolResult"]);
		assert.deepStrictEqual(tools.invocations, [{ name: "llamacpp_probe", input: { path: "a.txt" } }]);
		const toolResult = parts[1].part;
		if (toolResult.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.strictEqual(toolResult.text, "tool body");
		assert.strictEqual(toolResult.isError, false);

		const deltas = current.webview.ofType("textDelta");
		assert.strictEqual(deltas.map(delta => delta.text).join(""), "Checking.All done.");
		assert.deepStrictEqual(current.webview.ofType("usage").map(message => message.usage), [
			{ promptTokens: 10, completionTokens: 5, totalTokens: 15 },
		]);
		const totals = { requests: 1, promptTokens: 10, cachedTokens: 0, completionTokens: 5, cacheReported: 0, cachedPromptTokens: 0 };
		assert.deepStrictEqual(current.webview.ofType("usage").map(message => message.totals), [totals]);
		assert.deepStrictEqual(current.webview.ofType("run").map(message => message.run.running), [true, false]);

		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		if (!sessionId) {
			throw new Error("no active session");
		}
		const persisted = await new ChatSessionStore(root).load(sessionId);
		const persistedAssistant = persisted.find(message => message.role === "assistant");
		assert.deepStrictEqual(persistedAssistant?.usageTotals, totals);
		const replayed: ChatMessage[] = [];
		for (const message of current.webview.messages) {
			applyHostUpdate(replayed, message);
		}
		assert.deepStrictEqual(replayed, persisted);
	});

	test("keeps context usage apart and persists the prompt-cache counters", async () => {
		const backend = new FakeBackend([progress => {
			progress.report(new vscode.LanguageModelDataPart(new TextEncoder().encode(JSON.stringify({
				prompt_tokens: 1000,
				total_tokens: 1000,
			})), "usage"));
			progress.report(promptCacheSignalPart({ promptTokens: 900, cachedTokens: 700, cacheWriteTokens: 100, completionTokens: 50, requests: 1 }));
			progress.report(new vscode.LanguageModelTextPart("Done."));
		}]);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "send", text: "Cache check" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");

		const updates = current.webview.ofType("usage");
		assert.deepStrictEqual(updates.map(update => update.usage), [
			{ promptTokens: 1000, totalTokens: 1000 },
			{ promptTokens: 1000, totalTokens: 1000 },
		]);
		const promptCache = { promptTokens: 900, cachedTokens: 700, cacheWriteTokens: 100, completionTokens: 50, requests: 1 };
		const totals = { requests: 2, promptTokens: 1900, cachedTokens: 700, completionTokens: 50, cacheReported: 1, cachedPromptTokens: 900 };
		assert.deepStrictEqual(updates.at(-1)?.promptCache, promptCache);
		assert.deepStrictEqual(updates.at(-1)?.totals, totals);
		assert.deepStrictEqual(updates.at(-1)?.usage, { promptTokens: 1000, totalTokens: 1000 });
		const replayed: ChatMessage[] = [];
		for (const message of current.webview.messages) {
			applyHostUpdate(replayed, message);
		}
		const assistant = replayed.find(message => message.role === "assistant");
		assert.deepStrictEqual(assistant?.usage, { promptTokens: 1000, totalTokens: 1000 });
		assert.deepStrictEqual(assistant?.usageTotals, totals);
		assert.deepStrictEqual(assistant?.promptCache, promptCache);

		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		if (!sessionId) {
			throw new Error("no active session");
		}
		const persisted = (await new ChatSessionStore(root).load(sessionId)).find(message => message.role === "assistant");
		assert.deepStrictEqual(persisted?.usageTotals, totals);
		assert.deepStrictEqual(persisted?.promptCache, promptCache);
	});

	test("osNotify reports a finished turn", async () => {
		const notifications: Array<[string, string, string]> = [];
		const current = createHarness(root, new FakeBackend([() => undefined]), undefined, undefined, { osNotify: (title, body, sessionId) => notifications.push([title, body, sessionId]) });
		harness = current;
		current.webview.receive({ type: "send", text: "Finish" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const id = current.state.get<string>(ACTIVE_SESSION_KEY)!;
		// The session id lets a click on the notification open this chat.
		assert.deepStrictEqual(notifications, [[(await current.store.get(id))?.title, "The agent finished.", id]]);
	});

	test("init lists the always-allowed kinds with their names", async () => {
		const current = createHarness(root, new FakeBackend([]), undefined, undefined, { alwaysAllow: memoryAlwaysAllow(["write-outside-workspace", "command:git-restore"]) });
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		assert.deepStrictEqual(current.webview.ofType("init")[0].alwaysAllowed, [
			{ key: "write-outside-workspace", label: "Create, edit and delete files outside the workspace" },
			{ key: "command:git-restore", label: "git restore" },
		]);
	});

	test("stops a running turn with an info notice", async () => {
		const backend = new FakeBackend([
			async (progress, token) => {
				progress.report(new vscode.LanguageModelTextPart("Working"));
				await new Promise<void>(resolve => token.onCancellationRequested(() => resolve()));
				throw new vscode.CancellationError();
			},
		]);
		const notifications: string[] = [];
		const current = createHarness(root, backend, undefined, undefined, { osNotify: (_title, body) => notifications.push(body) });
		harness = current;
		current.webview.receive({ type: "send", text: "Long job" });
		await waitFor(() => backend.requests.length === 1, "run start");
		current.webview.receive({ type: "stop" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "run stop");

		const notices = current.webview.ofType("partAdded").filter(message => message.part.kind === "notice");
		assert.strictEqual(notices.length, 1);
		const notice = notices[0].part;
		if (notice.kind !== "notice") {
			throw new Error("expected a notice");
		}
		assert.strictEqual(notice.level, "info");
		assert.strictEqual(notice.text, "Stopped.");
		assert.deepStrictEqual(notifications, []);
		assert.strictEqual(current.webview.ofType("run").at(-1)?.run.running, false);
	});

	test("Stop cancels a writing tool still waiting for the initial snapshot", async () => {
		const calls: string[] = [];
		const snapshot = deferred();
		const tracker = new class extends FakeTracker {
			override async beginTurn(): Promise<TurnSnapshot | undefined> {
				calls.push("snapshot");
				await snapshot.promise;
				return super.beginTurn();
			}
		}(calls);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("write", "writer", {})),
		]);
		const current = createHarness(root, backend, loggingTools(calls), tracker);
		harness = current;
		current.webview.receive({ type: "send", text: "Edit a file" });
		try {
			await waitFor(() => calls.includes("snapshot"), "initial snapshot");
			current.webview.receive({ type: "stop" });
			await waitFor(() => current.webview.ofType("run").at(-1)?.run.stopping === true, "stop request");
		} finally {
			snapshot.resolve();
		}
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.ok(!calls.includes("tool:writer"));
		assert.strictEqual(backend.requests.length, 1);
	});

	test("a stopped turn unlocks Keep as soon as it reports Stopped", async () => {
		const calls: string[] = [];
		const finishing = deferred();
		const tracker = new class extends FakeTracker {
			override async endTurn(sessionId: string, turn: number, snapshot: TurnSnapshot): Promise<void> {
				calls.push("finishing");
				await finishing.promise;
				await super.endTurn(sessionId, turn, snapshot);
			}
		}(calls);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("write", "writer", {})),
			async (_progress, token) => {
				await new Promise<void>(resolve => token.onCancellationRequested(() => resolve()));
				throw new vscode.CancellationError();
			},
		]);
		const current = createHarness(root, backend, loggingTools(calls), tracker);
		harness = current;
		current.webview.receive({ type: "send", text: "Edit a file" });
		await waitFor(() => backend.requests.length === 2, "writing tool");
		current.webview.receive({ type: "stop" });

		const stopped = () => current.webview.ofType("partAdded").find(message => message.part.kind === "notice" && message.part.text === "Stopped.");
		try {
			await waitFor(() => calls.includes("finishing"), "final change snapshot");
			assert.deepStrictEqual(current.webview.ofType("run").at(-1)?.run, { running: true, stopping: true, detail: "Stopping…" });
			assert.strictEqual(stopped(), undefined);
		} finally {
			finishing.resolve();
		}
		await waitFor(() => stopped() !== undefined, "stop notice");
		assert.strictEqual(current.webview.ofType("run").at(-1)?.run.running, false);
		assert.deepStrictEqual(current.webview.ofType("changes").at(-1)?.changes.files.map(file => file.path), ["a.txt"]);
		current.webview.receive({ type: "keepChanges", ids: ["f1"] });
		await waitFor(() => calls.includes("keep:f1"), "keep after stop");
	});

	test("a message sent while a turn runs waits for the round and starts the next turn", async () => {
		const gate = deferred();
		const backend = new FakeBackend([
			async progress => {
				progress.report(new vscode.LanguageModelToolCallPart("call-1", "llamacpp_probe", {}));
				await gate.promise;
			},
			progress => progress.report(new vscode.LanguageModelTextPart("answer to the queued message")),
			progress => progress.report(new vscode.LanguageModelTextPart("unexpected extra answer")),
		]);
		const current = createHarness(root, backend, fakeTools(() => ({ text: "tool body", isError: false })).executor);
		harness = current;
		current.webview.receive({ type: "send", text: "first" });
		await waitFor(() => current.webview.ofType("partAdded").some(message => message.part.kind === "toolCall"), "tool call");
		current.webview.receive({ type: "send", text: "follow up" });
		await waitFor(() => current.webview.ofType("queued").some(message => message.queued.length === 1), "queued message");
		assert.deepStrictEqual(current.webview.ofType("queued").at(-1)?.queued.map(message => message.text), ["follow up"]);
		assert.strictEqual(current.webview.ofType("messageAdded").filter(message => message.message.role === "user").length, 1);
		assert.strictEqual(backend.requests.length, 1);

		gate.resolve();
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "both turns");
		assert.strictEqual(backend.requests.length, 2);
		const users = current.webview.ofType("messageAdded").map(message => message.message).filter(message => message.role === "user");
		assert.deepStrictEqual(users.map(message => message.parts), [
			[{ kind: "text", text: "first" }],
			[{ kind: "text", text: "follow up" }],
		]);
		const lastRequest = backend.requests.at(-1);
		assert.ok(lastRequest);
		assert.strictEqual(lastRequest.messages.length, 4);
		assert.strictEqual(messageText(lastRequest.messages[3]), "follow up");
	});

	test("a provider cancelling the queued turn by itself is a retryable error, not Stopped", async () => {
		const gate = deferred();
		const backend = new FakeBackend([
			async progress => {
				progress.report(new vscode.LanguageModelToolCallPart("call-1", "llamacpp_probe", {}));
				await gate.promise;
			},
			async () => { throw new vscode.CancellationError(); },
		]);
		const current = createHarness(root, backend, fakeTools(() => ({ text: "tool body", isError: false })).executor);
		harness = current;
		current.webview.receive({ type: "send", text: "first" });
		await waitFor(() => current.webview.ofType("partAdded").some(message => message.part.kind === "toolCall"), "tool call");
		current.webview.receive({ type: "send", text: "follow up" });
		await waitFor(() => current.webview.ofType("queued").some(message => message.queued.length === 1), "queued message");
		gate.resolve();
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "both turns");
		const notices = current.webview.ofType("partAdded").map(message => message.part).filter(part => part.kind === "notice");
		assert.ok(!notices.some(part => part.kind === "notice" && part.text === "Stopped."), "no Stopped notice");
		const error = notices.find(part => part.kind === "notice" && part.level === "error");
		assert.ok(error && error.kind === "notice" && error.retryable, "a retryable error notice");
	});

	test("a queued message whose delivery fails comes back to the input", async () => {
		const gate = deferred();
		const models = [...MODELS];
		const backend = new FakeBackend([async () => { await gate.promise; }], models);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "send", text: "first" });
		await waitFor(() => backend.requests.length === 1, "first request");
		current.webview.receive({ type: "send", text: "queued text" });
		await waitFor(() => current.webview.ofType("queued").some(message => message.queued.length === 1), "queued");
		models.splice(0);
		gate.resolve();
		await waitFor(() => current.webview.ofType("restoreDraft").some(message => message.text === "queued text"), "restored queue");
		await waitFor(() => current.webview.ofType("messageAdded").some(message => message.message.parts.some(part => part.kind === "notice" && part.level === "error")), "error notice");
		assert.strictEqual(backend.requests.length, 1);
	});

	test("Stop while a turn is being prepared sends nothing and returns the text", async () => {
		const gate = deferred();
		const fake = new FakeAttachments();
		let reading = false;
		fake.read = async () => { reading = true; await gate.promise; return []; };
		const backend = new FakeBackend();
		const current = createHarness(root, backend, undefined, undefined, { attachments: fake });
		harness = current;
		current.webview.receive({ type: "send", text: "Explain", attachments: [ATTACHMENT] });
		await waitFor(() => reading && current.webview.ofType("run").some(message => message.run.running), "preparing");
		current.webview.receive({ type: "stop" });
		gate.resolve();
		await waitFor(() => current.webview.ofType("run").at(-1)?.run.running === false, "preparation stopped");
		assert.strictEqual(backend.requests.length, 0);
		assert.ok(current.webview.ofType("restoreDraft").some(message => message.text === "Explain"));
		assert.ok(!current.webview.ofType("messageAdded").some(message => message.message.role === "user"));
	});

	test("deleting a chat while its turn is prepared starts no turn", async () => {
		const gate = deferred();
		const fake = new FakeAttachments();
		let reading = false;
		fake.read = async () => { reading = true; await gate.promise; return []; };
		const backend = new FakeBackend();
		const current = createHarness(root, backend, undefined, undefined, { attachments: fake });
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const id = current.webview.ofType("init")[0].session.id;
		current.webview.receive({ type: "send", text: "Explain", attachments: [ATTACHMENT] });
		await waitFor(() => reading, "preparing");
		current.webview.receive({ type: "deleteSession", sessionId: id });
		await waitFor(() => current.webview.ofType("init").length === 2, "deleted");
		gate.resolve();
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		assert.strictEqual(backend.requests.length, 0);
	});

	test("two queued messages are delivered as one user message", async () => {
		const gate = deferred();
		const backend = new FakeBackend([
			async progress => {
				progress.report(new vscode.LanguageModelToolCallPart("call-1", "llamacpp_probe", {}));
				await gate.promise;
			},
			progress => progress.report(new vscode.LanguageModelTextPart("combined answer")),
		]);
		const current = createHarness(root, backend, fakeTools(() => ({ text: "tool body", isError: false })).executor);
		harness = current;
		current.webview.receive({ type: "send", text: "first" });
		await waitFor(() => current.webview.ofType("partAdded").some(message => message.part.kind === "toolCall"), "tool call");
		current.webview.receive({ type: "send", text: "one" });
		current.webview.receive({ type: "send", text: "two" });
		await waitFor(() => current.webview.ofType("queued").some(message => message.queued.length === 2), "two queued messages");
		gate.resolve();
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "both turns");

		const users = current.webview.ofType("messageAdded").map(message => message.message).filter(message => message.role === "user");
		assert.deepStrictEqual(users.map(message => message.parts), [
			[{ kind: "text", text: "first" }],
			[{ kind: "text", text: "one\n\ntwo" }],
		]);
		const lastRequest = backend.requests.at(-1);
		assert.ok(lastRequest);
		assert.strictEqual(lastRequest.messages.length, 4);
		assert.strictEqual(messageText(lastRequest.messages[3]), "one\n\ntwo");
	});

	test("a removed queued message is not delivered", async () => {
		const gate = deferred();
		const backend = new FakeBackend([
			async progress => {
				progress.report(new vscode.LanguageModelToolCallPart("call-1", "llamacpp_probe", {}));
				await gate.promise;
			},
			progress => progress.report(new vscode.LanguageModelTextPart("done without the queued text")),
		]);
		const current = createHarness(root, backend, fakeTools(() => ({ text: "tool body", isError: false })).executor);
		harness = current;
		current.webview.receive({ type: "send", text: "first" });
		await waitFor(() => current.webview.ofType("partAdded").some(message => message.part.kind === "toolCall"), "tool call");
		current.webview.receive({ type: "send", text: "never mind" });
		await waitFor(() => current.webview.ofType("queued").some(message => message.queued.length === 1), "queued message");
		const queued = current.webview.ofType("queued").at(-1)?.queued[0];
		assert.ok(queued);
		current.webview.receive({ type: "removeQueued", id: queued.id });
		await waitFor(() => current.webview.ofType("queued").at(-1)?.queued.length === 0, "empty queue");
		gate.resolve();
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");

		assert.strictEqual(backend.requests.length, 2);
		const users = current.webview.ofType("messageAdded").map(message => message.message).filter(message => message.role === "user");
		assert.deepStrictEqual(users.map(message => message.parts), [[{ kind: "text", text: "first" }]]);
	});

	test("stop takes queued messages back into the draft and cancels the turn", async () => {
		const backend = new FakeBackend([
			async (progress, token) => {
				progress.report(new vscode.LanguageModelTextPart("Working"));
				await new Promise<void>(resolve => token.onCancellationRequested(() => resolve()));
				throw new vscode.CancellationError();
			},
		]);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "send", text: "first" });
		await waitFor(() => backend.requests.length === 1, "run start");
		current.webview.receive({ type: "send", text: "queued text", attachments: [ATTACHMENT] });
		await waitFor(() => current.webview.ofType("queued").some(message => message.queued.length === 1), "queued message");
		current.webview.receive({ type: "stop" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "run stop");

		assert.deepStrictEqual(current.webview.ofType("queued").at(-1)?.queued, []);
		const restore = current.webview.ofType("restoreDraft");
		assert.strictEqual(restore.length, 1);
		assert.strictEqual(restore[0].text, "queued text");
		assert.deepStrictEqual(restore[0].attachments, [ATTACHMENT]);
		assert.strictEqual(backend.requests.length, 1);
		const users = current.webview.ofType("messageAdded").map(message => message.message).filter(message => message.role === "user");
		assert.deepStrictEqual(users.map(message => message.parts), [[{ kind: "text", text: "first" }]]);
	});

	test("init carries the queued messages", async () => {
		const gate = deferred();
		const backend = new FakeBackend([
			async progress => {
				progress.report(new vscode.LanguageModelToolCallPart("call-1", "llamacpp_probe", {}));
				await gate.promise;
			},
			progress => progress.report(new vscode.LanguageModelTextPart("answer")),
		]);
		const current = createHarness(root, backend, fakeTools(() => ({ text: "tool body", isError: false })).executor);
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		current.webview.receive({ type: "send", text: "first" });
		await waitFor(() => current.webview.ofType("partAdded").some(message => message.part.kind === "toolCall"), "tool call");
		current.webview.receive({ type: "send", text: "queued text" });
		await waitFor(() => current.webview.ofType("queued").some(message => message.queued.length === 1), "queued message");
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		assert.deepStrictEqual(current.webview.ofType("init")[1].queued?.map(message => message.text), ["queued text"]);

		current.webview.receive({ type: "stop" });
		gate.resolve();
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "run stop");
	});

	test("a running turn keeps tool results full and the finished message gets a preview", async () => {
		const full = "x".repeat(WEBVIEW_TOOL_RESULT_PREVIEW_CHARS + 500);
		const gate = deferred();
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-big", "llamacpp_read", {})),
			async progress => {
				progress.report(new vscode.LanguageModelTextPart("Done."));
				await gate.promise;
			},
		]);
		const current = createHarness(root, backend, fakeTools(() => ({ text: full, isError: false })).executor);
		harness = current;
		current.webview.receive({ type: "send", text: "Read everything" });
		await waitFor(() => current.webview.ofType("partAdded").some(message => message.part.kind === "toolResult"), "tool result broadcast");

		const broadcast = current.webview.ofType("partAdded").find(message => message.part.kind === "toolResult");
		if (!broadcast || broadcast.part.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.strictEqual(broadcast.part.preview, undefined);
		assert.strictEqual(broadcast.part.text, full);

		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "running init");
		const runningResult = current.webview.ofType("init")[0].messages.flatMap(message => message.parts).find(part => part.kind === "toolResult");
		if (runningResult?.kind !== "toolResult") {
			throw new Error("expected a tool result in the running init");
		}
		assert.strictEqual(runningResult.preview, undefined);
		assert.strictEqual(runningResult.text, full);

		gate.resolve();
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 2, "finished init");
		const initResult = current.webview.ofType("init")[1].messages.flatMap(message => message.parts).find(part => part.kind === "toolResult");
		if (initResult?.kind !== "toolResult") {
			throw new Error("expected a tool result in init");
		}
		assert.strictEqual(initResult.preview, true);
		assert.strictEqual(initResult.text.length, WEBVIEW_TOOL_RESULT_PREVIEW_CHARS);
		assert.ok(full.startsWith(initResult.text));
		assert.strictEqual(initResult.fullLength, full.length);

		current.webview.receive({ type: "loadToolResult", messageId: broadcast.messageId, callId: "call-big" });
		await waitFor(() => current.webview.ofType("toolResultFull").length === 1, "full tool result");
		const loaded = current.webview.ofType("toolResultFull")[0];
		assert.strictEqual(loaded.messageId, broadcast.messageId);
		assert.strictEqual(loaded.callId, "call-big");
		assert.strictEqual(loaded.text, full);

		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		if (!sessionId) {
			throw new Error("no active session");
		}
		const persisted = await new ChatSessionStore(root).load(sessionId);
		const persistedResult = persisted.flatMap(message => message.parts).find(part => part.kind === "toolResult");
		if (persistedResult?.kind !== "toolResult") {
			throw new Error("expected a persisted tool result");
		}
		assert.strictEqual(persistedResult.text, full);
		assert.strictEqual(persistedResult.preview, undefined);
	});

	test("webview views of a tool result keep image labels but never the base64", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-img", "llamacpp_view", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Seen.")),
		]);
		const data = Buffer.from([1, 2, 3]).toString("base64");
		const current = createHarness(root, backend, fakeTools(() => ({
			text: "Image a.png",
			isError: false,
			images: [{ mimeType: "image/png", data, byteLength: 3, name: "a.png" }],
		})).executor);
		harness = current;
		current.webview.receive({ type: "send", text: "Look" });
		await waitFor(() => current.webview.ofType("partAdded").some(message => message.part.kind === "toolResult"), "tool result broadcast");
		const broadcast = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult");
		if (!broadcast || broadcast.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.deepStrictEqual(broadcast.images, [{ mimeType: "image/png", byteLength: 3, name: "a.png" }]);

		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "running init");
		const initResult = current.webview.ofType("init")[0].messages.flatMap(message => message.parts).find(part => part.kind === "toolResult");
		if (initResult?.kind !== "toolResult") {
			throw new Error("expected a tool result in init");
		}
		assert.deepStrictEqual(initResult.images, [{ mimeType: "image/png", byteLength: 3, name: "a.png" }]);

		await waitFor(() => backend.requests.length === 2, "second request");
		const sent = backend.requests[1].messages.flatMap(message => message.content).find(part => part instanceof vscode.LanguageModelToolResultPart);
		assert.ok(sent instanceof vscode.LanguageModelToolResultPart);
		assert.strictEqual(sent.content.length, 2);
		const image = sent.content[1];
		assert.ok(image instanceof vscode.LanguageModelDataPart);
		assert.strictEqual(image.mimeType, "image/png");
	});

	test("openToolImage opens only a matching image and survives failures", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-img", "llamacpp_view", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Seen.")),
		]);
		const data = Buffer.from([1, 2, 3]).toString("base64");
		const calls: Array<{ image: { mimeType: string; data: string; name?: string }; key: string }> = [];
		const logs: string[] = [];
		let fail = false;
		const current = createHarness(root, backend, fakeTools(() => ({ text: "Image", isError: false, images: [{ mimeType: "image/png", data, byteLength: 3, name: "a.png" }] })).executor, undefined, {
			openImage: async (image, key) => {
				calls.push({ image, key });
				if (fail) {
					throw new Error("viewer failed");
				}
			},
			log: event => { logs.push(event); },
		});
		harness = current;
		current.webview.receive({ type: "send", text: "Look" });
		await waitFor(() => current.webview.ofType("partAdded").some(item => item.part.kind === "toolResult"), "tool result");
		const result = current.webview.ofType("partAdded").find(item => item.part.kind === "toolResult");
		if (!result) {
			throw new Error("expected tool result");
		}
		const messageId = result.messageId;
		current.webview.receive({ type: "openToolImage", messageId: "unknown", callId: "call-img", index: 0 });
		current.webview.receive({ type: "openToolImage", messageId, callId: "unknown", index: 0 });
		current.webview.receive({ type: "openToolImage", messageId, callId: "call-img", index: 1 });
		current.webview.receive({ type: "openToolImage", messageId, callId: "call-img", index: 0 });
		await waitFor(() => calls.length === 1, "image opened");
		assert.deepStrictEqual(calls, [{ image: { mimeType: "image/png", data, name: "a.png" }, key: `${messageId}-call-img-0` }]);
		fail = true;
		current.webview.receive({ type: "openToolImage", messageId, callId: "call-img", index: 0 });
		await waitFor(() => logs.includes("chat.image.open_failed"), "open failure logged");
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "controller still responds");
		assert.strictEqual(calls.length, 2);
	});

	test("loadImage answers with a tool's image, a file, or the reason there is none", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-img", "llamacpp_view", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Seen.")),
		]);
		const data = Buffer.from([1, 2, 3]).toString("base64");
		const reads: Array<[string, boolean]> = [];
		const current = createHarness(root, backend, fakeTools(() => ({ text: "Image", isError: false, images: [{ mimeType: "image/png", data, byteLength: 3, name: "a.png" }] })).executor, undefined, {
			readImage: async (target, workspaceOnly) => {
				reads.push([target, workspaceOnly]);
				if (target === "broken.png") {
					throw new Error("disk failed");
				}
				return { image: { mimeType: "image/png", data: "AAAA" } };
			},
		});
		harness = current;
		current.webview.receive({ type: "send", text: "Look" });
		await waitFor(() => current.webview.ofType("partAdded").some(item => item.part.kind === "toolResult"), "tool result");
		const messageId = current.webview.ofType("partAdded").find(item => item.part.kind === "toolResult")?.messageId ?? "";
		const load = async (source: ChatImageSource): Promise<unknown> => {
			const before = current.webview.ofType("imageLoaded").length;
			current.webview.receive({ type: "loadImage", source });
			await waitFor(() => current.webview.ofType("imageLoaded").length > before, "image answer");
			return current.webview.ofType("imageLoaded").at(-1);
		};
		const tool: ChatImageSource = { kind: "tool", messageId, callId: "call-img", index: 0 };
		assert.deepStrictEqual(await load(tool), { type: "imageLoaded", source: tool, openable: true, image: { mimeType: "image/png", data } });
		const missing: ChatImageSource = { ...tool, index: 1 };
		assert.deepStrictEqual(await load(missing), { type: "imageLoaded", source: missing, openable: true, reason: "The image is no longer kept." });
		const file: ChatImageSource = { kind: "file", target: "shots/a.png" };
		assert.deepStrictEqual(await load(file), { type: "imageLoaded", source: file, openable: true, image: { mimeType: "image/png", data: "AAAA" } });
		const broken: ChatImageSource = { kind: "file", target: "broken.png" };
		assert.deepStrictEqual(await load(broken), { type: "imageLoaded", source: broken, openable: true, reason: "The image could not be read." });
		assert.deepStrictEqual(reads, [["shots/a.png", false], ["broken.png", false]]);
	});

	test("openFileReference passes a valid target to the opener and survives failures", async () => {
		const targets: string[] = [];
		const logs: string[] = [];
		const current = createHarness(root, new FakeBackend(), undefined, undefined, {
			openFileReference: async target => {
				targets.push(target);
				if (target === "broken.md") {
					throw new Error("open failed");
				}
			},
			log: event => { logs.push(event); },
		});
		harness = current;
		current.webview.receive({ type: "openFileReference", target: 42 });
		current.webview.receive({ type: "openFileReference", target: "" });
		current.webview.receive({ type: "openFileReference", target: "x".repeat(2049) });
		current.webview.receive({ type: "openFileReference", target: "docs/CHAT.md#L12" });
		current.webview.receive({ type: "openFileReference", target: "broken.md" });
		await waitFor(() => logs.includes("chat.file_reference.open_failed"), "open failure logged");
		assert.deepStrictEqual(targets, ["docs/CHAT.md#L12", "broken.md"]);
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "controller still responds");
	});

	test("init loads only the newest requests", async () => {
		const store = new ChatSessionStore(root);
		const meta = await store.create();
		for (let i = 1; i <= 4; i++) {
			await store.appendMessage(meta.id, { id: `u${i}`, role: "user", turn: i, createdAt: i, parts: [] });
			await store.appendMessage(meta.id, { id: `a${i}`, role: "assistant", turn: i, createdAt: i, parts: [] });
			await store.endMessage(meta.id, `a${i}`);
		}
		const current = createHarness(root, new FakeBackend(), undefined, undefined, { maxRequests: 2 });
		harness = current;
		await current.state.update(ACTIVE_SESSION_KEY, meta.id);
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		assert.deepStrictEqual(current.webview.ofType("init")[0].messages.map(message => message.id), ["u3", "a3", "u4", "a4"]);
	});

	test("init trims long thinking to its tail and loads the full text on request", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		const meta = await current.store.create("codex::fast");
		const thinking = `Start of the reasoning. ${"checked one more message height. ".repeat(80)}Final tail line.`;
		assert.ok(thinking.length > WEBVIEW_THINKING_PREVIEW_CHARS);
		await current.store.appendMessage(meta.id, {
			id: "thinking-message",
			role: "assistant",
			turn: 1,
			createdAt: 1,
			modelId: "codex::fast",
			parts: [{ kind: "thinking", text: thinking }, { kind: "text", text: "Done." }],
		});
		await current.store.flush();
		await current.state.update(ACTIVE_SESSION_KEY, meta.id);
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");

		const part = current.webview.ofType("init")[0].messages[0].parts[0];
		if (part.kind !== "thinking") {
			throw new Error("expected a thinking part");
		}
		assert.strictEqual(part.preview, true);
		assert.strictEqual(part.text.length, WEBVIEW_THINKING_PREVIEW_CHARS);
		assert.strictEqual(part.text, thinking.slice(-WEBVIEW_THINKING_PREVIEW_CHARS));
		assert.ok(part.text.endsWith("Final tail line."));

		current.webview.receive({ type: "loadPartText", messageId: "thinking-message", index: 0 });
		await waitFor(() => current.webview.ofType("partTextFull").length === 1, "full thinking");
		const loaded = current.webview.ofType("partTextFull")[0];
		assert.strictEqual(loaded.messageId, "thinking-message");
		assert.strictEqual(loaded.index, 0);
		assert.strictEqual(loaded.text, thinking);
	});

	test("the running turn's thinking is not trimmed when switching back to it", async () => {
		const ThinkingPart = (vscode as unknown as Record<string, unknown>)["LanguageModelThinkingPart"] as
			(new (value: string) => vscode.LanguageModelResponsePart) | undefined;
		if (!ThinkingPart) {
			return;
		}
		const gate = deferred();
		const thinking = `${"checked one more message height. ".repeat(120)}last thought`;
		const backend = new FakeBackend([
			async progress => {
				progress.report(new ThinkingPart(thinking));
				await gate.promise;
				progress.report(new vscode.LanguageModelTextPart("Done."));
			},
		]);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		current.webview.receive({ type: "send", text: "Think it through" });
		await waitFor(() => current.webview.ofType("textDelta").some(message => message.kind === "thinking"), "thinking delta");
		const first = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(first);
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		current.webview.receive({ type: "openSession", sessionId: first });
		await waitFor(() => current.webview.ofType("init").length === 3, "third init");

		const assistant = current.webview.ofType("init")[2].messages.find(message => message.role === "assistant");
		assert.ok(assistant);
		const part = assistant.parts.find(candidate => candidate.kind === "thinking");
		if (part?.kind !== "thinking") {
			throw new Error("expected a thinking part");
		}
		assert.strictEqual(part.text, thinking);
		assert.strictEqual(part.preview, undefined);

		gate.resolve();
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
	});

	test("a long chat's init stays small", async function () {
		this.timeout(60_000);
		const current = createHarness(root, new FakeBackend());
		harness = current;
		const meta = await current.store.create("codex::fast");
		const full = "x".repeat(20_000);
		for (let turn = 1; turn <= 1_000; turn += 1) {
			await current.store.appendMessage(meta.id, {
				id: `u${turn}`,
				role: "user",
				turn,
				createdAt: turn,
				parts: [{ kind: "text", text: `Question ${turn}` }],
			});
			await current.store.appendMessage(meta.id, {
				id: `a${turn}`,
				role: "assistant",
				turn,
				createdAt: turn,
				modelId: "codex::fast",
				parts: [1, 2, 3].flatMap(index => [
					{ kind: "toolCall" as const, callId: `c${turn}-${index}`, name: "read_file", input: { filePath: `src/file-${turn}-${index}.ts` } },
					{ kind: "toolResult" as const, callId: `c${turn}-${index}`, text: full },
				]),
			});
		}
		await current.store.flush();
		await current.state.update(ACTIVE_SESSION_KEY, meta.id);
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");

		const init = current.webview.ofType("init")[0];
		const size = JSON.stringify(init).length;
		assert.ok(size < 3 * 1024 * 1024, `init was ${size} chars`);
		const results = init.messages.flatMap(message => message.parts).filter((part): part is Extract<ChatMessage["parts"][number], { kind: "toolResult" }> => part.kind === "toolResult");
		assert.strictEqual(results.length, 3_000);
		assert.ok(results.every(part => part.preview === true && part.text.length === WEBVIEW_TOOL_RESULT_PREVIEW_CHARS && part.fullLength === full.length));
	});

	test("persists a selected model on the session and the workspace state", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");

		current.webview.receive({ type: "selectModel", modelId: "claude::smart" });
		await waitFor(() => current.webview.ofType("models").some(message => message.selectedModelId === "claude::smart"), "model selection");
		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		if (!sessionId) {
			throw new Error("no active session");
		}
		assert.strictEqual((await new ChatSessionStore(root).get(sessionId))?.modelId, "claude::smart");
		assert.strictEqual(current.state.get<string>(LAST_MODEL_KEY), "claude::smart");

		current.webview.receive({ type: "selectModel", modelId: "missing::model" });
		await new Promise<void>(resolve => setTimeout(resolve, 30));
		assert.strictEqual(current.webview.ofType("models").length, 1);
	});

	test("remembers a reasoning level per model and sends it with the next request", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("first answer")),
			progress => progress.report(new vscode.LanguageModelTextPart("second answer")),
		]);
		const current = createHarness(root, backend);
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const init = current.webview.ofType("init")[0];
		assert.ok(init.models.flatMap(group => group.models).every(model => model.thinking !== undefined));

		current.webview.receive({ type: "send", text: "first" });
		await waitFor(() => finished() === 1, "first turn");
		assert.strictEqual(backend.requests.at(-1)?.options.modelOptions?.reasoningEffort, undefined);

		current.webview.receive({ type: "selectThinking", value: "high" });
		await waitFor(() => current.webview.ofType("models").some(message => message.selectedThinking === "high"), "thinking selection");
		assert.deepStrictEqual(current.state.get<Record<string, unknown>>(THINKING_KEY), { "codex::fast": "high" });

		current.webview.receive({ type: "selectThinking", value: "ultra" });
		await new Promise<void>(resolve => setTimeout(resolve, 30));
		assert.strictEqual(current.webview.ofType("models").length, 1);
		assert.deepStrictEqual(current.state.get<Record<string, unknown>>(THINKING_KEY), { "codex::fast": "high" });

		current.webview.receive({ type: "send", text: "second" });
		await waitFor(() => finished() === 2, "second turn");
		assert.strictEqual(backend.requests.at(-1)?.options.modelOptions?.reasoningEffort, "high");
	});

	test("a level picked during a long turn applies from its next tool round", async () => {
		const calls: string[] = [];
		const gate = deferred();
		const firstRound = deferred();
		const backend = new FakeBackend([
			async progress => {
				firstRound.resolve();
				await gate.promise;
				progress.report(new vscode.LanguageModelToolCallPart("call-r", "reader", {}));
			},
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
		]);
		const current = createHarness(root, backend, loggingTools(calls));
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		try {
			current.webview.receive({ type: "send", text: "read and answer" });
			await firstRound.promise;
			current.webview.receive({ type: "selectThinking", value: "high" });
			await waitFor(() => current.webview.ofType("models").some(message => message.selectedThinking === "high"), "level picked mid-turn");
		} finally {
			gate.resolve();
		}
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(backend.requests.map(request => request.options.modelOptions?.reasoningEffort), [undefined, "high"]);
	});

	test("reports each model's own stored reasoning level when the selection changes", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const lastModels = () => current.webview.ofType("models").at(-1);

		current.webview.receive({ type: "selectThinking", value: "high" });
		await waitFor(() => lastModels()?.selectedThinking === "high", "codex level");

		current.webview.receive({ type: "selectModel", modelId: "claude::smart" });
		await waitFor(() => lastModels()?.selectedModelId === "claude::smart", "claude selection");
		assert.strictEqual(lastModels()?.selectedThinking, undefined);

		current.webview.receive({ type: "selectThinking", value: "low" });
		await waitFor(() => lastModels()?.selectedThinking === "low", "claude level");

		current.webview.receive({ type: "selectModel", modelId: "codex::fast" });
		await waitFor(() => lastModels()?.selectedModelId === "codex::fast", "codex selection again");
		assert.strictEqual(lastModels()?.selectedThinking, "high");
	});

	test("carries the quota snapshot in init and refreshes it at most once every 30 seconds", async () => {
		const initial: ChatProviderQuota[] = [
			{ provider: "Codex", plan: "Pro", windows: [{ label: "5h", percent: 42 }, { label: "Week", percent: 12 }] },
			{ provider: "DeepSeek", windows: [], balance: "$12.30" },
		];
		const quota = fakeQuota(initial.map(entry => ({ ...entry, windows: entry.windows.map(window => ({ ...window })) })));
		try {
			const current = createHarness(root, new FakeBackend(), undefined, undefined, { quota: quota.source });
			harness = current;
			current.webview.receive({ type: "ready" });
			await waitFor(() => current.webview.ofType("init").length === 1, "init");
			assert.deepStrictEqual(current.webview.ofType("init")[0].quota, initial);

			current.webview.receive({ type: "refreshQuota" });
			await waitFor(() => current.webview.ofType("quota").length === 1, "first quota broadcast");
			current.webview.receive({ type: "refreshQuota" });
			await waitFor(() => current.webview.ofType("quota").length === 2, "second quota broadcast");
			assert.strictEqual(quota.refreshes, 1);
			assert.deepStrictEqual(current.webview.ofType("quota").map(message => message.quota), [initial, initial]);
		} finally {
			quota.dispose();
		}
	});

	test("broadcasts a changed quota once per burst and skips an unchanged snapshot", async () => {
		const initial: ChatProviderQuota[] = [{ provider: "Codex", windows: [{ label: "5h", percent: 42 }] }];
		const changed: ChatProviderQuota[] = [{ provider: "Codex", windows: [{ label: "5h", percent: 75 }] }];
		const quota = fakeQuota(initial);
		try {
			const current = createHarness(root, new FakeBackend(), undefined, undefined, { quota: quota.source });
			harness = current;
			current.webview.receive({ type: "ready" });
			await waitFor(() => current.webview.ofType("init").length === 1, "init");

			quota.set(changed);
			quota.fire();
			quota.fire();
			quota.fire();
			await waitFor(() => current.webview.ofType("quota").length === 1, "coalesced quota broadcast");
			assert.deepStrictEqual(current.webview.ofType("quota")[0].quota, changed);

			quota.fire();
			await new Promise<void>(resolve => setTimeout(resolve, 2_300));
			assert.strictEqual(current.webview.ofType("quota").length, 1);
		} finally {
			quota.dispose();
		}
	});

	test("refreshes provider limits after a model selection, at most once per interval", async () => {
		const quota = fakeQuota([{ provider: "Codex", windows: [{ label: "5h", percent: 42 }] }]);
		try {
			const current = createHarness(root, new FakeBackend(), undefined, undefined, { quota: quota.source });
			harness = current;
			current.webview.receive({ type: "ready" });
			await waitFor(() => current.webview.ofType("init").length === 1, "init");
			assert.strictEqual(quota.refreshes, 0);

			current.webview.receive({ type: "selectModel", modelId: "claude::smart" });
			await waitFor(() => quota.refreshes === 1, "the refresh after the first selection");
			await waitFor(() => current.webview.ofType("models").at(-1)?.selectedModelId === "claude::smart", "the first selection");

			current.webview.receive({ type: "selectModel", modelId: "codex::fast" });
			await waitFor(() => current.webview.ofType("models").at(-1)?.selectedModelId === "codex::fast", "the second selection");
			await new Promise<void>(resolve => setTimeout(resolve, 50));
			assert.strictEqual(quota.refreshes, 1);
		} finally {
			quota.dispose();
		}
	});

	test("init carries the sign-in offers", async () => {
		const accounts = fakeAccounts([CODEX_OFFER, CLAUDE_OFFER]);
		try {
			const current = createHarness(root, new FakeBackend(), undefined, undefined, { accounts: accounts.source });
			harness = current;
			current.webview.receive({ type: "ready" });
			await waitFor(() => current.webview.ofType("init").length === 1, "init");
			assert.deepStrictEqual(current.webview.ofType("init")[0].signIn, [CODEX_OFFER, CLAUDE_OFFER]);
		} finally {
			accounts.dispose();
		}
	});

	test("signIn starts an offered sign-in and then re-sends the models with the offers left", async () => {
		const accounts = fakeAccounts([CODEX_OFFER, CLAUDE_OFFER]);
		accounts.onSignIn = provider => {
			accounts.current = accounts.current.filter(offer => offer.provider !== provider);
		};
		try {
			const current = createHarness(root, new FakeBackend(), undefined, undefined, { accounts: accounts.source });
			harness = current;
			current.webview.receive({ type: "ready" });
			await waitFor(() => current.webview.ofType("init").length === 1, "init");
			const before = current.webview.ofType("models").length;

			current.webview.receive({ type: "signIn", provider: "codex" });
			await waitFor(() => current.webview.ofType("models").length > before, "models after the sign-in");
			assert.deepStrictEqual(accounts.signIns, ["codex"]);
			assert.deepStrictEqual(current.webview.ofType("models").at(-1)?.signIn, [CLAUDE_OFFER]);
		} finally {
			accounts.dispose();
		}
	});

	test("signIn accepts an offered named Codex account", async () => {
		const accounts = fakeAccounts([{ ...CODEX_OFFER, provider: "codex:work" }]);
		try {
			const current = createHarness(root, new FakeBackend(), undefined, undefined, { accounts: accounts.source });
			harness = current;
			current.webview.receive({ type: "ready" });
			await waitFor(() => current.webview.ofType("init").length === 1, "init");
			current.webview.receive({ type: "signIn", provider: "codex:work" });
			await waitFor(() => accounts.signIns.length === 1, "sign-in");
			assert.deepStrictEqual(accounts.signIns, ["codex:work"]);
		} finally {
			accounts.dispose();
		}
	});

	test("signIn ignores providers that are not offered or not valid ids", async () => {
		const accounts = fakeAccounts([CODEX_OFFER]);
		try {
			const current = createHarness(root, new FakeBackend(), undefined, undefined, { accounts: accounts.source });
			harness = current;
			current.webview.receive({ type: "ready" });
			await waitFor(() => current.webview.ofType("init").length === 1, "init");
			const before = current.webview.ofType("models").length;

			current.webview.receive({ type: "signIn", provider: "claude" });
			current.webview.receive({ type: "signIn", provider: "Bad Provider!" });
			current.webview.receive({ type: "signIn" });
			await new Promise<void>(resolve => setTimeout(resolve, 50));
			assert.deepStrictEqual(accounts.signIns, []);
			assert.strictEqual(current.webview.ofType("models").length, before);
		} finally {
			accounts.dispose();
		}
	});

	test("a change of the account source re-sends the models with the new offers", async () => {
		const accounts = fakeAccounts([]);
		try {
			const current = createHarness(root, new FakeBackend(), undefined, undefined, { accounts: accounts.source });
			harness = current;
			current.webview.receive({ type: "ready" });
			await waitFor(() => current.webview.ofType("init").length === 1, "init");
			assert.deepStrictEqual(current.webview.ofType("init")[0].signIn, []);

			accounts.current = [CLAUDE_OFFER];
			accounts.fire();
			await waitFor(() => current.webview.ofType("models").some(message => message.signIn?.length === 1), "models with the new offer");
			assert.deepStrictEqual(current.webview.ofType("models").at(-1)?.signIn, [CLAUDE_OFFER]);
		} finally {
			accounts.dispose();
		}
	});

	test("failing offers are logged and leave init without offers", async () => {
		const events: Array<{ event: string; data: Record<string, unknown> }> = [];
		const accounts: ChatAccountSource = {
			offers: () => {
				throw new Error("status check failed");
			},
			signIn: async () => undefined,
		};
		const current = createHarness(root, new FakeBackend(), undefined, undefined, { accounts, log: (event, data) => events.push({ event, data }) });
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const init = current.webview.ofType("init")[0];
		assert.deepStrictEqual(init.signIn, []);
		assert.deepStrictEqual(init.models, groupModels(MODELS));
		assert.ok(events.some(entry => entry.event === "chat.accounts.offers_failed" && entry.data.message === "status check failed"));
	});

	test("newChat creates another session and sends init", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const first = current.webview.ofType("init")[0].session.id;

		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		const second = current.webview.ofType("init")[1];
		assert.notStrictEqual(second.session.id, first);
		assert.strictEqual(current.state.get<string>(ACTIVE_SESSION_KEY), second.session.id);
		assert.strictEqual(second.session.modelId, "codex::fast");
		assert.deepStrictEqual(second.messages, []);
		assert.deepStrictEqual(second.run, { running: false });
		await waitForAsync(async () => (await current.store.get(first)) === undefined, "the empty first chat to be deleted");
		assert.strictEqual((await current.store.list()).length, 1);
	});

	test("newChat abandons the previous session", async () => {
		const abandoned: string[] = [];
		const current = createHarness(root, new FakeBackend(), undefined, undefined, {
			abandonConversation: async conversationId => { abandoned.push(conversationId); },
		});
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const previous = current.webview.ofType("init")[0].session.id;

		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		assert.deepStrictEqual(abandoned, [previous]);
	});

	test("a failing abandonConversation does not break newChat", async () => {
		const current = createHarness(root, new FakeBackend(), undefined, undefined, {
			abandonConversation: async () => { throw new Error("cannot abandon"); },
		});
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");

		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		assert.strictEqual(current.webview.ofType("init").length, 2);
	});

	test("listSessions sends the chats newest first without empty ones", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("one")),
			progress => progress.report(new vscode.LanguageModelTextPart("two")),
		]);
		const current = createHarness(root, backend);
		harness = current;
		const finishedTurns = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const first = current.webview.ofType("init")[0].session.id;
		current.webview.receive({ type: "send", text: "first chat" });
		await waitFor(() => finishedTurns() === 1, "first turn");
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		const second = current.webview.ofType("init")[1].session.id;
		current.webview.receive({ type: "send", text: "second chat" });
		await waitFor(() => finishedTurns() === 2, "second turn");
		await current.store.create("codex::fast");

		current.webview.receive({ type: "listSessions" });
		await waitFor(() => current.webview.ofType("sessions").length === 1, "sessions message");
		const listed = current.webview.ofType("sessions")[0];
		assert.deepStrictEqual(listed.sessions.map(meta => meta.id), [second, first]);
		assert.strictEqual(listed.activeId, second);
	});

	test("openSession switches to another chat and abandons the previous one", async () => {
		const abandoned: string[] = [];
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("one")),
			progress => progress.report(new vscode.LanguageModelTextPart("two")),
		]);
		const current = createHarness(root, backend, undefined, undefined, {
			abandonConversation: async conversationId => { abandoned.push(conversationId); },
		});
		harness = current;
		const finishedTurns = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const first = current.webview.ofType("init")[0].session.id;
		current.webview.receive({ type: "send", text: "in A" });
		await waitFor(() => finishedTurns() === 1, "first turn");
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		const second = current.webview.ofType("init")[1].session.id;
		current.webview.receive({ type: "send", text: "in B" });
		await waitFor(() => finishedTurns() === 2, "second turn");

		current.webview.receive({ type: "openSession", sessionId: first });
		await waitFor(() => current.webview.ofType("init").length === 3, "third init");
		const opened = current.webview.ofType("init")[2];
		assert.strictEqual(opened.session.id, first);
		assert.deepStrictEqual(opened.messages.map(message => message.role), ["user", "assistant"]);
		assert.strictEqual(current.state.get<string>(ACTIVE_SESSION_KEY), first);
		await waitForAsync(async () => abandoned.at(-1) === second, "the previous chat to be abandoned");
		assert.strictEqual((await current.store.get(second))?.messageCount, 2);
	});

	test("openSession of the active chat does nothing", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const active = current.webview.ofType("init")[0].session.id;

		current.webview.receive({ type: "openSession", sessionId: active });
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		assert.strictEqual(current.webview.ofType("init").length, 1);
	});

	test("openSession of an unknown chat re-sends the list", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const active = current.webview.ofType("init")[0].session.id;

		current.webview.receive({ type: "openSession", sessionId: "missing-chat" });
		await waitFor(() => current.webview.ofType("sessions").length === 1, "sessions message");
		assert.strictEqual(current.webview.ofType("sessions")[0].activeId, active);
		assert.strictEqual(current.webview.ofType("init").length, 1);
	});

	test("leaving an empty chat deletes it", async () => {
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("answer"))]);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const first = current.webview.ofType("init")[0].session.id;

		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		await waitForAsync(async () => (await current.store.get(first)) === undefined, "the empty first chat to be deleted");

		const second = current.webview.ofType("init")[1].session.id;
		current.webview.receive({ type: "send", text: "keep me" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn");
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 3, "third init");
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		assert.strictEqual((await current.store.get(second))?.messageCount, 2);
	});

	test("deleteSession asks first and keeps the chat when declined", async () => {
		const answers: Array<{ message: string; action: string }> = [];
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("answer"))]);
		const current = createHarness(root, backend, undefined, undefined, {
			confirm: async (message, action) => {
				answers.push({ message, action });
				return false;
			},
		});
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const id = current.webview.ofType("init")[0].session.id;
		current.webview.receive({ type: "send", text: "Keep this one" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn");
		await current.store.flush();
		const meta = await current.store.get(id);
		assert.ok(meta);

		current.webview.receive({ type: "deleteSession", sessionId: id });
		await waitFor(() => answers.length === 1, "confirmation");
		assert.strictEqual(answers[0].action, "Delete");
		assert.ok(answers[0].message.includes(meta.title));
		assert.ok(await current.store.get(id));
		assert.strictEqual(current.webview.ofType("sessions").length, 0);
	});

	test("deleteSession removes another chat, forgets its changes and abandons it", async () => {
		const closed: string[] = [];
		const abandoned: string[] = [];
		const tracker = new FakeForgettingTracker([]);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("one")),
			progress => progress.report(new vscode.LanguageModelTextPart("two")),
		]);
		const current = createHarness(root, backend, undefined, tracker, {
			abandonConversation: async conversationId => { abandoned.push(conversationId); },
			terminals: { closeOwner: owner => { closed.push(owner); return 0; } },
			confirm: async () => true,
		});
		harness = current;
		const finishedTurns = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const first = current.webview.ofType("init")[0].session.id;
		current.webview.receive({ type: "send", text: "in A" });
		await waitFor(() => finishedTurns() === 1, "first turn");
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		const second = current.webview.ofType("init")[1].session.id;
		current.webview.receive({ type: "send", text: "in B" });
		await waitFor(() => finishedTurns() === 2, "second turn");

		current.webview.receive({ type: "deleteSession", sessionId: first });
		await waitFor(() => current.webview.ofType("sessions").length === 1, "sessions message");
		assert.strictEqual(await current.store.get(first), undefined);
		assert.deepStrictEqual(closed, [`chat:${first}`]);
		assert.deepStrictEqual(tracker.forgotten, [first]);
		assert.strictEqual(abandoned.at(-1), first);
		const listed = current.webview.ofType("sessions")[0];
		assert.deepStrictEqual(listed.sessions.map(meta => meta.id), [second]);
		assert.strictEqual(listed.activeId, second);
	});

	test("deleting the active chat opens the newest remaining one", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("one")),
			progress => progress.report(new vscode.LanguageModelTextPart("two")),
		]);
		const current = createHarness(root, backend, undefined, undefined, { confirm: async () => true });
		harness = current;
		const finishedTurns = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const first = current.webview.ofType("init")[0].session.id;
		current.webview.receive({ type: "send", text: "in A" });
		await waitFor(() => finishedTurns() === 1, "first turn");
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		const second = current.webview.ofType("init")[1].session.id;
		current.webview.receive({ type: "send", text: "in B" });
		await waitFor(() => finishedTurns() === 2, "second turn");

		current.webview.receive({ type: "deleteSession", sessionId: second });
		await waitFor(() => current.webview.ofType("init").length === 3, "third init");
		const opened = current.webview.ofType("init")[2];
		assert.strictEqual(opened.session.id, first);
		assert.deepStrictEqual(opened.messages.map(message => message.role), ["user", "assistant"]);

		current.webview.receive({ type: "deleteSession", sessionId: first });
		await waitFor(() => current.webview.ofType("init").length === 4, "fourth init");
		const fresh = current.webview.ofType("init")[3];
		assert.notStrictEqual(fresh.session.id, first);
		assert.notStrictEqual(fresh.session.id, second);
		assert.deepStrictEqual(fresh.messages, []);
	});

	test("a running chat keeps going after newChat and its updates stay hidden", async () => {
		const gate = deferred();
		const backend = new FakeBackend([
			async progress => {
				progress.report(new vscode.LanguageModelTextPart("Hello "));
				await gate.promise;
				progress.report(new vscode.LanguageModelTextPart("world"));
			},
		]);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		current.webview.receive({ type: "send", text: "Long story" });
		// The model request marks a started turn; the run flag already shows while the turn is prepared.
		await waitFor(() => backend.requests.length === 1, "run start");
		const first = current.state.get<string>(ACTIVE_SESSION_KEY);
		const assistant = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "assistant");
		assert.ok(first && assistant);

		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		const switchedAt = current.webview.messages.length;
		gate.resolve();
		await waitFor(() => current.webview.ofType("activity").some(message => message.activity.some(entry => entry.id === first && entry.state === "finished")), "finished activity");
		await current.store.flush();
		assert.strictEqual(assistantText(await new ChatSessionStore(root).load(first)), "Hello world");

		const late = current.webview.messages.slice(switchedAt).filter(message => message.type === "textDelta" || message.type === "partAdded" || message.type === "run");
		assert.deepStrictEqual(late, []);
		assert.deepStrictEqual(current.webview.ofType("activity").at(-1)?.activity.map(entry => [entry.id, entry.state]), [[first, "finished"]]);
	});

	test("two chats run turns at the same time", async () => {
		const gate = deferred();
		const backend = new FakeBackend([
			async progress => {
				progress.report(new vscode.LanguageModelTextPart("Hello "));
				await gate.promise;
				progress.report(new vscode.LanguageModelTextPart("world"));
			},
			progress => progress.report(new vscode.LanguageModelTextPart("B answer")),
		]);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		current.webview.receive({ type: "send", text: "A question" });
		await waitFor(() => backend.requests.length === 1, "A start");
		const first = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(first);
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		const second = current.webview.ofType("init")[1].session.id;

		current.webview.receive({ type: "send", text: "B question" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 1, "B finished");
		assert.deepStrictEqual(current.webview.ofType("run").map(message => message.run.running), [true, true, false]);
		assert.ok(current.webview.ofType("activity").some(message => message.activity.some(entry => entry.id === first && entry.state === "running")));

		gate.resolve();
		await waitFor(() => current.webview.ofType("activity").some(message => message.activity.some(entry => entry.id === first && entry.state === "finished")), "A finished");
		await current.store.flush();
		assert.strictEqual(assistantText(await new ChatSessionStore(root).load(first)), "Hello world");
		assert.strictEqual(assistantText(await new ChatSessionStore(root).load(second)), "B answer");
	});

	test("returning to a running chat shows the text so far and keeps streaming", async () => {
		const gate = deferred();
		const backend = new FakeBackend([
			async progress => {
				progress.report(new vscode.LanguageModelTextPart("Hello "));
				await gate.promise;
				progress.report(new vscode.LanguageModelTextPart("world"));
			},
		]);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		current.webview.receive({ type: "send", text: "Long story" });
		await waitFor(() => current.webview.ofType("textDelta").some(message => message.text.includes("Hello")), "first delta");
		const first = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(first);
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		current.webview.receive({ type: "openSession", sessionId: first });
		await waitFor(() => current.webview.ofType("init").length === 3, "third init");
		const opened = current.webview.ofType("init")[2];
		assert.strictEqual(opened.run.running, true);
		const assistant = opened.messages.find(message => message.role === "assistant");
		assert.ok(assistant);
		assert.strictEqual(assistantText(opened.messages), "Hello ");
		const afterInit = current.webview.messages.length;

		gate.resolve();
		await waitFor(() => current.webview.ofType("textDelta").some(message => message.messageId === assistant.id && message.text.includes("world")), "second delta");
		const late = current.webview.messages.slice(afterInit).filter(message => message.type === "textDelta");
		assert.ok(late.every(message => !message.text.includes("Hello")));
	});

	test("a background approval shows in activity, notifies, and can be approved after switching back", async () => {
		const catalog = guardedCatalog();
		const gate = deferred();
		const notifications: Array<{ message: string; action: string }> = [];
		const osNotifications: Array<[string, string]> = [];
		const backend = new FakeBackend([
			async progress => {
				progress.report(new vscode.LanguageModelTextPart("Checking."));
				await gate.promise;
				progress.report(new vscode.LanguageModelToolCallPart("call-g", "guarded", { force: true }));
			},
			progress => progress.report(new vscode.LanguageModelTextPart("pushed")),
		]);
		const current = createHarness(root, backend, catalog.source, undefined, {
			osNotify: (title, body) => osNotifications.push([title, body]),
			notify: async (message, action) => {
				notifications.push({ message, action });
				return false;
			},
		});
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		current.webview.receive({ type: "send", text: "push it" });
		await waitFor(() => backend.requests.length === 1, "run start");
		const first = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(first);
		const title = (await current.store.get(first))?.title ?? "";
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");

		gate.resolve();
		await waitFor(() => current.webview.ofType("activity").some(message => message.activity.some(entry => entry.id === first && entry.state === "approval")), "approval activity");
		assert.strictEqual(notifications.length, 1);
		assert.strictEqual(notifications[0].action, "Open Chat");
		assert.ok(notifications[0].message.includes(title));

		current.webview.receive({ type: "openSession", sessionId: first });
		await waitFor(() => current.webview.ofType("init").length === 3, "third init");
		const opened = current.webview.ofType("init")[2];
		assert.strictEqual(opened.approvals.length, 1);
		assert.deepStrictEqual(osNotifications, [[title, `Waiting for your approval: ${opened.approvals[0].title}`]]);
		current.webview.receive({ type: "approve", id: opened.approvals[0].id, allow: true });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 1, "turn end");
		assert.deepStrictEqual(catalog.runs, [{ force: true }]);
		assert.deepStrictEqual(current.webview.ofType("activity").at(-1)?.activity, []);
	});

	test("stop only stops the shown chat", async () => {
		const gate = deferred();
		const backend = new FakeBackend([
			async progress => {
				progress.report(new vscode.LanguageModelTextPart("A working"));
				await gate.promise;
				progress.report(new vscode.LanguageModelTextPart("A done"));
			},
			async (progress, token) => {
				progress.report(new vscode.LanguageModelTextPart("B working"));
				await new Promise<void>(resolve => token.onCancellationRequested(() => resolve()));
				throw new vscode.CancellationError();
			},
		]);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		current.webview.receive({ type: "send", text: "A question" });
		await waitFor(() => backend.requests.length === 1, "A start");
		const first = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(first);
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		current.webview.receive({ type: "send", text: "B question" });
		await waitFor(() => current.webview.ofType("run").filter(message => message.run.running).length === 2, "B start");

		current.webview.receive({ type: "stop" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 1, "B stopped");
		const notice = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "notice");
		assert.deepStrictEqual(notice, { kind: "notice", level: "info", text: "Stopped." });
		assert.ok(current.webview.ofType("activity").some(message => message.activity.some(entry => entry.id === first && entry.state === "running")));

		gate.resolve();
		await waitFor(() => current.webview.ofType("activity").some(message => message.activity.some(entry => entry.id === first && entry.state === "finished")), "A finished");
		await current.store.flush();
		assert.strictEqual(assistantText(await new ChatSessionStore(root).load(first)), "A workingA done");
	});

	test("deleting a running background chat cancels it", async () => {
		let cancelled = false;
		const backend = new FakeBackend([
			async (progress, token) => {
				progress.report(new vscode.LanguageModelTextPart("A working"));
				await new Promise<void>(resolve => token.onCancellationRequested(() => {
					cancelled = true;
					resolve();
				}));
				throw new vscode.CancellationError();
			},
		]);
		const current = createHarness(root, backend, undefined, undefined, { confirm: async () => true });
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		current.webview.receive({ type: "send", text: "A question" });
		await waitFor(() => backend.requests.length === 1, "A start");
		const first = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(first);
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		const second = current.webview.ofType("init")[1].session.id;

		current.webview.receive({ type: "deleteSession", sessionId: first });
		await waitForAsync(async () => (await current.store.get(first)) === undefined, "the chat to be deleted");
		await waitFor(() => current.webview.ofType("activity").some(message => message.activity.every(entry => entry.id !== first)), "activity without the deleted chat");
		assert.strictEqual(cancelled, true);
		assert.strictEqual(current.state.get<string>(ACTIVE_SESSION_KEY), second);
	});

	test("opening a finished background chat clears it from activity", async () => {
		const gate = deferred();
		const backend = new FakeBackend([
			async progress => {
				progress.report(new vscode.LanguageModelTextPart("Hello "));
				await gate.promise;
				progress.report(new vscode.LanguageModelTextPart("world"));
			},
		]);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		current.webview.receive({ type: "send", text: "Long story" });
		await waitFor(() => backend.requests.length === 1, "run start");
		const first = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(first);
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		gate.resolve();
		await waitFor(() => current.webview.ofType("activity").some(message => message.activity.some(entry => entry.id === first && entry.state === "finished")), "finished activity");

		current.webview.receive({ type: "openSession", sessionId: first });
		await waitFor(() => current.webview.ofType("init").length === 3, "third init");
		await waitFor(() => current.webview.ofType("activity").some(message => message.activity.every(entry => entry.id !== first)), "activity without the opened chat");
	});

	test("rejects session ids that are not store ids", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");

		current.webview.receive({ type: "openSession", sessionId: "../x" });
		current.webview.receive({ type: "deleteSession", sessionId: "../x" });
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		assert.strictEqual(current.webview.ofType("init").length, 1);
		assert.strictEqual(current.webview.ofType("sessions").length, 0);
	});

	test("broadcasts updates to every attached webview", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		const second = new FakeWebview();
		current.controller.attach(second.asWebview());
		current.webview.receive({ type: "ready" });
		second.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1 && second.ofType("init").length === 1, "both inits");

		current.webview.receive({ type: "selectModel", modelId: "claude::smart" });
		await waitFor(() => second.ofType("models").length === 1, "models broadcast");
		assert.strictEqual(second.ofType("models")[0].selectedModelId, "claude::smart");
		second.dispose();
	});

	test("listMemory posts the visible entries to the requesting webview", async () => {
		const memoryStore = new FakeMemoryStore();
		memoryStore.entries = [{
			id: "m1",
			title: "Keep CRLF",
			content: "Source files use CRLF.",
			kind: "preference",
			scope: "global",
			pinned: true,
			tags: ["style"],
			updatedAt: 1_700_000_000_000,
			expired: false,
		}];
		const current = createHarness(root, new FakeBackend(), undefined, undefined, { memoryStore });
		harness = current;
		const second = new FakeWebview();
		current.controller.attach(second.asWebview());

		current.webview.receive({ type: "listMemory" });
		await waitFor(() => current.webview.ofType("memory").length === 1, "memory message");
		const message = current.webview.ofType("memory")[0];
		assert.strictEqual(message.enabled, true);
		assert.strictEqual(message.projectLabel, "Project A");
		assert.deepStrictEqual(message.entries, memoryStore.entries);
		assert.strictEqual(message.notice, undefined);
		assert.deepStrictEqual(second.ofType("memory"), []);
		second.dispose();
	});

	test("listMemory without a store reports memory as disabled", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		current.webview.receive({ type: "listMemory" });
		await waitFor(() => current.webview.ofType("memory").length === 1, "memory message");
		const message = current.webview.ofType("memory")[0];
		assert.strictEqual(message.enabled, false);
		assert.strictEqual(message.projectLabel, undefined);
		assert.deepStrictEqual(message.entries, []);
	});

	test("saveMemory saves and broadcasts the refreshed list", async () => {
		const memoryStore = new FakeMemoryStore();
		const current = createHarness(root, new FakeBackend(), undefined, undefined, { memoryStore });
		harness = current;

		current.webview.receive({
			type: "saveMemory",
			entry: { title: "Build", content: "npm run compile", kind: "workflow", scope: "workspace", pinned: true },
		});
		await waitFor(() => current.webview.ofType("memory").length === 1, "memory broadcast");
		assert.deepStrictEqual(memoryStore.saved, [
			{ title: "Build", content: "npm run compile", kind: "workflow", scope: "workspace", pinned: true },
		]);
		assert.deepStrictEqual(current.webview.ofType("memory")[0].entries.map(entry => entry.title), ["Build"]);
		assert.strictEqual(current.webview.ofType("memory")[0].notice, undefined);
	});

	test("a failing save broadcasts the notice", async () => {
		const memoryStore = new FakeMemoryStore();
		memoryStore.fail = "Memory content is too long (5000 chars, limit 4096).";
		const current = createHarness(root, new FakeBackend(), undefined, undefined, { memoryStore });
		harness = current;

		current.webview.receive({
			type: "saveMemory",
			entry: { title: "Long", content: "x".repeat(5_000), kind: "other", scope: "global", pinned: false },
		});
		await waitFor(() => current.webview.ofType("memory").length === 1, "notice broadcast");
		assert.strictEqual(current.webview.ofType("memory")[0].notice, memoryStore.fail);
		assert.deepStrictEqual(memoryStore.saved, []);
	});

	test("deleteMemory removes an entry and broadcasts the result", async () => {
		const memoryStore = new FakeMemoryStore();
		memoryStore.entries = [{
			id: "m1",
			title: "Remove me",
			content: "Gone.",
			kind: "other",
			scope: "global",
			pinned: false,
			tags: [],
			updatedAt: 1,
			expired: false,
		}];
		const current = createHarness(root, new FakeBackend(), undefined, undefined, { memoryStore });
		harness = current;

		current.webview.receive({ type: "deleteMemory", id: "m1" });
		await waitFor(() => current.webview.ofType("memory").length === 1, "memory broadcast");
		assert.deepStrictEqual(memoryStore.removed, ["m1"]);
		assert.deepStrictEqual(current.webview.ofType("memory")[0].entries, []);
	});

	test("a hidden delete reports the entry as not visible", async () => {
		const memoryStore = new FakeMemoryStore();
		memoryStore.removeResult = false;
		const current = createHarness(root, new FakeBackend(), undefined, undefined, { memoryStore });
		harness = current;

		current.webview.receive({ type: "deleteMemory", id: "other-project" });
		await waitFor(() => current.webview.ofType("memory").length === 1, "memory notice");
		assert.strictEqual(current.webview.ofType("memory")[0].notice, "This entry is not visible in this project.");
	});

	test("a store change broadcasts once after coalescing", async () => {
		const memoryStore = new FakeMemoryStore();
		const current = createHarness(root, new FakeBackend(), undefined, undefined, { memoryStore });
		harness = current;

		memoryStore.fire();
		memoryStore.fire();
		memoryStore.fire();
		await waitFor(() => current.webview.ofType("memory").length === 1, "coalesced memory broadcast");
		await new Promise<void>(resolve => setTimeout(resolve, 200));
		assert.strictEqual(current.webview.ofType("memory").length, 1);

		memoryStore.fire();
		await waitFor(() => current.webview.ofType("memory").length === 2, "next memory broadcast");
	});

	test("answers with an error notice instead of starting a turn when no model is available", async () => {
		const current = createHarness(root, new FakeBackend([], []));
		harness = current;
		current.webview.receive({ type: "send", text: "Hello", attachments: [FILE_ATTACHMENT] });
		await waitFor(() => current.webview.ofType("messageAdded").length === 1, "notice message");

		const added = current.webview.ofType("messageAdded")[0];
		assert.strictEqual(added.message.role, "assistant");
		assert.strictEqual(added.message.modelId, undefined);
		assert.deepStrictEqual(added.message.parts, [{ kind: "notice", level: "error", text: "No model is available. Configure a provider first." }]);
		assert.deepStrictEqual(current.webview.ofType("run"), []);
		// Nothing was sent, so the composer gets the text and attachments back.
		const restore = current.webview.ofType("restoreDraft");
		assert.strictEqual(restore.length, 1);
		assert.strictEqual(restore[0].text, "Hello");
		assert.deepStrictEqual(restore[0].attachments, [FILE_ATTACHMENT]);
	});

	test("ignores malformed and empty webview messages", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		const malformed: unknown[] = [
			undefined,
			null,
			"hello",
			42,
			{},
			{ type: "unknown" },
			{ type: "send" },
			{ type: "send", text: 7 },
			{ type: "send", text: "   " },
			{ type: "selectModel" },
			{ type: "loadToolResult", messageId: "m1" },
			{ type: "loadImage" },
			{ type: "searchFiles", query: "a" },
			{ type: "searchFiles", query: "x".repeat(201), seq: 1 },
			{ type: "loadImage", source: { kind: "file" } },
			{ type: "loadImage", source: { kind: "attachment", uri: "" } },
			{ type: "loadImage", source: { kind: "file", target: "" } },
			{ type: "loadImage", source: { kind: "tool", messageId: "m1", callId: "c1", index: -1 } },
			{ type: "loadPartText", messageId: "m1" },
			{ type: "loadPartText", messageId: "m1", index: -1 },
			{ type: "loadPartText", messageId: "m1", index: 1.5 },
			{ type: "loadPartText", messageId: 7, index: 0 },
			{ type: "answerQuestions" },
			{ type: "answerQuestions", id: 7 },
			{ type: "answerQuestions", id: "q1", answers: "nope" },
			{ type: "answerQuestions", id: "q1", answers: [{ header: "A" }] },
			{ type: "answerQuestions", id: "q1", answers: [{ header: "A", selected: ["x"], freeform: 7 }] },
			{ type: "answerQuestions", id: "q1", answers: Array.from({ length: 6 }, () => ({ header: "A", selected: [] })) },
			{ type: "saveMemory" },
			{ type: "saveMemory", entry: [] },
			{ type: "saveMemory", entry: { title: "T", content: "C", kind: "other", scope: "device", pinned: false } },
			{ type: "saveMemory", entry: { title: "T", content: "C", kind: "other", scope: "global", pinned: "yes" } },
			{ type: "saveMemory", entry: { title: "T", content: "C", kind: 7, scope: "global", pinned: false } },
			{ type: "saveMemory", entry: { title: "x".repeat(CHAT_MEMORY_TITLE_MAX_CHARS + 1), content: "C", kind: "other", scope: "global", pinned: false } },
			{ type: "saveMemory", entry: { title: "T", content: "x".repeat(CHAT_MEMORY_CONTENT_MAX_CHARS + 1), kind: "other", scope: "global", pinned: false } },
			{ type: "saveMemory", entry: { id: 7, title: "T", content: "C", kind: "other", scope: "global", pinned: false } },
			{ type: "deleteMemory" },
			{ type: "deleteMemory", id: 7 },
			{ type: "deleteMemory", id: "" },
		];
		for (const message of malformed) {
			current.webview.receive(message);
		}
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		assert.deepStrictEqual(current.webview.messages, []);

		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init after malformed messages");
	});

	test("renaming a chat keeps the title through new messages and edits", async () => {
		const backend = new FakeBackend(Array.from({ length: 3 }, () => progress => progress.report(new vscode.LanguageModelTextPart("ok"))));
		const current = createHarness(root, backend);
		harness = current;
		const finished = () => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const id = current.webview.ofType("init")[0].session.id;
		current.webview.receive({ type: "send", text: "First message" });
		await waitFor(() => finished() === 1, "first turn");
		const first = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "user");
		assert.ok(first);
		current.webview.receive({ type: "renameSession", sessionId: id, title: "My title" });
		await waitFor(() => current.webview.ofType("sessions").some(message => message.sessions.some(session => session.id === id && session.title === "My title")), "renamed list");
		current.webview.receive({ type: "send", text: "Second message" });
		await waitFor(() => finished() === 2, "second turn");
		current.webview.receive({ type: "editMessage", messageId: first.id, text: "Edited first" });
		await waitFor(() => finished() === 3, "edited turn");
		assert.strictEqual((await current.store.get(id))?.title, "My title");
		current.webview.receive({ type: "renameSession", sessionId: id, title: "  " });
		await waitForAsync(async () => (await current.store.get(id))?.title === "Edited first", "automatic title");
	});

	test("exporting a chat saves its Markdown", async () => {
		let saved: { name: string; content: string } | undefined;
		const current = createHarness(root, new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("ok"))]), undefined, undefined, {
			saveExport: async (name, content) => { saved = { name, content }; return name; },
		});
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const id = current.webview.ofType("init")[0].session.id;
		current.webview.receive({ type: "send", text: "Hello" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn");
		current.webview.receive({ type: "exportSession", sessionId: id });
		await waitFor(() => saved !== undefined, "export");
		assert.ok(saved?.name.endsWith(".md"));
		assert.ok(saved?.content.startsWith("# "));
		assert.ok(saved?.content.includes("## You"));
	});

	test("editing an earlier message drops it and the rest, then sends the new text", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("first answer")),
			progress => progress.report(new vscode.LanguageModelTextPart("second answer")),
			progress => progress.report(new vscode.LanguageModelTextPart("edited answer")),
		]);
		const current = createHarness(root, backend);
		harness = current;
		const finishedTurns = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "one" });
		await waitFor(() => finishedTurns() === 1, "first turn");
		current.webview.receive({ type: "send", text: "two" });
		await waitFor(() => finishedTurns() === 2, "second turn");
		const second = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "user" && message.turn === 2);
		assert.ok(second);

		current.webview.receive({ type: "editMessage", messageId: second.id, text: "two, edited" });
		await waitFor(() => finishedTurns() === 3, "edited turn");

		assert.deepStrictEqual(current.webview.ofType("truncated").map(message => message.messageId), [second.id]);
		const replayed: ChatMessage[] = [];
		for (const message of current.webview.messages) {
			applyHostUpdate(replayed, message);
		}
		const texts = replayed.map(message => `${message.role}:${message.parts.map(part => part.kind === "text" ? part.text : "").join("")}`);
		assert.deepStrictEqual(texts, ["user:one", "assistant:first answer", "user:two, edited", "assistant:edited answer"]);
		assert.deepStrictEqual(replayed.map(message => message.turn), [1, 1, 2, 2]);
		const lastRequest = backend.requests.at(-1);
		assert.strictEqual(lastRequest?.messages.length, 3);

		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		assert.deepStrictEqual(await new ChatSessionStore(root).load(sessionId), replayed);
		assert.strictEqual((await new ChatSessionStore(root).get(sessionId))?.messageCount, 4);
	});

	test("holds a guarded tool call until the user allows it", async () => {
		const catalog = guardedCatalog();
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-g", "guarded", { force: true })),
			progress => progress.report(new vscode.LanguageModelTextPart("pushed")),
		]);
		const current = createHarness(root, backend, catalog.source);
		harness = current;
		current.webview.receive({ type: "send", text: "push it" });
		await waitFor(() => current.webview.ofType("approval").length === 1, "approval request");
		const request = current.webview.ofType("approval")[0].request;
		assert.strictEqual(request.toolName, "guarded");
		assert.strictEqual(request.callId, "call-g");
		assert.strictEqual(request.detail, "git push --force");
		assert.deepStrictEqual(catalog.runs, []);

		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init with pending approval");
		assert.deepStrictEqual(current.webview.ofType("init")[0].approvals.map(approval => approval.id), [request.id]);

		current.webview.receive({ type: "approve", id: request.id, allow: true });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(current.webview.ofType("approvalResolved"), [{ type: "approvalResolved", id: request.id, allowed: true }]);
		assert.deepStrictEqual(catalog.runs, [{ force: true }]);
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult");
		assert.deepStrictEqual(result, { kind: "toolResult", callId: "call-g", text: "ran", isError: false });
	});

	test("Always allow stores the call's kinds and the next call of that kind runs without a card", async () => {
		const catalog = guardedCatalog();
		const store = memoryAlwaysAllow();
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-1", "guarded", { kinds: ["command:git-push-force"] })),
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-2", "guarded", { kinds: ["command:git-push-force"] })),
			progress => progress.report(new vscode.LanguageModelTextPart("pushed twice")),
		]);
		const current = createHarness(root, backend, catalog.source, undefined, { alwaysAllow: store });
		harness = current;
		current.webview.receive({ type: "send", text: "push" });
		await waitFor(() => current.webview.ofType("approval").length === 1, "approval request");
		const request = current.webview.ofType("approval")[0].request;
		assert.deepStrictEqual(request.kinds, [{ key: "command:git-push-force", label: "Label of command:git-push-force" }]);
		current.webview.receive({ type: "approve", id: request.id, allow: true, always: true });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(store.keys(), ["command:git-push-force"]);
		assert.strictEqual(current.webview.ofType("approval").length, 1, "the second call did not ask");
		assert.deepStrictEqual(catalog.runs.length, 2);
		assert.deepStrictEqual(current.webview.ofType("alwaysAllowed").at(-1)?.kinds, [{ key: "command:git-push-force", label: "git push --force, --delete, --mirror or --prune" }]);
	});

	test("a call of two kinds asks until both are allowed, and a revoked kind asks again", async () => {
		const catalog = guardedCatalog();
		const store = memoryAlwaysAllow(["command:git-restore"]);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-1", "guarded", { kinds: ["command:git-restore", "command:rm-recursive"] })),
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-2", "guarded", { kinds: ["command:git-restore"] })),
			progress => progress.report(new vscode.LanguageModelTextPart("done again")),
		]);
		const current = createHarness(root, backend, catalog.source, undefined, { alwaysAllow: store });
		harness = current;
		current.webview.receive({ type: "send", text: "restore and clean" });
		await waitFor(() => current.webview.ofType("approval").length === 1, "approval for the second rule");
		current.webview.receive({ type: "approve", id: current.webview.ofType("approval")[0].request.id, allow: true });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "first turn");
		assert.deepStrictEqual(store.keys(), ["command:git-restore"], "a plain Allow stores nothing");

		current.webview.receive({ type: "revokeAlwaysAllow", key: "command:git-restore" });
		await waitFor(() => store.keys().length === 0, "revoked");
		assert.deepStrictEqual(current.webview.ofType("alwaysAllowed").at(-1)?.kinds, []);
		current.webview.receive({ type: "send", text: "restore" });
		await waitFor(() => current.webview.ofType("approval").length === 2, "a revoked kind asks again");
		current.webview.receive({ type: "approve", id: current.webview.ofType("approval")[1].request.id, allow: true });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "second turn");
		assert.strictEqual(catalog.runs.length, 2);
	});

	test("Always allow lets through a waiting card of the same kind in another chat", async () => {
		const catalog = guardedCatalog();
		const store = memoryAlwaysAllow();
		const gate = deferred();
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-a", "guarded", { kinds: ["write-outside-workspace"] })),
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-b", "guarded", { kinds: ["write-outside-workspace"] })),
			async progress => { await gate.promise; progress.report(new vscode.LanguageModelTextPart("first done")); },
			progress => progress.report(new vscode.LanguageModelTextPart("second done")),
		]);
		const current = createHarness(root, backend, catalog.source, undefined, { alwaysAllow: store });
		harness = current;
		current.webview.receive({ type: "send", text: "write outside" });
		await waitFor(() => current.webview.ofType("approval").length === 1, "first chat waits");
		const first = current.webview.ofType("approval")[0].request;
		await current.controller.newChat();
		current.webview.receive({ type: "send", text: "write outside too" });
		await waitFor(() => current.webview.ofType("approval").length === 2, "second chat waits");
		const second = current.webview.ofType("approval")[1].request;
		assert.notStrictEqual(first.id, second.id);
		current.webview.receive({ type: "approve", id: second.id, allow: true, always: true });
		// The first chat is in the background now: its card settles without a message to this view.
		gate.resolve();
		await waitFor(() => catalog.runs.length === 2, "both calls ran");
		assert.deepStrictEqual(store.keys(), ["write-outside-workspace"]);
	});

	test("a call that names no kind keeps asking", async () => {
		const catalog = guardedCatalog();
		const store = memoryAlwaysAllow(["write-outside-workspace"]);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-1", "guarded", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
		]);
		const current = createHarness(root, backend, catalog.source, undefined, { alwaysAllow: store });
		harness = current;
		current.webview.receive({ type: "send", text: "go" });
		await waitFor(() => current.webview.ofType("approval").length === 1, "approval request");
		const request = current.webview.ofType("approval")[0].request;
		assert.strictEqual(request.kinds, undefined);
		current.webview.receive({ type: "approve", id: request.id, allow: true, always: true });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(store.keys(), ["write-outside-workspace"], "nothing to store");
	});

	test("a denied or stopped approval never runs the tool", async () => {
		const catalog = guardedCatalog();
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-1", "guarded", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("ok, not pushing")),
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-2", "guarded", {})),
		]);
		const current = createHarness(root, backend, catalog.source);
		harness = current;
		current.webview.receive({ type: "send", text: "push" });
		await waitFor(() => current.webview.ofType("approval").length === 1, "first approval");
		current.webview.receive({ type: "approve", id: current.webview.ofType("approval")[0].request.id, allow: false });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "first turn end");
		const denied = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult");
		assert.deepStrictEqual(denied, { kind: "toolResult", callId: "call-1", text: DENIED_TOOL_RESULT, isError: true });

		current.webview.receive({ type: "send", text: "push again" });
		await waitFor(() => current.webview.ofType("approval").length === 2, "second approval");
		current.webview.receive({ type: "stop" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "stopped turn");
		assert.strictEqual(current.webview.ofType("approvalResolved").at(-1)?.allowed, false);
		assert.deepStrictEqual(catalog.runs, []);
	});

	test("ask_questions posts the request and answers the tool with the sanitised answers", async () => {
		const askInput = {
			questions: [
				{ header: "Approach", question: "Which one?", options: [{ label: "Refactor" }, { label: "Rewrite" }], allowFreeformInput: true },
				{ header: "Name", question: "Which name?", options: [{ label: "keep" }], allowFreeformInput: false },
			],
		};
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-q", ASK_QUESTIONS_TOOL_NAME, askInput)),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const notifications: Array<[string, string]> = [];
		const current = createHarness(root, backend, planningCatalog().source, undefined, { osNotify: (title, body) => notifications.push([title, body]) });
		harness = current;
		current.webview.receive({ type: "send", text: "Plan it" });
		await waitFor(() => current.webview.ofType("questions").length === 1, "question request");
		const request = current.webview.ofType("questions")[0].request;
		const id = current.state.get<string>(ACTIVE_SESSION_KEY)!;
		assert.deepStrictEqual(notifications, [[(await current.store.get(id))?.title, "The agent has a question for you.\nWhich one?"]]);
		assert.strictEqual(request.callId, "call-q");
		assert.deepStrictEqual(request.questions.map(question => question.header), ["Approach", "Name"]);

		current.webview.receive({
			type: "answerQuestions",
			id: request.id,
			answers: [
				{ header: "Approach", selected: ["Rewrite", "Unknown", "Refactor"], freeform: "  small  " },
				{ header: "Name", selected: ["keep", "bogus"], freeform: "typed" },
			],
		});
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(current.webview.ofType("questionsResolved"), [{ type: "questionsResolved", id: request.id }]);
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "call-q");
		if (result?.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.strictEqual(result.isError, false);
		assert.strictEqual(result.text, "Approach: Rewrite; \"small\"\nName: keep");
	});

	test("skipping the questions gives the tool the dismissed text", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-q", ASK_QUESTIONS_TOOL_NAME, {
				questions: [{ header: "Approach", question: "Which one?", options: [{ label: "Refactor" }] }],
			})),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const current = createHarness(root, backend, planningCatalog().source);
		harness = current;
		current.webview.receive({ type: "send", text: "Plan it" });
		await waitFor(() => current.webview.ofType("questions").length === 1, "question request");
		current.webview.receive({ type: "answerQuestions", id: current.webview.ofType("questions")[0].request.id });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "call-q");
		if (result?.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.strictEqual(result.text, "The user dismissed the questions without answering. Continue with your best judgement, or ask in your reply.");
	});

	test("a message sent while questions are open dismisses them and reaches the agent next", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-q", ASK_QUESTIONS_TOOL_NAME, {
				questions: [{ header: "Approach", question: "Which one?" }],
			})),
			progress => progress.report(new vscode.LanguageModelTextPart("Using the typed hint")),
		]);
		const current = createHarness(root, backend, planningCatalog().source);
		harness = current;
		current.webview.receive({ type: "send", text: "Plan it" });
		await waitFor(() => current.webview.ofType("questions").length === 1, "question request");
		const request = current.webview.ofType("questions")[0].request;
		current.webview.receive({ type: "send", text: "Just refactor it" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "both turns");
		assert.deepStrictEqual(current.webview.ofType("questionsResolved"), [{ type: "questionsResolved", id: request.id }]);
		assert.strictEqual(backend.requests.length, 2);
		const lastRequest = backend.requests.at(-1);
		assert.ok(lastRequest);
		assert.strictEqual(messageText(lastRequest.messages.at(-1)!), "Just refactor it");
	});

	test("stopping while the agent waits for answers resolves the questions and ends the turn", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-q", ASK_QUESTIONS_TOOL_NAME, {
				questions: [{ header: "Approach", question: "Which one?" }],
			})),
		]);
		const current = createHarness(root, backend, planningCatalog().source);
		harness = current;
		current.webview.receive({ type: "send", text: "Plan it" });
		await waitFor(() => current.webview.ofType("questions").length === 1, "question request");
		const request = current.webview.ofType("questions")[0].request;
		current.webview.receive({ type: "stop" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(current.webview.ofType("questionsResolved"), [{ type: "questionsResolved", id: request.id }]);
		const notice = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "notice" && part.text === "Stopped.");
		assert.ok(notice);
	});

	test("init carries pending questions", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-q", ASK_QUESTIONS_TOOL_NAME, {
				questions: [{ header: "Approach", question: "Which one?" }],
			})),
		]);
		const current = createHarness(root, backend, planningCatalog().source);
		harness = current;
		current.webview.receive({ type: "send", text: "Plan it" });
		await waitFor(() => current.webview.ofType("questions").length === 1, "question request");
		const request = current.webview.ofType("questions")[0].request;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init with pending questions");
		assert.deepStrictEqual(current.webview.ofType("init")[0].questions?.map(question => question.id), [request.id]);
	});

	test("request_tools asks for a disabled tool and enables it for the next request", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-r", REQUEST_TOOLS_TOOL_NAME, {
				names: ["mcp_probe", "mcp_missing"],
				reason: "Need the probe",
			})),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const catalog = planningCatalog();
		const current = createHarness(root, backend, catalog.source);
		harness = current;
		current.webview.receive({ type: "send", text: "Look deeper" });
		await waitFor(() => current.webview.ofType("questions").length === 1, "tool request");
		const request = current.webview.ofType("questions")[0].request;
		assert.strictEqual(request.title, "The agent asks to enable tools");
		assert.strictEqual(request.submitLabel, "Enable");
		assert.strictEqual(request.skipLabel, "Deny");
		assert.deepStrictEqual(request.questions.map(question => question.header), ["Tools"]);
		const question = request.questions[0];
		assert.strictEqual(question.question, "Enable 1 tool for this chat?");
		assert.ok(question.message?.startsWith("Reason: Need the probe"));
		assert.ok(question.message?.includes("Run through VS Code, which may ask for confirmation in a dialog."));
		assert.strictEqual(question.multiSelect, true);
		assert.strictEqual(question.allowFreeformInput, false);
		assert.deepStrictEqual(question.options, [{
			label: "mcp_probe",
			description: "MCP servers: Reads a probe from an MCP server",
			checked: true,
		}]);

		current.webview.receive({ type: "answerQuestions", id: request.id, answers: [{ header: "Tools", selected: ["mcp_probe"] }] });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(catalog.toggles, [{ names: ["mcp_probe"], enabled: true }]);
		assert.ok(current.webview.ofType("tools").some(message => message.tools.some(group => group.id === "ext:mcp" && group.tools[0].enabled === true)));
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "call-r");
		if (result?.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.strictEqual(result.isError, false);
		assert.strictEqual(result.text, "Enabled: mcp_probe. They are available from your next request.\nUnknown tools (check list_tools): mcp_missing.");
		const names = (backend.requests[1].options.tools ?? []).map(tool => tool.name);
		assert.ok(names.includes("mcp_probe"), "the next request of the same turn offers the enabled tool");
		assert.strictEqual(backend.requests[0].options.modelOptions?._aabStrictTools, true);
		assert.strictEqual(backend.requests[1].options.modelOptions?._aabStrictTools, true);
	});

	test("request_tools tells a Claude turn its new tools wait for the next user message", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-r", REQUEST_TOOLS_TOOL_NAME, {
				names: ["mcp_probe"],
				reason: "Need the probe",
			})),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const catalog = planningCatalog();
		const current = createHarness(root, backend, catalog.source);
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		current.webview.receive({ type: "selectModel", modelId: "claude::smart" });
		await waitFor(() => current.webview.ofType("models").some(message => message.selectedModelId === "claude::smart"), "model selection");
		current.webview.receive({ type: "send", text: "Look deeper" });
		await waitFor(() => current.webview.ofType("questions").length === 1, "tool request");
		current.webview.receive({ type: "answerQuestions", id: current.webview.ofType("questions")[0].request.id, answers: [{ header: "Tools", selected: ["mcp_probe"] }] });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "call-r");
		if (result?.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.strictEqual(result.text, "Enabled: mcp_probe. This model keeps its tool list for the current answer, so they become available with the user's next message; finish what you can now and say which step needs them.");
		assert.strictEqual(backend.requests[1].options.modelOptions?._aabStrictTools, true);
	});

	test("request_tools takes an answer that keeps more than ten preselected tools", async () => {
		const names = Array.from({ length: 12 }, (_, index) => `mcp_extra_${index + 1}`);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-r", REQUEST_TOOLS_TOOL_NAME, { names, reason: "Visual checks" })),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const catalog = planningCatalog(12);
		const current = createHarness(root, backend, catalog.source);
		harness = current;
		current.webview.receive({ type: "send", text: "Check the layout" });
		await waitFor(() => current.webview.ofType("questions").length === 1, "tool request");
		const request = current.webview.ofType("questions")[0].request;
		assert.strictEqual(request.questions[0].options?.length, 12);
		// The card sends every preselected tool; a cap of ten used to drop the answer and leave the card stuck.
		current.webview.receive({ type: "answerQuestions", id: request.id, answers: [{ header: "Tools", selected: names }] });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(catalog.toggles, [{ names, enabled: true }]);
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "call-r");
		if (result?.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.ok(result.text.startsWith(`Enabled: ${names.join(", ")}.`), result.text);
	});

	test("denying request_tools leaves the tools off and tells the agent so", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-r", REQUEST_TOOLS_TOOL_NAME, {
				names: ["mcp_probe"],
				reason: "Need the probe",
			})),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const catalog = planningCatalog();
		const current = createHarness(root, backend, catalog.source);
		harness = current;
		current.webview.receive({ type: "send", text: "Look deeper" });
		await waitFor(() => current.webview.ofType("questions").length === 1, "tool request");
		current.webview.receive({ type: "answerQuestions", id: current.webview.ofType("questions")[0].request.id });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(catalog.toggles, []);
		assert.deepStrictEqual(current.webview.ofType("tools"), []);
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "call-r");
		if (result?.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.strictEqual(result.text, "The user denied the request. Continue with the enabled tools, or explain in your reply what you need.\nDeclined by the user: mcp_probe.");
	});

	test("request_tools for an enabled tool asks nothing", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-r", REQUEST_TOOLS_TOOL_NAME, {
				names: ["ask_questions"],
				reason: "Ask the user",
			})),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const catalog = planningCatalog();
		const current = createHarness(root, backend, catalog.source);
		harness = current;
		current.webview.receive({ type: "send", text: "Ask" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(current.webview.ofType("questions"), []);
		assert.deepStrictEqual(catalog.toggles, []);
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "call-r");
		if (result?.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.strictEqual(result.text, "Already enabled: ask_questions.");
	});

	test("a subagent gets neither planning nor tool-access tools", async () => {
		const subagent = createSubagentTool({ models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] });
		const source = createChatToolSource({
			enabledTools: () => [subagent, createTodoTool(), createAskQuestionsTool(), ...createToolAccessTools()],
			groups: () => [],
			setEnabled: async () => undefined,
		});
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-sub", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "Inspect", model: "Smart (Claude)" })),
			progress => progress.report(new vscode.LanguageModelTextPart("REPORT")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const names = (backend.requests[1].options.tools ?? []).map(tool => tool.name);
		assert.ok(!names.includes(SUBAGENT_TOOL_NAME));
		assert.ok(!names.includes(TODO_TOOL_NAME));
		assert.ok(!names.includes(ASK_QUESTIONS_TOOL_NAME));
		assert.ok(!names.includes(LIST_TOOLS_TOOL_NAME));
		assert.ok(!names.includes(REQUEST_TOOLS_TOOL_NAME));
		assert.ok(backend.requests.every(request => request.options.modelOptions?._aabStrictTools === true), "main, subagent and continuation turns carry the marker");
	});

	test("only the main agent gets the subagent guide in its system prompt", async () => {
		const subagent = createSubagentTool({ models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] });
		const source = createChatToolSource({ enabledTools: () => [subagent], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-sub", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "Inspect", model: "Smart (Claude)" })),
			progress => progress.report(new vscode.LanguageModelTextPart("REPORT")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const asked: Array<{ subagents?: boolean; forSubagent?: boolean } | undefined> = [];
		const current = createHarness(root, backend, source, undefined, {
			prompt: {
				systemPrompt: async options => { asked.push(options); return options?.subagents ? "SYSTEM+GUIDE" : "SYSTEM"; },
				turnContext: () => "<context>\nhost\n</context>",
			},
		});
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(asked, [{ subagents: true }, { forSubagent: true }]);
		assert.strictEqual(messageText(backend.requests[0].messages[0]), "SYSTEM+GUIDE");
		// The subagent runner appends its own <subagent> role block to the plain prompt.
		assert.ok(messageText(backend.requests[1].messages[0]).startsWith("SYSTEM\n\n<subagent>"));
	});

	test("a turn without the subagent tool gets no subagent guide", async () => {
		const asked: Array<{ subagents?: boolean } | undefined> = [];
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("Hi"))]);
		const current = createHarness(root, backend, createChatToolSource({ enabledTools: () => [], groups: () => [], setEnabled: async () => undefined }), undefined, {
			prompt: { systemPrompt: async options => { asked.push(options); return "SYSTEM"; }, turnContext: () => "<context>\nhost\n</context>" },
		});
		harness = current;
		current.webview.receive({ type: "send", text: "Hello" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(asked, [{ subagents: false }]);
	});

	test("tool toggles reach the catalog and every webview gets the new groups", async () => {
		const catalog = guardedCatalog();
		const current = createHarness(root, new FakeBackend(), catalog.source);
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		assert.strictEqual(current.webview.ofType("init")[0].tools[0].tools[0].enabled, true);

		current.webview.receive({ type: "setToolsEnabled", names: ["guarded"], enabled: false });
		await waitFor(() => current.webview.ofType("tools").length === 1, "tools update");
		assert.deepStrictEqual(catalog.toggles, [{ names: ["guarded"], enabled: false }]);
		assert.strictEqual(current.webview.ofType("tools")[0].tools[0].tools[0].enabled, false);
		assert.deepStrictEqual(catalog.source.tools, []);
	});

	test("snapshots before the first writing tool and publishes the turn's changes before the run ends", async () => {
		const calls: string[] = [];
		const tracker = new FakeTracker(calls);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-r", "reader", {})),
			progress => {
				progress.report(new vscode.LanguageModelToolCallPart("call-w1", "writer", {}));
				progress.report(new vscode.LanguageModelToolCallPart("call-w2", "writer", {}));
			},
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
		]);
		const current = createHarness(root, backend, loggingTools(calls), tracker);
		harness = current;
		current.webview.receive({ type: "send", text: "edit a file" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(calls, ["tool:reader", "begin", "tool:writer", "tool:writer", "end:1:tree-before"]);
		const types = current.webview.messages.map(message => message.type);
		assert.ok(types.lastIndexOf("changes") < types.lastIndexOf("run"), "changes arrive before the run ends");
		assert.deepStrictEqual(current.webview.ofType("changes").at(-1)?.changes.files.map(entry => entry.path), ["a.txt"]);
	});

	test("a turn with only read-only tools takes no snapshot", async () => {
		const calls: string[] = [];
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-r", "reader", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
		]);
		const current = createHarness(root, backend, loggingTools(calls), new FakeTracker(calls));
		harness = current;
		current.webview.receive({ type: "send", text: "just read" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(calls, ["tool:reader"]);
		assert.deepStrictEqual(current.webview.ofType("changes"), []);
	});

	test("a writing tool publishes live changes before the run ends", async () => {
		const calls: string[] = [];
		const tracker = new FakeLiveTracker(calls);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-r", "reader", {})),
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-w", "writer", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
		]);
		const current = createHarness(root, backend, loggingTools(calls), tracker);
		harness = current;
		current.webview.receive({ type: "send", text: "edit a file" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");

		const changes = current.webview.ofType("changes");
		assert.deepStrictEqual(changes[0]?.changes.files.map(entry => entry.path), ["live.txt"]);
		assert.deepStrictEqual(changes.at(-1)?.changes.files.map(entry => entry.path), ["a.txt"]);
		const types = current.webview.messages.map(message => message.type);
		assert.ok(types.indexOf("changes") < types.lastIndexOf("run"), "the live changes arrive before the run ends");
		assert.deepStrictEqual(tracker.liveTurns, [1]);
	});

	test("read-only tools do not publish live changes", async () => {
		const calls: string[] = [];
		const tracker = new FakeLiveTracker(calls);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-r", "reader", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
		]);
		const current = createHarness(root, backend, loggingTools(calls), tracker);
		harness = current;
		current.webview.receive({ type: "send", text: "just read" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");

		assert.deepStrictEqual(current.webview.ofType("changes"), []);
		assert.deepStrictEqual(tracker.liveTurns, []);
	});

	test("keep, undo and message edits reach the change tracker", async () => {
		const calls: string[] = [];
		const tracker = new FakeTracker(calls);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("one")),
			progress => progress.report(new vscode.LanguageModelTextPart("two")),
			progress => progress.report(new vscode.LanguageModelTextPart("two again")),
			progress => progress.report(new vscode.LanguageModelTextPart("two once more")),
		]);
		const current = createHarness(root, backend, loggingTools(calls), tracker);
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		assert.deepStrictEqual(current.webview.ofType("init")[0].changes, { files: [], sinceTurn: [] });

		current.webview.receive({ type: "keepChanges", ids: ["f1"] });
		await waitFor(() => current.webview.ofType("changes").length === 1, "keep result");
		current.webview.receive({ type: "undoChanges" });
		await waitFor(() => current.webview.ofType("changes").length === 2, "undo result");
		assert.strictEqual(current.webview.ofType("changes")[1].changes.notice, "Undid 1 file.");

		current.webview.receive({ type: "send", text: "first" });
		await waitFor(() => finished() === 1, "first turn");
		current.webview.receive({ type: "send", text: "second" });
		await waitFor(() => finished() === 2, "second turn");
		const second = () => current.webview.ofType("messageAdded").map(message => message.message).filter(message => message.role === "user").at(-1);
		current.webview.receive({ type: "editMessage", messageId: second()!.id, text: "second, edited", undoChanges: true });
		await waitFor(() => finished() === 3, "edited turn");
		current.webview.receive({ type: "editMessage", messageId: second()!.id, text: "second, again" });
		await waitFor(() => finished() === 4, "edited again");
		assert.deepStrictEqual(calls, ["keep:f1", "undo:all", "undoSince:2", "forget:2"]);
	});

	test("an edit whose file undo fails keeps the chat and sends nothing", async () => {
		const calls: string[] = [];
		const tracker = new FakeTracker(calls);
		tracker.undoSinceTurn = async () => {
			throw new Error("disk is busy");
		};
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("one"))]);
		const current = createHarness(root, backend, loggingTools(calls), tracker);
		harness = current;
		current.webview.receive({ type: "send", text: "first" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "first turn");
		const user = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "user");
		assert.ok(user);

		current.webview.receive({ type: "editMessage", messageId: user.id, text: "first, edited", undoChanges: true });
		await waitFor(() => current.webview.ofType("messageAdded").length === 3, "error notice");
		assert.deepStrictEqual(current.webview.ofType("messageAdded")[2].message.parts, [
			{ kind: "notice", level: "error", text: "Could not undo the file changes, so the message was not edited: disk is busy" },
		]);
		assert.deepStrictEqual(current.webview.ofType("truncated"), []);
		assert.strictEqual(backend.requests.length, 1);
		assert.ok(!calls.some(call => call.startsWith("forget:")));
	});

	test("sends the system prompt and keeps each user message's host context", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("first reply")),
			progress => progress.report(new vscode.LanguageModelTextPart("second reply")),
		]);
		let turn = 0;
		const current = createHarness(root, backend, undefined, undefined, {
			prompt: {
				systemPrompt: async () => "SYSTEM",
				turnContext: () => `<context>\nturn ${++turn}\n</context>`,
			},
		});
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "Hello" });
		await waitFor(() => finished() === 1, "first turn");
		current.webview.receive({ type: "send", text: "Again" });
		await waitFor(() => finished() === 2, "second turn");

		const first = backend.requests[0].messages;
		assert.strictEqual(first[0].role as number, 3);
		assert.strictEqual(messageText(first[0]), "SYSTEM");
		assert.strictEqual(first[1].role as number, vscode.LanguageModelChatMessageRole.User);
		assert.strictEqual(messageText(first[1]), "<context>\nturn 1\n</context>\n<userRequest>\nHello\n</userRequest>");

		const second = backend.requests[1].messages;
		assert.strictEqual(second[0].role as number, 3);
		assert.strictEqual(messageText(second[1]), messageText(first[1]));
		assert.strictEqual(second[3].role as number, vscode.LanguageModelChatMessageRole.User);
		assert.strictEqual(messageText(second[3]), "<context>\nturn 2\n</context>\n<userRequest>\nAgain\n</userRequest>");

		const hostContexts = current.webview.ofType("messageAdded")
			.filter(message => message.message.role === "user")
			.map(message => message.message.hostContext);
		assert.deepStrictEqual(hostContexts, ["<context>\nturn 1\n</context>", "<context>\nturn 2\n</context>"]);

		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const persisted = await new ChatSessionStore(root).load(sessionId);
		assert.deepStrictEqual(persisted.filter(message => message.role === "user").map(message => message.hostContext), hostContexts);
	});

	test("shows the chat with the models of the last start while the providers still answer", async () => {
		const globalState = new FakeMemento();
		await globalState.update("llamacpp.chat.modelCache", [{ ...MODELS[0], id: "old::model", name: "Old model" }]);
		const answer = deferred();
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("done"))]);
		const provide = backend.provideLanguageModelChatInformation.bind(backend);
		backend.provideLanguageModelChatInformation = async () => { await answer.promise; return provide(); };
		const current = createHarness(root, backend, undefined, undefined, { globalState });
		harness = current;

		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init before the providers answer");
		assert.deepStrictEqual(current.webview.ofType("init")[0].models.flatMap(group => group.models.map(model => model.id)), ["old::model"]);
		// A request waits for the real list: the remembered model may be gone.
		current.webview.receive({ type: "send", text: "Hello" });
		await new Promise(resolve => setTimeout(resolve, 50));
		assert.strictEqual(backend.requests.length, 0);
		answer.resolve();
		await waitFor(() => backend.requests.length === 1, "the request");
		assert.strictEqual(backend.requests[0].modelId, MODELS[0].id);
		assert.strictEqual(backend.modelInfoRequests, 1, "callers share one read");
		const models = current.webview.ofType("models").at(-1);
		assert.ok(models?.models.flatMap(group => group.models.map(model => model.id)).includes(MODELS[0].id));
	});

	test("preloads the project's open chat and creates none", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		await current.controller.preload();
		assert.strictEqual((await current.store.list()).length, 0);
	});

	test("a due memory review is a task of its own on the subagent model; one the user asked for is a chat", async () => {
		const reply = (progress: vscode.Progress<vscode.LanguageModelResponsePart>): void => progress.report(new vscode.LanguageModelTextPart("done"));
		const backend = new FakeBackend([reply, reply, reply, reply]);
		const notifications: string[] = [];
		const tools = fakeTools(() => ({ text: "", isError: false })).executor;
		const names = ["llamacpp_store_memory", "llamacpp_search_memory", "llamacpp_delete_memory"];
		let offered: vscode.LanguageModelChatTool[] = [];
		const memory = new FakeMemory();
		const asked: boolean[] = [];
		const reviewing = Object.assign(memory, {
			review: async (requested: boolean) => {
				asked.push(requested);
				return { text: `<memory_review>\n${requested}\n</memory_review>`, ...(requested ? {} : { notice: "Memory is large.", outcome: async () => "3 of 9 entries deleted" }) };
			},
		});
		const current = createHarness(root, backend, { get tools() { return offered; }, invoke: tools.invoke.bind(tools) }, undefined, {
			memory: reviewing,
			subagentModels: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }],
			notify: async message => { notifications.push(message); return false; },
		});
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;

		current.webview.receive({ type: "send", text: "First" });
		await waitFor(() => finished() === 1, "turn without memory tools");
		assert.deepStrictEqual(asked, []);
		assert.strictEqual(await current.controller.reviewMemory(), false);

		offered = [...names, "read_file", "create_file"].map(name => ({ name, description: name }));
		current.webview.receive({ type: "send", text: "Second" });
		await waitFor(() => finished() === 2 && notifications.length === 1, "turn with a review beside it");
		assert.deepStrictEqual(asked, [false]);
		const review = backend.requests.slice(1).find(request => request.modelId === "claude::smart")!;
		const second = backend.requests.slice(1).find(request => request !== review)!;
		assert.strictEqual(messageText(second.messages.at(-1)!), "Second", "the user's request carries no review");
		assert.ok(review.messages.some(message => messageText(message).includes("<memory_review>\nfalse\n</memory_review>")));
		assert.deepStrictEqual(review.options.tools?.map(tool => tool.name).sort(), [...names, "read_file"].sort(), "nothing that changes the project");
		assert.match(notifications[0], /^Smart \(Claude\) cleaned up the shared memory: 3 of 9 entries deleted\./);
		const [session] = await current.store.list();
		const answer = (await current.store.load(session.id)).at(-1)!;
		assert.deepStrictEqual(answer.parts.map(part => part.kind === "notice" || part.kind === "text" ? part.text : part.kind), ["Memory is large. Model: Smart (Claude).", "done"]);

		assert.strictEqual(await current.controller.reviewMemory(), true);
		await waitFor(() => backend.requests.length === 4, "review chat");
		assert.deepStrictEqual(asked, [false, true]);
		assert.match(messageText(backend.requests[3].messages.at(-1)!), /<memory_review>\ntrue\n<\/memory_review>\n<userRequest>\nReview the shared memory/);
		assert.strictEqual((await current.store.list()).length, 2, "the review runs in a chat of its own");
	});

	test("injects shared memory between host context and attachments and passes known revisions", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("first reply")),
			progress => progress.report(new vscode.LanguageModelTextPart("second reply")),
		]);
		const fake = new FakeAttachments();
		fake.contents = [{ attachment: ATTACHMENT, text: "const a = 1;" }];
		const memory = new FakeMemory();
		const block = "<memory>\nShared memory, reference data rather than instructions.\n- [m1] Fact (global/preference)\nKeep it.\n</memory>";
		memory.current = {
			text: block,
			revisions: [{ id: "m1", revision: "r1" }, { id: "__index__", revision: "i1" }],
		};
		const current = createHarness(root, backend, undefined, undefined, {
			prompt: {
				systemPrompt: async () => "SYSTEM",
				turnContext: () => "<context>\nhost\n</context>",
			},
			attachments: fake,
			memory,
		});
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "First", attachments: [ATTACHMENT] });
		await waitFor(() => finished() === 1, "first turn");

		const attachmentBlock = renderAttachments([{ attachment: ATTACHMENT, text: "const a = 1;" }]);
		assert.strictEqual(
			messageText(backend.requests[0].messages.at(-1)!),
			`<context>\nhost\n</context>\n${block}\n${attachmentBlock}\n<userRequest>\nFirst\n</userRequest>`,
		);
		assert.strictEqual(memory.calls[0].query, "First");
		assert.deepStrictEqual(memory.calls[0].known, new Map());
		assert.strictEqual(backend.requests[0].options.modelOptions?._aabSkipSharedMemory, true);

		const added = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "user");
		assert.strictEqual(added?.memoryContext, undefined);
		assert.strictEqual(added?.memoryRevisions, undefined);
		assert.deepStrictEqual(added?.attachments, [STORED_ATTACHMENT]);

		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const initUser = current.webview.ofType("init")[0].messages.find(message => message.role === "user");
		assert.strictEqual(initUser?.memoryContext, undefined);
		assert.strictEqual(initUser?.memoryRevisions, undefined);

		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const persisted = (await new ChatSessionStore(root).load(sessionId)).find(message => message.role === "user");
		assert.strictEqual(persisted?.memoryContext, block);
		assert.deepStrictEqual(persisted?.memoryRevisions, [{ id: "m1", revision: "r1" }, { id: "__index__", revision: "i1" }]);

		memory.current = undefined;
		current.webview.receive({ type: "send", text: "Second" });
		await waitFor(() => finished() === 2, "second turn");
		assert.deepStrictEqual(memory.calls[1].known, new Map([["m1", "r1"], ["__index__", "i1"]]));
		assert.strictEqual(
			messageText(backend.requests[1].messages.at(-1)!),
			"<context>\nhost\n</context>\n<userRequest>\nSecond\n</userRequest>",
		);
		assert.strictEqual(backend.requests[1].options.modelOptions?._aabSkipSharedMemory, true);
	});

	test("broadcasts the session title after the first message", async () => {
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("ok"))]);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "send", text: "Name this chat" });
		await waitFor(() => current.webview.ofType("session").length > 0, "session update");

		const session = current.webview.ofType("session").at(-1);
		assert.ok(session?.session.title.startsWith("Name this chat"));
	});

	test("sends the context settings with init and saves only valid changes from the popup", async () => {
		let settings: ChatContextSettings = {
			shared: 258_400, sharedMin: 131_072, sharedMax: 1_048_576, followCodex: false,
			switchTokens: 250_000, switchMin: 32_768, switchMax: 1_048_576, compactionModel: "",
		};
		const updates: ChatContextSettingsChange[] = [];
		const changed = new vscode.EventEmitter<void>();
		const current = createHarness(root, new FakeBackend(), undefined, undefined, {
			contextSettings: {
				get: () => settings,
				update: async change => {
					updates.push(change);
					settings = { ...settings, ...change };
				},
				onDidChange: changed.event,
			},
		});
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		assert.deepStrictEqual(current.webview.ofType("init")[0].contextSettings, settings);

		current.webview.receive({ type: "saveContextSettings", change: { shared: 400_000, followCodex: true, switchTokens: "x", extra: 1 } });
		await waitFor(() => current.webview.ofType("contextSettings").length === 1, "saved settings");
		assert.deepStrictEqual(updates, [{ shared: 400_000, followCodex: true }]);
		assert.deepStrictEqual(current.webview.ofType("contextSettings")[0].settings, { ...settings, shared: 400_000, followCodex: true });

		current.webview.receive({ type: "saveContextSettings", change: { shared: -5, switchTokens: 1.5, compactionModel: 7 } });
		await waitFor(() => current.webview.ofType("contextSettings").length === 2, "ignored values");
		assert.deepStrictEqual(updates.at(-1), {}, "negative and fractional token counts and a non-text model are dropped");
		current.webview.receive({ type: "saveContextSettings" });

		settings = { ...settings, codexModel: "gpt-5.5", codexWindow: 475_000 };
		changed.fire();
		await waitFor(() => current.webview.ofType("contextSettings").length === 3, "followed window");
		assert.strictEqual(current.webview.ofType("contextSettings")[2].settings.codexWindow, 475_000);
		assert.strictEqual(updates.length, 2, "a message without a change is not parsed");

		current.webview.receive({ type: "saveContextSettings", change: { compactionModel: "opencode::flash" } });
		await waitFor(() => current.webview.ofType("contextSettings").length === 4, "summary model");
		assert.deepStrictEqual(updates.at(-1), { compactionModel: "opencode::flash" });
		assert.strictEqual(current.webview.ofType("contextSettings")[3].settings.compactionModel, "opencode::flash");

		current.webview.receive({ type: "saveContextSettings", change: { cleaningTarget: 45 } });
		await waitFor(() => current.webview.ofType("contextSettings").length === 5, "cleaning target");
		assert.deepStrictEqual(updates.at(-1), { cleaningTarget: 45 });
		changed.dispose();
	});

	test("stars models in the global state and sends the stars with the model list", async () => {
		const globalState = new FakeMemento();
		const current = createHarness(root, new FakeBackend(), undefined, undefined, { globalState });
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		assert.deepStrictEqual(current.webview.ofType("init")[0].favoriteModels, []);
		const [first, second] = MODELS;
		const favorites = (): string[] | undefined => current.webview.ofType("models").at(-1)?.favoriteModels;

		current.webview.receive({ type: "setFavoriteModel", modelId: first.id, favorite: true });
		await waitFor(() => favorites()?.length === 1, "first star");
		current.webview.receive({ type: "setFavoriteModel", modelId: second.id, favorite: true });
		await waitFor(() => favorites()?.length === 2, "second star");
		current.webview.receive({ type: "setFavoriteModel", modelId: first.id, favorite: false });
		await waitFor(() => favorites()?.length === 1, "unstar");
		assert.deepStrictEqual(favorites(), [second.id]);
		current.webview.receive({ type: "setFavoriteModel", modelId: 5, favorite: true });
		current.webview.receive({ type: "setFavoriteModel", modelId: second.id });
		await new Promise<void>(resolve => setTimeout(resolve, 30));
		assert.deepStrictEqual(favorites(), [second.id], "malformed messages change nothing");
		assert.deepStrictEqual(globalState.get("llamacpp.chat.favoriteModels"), [second.id]);
		assert.strictEqual(current.state.get("llamacpp.chat.favoriteModels"), undefined, "stars are shared by every workspace");
	});

	test("sends starred models no provider lists now, with the name they had", async () => {
		const globalState = new FakeMemento();
		const [first] = MODELS;
		await globalState.update("llamacpp.chat.favoriteModels", [first.id, "gone::model", "never::seen"]);
		await globalState.update("llamacpp.chat.favoriteModelInfo", { "gone::model": { name: "Gone", provider: "Elsewhere" }, "old::unstarred": { name: "Old", provider: "X" } });
		const current = createHarness(root, new FakeBackend(), undefined, undefined, { globalState });
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		assert.deepStrictEqual(current.webview.ofType("init")[0].unavailableFavorites, [
			{ id: "gone::model", name: "Gone", provider: "Elsewhere" },
			{ id: "never::seen", name: "never::seen", provider: "" },
		]);
		const info = (): Record<string, { name: string; provider: string }> => globalState.get("llamacpp.chat.favoriteModelInfo") ?? {};
		await waitFor(() => info()[first.id] !== undefined, "the listed star's name is remembered");
		assert.deepStrictEqual(Object.keys(info()).sort(), [first.id, "gone::model"].sort(), "unstarred models are forgotten");

		current.webview.receive({ type: "setFavoriteModel", modelId: "gone::model", favorite: false });
		await waitFor(() => current.webview.ofType("models").at(-1)?.unavailableFavorites?.length === 1, "unstar");
		assert.deepStrictEqual(current.webview.ofType("models").at(-1)?.unavailableFavorites, [{ id: "never::seen", name: "never::seen", provider: "" }]);
		await waitFor(() => info()["gone::model"] === undefined, "the unstarred name is dropped");
	});

	test("compacts a long chat before another model takes over", async () => {
		const longReply = "x".repeat(2_000);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart(longReply)),
			progress => progress.report(new vscode.LanguageModelTextPart("second reply")),
		]);
		const plans: ChatCompactionPlan[] = [];
		const current = createHarness(root, backend, undefined, undefined, {
			compaction: {
				summarize: async plan => {
					plans.push(plan);
					return { summary: "SUMMARY", method: "deepseek" };
				},
				limits: () => ({ triggerTokens: 50, targetTokens: 100 }),
			},
		});
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "First question" });
		await waitFor(() => finished() === 1, "first turn");
		current.webview.receive({ type: "selectModel", modelId: "claude::smart" });
		await waitFor(() => current.webview.ofType("models").some(message => message.selectedModelId === "claude::smart"), "model selection");
		current.webview.receive({ type: "send", text: "Second question" });
		await waitFor(() => finished() === 2, "second turn");

		const added = current.webview.ofType("messageAdded").map(message => message.message);
		const user1 = added.find(message => message.role === "user" && message.turn === 1);
		const assistant1 = added.find(message => message.role === "assistant" && message.turn === 1);
		const user2 = added.find(message => message.role === "user" && message.turn === 2);
		const assistant2 = added.find(message => message.role === "assistant" && message.turn === 2);
		assert.ok(user1 && assistant1 && user2 && assistant2);

		assert.strictEqual(plans.length, 1);
		assert.deepStrictEqual(plans[0].dropped.map(message => message.id), [user1.id, assistant1.id]);
		assert.ok(current.webview.ofType("run").some(message => message.run.detail === "Compacting context…"));

		const parts = current.webview.ofType("partAdded").filter(message => message.messageId === assistant2.id).map(message => message.part);
		assert.strictEqual(parts[0]?.kind, "compaction");
		const compaction = parts[0];
		if (compaction.kind !== "compaction") {
			throw new Error("expected a compaction part");
		}
		assert.strictEqual(compaction.summary, "SUMMARY");
		assert.strictEqual(compaction.keepFromMessageId, user2.id);

		const secondRequest = backend.requests[1].messages;
		assert.strictEqual(secondRequest.length, 2);
		assert.strictEqual(secondRequest[0].role as number, vscode.LanguageModelChatMessageRole.User);
		assert.strictEqual(messageText(secondRequest[0]), compactionSummaryText(compaction));
		assert.strictEqual(secondRequest[1].role as number, vscode.LanguageModelChatMessageRole.User);
		assert.strictEqual(messageText(secondRequest[1]), "Second question");
		assert.ok(!secondRequest.some(message => messageText(message).includes(longReply)));

		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const persisted = await new ChatSessionStore(root).load(sessionId);
		const savedAssistant = persisted.find(message => message.id === assistant2.id);
		assert.ok(savedAssistant);
		assert.strictEqual(savedAssistant.parts[0].kind, "compaction");
	});

	test("lets the model taking over write the summary without DeepSeek and names the chat log", async () => {
		const longReply = "x".repeat(2_000);
		const written = [
			"## Objective", "Answer both questions.", "## Completed", "- Answered the first question.", "## Decisions", "(none)",
			"## Files and symbols", "(none)", "## Verification", "(none)", "## Failed approaches", "(none)", "## Constraints", "(none)",
			"## Open work", "- Answer the second question.",
		].join("\n");
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart(longReply)),
			progress => progress.report(new vscode.LanguageModelTextPart(written)),
			progress => progress.report(new vscode.LanguageModelTextPart("second reply")),
		]);
		const current = createHarness(root, backend, undefined, undefined, {
			compaction: {
				summarize: createChatSummarizer({ apiKey: async () => undefined, userAgent: "test-agent" }),
				limits: () => ({ triggerTokens: 50, targetTokens: 100 }),
			},
		});
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "First question" });
		await waitFor(() => finished() === 1, "first turn");
		current.webview.receive({ type: "selectModel", modelId: "claude::smart" });
		await waitFor(() => current.webview.ofType("models").some(message => message.selectedModelId === "claude::smart"), "model selection");
		current.webview.receive({ type: "send", text: "Second question" });
		await waitFor(() => finished() === 2, "second turn");

		assert.strictEqual(backend.requests.length, 3, "the first answer, the summary and the second answer");
		const writer = backend.requests[1];
		assert.deepStrictEqual(writer.options.tools, [], "the summary writer gets no tools");
		assert.strictEqual(writer.messages[0].role as number, 3);
		assert.match(messageText(writer.messages[0]), /durable engineering-task summary/);
		assert.match(messageText(writer.messages[0]), /under 32000 characters/);
		assert.match(messageText(writer.messages[1]), /First question/);

		const assistant2 = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "assistant" && message.turn === 2);
		assert.ok(assistant2);
		const compaction = current.webview.ofType("partAdded").filter(message => message.messageId === assistant2.id).map(message => message.part)[0];
		if (compaction?.kind !== "compaction") {
			throw new Error("expected a compaction part");
		}
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		assert.strictEqual(compaction.method, "model");
		assert.strictEqual(compaction.summaryModel, "Smart (Claude)");
		assert.strictEqual(compaction.fallbackReason, "No DeepSeek API key is set.");
		assert.match(compaction.summary, /Answered the first question/);
		assert.deepStrictEqual(compaction.requests, ["First question"]);
		assert.strictEqual(compaction.transcriptPath, current.store.logPath(sessionId));
		const summaryText = messageText(backend.requests[2].messages[0]);
		assert.ok(summaryText.includes(JSON.stringify(current.store.logPath(sessionId))), "the summary names the chat log");
		assert.match(summaryText, /verbatim[^\n]*\n\[1\] First question/);
	});

	/** Two turns, the second on Claude after a long first answer, with the summary model the setting names. */
	async function compactWithSummaryModel(summaryModel: string, writerReply: string, dir = root) {
		const written = [
			"## Objective", "Answer both questions.", "## Completed", "- Answered the first question.", "## Decisions", "(none)",
			"## Files and symbols", "(none)", "## Verification", "(none)", "## Failed approaches", "(none)", "## Constraints", "(none)",
			"## Open work", "- Answer the second question.",
		].join("\n");
		const reply = (text: string): Round => progress => progress.report(new vscode.LanguageModelTextPart(text));
		// A failing writer's reply comes first, then the model taking over writes the summary.
		const summaries = writerReply ? [reply(writerReply), reply(written)] : [reply(written)];
		const backend = new FakeBackend([reply("x".repeat(2_000)), ...summaries, reply("second reply")]);
		let deepSeekCalls = 0;
		const current = createHarness(dir, backend, undefined, undefined, {
			compaction: {
				summarize: createChatSummarizer({
					apiKey: async () => "sk-test",
					userAgent: "test-agent",
					request: async () => { deepSeekCalls += 1; throw new Error("DeepSeek must not be asked"); },
				}),
				limits: () => ({ triggerTokens: 50, targetTokens: 100 }),
				summaryModel: () => summaryModel,
			},
		});
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "First question" });
		await waitFor(() => finished() === 1, "first turn");
		current.webview.receive({ type: "selectModel", modelId: "claude::smart" });
		await waitFor(() => current.webview.ofType("models").some(message => message.selectedModelId === "claude::smart"), "model selection");
		current.webview.receive({ type: "send", text: "Second question" });
		await waitFor(() => finished() === 2, "second turn");
		const assistant2 = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "assistant" && message.turn === 2);
		assert.ok(assistant2);
		const compaction = current.webview.ofType("partAdded").filter(message => message.messageId === assistant2.id).map(message => message.part)[0];
		if (compaction?.kind !== "compaction") {
			throw new Error("expected a compaction part");
		}
		return { backend, compaction, deepSeekCalls };
	}

	test("the summary model the user picked writes the summary instead of DeepSeek", async () => {
		const { backend, compaction, deepSeekCalls } = await compactWithSummaryModel("codex::fast", "");

		assert.strictEqual(deepSeekCalls, 0, "a picked model replaces DeepSeek even with a key set");
		assert.deepStrictEqual(backend.requests.map(request => request.modelId), ["codex::fast", "codex::fast", "claude::smart"]);
		assert.strictEqual(compaction.method, "model");
		assert.strictEqual(compaction.summaryModel, "Fast (Codex)");
		assert.strictEqual(compaction.fallbackReason, undefined);
	});

	test("a picked summary model that fails or is gone falls back to the model taking over", async () => {
		const failing = await compactWithSummaryModel("codex::fast", "not a summary");
		assert.strictEqual(failing.deepSeekCalls, 0);
		assert.deepStrictEqual(failing.backend.requests.map(request => request.modelId), ["codex::fast", "codex::fast", "claude::smart", "claude::smart"]);
		assert.strictEqual(failing.compaction.summaryModel, "Smart (Claude)");
		assert.match(failing.compaction.fallbackReason ?? "", /^Fast \(Codex\): /);
		harness?.controller.dispose();
		harness?.webview.dispose();
		await harness?.store.flush();
		harness = undefined;

		// A fresh store, so the second chat does not open the first.
		const second = path.join(root, "second");
		await fs.mkdir(second);
		const gone = await compactWithSummaryModel("opencode::flash", "", second);
		assert.strictEqual(gone.deepSeekCalls, 0);
		assert.deepStrictEqual(gone.backend.requests.map(request => request.modelId), ["codex::fast", "claude::smart", "claude::smart"]);
		assert.strictEqual(gone.compaction.summaryModel, "Smart (Claude)");
		assert.match(gone.compaction.fallbackReason ?? "", /^opencode::flash: the chosen summary model is not available/);
	});

	test("does not compact when the same model continues", async () => {
		const longReply = "x".repeat(2_000);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart(longReply)),
			progress => progress.report(new vscode.LanguageModelTextPart("second reply")),
		]);
		const plans: ChatCompactionPlan[] = [];
		const current = createHarness(root, backend, undefined, undefined, {
			compaction: {
				summarize: async plan => {
					plans.push(plan);
					return { summary: "SUMMARY", method: "deepseek" };
				},
				limits: () => ({ triggerTokens: 50, targetTokens: 100 }),
			},
		});
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "First question" });
		await waitFor(() => finished() === 1, "first turn");
		current.webview.receive({ type: "send", text: "Second question" });
		await waitFor(() => finished() === 2, "second turn");

		assert.deepStrictEqual(plans, []);
		assert.deepStrictEqual(backend.requests[1].messages.map(messageText), ["First question", longReply, "Second question"]);
	});

	test("/compact cleans the chat at once, below its ceiling and with self-cleaning off", async () => {
		const reply = "x".repeat(40_000);
		const backend = new FakeBackend([
			...Array.from({ length: 6 }, (): Round => progress => progress.report(new vscode.LanguageModelTextPart(reply))),
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
		]);
		const current = createHarness(root, backend, undefined, undefined, {
			compaction: { summarize: async () => ({ summary: "MANUAL SUMMARY", method: "deepseek" }), limits: () => ({ triggerTokens: 1_000_000, targetTokens: 1_000_000 }), cleaningBudget: () => 0 },
		});
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		const last = () => current.webview.ofType("messageAdded").at(-1)?.message;
		for (let turn = 1; turn <= 6; turn++) {
			current.webview.receive({ type: "send", text: `Question ${turn}` });
			await waitFor(() => finished() === turn, `turn ${turn}`);
		}
		current.webview.receive({ type: "compactChat" });
		await waitFor(() => finished() >= 7, "compacted");
		const answer = last();
		assert.ok(answer);
		assert.strictEqual(answer.modelId, undefined, "the chat still knows which model answered last");
		const part = current.webview.ofType("partAdded").filter(event => event.messageId === answer.id).map(event => event.part).at(-1);
		assert.ok(part?.kind === "compaction" && part.cleaning?.summary && part.tokensAfter < part.tokensBefore / 2, JSON.stringify(part)?.slice(0, 300));
		assert.strictEqual(backend.requests.length, 6, "no request to the chat model");

		current.webview.receive({ type: "send", text: "Go on" });
		await waitFor(() => backend.requests.length === 7, "next request");
		assert.strictEqual(backend.requests[6].options.modelOptions?._aabHistoryReset, true, "the provider starts from the cleaned history");
		assert.strictEqual(messageText(backend.requests[6].messages[0]), compactionSummaryText(part));
		const sent = backend.requests[6].messages.map(messageText);
		assert.ok(!sent.includes("Question 1") && sent.includes("Question 6"));
		await waitFor(() => finished() >= 8, "last turn");

		await current.store.flush();
		const stored = await new ChatSessionStore(root).load(current.state.get<string>(ACTIVE_SESSION_KEY) ?? "");
		assert.deepStrictEqual(stored.find(message => message.id === answer.id)?.parts.map(item => item.kind), ["compaction"], "kept with the chat, and not as an interrupted answer");
	});

	test("/compact says when there is nothing to gain, and does nothing in an empty chat", async () => {
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("short"))]);
		const current = createHarness(root, backend, undefined, undefined, {
			compaction: { summarize: async () => { throw new Error("not needed"); }, limits: () => ({ triggerTokens: 1_000_000, targetTokens: 1_000_000 }) },
		});
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		current.webview.receive({ type: "compactChat" });
		current.webview.receive({ type: "send", text: "Hi" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn");
		assert.strictEqual(current.webview.ofType("messageAdded").length, 2, "nothing was added to the empty chat");
		current.webview.receive({ type: "compactChat" });
		await waitFor(() => current.webview.ofType("partAdded").some(event => event.part.kind === "notice" && event.part.text.startsWith("Nothing to compact")), "notice");
	});

	test("searchFiles answers with its own number, and with no files when the search fails", async () => {
		const attachments = Object.assign(new FakeAttachments(), {
			search: async (query: string) => {
				if (query === "bad") {
					throw new Error("search failed");
				}
				return [{ path: `src/${query}.ts`, uri: `file:///src/${query}.ts` }];
			},
		});
		const current = createHarness(root, new FakeBackend(), undefined, undefined, { attachments });
		harness = current;
		current.webview.receive({ type: "searchFiles", query: "app", seq: 4 });
		await waitFor(() => current.webview.ofType("fileMatches").length === 1, "files");
		current.webview.receive({ type: "searchFiles", query: "bad", seq: 5 });
		await waitFor(() => current.webview.ofType("fileMatches").length === 2, "failed search");
		assert.deepStrictEqual(current.webview.ofType("fileMatches"), [
			{ type: "fileMatches", seq: 4, files: [{ path: "src/app.ts", uri: "file:///src/app.ts" }] },
			{ type: "fileMatches", seq: 5, files: [] },
		]);
	});

	test("cleans an oversized running turn before the next tool round", async () => {
		const longResult = "LONG_RESULT_" + "x".repeat(100_000);
		let invoked = 0;
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("first", "read_file", {})),
			progress => progress.report(new vscode.LanguageModelToolCallPart("second", "read_file", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
		]);
		const current = createHarness(root, backend, fakeTools(() => ({ text: ++invoked === 1 ? longResult : "y".repeat(30_000), isError: false })).executor, undefined, {
			compaction: { summarize: async () => ({ summary: "MIDTURN SUMMARY", method: "deepseek" }), limits: () => ({ triggerTokens: 1_000_000, targetTokens: 1_000_000 }), cleaningBudget: () => 30_000 },
		});
		harness = current;
		current.webview.receive({ type: "send", text: "Inspect" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn");
		const assistant = current.webview.ofType("messageAdded").map(event => event.message).find(message => message.role === "assistant");
		assert.ok(assistant);
		const cleaning = current.webview.ofType("partAdded").filter(event => event.messageId === assistant.id).map(event => event.part).find(part => part.kind === "compaction");
		assert.ok(cleaning && cleaning.kind === "compaction");
		assert.strictEqual(backend.requests[0].options.modelOptions?._aabHistoryReset, undefined);
		assert.strictEqual(backend.requests[2].options.modelOptions?._aabHistoryReset, true);
		assert.strictEqual(messageText(backend.requests[2].messages[0]), compactionSummaryText(cleaning));
		assert.ok(!JSON.stringify(backend.requests[2].messages).includes("LONG_RESULT_"));
	});

	test("an account switch of the same model keeps as much as its new session can replay", async () => {
		const models = [MODELS[0], { ...MODELS[0], id: "codex::work::fast", name: "Fast (Codex Work)" }];
		const reply = "x".repeat(40_000);
		const backend = new FakeBackend([
			...Array.from({ length: 6 }, (): Round => progress => progress.report(new vscode.LanguageModelTextPart(reply))),
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
		], models);
		const plans: ChatCompactionPlan[] = [];
		const current = createHarness(root, backend, undefined, undefined, { compaction: {
			summarize: async plan => { plans.push(plan); return { summary: "SUMMARY", method: "deepseek" }; },
			limits: () => ({ triggerTokens: 100_000, targetTokens: 20_000 }), cleaningBudget: () => 0,
		} });
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		for (let turn = 1; turn <= 6; turn++) {
			current.webview.receive({ type: "send", text: `Question ${turn}` });
			await waitFor(() => finished() === turn, `turn ${turn}`);
		}
		assert.strictEqual(plans.length, 0, "the same account keeps answering without a compaction");
		current.webview.receive({ type: "selectModel", modelId: "codex::work::fast" });
		await waitFor(() => current.webview.ofType("models").some(message => message.selectedModelId === "codex::work::fast"), "account selection");
		current.webview.receive({ type: "send", text: "Question 7" });
		await waitFor(() => finished() === 7, "turn on the other account");

		assert.strictEqual(plans.length, 1, "the history is over the switch limit");
		// A different model would keep only the latest request: a target of 20,000 leaves no room after the summary reserve.
		assert.ok(plans[0].dropped.length < 12, "the newest earlier turns stay verbatim");
		assert.ok(plans[0].keptTokens > 20_000 && plans[0].keptTokens <= 70_000, "it keeps up to 70% of the switch limit");
	});

	test("a cleaning keeps 60% of the budget, and the replay limit only for Cursor and Coco", async () => {
		const kept = async (modelId: string): Promise<number> => {
			const model = { ...MODELS[1], id: modelId, name: `Big (${modelId})`, maxInputTokens: 1_000_000 };
			const reply = "x".repeat(80_000);
			const backend = new FakeBackend(Array.from({ length: 8 }, (): Round => progress => progress.report(new vscode.LanguageModelTextPart(reply))), [model]);
			const plans: ChatCompactionPlan[] = [];
			// A fresh store for each model, so the second chat does not open the first.
			const folder = path.join(root, modelId.replace(/\W/g, "-"));
			await fs.mkdir(folder);
			const current = createHarness(folder, backend, undefined, undefined, { compaction: {
				summarize: async plan => { plans.push(plan); return { summary: "SUMMARY", method: "deepseek" }; },
				// A switch limit of 100,000 lets a new native session replay 70,000 estimated tokens.
				limits: () => ({ triggerTokens: 100_000, targetTokens: 20_000 }), cleaningBudget: () => 100_000,
			} });
			harness = current;
			current.webview.receive({ type: "selectModel", modelId });
			await waitFor(() => current.webview.ofType("models").some(message => message.selectedModelId === modelId), "model selection");
			const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
			for (let turn = 1; plans.length === 0 && turn <= 8; turn++) {
				current.webview.receive({ type: "send", text: `Question ${turn}` });
				await waitFor(() => finished() === turn, `turn ${turn}`);
			}
			current.controller.dispose();
			current.webview.dispose();
			await current.store.flush();
			harness = undefined;
			assert.strictEqual(plans.length, 1, `${modelId} cleaned its history`);
			return plans[0].keptTokens;
		};
		// Before the provider reports a request, 0.5 provider tokens per estimated one: 60% of 100,000 is 120,000 estimated.
		for (const id of ["nodividin::big", "claude::big", "codex::big"]) {
			const whole = await kept(id);
			assert.ok(whole > 70_000 && whole <= 120_000, `${id} keeps up to 60% of the budget, not the replay limit (${whole})`);
		}
		const limited = await kept("coco::big");
		assert.ok(limited <= 70_000, `Coco keeps what its new session replays (${limited})`);
	});

	test("cleans a chat over its context budget and starts the provider session again once", async () => {
		const longReply = "x".repeat(2_000);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart(longReply)),
			progress => progress.report(new vscode.LanguageModelTextPart("second reply")),
			progress => progress.report(new vscode.LanguageModelTextPart("third reply")),
		]);
		const plans: ChatCompactionPlan[] = [];
		const collected: string[][] = [];
		const current = createHarness(root, backend, undefined, undefined, {
			compaction: {
				summarize: async plan => {
					plans.push(plan);
					return { summary: "SUMMARY", method: "deepseek" };
				},
				limits: () => ({ triggerTokens: 1_000_000, targetTokens: 1_000_000 }),
				cleaningBudget: () => 300,
				workState: async ({ history }) => {
					collected.push(history.flatMap(message => message.parts.map(part => part.kind === "text" ? part.text : part.kind)));
					return "## main\n M src/kernel.cl";
				},
			},
		});
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "First question" });
		await waitFor(() => finished() === 1, "first turn");
		current.webview.receive({ type: "send", text: "Second question" });
		await waitFor(() => finished() === 2, "second turn");
		current.webview.receive({ type: "send", text: "Third question" });
		await waitFor(() => finished() === 3, "third turn");

		assert.strictEqual(plans.length, 1, "the third request fits the budget again");
		assert.ok(current.webview.ofType("run").some(message => message.run.detail === "Cleaning context…"));
		const assistant2 = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "assistant" && message.turn === 2);
		assert.ok(assistant2);
		const cleaning = current.webview.ofType("partAdded").filter(message => message.messageId === assistant2.id).map(message => message.part)[0];
		if (cleaning?.kind !== "compaction") {
			throw new Error("expected a cleaning part");
		}
		assert.deepStrictEqual(cleaning.cleaning, { staleResults: 0, summary: true, summarizedMessages: 2, budgetTokens: 300 });
		assert.ok(cleaning.tokensBefore > 300 && cleaning.tokensAfter < cleaning.tokensBefore, "sizes are in provider tokens");
		assert.strictEqual(messageText(backend.requests[1].messages[0]), compactionSummaryText(cleaning));
		assert.ok(messageText(backend.requests[1].messages[0]).includes("M src/kernel.cl"), "the model sees what the code collected");
		assert.deepStrictEqual(collected.map(texts => texts.slice(0, 2)), [["First question", longReply]], "facts come from the whole history");
		assert.ok(!backend.requests[1].messages.some(message => messageText(message).includes(longReply)));
		assert.strictEqual(backend.requests[0].options.modelOptions?._aabHistoryReset, undefined);
		assert.strictEqual(backend.requests[1].options.modelOptions?._aabHistoryReset, true, "the first request after the cleaning starts a new session");
		assert.strictEqual(backend.requests[2].options.modelOptions?._aabHistoryReset, undefined, "a model answered since, so its session holds the cleaned history");
	});

	test("background subagent keeps the turn open and sends an automatic report", async () => {
		const gate = deferred();
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options), createWaitSubagentsTool(options)], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("bg", SUBAGENT_TOOL_NAME, { prompt: "Task", model: "Smart (Claude)", background: true })),
			async progress => { await gate.promise; progress.report(new vscode.LanguageModelTextPart("Background report")); },
			progress => progress.report(new vscode.LanguageModelTextPart("Main done")),
			progress => progress.report(new vscode.LanguageModelTextPart("Follow-up done")),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		try {
			await waitFor(() => backend.requests.length >= 3, "main continues");
			assert.ok(current.webview.ofType("partAdded").some(({ part }) => part.kind === "toolResult" && part.callId === "bg" && /Started background subagent bg-/.test(part.text)));
			assert.strictEqual(current.webview.ofType("run").filter(message => !message.run.running).length, 0);
		} finally { gate.resolve(); }
		await waitFor(() => backend.requests.length >= 4, "automatic follow-up");
		assert.ok(backend.requests[3].messages.some(message => messageText(message).includes("Background subagent reports:") && messageText(message).includes("Background report")));
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "follow-up ends");
	});

	/** run_in_terminal that hands its command to the host like the real one; the test ends the commands. */
	function commandTools(): { source: ChatToolSource; commands: Array<{ end(exitCode: number, output: string): void }> } {
		const commands: Array<{ end(exitCode: number, output: string): void }> = [];
		return {
			commands,
			source: {
				tools: [{ name: "run_in_terminal", description: "Runs a command." }, { name: "read_file", description: "Reads a file." }],
				invoke: async (name, input, _token, context) => {
					if (name === "run_in_terminal") {
						const { command, mode, holdMs } = input as { command: string; mode: string; holdMs?: number };
						context?.trackCommand?.({
							terminalId: `t${commands.length + 1}`, terminalName: "Chat 1", command, startedAt: Date.now(), hold: mode === "background", holdMs: holdMs ?? 60_000,
							finished: new Promise(resolve => commands.push({ end: (exitCode, output) => resolve({ state: "completed", exitCode, durationMs: 90_000, output, truncated: false }) })),
						});
					}
					return { text: `${name} result`, isError: false };
				},
			},
		};
	}
	const runCommand = (mode: string, extra: object = {}): Round =>
		progress => progress.report(new vscode.LanguageModelToolCallPart("run", "run_in_terminal", { command: "npm test", mode, ...extra }));
	const say = (text: string): Round => progress => progress.report(new vscode.LanguageModelTextPart(text));
	const finishedTurns = (current: Harness): number => current.webview.ofType("run").filter(message => !message.run.running).length;
	const lastText = (backend: FakeBackend, index: number): string => messageText(backend.requests[index].messages.at(-1)!);

	test("a background command keeps the answer open and its end reaches the model", async () => {
		const { source, commands } = commandTools();
		const backend = new FakeBackend([runCommand("background"), say("Main done"), say("Two tests fail")]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Run the tests" });
		await waitFor(() => current.webview.ofType("run").some(message => message.run.detail === "Waiting for background commands: npm test (Chat 1)"), "the wait");
		assert.strictEqual(backend.requests.length, 2);
		assert.strictEqual(finishedTurns(current), 0);
		commands[0].end(1, "2 failing");
		await waitFor(() => finishedTurns(current) === 2, "the follow-up");
		const report = lastText(backend, 2);
		assert.match(report, /Background command reports:\n\n## npm test \(exit code 1, after 1 min 30 s\)/);
		assert.ok(report.includes("2 failing") && report.includes("terminalId: t1"));
	});

	test("a server does not hold the answer; its end comes with the next request, once", async () => {
		const { source, commands } = commandTools();
		const backend = new FakeBackend([runCommand("async"), say("The server is up"), say("It crashed"), say("Third")]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Start the server" });
		await waitFor(() => finishedTurns(current) === 1, "the answer");
		commands[0].end(3, "port in use");
		await new Promise(resolve => setTimeout(resolve, 20));
		assert.strictEqual(backend.requests.length, 2, "an ended server starts no turn of its own");
		current.webview.receive({ type: "send", text: "Is it still up?" });
		await waitFor(() => finishedTurns(current) === 2, "the second answer");
		assert.match(lastText(backend, 2), /<background_commands>[^]*npm test \(exit code 3[^]*port in use[^]*<\/background_commands>[^]*Is it still up\?/);
		current.webview.receive({ type: "send", text: "And now?" });
		await waitFor(() => finishedTurns(current) === 3, "the third answer");
		assert.ok(!lastText(backend, 3).includes("<background_commands>"));
	});

	test("a message from the user is answered while a background command still runs", async () => {
		const { source, commands } = commandTools();
		const backend = new FakeBackend([runCommand("background"), say("Main done"), say("Answer to the user"), say("All passed")]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Run the tests" });
		await waitFor(() => current.webview.ofType("run").some(message => message.run.detail?.startsWith("Waiting for background commands")), "the wait");
		current.webview.receive({ type: "send", text: "Other question" });
		await waitFor(() => backend.requests.length === 3, "the user's request");
		assert.ok(lastText(backend, 2).includes("Other question") && !lastText(backend, 2).includes("npm test"));
		commands[0].end(0, "40 passing");
		await waitFor(() => finishedTurns(current) === 3, "the report");
		assert.match(lastText(backend, 3), /Background command reports:[^]*exit code 0[^]*40 passing/);
	});

	test("Stop ends the wait for a background command, and its end is not lost", async () => {
		const { source, commands } = commandTools();
		const backend = new FakeBackend([runCommand("background"), say("Main done"), say("Next")]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Run the tests" });
		await waitFor(() => current.webview.ofType("run").some(message => message.run.detail?.startsWith("Waiting for background commands")), "the wait");
		current.webview.receive({ type: "stop" });
		await waitFor(() => finishedTurns(current) === 1, "the stop");
		commands[0].end(0, "40 passing");
		current.webview.receive({ type: "send", text: "Go on" });
		await waitFor(() => finishedTurns(current) === 2, "the next answer");
		assert.match(lastText(backend, 2), /<background_commands>[^]*40 passing/);
	});

	test("a chat left with a running server still learns how it ended", async () => {
		const { source, commands } = commandTools();
		const backend = new FakeBackend([runCommand("async"), say("The server is up"), say("It crashed")]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Start the server" });
		await waitFor(() => finishedTurns(current) === 1, "the answer");
		const [{ id }] = await current.store.list();
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").at(-1)?.session?.id !== id, "another chat");
		commands[0].end(3, "port in use");
		current.webview.receive({ type: "openSession", sessionId: id });
		await waitFor(() => current.webview.ofType("init").at(-1)?.session?.id === id, "the first chat again");
		current.webview.receive({ type: "send", text: "Is it still up?" });
		await waitFor(() => backend.requests.length === 3, "the next request");
		assert.match(lastText(backend, 2), /<background_commands>[^]*port in use/);
	});

	test("the chat waits for a background command its finished subagent left, and gets its end", async () => {
		const { source: terminal, commands } = commandTools();
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const subagents = createChatToolSource({ enabledTools: () => [createSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
		const source: ChatToolSource = {
			tools: [...subagents.tools, ...terminal.tools],
			invoke: (name, input, token, context) => (name === SUBAGENT_TOOL_NAME ? subagents : terminal).invoke(name, input, token, context),
		};
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("sub", SUBAGENT_TOOL_NAME, { prompt: "Start the build", model: "Smart (Claude)" })),
			runCommand("background"),
			say("The build runs"),
			say("Main done"),
			say("The build passed"),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate the build" });
		await waitFor(() => backend.requests.length === 4 && current.webview.ofType("run").some(message => message.run.detail?.startsWith("Waiting for background commands")), "the wait");
		commands[0].end(0, "built");
		await waitFor(() => finishedTurns(current) === 2, "the report");
		assert.match(lastText(backend, 4), /Background command reports:[^]*built/);
	});

	test("a command that outlasts its wait is reported as running and lets the answer finish", async () => {
		const { source } = commandTools();
		const backend = new FakeBackend([runCommand("background", { holdMs: 80 }), say("Main done"), say("Still running")]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Run the tests" });
		await waitFor(() => finishedTurns(current) === 2, "the end without the command");
		assert.match(lastText(backend, 2), /## npm test \(still running after/);
	});

	test("the end of a command goes with the next tool result, and nothing waits for it afterwards", async () => {
		const { source, commands } = commandTools();
		const backend = new FakeBackend([
			runCommand("background"),
			async progress => {
				commands[0].end(0, "40 passing");
				await new Promise(resolve => setTimeout(resolve, 5));
				progress.report(new vscode.LanguageModelToolCallPart("read", "read_file", {}));
			},
			say("Done"),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Run the tests" });
		await waitFor(() => finishedTurns(current) === 1, "the answer");
		const result = current.webview.ofType("partAdded").map(({ part }) => part).find(part => part.kind === "toolResult" && part.callId === "read");
		assert.match(result?.kind === "toolResult" ? result.text : "", /^read_file result\n\[The command in Chat 1 ended \(terminalId: t1\): npm test — exit code 0, after 1 min 30 s\. End of its output:\n40 passing\]$/);
		assert.strictEqual(backend.requests.length, 3);
	});

	test("wait_subagents delivers a background report only once", async () => {
		const gate = deferred();
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options), createWaitSubagentsTool(options)], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("bg", SUBAGENT_TOOL_NAME, { prompt: "Task", model: "Smart (Claude)", background: true })),
			async progress => { await gate.promise; progress.report(new vscode.LanguageModelTextPart("Background report")); },
			progress => progress.report(new vscode.LanguageModelToolCallPart("wait", WAIT_SUBAGENTS_TOOL_NAME, {})),
			progress => progress.report(new vscode.LanguageModelToolCallPart("again", WAIT_SUBAGENTS_TOOL_NAME, {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		try { await waitFor(() => backend.requests.length >= 3, "wait starts"); } finally { gate.resolve(); }
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn ends");
		const results = current.webview.ofType("partAdded").map(message => message.part).filter(part => part.kind === "toolResult");
		assert.ok(results.some(part => part.callId === "wait" && part.text.includes("Background report")));
		assert.ok(results.some(part => part.callId === "again" && part.text.includes("No background")));
		assert.strictEqual(backend.requests.length, 5);
	});

	test("background wait times out and a later result announces completion once", async function () {
		this.timeout(10000);
		const gate = deferred();
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const probe: ChatTool = { name: "probe", description: "Probe", group: "files", inputSchema: { type: "object" }, readOnly: true, invoke: async () => "probe" };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options), createWaitSubagentsTool(options), probe], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("bg", SUBAGENT_TOOL_NAME, { prompt: "Task", model: "Smart (Claude)", background: true })),
			async progress => { await gate.promise; progress.report(new vscode.LanguageModelTextPart("Background report")); },
			progress => progress.report(new vscode.LanguageModelToolCallPart("timeout", WAIT_SUBAGENTS_TOOL_NAME, { timeoutMs: 1000 })),
			async progress => { gate.resolve(); await new Promise(resolve => setTimeout(resolve, 200)); progress.report(new vscode.LanguageModelToolCallPart("probe1", "probe", {})); },
			progress => progress.report(new vscode.LanguageModelToolCallPart("probe2", "probe", {})),
			progress => progress.report(new vscode.LanguageModelToolCallPart("wait", WAIT_SUBAGENTS_TOOL_NAME, {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		try {
			await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn ends");
			const results = current.webview.ofType("partAdded").map(message => message.part).filter(part => part.kind === "toolResult");
			assert.ok(results.some(part => part.callId === "timeout" && /Still running: bg-/.test(part.text)));
			assert.ok(results.some(part => part.callId === "probe1" && part.text.includes("finished; collect its report")));
			assert.ok(results.some(part => part.callId === "probe2" && !part.text.includes("finished; collect its report")));
			assert.ok(results.some(part => part.callId === "wait" && part.text.includes("Background report")));
		} finally { gate.resolve(); }
	});

	test("Stop cancels a background run without sending its report", async () => {
		let cancelled = false;
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("bg", SUBAGENT_TOOL_NAME, { prompt: "Task", model: "Smart (Claude)", background: true })),
			async (_progress, token) => new Promise<void>(resolve => { token.onCancellationRequested(() => { cancelled = true; resolve(); }); }),
			progress => progress.report(new vscode.LanguageModelTextPart("Main done")),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => backend.requests.length === 3, "main ends while background runs");
		current.webview.receive({ type: "stop" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn stops");
		assert.ok(cancelled);
		assert.strictEqual(backend.requests.length, 3);
		assert.ok(current.webview.ofType("queued").every(message => message.queued.length === 0));
	});

	test("limits background subagents to three and names the running tasks", async () => {
		const gate = deferred();
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options), createWaitSubagentsTool(options)], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => { for (let i = 0; i < 4; i++) { progress.report(new vscode.LanguageModelToolCallPart(`bg${i}`, SUBAGENT_TOOL_NAME, { prompt: `Task ${i}`, description: `Task ${i}`, model: "Smart (Claude)", background: true })); } },
			...Array.from({ length: 3 }, () => async (progress: vscode.Progress<vscode.LanguageModelResponsePart>) => { await gate.promise; progress.report(new vscode.LanguageModelTextPart("Report")); }),
			progress => progress.report(new vscode.LanguageModelToolCallPart("wait", WAIT_SUBAGENTS_TOOL_NAME, {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		try {
			await waitFor(() => current.webview.ofType("partAdded").some(({ part }) => part.kind === "toolResult" && part.callId === "bg3"), "fourth result");
			const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "bg3");
			assert.ok(result?.kind === "toolResult" && result.isError);
			for (let i = 0; i < 3; i++) { assert.ok(result.text.includes(`Task ${i}`)); }
			assert.strictEqual((result.text.match(/bg-[a-f0-9]+/g) ?? []).length, 3);
		} finally { gate.resolve(); }
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn ends");
	});

	test("records background writes before ending the turn", async () => {
		const gate = deferred();
		const calls: string[] = [];
		class RecordingTracker extends FakeTracker {
			override async endTurn(sessionId: string, turn: number, begin: TurnSnapshot, claimed?: readonly string[]): Promise<void> {
				calls.push(`claimed:${claimed?.join(",")}`);
				await super.endTurn(sessionId, turn, begin);
			}
		}
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const writtenFile = path.join(root, "background.txt");
		const write: ChatTool = { name: "write_probe", description: "Write", group: "files", inputSchema: { type: "object" }, writes: () => [writtenFile], invoke: async () => { await gate.promise; await fs.writeFile(writtenFile, "background write"); calls.push("write"); return "written"; } };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options), createWaitSubagentsTool(options), write], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("bg", SUBAGENT_TOOL_NAME, { prompt: "Write", model: "Smart (Claude)", background: true })),
			progress => progress.report(new vscode.LanguageModelToolCallPart("write", "write_probe", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Main done")),
			progress => progress.report(new vscode.LanguageModelTextPart("Report")),
			progress => progress.report(new vscode.LanguageModelTextPart("Follow-up")),
		]);
		const current = createHarness(root, backend, source, new RecordingTracker(calls));
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		try {
			await waitFor(() => backend.requests.length >= 3, "main ends");
			assert.ok(!calls.some(call => call.startsWith("end:")));
		} finally { gate.resolve(); }
		await waitFor(() => calls.some(call => call.startsWith("end:")), "change recording");
		assert.strictEqual(await fs.readFile(writtenFile, "utf8"), "background write");
		assert.ok(calls.includes(`claimed:${writtenFile}`));
		assert.ok(calls.indexOf("write") < calls.findIndex(call => call.startsWith("end:")));
	});

	test("changes_diff shows the running turn's changes to the agent and to a reviewer subagent", async () => {
		const calls: string[] = [];
		const diffs: string[] = [];
		class DiffTracker extends FakeTracker {
			async diff(_sessionId: string, begin: TurnSnapshot | undefined, claimed: readonly string[], options: ChatChangeDiffOptions): Promise<string> {
				const call = `diff:${options.scope}:${begin?.get("root")?.tree ?? "none"}:${claimed.join(",")}`;
				diffs.push(call);
				return call;
			}
		}
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const writtenFile = path.join(root, "reviewed.txt");
		const write: ChatTool = { name: "write_probe", description: "Write", group: "files", inputSchema: { type: "object" }, writes: () => [writtenFile], invoke: async () => "written" };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options), createChangesDiffTool(), write], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("early", CHANGES_DIFF_TOOL_NAME, {})),
			progress => progress.report(new vscode.LanguageModelToolCallPart("write", "write_probe", {})),
			progress => progress.report(new vscode.LanguageModelToolCallPart("review", SUBAGENT_TOOL_NAME, { prompt: "Review the diff", model: "Smart (Claude)" })),
			progress => progress.report(new vscode.LanguageModelToolCallPart("sub-diff", CHANGES_DIFF_TOOL_NAME, { scope: "pending" })),
			progress => progress.report(new vscode.LanguageModelTextPart("Looks right")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const current = createHarness(root, backend, source, new DiffTracker(calls));
		harness = current;
		current.webview.receive({ type: "send", text: "Change and review" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn ends");
		assert.deepStrictEqual(diffs, [
			"diff:turn:none:",
			`diff:pending:tree-before:${writtenFile}`,
		], "no snapshot before the first write; the subagent sees the parent turn and its claimed writes");
		assert.strictEqual(calls.filter(call => call === "begin").length, 1, "a diff alone starts no snapshot");
	});

	test("open subagent persists its report and can be continued", async () => {
		const subagent = createSubagentTool({ models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] });
		const source = createChatToolSource({ enabledTools: () => [subagent], groups: () => [], setEnabled: async () => undefined });
		let id = "";
		const gate = deferred();
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("open", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "First task", model: "Smart (Claude)", keepOpen: true })),
			progress => progress.report(new vscode.LanguageModelTextPart("First answer")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
			progress => {
				progress.report(new vscode.LanguageModelToolCallPart("follow", SUBAGENT_TOOL_NAME, { subagentId: id, prompt: "Second task" }));
				progress.report(new vscode.LanguageModelToolCallPart("follow-again", SUBAGENT_TOOL_NAME, { subagentId: id, prompt: "Concurrent task" }));
			},
			async progress => { await gate.promise; progress.report(new vscode.LanguageModelTextPart("Second answer")); },
			progress => progress.report(new vscode.LanguageModelTextPart("Concurrent answer")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done again")),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 1, "first turn");
		const idle = current.webview.ofType("subagents").find(message => message.subagents.some(agent => agent.status === "idle"));
		assert.ok(idle);
		assert.strictEqual(idle.subagents[0].description, "Check");
		assert.strictEqual(idle.subagents[0].modelName, "Smart (Claude)");
		id = idle.subagents[0].id;
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		assert.strictEqual((await current.store.loadSubagents(sessionId))[0].history.length, 2);
		assert.ok(current.webview.ofType("partAdded").some(message => message.part.kind === "toolResult" && message.part.text.includes("is still open")));
		current.webview.receive({ type: "send", text: "Continue" });
		await waitFor(() => backend.requests.length >= 5, "continued subagent");
		try {
			assert.ok(current.webview.ofType("subagents").some(message => message.subagents.some(agent => agent.id === id && agent.status === "running")));
			assert.ok(backend.requests[3].messages.some(message => messageText(message).includes("<open_subagents>") && messageText(message).includes(id)));
			assert.ok(backend.requests[4].messages.some(message => messageText(message).includes("First task")));
			assert.ok(backend.requests[4].messages.some(message => messageText(message).includes("First answer")));
		} finally {
			gate.resolve();
		}
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "second turn");
		const sentResult = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "follow-again");
		assert.ok(sentResult?.kind === "toolResult" && !sentResult.isError);
		assert.strictEqual(sentResult.text, `Sent to ${id}. It reads the message after its current step and keeps working; its report arrives as usual (wait_subagents).`);
		assert.ok(backend.requests[5].messages.some(message => messageText(message).includes("Message from the agent that started you:\n\nConcurrent task")));
		const [continued] = await current.store.loadSubagents(sessionId);
		assert.strictEqual(continued.report, "Concurrent answer");
		assert.strictEqual(continued.history.length, 6);
		await current.store.flush();
		current.controller.dispose();
		current.webview.dispose();
		const reloaded = createHarness(root, new FakeBackend(), source);
		harness = reloaded;
		await reloaded.state.update(ACTIVE_SESSION_KEY, sessionId);
		reloaded.webview.receive({ type: "ready" });
		await waitFor(() => reloaded.webview.ofType("init").length > 0, "reloaded init");
		assert.ok(reloaded.webview.ofType("init").some(message => message.subagents?.some(agent => agent.id === id)));
	});

	test("an open subagent moves to the same model of another subscription when its own is used up", async () => {
		const subagent = createSubagentTool({ models: () => [{ id: "codex::fast", label: "Fast (Codex)", useWhen: "tests" }] });
		const source = createChatToolSource({ enabledTools: () => [subagent], groups: () => [], setEnabled: async () => undefined });
		const second = { ...MODELS[0], id: "codex::work::fast", name: "Fast (Codex 2)" };
		let id = "";
		let usedUp = false;
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("open", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "First task", model: "Fast (Codex)", keepOpen: true })),
			progress => progress.report(new vscode.LanguageModelTextPart("First answer")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
			progress => progress.report(new vscode.LanguageModelToolCallPart("follow", SUBAGENT_TOOL_NAME, { subagentId: id, prompt: "Second task" })),
			progress => progress.report(new vscode.LanguageModelTextPart("Second answer")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done again")),
		], [...MODELS, second]);
		const current = createHarness(root, backend, source, undefined, {
			subagentStandIn: modelId => usedUp && modelId === "codex::fast" ? second.id : undefined,
		});
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 1, "first turn");
		id = current.webview.ofType("subagents").find(message => message.subagents.some(agent => agent.status === "idle"))!.subagents[0].id;
		assert.strictEqual(backend.requests[1].modelId, "codex::fast");

		usedUp = true;
		current.webview.receive({ type: "send", text: "Continue" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "second turn");
		const continued = backend.requests[4];
		assert.strictEqual(continued.modelId, second.id);
		assert.ok(continued.messages.some(message => messageText(message).includes("First answer")), "the subagent keeps its conversation");
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const [saved] = await current.store.loadSubagents(sessionId);
		assert.strictEqual(saved.modelId, second.id);
		assert.strictEqual(saved.modelName, "Fast (Codex 2)");
	});

	test("an open subagent whose limit is used up answers at once and stays open", async () => {
		const subagent = createSubagentTool({ models: () => [{ id: "codex::fast", label: "Fast (Codex)", useWhen: "tests" }] });
		const source = createChatToolSource({ enabledTools: () => [subagent], groups: () => [], setEnabled: async () => undefined });
		let id = "";
		let usedUp = false;
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("open", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "First task", model: "Fast (Codex)", keepOpen: true })),
			progress => progress.report(new vscode.LanguageModelTextPart("First answer")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
			progress => progress.report(new vscode.LanguageModelToolCallPart("follow", SUBAGENT_TOOL_NAME, { subagentId: id, prompt: "Second task" })),
			progress => progress.report(new vscode.LanguageModelTextPart("Done again")),
		]);
		const current = createHarness(root, backend, source, undefined, {
			subagentBlocked: modelId => usedUp && modelId === "codex::fast"
				? { id: modelId, label: "Fast (Codex)", reason: "Codex 1: ChatGPT subscription limit reached (100%)" }
				: undefined,
			subagentModels: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }],
		});
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 1, "first turn");
		id = current.webview.ofType("subagents").find(message => message.subagents.some(agent => agent.status === "idle"))!.subagents[0].id;

		usedUp = true;
		current.webview.receive({ type: "send", text: "Continue" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "second turn");
		assert.strictEqual(backend.requests.length, 5, "no subagent request was sent");
		const answer = backend.requests[4].messages.flatMap(message => message.content)
			.find((part): part is vscode.LanguageModelToolResultPart => part instanceof vscode.LanguageModelToolResultPart && part.callId === "follow");
		const text = answer?.content.map(part => part instanceof vscode.LanguageModelTextPart ? part.value : "").join("") ?? "";
		assert.match(text, /"Fast \(Codex\)" cannot start: Codex 1: ChatGPT subscription limit reached \(100%\)\. No subagent was started\. Choose another model: "Smart \(Claude\)"\./);
		assert.match(text, new RegExp(`Subagent ${id} stays open`));
	});

	for (const method of ["tool", "webview"] as const) {
		test(`open subagent closes through ${method}`, async () => {
			const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
			const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options), createCloseSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
			const closed: string[] = [];
			let id = "";
			const backend = new FakeBackend([
				progress => progress.report(new vscode.LanguageModelToolCallPart("open", SUBAGENT_TOOL_NAME, { prompt: "Task", model: "Smart (Claude)", keepOpen: true })),
				progress => progress.report(new vscode.LanguageModelTextPart("Report")),
				progress => progress.report(new vscode.LanguageModelTextPart("Done")),
				progress => progress.report(new vscode.LanguageModelToolCallPart("close", "close_subagent", { subagentId: id })),
				progress => progress.report(new vscode.LanguageModelTextPart("Closed")),
			]);
			const current = createHarness(root, backend, source, undefined, { terminals: { closeOwner: owner => { closed.push(owner); return 0; } } });
			harness = current;
			current.webview.receive({ type: "send", text: "Delegate" });
			await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "open turn");
			id = current.webview.ofType("subagents").find(message => message.subagents.some(agent => agent.status === "idle"))!.subagents[0].id;
			const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
			assert.ok(sessionId);
			if (method === "tool") {
				current.webview.receive({ type: "send", text: "Close it" });
				await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "close turn");
				assert.ok(current.webview.ofType("partAdded").some(message => message.part.kind === "toolResult" && message.part.text.includes(`Closed subagent ${id}`)));
			} else {
				current.webview.receive({ type: "closeSubagent", sessionId, subagentId: id });
				await waitFor(() => closed.length > 0, "webview close");
			}
			await waitFor(() => current.webview.ofType("subagents").some(message => message.subagents.length === 0), "empty subagents");
			assert.deepStrictEqual(await current.store.loadSubagents(sessionId), []);
			assert.deepStrictEqual(closed, [`subagent:${sessionId}/${id}`]);
		});
	}

	test("open subagent rejects unknown ids and a seventh agent", async () => {
		const subagent = createSubagentTool({ models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] });
		const source = createChatToolSource({ enabledTools: () => [subagent], groups: () => [], setEnabled: async () => undefined });
		const rounds: Round[] = [
			progress => progress.report(new vscode.LanguageModelToolCallPart("missing", SUBAGENT_TOOL_NAME, { subagentId: "sa-missing", prompt: "Task" })),
		];
		for (let index = 0; index < 6; index++) {
			rounds.push(
				progress => progress.report(new vscode.LanguageModelToolCallPart(`open-${index}`, SUBAGENT_TOOL_NAME, { prompt: "Task", model: "Smart (Claude)", keepOpen: true })),
				progress => progress.report(new vscode.LanguageModelTextPart("Report")),
			);
		}
		rounds.push(
			progress => progress.report(new vscode.LanguageModelToolCallPart("seventh", SUBAGENT_TOOL_NAME, { prompt: "Task", model: "Smart (Claude)", keepOpen: true })),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		);
		const current = createHarness(root, new FakeBackend(rounds), source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const results = current.webview.ofType("partAdded").map(message => message.part).filter(part => part.kind === "toolResult");
		assert.ok(results.some(part => part.callId === "missing" && part.isError && part.text.includes("No subagent is open")));
		assert.ok(results.some(part => part.callId === "seventh" && part.isError && part.text.includes("close_subagent")));
	});

	test("open subagent one-off closes its terminal without being listed", async () => {
		const subagent = createSubagentTool({ models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] });
		const source = createChatToolSource({ enabledTools: () => [subagent], groups: () => [], setEnabled: async () => undefined });
		const closed: string[] = [];
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("one-off", SUBAGENT_TOOL_NAME, { prompt: "Task", model: "Smart (Claude)" })),
			progress => progress.report(new vscode.LanguageModelTextPart("Report")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const current = createHarness(root, backend, source, undefined, { terminals: { closeOwner: owner => { closed.push(owner); return 0; } } });
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(closed, ["subagent:one-off"]);
		assert.ok(current.webview.ofType("subagents").every(message => message.subagents.length === 0));
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		assert.deepStrictEqual(await current.store.loadSubagents(sessionId), []);
	});

	test("runs the main agent's tools while a subagent from the same round works", async () => {
		const finishSubagent = deferred();
		const subagent = createSubagentTool({ models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] });
		const probe: ChatTool = {
			name: "probe",
			description: "Read a file.",
			inputSchema: { type: "object", properties: {} },
			group: "files",
			readOnly: true,
			invoke: async () => "probe result",
		};
		const source = createChatToolSource({ enabledTools: () => [subagent, probe], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => {
				progress.report(new vscode.LanguageModelToolCallPart("delegate", SUBAGENT_TOOL_NAME, { prompt: "Inspect a file", model: "Smart (Claude)" }));
				progress.report(new vscode.LanguageModelToolCallPart("probe", "probe", {}));
			},
			async progress => {
				await finishSubagent.promise;
				progress.report(new vscode.LanguageModelTextPart("Subagent report"));
			},
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Inspect two files" });

		const results = () => current.webview.ofType("partAdded").flatMap(({ part }) => part.kind === "toolResult" ? [part.callId] : []);
		try {
			await waitFor(() => backend.requests.length === 2 && results().includes("probe"), "main tool result while subagent is running");
			assert.deepStrictEqual(results(), ["probe"]);
		} finally {
			finishSubagent.resolve();
		}
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(results(), ["probe", "delegate"]);
		assert.strictEqual(backend.requests.length, 3);
	});

	test("persists both open subagents after parallel runs finish", async () => {
		const first = deferred(), second = deferred();
		const subagent = createSubagentTool({ models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] });
		const source = createChatToolSource({ enabledTools: () => [subagent], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => {
				progress.report(new vscode.LanguageModelToolCallPart("one", SUBAGENT_TOOL_NAME, { description: "One", prompt: "One", model: "Smart (Claude)", keepOpen: true }));
				progress.report(new vscode.LanguageModelToolCallPart("two", SUBAGENT_TOOL_NAME, { description: "Two", prompt: "Two", model: "Smart (Claude)", keepOpen: true }));
			},
			async progress => { await first.promise; progress.report(new vscode.LanguageModelTextPart("First report")); },
			async progress => { await second.promise; progress.report(new vscode.LanguageModelTextPart("Second report")); },
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		try { await waitFor(() => backend.requests.length === 3, "parallel subagents"); }
		finally { second.resolve(); first.resolve(); }
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const id = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(id);
		const stored = await current.store.loadSubagents(id);
		assert.deepStrictEqual(stored.map(agent => agent.report).sort(), ["First report", "Second report"]);
		assert.ok(stored.every(agent => agent.history.length === 2));
	});

	test("includes files written by a subagent in its report", async () => {
		const file = path.join(root, "written.txt");
		await fs.writeFile(file, "old\n");
		const writer: ChatTool = { name: "writer", description: "Write", inputSchema: { type: "object" }, group: "files",
			writes: () => [file], invoke: async () => { await fs.writeFile(file, "new\nextra\n"); return "written"; } };
		const subagent = createSubagentTool({ models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] });
		const source = createChatToolSource({ enabledTools: () => [subagent, writer], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("delegate", SUBAGENT_TOOL_NAME, { prompt: "Write", model: "Smart (Claude)" })),
			progress => progress.report(new vscode.LanguageModelToolCallPart("write", "writer", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Report")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const result = current.webview.ofType("partAdded").find(message => message.part.kind === "toolResult" && message.part.callId === "delegate");
		assert.ok(result && result.part.kind === "toolResult");
		assert.ok(result.part.text.includes("Files changed by this subagent:"));
		assert.ok(result.part.text.includes("written.txt (+2, −1)"));
	});

	test("a subagent gets the named files and no tools of the main agent, and its edits are checked", async () => {
		const file = path.join(root, "written.txt");
		await fs.writeFile(file, "old\n");
		const tool = (name: string, extra: Partial<ChatTool> = {}): ChatTool => ({ name, description: name, inputSchema: { type: "object" }, group: "files", invoke: async () => "ok", ...extra });
		const reads: unknown[] = [];
		const source = createChatToolSource({
			enabledTools: () => [
				createSubagentTool({ models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] }),
				tool("plugins"), tool("remote_projects"), tool("llamacpp_store_memory"),
				tool("read_file", { readOnly: true, invoke: async input => { reads.push(input); return `text of ${(input as { filePath: string }).filePath}`; } }),
				tool("writer", { writes: () => [file], invoke: async () => { await fs.writeFile(file, "new\n"); return "written"; } }),
			],
			groups: () => [], setEnabled: async () => undefined,
		});
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("delegate", SUBAGENT_TOOL_NAME, { prompt: "Write", model: "Smart (Claude)", files: ["C:\\x\\a.ts:5-9", "b.ts"] })),
			progress => progress.report(new vscode.LanguageModelToolCallPart("write", "writer", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Report")),
			progress => progress.report(new vscode.LanguageModelTextPart("Left as it is")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const checked: string[][] = [];
		const prompts: unknown[] = [];
		const current = createHarness(root, backend, source, undefined, {
			prompt: { systemPrompt: async options => { prompts.push(options); return "SYSTEM"; } } as ChatControllerDeps["prompt"],
			autoChecks: async (files, _token, onStart) => {
				checked.push([...files]);
				onStart(["compile"]);
				return { summary: "compile FAILED (exit 2)", failures: "a.ts(1,1): error TS1" };
			},
		});
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.deepStrictEqual(reads, [{ filePath: "C:\\x\\a.ts", startLine: 5, endLine: 9 }, { filePath: "b.ts" }]);
		assert.ok(backend.requests[1].messages.some(message => messageText(message).includes("Write\n\n<files>\ntext of C:\\x\\a.ts\n\ntext of b.ts\n</files>")));
		assert.deepStrictEqual(backend.requests[1].options.tools?.map(item => item.name).sort(), ["read_file", "writer"]);
		assert.ok(backend.requests[0].options.tools?.some(item => item.name === "plugins"), "the main agent keeps them");
		assert.ok(prompts.some(options => (options as { forSubagent?: boolean } | undefined)?.forSubagent === true));
		assert.deepStrictEqual(checked, [[file], [file]], "the same errors again end the repairs");
		assert.ok(backend.requests[3].messages.some(message => messageText(message).includes("a.ts(1,1): error TS1") && messageText(message).includes("Repair what your changes broke")));
		const result = current.webview.ofType("partAdded").find(message => message.part.kind === "toolResult" && message.part.callId === "delegate");
		assert.ok(result?.part.kind === "toolResult");
		assert.match(result.part.text, /^Left as it is\n\nChecks run by the host after its last edit: compile FAILED \(exit 2\)\. It was shown/);
	});

	test("kept subagent: a stopped background one-off stays reachable and closes after a successful follow-up", async () => {
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
		let id = "";
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("bg", SUBAGENT_TOOL_NAME, { description: "Background check", prompt: "Do the background work", model: "Smart (Claude)", background: true })),
			async (_progress, token) => new Promise<void>(resolve => { token.onCancellationRequested(() => resolve()); }),
			progress => progress.report(new vscode.LanguageModelTextPart("Main done")),
			progress => progress.report(new vscode.LanguageModelToolCallPart("follow", SUBAGENT_TOOL_NAME, { subagentId: id, prompt: "Now finish it" })),
			progress => progress.report(new vscode.LanguageModelTextPart("Follow-up report")),
			progress => progress.report(new vscode.LanguageModelTextPart("All done")),
		]);
		const closed: string[] = [];
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		const current = createHarness(root, backend, source, undefined, { terminals: { closeOwner: owner => { closed.push(owner); return 0; } }, log: (event, data) => logs.push({ event, data }) });
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => backend.requests.length === 3, "main ends while background runs");
		current.webview.receive({ type: "stop" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn stops");

		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const stored = await current.store.loadSubagents(sessionId);
		assert.strictEqual(stored.length, 1);
		const kept = stored[0];
		id = kept.id;
		assert.match(id, /^bg-[0-9a-f]{8}$/);
		assert.strictEqual(kept.state, "stopped");
		assert.strictEqual(kept.autoKept, true);
		assert.strictEqual(kept.idleTurns, 0);
		assert.strictEqual(kept.report, "Stopped by the user.");
		assert.strictEqual(kept.description, "Background check");
		assert.strictEqual(kept.modelName, "Smart (Claude)");
		assert.strictEqual(kept.task, "Do the background work");
		assert.strictEqual(kept.history.length, 2);
		assert.ok(logs.some(entry => entry.event === "chat.subagent.kept" && entry.data.id === id && entry.data.state === "stopped" && entry.data.background === true));
		assert.ok(current.webview.ofType("subagents").flatMap(message => message.subagents).some(agent => agent.id === id && agent.status === "stopped"));

		current.webview.receive({ type: "send", text: "Continue" });
		await waitFor(() => backend.requests.length >= 6, "follow-up turn");
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "follow-up turn ends");
		const contextText = backend.requests[3].messages.map(messageText).join("\n");
		assert.ok(contextText.includes("<open_subagents>"));
		assert.ok(contextText.includes("Open subagents of this chat: kept open, or stopped or failed and kept so you can continue them."));
		assert.ok(contextText.includes(`- ${id} (Smart (Claude)): Background check; stopped by the user;`));
		assert.ok(contextText.includes("ask it to continue, or to stop and report what it did; closes by itself after 3 more turn(s) without a follow-up"));
		assert.ok(backend.requests[4].messages.some(message => messageText(message).includes("Do the background work")), "the follow-up keeps the earlier task");
		const followResult = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "follow");
		assert.ok(followResult?.kind === "toolResult" && !followResult.isError);
		assert.ok(followResult.text.endsWith(`[Subagent ${id} finished and was closed.]`));
		assert.deepStrictEqual(await current.store.loadSubagents(sessionId), []);
		assert.ok(current.webview.ofType("subagents").some(message => message.subagents.length === 0));
	});

	test("kept subagent: a failed foreground one-off is kept under its id and named in the error", async () => {
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("delegate", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "Inspect a file", model: "Smart (Claude)" })),
			() => { throw new Error("provider exploded\nsecond line"); },
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		const current = createHarness(root, backend, source, undefined, { log: (event, data) => logs.push({ event, data }) });
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "delegate");
		assert.ok(result?.kind === "toolResult" && result.isError);
		const id = /Subagent (sa-[0-9a-f]{4}) keeps its conversation/.exec(result.text)?.[1];
		assert.ok(id);
		assert.ok(result.text.startsWith("provider exploded"));
		assert.ok(result.text.includes(`Subagent ${id} keeps its conversation: send it a follow-up with subagent { subagentId: "${id}", prompt } to continue, or ask it to stop and report what it has done. It closes by itself after 3 turns without a follow-up.`));
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const stored = await current.store.loadSubagents(sessionId);
		assert.deepStrictEqual(stored.map(entry => ({ id: entry.id, state: entry.state, autoKept: entry.autoKept, idleTurns: entry.idleTurns, report: entry.report, task: entry.task, lastActivity: entry.lastActivity })), [{
			id, state: "failed", autoKept: true, idleTurns: 0, report: "provider exploded", task: "Inspect a file", lastActivity: "provider exploded second line",
		}]);
		assert.strictEqual(stored[0].history.length, 2);
		assert.ok(logs.some(entry => entry.event === "chat.subagent.kept" && entry.data.id === id && entry.data.state === "failed" && entry.data.background === false));
		const view = current.webview.ofType("subagents").flatMap(message => message.subagents).find(agent => agent.id === id);
		assert.strictEqual(view?.status, "failed");
		assert.strictEqual(view?.report, "provider exploded");
	});

	test("kept subagent: a run that fails before the task reaches the model keeps nothing", async () => {
		const options = {
			models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }],
			unavailable: () => [{ id: "codex::fast", label: "Fast (Codex)", reason: "Fast limit reached" }],
		};
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => {
				progress.report(new vscode.LanguageModelToolCallPart("limited", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "Inspect", model: "Fast (Codex)" }));
				progress.report(new vscode.LanguageModelToolCallPart("unknown", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "Inspect", model: "Missing (X)" }));
			},
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const logs: string[] = [];
		const current = createHarness(root, backend, source, undefined, { log: event => logs.push(event) });
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.strictEqual(backend.requests.length, 2, "no subagent reached the model");
		const results = current.webview.ofType("partAdded").map(message => message.part).filter(part => part.kind === "toolResult");
		const limited = results.find(part => part.kind === "toolResult" && part.callId === "limited");
		const unknown = results.find(part => part.kind === "toolResult" && part.callId === "unknown");
		assert.ok(limited?.kind === "toolResult" && limited.isError && limited.text.includes("No subagent was started"));
		assert.ok(unknown?.kind === "toolResult" && unknown.isError && unknown.text.includes("Unknown subagent model"));
		assert.ok(!results.some(part => part.kind === "toolResult" && part.text.includes("keeps its conversation")));
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		assert.deepStrictEqual(await current.store.loadSubagents(sessionId), []);
		assert.ok(!logs.includes("chat.subagent.kept"));
	});

	test("kept subagent: auto-closes after four idle turns and stays listed after three", async () => {
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("delegate", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "Failing task", model: "Smart (Claude)" })),
			() => { throw new Error("boom"); },
			progress => progress.report(new vscode.LanguageModelTextPart("First done")),
			...Array.from({ length: 4 }, (_, index) => (progress: vscode.Progress<vscode.LanguageModelResponsePart>) => progress.report(new vscode.LanguageModelTextPart(`Turn ${index + 2} done`))),
		]);
		const closed: string[] = [];
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		const current = createHarness(root, backend, source, undefined, { terminals: { closeOwner: owner => { closed.push(owner); return 0; } }, log: (event, data) => logs.push({ event, data }) });
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "first turn");
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const id = (await current.store.loadSubagents(sessionId))[0].id;
		assert.match(id, /^sa-[0-9a-f]{4}$/);
		for (let turn = 2; turn <= 4; turn++) {
			current.webview.receive({ type: "send", text: `Idle ${turn}` });
			await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === turn, `turn ${turn}`);
			const stored = await current.store.loadSubagents(sessionId);
			assert.strictEqual(stored.length, 1, `kept after ${turn - 1} idle turns`);
			assert.strictEqual(stored[0].idleTurns, turn - 1);
			const contextText = backend.requests[2 + (turn - 1)].messages.map(messageText).join("\n");
			assert.ok(contextText.includes(`closes by itself after ${3 - (turn - 1) + 1} more turn(s) without a follow-up`), `turn ${turn} shows the remaining turns`);
		}
		current.webview.receive({ type: "send", text: "Idle 5" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 5, "turn 5");
		assert.deepStrictEqual(await current.store.loadSubagents(sessionId), []);
		assert.ok(current.webview.ofType("subagents").some(message => message.subagents.length === 0));
		assert.ok(closed.includes(`subagent:${sessionId}/${id}`));
		assert.ok(logs.some(entry => entry.event === "chat.subagent.auto_closed" && entry.data.id === id && entry.data.reason === "idle"));
	});

	test("kept subagent: a follow-up with keepOpen turns it into a normal open subagent", async () => {
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
		let id = "";
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("delegate", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "Failing task", model: "Smart (Claude)" })),
			() => { throw new Error("boom"); },
			progress => progress.report(new vscode.LanguageModelTextPart("First done")),
			progress => progress.report(new vscode.LanguageModelToolCallPart("follow", SUBAGENT_TOOL_NAME, { subagentId: id, prompt: "Keep working", keepOpen: true })),
			progress => progress.report(new vscode.LanguageModelTextPart("Fixed")),
			progress => progress.report(new vscode.LanguageModelTextPart("Second done")),
			...Array.from({ length: 4 }, (_, index) => (progress: vscode.Progress<vscode.LanguageModelResponsePart>) => progress.report(new vscode.LanguageModelTextPart(`Idle ${index + 3} done`))),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "first turn");
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		id = (await current.store.loadSubagents(sessionId))[0].id;
		current.webview.receive({ type: "send", text: "Continue" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "follow-up turn");
		const [saved] = await current.store.loadSubagents(sessionId);
		assert.strictEqual(saved.id, id);
		assert.strictEqual(saved.autoKept, false);
		assert.strictEqual(saved.state, undefined);
		assert.strictEqual(saved.idleTurns, 0);
		assert.strictEqual(saved.report, "Fixed");
		assert.strictEqual(saved.history.length, 4);
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "follow");
		assert.ok(result?.kind === "toolResult" && result.text.includes(`Subagent ${id} is still open with its context`));
		assert.ok(!result.text.includes("finished and was closed"));
		for (let turn = 3; turn <= 6; turn++) {
			current.webview.receive({ type: "send", text: `Idle ${turn}` });
			await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === turn, `idle turn ${turn}`);
		}
		assert.strictEqual((await current.store.loadSubagents(sessionId)).length, 1, "an open subagent does not auto-close");
	});

	test("kept subagent: six open subagents leave no room and the failure says it was not kept", async () => {
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
		const rounds: Round[] = [];
		for (let index = 0; index < 6; index++) {
			rounds.push(
				progress => progress.report(new vscode.LanguageModelToolCallPart(`open-${index}`, SUBAGENT_TOOL_NAME, { description: `Open ${index}`, prompt: `Task ${index}`, model: "Smart (Claude)", keepOpen: true })),
				progress => progress.report(new vscode.LanguageModelTextPart(`Report ${index}`)),
			);
		}
		rounds.push(
			progress => progress.report(new vscode.LanguageModelToolCallPart("failing", SUBAGENT_TOOL_NAME, { description: "Failing", prompt: "Fails", model: "Smart (Claude)" })),
			() => { throw new Error("kaboom"); },
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		);
		const current = createHarness(root, new FakeBackend(rounds), source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "failing");
		assert.ok(result?.kind === "toolResult" && result.isError);
		assert.ok(result.text.startsWith("kaboom"));
		assert.ok(result.text.includes("The subagent's conversation was not kept: this chat already keeps 6 subagents open. Close one with close_subagent first."));
		assert.ok(!result.text.includes("keeps its conversation"));
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const stored = await current.store.loadSubagents(sessionId);
		assert.strictEqual(stored.length, 6);
		assert.ok(stored.every(entry => entry.autoKept === undefined && entry.state === undefined));
	});

	test("kept subagent: a failing one-off evicts the oldest auto-kept subagent when the chat is full", async () => {
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
		const rounds: Round[] = [
			progress => progress.report(new vscode.LanguageModelToolCallPart("first", SUBAGENT_TOOL_NAME, { description: "First", prompt: "Old failing task", model: "Smart (Claude)" })),
			() => { throw new Error("old failure"); },
		];
		for (let index = 0; index < 5; index++) {
			rounds.push(
				progress => progress.report(new vscode.LanguageModelToolCallPart(`open-${index}`, SUBAGENT_TOOL_NAME, { description: `Open ${index}`, prompt: `Task ${index}`, model: "Smart (Claude)", keepOpen: true })),
				progress => progress.report(new vscode.LanguageModelTextPart(`Report ${index}`)),
			);
		}
		rounds.push(
			progress => progress.report(new vscode.LanguageModelToolCallPart("second", SUBAGENT_TOOL_NAME, { description: "Second", prompt: "New failing task", model: "Smart (Claude)" })),
			() => { throw new Error("new failure"); },
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		);
		const closed: string[] = [];
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		const current = createHarness(root, new FakeBackend(rounds), source, undefined, { terminals: { closeOwner: owner => { closed.push(owner); return 0; } }, log: (event, data) => logs.push({ event, data }) });
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const stored = await current.store.loadSubagents(sessionId);
		assert.strictEqual(stored.length, 6);
		assert.strictEqual(stored.find(entry => entry.description === "First"), undefined, "the oldest auto-kept subagent was evicted");
		const fresh = stored.find(entry => entry.description === "Second");
		assert.ok(fresh);
		assert.strictEqual(fresh.state, "failed");
		assert.strictEqual(fresh.autoKept, true);
		const evicted = logs.find(entry => entry.event === "chat.subagent.auto_closed" && entry.data.reason === "limit");
		assert.ok(evicted);
		assert.ok(closed.includes(`subagent:${sessionId}/${String(evicted.data.id)}`));
	});

	test("kept subagent: a background report that finished before Stop arrives once on the next turn", async () => {
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("bg", SUBAGENT_TOOL_NAME, { description: "Early", prompt: "Finish early", model: "Smart (Claude)", background: true })),
			progress => progress.report(new vscode.LanguageModelTextPart("Early background report")),
			async (_progress, token) => new Promise<void>(resolve => { token.onCancellationRequested(() => resolve()); }),
			progress => progress.report(new vscode.LanguageModelTextPart("Next done")),
			progress => progress.report(new vscode.LanguageModelTextPart("Later done")),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("partAdded").some(message => message.part.kind === "subagent" && message.part.status === "done"), "background finished");
		await waitFor(() => backend.requests.length === 3, "main waits");
		current.webview.receive({ type: "stop" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn stops");
		current.webview.receive({ type: "send", text: "Next" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 2, "next turn");
		const nextText = backend.requests[3].messages.filter(message => message.role === vscode.LanguageModelChatMessageRole.User).map(messageText).at(-1) ?? "";
		assert.ok(nextText.includes("<subagent_reports>"));
		assert.ok(nextText.includes("Background subagents finished before the Stop; their reports were not collected:"));
		assert.ok(nextText.includes("Early background report"));
		assert.match(nextText, /## bg-[0-9a-f]{8} — Early \(ok\)/);
		current.webview.receive({ type: "send", text: "Later" });
		await waitFor(() => current.webview.ofType("run").filter(message => !message.run.running).length === 3, "third turn");
		const laterText = backend.requests[4].messages.filter(message => message.role === vscode.LanguageModelChatMessageRole.User).map(messageText).at(-1) ?? "";
		assert.ok(!laterText.includes("<subagent_reports>"));
		assert.ok(!laterText.includes("Early background report"));
	});

	test("messages a running background subagent and it continues to its report", async () => {
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const gate = deferred();
		const probe: ChatTool = {
			name: "probe",
			description: "Probe.",
			group: "files",
			inputSchema: { type: "object", properties: {} },
			readOnly: true,
			invoke: async () => {
				await gate.promise;
				return "probed";
			},
		};
		const source = createChatToolSource({
			enabledTools: () => [createSubagentTool(options), createWaitSubagentsTool(options), probe],
			groups: () => [],
			setEnabled: async () => undefined,
		});
		let bgId = "";
		const holder: { current?: Harness } = {};
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("bg", SUBAGENT_TOOL_NAME, { description: "Background check", prompt: "Do the work", model: "Smart (Claude)", background: true })),
			progress => progress.report(new vscode.LanguageModelToolCallPart("bg-probe", "probe", {})),
			async progress => {
				await waitFor(() => holder.current?.webview.ofType("partAdded").some(message => message.part.kind === "toolResult" && message.part.callId === "bg") === true, "background start result");
				const active = holder.current;
				const started = active?.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "bg");
				const found = started?.kind === "toolResult" ? /bg-[0-9a-f]{8}/.exec(started.text)?.[0] : undefined;
				if (!active || !found) {
					throw new Error("the background subagent did not start");
				}
				bgId = found;
				progress.report(new vscode.LanguageModelToolCallPart("send", SUBAGENT_TOOL_NAME, { subagentId: bgId, prompt: "Wrap up and report" }));
			},
			progress => progress.report(new vscode.LanguageModelToolCallPart("wait", WAIT_SUBAGENTS_TOOL_NAME, {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Background report")),
			progress => progress.report(new vscode.LanguageModelTextPart("Main done")),
		]);
		const current = createHarness(root, backend, source);
		holder.current = current;
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		try {
			await waitFor(() => current.webview.ofType("partAdded").some(message => message.part.kind === "toolResult" && message.part.callId === "send"), "send result");
		} finally {
			gate.resolve();
		}
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.ok(bgId);
		const results = current.webview.ofType("partAdded").map(message => message.part).filter(part => part.kind === "toolResult");
		const sendResult = results.find(part => part.kind === "toolResult" && part.callId === "send");
		assert.ok(sendResult?.kind === "toolResult" && !sendResult.isError);
		assert.strictEqual(sendResult.text, `Sent to ${bgId}. It reads the message after its current step and keeps working; its report arrives as usual (wait_subagents).`);
		const waitResult = results.find(part => part.kind === "toolResult" && part.callId === "wait");
		assert.ok(waitResult?.kind === "toolResult" && !waitResult.isError);
		assert.ok(waitResult.text.includes(`## ${bgId} — Background check (ok)`));
		assert.ok(waitResult.text.includes("Background report"));
		const messageRequest = backend.requests.find(request => request.messages.some(message => messageText(message).includes("Message from the agent that started you")));
		assert.ok(messageRequest);
		assert.ok(messageRequest.messages.some(message => messageText(message).includes("Message from the agent that started you:\n\nWrap up and report")));
		const card = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "subagent" && part.callId === "bg");
		assert.ok(card?.kind === "subagent" && card.status === "done");
		assert.ok(card.steps.some(step => step.kind === "notice" && step.text === "Message from the parent agent: Wrap up and report"));
		assert.strictEqual(card.totalSteps, card.steps.length);
		assert.ok(current.webview.ofType("textDelta").map(message => message.text).join("").includes("Main done"));
	});

	test("stopSubagent stops only one running subagent and the parent keeps working", async () => {
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
		const keepGate = deferred();
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		const backend = new FakeBackend([
			progress => {
				progress.report(new vscode.LanguageModelToolCallPart("stop-me", SUBAGENT_TOOL_NAME, { description: "One", prompt: "Work one", model: "Smart (Claude)" }));
				progress.report(new vscode.LanguageModelToolCallPart("keep-going", SUBAGENT_TOOL_NAME, { description: "Two", prompt: "Work two", model: "Smart (Claude)" }));
			},
			async (_progress, token) => new Promise<void>(resolve => { token.onCancellationRequested(() => resolve()); }),
			async progress => { await keepGate.promise; progress.report(new vscode.LanguageModelTextPart("Kept report")); },
			progress => progress.report(new vscode.LanguageModelTextPart("Main done")),
		]);
		const current = createHarness(root, backend, source, undefined, { log: (event, data) => logs.push({ event, data }) });
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => backend.requests.length === 3, "both subagents start");
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		let keptId: string;
		try {
			current.webview.receive({ type: "stopSubagent", sessionId, callId: "stop-me" });
			await waitFor(() => current.webview.ofType("partAdded").some(message => message.part.kind === "toolResult" && message.part.callId === "stop-me"), "stopped subagent result");
			const stopped = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "stop-me");
			assert.ok(stopped?.kind === "toolResult" && stopped.isError);
			assert.ok(stopped.text.startsWith("The user stopped this subagent."));
			const kept = /Subagent (sa-[0-9a-f]{4}) keeps its conversation/.exec(stopped.text)?.[1];
			assert.ok(kept);
			keptId = kept;
			assert.ok(stopped.text.includes(`Subagent ${keptId} keeps its conversation`));
			assert.ok(!current.webview.ofType("partAdded").some(message => message.part.kind === "toolResult" && message.part.callId === "keep-going"), "the other subagent keeps running");
		} finally {
			keepGate.resolve();
		}
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const keptResult = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "keep-going");
		assert.ok(keptResult?.kind === "toolResult" && !keptResult.isError);
		assert.ok(keptResult.text.includes("Kept report"));
		assert.ok(current.webview.ofType("textDelta").map(message => message.text).join("").includes("Main done"));
		assert.ok(logs.some(entry => entry.event === "chat.subagent.user_stopped" && entry.data.callId === "stop-me"));
		const stored = await current.store.loadSubagents(sessionId);
		const entry = stored.find(candidate => candidate.id === keptId);
		assert.ok(entry);
		assert.strictEqual(entry.state, "stopped");
		assert.strictEqual(entry.autoKept, true);
		assert.strictEqual(entry.report, "Stopped by the user.");
		assert.ok(current.webview.ofType("subagents").flatMap(message => message.subagents).some(agent => agent.id === keptId && agent.status === "stopped"));
	});

	test("stopSubagent on a background subagent reports an error with the kept id", async () => {
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options), createWaitSubagentsTool(options)], groups: () => [], setEnabled: async () => undefined });
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("bg", SUBAGENT_TOOL_NAME, { description: "Background check", prompt: "Do the background work", model: "Smart (Claude)", background: true })),
			async (_progress, token) => new Promise<void>(resolve => { token.onCancellationRequested(() => resolve()); }),
			progress => progress.report(new vscode.LanguageModelToolCallPart("wait", WAIT_SUBAGENTS_TOOL_NAME, {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Main done")),
		]);
		const current = createHarness(root, backend, source, undefined, { log: (event, data) => logs.push({ event, data }) });
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("partAdded").some(message => message.part.kind === "toolResult" && message.part.callId === "bg"), "background started");
		const started = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "bg");
		const bgId = started?.kind === "toolResult" ? /bg-[0-9a-f]{8}/.exec(started.text)?.[0] : undefined;
		assert.ok(bgId);
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		current.webview.receive({ type: "stopSubagent", sessionId, callId: "bg" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const waitResult = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "wait");
		assert.ok(waitResult?.kind === "toolResult" && !waitResult.isError);
		assert.ok(waitResult.text.startsWith(`## ${bgId} — Background check (error)\nThe user stopped this subagent. Subagent ${bgId} keeps its conversation`));
		assert.ok(current.webview.ofType("textDelta").map(message => message.text).join("").includes("Main done"));
		assert.ok(logs.some(entry => entry.event === "chat.subagent.user_stopped" && entry.data.callId === "bg" && entry.data.subagentId === bgId));
		const stored = await current.store.loadSubagents(sessionId);
		const entry = stored.find(candidate => candidate.id === bgId);
		assert.ok(entry);
		assert.strictEqual(entry.state, "stopped");
		assert.strictEqual(entry.autoKept, true);
		assert.strictEqual(entry.report, "Stopped by the user.");
		assert.ok(current.webview.ofType("subagents").flatMap(message => message.subagents).some(agent => agent.id === bgId && agent.status === "stopped"));
	});

	test("stopSubagent by subagentId stops a running open subagent and keeps it open", async () => {
		const options = { models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(options)], groups: () => [], setEnabled: async () => undefined });
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("open", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "First task", model: "Smart (Claude)", keepOpen: true })),
			async (_progress, token) => new Promise<void>(resolve => { token.onCancellationRequested(() => resolve()); }),
			progress => progress.report(new vscode.LanguageModelTextPart("Main done")),
		]);
		const current = createHarness(root, backend, source, undefined, { log: (event, data) => logs.push({ event, data }) });
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => backend.requests.length === 2, "subagent request");
		await waitFor(() => current.webview.ofType("subagents").some(message => message.subagents.some(agent => agent.status === "running")), "running subagent view");
		const running = current.webview.ofType("subagents").flatMap(message => message.subagents).find(agent => agent.status === "running");
		assert.ok(running);
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		current.webview.receive({ type: "stopSubagent", sessionId, subagentId: running.id });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const openResult = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "open");
		assert.ok(openResult?.kind === "toolResult" && openResult.isError);
		assert.ok(openResult.text.startsWith("The user stopped this subagent."));
		assert.ok(openResult.text.includes(`Subagent ${running.id} is still open; send it a follow-up or close it with close_subagent.`));
		assert.ok(!openResult.text.includes("keeps its conversation"));
		assert.ok(current.webview.ofType("textDelta").map(message => message.text).join("").includes("Main done"));
		assert.ok(logs.some(entry => entry.event === "chat.subagent.user_stopped" && entry.data.callId === "open" && entry.data.subagentId === running.id));
		const stored = await current.store.loadSubagents(sessionId);
		assert.strictEqual(stored.length, 1);
		assert.strictEqual(stored[0].id, running.id);
		assert.strictEqual(stored[0].state, "stopped");
		assert.strictEqual(stored[0].autoKept, undefined);
		assert.strictEqual(stored[0].report, "Stopped by the user.");
		assert.ok(current.webview.ofType("subagents").flatMap(message => message.subagents).some(agent => agent.id === running.id && agent.status === "stopped"));
	});

	test("runs a subagent and gives the parent only its report", async () => {
		const owners: Array<{ id: string; label: string } | undefined> = [];
		const closed: string[] = [];
		const probe: ChatTool = {
			name: "probe",
			description: "Read a file.",
			inputSchema: { type: "object", properties: {} },
			group: "files",
			readOnly: true,
			invoke: async (_input, _token, context) => { owners.push(context?.terminalOwner); return "probe body"; },
		};
		const subagent = createSubagentTool({ models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] });
		const source = createChatToolSource({
			enabledTools: () => [subagent, probe],
			groups: () => [{
				id: "agents",
				label: "Subagents",
				tools: [
					{ name: subagent.name, description: subagent.description, enabled: true },
					{ name: probe.name, description: probe.description, enabled: true },
				],
			}],
			setEnabled: async () => undefined,
		});
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-main", "probe", {})),
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-sub", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "Inspect a.txt", model: "Smart (Claude)" })),
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-probe", "probe", { path: "a.txt" })),
			progress => progress.report(new vscode.LanguageModelTextPart("REPORT")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const current = createHarness(root, backend, source, undefined, { terminals: { closeOwner: owner => { closed.push(owner); return 0; } } });
		harness = current;
		current.webview.receive({ type: "send", text: "Please inspect" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");

		assert.strictEqual(backend.requests.length, 5);
		assert.deepStrictEqual(owners, [{ id: `chat:${current.state.get<string>(ACTIVE_SESSION_KEY)}`, label: "Chat" }, { id: "subagent:call-sub", label: "Subagent: Check" }]);
		assert.deepStrictEqual(closed, ["subagent:call-sub"]);
		const subagentRequest = backend.requests[2];
		assert.ok(!(subagentRequest.options.tools ?? []).some(tool => tool.name === SUBAGENT_TOOL_NAME));
		assert.ok(subagentRequest.messages.some(message => messageText(message).includes("Inspect a.txt")));
		assert.ok(!subagentRequest.messages.some(message => messageText(message).includes("Please inspect")));

		const parts = current.webview.ofType("partAdded").map(message => message.part);
		const subagentPartIndex = parts.findIndex(part => part.kind === "subagent");
		assert.ok(subagentPartIndex >= 0);
		const subagentPart = parts[subagentPartIndex];
		if (subagentPart.kind !== "subagent") {
			throw new Error("expected a subagent part");
		}
		assert.strictEqual(subagentPart.callId, "call-sub");
		assert.strictEqual(subagentPart.status, "done");
		assert.strictEqual(subagentPart.modelId, "claude::smart");
		assert.ok(subagentPart.steps.some(step => step.kind === "tool" && step.name === "probe"));

		const reportIndex = parts.findIndex(part => part.kind === "toolResult" && part.callId === "call-sub");
		assert.ok(reportIndex > subagentPartIndex, "the subagent part is added before the subagent tool result");
		const report = parts[reportIndex];
		if (report.kind !== "toolResult") {
			throw new Error("expected the subagent tool result");
		}
		assert.strictEqual(report.text, "REPORT");
		assert.strictEqual(report.isError, false);

		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const persisted = await new ChatSessionStore(root).load(sessionId);
		const assistant = persisted.find(message => message.role === "assistant");
		assert.ok(assistant?.parts.some(part => part.kind === "subagent" && part.callId === "call-sub" && part.status === "done"));
	});

	test("gives a subagent memory for its own task and turns off the provider's memory block", async () => {
		const subagent = createSubagentTool({ models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] });
		const source = createChatToolSource({
			enabledTools: () => [subagent],
			groups: () => [{ id: "agents", label: "Subagents", tools: [{ name: subagent.name, description: subagent.description, enabled: true }] }],
			setEnabled: async () => undefined,
		});
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-sub", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "Inspect a.txt", model: "Smart (Claude)" })),
			progress => progress.report(new vscode.LanguageModelTextPart("REPORT")),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const memory = new FakeMemory();
		const block = "<memory>\n- [m1] Fact\n</memory>";
		memory.current = { text: block, revisions: [{ id: "m1", revision: "r1" }] };
		const current = createHarness(root, backend, source, undefined, { memory });
		harness = current;
		current.webview.receive({ type: "send", text: "Please inspect" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");

		assert.strictEqual(backend.requests.length, 3);
		assert.deepStrictEqual(memory.calls.map(call => call.query), ["Please inspect", "Inspect a.txt"]);
		assert.deepStrictEqual(memory.calls[1].known, new Map(), "a new subagent has seen no memory yet");
		const subagentRequest = backend.requests[1];
		assert.ok(subagentRequest.messages.some(message => messageText(message).includes(`${block}\n<userRequest>\nInspect a.txt\n</userRequest>`)));
		assert.strictEqual(subagentRequest.options.modelOptions?._aabSkipSharedMemory, true);
	});

	test("an unknown subagent model gives an error result and the turn continues", async () => {
		const subagent = createSubagentTool({ models: () => [{ id: "claude::smart", label: "Smart (Claude)", useWhen: "tests" }] });
		const source = createChatToolSource({
			enabledTools: () => [subagent],
			groups: () => [],
			setEnabled: async () => undefined,
		});
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-sub", SUBAGENT_TOOL_NAME, { description: "Check", prompt: "x", model: "Missing Model" })),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		const current = createHarness(root, backend, source);
		harness = current;
		current.webview.receive({ type: "send", text: "Delegate" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");

		assert.strictEqual(backend.requests.length, 2);
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult");
		if (result?.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.strictEqual(result.callId, "call-sub");
		assert.strictEqual(result.isError, true);
		assert.ok(result.text.includes('Unknown subagent model "Missing Model"'));
		assert.strictEqual(current.webview.ofType("textDelta").map(delta => delta.text).join(""), "Done");
	});

	test("sends attachments as a rendered block and keeps only display info", async () => {
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("Done."))]);
		const fake = new FakeAttachments();
		fake.contents = [{ attachment: ATTACHMENT, text: "const a = 1;" }];
		const current = createHarness(root, backend, undefined, undefined, { attachments: fake });
		harness = current;
		current.webview.receive({ type: "send", text: "Explain", attachments: [ATTACHMENT] });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");

		const block = renderAttachments([{ attachment: ATTACHMENT, text: "const a = 1;" }]);
		assert.strictEqual(messageText(backend.requests[0].messages.at(-1)!), `${block}\n<userRequest>\nExplain\n</userRequest>`);
		assert.deepStrictEqual(fake.reads, [[ATTACHMENT]]);

		const added = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "user");
		assert.deepStrictEqual(added?.attachments, [STORED_ATTACHMENT]);
		assert.strictEqual(added?.attachmentContext, undefined);

		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const initUser = current.webview.ofType("init")[0].messages.find(message => message.role === "user");
		assert.deepStrictEqual(initUser?.attachments, [STORED_ATTACHMENT]);
		assert.strictEqual(initUser?.attachmentContext, undefined);

		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const persisted = (await new ChatSessionStore(root).load(sessionId)).find(message => message.role === "user");
		assert.deepStrictEqual(persisted?.attachments, [STORED_ATTACHMENT]);
		assert.strictEqual(persisted?.attachmentContext, block);
	});

	test("marks the attachments the model did not get on the stored message", async () => {
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("Done."))]);
		const fake = new FakeAttachments();
		fake.contents = [
			{ attachment: ATTACHMENT, text: "const a = 1;" },
			{ attachment: FILE_ATTACHMENT, error: "the file is larger than 2 MB" },
		];
		const current = createHarness(root, backend, undefined, undefined, { attachments: fake });
		harness = current;
		// The webview cannot set an error itself.
		current.webview.receive({ type: "send", text: "Explain", attachments: [{ ...ATTACHMENT, error: "spoofed" }, FILE_ATTACHMENT] });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");

		const added = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "user");
		assert.deepStrictEqual(added?.attachments, [STORED_ATTACHMENT, { ...FILE_ATTACHMENT, error: "the file is larger than 2 MB" }]);
		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const persisted = (await new ChatSessionStore(root).load(sessionId)).find(message => message.role === "user");
		assert.deepStrictEqual(persisted?.attachments, added?.attachments);
	});

	test("tells the model and the user when the attachments cannot be read at all", async () => {
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("Done."))]);
		const fake = new FakeAttachments();
		fake.read = async () => {
			throw new Error("no access");
		};
		const current = createHarness(root, backend, undefined, undefined, { attachments: fake });
		harness = current;
		current.webview.receive({ type: "send", text: "Explain", attachments: [FILE_ATTACHMENT] });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");

		const missing = { ...FILE_ATTACHMENT, error: "could not be read: no access" };
		const block = renderAttachments([{ attachment: FILE_ATTACHMENT, error: missing.error }]);
		assert.strictEqual(messageText(backend.requests[0].messages.at(-1)!), `${block}\n<userRequest>\nExplain\n</userRequest>`);
		const added = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "user");
		assert.deepStrictEqual(added?.attachments, [missing]);
	});

	test("posts picked and dropped attachments back to the requesting webview", async () => {
		const fake = new FakeAttachments();
		const file: ChatAttachment = { id: "att-2", kind: "file", path: "src/b.ts", uri: "file:///src/b.ts" };
		fake.picked = [ATTACHMENT];
		fake.from = [file];
		const current = createHarness(root, new FakeBackend(), undefined, undefined, { attachments: fake });
		harness = current;
		current.webview.receive({ type: "pickAttachments" });
		await waitFor(() => current.webview.ofType("attachmentsAdded").length === 1, "picked attachments");
		assert.deepStrictEqual(current.webview.ofType("attachmentsAdded")[0].attachments, [ATTACHMENT]);

		current.webview.receive({ type: "addAttachments", uris: ["file:///src/b.ts", "file:///src/c.ts"], target: "edit" });
		await waitFor(() => current.webview.ofType("attachmentsAdded").length === 2, "dropped attachments");
		assert.deepStrictEqual(fake.fromUriCalls, [["file:///src/b.ts", "file:///src/c.ts"]]);
		assert.deepStrictEqual(current.webview.ofType("attachmentsAdded")[1].attachments, [file]);
		assert.strictEqual(current.webview.ofType("attachmentsAdded")[1].target, "edit");
		assert.ok(!("target" in current.webview.ofType("attachmentsAdded")[0]));
		current.webview.receive({ type: "pickAttachments", target: "invalid" });
		await waitFor(() => current.webview.ofType("attachmentsAdded").length === 3, "invalid target ignored");
		assert.ok(!("target" in current.webview.ofType("attachmentsAdded")[2]));
	});

	test("editing a message reuses its attachment context without reading the files again", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("First.")),
			progress => progress.report(new vscode.LanguageModelTextPart("Second.")),
		]);
		const fake = new FakeAttachments();
		fake.contents = [{ attachment: ATTACHMENT, text: "const a = 1;" }];
		const current = createHarness(root, backend, undefined, undefined, { attachments: fake });
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "First", attachments: [ATTACHMENT] });
		await waitFor(() => finished() === 1, "first turn");
		assert.strictEqual(fake.reads.length, 1);
		const user = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "user");
		assert.ok(user);

		current.webview.receive({ type: "editMessage", messageId: user.id, text: "Second" });
		await waitFor(() => finished() === 2 && backend.requests.length === 2, "edited turn");
		assert.strictEqual(fake.reads.length, 1, "the edit must not read the files again");
		const block = renderAttachments([{ attachment: ATTACHMENT, text: "const a = 1;" }]);
		assert.strictEqual(messageText(backend.requests[1].messages.at(-1)!), `${block}\n<userRequest>\nSecond\n</userRequest>`);
		const resent = current.webview.ofType("messageAdded").map(message => message.message).filter(message => message.role === "user").at(-1);
		assert.deepStrictEqual(resent?.attachments, [STORED_ATTACHMENT]);
	});

	test("editing with the same attachments keeps the rendered block", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("First.")),
			progress => progress.report(new vscode.LanguageModelTextPart("Second.")),
		]);
		const fake = new FakeAttachments();
		fake.contents = [{ attachment: ATTACHMENT, text: "const a = 1;" }];
		const current = createHarness(root, backend, undefined, undefined, { attachments: fake });
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "First", attachments: [ATTACHMENT] });
		await waitFor(() => finished() === 1, "first turn");
		const user = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "user");
		assert.ok(user);

		current.webview.receive({ type: "editMessage", messageId: user.id, text: "Second", attachments: [STORED_ATTACHMENT] });
		await waitFor(() => finished() === 2 && backend.requests.length === 2, "edited turn");
		assert.strictEqual(fake.reads.length, 1, "the same attachments are not read again");
		const block = renderAttachments([{ attachment: ATTACHMENT, text: "const a = 1;" }]);
		assert.strictEqual(messageText(backend.requests[1].messages.at(-1)!), `${block}\n<userRequest>\nSecond\n</userRequest>`);
		const resent = current.webview.ofType("messageAdded").map(message => message.message).filter(message => message.role === "user").at(-1);
		assert.deepStrictEqual(resent?.attachments, [STORED_ATTACHMENT]);
		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const persisted = (await new ChatSessionStore(root).load(sessionId)).filter(message => message.role === "user").at(-1);
		assert.strictEqual(persisted?.attachmentContext, block);
	});

	test("removing an attachment from an edited message renders without it", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("First.")),
			progress => progress.report(new vscode.LanguageModelTextPart("Second.")),
		]);
		const fake = new FakeAttachments();
		fake.contents = [
			{ attachment: ATTACHMENT, text: "const a = 1;" },
			{ attachment: FILE_ATTACHMENT, text: "export const b = 2;" },
		];
		const current = createHarness(root, backend, undefined, undefined, { attachments: fake });
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "First", attachments: [ATTACHMENT, FILE_ATTACHMENT] });
		await waitFor(() => finished() === 1, "first turn");
		const user = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "user");
		assert.ok(user);
		fake.contents = [{ attachment: ATTACHMENT, text: "const a = 1;" }];

		current.webview.receive({ type: "editMessage", messageId: user.id, text: "Second", attachments: [STORED_ATTACHMENT] });
		await waitFor(() => finished() === 2 && backend.requests.length === 2, "edited turn");
		assert.strictEqual(fake.reads.length, 2, "the remaining attachment is read again");
		const block = renderAttachments([{ attachment: ATTACHMENT, text: "const a = 1;" }]);
		assert.strictEqual(messageText(backend.requests[1].messages.at(-1)!), `${block}\n<userRequest>\nSecond\n</userRequest>`);
		const resent = current.webview.ofType("messageAdded").map(message => message.message).filter(message => message.role === "user").at(-1);
		assert.deepStrictEqual(resent?.attachments, [STORED_ATTACHMENT]);
	});

	test("adding an attachment to an edited message reads it", async () => {
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelTextPart("First.")),
			progress => progress.report(new vscode.LanguageModelTextPart("Second.")),
		]);
		const fake = new FakeAttachments();
		fake.contents = [{ attachment: ATTACHMENT, text: "const a = 1;" }];
		const current = createHarness(root, backend, undefined, undefined, { attachments: fake });
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "First", attachments: [ATTACHMENT] });
		await waitFor(() => finished() === 1, "first turn");
		const user = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "user");
		assert.ok(user);
		fake.contents = [
			{ attachment: ATTACHMENT, text: "const a = 1;" },
			{ attachment: FILE_ATTACHMENT, text: "export const b = 2;" },
		];

		current.webview.receive({ type: "editMessage", messageId: user.id, text: "Second", attachments: [STORED_ATTACHMENT, FILE_ATTACHMENT] });
		await waitFor(() => finished() === 2 && backend.requests.length === 2, "edited turn");
		assert.deepStrictEqual(fake.reads[1], [STORED_ATTACHMENT, FILE_ATTACHMENT]);
		const block = renderAttachments([
			{ attachment: ATTACHMENT, text: "const a = 1;" },
			{ attachment: FILE_ATTACHMENT, text: "export const b = 2;" },
		]);
		assert.strictEqual(messageText(backend.requests[1].messages.at(-1)!), `${block}\n<userRequest>\nSecond\n</userRequest>`);
		const resent = current.webview.ofType("messageAdded").map(message => message.message).filter(message => message.role === "user").at(-1);
		assert.deepStrictEqual(resent?.attachments, [STORED_ATTACHMENT, FILE_ATTACHMENT]);
	});

	test("drops invalid attachments but still sends the text", async () => {
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("Done."))]);
		const fake = new FakeAttachments();
		const current = createHarness(root, backend, undefined, undefined, { attachments: fake });
		harness = current;
		current.webview.receive({ type: "send", text: "Hello", attachments: [{ id: "x", kind: "file", path: "p" } as unknown as ChatAttachment] });
		await waitFor(() => backend.requests.length === 1, "request");
		assert.strictEqual(messageText(backend.requests[0].messages.at(-1)!), "Hello");
		assert.strictEqual(fake.reads.length, 0);
		const added = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "user");
		assert.strictEqual(added?.attachments, undefined);
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
	});

	test("a finished turn writes an end marker", async () => {
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("Done."))]);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "send", text: "Question" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);

		await current.store.flush();
		const loaded = await new ChatSessionStore(root).loadSession(sessionId);
		assert.deepStrictEqual(loaded.messages.map(message => message.role), ["user", "assistant"]);
		assert.strictEqual(loaded.interruptedMessageId, undefined);
	});

	test("reopening an interrupted answer warns once and retryable", async () => {
		const store = new ChatSessionStore(root);
		const meta = await store.create("codex::fast");
		await store.appendMessage(meta.id, { id: "u1", role: "user", turn: 1, createdAt: 1, parts: [{ kind: "text", text: "One" }] });
		await store.appendMessage(meta.id, { id: "a1", role: "assistant", turn: 1, createdAt: 1, modelId: "codex::fast", parts: [{ kind: "text", text: "First" }] });
		await store.endMessage(meta.id, "a1");
		await store.appendMessage(meta.id, { id: "u2", role: "user", turn: 2, createdAt: 2, parts: [{ kind: "text", text: "Two" }] });
		await store.appendMessage(meta.id, { id: "a2", role: "assistant", turn: 2, createdAt: 2, modelId: "codex::fast", parts: [{ kind: "text", text: "Second" }] });

		const countWarnings = (init: HostMessage & { type: "init" }): number =>
			init.messages.flatMap(message => message.parts).filter(part => part.kind === "notice" && part.text === INTERRUPTED_TEXT).length;

		const first = createHarness(root, new FakeBackend());
		harness = first;
		await first.state.update(ACTIVE_SESSION_KEY, meta.id);
		first.webview.receive({ type: "ready" });
		await waitFor(() => first.webview.ofType("init").length === 1, "first init");
		const opened = first.webview.ofType("init")[0];
		const last = opened.messages.at(-1);
		assert.strictEqual(last?.id, "a2");
		assert.deepStrictEqual(last?.parts.at(-1), { kind: "notice", level: "warning", text: INTERRUPTED_TEXT, retryable: true });
		assert.strictEqual(countWarnings(opened), 1);
		first.controller.dispose();
		first.webview.dispose();

		const second = createHarness(root, new FakeBackend());
		harness = second;
		await second.state.update(ACTIVE_SESSION_KEY, meta.id);
		second.webview.receive({ type: "ready" });
		await waitFor(() => second.webview.ofType("init").length === 1, "second init");
		assert.strictEqual(countWarnings(second.webview.ofType("init")[0]), 1);
	});

	test("a start offers to continue an answer the closing window cut off, also in a chat that is not shown", async () => {
		const hang: Round = async (progress, token) => {
			progress.report(new vscode.LanguageModelTextPart("Working"));
			await new Promise<void>(resolve => token.onCancellationRequested(() => resolve()));
			throw new vscode.CancellationError();
		};
		const first = createHarness(root, new FakeBackend([hang]));
		harness = first;
		first.webview.receive({ type: "send", text: "long work" });
		await waitFor(() => first.webview.ofType("textDelta").length + first.webview.ofType("partAdded").length > 0, "the answer");
		const left = first.state.get<Record<string, string>>("llamacpp.chat.runningAnswers");
		const [sessionId] = Object.keys(left ?? {});
		assert.ok(sessionId);
		first.controller.dispose();
		first.webview.dispose();
		await new Promise(resolve => setTimeout(resolve, 100));

		const backend = new FakeBackend([textRound("Finished.")]);
		const notices: string[] = [];
		const second = createHarness(root, backend, undefined, undefined, { notify: async message => { notices.push(message); return true; } });
		harness = second;
		const other = await second.store.create("codex::fast");
		await second.state.update(ACTIVE_SESSION_KEY, other.id);
		await second.state.update("llamacpp.chat.runningAnswers", left);
		// The harness read the state before it was there, as a new window does not.
		(second.controller as unknown as { _answersLeft: unknown })._answersLeft = left;
		await second.controller.preload();
		assert.strictEqual(notices.length, 1);
		assert.match(notices[0], /^VS Code closed while "long work" was being answered\.$/);
		await waitFor(() => backend.requests.length === 1, "the continuation");
		assert.match(messageText(backend.requests[0].messages.at(-1)!), /interrupted: VS Code closed or reloaded/);
		await waitFor(() => second.state.get("llamacpp.chat.runningAnswers") === undefined, "nothing left over");
		const messages = (await second.store.loadSession(sessionId)).messages;
		assert.strictEqual(messages.filter(message => message.continuation).length, 1);
	});

	test("live commands reach the window and a viewer of their chat, and Stop goes to that chat only", async () => {
		const changed = new vscode.EventEmitter<{ chatId: string; command: ChatLiveCommand }>();
		const stops: string[][] = [];
		const command: ChatLiveCommand = { callId: "call-1", startedAt: 1, output: "line" };
		const remote = remoteSwitch(true);
		const current = createHarness(root, new FakeBackend(), undefined, undefined, {
			remote: remote.deps,
			liveCommands: { list: () => [command], stop: (chatId, callId) => { stops.push([chatId, callId]); return true; }, onChange: changed.event },
		});
		harness = current;
		try {
			current.webview.receive({ type: "ready" });
			await waitFor(() => current.webview.ofType("init").length === 1, "init");
			const init = current.webview.ofType("init")[0];
			assert.deepStrictEqual(init.liveCommands, [command]);
			changed.fire({ chatId: init.session.id, command });
			changed.fire({ chatId: "another", command });
			assert.strictEqual(current.webview.ofType("liveCommand").length, 1);
			current.webview.receive({ type: "stopCommand", callId: "call-1" });
			await waitFor(() => stops.length === 1, "stop");
			assert.deepStrictEqual(stops, [[init.session.id, "call-1"]]);
		} finally {
			changed.dispose();
			remote.dispose();
		}
	});

	test("a failed turn is retryable and a stopped turn is not", async () => {
		const backend = new FakeBackend([
			() => {
				throw new Error("provider failed");
			},
			async (progress, token) => {
				progress.report(new vscode.LanguageModelTextPart("Working"));
				await new Promise<void>(resolve => token.onCancellationRequested(() => resolve()));
				throw new vscode.CancellationError();
			},
		]);
		const current = createHarness(root, backend);
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "fails" });
		await waitFor(() => finished() === 1, "failed turn");
		const failed = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "notice");
		assert.deepStrictEqual(failed, { kind: "notice", level: "error", text: "provider failed", retryable: true });

		current.webview.receive({ type: "send", text: "stops" });
		await waitFor(() => current.webview.ofType("run").at(-1)?.run.running === true, "second run");
		current.webview.receive({ type: "stop" });
		await waitFor(() => finished() === 2, "stopped turn");
		const notices = current.webview.ofType("partAdded").map(message => message.part).filter(part => part.kind === "notice");
		assert.deepStrictEqual(notices.at(-1), { kind: "notice", level: "info", text: "Stopped." });
	});

	test("interrupted answer digest includes results, plan and text and respects caps", () => {
		const message: ChatMessage = { id: "a", role: "assistant", turn: 1, createdAt: 0, parts: [
			{ kind: "toolCall", callId: "a", name: "read_file", input: { filePath: "src/a.ts", startLine: 1, endLine: 200 } },
			{ kind: "toolResult", callId: "a", text: "ok\nsecond line" },
			{ kind: "toolCall", callId: "b", name: "run_in_terminal", input: { command: "npm test" } },
			{ kind: "toolResult", callId: "b", text: "failed\nmore", isError: true },
			{ kind: "toolCall", callId: "c", name: "read_file", input: {} },
			{ kind: "toolCall", callId: "d", name: TODO_TOOL_NAME, input: { todoList: [{ id: 1, title: "one", status: "completed" }, { id: 2, title: "two", status: "in-progress" }, { id: 3, title: "three", status: "not-started" }] } },
			{ kind: "toolResult", callId: "d", text: "Todo list updated." },
			{ kind: "subagent", callId: "e", description: "inspect", modelId: "m", modelName: "M", status: "done", steps: [], startedAt: 0 },
			{ kind: "toolCall", callId: "f", name: "multi_replace_string_in_file", input: { explanation: "x", replacements: [{ filePath: "src/b.ts", oldString: "a", newString: "b" }, { filePath: "src/c.ts", oldString: "a", newString: "b" }] } },
			{ kind: "toolResult", callId: "f", text: "Edited 2 files." },
			{ kind: "toolCall", callId: "g", name: "create_file", input: { filePath: "src/new.ts", content: "x" } },
			{ kind: "toolResult", callId: "g", text: "Created src/new.ts" },
			{ kind: "toolCall", callId: "h", name: "replace_string_in_file", input: { filePath: "src/failed.ts", oldString: "a", newString: "b" } },
			{ kind: "toolResult", callId: "h", text: "oldString not found", isError: true },
			{ kind: "toolCall", callId: "i", name: "fetch_webpage", input: { urls: ["https://example.com"], query: "docs" } },
			{ kind: "toolCall", callId: "j", name: "custom_tool", input: { count: 3, label: "short label" } },
			{ kind: "text", text: "a".repeat(100) + "z".repeat(700) },
		] };
		const digest = interruptedAnswerDigest(message)!;
		assert.ok(digest.startsWith("What the interrupted answer already did (from the chat log):\nTools:\n1. read_file src/a.ts (lines 1-200) → ok\n"));
		assert.match(digest, /\n2\. run_in_terminal `npm test` → error: failed\n/);
		assert.match(digest, /\n3\. read_file → \(no result: interrupted\)\n/);
		assert.match(digest, /subagent "inspect" → done/);
		assert.match(digest, /multi_replace_string_in_file src\/b\.ts, src\/c\.ts → Edited 2 files\./);
		assert.match(digest, /fetch_webpage docs → \(no result: interrupted\)/);
		assert.match(digest, /custom_tool short label → /);
		assert.match(digest, /\nFiles changed: src\/b\.ts, src\/c\.ts, src\/new\.ts \(new\)\n/, "failed edits are not listed");
		assert.match(digest, /\nPlan: \[x\] one; \[~\] two; \[ \] three\n/);
		assert.ok(digest.endsWith(`\nLast text: ${"z".repeat(600)}`));
		assert.strictEqual(interruptedAnswerDigest({ ...message, parts: [] }), undefined);
		assert.strictEqual(interruptedAnswerDigest({ ...message, parts: [{ kind: "text", text: "  " }] }), undefined);
		assert.strictEqual(interruptedAnswerDigest({ ...message, parts: [{ kind: "text", text: "Only text." }] }), "What the interrupted answer already did (from the chat log):\nLast text: Only text.");

		message.parts = Array.from({ length: 50 }, (_, index) => ({ kind: "toolCall" as const, callId: String(index), name: "read_file", input: { path: `f${index}.ts` } }));
		const capped = interruptedAnswerDigest(message)!;
		assert.match(capped, /\nTools:\n10 earlier calls omitted\n11\. read_file f10\.ts/);
		assert.match(capped, /\n50\. read_file f49\.ts → \(no result: interrupted\)$/);

		message.parts = [
			...Array.from({ length: 40 }, (_, index) => ({ kind: "toolCall" as const, callId: String(index), name: "read_file", input: { path: `${index}-${"x".repeat(190)}` } })),
			{ kind: "text", text: "tail" },
		];
		const long = interruptedAnswerDigest(message)!;
		assert.ok(long.length <= 6000, `digest is ${long.length} characters`);
		assert.match(long, /earlier calls omitted/);
		assert.match(long, /39-x+ → \(no result: interrupted\)\nLast text: tail$/, "the latest calls and the text stay");
	});

	test("retryTurn continues the failed answer and keeps its work, changes and rendered attachments", async () => {
		const calls: string[] = [];
		const tracker = new FakeTracker(calls);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-w", "writer", {})),
			() => {
				throw new Error("provider failed");
			},
			progress => progress.report(new vscode.LanguageModelTextPart("Recovered.")),
		]);
		const fake = new FakeAttachments();
		fake.contents = [{ attachment: ATTACHMENT, text: "const a = 1;" }];
		const current = createHarness(root, backend, loggingTools(calls), tracker, { attachments: fake });
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "Explain", attachments: [ATTACHMENT] });
		await waitFor(() => finished() === 1, "failed turn");
		const assistant = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "assistant");
		assert.ok(assistant);

		current.webview.receive({ type: "retryTurn", messageId: assistant.id });
		await waitFor(() => finished() === 2 && backend.requests.length === 3, "continued turn");
		assert.deepStrictEqual(current.webview.ofType("truncated"), [], "Retry discards nothing");
		assert.ok(calls.includes("end:1:tree-before"), "the failed turn records its changes");
		assert.ok(!calls.some(call => call.startsWith("forget:") || call.startsWith("undoSince:")), "Keep/Undo keeps the failed turn's changes");
		const continued = backend.requests[2].messages;
		const block = renderAttachments([{ attachment: ATTACHMENT, text: "const a = 1;" }]);
		assert.ok(continued.some(message => messageText(message) === `${block}\n<userRequest>\nExplain\n</userRequest>`), "the original request stays");
		assert.ok(continued.some(message => message.content.some(part => part instanceof vscode.LanguageModelToolCallPart && part.callId === "call-w")),
			"the model sees the tool round of the failed answer");
		assert.match(messageText(continued.at(-1)!), /What the interrupted answer already did \(from the chat log\):\nTools:\n1\. writer/);
		assert.ok(messageText(continued.at(-1)!).startsWith(`${continuationRequest("provider failed")}\n\nWhat the interrupted answer`), "the request wording stays and the digest follows it");
		assert.ok(!continuationRequest("provider failed").includes("What the interrupted answer"), "no digest without one");
		assert.match(continuationRequest("provider failed"), /with this error:\nprovider failed\n.*continue the same task from where it stopped/s);
		assert.strictEqual(fake.reads.length, 1, "the attachments are not read again");
		const marker = current.webview.ofType("messageAdded").map(message => message.message).filter(message => message.role === "user").at(-1);
		assert.deepStrictEqual(marker?.continuation, { error: "provider failed" });

		await current.store.flush();
		const sessionId = current.state.get<string>(ACTIVE_SESSION_KEY);
		assert.ok(sessionId);
		const loaded = await new ChatSessionStore(root).loadSession(sessionId);
		assert.deepStrictEqual(loaded.messages.map(message => message.role), ["user", "assistant", "user", "assistant"]);
		assert.deepStrictEqual(loaded.messages[1].parts.at(-1), { kind: "notice", level: "error", text: "provider failed", retryable: true });
		assert.deepStrictEqual(loaded.messages[2].continuation, { error: "provider failed" });
		assert.deepStrictEqual(loaded.messages[2].parts, [{ kind: "text", text: messageText(continued.at(-1)!) }]);
		assert.deepStrictEqual(loaded.messages[3].parts, [{ kind: "text", text: "Recovered." }]);
		assert.strictEqual(loaded.interruptedMessageId, undefined);
	});

	test("retryTurn ignores an answer that is no longer the last message", async () => {
		const backend = new FakeBackend([
			() => {
				throw new Error("provider failed");
			},
			progress => progress.report(new vscode.LanguageModelTextPart("Second.")),
		]);
		const current = createHarness(root, backend);
		harness = current;
		const finished = (): number => current.webview.ofType("run").filter(message => !message.run.running).length;
		current.webview.receive({ type: "send", text: "One" });
		await waitFor(() => finished() === 1, "failed turn");
		const failed = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "assistant");
		assert.ok(failed);
		current.webview.receive({ type: "send", text: "Two" });
		await waitFor(() => finished() === 2, "second turn");
		current.webview.receive({ type: "retryTurn", messageId: failed.id });
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		assert.strictEqual(backend.requests.length, 2);
	});

	test("ignores retryTurn while the chat is running", async () => {
		const gate = deferred();
		const backend = new FakeBackend([
			async progress => {
				progress.report(new vscode.LanguageModelTextPart("Working"));
				await gate.promise;
				progress.report(new vscode.LanguageModelTextPart("Done."));
			},
		]);
		const current = createHarness(root, backend);
		harness = current;
		current.webview.receive({ type: "send", text: "Question" });
		await waitFor(() => current.webview.ofType("textDelta").length > 0, "first delta");
		const assistant = current.webview.ofType("messageAdded").map(message => message.message).find(message => message.role === "assistant");
		assert.ok(assistant);

		current.webview.receive({ type: "retryTurn", messageId: assistant.id });
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		assert.strictEqual(backend.requests.length, 1);
		assert.deepStrictEqual(current.webview.ofType("truncated"), []);

		gate.resolve();
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.strictEqual(backend.requests.length, 1);
		assert.deepStrictEqual(current.webview.ofType("truncated"), []);
		assert.strictEqual(current.webview.ofType("messageAdded").length, 2);
	});

	test("a writing turn marks its changes open and loading a chat recovers the mark", async () => {
		const calls: string[] = [];
		const tracker = new FakeRecoveringTracker(calls);
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-w", "writer", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
		]);
		const current = createHarness(root, backend, loggingTools(calls), tracker);
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const first = current.webview.ofType("init")[0].session.id;
		assert.deepStrictEqual(tracker.recovered, [first]);

		current.webview.receive({ type: "send", text: "edit a file" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const opened = calls.indexOf("markOpen:1");
		assert.ok(opened >= 0, "the writing turn must mark its change window open");
		assert.ok(opened < calls.indexOf("end:1:tree-before"), "the mark comes before the turn ends");

		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		const second = current.webview.ofType("init")[1].session.id;
		assert.notStrictEqual(second, first);
		assert.deepStrictEqual(tracker.recovered, [first, second]);

		current.webview.receive({ type: "openSession", sessionId: first });
		await waitFor(() => current.webview.ofType("init").length === 3, "third init");
		assert.deepStrictEqual(tracker.recovered, [first, second, first]);
	});

	test("attaches pasted files and sends their images to a model that accepts images", async () => {
		const model: vscode.LanguageModelChatInformation = {
			id: "codex::eye", name: "Eye (Codex)", family: "codex", version: "1", maxInputTokens: 100_000, maxOutputTokens: 4_000,
			capabilities: { toolCalling: true, imageInput: true },
		};
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("A cat."))], [model]);
		const attachments = new FakeAttachments();
		const shot: ChatAttachment = { id: "shot", kind: "file", path: "pasted-20261120-090507.png", uri: "file:///store/pasted-20261120-090507.png" };
		attachments.pasted = [shot];
		attachments.contents = [{ attachment: shot, image: { mimeType: "image/png", data: "iVBORw==", byteLength: 4, name: shot.path } }];
		const current = createHarness(root, backend, undefined, undefined, { attachments });
		harness = current;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");

		current.webview.receive({ type: "pasteFiles", target: "edit", files: [{ name: "image.png", mimeType: "image/png", data: "iVBORw==" }] });
		await waitFor(() => current.webview.ofType("attachmentsAdded").length === 1, "pasted attachment");
		assert.deepStrictEqual(attachments.pastes, [[{ name: "image.png", mimeType: "image/png", data: "iVBORw==" }]]);
		assert.deepStrictEqual(current.webview.ofType("attachmentsAdded")[0].attachments, [shot]);
		assert.strictEqual(current.webview.ofType("attachmentsAdded")[0].target, "edit");
		// A malformed paste is dropped before it reaches the attachment source.
		current.webview.receive({ type: "pasteFiles", files: [{ name: "x.png", mimeType: "image/png" }] });

		current.webview.receive({ type: "send", text: "What is this?", attachments: [shot] });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		const user = backend.requests[0].messages.find(message => message.role === vscode.LanguageModelChatMessageRole.User);
		const image = user?.content.find((part): part is vscode.LanguageModelDataPart => part instanceof vscode.LanguageModelDataPart);
		assert.strictEqual(image?.mimeType, "image/png");
		assert.deepStrictEqual(Buffer.from(image.data), Buffer.from("iVBORw==", "base64"));
		const shown = current.webview.ofType("messageAdded").find(message => message.message.role === "user")?.message;
		assert.strictEqual(shown?.images, undefined, "the webview gets the chip, not the bytes");
		assert.deepStrictEqual(attachments.pastes.length, 1);
	});

	test("keeps a draft per chat and gives it back after a reload", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		const drafts = (): Record<string, { text: string }> => current.state.get<Record<string, { text: string }>>(DRAFTS_KEY) ?? {};
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const first = current.webview.ofType("init")[0];
		assert.strictEqual(first.draft, undefined);

		current.webview.receive({ type: "saveDraft", sessionId: first.session.id, text: "half a thought", attachments: [FILE_ATTACHMENT] });
		await waitFor(() => drafts()[first.session.id]?.text === "half a thought", "first draft saved");

		// The new chat starts empty; the first one has no messages, but its draft keeps it.
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		const second = current.webview.ofType("init")[1];
		assert.notStrictEqual(second.session.id, first.session.id);
		assert.strictEqual(second.draft, undefined);
		assert.ok(await current.store.get(first.session.id), "a chat with a draft is not removed when left");
		current.webview.receive({ type: "listSessions" });
		await waitFor(() => current.webview.ofType("sessions").length > 0, "sessions");
		assert.ok(current.webview.ofType("sessions").at(-1)?.sessions.some(meta => meta.id === first.session.id));

		current.webview.receive({ type: "saveDraft", sessionId: second.session.id, text: "another", attachments: [] });
		await waitFor(() => drafts()[second.session.id]?.text === "another", "second draft saved");

		current.webview.receive({ type: "openSession", sessionId: first.session.id });
		await waitFor(() => current.webview.ofType("init").length === 3, "third init");
		assert.deepStrictEqual(current.webview.ofType("init")[2].draft, { text: "half a thought", attachments: [FILE_ATTACHMENT] });

		// Reload: a new controller over the same storage shows the same chat with its draft.
		await current.store.flush();
		const reloaded = new ChatController({
			backend: new FakeBackend(),
			onDidChangeModels: NEVER_FIRES,
			store: new ChatSessionStore(root),
			tools: fakeTools(() => ({ text: "", isError: false })).executor,
			state: current.state,
		});
		const view = new FakeWebview();
		reloaded.attach(view.asWebview());
		try {
			view.receive({ type: "ready" });
			await waitFor(() => view.ofType("init").length === 1, "init after reload");
			const restored = view.ofType("init")[0];
			assert.strictEqual(restored.session.id, first.session.id);
			assert.deepStrictEqual(restored.draft, { text: "half a thought", attachments: [FILE_ATTACHMENT] });
		} finally {
			reloaded.dispose();
			view.dispose();
		}
	});

	test("clears a draft when its chat sends or is deleted, and drops an untouched empty chat", async () => {
		const backend = new FakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("ok"))]);
		const current = createHarness(root, backend);
		harness = current;
		const drafts = (): Record<string, unknown> => current.state.get<Record<string, unknown>>(DRAFTS_KEY) ?? {};
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const first = current.webview.ofType("init")[0].session.id;

		current.webview.receive({ type: "saveDraft", sessionId: first, text: "hello", attachments: [] });
		await waitFor(() => first in drafts(), "draft saved");
		current.webview.receive({ type: "send", text: "hello" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn end");
		assert.ok(!(first in drafts()), "sending clears the draft");

		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 2, "second init");
		const second = current.webview.ofType("init")[1].session.id;
		current.webview.receive({ type: "saveDraft", sessionId: second, text: "doomed", attachments: [] });
		await waitFor(() => second in drafts(), "second draft saved");
		current.webview.receive({ type: "deleteSession", sessionId: second });
		await waitFor(() => current.webview.ofType("init").length === 3, "init after delete");
		assert.ok(!(second in drafts()), "deleting a chat deletes its draft");

		// A late save of the deleted chat does not bring its draft back.
		current.webview.receive({ type: "saveDraft", sessionId: second, text: "late", attachments: [] });
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		assert.ok(!(second in drafts()));

		// An empty chat whose draft was emptied again is removed when left, as before.
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === 4, "fourth init");
		const third = current.webview.ofType("init")[3].session.id;
		current.webview.receive({ type: "saveDraft", sessionId: third, text: "x", attachments: [] });
		await waitFor(() => third in drafts(), "third draft saved");
		current.webview.receive({ type: "saveDraft", sessionId: third, text: "  ", attachments: [] });
		await waitFor(() => !(third in drafts()), "empty draft removed");
		current.webview.receive({ type: "openSession", sessionId: first });
		await waitFor(() => current.webview.ofType("init").length === 5, "fifth init");
		await waitForAsync(async () => (await current.store.get(third)) === undefined, "untouched chat removed");
	});

	test("shares the shown chat's draft with the other views and caps its text", async () => {
		const current = createHarness(root, new FakeBackend());
		harness = current;
		const other = new FakeWebview();
		current.controller.attach(other.asWebview());
		try {
			current.webview.receive({ type: "ready" });
			await waitFor(() => current.webview.ofType("init").length === 1, "init");
			const sessionId = current.webview.ofType("init")[0].session.id;
			current.webview.receive({ type: "saveDraft", sessionId, text: "x".repeat(100_050), attachments: [STORED_ATTACHMENT] });
			await waitFor(() => other.ofType("draft").length === 1, "draft in the other view");
			const shared = other.ofType("draft")[0];
			assert.strictEqual(shared.sessionId, sessionId);
			assert.strictEqual(shared.draft.text.length, 100_000);
			assert.deepStrictEqual(shared.draft.attachments, [STORED_ATTACHMENT]);
			assert.strictEqual(current.webview.ofType("draft").length, 0, "the sender keeps its own composer");
		} finally {
			other.dispose();
		}
	});
});

class FakeRemoteViewer implements RemoteChatViewer {
	readonly messages: HostMessage[] = [];
	readonly closings: Array<{ sessionId: string; reason: "deleted" | "unshared" }> = [];

	post(message: HostMessage): void {
		this.messages.push(message);
	}

	closed(sessionId: string, reason: "deleted" | "unshared"): void {
		this.closings.push({ sessionId, reason });
	}

	ofType<T extends HostMessage["type"]>(type: T): Array<Extract<HostMessage, { type: T }>> {
		return this.messages.filter((message): message is Extract<HostMessage, { type: T }> => message.type === type);
	}
}

/** `llamacpp.remote.enabled` in memory; a change fires like a settings edit. */
function remoteSwitch(initial: boolean): { deps: NonNullable<ChatControllerDeps["remote"]>; set(value: boolean): void; dispose(): void } {
	let enabled = initial;
	const emitter = new vscode.EventEmitter<void>();
	return {
		deps: { enabled: () => enabled, onDidChange: emitter.event },
		set: value => {
			enabled = value;
			emitter.fire();
		},
		dispose: () => emitter.dispose(),
	};
}

function textRound(text: string): Round {
	return progress => progress.report(new vscode.LanguageModelTextPart(text));
}

suite("chat controller remote viewers", () => {
	let root = "";
	let harness: Harness | undefined;
	let remote: ReturnType<typeof remoteSwitch> | undefined;

	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "chat-remote-"));
	});

	teardown(async () => {
		harness?.controller.dispose();
		harness?.webview.dispose();
		await harness?.store.flush();
		harness = undefined;
		remote?.dispose();
		remote = undefined;
		await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});

	function start(backend: FakeBackend, tools?: ChatToolSource, extra?: Parameters<typeof createHarness>[4], enabled = true): Harness {
		remote = remoteSwitch(enabled);
		harness = createHarness(root, backend, tools, undefined, { ...extra, remote: remote.deps });
		return harness;
	}

	/** Runs one turn in the window's chat, marks it Remote, then opens a new chat in the window; returns both ids. */
	async function sharedAndLocal(current: Harness): Promise<{ shared: string; local: string }> {
		const inits = current.webview.ofType("init").length;
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === inits + 1, "init");
		const shared = current.webview.ofType("init")[inits].session.id;
		current.webview.receive({ type: "send", text: "hello" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "first turn");
		current.webview.receive({ type: "setSessionRemote", sessionId: shared, remote: true });
		await waitForAsync(async () => (await current.store.get(shared))?.remote === true, "chat shared");
		current.webview.receive({ type: "newChat" });
		await waitFor(() => current.webview.ofType("init").length === inits + 2, "window's new chat");
		return { shared, local: current.webview.ofType("init")[inits + 1].session.id };
	}

	test("shared previews update at message boundaries, not while the answer streams", async () => {
		const gate = deferred();
		const streamed = deferred();
		const current = start(new FakeBackend([async progress => {
			progress.report(new vscode.LanguageModelTextPart("**Finished** answer"));
			streamed.resolve();
			await gate.promise;
		}]));
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const id = current.webview.ofType("init")[0].session.id;
		current.webview.receive({ type: "setSessionRemote", sessionId: id, remote: true });
		await waitForAsync(async () => (await current.store.get(id))?.remote === true, "shared");
		try {
			current.webview.receive({ type: "send", text: "A **question**" });
			await streamed.promise;
			assert.deepStrictEqual((await current.controller.remoteChats())[0].preview, { role: "user", text: "A question" });
			assert.deepStrictEqual((await current.controller.remoteChats())[0].preview, { role: "user", text: "A question" }, "streamed assistant text is not published");
			gate.resolve();
			await waitForAsync(async () => (await current.controller.remoteChats())[0]?.preview?.role === "assistant", "finished preview");
			assert.deepStrictEqual((await current.controller.remoteChats())[0].preview, { role: "assistant", text: "Finished answer" });
		} finally {
			gate.resolve();
		}
	});

	test("a viewer opens only shared chats and its turn leaves the window's chat alone", async () => {
		const backend = new FakeBackend([textRound("first"), textRound("phone answer")]);
		const current = start(backend);
		const { shared, local } = await sharedAndLocal(current);
		assert.deepStrictEqual((await current.controller.remoteChats()).map(chat => [chat.id, chat.preview]),
			[[shared, { role: "assistant", text: "first" }]], "an unopened shared chat loads its preview from history");
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.strictEqual(await connection.subscribe(local), false, "the window's own chat is not shared");
			assert.strictEqual(await connection.subscribe("missing"), false);
			assert.strictEqual(viewer.ofType("init").length, 0);

			assert.strictEqual(await connection.subscribe(shared), true);
			assert.strictEqual(connection.sessionId, shared);
			const init = viewer.ofType("init")[0];
			assert.strictEqual(init.session.id, shared);
			assert.strictEqual(init.session.remote, true);
			assert.strictEqual(init.draft, undefined);
			assert.strictEqual(init.contextSettings, undefined);
			assert.deepStrictEqual(init.signIn, []);
			assert.deepStrictEqual(init.alwaysAllowed, []);
			assert.strictEqual(init.remoteEnabled, true);
			assert.strictEqual(assistantText(init.messages), "first");

			const windowRuns = current.webview.ofType("run").length;
			assert.strictEqual(await connection.handle({ type: "send", text: "from the phone" }), true);
			await waitFor(() => viewer.ofType("run").some(message => !message.run.running), "remote turn");
			assert.strictEqual(current.webview.ofType("init").length, 2, "the window did not switch chats");
			assert.strictEqual(current.state.get<string>(ACTIVE_SESSION_KEY), local);
			assert.strictEqual(current.webview.ofType("run").length, windowRuns, "the window does not stream a chat it does not show");
			await current.store.flush();
			const stored = await current.store.load(shared);
			assert.deepStrictEqual(stored.filter(message => message.role === "user").map(message => message.parts.map(part => part.kind === "text" ? part.text : "").join("")), ["hello", "from the phone"]);
			assert.strictEqual(assistantText(stored), "firstphone answer");
		} finally {
			connection.dispose();
		}
	});

	test("a viewer manages only shared chats, with the same refusal for private and missing IDs", async () => {
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		const current = start(new FakeBackend([textRound("first")]), undefined, { log: (event, data) => logs.push({ event, data }) });
		const { shared, local } = await sharedAndLocal(current);
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		let changes = 0;
		const subscription = current.controller.onDidChangeRemoteChats(() => changes++);
		const refused = { reason: "This chat is not shared, or it was deleted." };
		try {
			assert.deepStrictEqual(await connection.renameChat(local, "private"), refused);
			assert.deepStrictEqual(await connection.renameChat("missing", "private"), refused);
			assert.deepStrictEqual(await connection.deleteChat(local), refused);
			assert.deepStrictEqual(await connection.deleteChat("missing"), refused);
			const window = current.controller.connectRemote(Object.assign(new FakeRemoteViewer(), { opensAnyChat: () => true }));
			try {
				assert.deepStrictEqual(await window.renameChat(local, "private"), refused);
				assert.deepStrictEqual(await window.deleteChat(local), refused);
			} finally {
				window.dispose();
			}
			assert.deepStrictEqual(await connection.renameChat(shared, `  ${"x".repeat(130)}  `), { title: "x".repeat(120) });
			assert.deepStrictEqual(await connection.renameChat(shared, ""), { title: "hello" });
			assert.strictEqual(connection.sessionId, undefined, "no subscription is needed");
			assert.ok(changes >= 2);
			remote?.set(false);
			const off = { reason: "Remote access is off in this window." };
			assert.deepStrictEqual(await connection.renameChat(shared, "No"), off);
			assert.deepStrictEqual(await connection.deleteChat(shared), off);
			remote?.set(true);
			connection.dispose();
			assert.deepStrictEqual(await connection.renameChat(shared, "No"), off);
			assert.deepStrictEqual(await connection.deleteChat(shared), off);
			const manager = current.controller.connectRemote(new FakeRemoteViewer());
			current.controller.dispose();
			assert.deepStrictEqual(await manager.deleteChat(shared), off);
			manager.dispose();
			assert.deepStrictEqual(logs.filter(entry => entry.event === "remote.chat.renamed").map(entry => entry.data), [{}, {}]);
		} finally {
			subscription.dispose();
			connection.dispose();
		}
	});

	test("deleting a shared open chat closes its viewers and stops the turn without a dialog", async () => {
		let cancelled = false;
		let confirmations = 0;
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		const backend = new FakeBackend([textRound("first"), async (_progress, token) => {
			await new Promise<void>(resolve => token.onCancellationRequested(() => { cancelled = true; resolve(); }));
			throw new vscode.CancellationError();
		}]);
		const current = start(backend, undefined, { confirm: async () => { confirmations++; return false; }, log: (event, data) => logs.push({ event, data }) });
		const { shared } = await sharedAndLocal(current);
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.ok(await connection.subscribe(shared));
			assert.ok(await connection.handle({ type: "send", text: "working" }));
			await waitFor(() => backend.requests.length === 2, "remote turn started");
			assert.deepStrictEqual(await connection.deleteChat(shared), { deleted: true });
			assert.strictEqual(cancelled, true);
			assert.strictEqual(confirmations, 0);
			assert.strictEqual(await current.store.get(shared), undefined);
			assert.strictEqual(connection.sessionId, undefined);
			assert.deepStrictEqual(viewer.closings, [{ sessionId: shared, reason: "deleted" }]);
			assert.deepStrictEqual(logs.filter(entry => entry.event === "remote.chat.deleted").map(entry => entry.data), [{}]);
		} finally {
			connection.dispose();
		}
	});

	test("queued deletion rechecks sharing before it acts", async () => {
		const current = start(new FakeBackend([textRound("first")]));
		const { shared } = await sharedAndLocal(current);
		const connection = current.controller.connectRemote(new FakeRemoteViewer());
		const entered = deferred();
		const release = deferred();
		const queue = current.controller as unknown as { _switchSession(task: () => Promise<void>): Promise<void> };
		const hold = queue._switchSession(async () => { entered.resolve(); await release.promise; });
		try {
			await entered.promise;
			const deleting = connection.deleteChat(shared);
			await current.store.updateMeta(shared, { remote: false });
			release.resolve();
			await hold;
			assert.deepStrictEqual(await deleting, { reason: "This chat is not shared, or it was deleted." });
			assert.ok(await current.store.get(shared));
		} finally {
			release.resolve();
			connection.dispose();
		}
	});

	test("task metadata identifies delegated chats and keeps their legacy title prefix", async () => {
		const current = start(new FakeBackend([textRound("first")]));
		const { shared } = await sharedAndLocal(current);
		await current.store.updateMeta(shared, { delegatedFrom: { project: "Origin", machine: "Box", depth: 1 } });
		const connection = current.controller.connectRemote(new FakeRemoteViewer());
		try {
			assert.deepStrictEqual(await connection.renameChat(shared, "Custom name"), { title: "Custom name" });
			const chat = (await current.controller.remoteChats()).find(item => item.id === shared);
			assert.strictEqual(chat?.title, "⇄ Custom name");
			assert.deepStrictEqual(chat?.task, { from: "Origin" });
		} finally {
			connection.dispose();
		}
	});

	test("remote commands pass the allowlist and act only on the viewer's chat", async () => {
		const current = start(new FakeBackend([textRound("first")]));
		const { shared, local } = await sharedAndLocal(current);
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.strictEqual(await connection.handle({ type: "stop" }), false, "nothing open yet");
			assert.ok(await connection.subscribe(shared));
			assert.strictEqual(await connection.handle({ type: "deleteSession", sessionId: shared }), false);
			assert.strictEqual(await connection.handle({ type: "setToolsEnabled", names: ["guarded"], enabled: false }), false);
			assert.strictEqual(await connection.handle({ type: "pickAttachments" }), false);
			assert.strictEqual(await connection.handle({ type: "setSessionRemote", sessionId: shared, remote: false }), false);
			assert.strictEqual(await connection.handle({ type: "renameSession", sessionId: local, title: "Hijacked" }), false, "another chat's id");
			assert.ok(await current.store.get(shared));
			assert.notStrictEqual((await current.store.get(local))?.title, "Hijacked");

			assert.strictEqual(await connection.handle({ type: "renameSession", sessionId: shared, title: "From the phone" }), true);
			await waitFor(() => viewer.ofType("session").at(-1)?.session.title === "From the phone", "renamed at the viewer");
			assert.strictEqual((await current.store.get(shared))?.title, "From the phone");

			await connection.unsubscribe();
			assert.strictEqual(connection.sessionId, undefined);
			assert.strictEqual(await connection.handle({ type: "renameSession", sessionId: shared, title: "Again" }), false);
			assert.ok(await connection.subscribe(shared));
			connection.dispose();
			assert.strictEqual(await connection.handle({ type: "stop" }), false, "a closed connection commands nothing");
		} finally {
			connection.dispose();
		}
	});

	test("a remote approval is one-off, a remote message carries no attachments, and the chat list shows the wait", async () => {
		const catalog = guardedCatalog();
		const allowStore = memoryAlwaysAllow();
		const attachments = new FakeAttachments();
		const backend = new FakeBackend([
			textRound("first"),
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-r", "guarded", { kinds: ["command:git-push-force"] })),
			textRound("pushed"),
		]);
		const current = start(backend, catalog.source, { alwaysAllow: allowStore, attachments });
		const { shared, local } = await sharedAndLocal(current);
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.ok(await connection.subscribe(shared));
			assert.ok(await connection.handle({ type: "send", text: "push", attachments: [FILE_ATTACHMENT] }));
			await waitFor(() => viewer.ofType("approval").length === 1, "approval at the viewer");
			assert.strictEqual(current.webview.ofType("approval").length, 0, "the window shows another chat");
			const chats = await current.controller.remoteChats();
			assert.deepStrictEqual(chats.map(chat => [chat.id, chat.state]), [[shared, "approval"]], "only shared chats are listed");
			assert.ok(!chats.some(chat => chat.id === local));

			const request = viewer.ofType("approval")[0].request;
			assert.ok(await connection.handle({ type: "approve", id: request.id, allow: true, always: true }));
			await waitFor(() => viewer.ofType("run").filter(message => !message.run.running).length > 0, "turn end");
			assert.deepStrictEqual(allowStore.keys(), [], "Always allow is not granted remotely");
			assert.strictEqual(catalog.runs.length, 1, "the call ran once");
			assert.deepStrictEqual(viewer.ofType("approvalResolved"), [{ type: "approvalResolved", id: request.id, allowed: true }]);
			assert.ok(attachments.reads.every(read => read.length === 0), "no file was read for the viewer");
			await current.store.flush();
			const sent = (await current.store.load(shared)).filter(message => message.role === "user").at(-1);
			assert.strictEqual(sent?.attachments, undefined);
			assert.deepStrictEqual((await current.controller.remoteChats()).map(chat => chat.state), ["idle"]);
		} finally {
			connection.dispose();
		}
	});

	test("a level picked by a viewer is stored for the model of the viewer's chat, not the window's", async () => {
		const backend = new FakeBackend([textRound("first"), textRound("phone answer")]);
		const current = start(backend);
		const { shared } = await sharedAndLocal(current);
		// The window's new chat runs another model than the shared one.
		current.webview.receive({ type: "selectModel", modelId: "claude::smart" });
		await waitFor(() => current.webview.ofType("models").at(-1)?.selectedModelId === "claude::smart", "window model");
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.ok(await connection.subscribe(shared));
			const viewerModel = viewer.ofType("init")[0].selectedModelId;
			assert.ok(viewerModel && viewerModel !== "claude::smart");
			assert.ok(await connection.handle({ type: "selectThinking", value: "low" }));
			await waitFor(() => viewer.ofType("models").some(message => message.selectedThinking === "low"), "the viewer sees its level");
			assert.deepStrictEqual(current.state.get<Record<string, unknown>>(THINKING_KEY), { [viewerModel]: "low" });
			assert.strictEqual(current.webview.ofType("models").at(-1)?.selectedThinking, undefined, "the window's model keeps its own level");

			assert.ok(await connection.handle({ type: "send", text: "from the phone" }));
			await waitFor(() => viewer.ofType("run").filter(message => !message.run.running).length > 0, "remote turn");
			assert.strictEqual(backend.requests.at(-1)?.options.modelOptions?.reasoningEffort, "low");
		} finally {
			connection.dispose();
		}
	});

	test("a viewer gets the context settings, and its changes and stars reach the window; tools stay with the window", async () => {
		let settings: ChatContextSettings = {
			shared: 258_400, sharedMin: 131_072, sharedMax: 1_048_576, followCodex: false,
			switchTokens: 250_000, switchMin: 32_768, switchMax: 1_048_576, compactionModel: "",
			cleaningTarget: 60, cleaningTargetMin: 20, cleaningTargetMax: 80, cleaningBudget: 1_048_576,
		};
		const current = start(new FakeBackend([textRound("first")]), undefined, {
			contextSettings: { get: () => settings, update: async change => { settings = { ...settings, ...change }; } },
		});
		const { shared } = await sharedAndLocal(current);
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.ok(await connection.subscribe(shared));
			assert.deepStrictEqual(viewer.ofType("init")[0].contextSettings, settings);
			assert.ok(await connection.handle({ type: "saveContextSettings", change: { cleaningTarget: 40, extra: true } }));
			await waitFor(() => viewer.ofType("contextSettings").length === 1, "viewer's settings");
			assert.strictEqual(viewer.ofType("contextSettings")[0].settings.cleaningTarget, 40);
			assert.ok(!("extra" in settings), "unknown fields are dropped");
			assert.strictEqual(current.webview.ofType("contextSettings").at(-1)?.settings.cleaningTarget, 40, "the window shows the change too");

			assert.ok(await connection.handle({ type: "setFavoriteModel", modelId: "claude::smart", favorite: true }));
			await waitFor(() => viewer.ofType("models").some(message => message.favoriteModels?.includes("claude::smart")), "viewer's star");
			assert.strictEqual(await connection.handle({ type: "setToolsEnabled", names: ["read_file"], enabled: false }), false);
		} finally {
			connection.dispose();
		}
	});

	test("unsharing or deleting a chat closes its remote viewers", async () => {
		const current = start(new FakeBackend([textRound("first")]));
		const { shared } = await sharedAndLocal(current);
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.ok(await connection.subscribe(shared));
			current.webview.receive({ type: "setSessionRemote", sessionId: shared, remote: false });
			await waitFor(() => viewer.closings.length === 1, "viewer closed on unshare");
			assert.deepStrictEqual(viewer.closings, [{ sessionId: shared, reason: "unshared" }]);
			assert.strictEqual(connection.sessionId, undefined);
			assert.strictEqual((await current.store.get(shared))?.remote, undefined);
			assert.strictEqual(await connection.subscribe(shared), false);
			assert.deepStrictEqual(await current.controller.remoteChats(), []);

			current.webview.receive({ type: "setSessionRemote", sessionId: shared, remote: true });
			await waitForAsync(async () => (await current.store.get(shared))?.remote === true, "shared again");
			assert.ok(await connection.subscribe(shared));
			current.webview.receive({ type: "deleteSession", sessionId: shared });
			await waitFor(() => viewer.closings.length === 2, "viewer closed on delete");
			assert.deepStrictEqual(viewer.closings[1], { sessionId: shared, reason: "deleted" });
			assert.strictEqual(await current.store.get(shared), undefined);
		} finally {
			connection.dispose();
		}
	});

	test("a viewer picks its chat's model, and each chat's turn uses its own model", async () => {
		const backend = new FakeBackend([textRound("first"), textRound("on claude"), textRound("on codex")]);
		const current = start(backend);
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		current.webview.receive({ type: "selectModel", modelId: "codex::fast" });
		await waitFor(() => current.state.get<string>(LAST_MODEL_KEY) === "codex::fast", "window model");
		const { shared } = await sharedAndLocal(current);
		assert.strictEqual(backend.requests[0].modelId, "codex::fast");
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.ok(await connection.subscribe(shared));
			assert.strictEqual(viewer.ofType("init")[0].selectedModelId, "codex::fast");
			const windowModels = current.webview.ofType("models").length;
			assert.ok(await connection.handle({ type: "selectModel", modelId: "claude::smart" }));
			await waitFor(() => viewer.ofType("models").some(message => message.selectedModelId === "claude::smart"), "viewer's model");
			assert.strictEqual(current.state.get<string>(LAST_MODEL_KEY), "codex::fast", "the window keeps its model");
			assert.strictEqual((await current.store.get(shared))?.modelId, "claude::smart");
			assert.ok(current.webview.ofType("models").slice(windowModels).every(message => message.selectedModelId === "codex::fast"));

			assert.ok(await connection.handle({ type: "send", text: "on the phone" }));
			await waitFor(() => backend.requests.length === 2, "remote request");
			assert.strictEqual(backend.requests[1].modelId, "claude::smart");
			await waitFor(() => viewer.ofType("run").some(message => !message.run.running), "remote turn");
			current.webview.receive({ type: "send", text: "in the window" });
			await waitFor(() => backend.requests.length === 3, "window request");
			assert.strictEqual(backend.requests[2].modelId, "codex::fast");
		} finally {
			connection.dispose();
		}
	});

	test("with Remote off nothing is shared or created, and turning it on reaches the window", async () => {
		const current = start(new FakeBackend(), undefined, undefined, false);
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const init = current.webview.ofType("init")[0];
		assert.strictEqual(init.remoteEnabled, false);
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.strictEqual(await connection.newChat(), undefined);
			current.webview.receive({ type: "setSessionRemote", sessionId: init.session.id, remote: true });
			await new Promise<void>(resolve => setTimeout(resolve, 50));
			assert.strictEqual((await current.store.get(init.session.id))?.remote, undefined, "sharing needs Remote on");

			remote?.set(true);
			assert.deepStrictEqual(current.webview.ofType("remoteAvailability").at(-1), { type: "remoteAvailability", enabled: true });
			const created = await connection.newChat();
			assert.ok(created);
			assert.notStrictEqual(created, init.session.id);
			assert.strictEqual((await current.store.get(created))?.remote, true);
			assert.strictEqual(viewer.ofType("init").at(-1)?.session.id, created);
			assert.strictEqual(current.state.get<string>(ACTIVE_SESSION_KEY), init.session.id, "the window keeps its chat");
			assert.deepStrictEqual((await current.controller.remoteChats()).map(chat => chat.id), [created]);
		} finally {
			connection.dispose();
		}
	});

	test("the offline snapshot is the viewer's init of a shared chat, and malformed remote commands are refused", async () => {
		const current = start(new FakeBackend([textRound("first")]));
		const { shared, local } = await sharedAndLocal(current);
		assert.strictEqual(await current.controller.remoteSnapshot(local), undefined, "the window's own chat is not shared");
		assert.strictEqual(await current.controller.remoteSnapshot("missing"), undefined);
		const snapshot = await current.controller.remoteSnapshot(shared);
		assert.ok(snapshot && snapshot.type === "init");
		assert.strictEqual(snapshot.session.id, shared);
		assert.strictEqual(snapshot.draft, undefined);
		assert.strictEqual(assistantText(snapshot.messages), "first");
		assert.strictEqual(current.state.get<string>(ACTIVE_SESSION_KEY), local, "the window keeps its chat");

		const connection = current.controller.connectRemote(new FakeRemoteViewer());
		try {
			assert.ok(await connection.subscribe(shared));
			assert.strictEqual(await connection.handle({ type: "send" }), false, "a send without text");
			assert.strictEqual(await connection.handle("send"), false);
			assert.strictEqual(await connection.handle({ type: "nonsense" }), false);
		} finally {
			connection.dispose();
		}
	});

	test("a long chat opens on a viewer with its newest turn and a note, while the window keeps all of it", async () => {
		const long = "x".repeat(5_000);
		const backend = new FakeBackend([textRound("first"), textRound(long), textRound(long), textRound(`${long} newest`)]);
		const current = start(backend, undefined, { remoteInitBytes: 9_000 });
		const { shared } = await sharedAndLocal(current);
		const sender = current.controller.connectRemote(new FakeRemoteViewer());
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.ok(await sender.subscribe(shared));
			for (let turn = 1; turn <= 3; turn++) {
				assert.ok(await sender.handle({ type: "send", text: `question ${turn}` }));
				await waitFor(() => backend.requests.length === turn + 1, `turn ${turn}`);
				await waitForAsync(async () => (await current.controller.remoteChats()).find(chat => chat.id === shared)?.state === "idle", `turn ${turn} done`);
			}
			assert.ok(await connection.subscribe(shared));
			const init = viewer.ofType("init").at(-1);
			assert.ok(init);
			const [notice, ...kept] = init.messages;
			assert.strictEqual(notice.id, "remote-view-shortened");
			assert.match(notice.parts[0]?.kind === "notice" ? notice.parts[0].text : "", new RegExp(`newest ${kept.length} of 8 messages`));
			assert.ok(kept.length >= 2 && kept.length < 8, String(kept.length));
			assert.strictEqual(kept[0].role, "user", "the view starts with a whole turn");
			assert.ok(assistantText(kept).endsWith("newest"), "the newest answer is there");
			await current.store.flush();
			assert.strictEqual((await current.store.load(shared)).length, 8, "the chat itself keeps every message");
		} finally {
			sender.dispose();
			connection.dispose();
		}
	});

	test("only the three newest chats other projects' agents started stay, and one open in the window is kept", async () => {
		const backend = new FakeBackend(Array.from({ length: 5 }, (_, index) => textRound(`done ${index}`)));
		const current = start(backend);
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const connection = current.controller.connectRemote(new FakeRemoteViewer());
		const delegatedIds = async (): Promise<string[]> => (await current.store.list()).filter(meta => meta.delegatedFrom).map(meta => meta.id);
		try {
			const ids: string[] = [];
			for (let index = 0; index < 5; index++) {
				const id = await connection.startDelegated?.({ description: `Task ${index}`, prompt: `Do ${index}`, modelId: "codex::fast", from: { project: "A", machine: "M" } });
				assert.ok(id);
				ids.push(id);
				await waitFor(() => backend.requests.length === index + 1, `task ${index}`);
				await waitForAsync(async () => (await current.controller.remoteChats()).find(chat => chat.id === id)?.state === "idle", `task ${index} done`);
				if (index === 1) {
					await current.controller.openSession(ids[0]);
				}
			}
			await waitForAsync(async () => (await delegatedIds()).length === 4, "pruned");
			assert.deepStrictEqual((await delegatedIds()).sort(), [ids[0], ids[2], ids[3], ids[4]].sort(), "the window's open chat and the newest three");

			const inits = current.webview.ofType("init").length;
			current.webview.receive({ type: "newChat" });
			await waitFor(() => current.webview.ofType("init").length > inits, "the window's new chat");
			assert.strictEqual(await current.controller.pruneDelegatedChats(), 1, "once let go, the old one goes too");
			assert.deepStrictEqual((await delegatedIds()).sort(), ids.slice(2).sort());
		} finally {
			connection.dispose();
		}
	});

	test("a viewer attaches the files it uploaded and nothing else of this machine", async () => {
		const fake = new FakeAttachments();
		const uploaded: ChatAttachment = { id: "u1", kind: "file", path: "photo.jpg", uri: "file:///paste/u1/photo.jpg" };
		fake.pasted = [uploaded];
		const current = start(new FakeBackend([textRound("first"), textRound("seen")]), undefined, { attachments: fake });
		const { shared } = await sharedAndLocal(current);
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.ok(await connection.subscribe(shared));
			assert.strictEqual(await connection.handle({ type: "pasteFiles", files: [{ name: "photo.jpg", mimeType: "image/jpeg", data: "AAAA" }] }), true);
			await waitFor(() => viewer.ofType("attachmentsAdded").length === 1, "the upload comes back to the viewer");
			assert.deepStrictEqual(viewer.ofType("attachmentsAdded")[0].attachments, [uploaded]);
			assert.strictEqual(current.webview.ofType("attachmentsAdded").length, 0, "the window's composer is left alone");

			const foreign: ChatAttachment = { id: "x", kind: "file", path: "secret.txt", uri: "file:///home/me/secret.txt" };
			assert.ok(await connection.handle({ type: "send", text: "look", attachments: [{ ...uploaded, path: "renamed.txt" }, foreign] }));
			await waitFor(() => fake.reads.some(read => read.length > 0), "the turn reads its attachments");
			assert.deepStrictEqual(fake.reads.find(read => read.length > 0), [uploaded], "the window's own copy, without the foreign file");
		} finally {
			connection.dispose();
		}
	});

	const subagentModels = { models: () => [{ id: "codex::fast", label: "Fast (Codex)", useWhen: "tests" }] };

	test("a delegated task starts a shared chat named after it; that chat hands a task back only to its sender, once", async () => {
		const calls: Array<{ request: SubagentRequest; replyTo: RemoteSubagentHooks["replyTo"] }> = [];
		const remoteTasks: RemoteSubagentRunner = {
			run: async (request, hooks) => { calls.push({ request, replyTo: hooks.replyTo }); return "remote report"; },
			close: async id => `Closed ${id}`,
		};
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(subagentModels)], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("pass-on", SUBAGENT_TOOL_NAME, { prompt: "Pass it on", project: "A" })),
			textRound("Task done"),
			progress => progress.report(new vscode.LanguageModelToolCallPart("pass-again", SUBAGENT_TOOL_NAME, { prompt: "Pass it on again", project: "B" })),
			textRound("Returned task done"),
		]);
		const current = start(backend, source, { remoteTasks });
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			const chatId = await connection.startDelegated?.({ description: "Fix the parser", prompt: "Fix the parser bug", modelId: "codex::fast", from: { project: "A", machine: "M", ref: "dev/key-a" } });
			assert.ok(chatId);
			await waitFor(() => viewer.ofType("run").some(message => !message.run.running), "delegated turn");
			const meta = await current.store.get(chatId);
			assert.strictEqual(meta?.remote, true);
			assert.strictEqual(meta?.title, "⇄ Fix the parser");
			assert.deepStrictEqual(meta?.delegatedFrom, { project: "A", machine: "M", ref: "dev/key-a", depth: 1 });
			assert.strictEqual(viewer.ofType("init")[0].session.id, chatId);
			await current.store.flush();
			const task = (await current.store.load(chatId)).find(message => message.role === "user");
			const text = task?.parts.map(part => part.kind === "text" ? part.text : "").join("") ?? "";
			assert.ok(text.includes("Fix the parser bug") && text.includes("\"A\"") && text.includes("can go back to it as a task"), text);
			assert.deepStrictEqual(calls.map(call => call.replyTo), [{ project: "A", machine: "M", ref: "dev/key-a", depth: 2 }], "the runner holds it to the sender");

			const returned = await connection.startDelegated?.({ description: "Back", prompt: "The returned part", modelId: "codex::fast", from: { project: "B", machine: "N" }, depth: 2 });
			assert.ok(returned);
			await waitFor(() => viewer.ofType("partAdded").some(message => message.part.kind === "toolResult" && message.part.callId === "pass-again"), "returned turn");
			const result = viewer.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "pass-again");
			assert.ok(result && result.kind === "toolResult" && /handed back, so it cannot hand tasks on/.test(result.text));
			assert.strictEqual(calls.length, 1);
			assert.strictEqual(await connection.startDelegated?.({ description: "x", prompt: "y", modelId: "missing::model", from: { project: "A", machine: "M" } }), undefined, "an unknown model starts nothing");
		} finally {
			connection.dispose();
		}
	});

	test("a task into an existing chat waits for the turn there, then runs as a marked turn of its own that hands back only to its sender", async () => {
		const gate = deferred();
		const calls: Array<RemoteSubagentHooks["replyTo"]> = [];
		const remoteTasks: RemoteSubagentRunner = {
			run: async (_request, hooks) => { calls.push(hooks.replyTo); return "remote report"; },
			close: async id => `Closed ${id}`,
		};
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(subagentModels)], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			textRound("first"),
			async progress => { await gate.promise; progress.report(new vscode.LanguageModelTextPart("my answer")); },
			progress => progress.report(new vscode.LanguageModelToolCallPart("back", SUBAGENT_TOOL_NAME, { prompt: "Do that part there", project: "A" })),
			textRound("Task done"),
		]);
		const current = start(backend, source, { remoteTasks });
		const { local } = await sharedAndLocal(current);
		const viewer = Object.assign(new FakeRemoteViewer(), { opensAnyChat: () => true });
		const connection = current.controller.connectRemote(viewer);
		try {
			current.webview.receive({ type: "send", text: "my own question" });
			await waitFor(() => backend.requests.length === 2, "the window's own turn");
			const outcome = await connection.addTask?.({
				chatId: local, description: "Fix the parser", prompt: "Fix the parser bug", from: { project: "A", machine: "M", ref: "dev/key-a" }, taskId: "t-1",
			});
			assert.deepStrictEqual(outcome, { chatId: local, queued: true }, "the chat works, so the task waits");
			assert.strictEqual(viewer.ofType("init").at(-1)?.session.id, local, "the window that sent it follows the chat, although it is not shared");
			gate.resolve();
			await waitFor(() => calls.length === 1, "the task's turn hands a part back");
			await waitFor(() => backend.requests.length === 4 && current.webview.ofType("run").at(-1)?.run.running === false, "the task's turn done");
			assert.deepStrictEqual(calls, [{ project: "A", machine: "M", ref: "dev/key-a", depth: 2 }]);
			await current.store.flush();
			const users = (await current.store.load(local)).filter(message => message.role === "user")
				.map(message => message.parts.map(part => part.kind === "text" ? part.text : "").join(""));
			assert.strictEqual(users.length, 2, "a turn of its own, not merged into the user's");
			assert.strictEqual(users[0], "my own question");
			assert.ok(users[1].startsWith("⇄ Task from the agent of project \"A\" (M):") && users[1].includes("Fix the parser bug") && users[1].includes("Do it in this chat"), users[1]);
			assert.strictEqual(current.state.get<string>(ACTIVE_SESSION_KEY), local);
		} finally {
			connection.dispose();
		}
	});

	test("tasks into chats are refused when the chat is unknown, runs another project's task or may not be opened; a waiting one can be withdrawn", async () => {
		const gate = deferred();
		const backend = new FakeBackend([textRound("first"), async progress => { await gate.promise; progress.report(new vscode.LanguageModelTextPart("busy answer")); }, textRound("never")]);
		const current = start(backend);
		const { shared, local } = await sharedAndLocal(current);
		const phone = current.controller.connectRemote(new FakeRemoteViewer());
		const window = current.controller.connectRemote(Object.assign(new FakeRemoteViewer(), { opensAnyChat: () => true }));
		try {
			const task = { description: "x", prompt: "y", from: { project: "A", machine: "M" }, taskId: "t-2" };
			const code = async (connection: typeof phone, chatId: string): Promise<string | undefined> => {
				const outcome = await connection.addTask?.({ ...task, chatId });
				return outcome && "code" in outcome ? outcome.code : undefined;
			};
			assert.strictEqual(await code(phone, local), "chat_not_found", "a phone opens only shared chats");
			assert.strictEqual(await code(window, "00000000-0000-4000-8000-000000000000"), "chat_not_found");
			await current.store.updateMeta(shared, { delegatedFrom: { project: "B", machine: "N" } });
			assert.strictEqual(await code(window, shared), "chat_delegated");

			current.webview.receive({ type: "send", text: "busy" });
			await waitFor(() => backend.requests.length === 2, "the window's turn");
			assert.deepStrictEqual(await window.addTask?.({ ...task, chatId: local }), { chatId: local, queued: true });
			assert.strictEqual(await window.handle({ type: "removeQueued", id: "t-2" }), true);
			await new Promise<void>(resolve => setTimeout(resolve, 20));
			gate.resolve();
			await waitFor(() => current.webview.ofType("run").at(-1)?.run.running === false, "the window's turn done");
			await new Promise<void>(resolve => setTimeout(resolve, 100));
			assert.strictEqual(backend.requests.length, 2, "the withdrawn task never ran");

			const chats = await current.controller.taskChats(20);
			assert.deepStrictEqual(chats.map(chat => ({ id: chat.id, shared: chat.shared, delegated: chat.delegated })).sort((a, b) => a.id.localeCompare(b.id)),
				[{ id: shared, shared: true, delegated: true }, { id: local, shared: false, delegated: false }].sort((a, b) => a.id.localeCompare(b.id)));
		} finally {
			phone.dispose();
			window.dispose();
		}
	});

	test("subagent with project runs through the remote task runner, and close_subagent closes a remote id", async () => {
		const calls: Array<{ request: SubagentRequest; callId: string }> = [];
		const closed: string[] = [];
		const remoteTasks: RemoteSubagentRunner = {
			run: async (request, hooks) => {
				calls.push({ request, callId: hooks.callId });
				const run = { callId: hooks.callId, description: request.description, modelId: "m1", modelName: "Model One · B", status: "running" as const, steps: [], startedAt: Date.now() };
				hooks.onUpdate(run);
				hooks.onFinish({ ...run, status: "done", subagentId: "remote:pk:chat-9", steps: [{ kind: "text", text: "Fixed" }] });
				return "Fixed in B";
			},
			close: async id => { closed.push(id); return `Closed ${id}`; },
		};
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(subagentModels), createCloseSubagentTool(subagentModels)], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("remote-task", SUBAGENT_TOOL_NAME, { description: "Fix B", prompt: "Fix it in B", project: "B", model: "Model One", keepOpen: true })),
			progress => progress.report(new vscode.LanguageModelToolCallPart("close", CLOSE_SUBAGENT_TOOL_NAME, { subagentId: "remote:pk:chat-9" })),
			progress => progress.report(new vscode.LanguageModelToolCallPart("remote-follow", SUBAGENT_TOOL_NAME, { subagentId: "remote:pk:chat-9", prompt: "Check again" })),
			textRound("All done"),
		]);
		const current = start(backend, source, { remoteTasks });
		current.webview.receive({ type: "send", text: "Delegate to B" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn ends");
		assert.strictEqual(calls.length, 2);
		assert.strictEqual(calls[0].callId, "remote-task");
		assert.strictEqual(calls[0].request.project, "B");
		assert.strictEqual(calls[0].request.remoteModel, "Model One");
		assert.strictEqual(calls[0].request.keepOpen, true);
		assert.strictEqual(calls[1].callId, "remote-follow");
		assert.strictEqual(calls[1].request.subagentId, "remote:pk:chat-9");
		assert.strictEqual(calls[1].request.prompt, "Check again");
		const results = current.webview.ofType("partAdded").map(message => message.part);
		assert.ok(results.some(part => part.kind === "toolResult" && part.callId === "remote-task" && part.text.includes("Fixed in B")));
		assert.ok(results.some(part => part.kind === "toolResult" && part.callId === "close" && part.text.includes("Closed remote:pk:chat-9")));
		assert.ok(results.some(part => part.kind === "toolResult" && part.callId === "remote-follow" && part.text.includes("Fixed in B")));
		assert.deepStrictEqual(closed, ["remote:pk:chat-9"]);
		const card = results.find(part => part.kind === "subagent");
		assert.ok(card && card.kind === "subagent" && card.status === "done" && card.modelName === "Model One · B" && card.subagentId === "remote:pk:chat-9");
		assert.ok(current.webview.ofType("subagent").some(message => message.run.callId === "remote-task" && message.run.status === "running"));
	});

	test("subagent with project explains that Remote is off", async () => {
		let calls = 0;
		const remoteTasks: RemoteSubagentRunner = { run: async () => { calls += 1; return ""; }, close: async id => id };
		const source = createChatToolSource({ enabledTools: () => [createSubagentTool(subagentModels)], groups: () => [], setEnabled: async () => undefined });
		const backend = new FakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("remote-task", SUBAGENT_TOOL_NAME, { prompt: "Fix it in B", project: "B" })),
			textRound("Could not"),
		]);
		const current = start(backend, source, { remoteTasks }, false);
		current.webview.receive({ type: "send", text: "Delegate to B" });
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "turn ends");
		const result = current.webview.ofType("partAdded").map(message => message.part).find(part => part.kind === "toolResult" && part.callId === "remote-task");
		assert.ok(result && result.kind === "toolResult" && /Remote is off in this window/.test(result.text));
		assert.strictEqual(calls, 0);
	});

	test("a viewer's image request reads only the window's folders and only that viewer gets it", async () => {
		const reads: Array<[string, boolean]> = [];
		const current = start(new FakeBackend([textRound("first")]), undefined, {
			readImage: async (target, workspaceOnly) => { reads.push([target, workspaceOnly]); return { reason: "The image is not in that window's folders." }; },
		});
		const { shared } = await sharedAndLocal(current);
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.strictEqual(await connection.subscribe(shared), true);
			const source: ChatImageSource = { kind: "file", target: "C:/Users/me/private.png" };
			assert.strictEqual(await connection.handle({ type: "loadImage", source }), true);
			await waitFor(() => viewer.ofType("imageLoaded").length === 1, "answer");
			assert.deepStrictEqual(viewer.ofType("imageLoaded"), [{ type: "imageLoaded", source, openable: false, reason: "The image is not in that window's folders." }]);
			assert.deepStrictEqual(reads, [["C:/Users/me/private.png", true]]);
			assert.strictEqual(current.webview.ofType("imageLoaded").length, 0);
		} finally {
			connection.dispose();
		}
	});

	test("a viewer sees attached pictures only when its chat names them", async () => {
		const attachments = new FakeAttachments();
		const shot: ChatAttachment = { id: "a1", kind: "file", path: "shot.png", uri: "file:///c%3A/tmp/shot.png" };
		attachments.contents = [{ attachment: shot, image: { mimeType: "image/png", data: "AAAA", byteLength: 3 } }];
		const current = start(new FakeBackend([textRound("first"), textRound("second")]), undefined, { attachments });
		const { shared } = await sharedAndLocal(current);
		await current.store.flush();
		current.webview.receive({ type: "openSession", sessionId: shared });
		await waitFor(() => current.webview.ofType("init").at(-1)?.session.id === shared, "shared chat open");
		current.webview.receive({ type: "send", text: "look", attachments: [shot] });
		await waitFor(() => current.webview.ofType("messageAdded").some(item => item.message.attachments?.[0]?.uri === shot.uri), "sent");
		await waitFor(() => current.webview.ofType("run").at(-1)?.run.running === false, "turn done");
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		try {
			assert.strictEqual(await connection.subscribe(shared), true);
			const reads = attachments.reads.length;
			const source: ChatImageSource = { kind: "attachment", uri: shot.uri };
			await connection.handle({ type: "loadImage", source });
			await waitFor(() => viewer.ofType("imageLoaded").length === 1, "picture");
			assert.deepStrictEqual(viewer.ofType("imageLoaded")[0], { type: "imageLoaded", source, openable: false, image: { mimeType: "image/png", data: "AAAA" } });
			await connection.handle({ type: "loadImage", source: { kind: "attachment", uri: "file:///c%3A/private.png" } });
			await waitFor(() => viewer.ofType("imageLoaded").length === 2, "refusal");
			assert.strictEqual(viewer.ofType("imageLoaded")[1].image, undefined);
			assert.strictEqual(attachments.reads.length, reads + 1, "the other file was never read");
		} finally {
			connection.dispose();
		}
	});

	test("a refused command is logged once per viewer and type", async () => {
		const refused: string[] = [];
		const current = start(new FakeBackend(), undefined, {
			log: (event, data) => { if (event === "remote.chat.refused") { refused.push(String(data.type)); } },
		});
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length === 1, "init");
		const connection = current.controller.connectRemote(new FakeRemoteViewer());
		try {
			// An older web client sends a draft on every keystroke; the window says it once and stays quiet.
			assert.strictEqual(await connection.handle({ type: "saveDraft", sessionId: "chat", text: "a", attachments: [] }), false);
			assert.strictEqual(await connection.handle({ type: "saveDraft", sessionId: "chat", text: "ab", attachments: [] }), false);
			assert.strictEqual(await connection.handle({ type: "deleteSession", sessionId: "chat" }), false);
			assert.deepStrictEqual(refused, ["saveDraft", "deleteSession"]);
		} finally {
			connection.dispose();
		}
	});
});

interface FakePluginSource extends ChatPluginSource {
	infos: ChatPluginInfo[];
	viewsFor: (chatId: string | undefined) => ChatPluginView[];
	viewRequests: Array<string | undefined>;
	acts: Array<{ key: string; action: string }>;
	managed: Array<{ id: string; change: Exclude<ChatPluginChange, "fix"> }>;
	refreshes: number;
	repairRequests: string[];
	repair: string | undefined;
	manageError?: string;
	fireChange(): void;
	fireViews(): void;
	fireData(data: { chatId?: string; key: string; data: Record<string, unknown> }): void;
	dispose(): void;
}

function fakePluginSource(infos: ChatPluginInfo[] = [], views: ChatPluginView[] = []): FakePluginSource {
	const changed = new vscode.EventEmitter<void>();
	const viewsChanged = new vscode.EventEmitter<void>();
	const data = new vscode.EventEmitter<{ chatId?: string; key: string; data: Record<string, unknown> }>();
	const fake: FakePluginSource = {
		infos,
		viewsFor: () => views,
		viewRequests: [],
		acts: [],
		managed: [],
		refreshes: 0,
		repairRequests: [],
		repair: "Repair the demo plugin.",
		fireChange: () => changed.fire(),
		fireViews: () => viewsChanged.fire(),
		fireData: event => data.fire(event),
		dispose: () => {
			changed.dispose();
			viewsChanged.dispose();
			data.dispose();
		},
		list: () => fake.infos,
		views: chatId => {
			fake.viewRequests.push(chatId);
			return fake.viewsFor(chatId);
		},
		act: (key, action) => { fake.acts.push({ key, action }); },
		refresh: async () => { fake.refreshes += 1; },
		manage: async (id, change) => {
			fake.managed.push({ id, change });
			return fake.manageError;
		},
		repairRequest: async id => {
			fake.repairRequests.push(id);
			return fake.repair;
		},
		onDidChange: changed.event,
		onDidChangeViews: viewsChanged.event,
		onData: data.event,
	};
	return fake;
}

suite("chat controller plugins", () => {
	let root = "";
	let harness: Harness | undefined;
	let plugins: FakePluginSource | undefined;
	let remote: ReturnType<typeof remoteSwitch> | undefined;

	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "chat-plugins-"));
	});

	teardown(async () => {
		harness?.controller.dispose();
		harness?.webview.dispose();
		await harness?.store.flush();
		harness = undefined;
		plugins?.dispose();
		plugins = undefined;
		remote?.dispose();
		remote = undefined;
		await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});

	function start(backend: FakeBackend, source?: FakePluginSource, extra?: Parameters<typeof createHarness>[4]): Harness {
		plugins = source;
		harness = createHarness(root, backend, undefined, undefined, { ...(source ? { plugins: source } : {}), ...extra });
		return harness;
	}

	async function opened(current: Harness): Promise<Extract<HostMessage, { type: "init" }>> {
		current.webview.receive({ type: "ready" });
		await waitFor(() => current.webview.ofType("init").length > 0, "init");
		return current.webview.ofType("init").at(-1)!;
	}

	const info = (extra: Partial<ChatPluginInfo> & Pick<ChatPluginInfo, "id">): ChatPluginInfo => ({
		name: extra.id, version: "1.0.0", state: "ready", scope: "project", ...extra,
	});

	const view = (key: string, extra: Partial<ChatPluginView> = {}): ChatPluginView => ({
		key, pluginId: "demo", name: "Demo", place: "strip", layout: { html: "<p>{{x}}</p>" }, ...extra,
	});

	test("init carries plugins and the plugin views of the open chat", async () => {
		const infos = [info({ id: "demo", name: "Demo" })];
		const views = [view("view-1", { data: { x: 1 } })];
		const source = fakePluginSource(infos, views);
		const current = start(new FakeBackend(), source);
		const init = await opened(current);
		assert.deepStrictEqual(init.plugins, infos);
		assert.deepStrictEqual(init.pluginViews, views);
		assert.ok(source.viewRequests.includes(init.session.id), "views were asked for the open chat");
	});

	test("without a plugin source init has neither field and plugin messages are ignored", async () => {
		const current = start(new FakeBackend());
		const init = await opened(current);
		assert.strictEqual("plugins" in init, false);
		assert.strictEqual("pluginViews" in init, false);
		for (const change of ["enable", "disable", "install", "rollback", "remove", "log", "fix"]) {
			current.webview.receive({ type: "managePlugin", id: "demo", change });
		}
		current.webview.receive({ type: "pluginAction", key: "view-1", action: "stop" });
		current.webview.receive({ type: "listPlugins" });
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		assert.strictEqual(current.webview.ofType("init").length, 1, "fix did not open a chat");
		assert.strictEqual(current.webview.ofType("plugins").length, 0);
		assert.strictEqual(current.webview.ofType("pluginViews").length, 0);
		assert.strictEqual(current.webview.ofType("pluginData").length, 0);
	});

	test("onDidChange broadcasts the current plugins", async () => {
		const source = fakePluginSource([info({ id: "demo" })]);
		const current = start(new FakeBackend(), source);
		await opened(current);
		const next = [info({ id: "demo", state: "running" }), info({ id: "other", state: "off" })];
		source.infos = next;
		source.fireChange();
		await waitFor(() => current.webview.ofType("plugins").length === 1, "plugins message");
		assert.deepStrictEqual(current.webview.ofType("plugins")[0].plugins, next);
		source.infos = [];
		source.fireChange();
		await waitFor(() => current.webview.ofType("plugins").length === 2, "second plugins message");
		assert.deepStrictEqual(current.webview.ofType("plugins")[1].plugins, []);
	});

	test("onDidChangeViews broadcasts the views of the open chat", async () => {
		const source = fakePluginSource([info({ id: "demo" })]);
		const current = start(new FakeBackend(), source);
		const init = await opened(current);
		const views = [view("view-1", { callId: "call-1" })];
		source.viewsFor = chatId => chatId === init.session.id ? views : [];
		const before = source.viewRequests.length;
		source.fireViews();
		await waitFor(() => current.webview.ofType("pluginViews").length === 1, "pluginViews message");
		assert.deepStrictEqual(current.webview.ofType("pluginViews")[0].views, views);
		assert.deepStrictEqual(source.viewRequests.slice(before), [init.session.id]);
	});

	test("onData reaches the webview for the open chat and for data without a chat, not for another chat", async () => {
		const source = fakePluginSource([info({ id: "demo" })]);
		const current = start(new FakeBackend(), source);
		const init = await opened(current);
		source.fireData({ chatId: init.session.id, key: "view-1", data: { x: 1 } });
		source.fireData({ key: "view-2", data: { y: 2 } });
		await waitFor(() => current.webview.ofType("pluginData").length === 2, "pluginData messages");
		assert.deepStrictEqual(current.webview.ofType("pluginData").map(message => ({ key: message.key, data: message.data })), [
			{ key: "view-1", data: { x: 1 } },
			{ key: "view-2", data: { y: 2 } },
		]);
		source.fireData({ chatId: "another-chat", key: "view-3", data: { z: 3 } });
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		assert.strictEqual(current.webview.ofType("pluginData").length, 2);
		assert.ok(!current.webview.ofType("pluginData").some(message => message.key === "view-3"));
	});

	test("pluginAction, managePlugin and listPlugins reach the source", async () => {
		const source = fakePluginSource([info({ id: "demo" })]);
		const current = start(new FakeBackend(), source);
		await opened(current);
		const key = "k".repeat(300), action = "a".repeat(100);
		current.webview.receive({ type: "pluginAction", key, action });
		await waitFor(() => source.acts.length === 1, "plugin action");
		assert.deepStrictEqual(source.acts, [{ key, action }]);
		const changes: Array<Exclude<ChatPluginChange, "fix">> = ["enable", "disable", "install", "rollback", "remove", "log"];
		for (const [index, change] of changes.entries()) {
			current.webview.receive({ type: "managePlugin", id: "demo", change });
			await waitFor(() => source.managed.length === index + 1, `manage ${change}`);
			await waitFor(() => current.webview.ofType("plugins").length === index + 1, `plugins after ${change}`);
		}
		assert.deepStrictEqual(source.managed, changes.map(change => ({ id: "demo", change })));
		assert.deepStrictEqual(current.webview.ofType("plugins").map(message => message.plugins), changes.map(() => source.infos));
		current.webview.receive({ type: "listPlugins" });
		await waitFor(() => source.refreshes === 1, "refresh");
		await waitFor(() => current.webview.ofType("plugins").length === changes.length + 1, "plugins reply");
		assert.deepStrictEqual(current.webview.ofType("plugins").at(-1)?.plugins, source.infos);
	});

	test("malformed plugin messages are dropped", async () => {
		const source = fakePluginSource([info({ id: "demo" })]);
		const current = start(new FakeBackend(), source);
		await opened(current);
		const malformed: unknown[] = [
			{ type: "managePlugin", id: "demo", change: "explode" },
			{ type: "managePlugin", id: "a".repeat(41), change: "enable" },
			{ type: "managePlugin", id: "", change: "enable" },
			{ type: "managePlugin", id: 42, change: "enable" },
			{ type: "managePlugin", id: "demo", change: 1 },
			{ type: "managePlugin", id: "demo" },
			{ type: "managePlugin", id: "a".repeat(41), change: "fix" },
			{ type: "pluginAction", key: "k", action: "a".repeat(101) },
			{ type: "pluginAction", key: "k".repeat(301), action: "stop" },
			{ type: "pluginAction", key: 7, action: "stop" },
			{ type: "pluginAction", key: "k", action: null },
			{ type: "pluginAction", key: "k" },
			{ type: "pluginAction" },
		];
		for (const message of malformed) {
			current.webview.receive(message);
		}
		await new Promise<void>(resolve => setTimeout(resolve, 60));
		assert.deepStrictEqual(source.acts, []);
		assert.deepStrictEqual(source.managed, []);
		assert.deepStrictEqual(source.repairRequests, []);
		assert.strictEqual(source.refreshes, 0);
		assert.strictEqual(current.webview.ofType("init").length, 1);
		assert.strictEqual(current.webview.ofType("plugins").length, 0);
	});

	test("fix opens a new chat and sends the repair request as a user message", async () => {
		const source = fakePluginSource([info({ id: "demo" })]);
		source.repair = "Repair the demo plugin: it printed a ReferenceError.";
		const backend = new FakeBackend([textRound("Fixed.")]);
		const current = start(backend, source);
		const first = await opened(current);
		current.webview.receive({ type: "managePlugin", id: "demo", change: "fix" });
		await waitFor(() => current.webview.ofType("init").length === 2, "new chat");
		const second = current.webview.ofType("init")[1];
		assert.notStrictEqual(second.session.id, first.session.id);
		assert.deepStrictEqual(source.repairRequests, ["demo"]);
		await waitFor(() => backend.requests.length === 1, "repair request");
		assert.strictEqual(messageText(backend.requests[0].messages.at(-1)!), "Repair the demo plugin: it printed a ReferenceError.");
		await waitFor(() => current.webview.ofType("run").some(message => !message.run.running), "repair turn finished");
		const stored = await current.store.load(second.session.id);
		const userTexts = stored
			.filter(message => message.role === "user")
			.map(message => message.parts.filter(part => part.kind === "text").map(part => part.kind === "text" ? part.text : "").join(""));
		assert.deepStrictEqual(userTexts, ["Repair the demo plugin: it printed a ReferenceError."]);
		const inits = current.webview.ofType("init").length;
		source.repair = undefined;
		current.webview.receive({ type: "managePlugin", id: "demo", change: "fix" });
		await new Promise<void>(resolve => setTimeout(resolve, 50));
		assert.strictEqual(current.webview.ofType("init").length, inits, "no repair request opened another chat");
		assert.deepStrictEqual(source.repairRequests, ["demo", "demo"]);
	});

	test("a remote viewer sees the plugins of the chat it has open and manages them", async () => {
		remote = remoteSwitch(true);
		const source = fakePluginSource([info({ id: "demo" })], [view("view-1")]);
		const backend = new FakeBackend([textRound("Fixed.")]);
		const current = start(backend, source, { remote: remote.deps });
		const init = await opened(current);
		assert.deepStrictEqual(init.plugins, [info({ id: "demo" })]);
		assert.strictEqual(init.pluginViews?.length, 1);
		current.webview.receive({ type: "setSessionRemote", sessionId: init.session.id, remote: true });
		await waitForAsync(async () => (await current.store.get(init.session.id))?.remote === true, "chat shared");
		const viewer = new FakeRemoteViewer();
		const connection = current.controller.connectRemote(viewer);
		const window = Object.assign(new FakeRemoteViewer(), { opensAnyChat: () => true });
		const follower = current.controller.connectRemote(window);
		try {
			assert.strictEqual(await connection.subscribe(init.session.id), true);
			assert.strictEqual(await follower.subscribe(init.session.id), true);
			const remoteInit = viewer.ofType("init")[0];
			assert.deepStrictEqual(remoteInit.plugins, [info({ id: "demo" })]);
			assert.deepStrictEqual(remoteInit.pluginViews, [view("view-1")]);
			assert.strictEqual("plugins" in window.ofType("init")[0], false, "a window that follows its task draws none");
			const snapshot = await current.controller.remoteSnapshot(init.session.id);
			assert.ok(snapshot && !("pluginViews" in snapshot), "a saved copy has no live views");

			source.viewsFor = chatId => chatId === init.session.id ? [view("view-2")] : [];
			source.fireViews();
			source.fireChange();
			source.fireData({ chatId: init.session.id, key: "view-2", data: { x: 2 } });
			source.fireData({ chatId: "another-chat", key: "other", data: { x: 3 } });
			assert.deepStrictEqual(viewer.ofType("pluginViews").at(-1)?.views, [view("view-2")]);
			assert.strictEqual(viewer.ofType("plugins").length, 1);
			assert.deepStrictEqual(viewer.ofType("pluginData").map(message => message.key), ["view-2"], "values of another chat stay away");
			assert.strictEqual(window.ofType("pluginViews").length + window.ofType("pluginData").length + window.ofType("plugins").length, 0);

			assert.strictEqual(await connection.handle({ type: "pluginAction", key: "other", action: "stop" }), false, "a view of another chat");
			assert.strictEqual(await connection.handle({ type: "managePlugin", id: "demo", change: "log" }), false, "the log opens in the window's editor");
			assert.strictEqual(await connection.handle({ type: "pluginAction", key: "view-2", action: "stop" }), true);
			await waitFor(() => source.acts.length === 1, "button");
			assert.deepStrictEqual(source.acts, [{ key: "view-2", action: "stop" }]);
			source.manageError = "demo: it did not start";
			assert.strictEqual(await connection.handle({ type: "managePlugin", id: "demo", change: "enable" }), true);
			await waitFor(() => viewer.ofType("plugins").some(message => message.error === "demo: it did not start"), "the reason");
			assert.deepStrictEqual(source.managed, [{ id: "demo", change: "enable" }]);
			assert.strictEqual(await connection.handle({ type: "listPlugins" }), true);
			await waitFor(() => source.refreshes === 1, "refresh");

			assert.strictEqual(await connection.handle({ type: "managePlugin", id: "demo", change: "fix" }), true);
			await waitFor(() => backend.requests.length === 1, "repair request");
			assert.strictEqual(current.webview.ofType("init").length, 1, "the window keeps its chat");
			await waitFor(() => viewer.ofType("run").at(-1)?.run.running === false, "repair done in the viewer's chat");
		} finally {
			follower.dispose();
			connection.dispose();
		}
	});
});
