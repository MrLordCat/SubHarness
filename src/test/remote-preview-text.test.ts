import * as assert from "node:assert";
import { buildRemotePreview } from "../chat/remote-preview-text";
import type { ChatMessage, ChatPart } from "../chat/shared/protocol";

function message(
	id: string,
	role: ChatMessage["role"],
	parts: ChatPart[],
	continuation?: ChatMessage["continuation"],
): ChatMessage {
	return {
		id,
		role,
		turn: 1,
		createdAt: 1,
		parts,
		...(continuation === undefined ? {} : { continuation }),
	};
}

function textPart(text: string): ChatPart {
	return { kind: "text", text };
}

suite("Remote preview text", () => {
	test("strips common Markdown while keeping link text and removing images", () => {
		const tick = String.fromCharCode(96);
		const markdown = [
			"# Heading",
			"> **Bold** and *italic*, __also bold__, _emphasized_, " + tick + "inline code" + tick + ", [useful link](https://example.com \"title\"), and ![chart](https://example.com/chart.png)",
			"- first item",
			"1. second item",
		].join("\n");

		assert.deepStrictEqual(
			buildRemotePreview([message("assistant-1", "assistant", [textPart(markdown)])]),
			{ role: "assistant", text: "Heading Bold and italic, also bold, emphasized, inline code, useful link, and first item second item" },
		);
	});

	test("removes fenced and indented code blocks", () => {
		const fence = String.fromCharCode(96).repeat(3);
		const text = [
			"Before",
			fence + "ts",
			"const hidden = true;",
			fence,
			"    hiddenIndented();",
			"After",
		].join("\n");

		assert.deepStrictEqual(
			buildRemotePreview([message("assistant-1", "assistant", [textPart(text)])]),
			{ role: "assistant", text: "Before After" },
		);
	});

	test("keeps exactly 140 characters and uses one ellipsis when longer", () => {
		const exact = "a".repeat(140);
		assert.strictEqual(buildRemotePreview([message("user-1", "user", [textPart(exact)])])?.text, exact);

		const long = "a".repeat(138) + "😀" + "bc";
		const preview = buildRemotePreview([message("user-2", "user", [textPart(long)])]);
		assert.strictEqual(preview?.text, "a".repeat(138) + "😀…");
		assert.strictEqual(Array.from(preview?.text ?? "").length, 140);
	});

	test("chooses the newest eligible message and does not fall back when it cleans to empty", () => {
		const messages = [
			message("user-1", "user", [textPart("older request")]),
			message("assistant-1", "assistant", [textPart("newer answer")]),
		];
		assert.deepStrictEqual(buildRemotePreview(messages), { role: "assistant", text: "newer answer" });

		const fence = String.fromCharCode(96).repeat(3);
		assert.strictEqual(
			buildRemotePreview([...messages, message("assistant-2", "assistant", [textPart(fence + "txt\nhidden\n" + fence)])]),
			undefined,
		);
	});

	test("skips the unfinished message", () => {
		const messages = [
			message("assistant-1", "assistant", [textPart("finished answer")]),
			message("user-2", "user", [textPart("latest request")]),
			message("assistant-2", "assistant", [textPart("still streaming")]),
		];

		assert.deepStrictEqual(buildRemotePreview(messages, "assistant-2"), { role: "user", text: "latest request" });
	});

	test("skips a previously interrupted answer after it has been reloaded", () => {
		const messages = [
			message("user-1", "user", [textPart("request")]),
			message("assistant-1", "assistant", [
				textPart("unfinished answer"),
				{ kind: "notice", level: "warning", text: "This answer was interrupted: VS Code closed or reloaded while it was running.", retryable: true },
			]),
		];
		assert.deepStrictEqual(buildRemotePreview(messages), { role: "user", text: "request" });
	});

	test("handles a long run of unmatched Markdown delimiters", () => {
		const preview = buildRemotePreview([message("user-1", "user", [textPart("[".repeat(100_000))])]);
		assert.strictEqual(preview?.text, "[".repeat(139) + "…");

		const tick = String.fromCharCode(96);
		const unmatchedTicks = buildRemotePreview([message("user-2", "user", [textPart("x" + tick.repeat(100_000))])]);
		assert.strictEqual(unmatchedTicks?.text, "x" + tick.repeat(138) + "…");
	});

	test("skips synthetic continuation messages", () => {
		const messages = [
			message("assistant-1", "assistant", [textPart("finished answer")]),
			message("continuation-1", "user", [textPart("Retry: the answer continued")], {}),
		];

		assert.deepStrictEqual(buildRemotePreview(messages), { role: "assistant", text: "finished answer" });
	});

	test("ignores every part except text", () => {
		const visible = message("assistant-1", "assistant", [
			{ kind: "thinking", text: "hidden reasoning" },
			{ kind: "toolCall", callId: "call-1", name: "secret_tool", input: {} },
			{ kind: "toolResult", callId: "call-1", text: "hidden result" },
			{ kind: "notice", level: "warning", text: "hidden notice" },
			textPart("visible answer"),
		]);
		const noText = message("assistant-2", "assistant", [
			{ kind: "thinking", text: "only thinking" },
			{ kind: "toolCall", callId: "call-2", name: "secret_tool", input: {} },
		]);

		assert.deepStrictEqual(buildRemotePreview([visible]), { role: "assistant", text: "visible answer" });
		assert.strictEqual(buildRemotePreview([noText]), undefined);
	});

	test("uses the assistant text after the last tool call", () => {
		const answer = message("assistant-1", "assistant", [
			textPart("I'll start by exploring the repo and then report back."),
			{ kind: "thinking", text: "hidden thinking" },
			{ kind: "toolCall", callId: "call-1", name: "read", input: {} },
			{ kind: "toolResult", callId: "call-1", text: "file contents" },
			textPart("The result is"),
			{ kind: "notice", level: "info", text: "hidden notice" },
			textPart("42."),
			{ kind: "compaction", summary: "hidden", keepFromMessageId: "x", summarizedMessages: 0, tokensBefore: 0, tokensAfter: 0, method: "none" },
			{ kind: "toolCall", callId: "call-2", name: "grep", input: {} },
			{ kind: "toolResult", callId: "call-2", text: "more output" },
			textPart("Final answer."),
		]);
		assert.deepStrictEqual(buildRemotePreview([answer]), { role: "assistant", text: "Final answer." });
	});

	test("falls back to the block before a trailing tool call with no text after it", () => {
		const answer = message("assistant-1", "assistant", [
			textPart("Let me check the files."),
			{ kind: "toolCall", callId: "call-1", name: "read", input: {} },
			{ kind: "toolResult", callId: "call-1", text: "boom" },
		]);
		assert.deepStrictEqual(buildRemotePreview([answer]), { role: "assistant", text: "Let me check the files." });
	});

	test("drops tool call guard lines and treats a block of only guard text as empty", () => {
		const guardAfterTool = message("assistant-1", "assistant", [
			textPart("I'll check."),
			{ kind: "toolCall", callId: "call-1", name: "read", input: {} },
			textPart("\n  [tool call guard] The read call was not run: bad arguments.\n   [tool call guard] Call it again."),
		]);
		assert.deepStrictEqual(buildRemotePreview([guardAfterTool]), { role: "assistant", text: "I'll check." });

		const guardOnly = message("assistant-2", "assistant", [
			textPart("  [tool call guard] The read call was not run: bad arguments."),
		]);
		assert.strictEqual(buildRemotePreview([guardOnly]), undefined);
	});

	test("keeps a real answer around a guard line", () => {
		const answer = message("assistant-1", "assistant", [
			textPart("Before the note.\n  [tool call guard] The read call was not run: bad arguments.\nAfter the note."),
		]);
		assert.deepStrictEqual(buildRemotePreview([answer]), { role: "assistant", text: "Before the note. After the note." });
	});

	test("keeps a user message with several text parts as one preview", () => {
		const user = message("user-1", "user", [textPart("first part"), textPart("second part")]);
		assert.deepStrictEqual(buildRemotePreview([user]), { role: "user", text: "first part second part" });

		const userWithCall = message("user-2", "user", [
			textPart("before"),
			{ kind: "toolCall", callId: "call-1", name: "read", input: {} },
			textPart("after"),
		]);
		assert.deepStrictEqual(buildRemotePreview([userWithCall]), { role: "user", text: "before after" });
	});
});
