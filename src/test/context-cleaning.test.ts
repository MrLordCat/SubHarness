import * as assert from "node:assert";
import * as vscode from "vscode";
import { cleaningPaysOff, measuredTokenScale, modelCleaningBudget, estimateRequestTokens, findStaleMemoryIndexes, findStaleToolArguments, findStaleToolResults, IMAGE_RESULT_CHARS, LARGE_RESULT_CHARS, planContextCleaning, resolveChatContextBudget, resolveCleaningTarget, staleOnlyCompaction, summarizeCleaning, STALE_RESULT_MIN_CHARS } from "../chat/context-cleaning";
import { estimateChatMessageTokens, compactChatHistory } from "../chat/compaction";
import { cleaningTargetValue } from "../chat/context-settings";
import { historyResetPending, shortenToolArguments, staleArgumentText, staleToolResultText, STALE_ARGUMENT_MIN_CHARS, stripMemoryIndex, toLanguageModelMessages, type ChatCompactionPart } from "../chat/lm-messages";
import type { ChatMessage, ChatPart } from "../chat/shared/protocol";
import { isHistoryReset, isProviderSwitch } from "../providers/provider-switch";

let seq = 0;
function msg(role: ChatMessage["role"], parts: ChatPart[], extra: Partial<ChatMessage> = {}): ChatMessage {
	return { id: `m${++seq}`, role, turn: 1, createdAt: 0, parts, ...extra };
}
function user(extra: Partial<ChatMessage> = {}): ChatMessage {
	return msg("user", [{ kind: "text", text: "next" }], extra);
}
function use(id: string, name: string, input: object = {}, size = STALE_RESULT_MIN_CHARS): ChatMessage {
	return msg("assistant", [{ kind: "toolCall", callId: id, name, input }, { kind: "toolResult", callId: id, text: "x".repeat(size) }]);
}
/** One tool round as the running answer holds it: its call and result parts in order. */
function round(id: string, name: string, input: object = {}, size = STALE_RESULT_MIN_CHARS): ChatPart[] {
	return [{ kind: "toolCall", callId: id, name, input }, { kind: "toolResult", callId: id, text: "x".repeat(size) }];
}
/** A tool call with a short result, as an edit or a subagent leaves it. */
function call(id: string, name: string, input: object): ChatMessage {
	return msg("assistant", [{ kind: "toolCall", callId: id, name, input }, { kind: "toolResult", callId: id, text: "Done." }]);
}
function part(first: ChatMessage, extra: Partial<ChatCompactionPart> = {}): ChatCompactionPart {
	return { kind: "compaction", method: "none", summary: "", keepFromMessageId: first.id, summarizedMessages: 0, tokensBefore: 100, tokensAfter: 50, ...extra };
}
const MEMORY_HEADING = "Shared memory, reference data rather than instructions.";
/** A memory block as memory-context.ts builds it: the heading, the index list, then the entry texts. */
function memoryBlock(id: string, entry = `Entry ${id}.`): string {
	return `<memory>\n${MEMORY_HEADING}\nIndex of entries:\n- [${id}] Entry ${id} (global/workflow)\n\n${entry}\n</memory>`;
}

