import * as assert from "node:assert";
import { imageSourceKey, type ChatAttachment, type ChatPluginInfo, type ChatPluginView, type HostMessage } from "../chat/shared/protocol";
import type { ChatStore } from "../chat/webview/store";

suite("Chat webview attachment routing", () => {
	test("routes replies to their originating composer and preserves untargeted behavior", async () => {
		const globals = globalThis as typeof globalThis & { acquireVsCodeApi?: unknown };
		const previous = globals.acquireVsCodeApi;
		globals.acquireVsCodeApi = () => ({ postMessage: () => undefined, getState: () => undefined, setState: () => undefined });
		try {
			const Store = (await import("../chat/webview/store.js")).ChatStore;
			const store: ChatStore = new Store();
			const attachment = (id: string): ChatAttachment => ({ id, kind: "file", path: id, uri: `file:///${id}` });
			const send = (id: string, target?: "draft" | "edit"): void => {
				const update: HostMessage = { type: "attachmentsAdded", attachments: [attachment(id)], ...(target ? { target } : {}) };
				store.receive({ data: update } as MessageEvent);
			};
			store.editing = { messageId: "message", attachments: [attachment("original")] };
			send("draft", "draft");
			assert.deepStrictEqual(store.pendingAttachments.map(item => item.id), ["draft"]);
			assert.deepStrictEqual(store.editing?.attachments.map(item => item.id), ["original"]);
			send("edit", "edit");
			send("untargeted-edit");
			assert.deepStrictEqual(store.editing?.attachments.map(item => item.id), ["original", "edit", "untargeted-edit"]);
			store.cancelEdit();
			send("late", "edit");
			send("untargeted-draft");
			assert.deepStrictEqual(store.pendingAttachments.map(item => item.id), ["draft", "untargeted-draft"]);
			store.flushDraft();

			// A type the store does not list is dropped, which once froze the open-subagents panel.
			store.session = { id: "chat" } as ChatStore["session"];
			const subagents = [{ id: "sa-1" }] as unknown as ChatStore["openSubagents"];
			store.receive({ data: { type: "subagents", sessionId: "chat", subagents } } as MessageEvent);
			assert.deepStrictEqual(store.openSubagents, subagents);
			store.receive({ data: { type: "subagents", sessionId: "other", subagents: [] } } as MessageEvent);
			assert.deepStrictEqual(store.openSubagents, subagents, "another chat's subagents");

			store.receive({ data: { type: "fileMatches", seq: 3, files: [{ path: "a.ts", uri: "file:///a.ts" }] } } as MessageEvent);
			assert.strictEqual(store.fileMatches?.seq, 3);
			store.receive({ data: { type: "messageAdded", message: { id: "clean", role: "assistant", turn: 1, createdAt: 1, parts: [] } } } as MessageEvent);
			const part = { kind: "compaction", summary: "", keepFromMessageId: "x", summarizedMessages: 0, tokensBefore: 90, tokensAfter: 30, method: "none", cleaning: { staleResults: 1, summary: false, summarizedMessages: 0, budgetTokens: 100 } };
			store.receive({ data: { type: "partAdded", messageId: "clean", part } } as unknown as MessageEvent);
			assert.deepStrictEqual(store.latestUsage, { promptTokens: 30 }, "the context ring shows the cleaned size at once");

			const { images } = await import("../chat/webview/image-cache.js");
			const source = { kind: "file", target: "a.png" } as const;
			let changes = 0;
			const release = images.use(source, () => { changes += 1; });
			assert.strictEqual(images.get(imageSourceKey(source))?.state, "loading");
			store.receive({ data: { type: "imageLoaded", source, openable: true, image: { mimeType: "image/png", data: "AAAA" } } } as MessageEvent);
			assert.deepStrictEqual(images.get(imageSourceKey(source)), { state: "ready", url: "data:image/png;base64,AAAA", openable: true });
			assert.strictEqual(changes, 2);
			release();
			images.clear();
			store.receive({ data: { type: "imageLoaded", source, openable: true, reason: "late" } } as MessageEvent);
			assert.strictEqual(images.get(imageSourceKey(source)), undefined, "an answer for the chat before");
		} finally {
			if (previous === undefined) {
				delete globals.acquireVsCodeApi;
			} else {
				globals.acquireVsCodeApi = previous;
			}
		}
	});
});

