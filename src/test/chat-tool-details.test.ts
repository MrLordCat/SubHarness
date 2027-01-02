import * as assert from "assert";
import type { TerminalCommand } from "../coco/terminal-manager";
import { LiveCommands, type LiveCommandChange } from "../chat/live-commands";
import { formatTerminalSnapshot } from "../chat/tools/terminal-tools";
import {
	commandTokens, fileEdits, hasColumns, inputFields, isErrorLine, lineFile, parseTerminalResult, replacementDiff, splitCommand, terminalRowDetail,
} from "../chat/webview/tool-details";

suite("Chat tool details", () => {
	test("a terminal result is taken apart without its instructions for the model", () => {
		const text = formatTerminalSnapshot({
			terminalId: "t-1", terminalName: "Chat 1", state: "completed", exitCode: 1, startedAt: new Date(2027, 0, 2, 10, 5, 3).getTime(), durationMs: 3_900,
			output: "one\r\nOutput: two\r\n", truncated: true, strayInput: "x",
		}, 30_000);
		const result = parseTerminalResult(`${text}\n\n[Changed by the plugin "Demo": command]`);
		assert.ok(result);
		assert.deepStrictEqual({ ...result, notes: result.notes.length }, {
			terminalName: "Chat 1", terminalId: "t-1", state: "completed", exitCode: 1, startedAt: "2027-01-02 10:05:03", duration: "3.9 s",
			output: "one\nOutput: two", cut: true, notes: 2,
		});
		assert.strictEqual(terminalRowDetail(result), "exit code 1 · 3.9 s");
		assert.strictEqual(terminalRowDetail(result, { exitCode: 0, durationMs: 12_400 }), "12 s");

		const running = parseTerminalResult(formatTerminalSnapshot({ terminalId: "t", terminalName: "Chat", state: "running", startedAt: 1, durationMs: 5_000, output: "", truncated: false }, 100, "background"));
		assert.deepStrictEqual([running?.state, running?.output, running?.notes], ["running", "", []]);
		assert.strictEqual(parseTerminalResult("Error: no such terminal"), undefined);
	});

	test("a long command is split between statements only", () => {
		const command = "git -c core.fsmonitor=false status --short; foreach ($i in 1..3) { \"a; b\"; Start-Sleep 1 }; echo 'x && y' && npm test";
		assert.strictEqual(splitCommand(command), [
			"git -c core.fsmonitor=false status --short;", "foreach ($i in 1..3) { \"a; b\"; Start-Sleep 1 };", "echo 'x && y' &&", "npm test",
		].join("\n"));
		assert.strictEqual(splitCommand("a; b"), "a; b", "a short one stays on its line");
		const broken = `echo "never closed; ${"x".repeat(90)}`;
		assert.strictEqual(splitCommand(broken), broken);
		const piped = `Get-ChildItem ${"a".repeat(70)} | Select-Object -First 3`;
		assert.strictEqual(splitCommand(piped), `Get-ChildItem ${"a".repeat(70)} |\n  Select-Object -First 3`);
		assert.strictEqual(commandTokens(command).map(token => token.text).join(""), command, "colouring loses nothing");
		assert.deepStrictEqual(commandTokens("rg -n \"a\" $x | b").filter(token => token.kind !== "text").map(token => token.kind), ["option", "string", "variable", "operator"]);
	});

	test("columns, error lines and files are recognised", () => {
		assert.ok(hasColumns("name  id\n----  --\na     1"));
		assert.ok(!hasColumns("# Title\n---\ntext"));
		assert.ok(isErrorLine("src/a.ts(3,4): error TS1: no"));
		assert.ok(isErrorLine("fatal: not a git repository"));
		assert.ok(!isErrorLine("0 errors found, error handling works"));
		assert.deepStrictEqual(lineFile("src/a.ts:12: const x"), { target: "src/a.ts#L12", label: "src/a.ts:12", rest: ": const x" });
		assert.strictEqual(lineFile("C:\\work\\a.ts:7:3 error")?.target, "C:\\work\\a.ts#L7");
		assert.deepStrictEqual(lineFile("src/a.ts(3,7): error TS1"), { target: "src/a.ts#L3", label: "src/a.ts(3,7)", rest: ": error TS1" });
		assert.strictEqual(lineFile("2027-01-02 11:08:41"), undefined);
		assert.strictEqual(lineFile("src/a.ts"), undefined);
		assert.strictEqual(lineFile("src/a.ts", true)?.target, "src/a.ts");
	});

	test("edits show only what changed, other input its named values", () => {
		assert.deepStrictEqual(replacementDiff("a\nb\nc\nold\nd", "a\nb\nc\nnew\nd").map(line => `${line.kind[0]}${line.text}`), ["sb", "sc", "rold", "anew", "sd"]);
		assert.strictEqual(fileEdits("replace_string_in_file", { filePath: "a.ts" }), undefined);
		assert.deepStrictEqual(fileEdits("create_file", { filePath: "a.ts", content: "x\n" }), [{ file: "a.ts", lines: [{ kind: "added", text: "x" }] }]);
		assert.deepStrictEqual(inputFields({ filePath: "a.ts", startLine: 3, endLine: 9 }), [{ name: "file", value: "a.ts:3–9", files: [{ target: "a.ts#L3", label: "a.ts:3–9" }] }]);
		assert.deepStrictEqual(inputFields({ query: "x", isRegexp: true, none: undefined, names: ["a", "b"] }).map(field => `${field.name}=${field.value}`), ["query=x", "isRegexp=true", "names=a, b"]);
	});
});

suite("Live commands", () => {
	const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
	const fake = (id: string, callId: string | undefined): { command: TerminalCommand; interrupts: () => number; text: (value: string) => void } => {
		let interrupts = 0;
		let output = "";
		return {
			command: {
				id, command: "npm test", terminalName: "Chat", startedAt: 5, origin: { chatId: "chat-1", ...(callId ? { callId } : {}) },
				output: max => output.slice(-max), interrupt: () => { interrupts++; },
			},
			interrupts: () => interrupts,
			text: value => { output = value; },
		};
	};

	test("a command shows once it runs for a while, merges its output and keeps its end", async () => {
		const live = new LiveCommands({ delayMs: 20, everyMs: 20 });
		const changes: LiveCommandChange[] = [];
		live.onChange(change => changes.push(change));
		const quick = fake("1", "call-quick");
		live.started(quick.command);
		live.ended("1", { exitCode: 0, durationMs: 1 });
		const slow = fake("2", "call-slow");
		live.started(slow.command);
		live.started(fake("3", undefined).command);
		assert.deepStrictEqual(live.list("chat-1"), []);
		await wait(60);
		assert.deepStrictEqual(changes.map(change => change.command.callId), ["call-slow"], "neither a quick command nor a subagent's");

		for (const text of ["a", "ab", "abc"]) {
			slow.text(text);
			live.output("2");
		}
		await wait(60);
		assert.deepStrictEqual(changes.map(change => change.command.output), ["", "abc"]);
		assert.strictEqual(live.stop("another", "call-slow"), false);
		assert.strictEqual(live.stop("chat-1", "call-slow"), true);
		assert.strictEqual(slow.interrupts(), 1);
		live.ended("2", { exitCode: 130, durationMs: 90 });
		assert.deepStrictEqual(live.list("chat-1"), [{ callId: "call-slow", startedAt: 5, output: "abc", ended: { exitCode: 130, durationMs: 90 } }]);
		assert.strictEqual(live.stop("chat-1", "call-slow"), false, "it is over");
		live.dispose();
	});
});
