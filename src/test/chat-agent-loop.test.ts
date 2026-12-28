import * as assert from "node:assert";
import * as vscode from "vscode";
import { MAX_TOOL_RESULT_CHARS, isTransientNetworkError, runAgentTurn, TRANSIENT_RETRY_DELAYS_MS, type AgentTurnSink, type ChatToolExecutor } from "../chat/agent-loop";
import { toLanguageModelMessages } from "../chat/lm-messages";
import { groupModels } from "../chat/shared/model-groups";
import type { ChatMessage, ChatPart, ChatPromptCache, ChatStructuredPart, ChatUsage, ChatUsageTotals } from "../chat/shared/protocol";
import { limitSignalPart, LIMIT_SIGNAL_OPTION } from "../providers/limit-signal";
import { promptCacheSignalPart, PROMPT_CACHE_OPTION } from "../providers/prompt-cache-signal";

const none: vscode.CancellationToken = { isCancellationRequested: false, onCancellationRequested: () => new vscode.Disposable(() => undefined) };
const model: vscode.LanguageModelChatInformation = {
	id: "test-model",
	name: "Test Model",
	family: "test",
	version: "1",
	maxInputTokens: 100_000,
	maxOutputTokens: 4_000,
	capabilities: { toolCalling: true },
};
const readTool: vscode.LanguageModelChatTool = {
	name: "read",
	description: "Read a file",
	inputSchema: { type: "object", properties: { path: { type: "string" } } },
};
const ThinkingPart = (vscode as unknown as Record<string, unknown>)["LanguageModelThinkingPart"] as
	(new (value: string | string[], id?: string) => vscode.LanguageModelResponsePart) | undefined;

let messageId = 0;

function chatMessage(role: "user" | "assistant", parts: ChatPart[], turn = 1): ChatMessage {
	messageId += 1;
	return { id: `message-${messageId}`, role, turn, createdAt: 0, parts };
}

type Round = (progress: vscode.Progress<vscode.LanguageModelResponsePart>) => void;

interface Request {
	messages: readonly vscode.LanguageModelChatRequestMessage[];
	options: vscode.ProvideLanguageModelChatResponseOptions;
}

function fakeBackend(rounds: Round[]): { requests: Request[]; provider: Pick<vscode.LanguageModelChatProvider, "provideLanguageModelChatResponse"> } {
	const requests: Request[] = [];
	return {
		requests,
		provider: {
			provideLanguageModelChatResponse: async (_model, messages, options, progress) => {
				requests.push({ messages, options });
				const round = rounds[requests.length - 1];
				if (!round) {
					throw new Error("unexpected extra round");
				}
				round(progress);
			},
		},
	};
}

function recorder(): { sink: AgentTurnSink; events: string[]; parts: ChatStructuredPart[]; usage: ChatUsage[]; totals: ChatUsageTotals[]; promptCache: ChatPromptCache[] } {
	const events: string[] = [], parts: ChatStructuredPart[] = [], usage: ChatUsage[] = [], totals: ChatUsageTotals[] = [], promptCache: ChatPromptCache[] = [];
	return {
		events,
		parts,
		usage,
		totals,
		promptCache,
		sink: {
			text: (kind, text) => events.push(`text:${kind}:${text}`),
			part: part => {
				parts.push(part);
				events.push(part.kind === "toolResult" ? `part:toolResult:${part.callId}:${part.isError ? "error" : "ok"}` : `part:${part.kind}`);
			},
			usage: (value, total) => {
				usage.push(value);
				totals.push(total);
				events.push("usage");
			},
			promptCache: (value, total) => {
				promptCache.push(value);
				totals.push(total);
				events.push("promptCache");
			},
		},
	};
}

function usagePart(payload: Record<string, unknown>): vscode.LanguageModelDataPart {
	return new vscode.LanguageModelDataPart(new TextEncoder().encode(JSON.stringify(payload)), "usage");
}

function tools(handler: ChatToolExecutor["invoke"]): ChatToolExecutor {
	return { tools: [readTool], invoke: handler };
}

