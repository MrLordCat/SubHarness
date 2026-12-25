import * as assert from "node:assert";
import { imageSourceKey, type ChatAttachment, type HostMessage } from "../chat/shared/protocol";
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
