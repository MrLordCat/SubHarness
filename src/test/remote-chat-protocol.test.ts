import * as assert from "node:assert";
import { parseChatChannelEvent, parseChatChannelRequest, REMOTE_VIEWER_COMMANDS } from "../remote/chat-protocol";

suite("Remote chat protocol", () => {
	test("validates management requests and answers", () => {
		assert.deepStrictEqual(parseChatChannelRequest({ t: "chat.rename", chatId: "chat-1", title: "" }), { t: "chat.rename", chatId: "chat-1", title: "" });
		assert.deepStrictEqual(parseChatChannelRequest({ t: "chat.rename", chatId: "chat-1", title: "x".repeat(200) })?.t, "chat.rename");
		assert.deepStrictEqual(parseChatChannelRequest({ t: "chat.delete", chatId: "chat_1" }), { t: "chat.delete", chatId: "chat_1" });
		for (const value of [
			{ t: "chat.rename", chatId: "bad/id", title: "x" }, { t: "chat.rename", chatId: "id", title: "x".repeat(201) },
			{ t: "chat.rename", chatId: "id", title: 7 }, { t: "chat.delete", chatId: "" }, { t: "chat.delete", chatId: "x".repeat(129) },
		]) { assert.strictEqual(parseChatChannelRequest(value), undefined); }
		const answer = { t: "chat.managed", action: "rename", chatId: "chat-1", ok: true, title: "New" };
		assert.deepStrictEqual(parseChatChannelEvent({ ...answer, extra: "ignored" }), answer);
		assert.deepStrictEqual(parseChatChannelEvent({ t: "chat.managed", action: "delete", chatId: "chat-1", ok: false, reason: "No" }),
			{ t: "chat.managed", action: "delete", chatId: "chat-1", ok: false, reason: "No" });
		for (const invalid of [
			{ ...answer, action: "other" }, { ...answer, chatId: "bad/id" }, { ...answer, ok: 1 },
			{ ...answer, title: "x".repeat(201) }, { ...answer, title: null }, { ...answer, reason: "x".repeat(301) }, { ...answer, reason: 7 },
		]) { assert.strictEqual(parseChatChannelEvent(invalid), undefined); }
	});

	test("the viewer allowlist lets a chat run but keeps drafts and desktop actions at the page", () => {
		assert.ok(REMOTE_VIEWER_COMMANDS.has("send"));
		assert.ok(REMOTE_VIEWER_COMMANDS.has("approve"));
		assert.ok(REMOTE_VIEWER_COMMANDS.has("answerQuestions"));
		assert.ok(REMOTE_VIEWER_COMMANDS.has("saveContextSettings"));
		assert.ok(REMOTE_VIEWER_COMMANDS.has("setFavoriteModel"));
		// saveDraft arrives with every keystroke of an older web client and is always refused.
		for (const type of ["saveDraft", "deleteSession", "openSession", "pickAttachments", "saveMemory", "setSessionRemote", "exportSession", "setToolsEnabled"] as const) {
			assert.ok(!REMOTE_VIEWER_COMMANDS.has(type), `${type} must not reach the window from a remote viewer`);
		}
	});
});
