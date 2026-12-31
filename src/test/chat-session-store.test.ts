import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ChatSessionStore, DEFAULT_CHAT_TITLE, type StoredSubagent } from "../chat/session-store";
import type { ChatAttachment, ChatMessage, ChatPart } from "../chat/shared/protocol";

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function chatMessage(id: string, role: ChatMessage["role"], parts: ChatPart[], extra: Partial<ChatMessage> = {}): ChatMessage {
	return { id, role, turn: 1, createdAt: 1, parts, ...extra };
}

function textMessage(id: string, role: ChatMessage["role"], text: string): ChatMessage {
	return chatMessage(id, role, [{ kind: "text", text }]);
}

async function exists(file: string): Promise<boolean> {
	return fs.access(file).then(() => true, () => false);
}

suite("Chat session store", () => {
	let root = "";
	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "chat-store-"));
	});
	teardown(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	test("stores open subagents without image bytes and removes their sidecar", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		const file = path.join(root, `${session.id}.subagents.json`);
		const agent = { id: "a", description: "check", modelId: "m", modelName: "Model", createdAt: 1, updatedAt: 2, task: "task", report: "report", history: [chatMessage("answer", "assistant", [{ kind: "toolResult", callId: "c", text: "image", images: [{ mimeType: "image/png", byteLength: 8, data: "abc", name: "a.png" }] }])] };
		await store.saveSubagents(session.id, [agent]);
		const loaded = await store.loadSubagents(session.id);
		const part = loaded[0].history[0].parts[0];
		assert.strictEqual(part.kind === "toolResult" ? part.images?.[0].data : "wrong", undefined);
		const content = JSON.parse(await fs.readFile(file, "utf8"));
		content.subagents.push({ id: 7 });
		await fs.writeFile(file, JSON.stringify(content), "utf8");
		assert.strictEqual((await store.loadSubagents(session.id)).length, 1);
		await fs.writeFile(file, "{", "utf8");
		assert.deepStrictEqual(await store.loadSubagents(session.id), []);
		await store.saveSubagents(session.id, []);
		assert.strictEqual(await exists(file), false);
		await store.saveSubagents(session.id, [agent]);
		await store.delete(session.id);
		assert.strictEqual(await exists(file), false);
	});

	test("kept subagents: old sidecar loads and the new fields round-trip", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		const file = path.join(root, `${session.id}.subagents.json`);
		const old: StoredSubagent = { id: "sa-old", description: "check", modelId: "m", modelName: "Model", createdAt: 1, updatedAt: 2, task: "task", report: "report", history: [textMessage("u1", "user", "task")] };
		await fs.writeFile(file, JSON.stringify({ version: 1, subagents: [old] }), "utf8");
		assert.deepStrictEqual(await store.loadSubagents(session.id), [old]);

		const stopped: StoredSubagent = {
			id: "sa-kept", description: "kept", modelId: "m", modelName: "Model", createdAt: 3, updatedAt: 4, task: "task",
			report: "Stopped by the user.", state: "stopped", autoKept: true, idleTurns: 2, lastActivity: "grep_search pattern",
			history: [textMessage("u1", "user", "task"), textMessage("a1", "assistant", "answer")],
		};
		const failed: StoredSubagent = {
			id: "sa-failed", description: "failed", modelId: "m", modelName: "Model", createdAt: 5, updatedAt: 6, task: "task",
			report: "boom", state: "failed", autoKept: true, idleTurns: 0, history: [textMessage("u1", "user", "task"), textMessage("a1", "assistant", "answer")],
		};
		await store.saveSubagents(session.id, [stopped, failed]);
		assert.deepStrictEqual(await store.loadSubagents(session.id), [stopped, failed]);

		const invalid = {
			version: 1,
			subagents: [
				{ ...old, id: "bad-state", state: "paused" },
				{ ...old, id: "bad-auto", autoKept: "yes" },
				{ ...old, id: "bad-turns", idleTurns: "2" },
				{ ...old, id: "bad-activity", lastActivity: "x".repeat(201) },
			],
		};
		await fs.writeFile(file, JSON.stringify(invalid), "utf8");
		assert.deepStrictEqual(await store.loadSubagents(session.id), []);
	});

	test("trims old requests on load and preserves streamed data and interruption", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		for (let i = 1; i <= 7; i++) {
			await store.appendMessage(session.id, textMessage(`u${i}`, "user", `request ${i}`));
			if (i === 3) {
				await store.appendMessage(session.id, chatMessage("continuation", "user", [], { continuation: {} }));
			}
			await store.appendMessage(session.id, textMessage(`a${i}`, "assistant", `answer ${i}`));
			if (i < 7) {
				await store.endMessage(session.id, `a${i}`);
			}
		}
		await store.appendPart(session.id, "a7", { kind: "text", text: " extra" });
		await store.setUsage(session.id, "a7", { totalTokens: 7 });
		await store.updateMeta(session.id, { title: "Custom", customTitle: true });
		const before = await store.get(session.id);
		const loaded = await store.loadSession(session.id, { maxRequests: 5 });
		assert.strictEqual(loaded.messages[0].id, "u3");
		assert.strictEqual(loaded.messages[1].id, "continuation");
		assert.strictEqual(loaded.interruptedMessageId, "a7");
		assert.deepStrictEqual(loaded.messages.at(-1)?.usage, { totalTokens: 7 });
		assert.strictEqual(loaded.messages.at(-1)?.parts.length, 2);
		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual(await reopened.loadSession(session.id), loaded);
		const meta = await reopened.get(session.id);
		assert.strictEqual(meta?.messageCount, loaded.messages.length);
		assert.strictEqual(meta?.title, before?.title);
		assert.strictEqual(meta?.customTitle, before?.customTitle);
		const content = await fs.readFile(store.logPath(session.id), "utf8");
		await reopened.loadSession(session.id, { maxRequests: 5 });
		assert.strictEqual(await fs.readFile(store.logPath(session.id), "utf8"), content);
	});

	test("a trimmed log without kept end markers still reports the interrupted answer", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("u1", "user", "request 1"));
		await store.appendMessage(session.id, textMessage("a1", "assistant", "answer 1"));
		await store.endMessage(session.id, "a1");
		await store.appendMessage(session.id, textMessage("u2", "user", "request 2"));
		await store.appendMessage(session.id, textMessage("a2", "assistant", "half an answer"));
		const trimmed = await store.loadSession(session.id, { maxRequests: 1 });
		assert.deepStrictEqual(trimmed.messages.map(message => message.id), ["u2", "a2"]);
		assert.strictEqual(trimmed.interruptedMessageId, "a2");
		const reopened = await new ChatSessionStore(root).loadSession(session.id);
		assert.strictEqual(reopened.interruptedMessageId, "a2");
	});

	test("creates sessions and lists them newest first", async () => {
		const store = new ChatSessionStore(root);
		const first = await store.create("model-a");
		assert.strictEqual(first.title, DEFAULT_CHAT_TITLE);
		assert.strictEqual(first.messageCount, 0);
		assert.strictEqual(first.modelId, "model-a");
		await delay(5);
		const second = await store.create("model-b");

		const listed = await store.list();
		assert.deepStrictEqual(listed.map(meta => meta.id), [second.id, first.id]);
		assert.deepStrictEqual(await store.get(first.id), first);
		assert.deepStrictEqual(await store.get(second.id), second);
		assert.strictEqual(await store.get("missing"), undefined);
	});

	test("updates the title and model of an existing session", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create("model-a");
		const updated = await store.updateMeta(session.id, { title: "Renamed", modelId: "model-b" });
		assert.strictEqual(updated?.title, "Renamed");
		assert.strictEqual(updated?.modelId, "model-b");
		assert.deepStrictEqual(await store.get(session.id), updated);
		assert.strictEqual(await store.updateMeta("missing", { title: "x" }), undefined);
	});

	test("persists and clears autoContinue, dropping invalid values on load", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		const autoContinue = { messageId: "answer", at: 12345, enabled: true, attempts: 2 };
		await store.updateMeta(session.id, { autoContinue });
		assert.strictEqual((await store.get(session.id))?.updatedAt, session.updatedAt);
		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual((await reopened.get(session.id))?.autoContinue, autoContinue);
		assert.deepStrictEqual((await reopened.list())[0].autoContinue, autoContinue);
		await reopened.updateMeta(session.id, { autoContinue: null });
		assert.strictEqual((await new ChatSessionStore(root).get(session.id))?.autoContinue, undefined);

		const indexPath = path.join(root, "index.json");
		const index = JSON.parse(await fs.readFile(indexPath, "utf8"));
		index.sessions[0].autoContinue = { ...autoContinue, attempts: -1 };
		await fs.writeFile(indexPath, JSON.stringify(index), "utf8");
		assert.strictEqual((await new ChatSessionStore(root).get(session.id))?.autoContinue, undefined);
	});

	test("persists messages, streamed parts and usage across store instances", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create("model-a");
		const user = textMessage("m1", "user", "Hello there");
		await store.appendMessage(session.id, user);
		await store.appendPart(session.id, "m1", { kind: "thinking", text: "working" });
		await store.setUsage(
			session.id,
			"m1",
			{ promptTokens: 3, completionTokens: 4, totalTokens: 7 },
			{ requests: 2, promptTokens: 6, cachedTokens: 2, completionTokens: 8, cacheReported: 1 },
		);
		await store.flush();

		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual(await reopened.load(session.id), [{
			...user,
			parts: [{ kind: "text", text: "Hello there" }, { kind: "thinking", text: "working" }],
			usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
			usageTotals: { requests: 2, promptTokens: 6, cachedTokens: 2, completionTokens: 8, cacheReported: 1 },
		}]);
		const meta = await reopened.get(session.id);
		assert.strictEqual(meta?.title, "Hello there");
		assert.strictEqual(meta?.messageCount, 1);
		assert.strictEqual(meta?.modelId, "model-a");
	});

	test("persists the cache denominator and the newest prompt-cache counters", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		const user = textMessage("m1", "user", "Cache");
		const assistant = textMessage("m2", "assistant", "Cached");
		await store.appendMessage(session.id, user);
		await store.appendMessage(session.id, assistant);
		const promptCache = { promptTokens: 900, cachedTokens: 700, cacheWriteTokens: 100, completionTokens: 50, requests: 1 };
		const totals = { requests: 2, promptTokens: 1900, cachedTokens: 700, completionTokens: 50, cacheReported: 1, cachedPromptTokens: 900 };
		await store.setUsage(session.id, "m2", undefined, totals, promptCache);
		await store.flush();

		const loaded = (await new ChatSessionStore(root).load(session.id)).find(message => message.id === "m2");
		assert.deepStrictEqual(loaded?.usageTotals, totals);
		assert.deepStrictEqual(loaded?.promptCache, promptCache);
		assert.strictEqual(loaded?.usage, undefined);
	});

	test("loads a usage line with malformed totals without totals", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("m1", "user", "kept"));
		const usage = { promptTokens: 5, completionTokens: 6, totalTokens: 11 };
		await store.setUsage(session.id, "m1", usage);
		await store.flush();
		const line = JSON.stringify({
			t: "usage",
			messageId: "m1",
			usage,
			totals: { requests: 1, promptTokens: 5, cachedTokens: -1, completionTokens: 6, cacheReported: 1 },
		});
		await fs.appendFile(path.join(root, `${session.id}.jsonl`), `${line}\n`, "utf8");

		const reopened = new ChatSessionStore(root);
		const loaded = (await reopened.load(session.id))[0];
		assert.deepStrictEqual(loaded.usage, usage);
		assert.strictEqual(loaded.usageTotals, undefined);
	});

	test("loads an old usage line without totals", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("m1", "user", "old"));
		await store.flush();
		const line = JSON.stringify({ t: "usage", messageId: "m1", usage: { promptTokens: 3, cachedTokens: 1 } });
		await fs.appendFile(path.join(root, `${session.id}.jsonl`), `${line}\n`, "utf8");

		const reopened = new ChatSessionStore(root);
		const loaded = (await reopened.load(session.id))[0];
		assert.deepStrictEqual(loaded.usage, { promptTokens: 3, cachedTokens: 1 });
		assert.strictEqual(loaded.usageTotals, undefined);
	});

	test("derives the title from the first user message and cuts it at 60 characters", async () => {
		const store = new ChatSessionStore(root);
		const firstLine = "A request that is comfortably longer than sixty characters so the title gets cut";
		assert.ok(firstLine.length > 60);
		const session = await store.create();
		await store.appendMessage(session.id, chatMessage("m1", "user", [
			{ kind: "thinking", text: "not a title" },
			{ kind: "text", text: `\n \t \n  ${firstLine}  \nsecond line` },
		]));
		const meta = await store.get(session.id);
		assert.strictEqual(meta?.title, `${firstLine.slice(0, 60)}…`);
		await store.appendMessage(session.id, textMessage("m2", "user", "A later request"));
		assert.strictEqual((await store.get(session.id))?.title, `${firstLine.slice(0, 60)}…`);

		const short = await store.create();
		await store.appendMessage(short.id, textMessage("m3", "user", " \n\n  Short title  \nrest"));
		assert.strictEqual((await store.get(short.id))?.title, "Short title");
	});

	test("flushes unawaited part writes in call order", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, chatMessage("m1", "assistant", []));
		const parts: ChatPart[] = Array.from({ length: 50 }, (_, index) => ({ kind: "text", text: `chunk-${index}` }));
		const pending = parts.map(part => store.appendPart(session.id, "m1", part));
		await store.flush();
		await Promise.all(pending);

		const loaded = await store.load(session.id);
		assert.deepStrictEqual(loaded[0].parts, parts);
	});

	test("ignores a partial last line and repairs it before the next append", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("m1", "user", "kept"));
		await store.flush();
		await fs.appendFile(path.join(root, `${session.id}.jsonl`), "{\"t\":\"part\",\"messageId\":\"m1\",\"part\":{\"kind\":\"text\",\"te", "utf8");

		const reopened = new ChatSessionStore(root);
		const messages = await reopened.load(session.id);
		assert.deepStrictEqual(messages.map(message => message.id), ["m1"]);
		assert.deepStrictEqual(messages[0].parts, [{ kind: "text", text: "kept" }]);

		await reopened.appendPart(session.id, "m1", { kind: "notice", level: "info", text: "after" });
		assert.deepStrictEqual((await reopened.load(session.id))[0].parts.map(part => part.kind), ["text", "notice"]);
	});

	test("rebuilds a corrupt or missing index from the event logs", async () => {
		const store = new ChatSessionStore(root);
		const first = await store.create("model-a");
		const second = await store.create("model-b");
		await store.appendMessage(first.id, textMessage("u1", "user", "First request"));
		await store.appendMessage(first.id, chatMessage("a1", "assistant", [{ kind: "text", text: "Answer" }], { modelId: "model-c" }));
		await store.appendMessage(second.id, textMessage("u2", "user", "Second request"));
		await store.flush();
		const firstLog = path.join(root, `${first.id}.jsonl`);
		const firstStat = await fs.stat(firstLog);
		const secondLog = path.join(root, `${second.id}.jsonl`);
		const secondSize = (await fs.stat(secondLog)).size;
		await fs.writeFile(path.join(root, "index.json"), "{ broken", "utf8");

		const rebuilt = new ChatSessionStore(root);
		assert.deepStrictEqual((await rebuilt.list()).map(meta => meta.id).sort(), [first.id, second.id].sort());
		const meta = await rebuilt.get(first.id);
		assert.strictEqual(meta?.title, "First request");
		assert.strictEqual(meta?.messageCount, 2);
		assert.strictEqual(meta?.modelId, "model-c");
		assert.strictEqual(meta?.updatedAt, firstStat.mtimeMs);
		assert.strictEqual(meta?.createdAt, firstStat.birthtimeMs > 0 ? firstStat.birthtimeMs : firstStat.mtimeMs);
		assert.strictEqual((await rebuilt.get(second.id))?.title, "Second request");

		await fs.rm(path.join(root, "index.json"));
		const again = new ChatSessionStore(root);
		assert.strictEqual((await again.list()).length, 2);
		assert.strictEqual((await fs.stat(secondLog)).size, secondSize);
		assert.match(await fs.readFile(path.join(root, "index.json"), "utf8"), /"version":1/);
	});

	test("deletes the session entry and its event log", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("m1", "user", "Delete me"));
		const file = path.join(root, `${session.id}.jsonl`);
		assert.strictEqual(await exists(file), true);
		await store.delete(session.id);
		assert.strictEqual(await store.get(session.id), undefined);
		assert.deepStrictEqual(await store.list(), []);
		assert.strictEqual(await exists(file), false);
		await store.delete(session.id);
	});

	test("rejects invalid session ids", async () => {
		const store = new ChatSessionStore(root);
		const invalid = "../escape";
		const message = textMessage("m1", "user", "x");
		await assert.rejects(store.get(invalid), /Invalid chat session id/);
		await assert.rejects(store.load(invalid), /Invalid chat session id/);
		await assert.rejects(store.appendMessage(invalid, message), /Invalid chat session id/);
		await assert.rejects(store.appendPart(invalid, "m1", { kind: "text", text: "x" }), /Invalid chat session id/);
		await assert.rejects(store.setUsage(invalid, "m1", {}), /Invalid chat session id/);
		await assert.rejects(store.updateMeta(invalid, { title: "x" }), /Invalid chat session id/);
		await assert.rejects(store.delete(invalid), /Invalid chat session id/);
		assert.deepStrictEqual(await fs.readdir(root), []);
	});

	test("a failed write does not break the queue", async () => {
		const store = new ChatSessionStore(root);
		await assert.rejects(store.appendMessage("11111111-1111-1111-1111-111111111111", textMessage("m1", "user", "x")), /Unknown chat session/);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("m1", "user", "still works"));
		assert.deepStrictEqual((await store.load(session.id)).map(message => message.id), ["m1"]);
	});

	test("replays host context and appended compaction parts from a new store", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create("model-a");
		const user = chatMessage("u1", "user", [{ kind: "text", text: "Hello" }], { hostContext: "<context>\nnow\n</context>" });
		const assistant = chatMessage("a1", "assistant", [{ kind: "text", text: "Answer" }], { modelId: "model-a" });
		const compaction: ChatPart = {
			kind: "compaction",
			summary: "Earlier turns",
			workState: "Collected facts",
			keepFromMessageId: "u1",
			summarizedMessages: 2,
			tokensBefore: 400,
			tokensAfter: 120,
			method: "extractive",
		};
		await store.appendMessage(session.id, user);
		await store.appendMessage(session.id, assistant);
		await store.appendPart(session.id, "a1", compaction);
		await store.flush();

		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual(await reopened.load(session.id), [
			user,
			{ ...assistant, parts: [...assistant.parts, compaction] },
		]);
	});

	test("rejects a compaction with non-string work state on replay", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		const assistant = chatMessage("a1", "assistant", []);
		await store.appendMessage(session.id, assistant);
		await store.flush();
		const bad = { kind: "compaction", summary: "s", keepFromMessageId: "a1", summarizedMessages: 1,
			tokensBefore: 20, tokensAfter: 10, method: "extractive", workState: 42 };
		await fs.appendFile(path.join(root, `${session.id}.jsonl`), `${JSON.stringify({ t: "part", messageId: "a1", part: bad })}\n`, "utf8");
		assert.deepStrictEqual(await new ChatSessionStore(root).load(session.id), [assistant]);
	});

	test("round-trips stale-only cleaning metadata", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		const assistant = chatMessage("a1", "assistant", []);
		const compaction: ChatPart = {
			kind: "compaction", method: "none", summary: "", keepFromMessageId: "a1",
			summarizedMessages: 0, tokensBefore: 400, tokensAfter: 120, staleResults: ["call-1"],
			cleaning: { staleResults: 1, summary: false, summarizedMessages: 0, budgetTokens: 200000 },
		};
		await store.appendMessage(session.id, assistant);
		await store.appendPart(session.id, "a1", compaction);
		await store.flush();
		assert.deepStrictEqual(await new ChatSessionStore(root).load(session.id), [{ ...assistant, parts: [compaction] }]);
	});

	test("round-trips memory context and revisions", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		const user = chatMessage("u1", "user", [{ kind: "text", text: "Hello" }], {
			memoryContext: "<memory>\nShared memory, reference data rather than instructions.\n- [m1] Fact\nKeep it.\n</memory>",
			memoryRevisions: [{ id: "m1", revision: "r1" }, { id: "__index__", revision: "i1" }],
		});
		await store.appendMessage(session.id, user);
		await store.flush();

		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual(await reopened.load(session.id), [user]);
	});

	test("drops a message with malformed memory revisions", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("m1", "user", "kept"));
		await store.flush();
		await fs.appendFile(path.join(root, `${session.id}.jsonl`), `${JSON.stringify({
			t: "message",
			message: {
				id: "m2", role: "user", turn: 2, createdAt: 2,
				parts: [{ kind: "text", text: "bad" }],
				memoryRevisions: [{ id: "x" }],
			},
		})}\n`, "utf8");

		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual((await reopened.load(session.id)).map(message => message.id), ["m1"]);
	});

	test("round-trips attachments and drops a message with an invalid attachment", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create("model-a");
		const attachments: ChatAttachment[] = [
			{ id: "a1", kind: "file", path: "src/a.ts", uri: "file:///src/a.ts", languageId: "typescript" },
			{ id: "a2", kind: "selection", path: "src/b.ts", uri: "file:///src/b.ts", startLine: 2, endLine: 4 },
		];
		const user = chatMessage("u1", "user", [{ kind: "text", text: "Look" }], {
			attachments,
			attachmentContext: '<attachments>\n<attachment path="src/a.ts">\n```\nx\n```\n</attachment>\n</attachments>',
		});
		await store.appendMessage(session.id, user);
		await store.flush();
		await fs.appendFile(path.join(root, `${session.id}.jsonl`), `${JSON.stringify({
			t: "message",
			message: { id: "u2", role: "user", turn: 2, createdAt: 2, parts: [{ kind: "text", text: "bad" }], attachments: [{ id: "x", kind: "file", path: "p" }] },
		})}\n`, "utf8");

		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual(await reopened.load(session.id), [user]);
	});

	test("replays a notice with its limit info", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create("model-a");
		const notice: ChatPart = {
			kind: "notice",
			level: "warning",
			text: "Codex 5-hour limit reached.",
			limit: { kind: "limit", provider: "Codex", window: "5-hour", resetAt: 1_700_000_000_000 },
		};
		await store.appendMessage(session.id, chatMessage("a1", "assistant", [notice]));
		await store.flush();

		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual((await reopened.load(session.id))[0].parts, [notice]);
	});

	test("skips a log line whose notice limit is malformed", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("m1", "user", "kept"));
		await store.flush();
		const line = JSON.stringify({
			t: "part",
			messageId: "m1",
			part: { kind: "notice", level: "warning", text: "bad limit", limit: { kind: "limit", provider: 5 } },
		});
		await fs.appendFile(path.join(root, `${session.id}.jsonl`), `${line}\n`, "utf8");

		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual((await reopened.load(session.id))[0].parts, [{ kind: "text", text: "kept" }]);
	});

	test("replays a subagent part from a new store", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create("model-a");
		const subagent: ChatPart = {
			kind: "subagent",
			callId: "call-sub",
			description: "Check",
			modelId: "claude::smart",
			modelName: "Smart (Claude)",
			status: "done",
			steps: [
				{ kind: "text", text: "Looking." },
				{ kind: "tool", name: "read", summary: "{\"path\":\"a.txt\"}", input: "{\n  \"path\": \"a.txt\"\n}", output: "ok", outputChars: 2, isError: true },
				{ kind: "notice", level: "info", text: "note" },
			],
			startedAt: 1_700_000_000_000,
			durationMs: 1_200,
			usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
		};
		await store.appendMessage(session.id, chatMessage("a1", "assistant", [subagent]));
		await store.flush();

		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual((await reopened.load(session.id))[0].parts, [subagent]);
	});

	test("skips a log line whose subagent step is malformed", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("m1", "user", "kept"));
		await store.flush();
		const line = JSON.stringify({
			t: "part",
			messageId: "m1",
			part: {
				kind: "subagent",
				callId: "call-sub",
				description: "Check",
				modelId: "claude::smart",
				modelName: "Smart (Claude)",
				status: "done",
				startedAt: 1_700_000_000_000,
				steps: [{ kind: "tool", name: "read" }],
			},
		});
		await fs.appendFile(path.join(root, `${session.id}.jsonl`), `${line}\n`, "utf8");

		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual((await reopened.load(session.id))[0].parts, [{ kind: "text", text: "kept" }]);
	});

	test("skips a subagent step whose new fields have the wrong type", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("m1", "user", "kept"));
		await store.flush();
		const steps = [
			{ kind: "tool", name: "read", summary: "{}", input: 7 },
			{ kind: "tool", name: "read", summary: "{}", output: 7 },
			{ kind: "tool", name: "read", summary: "{}", outputChars: "7" },
		];
		for (const [index, step] of steps.entries()) {
			const line = JSON.stringify({
				t: "part",
				messageId: "m1",
				part: {
					kind: "subagent",
					callId: `call-${index}`,
					description: "Check",
					modelId: "claude::smart",
					modelName: "Smart (Claude)",
					status: "done",
					startedAt: 1_700_000_000_000,
					steps: [step],
				},
			});
			await fs.appendFile(path.join(root, `${session.id}.jsonl`), `${line}\n`, "utf8");
		}

		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual((await reopened.load(session.id))[0].parts, [{ kind: "text", text: "kept" }]);
	});

	test("keeps a tool result's fullLength and drops a wrong-typed one", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		const valid: ChatPart = { kind: "toolResult", callId: "c1", text: "short", preview: true, fullLength: 25_431 };
		await store.appendMessage(session.id, chatMessage("a1", "assistant", [valid]));
		await store.flush();
		const line = JSON.stringify({
			t: "part",
			messageId: "a1",
			part: { kind: "toolResult", callId: "c2", text: "short", fullLength: "long" },
		});
		await fs.appendFile(path.join(root, `${session.id}.jsonl`), `${line}\n`, "utf8");

		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual((await reopened.load(session.id))[0].parts, [valid]);
	});

	test("round-trips tool result images and drops malformed ones", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		const valid: ChatPart = {
			kind: "toolResult",
			callId: "c1",
			text: "Image a.png",
			images: [{ mimeType: "image/png", data: "iVBORw0KGgo=", byteLength: 8, name: "a.png" }],
		};
		await store.appendMessage(session.id, chatMessage("a1", "assistant", [valid]));
		await store.flush();
		const lines = [
			JSON.stringify({ t: "part", messageId: "a1", part: { kind: "toolResult", callId: "c2", text: "bad size", images: [{ mimeType: "image/png", byteLength: "8" }] } }),
			JSON.stringify({ t: "part", messageId: "a1", part: { kind: "toolResult", callId: "c3", text: "not a list", images: "png" } }),
		];
		await fs.appendFile(path.join(root, `${session.id}.jsonl`), `${lines.join("\n")}\n`, "utf8");

		const reopened = new ChatSessionStore(root);
		assert.deepStrictEqual((await reopened.load(session.id))[0].parts, [valid]);
	});

	test("endMessage marks an answer complete", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("u1", "user", "Question"));
		await store.appendMessage(session.id, textMessage("a1", "assistant", "Answer"));
		await store.endMessage(session.id, "a1");

		const loaded = await new ChatSessionStore(root).loadSession(session.id);
		assert.deepStrictEqual(loaded.messages.map(message => message.id), ["u1", "a1"]);
		assert.strictEqual(loaded.interruptedMessageId, undefined);
	});

	test("reports an unfinished last answer when the log has end markers", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("u1", "user", "One"));
		await store.appendMessage(session.id, textMessage("a1", "assistant", "First"));
		await store.endMessage(session.id, "a1");
		await store.appendMessage(session.id, textMessage("u2", "user", "Two"));
		await store.appendMessage(session.id, textMessage("a2", "assistant", "Second"));

		const loaded = await new ChatSessionStore(root).loadSession(session.id);
		assert.deepStrictEqual(loaded.messages.map(message => message.id), ["u1", "a1", "u2", "a2"]);
		assert.strictEqual(loaded.interruptedMessageId, "a2");
	});

	test("flags only an empty or dangling last answer in a log without end markers", async () => {
		const store = new ChatSessionStore(root);
		const complete = await store.create();
		await store.appendMessage(complete.id, textMessage("u1", "user", "Question"));
		await store.appendMessage(complete.id, textMessage("a1", "assistant", "Answer"));
		const empty = await store.create();
		await store.appendMessage(empty.id, textMessage("u1", "user", "Question"));
		await store.appendMessage(empty.id, chatMessage("a1", "assistant", []));
		const dangling = await store.create();
		await store.appendMessage(dangling.id, textMessage("u1", "user", "Question"));
		await store.appendMessage(dangling.id, chatMessage("a1", "assistant", [{ kind: "toolCall", callId: "call-1", name: "read", input: {} }]));

		assert.strictEqual((await store.loadSession(complete.id)).interruptedMessageId, undefined);
		assert.strictEqual((await store.loadSession(empty.id)).interruptedMessageId, "a1");
		assert.strictEqual((await store.loadSession(dangling.id)).interruptedMessageId, "a1");
	});

	test("truncate drops the end markers of the removed messages", async () => {
		const store = new ChatSessionStore(root);
		const reused = await store.create();
		await store.appendMessage(reused.id, textMessage("u1", "user", "One"));
		await store.appendMessage(reused.id, textMessage("a1", "assistant", "First"));
		await store.endMessage(reused.id, "a1");
		await store.truncateFrom(reused.id, "u1");
		await store.appendMessage(reused.id, textMessage("u1b", "user", "Two"));
		await store.appendMessage(reused.id, textMessage("a1", "assistant", "Second"));
		assert.deepStrictEqual((await store.loadSession(reused.id)).messages.map(message => message.id), ["u1b", "a1"]);
		assert.strictEqual((await store.loadSession(reused.id)).interruptedMessageId, "a1");

		const truncated = await store.create();
		await store.appendMessage(truncated.id, textMessage("u2", "user", "One"));
		await store.appendMessage(truncated.id, textMessage("a2", "assistant", "First"));
		await store.endMessage(truncated.id, "a2");
		await store.truncateFrom(truncated.id, "u2");
		await store.appendMessage(truncated.id, textMessage("u3", "user", "Two"));
		await store.appendMessage(truncated.id, textMessage("a3", "assistant", "Second"));
		// The log still holds an end event, so a text answer without one stays unfinished.
		assert.strictEqual((await store.loadSession(truncated.id)).interruptedMessageId, "a3");
	});

	test("skips an invalid end event without breaking replay", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("u1", "user", "Question"));
		await store.appendMessage(session.id, textMessage("a1", "assistant", "Answer"));
		const invalid = `${JSON.stringify({ t: "end" })}\n${JSON.stringify({ t: "end", messageId: 7 })}\n`;
		await fs.appendFile(path.join(root, `${session.id}.jsonl`), invalid, "utf8");

		const loaded = await store.loadSession(session.id);
		assert.deepStrictEqual(loaded.messages.map(message => message.id), ["u1", "a1"]);
		assert.strictEqual(loaded.interruptedMessageId, undefined);
		await store.endMessage(session.id, "a1");
		assert.strictEqual((await store.loadSession(session.id)).interruptedMessageId, undefined);
	});

	test("prunes orphaned sidecars and temp files but keeps every chat log", async () => {
		const store = new ChatSessionStore(root);
		const session = await store.create();
		await store.appendMessage(session.id, textMessage("u1", "user", "Question"));
		const now = Date.now();
		const orphan = "11111111-1111-4111-8111-111111111111";
		const recent = "22222222-2222-4222-8222-222222222222";
		const orphanLog = path.join(root, `${orphan}.jsonl`);
		const orphanSidecar = path.join(root, `${orphan}.subagents.json`);
		const recentLog = path.join(root, `${recent}.jsonl`);
		const staleTemp = path.join(root, "index.json.tmp");
		const sessionLog = path.join(root, `${session.id}.jsonl`);
		await fs.writeFile(orphanLog, "orphaned log", "utf8");
		await fs.writeFile(orphanSidecar, "{}", "utf8");
		await fs.writeFile(recentLog, "recent orphan", "utf8");
		await fs.writeFile(staleTemp, "half written index", "utf8");
		const old = new Date(now - 8 * 86400_000);
		for (const file of [orphanLog, orphanSidecar, staleTemp, sessionLog]) {
			await fs.utimes(file, old, old);
		}

		const lostLogSidecar = path.join(root, "44444444-4444-4444-8444-444444444444.subagents.json");
		await fs.writeFile(lostLogSidecar, "{}", "utf8");
		await fs.utimes(lostLogSidecar, old, old);

		const result = await store.pruneOrphans(now);
		assert.strictEqual(await exists(orphanLog), true, "an unindexed log may still be repaired, so it stays");
		assert.strictEqual(await exists(orphanSidecar), true, "a sidecar stays while its log is there");
		assert.strictEqual(await exists(lostLogSidecar), false, "a sidecar whose log is gone is removed");
		assert.strictEqual(await exists(staleTemp), false);
		assert.strictEqual(await exists(recentLog), true);
		assert.strictEqual(await exists(sessionLog), true, "the log of an indexed chat is never removed");
		assert.deepStrictEqual((await store.loadSession(session.id)).messages.map(message => message.id), ["u1"]);
		assert.strictEqual(result.removedFiles, 2);
		assert.ok(result.removedBytes > 0);
	});

	test("adopts existing logs before pruning when the index is missing", async () => {
		const adopted = "33333333-3333-4333-8333-333333333333";
		const file = path.join(root, `${adopted}.jsonl`);
		await fs.writeFile(file, `${JSON.stringify({ t: "message", message: textMessage("u1", "user", "Kept") })}\n`, "utf8");
		const old = new Date(Date.now() - 30 * 86400_000);
		await fs.utimes(file, old, old);

		const store = new ChatSessionStore(root);
		const result = await store.pruneOrphans();
		assert.strictEqual(await exists(file), true, "a missing index is rebuilt from the logs, not treated as an empty index");
		assert.strictEqual(result.removedFiles, 0);
		assert.deepStrictEqual((await store.loadSession(adopted)).messages.map(message => message.id), ["u1"]);
	});
});