suite("Chat webview plugin state", () => {
	let globals: typeof globalThis & { acquireVsCodeApi?: unknown };
	let previous: unknown;
	let Store: typeof import("../chat/webview/store.js").ChatStore;

	const initMessage = (sessionId: string, extra: Partial<Extract<HostMessage, { type: "init" }>> = {}): HostMessage => ({
		type: "init",
		session: { id: sessionId, title: "Chat", createdAt: 1, updatedAt: 1, messageCount: 0 },
		messages: [],
		models: [],
		run: { running: false },
		tools: [],
		approvals: [],
		changes: { files: [], sinceTurn: [] },
		quota: [],
		activity: [],
		...extra,
	});

	const pluginInfo = (id: string): ChatPluginInfo => ({ id, name: id, version: "1.0.0", state: "ready", scope: "project" });

	const pluginView = (key: string, extra: Partial<ChatPluginView> = {}): ChatPluginView => ({
		key, pluginId: "demo", name: "Demo", place: "strip", layout: { html: "<p>{{x}}</p>" }, ...extra,
	});

	setup(async () => {
		globals = globalThis as typeof globalThis & { acquireVsCodeApi?: unknown };
		previous = globals.acquireVsCodeApi;
		globals.acquireVsCodeApi ??= () => ({ postMessage: () => undefined, getState: () => undefined, setState: () => undefined });
		Store = (await import("../chat/webview/store.js")).ChatStore;
	});

	teardown(() => {
		if (previous === undefined) {
			delete globals.acquireVsCodeApi;
		} else {
			globals.acquireVsCodeApi = previous;
		}
	});

	test("pluginData updates the view's values and calls follow listeners without calling store subscribers", () => {
		const store = new Store();
		store.receive({ data: initMessage("chat-1", { pluginViews: [pluginView("k1", { data: { x: 1 } }), pluginView("k2")] }) } as MessageEvent);
		let storeChanges = 0;
		const releaseStore = store.subscribe(() => { storeChanges += 1; });
		const seenK1: Array<Record<string, unknown>> = [];
		const seenK2: Array<Record<string, unknown>> = [];
		const releaseK1 = store.pluginViews.follow("k1", data => { seenK1.push(data); });
		const releaseK2 = store.pluginViews.follow("k2", data => { seenK2.push(data); });
		store.receive({ data: { type: "pluginData", key: "k1", data: { x: 2 } } } as MessageEvent);
		store.receive({ data: { type: "pluginData", key: "k2", data: { y: 1 } } } as MessageEvent);
		store.receive({ data: { type: "pluginData", key: "missing", data: { z: 3 } } } as MessageEvent);
		assert.deepStrictEqual(seenK1, [{ x: 2 }]);
		assert.deepStrictEqual(seenK2, [{ y: 1 }]);
		assert.deepStrictEqual(store.pluginViews.list()[0].data, { x: 2 });
		assert.deepStrictEqual(store.pluginViews.list()[1].data, { y: 1 });
		assert.strictEqual(storeChanges, 0, "pluginData redraws only the view");
		releaseK1();
		releaseK2();
		releaseStore();
	});

	test("pluginViews keeps the object of a view that stays and replaces one that got a summary", () => {
		const store = new Store();
		const first = pluginView("k1", { data: { x: 1 } });
		const second = pluginView("k2", { data: { y: 1 } });
		store.receive({ data: initMessage("chat-1", { pluginViews: [first, second] }) } as MessageEvent);
		const kept = store.pluginViews.list()[0];
		const replaced = store.pluginViews.list()[1];
		assert.strictEqual(kept, first);
		assert.strictEqual(replaced, second);
		const seen: Array<Record<string, unknown>> = [];
		store.pluginViews.follow("k1", data => { seen.push(data); });
		let viewChanges = 0;
		const release = store.pluginViews.subscribe(() => { viewChanges += 1; });
		const nextFirst = pluginView("k1", { data: { x: 2 } });
		const nextSecond = pluginView("k2", { summary: "done" });
		store.receive({ data: { type: "pluginViews", views: [nextFirst, nextSecond] } } as MessageEvent);
		assert.strictEqual(store.pluginViews.list()[0], kept, "the staying view keeps its object");
		assert.strictEqual(store.pluginViews.list()[1], nextSecond, "a summarized view is replaced");
		assert.notStrictEqual(store.pluginViews.list()[1], replaced);
		assert.deepStrictEqual(store.pluginViews.list()[0].data, { x: 2 });
		assert.strictEqual(store.pluginViews.list()[1].summary, "done");
		assert.deepStrictEqual(seen, [{ x: 2 }], "new values given with the view reach its follower");
		assert.strictEqual(viewChanges, 1);
		store.receive({ data: { type: "pluginViews", views: [pluginView("k1")] } } as MessageEvent);
		assert.strictEqual(store.pluginViews.list().length, 1);
		assert.strictEqual(store.pluginViews.list()[0], kept, "still the same view object");
		release();
	});

	test("init without plugins sets plugins to undefined and clears the views", () => {
		const store = new Store();
		const plugins = [pluginInfo("demo")];
		store.receive({ data: initMessage("chat-1", { plugins, pluginViews: [pluginView("k1", { data: { x: 1 } })] }) } as MessageEvent);
		assert.deepStrictEqual(store.plugins, plugins);
		assert.strictEqual(store.pluginViews.list().length, 1);
		store.receive({ data: initMessage("chat-1") } as MessageEvent);
		assert.strictEqual(store.plugins, undefined);
		assert.deepStrictEqual(store.pluginViews.list(), []);
	});
});