suite("chat message conversion", () => {
	test("converts user text parts and skips empty user messages", () => {
		const converted = toLanguageModelMessages([
			chatMessage("user", [{ kind: "text", text: "Hello" }, { kind: "thinking", text: "ignored" }, { kind: "text", text: " world" }]),
			chatMessage("user", [{ kind: "text", text: "" }]),
		]);
		assert.strictEqual(converted.length, 1);
		assert.strictEqual(converted[0].role, vscode.LanguageModelChatMessageRole.User);
		assert.strictEqual(converted[0].content.length, 1);
		const text = converted[0].content[0];
		assert.ok(text instanceof vscode.LanguageModelTextPart);
		assert.strictEqual(text.value, "Hello world");
	});

	test("groups assistant text and calls before a tool result message", () => {
		const converted = toLanguageModelMessages([chatMessage("assistant", [
			{ kind: "thinking", text: "plan" },
			{ kind: "text", text: "Reading." },
			{ kind: "toolCall", callId: "call-1", name: "read", input: { path: "a" } },
			{ kind: "toolResult", callId: "call-1", text: "contents" },
			{ kind: "notice", level: "info", text: "note" },
			{ kind: "text", text: "Finished." },
		])]);
		assert.deepStrictEqual(converted.map(message => message.role), [
			vscode.LanguageModelChatMessageRole.Assistant,
			vscode.LanguageModelChatMessageRole.User,
			vscode.LanguageModelChatMessageRole.Assistant,
		]);
		assert.deepStrictEqual(converted[0].content.map(part => {
			if (part instanceof vscode.LanguageModelTextPart) {
				return `text:${part.value}`;
			}
			if (part instanceof vscode.LanguageModelToolCallPart) {
				return `call:${part.callId}:${part.name}`;
			}
			return "other";
		}), ["text:Reading.", "call:call-1:read"]);
		const result = converted[1];
		assert.strictEqual(result.content.length, 1);
		const resultPart = result.content[0];
		assert.ok(resultPart instanceof vscode.LanguageModelToolResultPart);
		assert.strictEqual(resultPart.callId, "call-1");
		assert.strictEqual(resultPart.content.length, 1);
		const body = resultPart.content[0];
		assert.ok(body instanceof vscode.LanguageModelTextPart);
		assert.strictEqual(body.value, "contents");
		const last = converted[2].content[0];
		assert.ok(last instanceof vscode.LanguageModelTextPart);
		assert.strictEqual(last.value, "Finished.");
	});

	test("answers stopped tool calls with a synthetic result", () => {
		const converted = toLanguageModelMessages([chatMessage("assistant", [
			{ kind: "toolCall", callId: "done", name: "read", input: {} },
			{ kind: "toolResult", callId: "done", text: "ok" },
			{ kind: "toolCall", callId: "stopped", name: "read", input: {} },
		])]);
		assert.deepStrictEqual(converted.map(message => message.role), [
			vscode.LanguageModelChatMessageRole.Assistant,
			vscode.LanguageModelChatMessageRole.User,
			vscode.LanguageModelChatMessageRole.Assistant,
			vscode.LanguageModelChatMessageRole.User,
		]);
		const synthetic = converted[3].content[0];
		assert.ok(synthetic instanceof vscode.LanguageModelToolResultPart);
		assert.strictEqual(synthetic.callId, "stopped");
		const body = synthetic.content[0];
		assert.ok(body instanceof vscode.LanguageModelTextPart);
		assert.match(body.value, /Not executed: the turn was stopped before this tool ran\./);
	});

	test("skips thinking/notice-only and empty assistant messages", () => {
		const converted = toLanguageModelMessages([
			chatMessage("assistant", [
				{ kind: "thinking", text: "hmm" },
				{ kind: "notice", level: "warning", text: "oops" },
			]),
			chatMessage("assistant", []),
		]);
		assert.deepStrictEqual(converted, []);
	});

	test("renders tool result images as data parts and skips images without data", () => {
		const bytes = Buffer.from([1, 2, 3, 4]);
		const converted = toLanguageModelMessages([chatMessage("assistant", [
			{ kind: "toolCall", callId: "with-image", name: "read", input: {} },
			{ kind: "toolResult", callId: "with-image", text: "Image", images: [{ mimeType: "image/png", data: bytes.toString("base64"), byteLength: 4, name: "a.png" }] },
			{ kind: "toolCall", callId: "without-data", name: "read", input: {} },
			{ kind: "toolResult", callId: "without-data", text: "Image", images: [{ mimeType: "image/png", byteLength: 4, name: "b.png" }] },
		])]);
		assert.deepStrictEqual(converted.map(message => message.role), [
			vscode.LanguageModelChatMessageRole.Assistant,
			vscode.LanguageModelChatMessageRole.User,
			vscode.LanguageModelChatMessageRole.Assistant,
			vscode.LanguageModelChatMessageRole.User,
		]);
		const withImage = converted[1].content[0];
		assert.ok(withImage instanceof vscode.LanguageModelToolResultPart);
		assert.strictEqual(withImage.content.length, 2);
		const image = withImage.content[1];
		assert.ok(image instanceof vscode.LanguageModelDataPart);
		assert.strictEqual(image.mimeType, "image/png");
		assert.deepStrictEqual([...image.data], [...bytes]);
		const withoutData = converted[3].content[0];
		assert.ok(withoutData instanceof vscode.LanguageModelToolResultPart);
		assert.strictEqual(withoutData.content.length, 1);
	});
});

