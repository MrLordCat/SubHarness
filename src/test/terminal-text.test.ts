import * as assert from "node:assert";
import { cleanTerminalText, formatDuration, formatLocalTime, TerminalTextCleaner } from "../coco/terminal-text";

suite("Terminal text", () => {
	test("removes PowerShell titles with spaces and backslashes", () => {
		assert.strictEqual(cleanTerminalText("\u001b]0;C:\\Program Files\\WindowsApps\\pwsh.exe\u001b\\== result"), "== result");
	});

	test("removes string sequences and all supported terminators", () => {
		for (const terminator of ["\u0007", "\u001b\\", "\u0018", "\u001a", "\u009c"]) {
			assert.strictEqual(cleanTerminalText(`before\u001b]0;title${terminator}after`), "beforeafter");
		}
		for (const introducer of ["P", "X", "^", "_"]) {
			assert.strictEqual(cleanTerminalText(`a\u001b${introducer}body\nignored\u001b\\b`), "ab");
		}
		assert.strictEqual(cleanTerminalText("a\u001b]633;D;0\u0007b"), "ab");
		assert.strictEqual(cleanTerminalText("a\u001b\\b"), "ab");
	});

	test("handles every split of title, colour, text and Unicode", () => {
		const input = "Привет 😀 \u001b]0;C:\\Program Files\\pwsh.exe\u001b\\\u001b[31mкрасный\u001b[0m end\r\n\t\b";
		const expected = "Привет 😀 красный end\r\n\t\b";
		assert.strictEqual(cleanTerminalText(input), expected);
		for (let index = 0; index <= input.length; index++) {
			const cleaner = new TerminalTextCleaner();
			assert.strictEqual(cleaner.push(input.slice(0, index)) + cleaner.push(input.slice(index)) + cleaner.end(), expected, `split at ${index}`);
		}
		const cleaner = new TerminalTextCleaner();
		let characterAtATime = "";
		for (const char of input.split("")) { characterAtATime += cleaner.push(char); }
		assert.strictEqual(characterAtATime + cleaner.end(), expected);
	});

	test("drops unfinished strings and control sequences", () => {
		for (const tail of ["\u001b]0;unfinished\n", "\u001bPunfinished", "\u001b[31", "\u001b(", "\u001b"]) {
			assert.strictEqual(cleanTerminalText("visible" + tail), "visible");
		}
		assert.strictEqual(cleanTerminalText("\u001b]0;title\u001b[31mred"), "red");
		assert.strictEqual(cleanTerminalText("]0; is ordinary text"), "]0; is ordinary text");
	});

	test("limits incomplete tails and discards large string bodies incrementally", () => {
		const cleaner = new TerminalTextCleaner();
		assert.strictEqual(cleaner.push("a\u001b]image;"), "a");
		for (let index = 0; index < 10; index++) { assert.strictEqual(cleaner.push("x".repeat(1_000_000)), ""); }
		assert.strictEqual(cleaner.push("\u0007end") + cleaner.end(), "end");
		const longTail = "\u001b[" + "1".repeat(255);
		assert.strictEqual(cleanTerminalText(longTail), longTail);
	});

	test("formats local timestamps and elapsed times", () => {
		assert.strictEqual(formatLocalTime(new Date(2026, 11, 31, 14, 3, 22).getTime()), "2026-12-31 14:03:22");
		for (const [ms, expected] of [[0, "0.0 s"], [800, "0.8 s"], [9_400, "9.4 s"], [42_000, "42 s"], [372_000, "6 min 12 s"], [3_900_000, "1 h 5 min"]] as const) {
			assert.strictEqual(formatDuration(ms), expected);
		}
	});
});
