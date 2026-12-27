import * as assert from "node:assert";
import { REMOTE_VIEWER_COMMANDS } from "../remote/chat-protocol";

suite("Remote chat protocol", () => {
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