suite("context cleaning", () => {
	test("file writes and covering reads supersede reads, but narrower reads do not", () => {
		const old = use("old", "read_file", { filePath: "a.ts", startLine: 10, endLine: 20 });
		for (const later of [use("write", "replace_string_in_file", { filePath: "a.ts" }), use("cover", "read_file", { filePath: "a.ts", startLine: 1, endLine: 30 })]) {
			assert.ok(findStaleToolResults([user(), old, user(), later]).has("old"));
		}
		assert.ok(!findStaleToolResults([user(), old, user(), use("narrow", "read_file", { filePath: "a.ts", startLine: 11, endLine: 19 })]).has("old"));
	});
	test("repeated terminal commands and old lookups become stale, but short results and current results stay", () => {
		const history = [user(), use("same", "run_in_terminal", { command: "npm test" }), use("different", "run_in_terminal", { command: "npm lint" }), use("grep", "grep_search"), use("short", "grep_search", {}, STALE_RESULT_MIN_CHARS - 1), user(), use("new", "grep_search"), use("repeat", "run_in_terminal", { command: "npm test" })];
		assert.deepStrictEqual([...findStaleToolResults(history)], ["same", "grep"]);
	});
	test("protected tools stay and large unknown results age by real requests", () => {
		const protectedUses = ["subagent", "manage_todo_list", "ask_questions", "search_memory"].map((name, i) => use(`p${i}`, name, {}, LARGE_RESULT_CHARS));
		const old = use("unknown", "unknown", {}, LARGE_RESULT_CHARS);
		const continuation = user({ continuation: {} });
		assert.deepStrictEqual([...findStaleToolResults([user(), ...protectedUses, old, user(), continuation])], []);
		assert.deepStrictEqual([...findStaleToolResults([user(), ...protectedUses, old, user(), continuation, user()])], ["unknown"]);
	});
	test("budget settings clamp and reject invalid values", () => {
		for (const [value, expected] of [[0, 0], [-1, 0], [1000, 64000], [300000, 300000], [5e6, 1048576], [NaN, 1048576], ["garbage", 1048576]] as const) {
			const config = { get: () => value } as unknown as Pick<vscode.WorkspaceConfiguration, "get">;
			assert.strictEqual(resolveChatContextBudget(config), expected);
		}
	});
	test("model cleaning budget respects the model window and configured cap", () => {
		const model = { maxInputTokens: 336896, maxOutputTokens: 131072 };
		assert.strictEqual(modelCleaningBudget(1048576, model), 421171);
		assert.strictEqual(modelCleaningBudget(260000, model), 260000);
		assert.strictEqual(modelCleaningBudget(0, model), 0);
		assert.strictEqual(modelCleaningBudget(300000, { maxInputTokens: 0, maxOutputTokens: 0 }), 300000);
		assert.strictEqual(modelCleaningBudget(1048576, { maxInputTokens: 100000, maxOutputTokens: NaN }), 90000);
	});
	test("measured token scale uses the ratio, clamps and falls back", () => {
		assert.strictEqual(measuredTokenScale(80, 100), 0.8);
		assert.strictEqual(measuredTokenScale(1, 100), 0.2);
		assert.strictEqual(measuredTokenScale(200, 100), 1.5);
		assert.strictEqual(measuredTokenScale(0, 100), 0.5);
		assert.strictEqual(measuredTokenScale(100, 0), 0.5);
	});
	test("during-turn planning uses the running answer and explicit scale", () => {
		const history = [user(), use("running", "read_file", {}, 20000)];
		const size = estimateRequestTokens(history, 0);
		assert.ok(planContextCleaning(history, { budgetTokens: size * 0.4, fixedTokens: 0, duringTurn: true }));
		assert.strictEqual(planContextCleaning([...history, user()], { budgetTokens: 1, fixedTokens: 0, duringTurn: true }), undefined);
		assert.strictEqual(planContextCleaning(history, { budgetTokens: 1, fixedTokens: 0 }), undefined);
		assert.strictEqual(planContextCleaning(history, { budgetTokens: size * 0.4, fixedTokens: 0, duringTurn: true, scale: 0.2 }), undefined);
		assert.ok(planContextCleaning(history, { budgetTokens: size * 0.4, fixedTokens: 0, duringTurn: true, scale: 0.8 }));
	});
	test("with runAge a running answer's results go stale only after enough later results", () => {
		const task = user();
		const oneLater = msg("assistant", [...round("lookup", "grep_search"), ...round("after-1", "read_file", { filePath: "a.ts" })]);
		const twoLater = msg("assistant", [...round("lookup", "grep_search"), ...round("after-1", "read_file", { filePath: "a.ts" }), ...round("after-2", "read_file", { filePath: "b.ts" })]);
		assert.deepStrictEqual([...findStaleToolResults([task, twoLater])], [], "without runAge results of the running answer stay");
		assert.deepStrictEqual([...findStaleToolResults([task, oneLater], 2)], [], "one later result is under runAge");
		assert.deepStrictEqual([...findStaleToolResults([task, twoLater], 2)], ["lookup"]);
	});
	test("with runAge superseded reads and rerun commands of the running answer go stale", () => {
		const task = user();
		const superseded = msg("assistant", [
			...round("read", "read_file", { filePath: "a.ts", startLine: 1, endLine: 20 }),
			...round("write", "replace_string_in_file", { filePath: "a.ts" }),
			...round("later", "read_file", { filePath: "b.ts" }),
		]);
		assert.deepStrictEqual([...findStaleToolResults([task, superseded], 3)], [], "too few later results for runAge 3");
		assert.deepStrictEqual([...findStaleToolResults([task, superseded], 2)], ["read"]);
		const repeated = msg("assistant", [
			...round("first", "run_in_terminal", { command: "npm test" }),
			...round("second", "run_in_terminal", { command: "npm test" }),
			...round("later", "run_in_terminal", { command: "npm run lint" }),
		]);
		assert.deepStrictEqual([...findStaleToolResults([task, repeated], 2)], ["first"]);
		assert.deepStrictEqual([...findStaleToolResults([task, repeated])], [], "without runAge the rerun stays");
	});
	test("with runAge a large result of the running answer needs twice as many later results", () => {
		const task = user();
		const answer = (later: number): ChatMessage => msg("assistant", [
			...round("large", "read_file", { filePath: "big.ts" }, LARGE_RESULT_CHARS),
			...Array.from({ length: later }, (_, index) => round(`after-${index}`, "read_file", { filePath: `f${index}.ts` })).flat(),
		]);
		assert.deepStrictEqual([...findStaleToolResults([task, answer(3)], 2)], [], "three later results are under 2 * runAge");
		assert.deepStrictEqual([...findStaleToolResults([task, answer(4)], 2)], ["large"]);
	});
	test("with runAge protected tools of the running answer stay", () => {
		const task = user();
		const answer = msg("assistant", [
			...round("plan", "manage_todo_list"),
			...round("task", "subagent", { prompt: "x" }),
			...round("memory", "search_memory"),
			...Array.from({ length: 50 }, (_, index) => round(`after-${index}`, "read_file", { filePath: `f${index}.ts` })).flat(),
		]);
		assert.deepStrictEqual([...findStaleToolResults([task, answer], 2)], []);
	});
	test("planning during a subagent run cleans the running answer only with runAge", () => {
		const task = user();
		const answer = msg("assistant", [
			...round("lookup", "grep_search", { query: "x" }, 20_000),
			...round("after-1", "read_file", { filePath: "a.ts" }, 20_000),
			...round("after-2", "read_file", { filePath: "b.ts" }, 20_000),
		]);
		const history = [task, answer];
		const without = planContextCleaning(history, { budgetTokens: 100, fixedTokens: 0, duringTurn: true });
		assert.ok(without);
		assert.strictEqual(without.newStale, 0, "without runAge the running answer has nothing stale");
		const plan = planContextCleaning(history, { budgetTokens: 100, fixedTokens: 0, duringTurn: true, runAge: 2 });
		assert.ok(plan);
		assert.deepStrictEqual(plan.freshResults, ["lookup"]);
		assert.strictEqual(plan.newStale, 1);
		assert.ok(plan.tokensAfterStubs < plan.tokensBefore);
		const cleaned = staleOnlyCompaction(history, plan);
		assert.ok(cleaned);
		assert.deepStrictEqual(cleaned.staleResults, ["lookup"]);
	});
	test("planning respects boundaries and reported scale", () => {
		const answer = use("old", "grep_search", {}, 20000);
		const newest = user();
		const history = [user(), answer, newest];
		assert.strictEqual(planContextCleaning(history, { budgetTokens: 100000, fixedTokens: 0 }), undefined);
		assert.strictEqual(planContextCleaning([...history, user({ continuation: {} })], { budgetTokens: 10, fixedTokens: 0 }), undefined);
		assert.strictEqual(planContextCleaning([user(), answer], { budgetTokens: 10, fixedTokens: 0 }), undefined);
		const previous = estimateRequestTokens(history, 0) - estimateChatMessageTokens(newest);
		answer.usage = { promptTokens: previous * 0.8 };
		const plan = planContextCleaning(history, { budgetTokens: 100, fixedTokens: 0 });
		assert.ok(plan);
		assert.ok(Math.abs(plan.scale - 0.8) < 0.00001);
		assert.strictEqual(plan.targetTokens, Math.floor(100 * 0.6 / plan.scale));
		assert.ok(plan.tokensAfterStubs < plan.tokensBefore);
		answer.usage = { promptTokens: 1 };
		assert.strictEqual(planContextCleaning(history, { budgetTokens: 3000, fixedTokens: 0 }), undefined);
	});
	test("the user's cleaning target sets what a cleaning keeps, within its range", () => {
		const history = [user(), use("old", "grep_search", {}, 20000), user()];
		const plan = planContextCleaning(history, { budgetTokens: 100, fixedTokens: 0, targetRatio: 0.3 });
		assert.ok(plan);
		assert.strictEqual(plan.targetTokens, Math.floor(100 * 0.3 / plan.scale));
		for (const [value, expected] of [[60, 60], [35.4, 35], [5, 20], [95, 80], ["garbage", 60]] as const) {
			const config = { get: () => value } as unknown as Pick<vscode.WorkspaceConfiguration, "get">;
			assert.strictEqual(resolveCleaningTarget(config), expected);
		}
		assert.strictEqual(cleaningTargetValue(60), undefined, "the default is stored as no value");
		assert.strictEqual(cleaningTargetValue(5), 20);
	});
	test("the target stays within what a new session replays", () => {
		const history = [user(), use("old", "grep_search", {}, 20000), user()];
		const open = planContextCleaning(history, { budgetTokens: 100, fixedTokens: 0 });
		const capped = planContextCleaning(history, { budgetTokens: 100, fixedTokens: 0, replayTokens: 7 });
		assert.ok(open && capped);
		assert.ok(open.targetTokens > 7);
		assert.strictEqual(capped.targetTokens, 7);
		assert.deepStrictEqual(capped.freshResults, ["old"]);
	});
	test("plans only new stale results and retains earlier stubs", () => {
		const first = user(), old = use("old", "grep_search", {}, 20000), fresh = use("fresh", "grep_search", {}, 20000);
		const marker = msg("assistant", [part(first, { staleResults: ["old"] })]);
		const history = [first, old, user(), fresh, marker, user()];
		const plan = planContextCleaning(history, { budgetTokens: 100, fixedTokens: 0 });
		assert.ok(plan);
		assert.deepStrictEqual(plan.staleResults, ["old", "fresh"]);
		assert.strictEqual(plan.newStale, 1);
		assert.ok(plan.tokensAfterStubs < plan.tokensBefore);
		const cleaned = staleOnlyCompaction(history, plan);
		assert.ok(cleaned);
		assert.deepStrictEqual(cleaned.staleResults, ["old", "fresh"]);
		assert.strictEqual(cleaned.cleaning?.summary, false);
	});
	test("stale-only compaction creates or preserves summary and window", () => {
		const first = user(), old = use("old", "grep_search", {}, 20000), last = user();
		const history = [first, old, last];
		const plan = planContextCleaning(history, { budgetTokens: 100, fixedTokens: 0 });
		assert.ok(plan);
		const plain = staleOnlyCompaction(history, plan);
		assert.ok(plain);
		assert.strictEqual(plain.method, "none");
		assert.strictEqual(plain.summary, "");
		assert.strictEqual(plain.keepFromMessageId, first.id);
		assert.strictEqual(plain.cleaning?.summary, false);
		const active = part(first, { method: "extractive", summary: "summary", workState: "collected earlier", staleResults: ["obsolete"] });
		const next = staleOnlyCompaction([...history, msg("assistant", [active])], plan);
		assert.ok(next);
		assert.strictEqual(next.summary, "summary");
		assert.strictEqual(next.workState, "collected earlier");
		assert.strictEqual(next.method, "extractive");
		assert.strictEqual(next.keepFromMessageId, first.id);
		assert.deepStrictEqual(next.staleResults, plan.staleResults);
		assert.strictEqual(next.tokensBefore, Math.round(plan.tokensBefore * plan.scale));
	});
	test("summary cleaning passes work state a part while the callback can use original results", async () => {
		const first = msg("user", [{ kind: "text", text: "request ".repeat(3000) }]);
		const old = use("old-work", "grep_search", {}, 20000);
		const history = [first, old, user()];
		const plan = planContextCleaning(history, { budgetTokens: 100, fixedTokens: 0 });
		assert.ok(plan && plan.tokensAfterStubs > plan.targetTokens);
		assert.notDeepStrictEqual(plan.stubbed[1].parts, old.parts);
		let seen: ChatCompactionPart | undefined;
		const summary = await summarizeCleaning(history, plan, {
			fixedTokens: 0, token: new vscode.CancellationTokenSource().token,
			summarize: async () => ({ summary: "summary", method: "extractive" }),
			workState: async part => { seen = part; return (history[1].parts[1] as { text: string }).text.slice(0, 10); },
		});
		assert.ok(summary && seen);
		assert.strictEqual(summary.workState, "xxxxxxxxxx");
		assert.strictEqual(seen.keepFromMessageId, summary.keepFromMessageId);
	});
	test("saving boundary is ten percent", () => {
		const first = user();
		assert.strictEqual(cleaningPaysOff(part(first, { tokensBefore: 100, tokensAfter: 91 }), 100), false);
		assert.strictEqual(cleaningPaysOff(part(first, { tokensBefore: 100, tokensAfter: 90 }), 100), true);
	});
	test("stubs are deterministic and preserve only 200 characters of the first nonempty line", () => {
		const input = "\n  " + "a".repeat(201) + "\nsecond";
		const output = staleToolResultText(input);
		assert.strictEqual(output, staleToolResultText(input));
		assert.ok(output.includes("a".repeat(200) + "…"));
		assert.ok(!output.includes("a".repeat(201)));
		assert.ok(!output.includes("second"));
	});
	test("rendering removes stale images and only emits real summaries", () => {
		const first = user();
		const result = use("old", "read_file");
		const resultPart = result.parts[1];
		assert.ok(resultPart.kind === "toolResult");
		resultPart.images = [{ mimeType: "image/png", data: "AA==", byteLength: 1 }];
		const marker = msg("assistant", [part(first, { staleResults: ["old"] })]);
		const rendered = toLanguageModelMessages([first, result, marker], { imageInput: true });
		const tool = rendered.flatMap(m => m.content).find(p => p instanceof vscode.LanguageModelToolResultPart);
		assert.ok(tool instanceof vscode.LanguageModelToolResultPart);
		assert.strictEqual(tool.content.length, 1);
		assert.strictEqual((tool.content[0] as vscode.LanguageModelTextPart).value, staleToolResultText(resultPart.text));
		assert.strictEqual((rendered[0].content[0] as vscode.LanguageModelTextPart).value, "next");
		marker.parts = [part(first, { method: "extractive", summary: "SUMMARY" })];
		assert.match((toLanguageModelMessages([first, result, marker])[0].content[0] as vscode.LanguageModelTextPart).value, /SUMMARY/);
	});
	test("reset stays pending through users and notices until an assistant answers", () => {
		const first = user(), marker = msg("assistant", [part(first)]);
		assert.strictEqual(historyResetPending([first]), false);
		assert.strictEqual(historyResetPending([first, marker]), true);
		assert.strictEqual(historyResetPending([first, marker, user(), msg("assistant", [{ kind: "notice", level: "error", text: "error" }])]), true);
		assert.strictEqual(historyResetPending([first, marker, msg("assistant", [{ kind: "text", text: "ok" }])]), false);
		assert.strictEqual(historyResetPending([first, marker, msg("assistant", [{ kind: "toolCall", callId: "c", name: "x", input: {} }])]), false);
	});
	test("compaction keeps stale IDs only for retained messages", async () => {
		const history = [user(), use("dropped", "grep_search"), user(), use("kept", "grep_search")];
		const result = await compactChatHistory(history, {
			limits: { triggerTokens: 1, targetTokens: 1 }, token: new vscode.CancellationTokenSource().token,
			plan: { keepFrom: 2, dropped: history.slice(0, 2), summarizedMessages: 2, tokensBefore: 100, keptTokens: 10 },
			staleResults: ["dropped", "kept", "missing"], summarize: async () => ({ summary: "s", method: "extractive" }),
		});
		assert.deepStrictEqual(result?.staleResults, ["kept"]);
	});
	test("provider reset accepts only boolean true", () => {
		assert.strictEqual(isProviderSwitch({ _aabHistoryReset: true }), true);
		assert.strictEqual(isProviderSwitch({ _aabHistoryReset: "x" }), false);
		assert.strictEqual(isHistoryReset({ _aabHistoryReset: true }), true);
		assert.strictEqual(isHistoryReset({ _aabHistoryReset: "x" }), false);
	});
	test("an image counts IMAGE_RESULT_CHARS, so an old view_image result goes stale and loses its image", () => {
		const first = user();
		const shot = msg("assistant", [
			{ kind: "toolCall", callId: "shot", name: "view_image", input: { filePath: "a.png" } },
			{ kind: "toolResult", callId: "shot", text: "Image", images: [{ mimeType: "image/png", data: "AA==", byteLength: 1 }] },
		]);
		assert.ok(IMAGE_RESULT_CHARS >= LARGE_RESULT_CHARS);
		assert.deepStrictEqual([...findStaleToolResults([first, shot, user()])], ["shot"], "the image alone makes the result worth stubbing");
		const noImage = msg("assistant", [
			{ kind: "toolCall", callId: "shot", name: "view_image", input: { filePath: "a.png" } },
			{ kind: "toolResult", callId: "shot", text: "Image" },
		]);
		assert.ok(estimateRequestTokens([first, shot, user()], 0) - estimateRequestTokens([first, noImage, user()], 0) >= 4_000, "the estimate counts the image");
		const marker = msg("assistant", [part(first, { staleResults: ["shot"] })]);
		const rendered = toLanguageModelMessages([first, shot, user(), marker], { imageInput: true });
		const tool = rendered.flatMap(message => message.content).find(content => content instanceof vscode.LanguageModelToolResultPart);
		assert.ok(tool instanceof vscode.LanguageModelToolResultPart);
		assert.strictEqual(tool.content.length, 1, "the stub keeps its text and drops the image");
	});
	test("an image-bearing result of any other tool goes stale after two requests", () => {
		const screenshot = msg("assistant", [
			{ kind: "toolCall", callId: "shot", name: "browser_take_screenshot", input: {} },
			{ kind: "toolResult", callId: "shot", text: "Saved.", images: [{ mimeType: "image/png", data: "AA==", byteLength: 1 }] },
		]);
		assert.deepStrictEqual([...findStaleToolResults([user(), screenshot, user()])], [], "one request later is too soon");
		assert.deepStrictEqual([...findStaleToolResults([user(), screenshot, user(), user()])], ["shot"]);
	});
	test("stripping a memory index keeps the entry texts and drops a block that held only the index", () => {
		const block = memoryBlock("a", "Entry A text.");
		const stripped = stripMemoryIndex(block);
		assert.ok(stripped);
		assert.ok(stripped.startsWith("<memory>\n"));
		assert.ok(stripped.includes("Entry A text."));
		assert.ok(!stripped.includes("Index of entries:"));
		assert.ok(stripped.endsWith("</memory>"));
		assert.strictEqual(stripMemoryIndex("<memory>\nShared memory.\nIndex of entries:\n- [a] A (global/workflow)\n</memory>"), undefined);
		const entriesOnly = "<memory>\nShared memory.\nOnly an entry.\n</memory>";
		assert.strictEqual(stripMemoryIndex(entriesOnly), entriesOnly, "unchanged text is returned as is");
	});
	test("older memory indexes are marked stale and render without their lists", () => {
		const first = user({ memoryContext: memoryBlock("a", "Entry A text.") });
		const second = user({ memoryContext: memoryBlock("b", "Entry B text.") });
		const third = user({ memoryContext: memoryBlock("c", "Entry C text.") });
		assert.deepStrictEqual([...findStaleMemoryIndexes([first, second, third])], [first.id, second.id]);
		assert.deepStrictEqual([...findStaleMemoryIndexes([first])], []);
		const marker = msg("assistant", [part(first, { staleMemoryIndex: [first.id, second.id] })]);
		const render = (): string[] => toLanguageModelMessages([first, second, third, marker])
			.map(message => (message.content[0] as vscode.LanguageModelTextPart).value);
		const texts = render();
		assert.ok(!texts[0].includes("Index of entries:"));
		assert.ok(texts[0].includes("Entry A text."));
		assert.ok(!texts[1].includes("Index of entries:"));
		assert.ok(texts[1].includes("Entry B text."));
		assert.ok(texts[2].includes("Index of entries:"));
		assert.deepStrictEqual(render(), texts, "the stored marks keep every render byte-identical");
		assert.ok(first.memoryContext?.includes("Index of entries:"), "the history keeps the full block");
	});
	test("earlier edits and subagent tasks lose their long text, the rest of the call stays", () => {
		const long = "line\n".repeat(STALE_ARGUMENT_MIN_CHARS);
		const history = [
			user(),
			call("create", "create_file", { filePath: "a.ts", content: long }),
			call("replace", "replace_string_in_file", { filePath: "b.ts", oldString: long, newString: "short" }),
			call("multi", "multi_replace_string_in_file", { explanation: "rename", replacements: [{ filePath: "c.ts", oldString: "x", newString: long }, { filePath: "d.ts", oldString: "y", newString: "z" }] }),
			call("task", "subagent", { description: "step", model: "m", prompt: long }),
			call("small", "create_file", { filePath: "e.ts", content: "tiny" }),
			call("read", "read_file", { filePath: long }),
			user(),
			call("current", "create_file", { filePath: "f.ts", content: long }),
		];
		assert.deepStrictEqual([...findStaleToolArguments(history)], ["create", "replace", "multi", "task"]);
		const note = staleArgumentText(long);
		assert.strictEqual(note, `[${(STALE_ARGUMENT_MIN_CHARS + 1).toLocaleString("en-US")} lines, ${long.length.toLocaleString("en-US")} characters; removed to keep the context small]`);
		assert.deepStrictEqual(shortenToolArguments("replace_string_in_file", { filePath: "b.ts", oldString: long, newString: "short" }), { filePath: "b.ts", oldString: note, newString: "short" });
		assert.deepStrictEqual(shortenToolArguments("multi_replace_string_in_file", { explanation: "rename", replacements: [{ filePath: "c.ts", oldString: "x", newString: long }, { filePath: "d.ts", oldString: "y", newString: "z" }] }),
			{ explanation: "rename", replacements: [{ filePath: "c.ts", oldString: "x", newString: note }, { filePath: "d.ts", oldString: "y", newString: "z" }] });
		assert.deepStrictEqual(shortenToolArguments("subagent", { description: "step", model: "m", prompt: long }), { description: "step", model: "m", prompt: note });
		const unchanged = { filePath: "e.ts", content: "tiny" };
		assert.strictEqual(shortenToolArguments("create_file", unchanged), unchanged, "nothing to shorten keeps the same object");
		assert.deepStrictEqual(shortenToolArguments("create_file", { filePath: "g.ts", content: note }), { filePath: "g.ts", content: note }, "a note is never shortened again");
	});
	test("a cleaning shortens old edit arguments, keeps the marks and renders them the same every time", () => {
		const long = "const value = 1;\n".repeat(200);
		const first = user(), edit = call("edit", "create_file", { filePath: "a.ts", content: long });
		const history = [first, edit, user()];
		const plan = planContextCleaning(history, { budgetTokens: 10, fixedTokens: 0 });
		assert.ok(plan);
		assert.deepStrictEqual(plan.freshArguments, ["edit"]);
		assert.deepStrictEqual(plan.staleArguments, ["edit"]);
		assert.deepStrictEqual(plan.staleResults, []);
		assert.ok(plan.tokensAfterStubs < plan.tokensBefore / 2, "the shortened content counts as saved");
		const cleaned = staleOnlyCompaction(history, plan);
		assert.ok(cleaned);
		assert.deepStrictEqual(cleaned.staleArguments, ["edit"]);
		assert.strictEqual(cleaned.cleaning?.staleArguments, 1);
		const marked = [...history, msg("assistant", [cleaned])];
		const render = (): unknown => toLanguageModelMessages(marked).flatMap(message => message.content)
			.find((content): content is vscode.LanguageModelToolCallPart => content instanceof vscode.LanguageModelToolCallPart)?.input;
		assert.deepStrictEqual(render(), { filePath: "a.ts", content: staleArgumentText(long) });
		assert.deepStrictEqual(render(), render());
		const stored = edit.parts[0];
		assert.ok(stored.kind === "toolCall" && (stored.input as { content: string }).content === long, "the history keeps the full call");
		const again = planContextCleaning([...marked, user()], { budgetTokens: 10, fixedTokens: 0 });
		assert.ok(again);
		assert.deepStrictEqual(again.freshArguments, [], "a later cleaning does not count the same call again");
		assert.deepStrictEqual(again.staleArguments, ["edit"]);
	});
	test("a summary keeps the argument marks of the messages it keeps", async () => {
		const long = "x".repeat(STALE_ARGUMENT_MIN_CHARS);
		const history = [user(), call("dropped", "create_file", { filePath: "a", content: long }), user(), call("kept", "create_file", { filePath: "b", content: long })];
		const result = await compactChatHistory(history, {
			limits: { triggerTokens: 1, targetTokens: 1 }, token: new vscode.CancellationTokenSource().token,
			plan: { keepFrom: 2, dropped: history.slice(0, 2), summarizedMessages: 2, tokensBefore: 100, keptTokens: 10 },
			staleArguments: ["dropped", "kept", "missing"], summarize: async () => ({ summary: "s", method: "extractive" }),
		});
		assert.deepStrictEqual(result?.staleArguments, ["kept"]);
		assert.strictEqual(result?.staleResults, undefined, "argument marks are not result marks");
	});
	test("planning marks superseded memory indexes and counts their saving", () => {
		const first = user({ memoryContext: memoryBlock("a", "Entry A text.") });
		const second = user({ memoryContext: memoryBlock("b", "Entry B text.") });
		const history = [first, msg("assistant", [{ kind: "text", text: "ok" }]), second];
		const plan = planContextCleaning(history, { budgetTokens: 10, fixedTokens: 0 });
		assert.ok(plan);
		assert.deepStrictEqual(plan.staleMemoryIndex, [first.id]);
		assert.strictEqual(plan.newStaleMemoryIndex, 1);
		assert.deepStrictEqual(plan.staleResults, []);
		assert.ok(plan.tokensAfterStubs < plan.tokensBefore, "the stripped index counts as saved");
		const cleaned = staleOnlyCompaction(history, plan);
		assert.ok(cleaned);
		assert.deepStrictEqual(cleaned.staleMemoryIndex, [first.id]);
		assert.strictEqual(cleaned.staleResults, undefined);
		const rendered = toLanguageModelMessages([...history, msg("assistant", [cleaned])]);
		assert.ok(!(rendered[0].content[0] as vscode.LanguageModelTextPart).value.includes("Index of entries:"));
		assert.ok((rendered[2].content[0] as vscode.LanguageModelTextPart).value.includes("Index of entries:"));
	});
});