suite("chat agent loop", () => {
	test("keeps ordinary tools sequential while subagents run", async () => {
		const fake = fakeBackend([progress => {
			for (const [id, name] of [["s", "subagent"], ["a", "read"], ["b", "read"]]) {
				progress.report(new vscode.LanguageModelToolCallPart(id, name, {}));
			}
		}, () => undefined]);
		const events: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const turn = runAgentTurn({ backend: fake.provider, model, history: [], conversationId: "ordered", turn: 1, sink: recorder().sink, token: none,
			tools: tools(async (_name, _input, _token, id) => {
				events.push(`start ${id}`);
				if (id === "s") { await gate; } else { await Promise.resolve(); }
				events.push(`end ${id}`);
				return { text: "", isError: false };
			}) });
		await new Promise(resolve => setTimeout(resolve, 0));
		try { assert.deepStrictEqual(events, ["start s", "start a", "end a", "start b", "end b"]); }
		finally { release(); }
		await turn;
	});

	test("cancellation reaches all running subagents", async () => {
		const cts = new vscode.CancellationTokenSource();
		const fake = fakeBackend([progress => {
			for (const id of ["a", "b", "c", "d"]) { progress.report(new vscode.LanguageModelToolCallPart(id, "subagent", {})); }
		}]);
		const started: string[] = [], stopped: string[] = [];
		const turn = runAgentTurn({ backend: fake.provider, model, history: [], conversationId: "cancel", turn: 1, sink: recorder().sink, token: cts.token,
			tools: tools(async (_name, _input, token, id) => {
				started.push(id!);
				await new Promise<void>(resolve => token.onCancellationRequested(() => { stopped.push(id!); resolve(); }));
				return { text: "", isError: false };
			}) });
		await new Promise(resolve => setTimeout(resolve, 0));
		cts.cancel();
		await assert.rejects(turn, vscode.CancellationError);
		assert.deepStrictEqual(started, ["a", "b", "c"]);
		assert.deepStrictEqual(stopped, started);
		cts.dispose();
	});
	test("runs three subagents at a time and returns results in call order", async () => {
		const fake = fakeBackend([
			progress => {
				for (const id of ["a", "b", "c", "d"]) {
					progress.report(new vscode.LanguageModelToolCallPart(id, "subagent", {}));
				}
			},
			() => undefined,
		]);
		const started: string[] = [];
		const release = new Map<string, () => void>();
		const { sink, parts } = recorder();
		const turn = runAgentTurn({
			backend: fake.provider, model, history: [], conversationId: "parallel", turn: 1, sink, token: none,
			tools: tools(async (_name, _input, _token, callId) => {
				const id = callId!;
				started.push(id);
				await new Promise<void>(resolve => release.set(id, resolve));
				return { text: id, isError: false };
			}),
		});
		await new Promise(resolve => setTimeout(resolve, 0));
		assert.deepStrictEqual(started, ["a", "b", "c"]);
		release.get("c")!();
		await new Promise(resolve => setTimeout(resolve, 0));
		assert.deepStrictEqual(started, ["a", "b", "c", "d"]);
		release.get("d")!();
		release.get("b")!();
		release.get("a")!();
		await turn;
		assert.deepStrictEqual(parts.filter(part => part.kind === "toolResult").map(part => part.callId), ["c", "d", "b", "a"]);
		const results = fake.requests[1].messages.flatMap(message => message.content).filter(part => part instanceof vscode.LanguageModelToolResultPart);
		assert.deepStrictEqual(results.map(part => part.callId), ["a", "b", "c", "d"]);
	});
	test("runs marked reads five at a time, respects barriers, and reports ordered results", async () => {
		const fake = fakeBackend([progress => {
			for (const id of ["a", "b", "c", "d", "e", "f"]) { progress.report(new vscode.LanguageModelToolCallPart(id, "safe", {})); }
			progress.report(new vscode.LanguageModelToolCallPart("barrier", "write", {}));
			progress.report(new vscode.LanguageModelToolCallPart("g", "safe", {}));
		}, () => undefined]);
		const started: string[] = [];
		const release = new Map<string, () => void>();
		const { sink, parts } = recorder();
		const turn = runAgentTurn({ backend: fake.provider, model, history: [], conversationId: "reads", turn: 1, sink, token: none,
			tools: { tools: [{ name: "safe", description: "safe", inputSchema: {}, parallel: true } as vscode.LanguageModelChatTool, { name: "write", description: "write", inputSchema: {} }],
				invoke: async (_name, _input, _token, id) => {
					started.push(id!);
					await new Promise<void>(resolve => release.set(id!, resolve));
					return { text: id!, isError: false };
				} } });
		const tick = () => new Promise(resolve => setTimeout(resolve, 0));
		await tick();
		assert.deepStrictEqual(started, ["a", "b", "c", "d", "e"]);
		release.get("e")!(); await tick();
		assert.deepStrictEqual(started, ["a", "b", "c", "d", "e", "f"]);
		for (const id of ["f", "d", "c", "b", "a"]) { release.get(id)!(); }
		await tick();
		assert.strictEqual(started.at(-1), "barrier");
		assert.ok(!started.includes("g"));
		release.get("barrier")!(); await tick();
		assert.strictEqual(started.at(-1), "g");
		release.get("g")!(); await turn;
		assert.strictEqual(parts.filter(part => part.kind === "toolResult")[0].callId, "e");
		const results = fake.requests[1].messages.flatMap(message => message.content).filter(part => part instanceof vscode.LanguageModelToolResultPart);
		assert.deepStrictEqual(results.map(part => part.callId), ["a", "b", "c", "d", "e", "f", "barrier", "g"]);
	});

	test("cancellation reaches parallel reads without starting queued calls", async () => {
		const cts = new vscode.CancellationTokenSource();
		const fake = fakeBackend([progress => {
			for (const id of ["1", "2", "3", "4", "5", "6"]) { progress.report(new vscode.LanguageModelToolCallPart(id, "safe", {})); }
		}]);
		const started: string[] = [], stopped: string[] = [];
		const turn = runAgentTurn({ backend: fake.provider, model, history: [], conversationId: "cancel-reads", turn: 1, sink: recorder().sink, token: cts.token,
			tools: { tools: [{ name: "safe", description: "safe", inputSchema: {}, parallel: true } as vscode.LanguageModelChatTool],
				invoke: async (_name, _input, token, id) => {
					started.push(id!);
					await new Promise<void>(resolve => token.onCancellationRequested(() => { stopped.push(id!); resolve(); }));
					return { text: "stopped", isError: false };
				} } });
		await new Promise(resolve => setTimeout(resolve, 0));
		cts.cancel();
		await assert.rejects(turn, vscode.CancellationError);
		assert.deepStrictEqual(started, ["1", "2", "3", "4", "5"]);
		assert.deepStrictEqual(stopped, started);
		cts.dispose();
	});

	test("steering waits for parallel reads and yields before the next model request", async () => {
		const fake = fakeBackend([progress => {
			for (const id of ["a", "b"]) { progress.report(new vscode.LanguageModelToolCallPart(id, "safe", {})); }
		}]);
		const release: Array<() => void> = [];
		const turn = runAgentTurn({ backend: fake.provider, model, history: [], conversationId: "steer-reads", turn: 1, sink: recorder().sink, token: none,
			shouldYield: () => true,
			tools: { tools: [{ name: "safe", description: "safe", inputSchema: {}, parallel: true } as vscode.LanguageModelChatTool],
				invoke: async () => { await new Promise<void>(resolve => release.push(resolve)); return { text: "done", isError: false }; } } });
		await new Promise(resolve => setTimeout(resolve, 0));
		assert.strictEqual(release.length, 2);
		release[0](); release[1]();
		assert.strictEqual((await turn).stopReason, "yielded");
		assert.strictEqual(fake.requests.length, 1);
	});

	test("keeps parallel results ordered when a cleaned turn uses the stored message", async () => {
		const fake = fakeBackend([progress => {
			progress.report(new vscode.LanguageModelToolCallPart("first", "safe", {}));
			progress.report(new vscode.LanguageModelToolCallPart("second", "safe", {}));
		}, () => undefined]);
		const stored = chatMessage("assistant", []);
		const gate: Array<() => void> = [];
		const recorded = recorder();
		const turn = runAgentTurn({ backend: fake.provider, model, history: [], conversationId: "cleaned-parallel", turn: 1, token: none,
			sink: { ...recorded.sink, part: part => { stored.parts.push(part); recorded.sink.part(part); } },
			beforeRound: async () => [{ kind: "notice", level: "info", text: "cleaned" }], message: () => stored,
			tools: { tools: [{ name: "safe", description: "safe", inputSchema: {}, parallel: true } as vscode.LanguageModelChatTool],
				invoke: async (_name, _input, _token, id) => {
					await new Promise<void>(resolve => gate.push(resolve));
					return { text: id!, isError: false };
				} } });
		await new Promise(resolve => setTimeout(resolve, 0));
		gate[1](); await new Promise(resolve => setTimeout(resolve, 0)); gate[0](); await turn;
		assert.deepStrictEqual(stored.parts.filter(part => part.kind === "toolResult").map(part => part.callId), ["second", "first"]);
		const results = fake.requests[1].messages.flatMap(message => message.content).filter(part => part instanceof vscode.LanguageModelToolResultPart);
		assert.deepStrictEqual(results.map(part => part.callId), ["first", "second"]);
	});

	test("beforeRound runs after tool results and switches to the stored trimmed message", async () => {
		const user = chatMessage("user", [{ kind: "text", text: "Inspect" }]);
		const stored = chatMessage("assistant", [
			{ kind: "toolCall", callId: "old", name: "read", input: {} },
			{ kind: "toolResult", callId: "old", text: "OLD RESULT" },
			{ kind: "text", text: "kept" },
		]);
		const marker: ChatPart = { kind: "compaction", method: "extractive", summary: "SUMMARY", keepFromMessageId: user.id, summarizedMessages: 1, tokensBefore: 100, tokensAfter: 50, trimmedTurn: { messageId: stored.id, fromPart: 2, rounds: 1 } };
		const fake = fakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("old", "read", {})),
			progress => progress.report(new vscode.LanguageModelToolCallPart("next", "read", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
		]);
		const calls: number[] = [];
		const recorded = recorder();
		await runAgentTurn({ backend: fake.provider, model, history: [user], conversationId: "trim", turn: 1, sink: recorded.sink, token: none,
			tools: tools(async () => ({ text: "OLD RESULT", isError: false })),
			beforeRound: async round => { calls.push(round); assert.strictEqual(fake.requests.length, round - 1); if (round === 2) { stored.parts.push(marker); return [marker]; } return []; },
			message: () => stored,
		});
		assert.deepStrictEqual(calls, [2, 3]);
		assert.ok(!recorded.parts.includes(marker as ChatStructuredPart));
		for (const request of fake.requests.slice(1)) {
			const text = JSON.stringify(request.messages);
			assert.ok(text.includes("SUMMARY"));
			assert.ok(!text.includes("OLD RESULT"));
		}
	});

	test("empty beforeRound retains the loop's own assistant copy", async () => {
		const fake = fakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call", "read", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("done")),
		]);
		let reads = 0;
		await runAgentTurn({ backend: fake.provider, model, history: [], conversationId: "empty", turn: 1, sink: recorder().sink, token: none,
			tools: tools(async () => ({ text: "loop result", isError: false })), beforeRound: async () => [],
			message: () => { reads++; return chatMessage("assistant", [{ kind: "text", text: "stored only" }]); },
		});
		assert.strictEqual(reads, 0);
		assert.ok(JSON.stringify(fake.requests[1].messages).includes("loop result"));
	});

	test("resets the native session only on the first request after cleaning", async () => {
		const first = chatMessage("user", [{ kind: "text", text: "Inspect" }]);
		const fake = fakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-1", "read", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Done")),
		]);
		await runAgentTurn({
			backend: fake.provider, model, history: [first], conversationId: "reset", turn: 1,
			initialParts: [{ kind: "compaction", method: "none", summary: "", keepFromMessageId: first.id, summarizedMessages: 0, tokensBefore: 100, tokensAfter: 50 }],
			tools: tools(async () => ({ text: "ok", isError: false })), sink: recorder().sink, token: none,
		});
		assert.strictEqual(fake.requests[0].options.modelOptions?._aabHistoryReset, true);
		assert.strictEqual(fake.requests[1].options.modelOptions?._aabHistoryReset, undefined);
	});

	test("runs tool rounds, forwards sink events and parses usage", async () => {
		const fake = fakeBackend([
			progress => {
				progress.report(new vscode.LanguageModelTextPart("Checking."));
				progress.report(new vscode.LanguageModelToolCallPart("call-1", "read", { path: "a.txt" }));
			},
			progress => {
				progress.report(new vscode.LanguageModelTextPart("All done."));
				progress.report(new vscode.LanguageModelDataPart(new TextEncoder().encode(JSON.stringify({
					prompt_tokens: 10,
					completion_tokens: 5,
					total_tokens: 15,
					prompt_tokens_details: { cached_tokens: 3 },
				})), "usage"));
			},
		]);
		const { sink, events, usage } = recorder();
		const invocations: Array<{ name: string; input: unknown }> = [];
		const result = await runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Inspect the file" }])],
			conversationId: "chat-1",
			turn: 7,
			tools: tools(async (name, input) => {
				invocations.push({ name, input });
				return { text: "file body", isError: false };
			}),
			sink,
			token: none,
		});
		assert.deepStrictEqual(result, { rounds: 2, stopReason: "done" });
		assert.deepStrictEqual(invocations, [{ name: "read", input: { path: "a.txt" } }]);
		assert.deepStrictEqual(events, [
			"text:text:Checking.",
			"part:toolCall",
			"part:toolResult:call-1:ok",
			"text:text:All done.",
			"usage",
		]);
		assert.deepStrictEqual(usage, [{ promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 3 }]);
		assert.strictEqual(fake.requests.length, 2);
		const options = fake.requests[0].options;
		assert.strictEqual(options.toolMode, vscode.LanguageModelChatToolMode.Auto);
		assert.strictEqual(options.modelOptions?._conversationId, "chat-1");
		assert.strictEqual(options.modelOptions?._turnIndex, 7);
		assert.deepStrictEqual(options.tools, [readTool]);
		const second = fake.requests[1].messages;
		assert.strictEqual(second.length, 3);
		assert.strictEqual(second[1].role, vscode.LanguageModelChatMessageRole.Assistant);
		const call = second[1].content.find((part): part is vscode.LanguageModelToolCallPart => part instanceof vscode.LanguageModelToolCallPart);
		assert.ok(call);
		assert.strictEqual(call.callId, "call-1");
		assert.strictEqual(second[2].role, vscode.LanguageModelChatMessageRole.User);
		assert.strictEqual(second[2].content.length, 1);
		const resultPart = second[2].content[0];
		assert.ok(resultPart instanceof vscode.LanguageModelToolResultPart);
		assert.strictEqual(resultPart.callId, "call-1");
		const body = resultPart.content[0];
		assert.ok(body instanceof vscode.LanguageModelTextPart);
		assert.strictEqual(body.value, "file body");
	});

	test("carries tool images into the result part and the next request", async () => {
		const bytes = Buffer.from([9, 8, 7, 6, 5]);
		const fake = fakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-image", "read", { path: "a.png" })),
			progress => progress.report(new vscode.LanguageModelTextPart("Seen it.")),
		]);
		const { sink, parts } = recorder();
		const result = await runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Look at a.png" }])],
			conversationId: "chat-image",
			turn: 1,
			tools: tools(async () => ({
				text: "Image a.png: image/png, 5 B.",
				isError: false,
				images: [{ mimeType: "image/png", data: bytes.toString("base64"), byteLength: bytes.byteLength, name: "a.png" }],
			})),
			sink,
			token: none,
		});
		assert.deepStrictEqual(result, { rounds: 2, stopReason: "done" });
		const resultPart = parts.find(part => part.kind === "toolResult");
		if (!resultPart || resultPart.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.deepStrictEqual(resultPart.images, [{ mimeType: "image/png", data: bytes.toString("base64"), byteLength: 5, name: "a.png" }]);
		const next = fake.requests[1].messages;
		const toolResultPart = next[2].content[0];
		assert.ok(toolResultPart instanceof vscode.LanguageModelToolResultPart);
		assert.strictEqual(toolResultPart.content.length, 2);
		const image = toolResultPart.content[1];
		assert.ok(image instanceof vscode.LanguageModelDataPart);
		assert.strictEqual(image.mimeType, "image/png");
		assert.deepStrictEqual([...image.data], [...bytes]);
	});

	test("yields after the round's tools when the user queued a message", async () => {
		const fake = fakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-1", "read", { path: "a.txt" })),
			progress => progress.report(new vscode.LanguageModelTextPart("Unexpected next round.")),
		]);
		const { sink, events, parts } = recorder();
		let queued = false;
		const result = await runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
			conversationId: "chat-yield",
			turn: 1,
			tools: tools(async () => {
				queued = true;
				return { text: "file body", isError: false };
			}),
			sink,
			token: none,
			shouldYield: () => queued,
		});
		assert.deepStrictEqual(result, { rounds: 1, stopReason: "yielded" });
		assert.strictEqual(fake.requests.length, 1);
		assert.deepStrictEqual(events, ["part:toolCall", "part:toolResult:call-1:ok"]);
		const resultPart = parts.find(part => part.kind === "toolResult");
		if (!resultPart || resultPart.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.strictEqual(resultPart.text, "file body");
	});

	test("does not yield before the first request", async () => {
		const fake = fakeBackend([progress => progress.report(new vscode.LanguageModelTextPart("Answered."))]);
		const { sink } = recorder();
		const result = await runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
			conversationId: "chat-yield-first",
			turn: 1,
			tools: tools(async () => ({ text: "", isError: false })),
			sink,
			token: none,
			shouldYield: () => true,
		});
		assert.deepStrictEqual(result, { rounds: 1, stopReason: "done" });
		assert.strictEqual(fake.requests.length, 1);
	});

	test("sums usage over rounds and replaces incremental reports within a round", async () => {
		const fake = fakeBackend([
			progress => {
				progress.report(usagePart({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 }));
				progress.report(new vscode.LanguageModelToolCallPart("call-1", "read", { path: "a.txt" }));
				progress.report(usagePart({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 800 } }));
			},
			progress => {
				progress.report(usagePart({ prompt_tokens: 1200, completion_tokens: 60, total_tokens: 1260, prompt_tokens_details: { cached_tokens: 1100 } }));
				progress.report(new vscode.LanguageModelTextPart("Done."));
			},
		]);
		const { sink, usage, totals } = recorder();
		const result = await runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
			conversationId: "chat-usage",
			turn: 1,
			tools: tools(async () => ({ text: "file body", isError: false })),
			sink,
			token: none,
		});
		assert.deepStrictEqual(result, { rounds: 2, stopReason: "done" });
		assert.deepStrictEqual(usage, [
			{ promptTokens: 100, completionTokens: 5, totalTokens: 105 },
			{ promptTokens: 1000, completionTokens: 50, totalTokens: 1050, cachedTokens: 800 },
			{ promptTokens: 1200, completionTokens: 60, totalTokens: 1260, cachedTokens: 1100 },
		]);
		assert.deepStrictEqual(totals, [
			{ requests: 1, promptTokens: 100, cachedTokens: 0, completionTokens: 5, cacheReported: 0, cachedPromptTokens: 0 },
			{ requests: 1, promptTokens: 1000, cachedTokens: 800, completionTokens: 50, cacheReported: 1, cachedPromptTokens: 1000 },
			{ requests: 2, promptTokens: 2200, cachedTokens: 1900, completionTokens: 110, cacheReported: 2, cachedPromptTokens: 2200 },
		]);
	});

	test("keeps context usage apart and adds a prompt-cache part to the totals", async () => {
		const fake = fakeBackend([progress => {
			progress.report(usagePart({ prompt_tokens: 1000, total_tokens: 1000 }));
			progress.report(promptCacheSignalPart({
				promptTokens: 900, cachedTokens: 700, cacheWriteTokens: 100, completionTokens: 50, requests: 1,
			}));
			progress.report(new vscode.LanguageModelTextPart("Done."));
		}]);
		const { sink, usage, totals, promptCache } = recorder();
		const result = await runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
			conversationId: "chat-prompt-cache",
			turn: 1,
			tools: tools(async () => ({ text: "", isError: false })),
			sink,
			token: none,
		});
		assert.deepStrictEqual(result, { rounds: 1, stopReason: "done" });
		assert.deepStrictEqual(usage, [{ promptTokens: 1000, totalTokens: 1000 }]);
		assert.deepStrictEqual(promptCache, [
			{ promptTokens: 900, cachedTokens: 700, cacheWriteTokens: 100, completionTokens: 50, requests: 1 },
		]);
		assert.deepStrictEqual(totals, [
			{ requests: 1, promptTokens: 1000, cachedTokens: 0, completionTokens: 0, cacheReported: 0, cachedPromptTokens: 0 },
			{ requests: 2, promptTokens: 1900, cachedTokens: 700, completionTokens: 50, cacheReported: 1, cachedPromptTokens: 900 },
		]);
		const options = fake.requests[0].options.modelOptions!;
		assert.strictEqual(options[PROMPT_CACHE_OPTION], true);
		assert.strictEqual(options[LIMIT_SIGNAL_OPTION], true);
	});

	test("turns a limit signal into one notice and swallows the repeated text", async () => {
		const resetAt = 1_700_000_000_000;
		const fake = fakeBackend([progress => {
			progress.report(limitSignalPart({ kind: "limit", provider: "Codex", text: "Codex limit reached.", window: "5-hour", resetAt }));
			progress.report(new vscode.LanguageModelTextPart("Codex limit "));
			progress.report(new vscode.LanguageModelTextPart("reached."));
			progress.report(new vscode.LanguageModelTextPart("Extra."));
		}]);
		const { sink, events, parts } = recorder();
		const result = await runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
			conversationId: "chat-limit",
			turn: 1,
			tools: tools(async () => ({ text: "", isError: false })),
			sink,
			token: none,
		});
		assert.deepStrictEqual(result, { rounds: 1, stopReason: "done" });
		assert.deepStrictEqual(events, ["part:notice", "text:text:Extra."]);
		const notices = parts.filter(part => part.kind === "notice");
		assert.strictEqual(notices.length, 1);
		const notice = notices[0];
		if (notice.kind !== "notice") {
			throw new Error("expected a notice");
		}
		assert.strictEqual(notice.text, "Codex limit reached.");
		assert.deepStrictEqual(notice.limit, { kind: "limit", provider: "Codex", window: "5-hour", resetAt });
		assert.strictEqual(fake.requests[0].options.modelOptions?._aabLimitSignals, true);
	});

	test("turns a thrown tool error into an error result and continues", async () => {
		const fake = fakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-error", "read", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Recovered.")),
		]);
		const { sink, events, parts } = recorder();
		const result = await runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
			conversationId: "chat-error",
			turn: 1,
			tools: tools(async () => { throw new Error("boom"); }),
			sink,
			token: none,
		});
		assert.deepStrictEqual(result, { rounds: 2, stopReason: "done" });
		assert.deepStrictEqual(events, ["part:toolCall", "part:toolResult:call-error:error", "text:text:Recovered."]);
		const failure = parts[1];
		if (failure.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.strictEqual(failure.text, "boom");
		assert.strictEqual(failure.isError, true);
	});

	test("truncates oversized tool results and marks them", async () => {
		const fake = fakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-big", "read", {})),
			progress => progress.report(new vscode.LanguageModelTextPart("Done.")),
		]);
		const { sink, parts } = recorder();
		const huge = "x".repeat(MAX_TOOL_RESULT_CHARS + 10);
		const result = await runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Read everything" }])],
			conversationId: "chat-truncate",
			turn: 1,
			tools: tools(async () => ({ text: huge, isError: false })),
			sink,
			token: none,
		});
		assert.deepStrictEqual(result, { rounds: 2, stopReason: "done" });
		const resultPart = parts.find(part => part.kind === "toolResult");
		if (!resultPart || resultPart.kind !== "toolResult") {
			throw new Error("expected a tool result");
		}
		assert.strictEqual(resultPart.truncated, true);
		assert.strictEqual(resultPart.isError, false);
		assert.ok(resultPart.text.startsWith("x".repeat(MAX_TOOL_RESULT_CHARS)));
		assert.match(resultPart.text, /\[Tool result truncated\.\]$/);
	});

	test("rejects with CancellationError when the token is cancelled during a tool invoke", async () => {
		let cancelled = false;
		const token: vscode.CancellationToken = {
			get isCancellationRequested() { return cancelled; },
			onCancellationRequested: () => new vscode.Disposable(() => undefined),
		};
		const fake = fakeBackend([progress => progress.report(new vscode.LanguageModelToolCallPart("call-a", "read", {}))]);
		const { sink } = recorder();
		let invocations = 0;
		await assert.rejects(runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
			conversationId: "chat-cancel",
			turn: 1,
			tools: tools(async () => {
				invocations += 1;
				cancelled = true;
				return { text: "ok", isError: false };
			}),
			sink,
			token,
		}), error => error instanceof vscode.CancellationError);
		assert.strictEqual(invocations, 1);
		assert.strictEqual(fake.requests.length, 1);
	});

	test("does not invoke the next tool after the token is cancelled", async () => {
		let cancelled = false;
		const token: vscode.CancellationToken = {
			get isCancellationRequested() { return cancelled; },
			onCancellationRequested: () => new vscode.Disposable(() => undefined),
		};
		const fake = fakeBackend([progress => {
			progress.report(new vscode.LanguageModelToolCallPart("call-a", "read", {}));
			progress.report(new vscode.LanguageModelToolCallPart("call-b", "read", {}));
		}]);
		const { sink } = recorder();
		let invocations = 0;
		await assert.rejects(runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
			conversationId: "chat-cancel-next",
			turn: 1,
			tools: tools(async () => {
				invocations += 1;
				cancelled = true;
				return { text: "ok", isError: false };
			}),
			sink,
			token,
		}), error => error instanceof vscode.CancellationError);
		assert.strictEqual(invocations, 1);
	});

	test("stops a tool loop at maxRounds with a warning notice", async () => {
		const fake = fakeBackend([
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-1", "read", {})),
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-2", "read", {})),
		]);
		const { sink, parts } = recorder();
		const result = await runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Loop" }])],
			conversationId: "chat-max",
			turn: 1,
			maxRounds: 2,
			tools: tools(async () => ({ text: "again", isError: false })),
			sink,
			token: none,
		});
		assert.deepStrictEqual(result, { rounds: 2, stopReason: "maxRounds" });
		assert.strictEqual(fake.requests.length, 2);
		const notice = parts.at(-1);
		if (!notice || notice.kind !== "notice") {
			throw new Error("expected a notice");
		}
		assert.strictEqual(notice.level, "warning");
		assert.match(notice.text, /stopped after 2 tool rounds/);
	});

	test("forwards thinking parts when the runtime supports them", async function () {
		const Part = ThinkingPart;
		if (!Part) {
			this.skip();
			return;
		}
		const fake = fakeBackend([progress => {
			progress.report(new Part(["step ", "one"]));
			progress.report(new vscode.LanguageModelTextPart("Answer"));
		}]);
		const { sink, events } = recorder();
		const result = await runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Think" }])],
			conversationId: "chat-thinking",
			turn: 1,
			tools: tools(async () => ({ text: "", isError: false })),
			sink,
			token: none,
		});
		assert.deepStrictEqual(result, { rounds: 1, stopReason: "done" });
		assert.deepStrictEqual(events, ["text:thinking:step one", "text:text:Answer"]);
	});

	test("retries a request after a transient network error and removes the failed attempt's parts", async () => {
		const fake = fakeBackend([
			progress => {
				progress.report(new vscode.LanguageModelTextPart("partial "));
				throw new TypeError("terminated");
			},
			progress => progress.report(new vscode.LanguageModelToolCallPart("call-1", "read", { path: "a.txt" })),
			progress => progress.report(new vscode.LanguageModelTextPart("Done.")),
		]);
		const recorded = recorder();
		const starts: number[] = [];
		const retries: Array<{ attempt: number; of: number; delayMs: number; message: string }> = [];
		const result = await runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
			conversationId: "chat-retry",
			turn: 1,
			tools: tools(async () => ({ text: "body", isError: false })),
			sink: {
				...recorded.sink,
				roundStart: () => starts.push(fake.requests.length),
				roundRetry: info => retries.push(info),
			},
			token: none,
			transientRetries: 3,
			retryDelays: [5, 5, 5],
		});
		assert.deepStrictEqual(result, { rounds: 2, stopReason: "done" });
		assert.strictEqual(fake.requests.length, 3);
		assert.deepStrictEqual(starts, [0, 1, 2], "roundStart runs right before each request");
		assert.deepStrictEqual(retries, [{ attempt: 1, of: 3, delayMs: 5, message: "terminated" }]);
		assert.strictEqual(fake.requests[0].messages.length, 1);
		assert.strictEqual(fake.requests[1].messages.length, 1, "the retried request carries no partial answer");
		assert.ok(!JSON.stringify(fake.requests[1].messages).includes("partial"));
		const next = JSON.stringify(fake.requests[2].messages);
		assert.ok(!next.includes("partial"), "the partial text is not in later requests");
		assert.ok(next.includes("body"));
		assert.deepStrictEqual(recorded.events, [
			"text:text:partial ",
			"part:toolCall",
			"part:toolResult:call-1:ok",
			"text:text:Done.",
		]);
	});

	test("a payment, limit or context-length error is not retried", async () => {
		for (const message of ["402 Payment Required", "rate limit exceeded", "context length exceeded", "403 Forbidden"]) {
			const fake = fakeBackend([() => { throw new Error(message); }, () => { throw new Error("unexpected retry"); }]);
			const retries: unknown[] = [];
			const recorded = recorder();
			await assert.rejects(runAgentTurn({
				backend: fake.provider,
				model,
				history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
				conversationId: "chat-no-retry",
				turn: 1,
				tools: tools(async () => ({ text: "", isError: false })),
				sink: { ...recorded.sink, roundRetry: info => retries.push(info) },
				token: none,
				transientRetries: 3,
				retryDelays: [1, 1, 1],
			}), error => error instanceof Error && error.message === message);
			assert.strictEqual(fake.requests.length, 1, message);
			assert.deepStrictEqual(retries, []);
		}
	});

	test("Stop ends the retry wait at once with CancellationError", async () => {
		const cts = new vscode.CancellationTokenSource();
		const fake = fakeBackend([() => { throw new TypeError("terminated"); }, () => { throw new Error("unexpected retry"); }]);
		const recorded = recorder();
		const turn = runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
			conversationId: "chat-retry-cancel",
			turn: 1,
			tools: tools(async () => ({ text: "", isError: false })),
			sink: { ...recorded.sink, roundRetry: () => { setTimeout(() => cts.cancel(), 10); } },
			token: cts.token,
			transientRetries: 3,
			retryDelays: [60_000, 60_000, 60_000],
		});
		const started = Date.now();
		await assert.rejects(turn, vscode.CancellationError);
		assert.ok(Date.now() - started < 1_000, "the wait ends with the cancellation");
		assert.strictEqual(fake.requests.length, 1);
		cts.dispose();
	});

	test("gives up after the allowed transient retries with the last error", async () => {
		const fake = fakeBackend([
			() => { throw new TypeError("terminated"); },
			() => { throw new Error("503 Service Unavailable"); },
			() => { throw new TypeError("socket hang up"); },
			() => { throw new Error("unexpected retry"); },
		]);
		const retries: Array<{ attempt: number; of: number; delayMs: number; message: string }> = [];
		const recorded = recorder();
		await assert.rejects(runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
			conversationId: "chat-retry-exhausted",
			turn: 1,
			tools: tools(async () => ({ text: "", isError: false })),
			sink: { ...recorded.sink, roundRetry: info => retries.push(info) },
			token: none,
			transientRetries: 2,
			retryDelays: [1, 2, 3],
		}), /socket hang up/);
		assert.strictEqual(fake.requests.length, 3);
		assert.deepStrictEqual(retries, [
			{ attempt: 1, of: 2, delayMs: 1, message: "terminated" },
			{ attempt: 2, of: 2, delayMs: 2, message: "503 Service Unavailable" },
		]);
	});

	test("transientRetries 0 keeps the failed request failed", async () => {
		const fake = fakeBackend([() => { throw new TypeError("terminated"); }]);
		let starts = 0;
		const retries: unknown[] = [];
		const recorded = recorder();
		assert.deepStrictEqual([...TRANSIENT_RETRY_DELAYS_MS], [2_000, 8_000, 20_000]);
		await assert.rejects(runAgentTurn({
			backend: fake.provider,
			model,
			history: [chatMessage("user", [{ kind: "text", text: "Go" }])],
			conversationId: "chat-no-transient-retry",
			turn: 1,
			tools: tools(async () => ({ text: "", isError: false })),
			sink: { ...recorded.sink, roundStart: () => { starts += 1; }, roundRetry: info => retries.push(info) },
			token: none,
		}), /terminated/);
		assert.strictEqual(fake.requests.length, 1);
		assert.strictEqual(starts, 1);
		assert.deepStrictEqual(retries, []);
	});

	test("classifies transient network errors and keeps limits and auth out", () => {
		assert.strictEqual(isTransientNetworkError(new TypeError("terminated")), true);
		assert.strictEqual(isTransientNetworkError(new TypeError("fetch failed", {
			cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }),
		})), true);
		assert.strictEqual(isTransientNetworkError(new Error("socket hang up")), true);
		assert.strictEqual(isTransientNetworkError(new Error("503 Service Unavailable")), true);
		assert.strictEqual(isTransientNetworkError(new Error("other side closed (UND_ERR_SOCKET)")), true);
		assert.strictEqual(isTransientNetworkError(new Error("overloaded")), true);
		for (const error of [
			new Error("402 Payment Required"),
			new Error("DeepSeek compaction request failed (401 Unauthorized)"),
			new Error("403 Forbidden"),
			new Error("rate limit exceeded"),
			new Error("Insufficient Balance"),
			new Error("This model's maximum context length is 128000 tokens"),
			new Error("Request too long"),
			new Error("terminated: quota exceeded"),
			new vscode.CancellationError(),
		]) {
			assert.strictEqual(isTransientNetworkError(error), false, error.message);
		}
	});
});

suite("chat model grouping", () => {
	test("derives provider labels from name suffixes and id prefixes", () => {
		const groups = groupModels([
			{ id: "codex::gpt-5.1-codex", name: "GPT-5.1 Codex (Codex)", maxInputTokens: 400_000 },
			{ id: "claude::opus-5", name: "Opus 5", maxInputTokens: 200_000 },
			{ id: "deepseek::flash", name: "Flash", maxInputTokens: 128_000 },
			{ id: "local::qwen", name: "Qwen", maxInputTokens: 32_000 },
			{ id: "primary::llama", name: "Llama", maxInputTokens: 32_000 },
			{ id: "gemini::pro", name: "Pro", maxInputTokens: 1_000_000 },
			{ id: "standalone", name: "Standalone", maxInputTokens: 8_000 },
		]);
		assert.deepStrictEqual(groups.map(group => group.provider), ["Codex", "Claude", "DeepSeek", "Local", "Gemini", "Other"]);
		assert.deepStrictEqual(groups[0].models, [
			{ id: "codex::gpt-5.1-codex", name: "GPT-5.1 Codex", maxInputTokens: 400_000 },
		]);
		assert.deepStrictEqual(groups[3].models.map(entry => entry.name), ["Llama", "Qwen"]);
	});

	test("orders priority groups first and the rest alphabetically", () => {
		const groups = groupModels([
			{ id: "other::one", name: "One", maxInputTokens: 1 },
			{ id: "zeta::two", name: "Two", maxInputTokens: 1 },
			{ id: "deepseek::three", name: "Three", maxInputTokens: 1 },
			{ id: "claude::four", name: "Four", maxInputTokens: 1 },
			{ id: "codex::five", name: "Five", maxInputTokens: 1 },
			{ id: "cursor::six", name: "Six", maxInputTokens: 1 },
			{ id: "coco::seven", name: "Seven", maxInputTokens: 1 },
			{ id: "local::eight", name: "Eight", maxInputTokens: 1 },
			{ id: "alpha::nine", name: "Nine", maxInputTokens: 1 },
		]);
		assert.deepStrictEqual(groups.map(group => group.provider), [
			"Codex", "Claude", "Coco", "Cursor", "DeepSeek", "Local", "Alpha", "Other", "Zeta",
		]);
	});

	test("sorts models numerically inside a group", () => {
		const groups = groupModels([
			{ id: "codex::ten", name: "Model 10", maxInputTokens: 1 },
			{ id: "codex::two", name: "Model 2", maxInputTokens: 1 },
			{ id: "codex::one", name: "Model 1", maxInputTokens: 1 },
		]);
		assert.deepStrictEqual(groups[0].models.map(entry => entry.name), ["Model 1", "Model 2", "Model 10"]);
	});

	test("keeps full names when derived names collide", () => {
		const groups = groupModels([
			{ id: "codex::a", name: "GPT (Codex)", maxInputTokens: 1 },
			{ id: "codex::b", name: "GPT", maxInputTokens: 1 },
		]);
		assert.strictEqual(groups.length, 1);
		assert.deepStrictEqual(groups[0].models.map(entry => entry.name), ["GPT", "GPT (Codex)"]);
	});
});
