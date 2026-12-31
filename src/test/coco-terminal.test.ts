import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { CLEAR_INPUT_SETTLE_MS, CocoTerminalManager, collapseProgress, directoryForCd, looksLikeInputPrompt, POWERSHELL_PREPARE_COMMAND, POWERSHELL_UTF8_COMMAND, shellClearInputSequence, shellPrepareCommand, TERMINAL_RG_MAX_COLUMNS, writeTerminalRipgrepConfig, type CocoTerminalHost, type CocoTerminalRunInput, type CocoTerminalSnapshot, type TerminalCommand } from "../coco/terminal-manager";
import { createChatTerminalTools, formatTerminalSnapshot } from "../chat/tools/terminal-tools";
import { compileCommandLockRules, ResourceBusyError, ResourceLocks } from "../chat/resource-lock";
import type { ChatTrackedCommand } from "../chat/tools/types";
import { selectCocoChatTools } from "../coco/terminal-tools";
import { CocoTurnBridge } from "../coco/turn-bridge";

/** An execution whose output the test pushes; read() ends after finish(). */
function fakeExecution(command: string): { execution: vscode.TerminalShellExecution; push: (text: string) => void; finish: () => void } {
	const chunks: string[] = [];
	let ended = false, wake: (() => void) | undefined;
	const execution = {
		commandLine: { value: command, confidence: 2, isTrusted: true }, cwd: undefined,
		read: async function* () {
			while (!ended || chunks.length) {
				if (chunks.length) { yield chunks.shift()!; }
				else { await new Promise<void>(resolve => { wake = resolve; }); }
			}
		},
	} as vscode.TerminalShellExecution;
	return { execution, push: text => { chunks.push(text); wake?.(); }, finish: () => { ended = true; wake?.(); } };
}

class TerminalHost implements CocoTerminalHost, vscode.Disposable {
	readonly change = new vscode.EventEmitter<vscode.TerminalShellIntegrationChangeEvent>();
	readonly start = new vscode.EventEmitter<vscode.TerminalShellExecutionStartEvent>();
	readonly end = new vscode.EventEmitter<vscode.TerminalShellExecutionEndEvent>();
	readonly closed = new vscode.EventEmitter<vscode.Terminal>();
	readonly onDidChangeTerminalShellIntegration = this.change.event;
	readonly onDidStartTerminalShellExecution = this.start.event;
	readonly onDidEndTerminalShellExecution = this.end.event;
	readonly onDidCloseTerminal = this.closed.event;
	readonly terminals: Array<{ terminal: vscode.Terminal; options: vscode.TerminalOptions; calls: string[]; input: unknown[]; shown: boolean; shows: number; disposals: number }> = [];
	readonly commands: Array<{ execution: vscode.TerminalShellExecution; terminal: vscode.Terminal; push: (text: string) => void; finish: () => void }> = [];
	integrationEnabled = true;
	/** False: executeCommand fires no start event, like VS Code when it cannot match the shell's command line. */
	reportStart = true;

	createTerminal(options: vscode.TerminalOptions): vscode.Terminal {
		const entry = { terminal: undefined as unknown as vscode.Terminal, options, calls: [] as string[], input: [] as unknown[], shown: false, shows: 0, disposals: 0 };
		const integration = {
			cwd: typeof options.cwd === "string" ? vscode.Uri.file(options.cwd) : options.cwd,
			executeCommand: (command: string) => {
				entry.calls.push(command);
				const { execution, push, finish } = fakeExecution(command);
				this.commands.push({ execution, terminal: entry.terminal, push, finish });
				if (this.reportStart) { this.start.fire({ terminal: entry.terminal, shellIntegration: integration, execution }); }
				return execution;
			},
		} as vscode.TerminalShellIntegration;
		entry.terminal = {
			processId: Promise.resolve(4_242),
			name: options.name, shellIntegration: this.integrationEnabled ? integration : undefined,
			show: () => { entry.shown = true; entry.shows++; }, sendText: (text: string, newLine: boolean) => entry.input.push({ text, newLine }),
			dispose: () => {
				entry.disposals++;
				this.commands.filter(command => command.terminal === entry.terminal).forEach(command => command.finish());
				this.closed.fire(entry.terminal);
			},
		} as unknown as vscode.Terminal;
		this.terminals.push(entry);
		return entry.terminal;
	}

	complete(index: number, exitCode = 0): void {
		const command = this.commands[index];
		command.finish();
		this.end.fire({ terminal: command.terminal, shellIntegration: command.terminal.shellIntegration!, execution: command.execution, exitCode });
	}

	/** Polls until the next execution exists, so a test never assumes event timing. */
	async next(count: number): Promise<void> {
		for (let attempt = 0; attempt < 400 && this.commands.length < count; attempt++) {
			await new Promise<void>(resolve => setTimeout(resolve, 10));
		}
	}

	dispose(): void { this.commands.forEach(command => command.finish()); this.change.dispose(); this.start.dispose(); this.end.dispose(); this.closed.dispose(); }
}

suite("Terminal output helpers", () => {
	test("recognizes prompts conservatively", () => {
		for (const line of ["Proceed (y/n) ", "Continue [Y/n]", "Confirm [y/N]", "Proceed (yes/no)", "Password:", "Enter passphrase for key:", "Press Enter", "press any key", "Continue? ", "Are you sure", "Select (y)", "? Choose an option", "Enter your name:"]) {
			assert.ok(looksLikeInputPrompt(line), line);
		}
		for (const line of ["Compiling...", "Done:", "https://example.com/", "Errors:", "Enter:"]) {
			assert.ok(!looksLikeInputPrompt(line), line);
		}
	});

	test("collapses redraws and consecutive repeated lines", () => {
		assert.strictEqual(collapseProgress("10%\r20%\r100%\n"), "100%\n");
		assert.strictEqual(collapseProgress("one\r\ntwo\r\n"), "one\r\ntwo\r\n");
		assert.strictEqual(collapseProgress("⠋ Loading\r⠙ Loading\r✔ Loaded\n"), "✔ Loaded\n");
		assert.strictEqual(collapseProgress("one\r\r"), "one");
		assert.strictEqual(collapseProgress("a\na\na\nb\nb\n"), "a\n… (repeated 3 times)\nb\nb\n");
	});
});

async function waitUntil(condition: () => boolean, message: string): Promise<void> {
	for (let attempt = 0; attempt < 300 && !condition(); attempt++) {
		await new Promise<void>(resolve => setTimeout(resolve, 10));
	}
	assert.ok(condition(), message);
}

interface RecordedCommands {
	started: TerminalCommand[];
	outputs: Array<{ id: string; text: string }>;
	ended: Array<{ id: string; end: { exitCode?: number; durationMs: number } }>;
	subscription: vscode.Disposable;
}

function recordCommands(manager: CocoTerminalManager): RecordedCommands {
	const started: TerminalCommand[] = [];
	const outputs: Array<{ id: string; text: string }> = [];
	const ended: Array<{ id: string; end: { exitCode?: number; durationMs: number } }> = [];
	const subscription = manager.onCommand({
		started: command => { started.push(command); },
		output: (id, text) => { outputs.push({ id, text }); },
		ended: (id, end) => { ended.push({ id, end }); },
	});
	return { started, outputs, ended, subscription };
}

suite("Coco interactive terminals", () => {
	let host: TerminalHost, manager: CocoTerminalManager, source: vscode.CancellationTokenSource;
	const temporaryDirectories: string[] = [];
	const temporaryDirectory = (prefix: string): string => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		temporaryDirectories.push(directory);
		return directory;
	};
	setup(() => { host = new TerminalHost(); manager = new CocoTerminalManager(host, 20); source = new vscode.CancellationTokenSource(); });
	teardown(() => {
		manager.dispose(); host.dispose(); source.dispose();
		for (const directory of temporaryDirectories.splice(0)) { fs.rmSync(directory, { recursive: true, force: true }); }
	});

	test("cleans a title split between output chunks", async () => {
		const pending = manager.run({ command: "output", timeoutMs: 2_000 }, source.token);
		await host.next(1);
		host.commands[0].push("before\u001b]0;C:\\Program Files\\");
		host.commands[0].push("pwsh.exe\u001b");
		host.commands[0].push("\\after");
		host.complete(0);
		assert.strictEqual((await pending).output, "beforeafter");
	});

	test("drops an unfinished title when the output stream throws", async () => {
		host.reportStart = false;
		const pending = manager.run({ command: "work", timeoutMs: 2_000 }, source.token);
		await host.next(1);
		const terminal = host.commands[0].terminal;
		const failed = {
			commandLine: { value: "work", confidence: 2, isTrusted: true }, cwd: undefined,
			read: async function* () { yield "visible\u001b]unfinished"; throw new Error("stream failed"); },
		} as vscode.TerminalShellExecution;
		host.start.fire({ terminal, shellIntegration: terminal.shellIntegration!, execution: failed });
		host.end.fire({ terminal, shellIntegration: terminal.shellIntegration!, execution: failed, exitCode: 0 });
		const result = await pending;
		assert.strictEqual(result.output, "visible");
		assert.match(result.outputError ?? "", /stopped providing terminal output/);
	});

	test("tracks a command's final output and time after terminal reuse", async () => {
		manager.dispose();
		let now = 1_000;
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { now: () => now });
		const first = await manager.run({ command: "first", timeoutMs: 0 }, source.token);
		assert.strictEqual(first.startedAt, 1_000);
		const finished = manager.whenFinished(first.terminalId, undefined, 4);
		const withoutOutput = manager.whenFinished(first.terminalId, undefined, 0);
		assert.ok(finished);
		assert.ok(withoutOutput);
		assert.strictEqual(manager.whenFinished("missing"), undefined);
		now = 2_000;
		const current = await manager.read(first.terminalId);
		assert.strictEqual(current.durationMs, 1_000);
		assert.match(formatTerminalSnapshot(current, 100), /running for 1.0 s/);
		host.commands[0].push("123456");
		now = 5_200;
		host.complete(0, 7);
		await manager.read(first.terminalId, 500);
		const second = manager.run({ command: "second", terminalId: first.terminalId, timeoutMs: 0 }, source.token);
		await host.next(2);
		const result = await finished;
		assert.strictEqual(result.state, "completed");
		assert.strictEqual(result.exitCode, 7);
		assert.strictEqual(result.startedAt, 1_000);
		assert.strictEqual(result.durationMs, 4_200);
		assert.strictEqual(result.output, "3456");
		assert.strictEqual(result.truncated, true);
		assert.strictEqual((await withoutOutput).output, "");
		assert.strictEqual((await withoutOutput).truncated, true);
		assert.strictEqual((await second).state, "running");
		host.complete(1);
	});

	test("resolves tracking when a running terminal closes", async () => {
		manager.dispose();
		let now = 10_000;
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { now: () => now });
		const running = await manager.run({ command: "work", timeoutMs: 0 }, source.token);
		host.commands[0].push("partial output");
		await new Promise<void>(resolve => setImmediate(resolve));
		const finished = manager.whenFinished(running.terminalId, undefined, 6);
		assert.ok(finished);
		now = 12_500;
		manager.kill(running.terminalId);
		const closed = await finished;
		assert.strictEqual(closed.state, "closed");
		assert.strictEqual(closed.durationMs, 2_500);
		assert.strictEqual(closed.output, "output");
		assert.strictEqual(closed.truncated, true);
		assert.strictEqual(manager.whenFinished(running.terminalId), undefined);
	});

	test("finishes tracking on close even while completed output is still draining", async () => {
		const running = await manager.run({ command: "work", timeoutMs: 0 }, source.token);
		const finished = manager.whenFinished(running.terminalId);
		assert.ok(finished);
		const command = host.commands[0];
		host.end.fire({ terminal: command.terminal, shellIntegration: command.terminal.shellIntegration!, execution: command.execution, exitCode: 0 });
		host.closed.fire(command.terminal);
		const result = await Promise.race([finished, new Promise<undefined>(resolve => setTimeout(resolve, 200))]);
		assert.ok(result, "closing the terminal should release the completion promise");
		assert.strictEqual(result.state, "completed");
		assert.strictEqual(result.exitCode, 0);
		command.finish();
	});

	test("tracks a sync command that asks for input", async () => {
		manager.dispose();
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { promptQuietMs: 25 });
		const tracked: ChatTrackedCommand[] = [];
		const run = createChatTerminalTools({ manager, rules: () => [], isTrusted: () => true })[0];
		const pending = run.invoke({ command: "ask", timeoutMs: 2_000 }, source.token, { trackCommand: command => tracked.push(command) });
		await host.next(1);
		host.commands[0].push("Proceed [y/N] ");
		assert.match(String(await pending), /waiting for input/);
		assert.strictEqual(tracked.length, 1);
		assert.strictEqual(tracked[0].hold, false);
		host.complete(0);
		await tracked[0].finished;
	});

	test("uses background hold defaults and caps", async () => {
		const running = { terminalId: "term", terminalName: "Chat", state: "running" as const, startedAt: 42, durationMs: 0, output: "", truncated: false };
		const calls: unknown[][] = [];
		const fake = {
			run: async () => running,
			read: async () => running,
			send: () => running,
			kill: () => running,
			whenFinished: (id: string, owner?: string, maxChars?: number) => {
				calls.push([id, owner, maxChars]);
				return Promise.resolve({ ...running, state: "completed" as const });
			},
		};
		const tracked: ChatTrackedCommand[] = [];
		const run = createChatTerminalTools({ manager: fake, rules: () => [], isTrusted: () => true })[0];
		const context = { terminalOwner: { id: "owner", label: "Chat" }, trackCommand: (command: ChatTrackedCommand) => tracked.push(command) };
		await run.invoke({ command: "first", mode: "background" }, source.token, context);
		await run.invoke({ command: "second", mode: "background", timeoutMs: 4_000_000 }, source.token, context);
		assert.deepStrictEqual(tracked.map(command => [command.hold, command.holdMs]), [[true, 1_800_000], [true, 3_600_000]]);
		assert.deepStrictEqual(calls, [["term", "owner", 2_000], ["term", "owner", 2_000]]);
	});

	test("reports completed and closed results from every terminal tool", async () => {
		const completed = { terminalId: "term", terminalName: "Chat", state: "completed" as const, output: "", truncated: false };
		const fake = {
			run: async () => completed,
			read: async () => completed,
			send: () => completed,
			kill: () => ({ ...completed, state: "closed" as const }),
		};
		const reports: string[] = [];
		const tools = new Map(createChatTerminalTools({ manager: fake, rules: () => [], isTrusted: () => true }).map(tool => [tool.name, tool]));
		const context = { commandReported: (terminalId: string) => reports.push(terminalId) };
		await tools.get("run_in_terminal")!.invoke({ command: "done" }, source.token, context);
		await tools.get("read_terminal")!.invoke({ terminalId: "term" }, source.token, context);
		await tools.get("send_to_terminal")!.invoke({ terminalId: "term", text: "y" }, source.token, context);
		await tools.get("send_to_terminal")!.invoke({ terminalId: "term", interrupt: true }, source.token, context);
		await tools.get("kill_terminal")!.invoke({ terminalId: "term" }, source.token, context);
		assert.deepStrictEqual(reports, ["term", "term", "term", "term", "term"]);
	});

	test("tracks background, async and expired sync tool calls", async () => {
		manager.dispose();
		let now = 1_000;
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { now: () => now });
		const tracked: ChatTrackedCommand[] = [];
		const reported: string[] = [];
		const tools = new Map(createChatTerminalTools({ manager, rules: () => [], isTrusted: () => true }).map(tool => [tool.name, tool]));
		const context = { terminalOwner: { id: "owner", label: "Chat" }, trackCommand: (command: ChatTrackedCommand) => tracked.push(command), commandReported: (id: string) => reported.push(id) };
		const background = tools.get("run_in_terminal")!.invoke({ command: "build", mode: "background", timeoutMs: 125_000 }, source.token, context);
		await host.next(1);
		const text = await background;
		assert.strictEqual(typeof text, "string");
		assert.match(String(text), /background[\s\S]*later tool result[\s\S]*3600000[\s\S]*Do not start it again/);
		assert.strictEqual(tracked[0].hold, true);
		assert.strictEqual(tracked[0].holdMs, 125_000);
		assert.strictEqual(tracked[0].command, "build");
		assert.strictEqual(tracked[0].startedAt, 1_000);
		host.commands[0].push("build output");
		now = 3_000;
		host.complete(0, 5);
		assert.deepStrictEqual(await tracked[0].finished, { state: "completed", exitCode: 5, durationMs: 2_000, output: "build output", truncated: false });
		const read = await tools.get("read_terminal")!.invoke({ terminalId: tracked[0].terminalId }, source.token, context);
		assert.match(String(read), /State: completed, exit code 5\nTime: started .*, took 2.0 s/);
		assert.deepStrictEqual(reported, [tracked[0].terminalId]);

		const asyncRun = tools.get("run_in_terminal")!.invoke({ command: "watch", mode: "async" }, source.token, context);
		await host.next(2);
		await asyncRun;
		assert.strictEqual(tracked[1].hold, false);
		assert.strictEqual(tracked[1].holdMs, 1_800_000);
		host.complete(1);
		await tracked[1].finished;

		const sync = await tools.get("run_in_terminal")!.invoke({ command: "slow", mode: "sync", timeoutMs: 0 }, source.token, context);
		assert.match(String(sync), /still running.*600000/);
		assert.strictEqual(tracked[2].hold, false);
		assert.strictEqual(tracked[2].holdMs, 1_800_000);
		host.complete(2);
		await tracked[2].finished;
	});

	test("passes long read waits to the manager and stops waiting when the command ends", async () => {
		const running = await manager.run({ command: "build", timeoutMs: 0 }, source.token);
		const internals = manager as unknown as { waitForPrompt(command: unknown, ms: number, token?: vscode.CancellationToken): Promise<boolean> };
		const original = internals.waitForPrompt.bind(manager);
		const observedWaits: number[] = [];
		internals.waitForPrompt = (command, ms, token) => { observedWaits.push(ms); return original(command, ms, token); };
		const pending = manager.read(running.terminalId, 600_000);
		const capped = manager.read(running.terminalId, 4_000_000);
		assert.deepStrictEqual(observedWaits, [600_000, 3_600_000]);
		host.complete(0);
		assert.strictEqual((await pending).state, "completed");
		assert.strictEqual((await capped).state, "completed");
	});

	test("detects a quiet prompt in sync and read waits while keeping the command busy", async () => {
		manager.dispose();
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { promptQuietMs: 50 });
		const pending = manager.run({ command: "ask", timeoutMs: 2_000 }, source.token);
		await host.next(1);
		host.commands[0].push("Proceed [y/N] ");
		const prompt = await pending;
		assert.strictEqual(prompt.state, "waiting for input");
		assert.match(prompt.output, /Proceed/);
		await assert.rejects(manager.run({ command: "another", terminalId: prompt.terminalId }, source.token), /busy/);
		manager.send(prompt.terminalId, "y");
		assert.strictEqual((await manager.read(prompt.terminalId, 80)).state, "running");
		host.commands[0].push("\nEnter a value:");
		const read = await manager.read(prompt.terminalId, 1_000);
		assert.strictEqual(read.state, "waiting for input");
		host.complete(0);
		assert.strictEqual((await manager.read(prompt.terminalId)).state, "completed");
	});

	test("adopts the execution that started when VS Code could not match the sent command line", async () => {
		manager.dispose();
		const logs: string[] = [];
		manager = new CocoTerminalManager(host, 20, event => logs.push(event), "Chat");
		host.reportStart = false;
		const pending = manager.run({ command: "Write-Output \"проверка\"", timeoutMs: 2_000 }, source.token);
		await host.next(1);
		const terminal = host.commands[0].terminal;
		// PowerShell in code page 437 reports the Cyrillic text as question marks.
		const reported = fakeExecution("Write-Output \"????????\"");
		host.start.fire({ terminal, shellIntegration: terminal.shellIntegration!, execution: reported.execution });
		reported.push("проверка\r\n");
		reported.finish();
		host.end.fire({ terminal, shellIntegration: terminal.shellIntegration!, execution: reported.execution, exitCode: 0 });
		const result = await pending;
		assert.strictEqual(result.state, "completed");
		assert.strictEqual(result.exitCode, 0);
		assert.match(result.output, /проверка/);
		assert.strictEqual(result.strayInput, undefined);
		assert.ok(logs.includes("coco.terminal.execution_adopted"));
		// The terminal is idle again, and a matched command is not adopted twice.
		host.reportStart = true;
		const next = manager.run({ command: "next", terminalId: result.terminalId, timeoutMs: 2_000 }, source.token);
		await host.next(2); host.complete(1);
		assert.strictEqual((await next).state, "completed");
		assert.strictEqual(logs.filter(event => event === "coco.terminal.execution_adopted").length, 1);
	});

	test("runs the preparation command once per terminal, before its first command, and hides its output", async () => {
		manager.dispose();
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { prepareCommand: () => "prepare" });
		const first = manager.run({ command: "first", timeoutMs: 2_000 }, source.token);
		await host.next(1);
		host.commands[0].push("prepare output");
		host.complete(0);
		await host.next(2);
		host.commands[1].push("first output");
		host.complete(1);
		const result = await first;
		assert.strictEqual(result.output, "first output");
		const second = manager.run({ command: "second", terminalId: result.terminalId, timeoutMs: 2_000 }, source.token);
		await host.next(3); host.complete(2);
		await second;
		assert.deepStrictEqual(host.terminals[0].calls, ["prepare", "first", "second"]);
	});

	test("prepares PowerShell on Windows with an ASCII prepare command and leaves other shells alone", () => {
		assert.strictEqual(shellPrepareCommand("pwsh", "win32"), POWERSHELL_PREPARE_COMMAND);
		assert.strictEqual(shellPrepareCommand("C:\\Program Files\\PowerShell\\7\\pwsh.exe", "win32"), POWERSHELL_PREPARE_COMMAND);
		assert.strictEqual(shellPrepareCommand("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "win32"), POWERSHELL_PREPARE_COMMAND);
		assert.strictEqual(shellPrepareCommand("gitbash", "win32"), undefined);
		assert.strictEqual(shellPrepareCommand("C:\\Program Files\\Git\\bin\\bash.exe", "win32"), undefined);
		assert.strictEqual(shellPrepareCommand("pwsh", "linux"), undefined);
		assert.strictEqual(shellPrepareCommand(undefined, "win32"), undefined);
		assert.strictEqual(POWERSHELL_PREPARE_COMMAND,
			`${POWERSHELL_UTF8_COMMAND}; if (Get-Command Set-PSReadLineKeyHandler -ErrorAction Ignore) { try { Set-PSReadLineKeyHandler -Chord 'Ctrl+Shift+F12' -Function RevertLine } catch {}; try { Set-PSReadLineKeyHandler -Chord ('Ctrl+' + [char]0x441) -Function CancelLine } catch {} }`);
		assert.match(POWERSHELL_PREPARE_COMMAND, /^[\x20-\x7e]+$/);
		assert.strictEqual(shellClearInputSequence("pwsh", "win32"), "\x1b[24;6~");
		assert.strictEqual(shellClearInputSequence("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "win32"), "\x1b[24;6~");
		assert.strictEqual(shellClearInputSequence("gitbash", "win32"), undefined);
		assert.strictEqual(shellClearInputSequence("pwsh", "linux"), undefined);
		assert.strictEqual(shellClearInputSequence(undefined, "win32"), undefined);
	});

	test("clears the prompt line before every command, but not before the prepare command", async () => {
		manager.dispose();
		assert.strictEqual(CLEAR_INPUT_SETTLE_MS, 150);
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", {
			prepareCommand: () => "prepare",
			clearInput: () => "\x1b[24;6~",
		});
		const first = manager.run({ command: "first", timeoutMs: 2_000 }, source.token);
		await host.next(1);
		assert.deepStrictEqual(host.terminals[0].input, [], "no clear sequence before the prepare command");
		host.complete(0);
		await host.next(2);
		assert.deepStrictEqual(host.terminals[0].input, [{ text: "\x1b[24;6~", newLine: false }]);
		host.complete(1);
		const result = await first;
		const second = manager.run({ command: "second", terminalId: result.terminalId, timeoutMs: 2_000 }, source.token);
		await host.next(3);
		assert.deepStrictEqual(host.terminals[0].input, [
			{ text: "\x1b[24;6~", newLine: false },
			{ text: "\x1b[24;6~", newLine: false },
		]);
		host.complete(2);
		await second;
		assert.deepStrictEqual(host.terminals[0].calls, ["prepare", "first", "second"]);
	});

	test("does not send a clear sequence when clearInput returns undefined", async () => {
		manager.dispose();
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", {
			prepareCommand: () => "prepare",
			clearInput: () => undefined,
		});
		const pending = manager.run({ command: "first", timeoutMs: 2_000 }, source.token);
		await host.next(1); host.complete(0);
		await host.next(2); host.complete(1);
		await pending;
		assert.deepStrictEqual(host.terminals[0].input, []);
		assert.deepStrictEqual(host.terminals[0].calls, ["prepare", "first"]);
	});

	test("clears the prompt line before the cd of a directory change and before the command", async () => {
		const cwd = temporaryDirectory("coco-clear-cd-"), otherCwd = path.resolve("coco-clear-other");
		manager.dispose();
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", {
			prepareCommand: () => "prepare",
			clearInput: () => "clear",
		});
		const first = manager.run({ command: "first", cwd, timeoutMs: 2_000 }, source.token);
		await host.next(1); host.complete(0);
		await host.next(2); host.complete(1);
		const result = await first;
		Object.assign(host.terminals[0].terminal.shellIntegration!, { cwd: vscode.Uri.file(otherCwd) });
		const moved = manager.run({ command: "moved", cwd, timeoutMs: 2_000 }, source.token);
		await host.next(3);
		assert.deepStrictEqual(host.terminals[0].calls, ["prepare", "first", `cd "${cwd}"`]);
		host.complete(2);
		await host.next(4); host.complete(3);
		await moved;
		assert.deepStrictEqual(host.terminals[0].calls, ["prepare", "first", `cd "${cwd}"`, "moved"]);
		assert.deepStrictEqual(host.terminals[0].input, [
			{ text: "clear", newLine: false },
			{ text: "clear", newLine: false },
			{ text: "clear", newLine: false },
		]);
		assert.strictEqual((await manager.read(result.terminalId)).state, "completed");
	});

	test("reports stray input in front of a command and in the formatted snapshot", async () => {
		manager.dispose();
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		manager = new CocoTerminalManager(host, 20, (event, data) => logs.push({ event, data }), "Chat");
		host.reportStart = false;
		const pending = manager.run({ command: "echo ok\necho more", timeoutMs: 2_000 }, source.token);
		await host.next(1);
		const terminal = host.commands[0].terminal;
		const reported = fakeExecution("сecho ok");
		host.start.fire({ terminal, shellIntegration: terminal.shellIntegration!, execution: reported.execution });
		reported.push("ok\r\n");
		reported.finish();
		host.end.fire({ terminal, shellIntegration: terminal.shellIntegration!, execution: reported.execution, exitCode: 0 });
		const result = await pending;
		assert.strictEqual(result.state, "completed");
		assert.strictEqual(result.strayInput, "с");
		const formatted = formatTerminalSnapshot(result, 12_000);
		const note = `Note: the shell received "с" in front of this command (input left in the terminal), so its first statement probably failed. Check the output; run the command again if needed — the input line is cleared before every command.`;
		assert.ok(formatted.includes(note), formatted);
		assert.ok(formatted.indexOf("State: completed, exit code 0") < formatted.indexOf(note), "the note follows the State line");
		const adopted = logs.find(entry => entry.event === "coco.terminal.execution_adopted");
		assert.strictEqual(adopted?.data.strayInput, "с");

		const capped = manager.run({ command: "echo next", terminalId: result.terminalId, timeoutMs: 2_000 }, source.token);
		await host.next(2);
		const secondTerminal = host.commands[1].terminal;
		const secondReported = fakeExecution("x".repeat(50) + "echo next");
		host.start.fire({ terminal: secondTerminal, shellIntegration: secondTerminal.shellIntegration!, execution: secondReported.execution });
		secondReported.push("next\r\n");
		secondReported.finish();
		host.end.fire({ terminal: secondTerminal, shellIntegration: secondTerminal.shellIntegration!, execution: secondReported.execution, exitCode: 0 });
		const secondResult = await capped;
		assert.strictEqual(secondResult.strayInput, "x".repeat(40));
	});

	test("reports a command the shell never started, and Ctrl+C frees the terminal", async () => {
		manager.dispose();
		let now = 0;
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { now: () => now });
		host.reportStart = false;
		const sent = await manager.run({ command: "echo \"unbalanced", timeoutMs: 0 }, source.token);
		assert.strictEqual(sent.state, "running");
		assert.strictEqual(sent.notStarted, undefined);
		now = 6_000;
		assert.strictEqual((await manager.read(sent.terminalId)).notStarted, true);
		const stopped = manager.send(sent.terminalId, "\u0003", false);
		assert.strictEqual(stopped.state, "completed");
		assert.match(stopped.outputError ?? "", /never started/);
		host.reportStart = true;
		const next = manager.run({ command: "echo fixed", terminalId: sent.terminalId, timeoutMs: 2_000 }, source.token);
		await host.next(2); host.complete(1);
		assert.strictEqual((await next).state, "completed");
	});

	test("unknown IDs show only the owner's live terminals and explain kills", async () => {
		const a = await manager.run({ command: "alpha", owner: "a", timeoutMs: 0 }, source.token);
		const b = await manager.run({ command: "beta", owner: "b", timeoutMs: 0 }, source.token);
		await assert.rejects(manager.read("missing", 0, 100, undefined, "a"), error => {
			const message = String(error);
			assert.ok(message.includes(a.terminalId)); assert.ok(!message.includes(b.terminalId));
			return true;
		});
		host.commands[0].push("final output");
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.strictEqual((await manager.read(b.terminalId, 0, 100, undefined, "a")).state, "running");
		manager.kill(a.terminalId, "a");
		const closed = await manager.read(a.terminalId, 0, 100, undefined, "a");
		assert.strictEqual(closed.state, "closed");
		assert.strictEqual(closed.output, "final output");
		// Simulate the manager's pruning of an old closed session.
		(manager as unknown as { sessions: Map<string, unknown> }).sessions.delete(a.terminalId);
		await assert.rejects(manager.read(a.terminalId, 0, 100, undefined, "b"), /closed by kill_terminal/);
		await assert.rejects(manager.read("missing", 0, 100, undefined, "none"), /No terminals are open; run_in_terminal opens one/);
	});

	test("terminal owners reuse only their own idle shells and use owner labels", async () => {
		const first = manager.run({ command: "first", owner: "a", ownerLabel: "Chat" }, source.token);
		await host.next(1); host.complete(0);
		const a = await first;
		const second = manager.run({ command: "second", owner: "b", ownerLabel: "Subagent: test" }, source.token);
		await host.next(2); host.complete(1);
		const b = await second;
		assert.notStrictEqual(a.terminalId, b.terminalId);
		assert.strictEqual(host.terminals[1].options.name, "Subagent: test 2");
		const third = manager.run({ command: "third", owner: "a" }, source.token);
		await host.next(3); host.complete(2);
		assert.strictEqual((await third).terminalId, a.terminalId);
	});

	test("terminal owners replace quiet expired sync commands and close only eligible terminals", async () => {
		manager.dispose();
		const logs: string[] = [];
		manager = new CocoTerminalManager(host, 20, event => logs.push(event), "Chat", { hungQuietMs: 0 });
		const hung = await manager.run({ command: "hung", owner: "a", timeoutMs: 0 }, source.token);
		const replacement = manager.run({ command: "replacement", owner: "a", timeoutMs: 0 }, source.token);
		await host.next(2);
		assert.strictEqual((await manager.read(hung.terminalId)).state, "closed");
		assert.ok(logs.includes("coco.terminal.replace_hung"));
		await replacement;
		const other = manager.run({ command: "other", owner: "b" }, source.token);
		await host.next(3); host.complete(2); await other;
		assert.strictEqual(manager.closeOwner("a"), 1);
		assert.strictEqual(manager.closeOwner("b"), 1);
	});

	test("terminal owner limit keeps recent sync and async commands", async () => {
		manager.dispose();
		let now = 0;
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { maxPerOwner: 2, hungQuietMs: 100, now: () => now });
		await manager.run({ command: "sync", owner: "a", timeoutMs: 0 }, source.token);
		now = 50;
		host.commands[0].push("recent");
		await new Promise<void>(resolve => setImmediate(resolve));
		const asyncRun = manager.run({ command: "server", owner: "a", mode: "async" }, source.token);
		await host.next(2);
		await asyncRun;
		await assert.rejects(manager.run({ command: "third", owner: "a" }, source.token), /read_terminal.*send_to_terminal.*kill_terminal/s);
		assert.strictEqual(host.terminals.length, 2);
		assert.strictEqual(manager.closeOwner("a"), 0);
		now = 200;
		assert.strictEqual(manager.closeOwner("a"), 1);
		assert.strictEqual(manager.closeOwner("a"), 0);
	});

	test("a terminal busy with an untracked execution becomes hung after hungQuietMs", async () => {
		manager.dispose();
		let now = 0;
		const logs: string[] = [];
		manager = new CocoTerminalManager(host, 20, event => logs.push(event), "Chat", {
			maxPerOwner: 1, hungQuietMs: 1_000, now: () => now,
		});
		const firstPending = manager.run({ command: "first", owner: "a", timeoutMs: 2_000 }, source.token);
		await host.next(1);
		host.complete(0);
		const first = await firstPending;
		assert.strictEqual(first.state, "completed");
		const foreign = {} as vscode.TerminalShellExecution;
		host.start.fire({ terminal: host.terminals[0].terminal, shellIntegration: host.terminals[0].terminal.shellIntegration!, execution: foreign });
		now = 999;
		await assert.rejects(manager.run({ command: "before", owner: "a", newTerminal: true }, source.token), /All 1 Chat terminals are busy/);
		assert.strictEqual((await manager.read(first.terminalId)).state, "completed");
		assert.strictEqual(manager.closeOwner("a"), 0);
		now = 1_000;
		const replacementPending = manager.run({ command: "after", owner: "a", newTerminal: true, timeoutMs: 2_000 }, source.token);
		await host.next(2);
		assert.strictEqual((await manager.read(first.terminalId)).state, "closed");
		assert.ok(logs.includes("coco.terminal.replace_hung"));
		assert.strictEqual(host.terminals.length, 2);
		host.complete(1);
		const replacement = await replacementPending;
		assert.notStrictEqual(replacement.terminalId, first.terminalId);
		assert.strictEqual(replacement.state, "completed");
	});

	test("closeOwner closes a terminal hung on a foreign execution", async () => {
		manager.dispose();
		let now = 0;
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { hungQuietMs: 1_000, now: () => now });
		const pending = manager.run({ command: "first", owner: "a", timeoutMs: 2_000 }, source.token);
		await host.next(1); host.complete(0);
		const first = await pending;
		host.start.fire({ terminal: host.terminals[0].terminal, shellIntegration: host.terminals[0].terminal.shellIntegration!, execution: {} as vscode.TerminalShellExecution });
		now = 1_000;
		assert.strictEqual(manager.closeOwner("a"), 1);
		assert.strictEqual((await manager.read(first.terminalId)).state, "closed");
	});

	test("newTerminal at the owner limit closes the oldest idle terminal instead of throwing", async () => {
		manager.dispose();
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		manager = new CocoTerminalManager(host, 20, (event, data) => logs.push({ event, data }), "Chat", { maxPerOwner: 2 });
		const firstPending = manager.run({ command: "first", owner: "a", newTerminal: true, timeoutMs: 2_000 }, source.token);
		await host.next(1); host.complete(0);
		const first = await firstPending;
		const secondPending = manager.run({ command: "second", owner: "a", newTerminal: true, timeoutMs: 2_000 }, source.token);
		await host.next(2); host.complete(1);
		const second = await secondPending;
		const thirdPending = manager.run({ command: "third", owner: "a", newTerminal: true, timeoutMs: 2_000 }, source.token);
		await host.next(3);
		assert.strictEqual((await manager.read(first.terminalId)).state, "closed");
		assert.strictEqual((await manager.read(second.terminalId)).state, "completed");
		const replaced = logs.find(entry => entry.event === "coco.terminal.replace_idle");
		assert.strictEqual(replaced?.data.terminalId, first.terminalId);
		assert.strictEqual(host.terminals.length, 3);
		host.complete(2);
		const third = await thirdPending;
		assert.strictEqual(third.state, "completed");
		assert.notStrictEqual(third.terminalId, first.terminalId);
		assert.strictEqual(third.terminalName, "Chat 3");
	});

	test("agent terminals get a ripgrep config that cuts long lines and keeps the user's own", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-rg-"));
		try {
			const plain = writeTerminalRipgrepConfig(path.join(dir, "a"), undefined);
			assert.ok(plain);
			const lines = fs.readFileSync(plain, "utf8").split("\n").filter(line => line && !line.startsWith("#"));
			assert.deepStrictEqual(lines, [`--max-columns=${TERMINAL_RG_MAX_COLUMNS}`, "--max-columns-preview"]);

			const user = path.join(dir, "user-rc");
			fs.writeFileSync(user, "--smart-case\n--hidden\n");
			const merged = fs.readFileSync(writeTerminalRipgrepConfig(path.join(dir, "b"), user)!, "utf8");
			assert.match(merged, /^--smart-case\n--hidden\n#[^\n]*\n--max-columns=500\n--max-columns-preview\n$/);

			fs.writeFileSync(user, "-M\n2000\n");
			assert.strictEqual(fs.readFileSync(writeTerminalRipgrepConfig(path.join(dir, "c"), user)!, "utf8"), "-M\n2000\n", "the user's own limit wins");
			assert.ok(writeTerminalRipgrepConfig(path.join(dir, "d"), path.join(dir, "missing")), "an unreadable user config is skipped");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}

		const withEnv = new CocoTerminalManager(host, 20, undefined, "Chat", { env: { RIPGREP_CONFIG_PATH: "/tmp/rgrc" } });
		try {
			const pending = withEnv.run({ command: "rg x" }, source.token);
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.deepStrictEqual(host.terminals.at(-1)?.options.env, { GIT_PAGER: "cat", PAGER: "cat", RIPGREP_CONFIG_PATH: "/tmp/rgrc" });
			host.complete(host.commands.length - 1);
			await pending;
		} finally {
			withEnv.dispose();
		}
	});

	test("automatically reuses an idle shell after a failed command without a terminalId", async () => {
		const pending = manager.run({ command: "first" }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.strictEqual(host.terminals[0].options.location, vscode.TerminalLocation.Panel);
		assert.deepStrictEqual(host.terminals[0].options.env, { GIT_PAGER: "cat", PAGER: "cat" });
		assert.strictEqual(host.terminals[0].shows, 0, "agent terminals are never brought to the front");
		host.commands[0].push("\u001b[32mhello\u001b[0m\r\n"); host.complete(0, 7);
		const first = await pending;
		assert.strictEqual(first.exitCode, 7); assert.match(first.output, /hello/); assert.ok(!first.output.includes(String.fromCharCode(27)));
		const second = manager.run({ command: "second" }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve));
		host.commands[1].push("second output"); host.complete(1);
		const secondResult = await second;
		assert.strictEqual(secondResult.output, "second output");
		assert.strictEqual(secondResult.terminalId, first.terminalId);
		assert.strictEqual(host.terminals.length, 1); assert.deepStrictEqual(host.terminals[0].calls, ["first", "second"]);
		assert.strictEqual(host.terminals[0].shows, 0);
	});

	test("creates a separate shell only when explicitly requested and rejects conflicting selection", async () => {
		const firstCall = manager.run({ command: "first" }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve)); host.complete(0);
		const first = await firstCall;
		const secondCall = manager.run({ command: "separate", newTerminal: true }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve)); host.complete(1);
		const second = await secondCall;
		assert.notStrictEqual(second.terminalId, first.terminalId);
		await assert.rejects(manager.run({ command: "invalid", terminalId: first.terminalId, newTerminal: true }, source.token), /either terminalId or newTerminal/);
		assert.strictEqual(host.terminals.length, 2);
		const explicit = manager.run({ command: "select first", terminalId: first.terminalId }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve)); host.complete(2); await explicit;
		const automatic = manager.run({ command: "reuse last selected" }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve)); host.complete(3);
		assert.strictEqual((await automatic).terminalId, first.terminalId);
		assert.strictEqual(host.terminals.length, 2);
	});

	test("reserves terminal selection before awaiting shell initialization for concurrent calls", async () => {
		const first = manager.run({ command: "parallel first" }, source.token);
		const second = manager.run({ command: "parallel second" }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.strictEqual(host.terminals.length, 2);
		assert.deepStrictEqual(host.terminals[0].calls, ["parallel first"]);
		assert.deepStrictEqual(host.terminals[1].calls, ["parallel second"]);
		host.complete(0); host.complete(1);
		assert.notStrictEqual((await first).terminalId, (await second).terminalId);
	});

	test("enters a requested directory in the idle shell instead of opening another terminal", async () => {
		const cwd = temporaryDirectory("coco-test-first-");
		const otherCwd = path.resolve("coco-test-other");

		const first = manager.run({ command: "first", cwd }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve)); host.complete(0);
		const firstResult = await first;
		const matching = manager.run({ command: "matching", cwd }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve)); host.complete(1);
		assert.strictEqual((await matching).terminalId, firstResult.terminalId);
		// The user changed directory in that shell; the next request for the
		// original directory must reuse it by entering the directory, not open a tab.
		Object.assign(host.terminals[0].terminal.shellIntegration!, { cwd: vscode.Uri.file(otherCwd) });
		const different = manager.run({ command: "must start in requested cwd", cwd }, source.token);
		await host.next(3);
		assert.deepStrictEqual(host.terminals[0].calls, ["first", "matching", `cd "${cwd}"`]);
		host.complete(2);
		await host.next(4);
		host.commands[3].push("in requested directory"); host.complete(3);
		const differentResult = await different;
		assert.strictEqual(differentResult.terminalId, firstResult.terminalId);
		assert.strictEqual(host.terminals.length, 1, "no extra terminal for the same chat");
		assert.deepStrictEqual(host.terminals[0].calls, ["first", "matching", `cd "${cwd}"`, "must start in requested cwd"]);
		await assert.rejects(manager.run({ command: "wrong cwd", terminalId: firstResult.terminalId, cwd }, source.token), error => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /cwd does not match/);
			assert.ok(error.message.includes(vscode.Uri.file(otherCwd).fsPath));
			return true;
		});
	});

	test("only enters existing directories without shell-special characters", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "coco-cd-"));
		try {
			assert.strictEqual(directoryForCd(root), root);
			assert.strictEqual(directoryForCd(""), undefined);
			assert.strictEqual(directoryForCd(path.join(root, "missing")), undefined);
			assert.strictEqual(directoryForCd(`${root}\nrm -rf ~`), undefined, "a newline would run a second command in cmd");
			for (const special of ["$HOME", "`id`", "%PATH%", '"x']) {
				assert.strictEqual(directoryForCd(path.join(root, special)), undefined, special);
			}
			assert.strictEqual(directoryForCd(path.basename(root), path.dirname(root)), root, "relative paths resolve against the workspace");
			assert.strictEqual(directoryForCd(path.basename(root)), undefined, "no workspace means no relative cd");
			assert.strictEqual(directoryForCd(root + path.sep), root + path.sep + ".", "a trailing separator must not escape the quote");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	test("opens a new terminal instead of running cd for a directory that does not exist", async () => {
		const first = manager.run({ command: "first" }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve)); host.complete(0);
		const firstResult = await first;
		Object.assign(host.terminals[0].terminal.shellIntegration!, { cwd: vscode.Uri.file(path.resolve("coco-test-elsewhere")) });
		const missing = path.resolve("coco-test-missing\nwhoami");
		const moved = manager.run({ command: "run here", cwd: missing }, source.token);
		await host.next(2);
		host.complete(1);
		const movedResult = await moved;
		assert.deepStrictEqual(host.terminals[0].calls, ["first"], "no cd was sent to the reused shell");
		assert.notStrictEqual(movedResult.terminalId, firstResult.terminalId);
	});

	test("falls back to a new terminal when the shell cannot change directory", async () => {
		const cwd = temporaryDirectory("coco-test-target-"), otherCwd = path.resolve("coco-test-elsewhere");
		const first = manager.run({ command: "first" }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve)); host.complete(0);
		const firstResult = await first;
		Object.assign(host.terminals[0].terminal.shellIntegration!, { cwd: vscode.Uri.file(otherCwd) });
		const moved = manager.run({ command: "run here", cwd }, source.token);
		await host.next(2);
		host.complete(1, 1);
		await host.next(3);
		host.complete(2);
		const movedResult = await moved;
		assert.notStrictEqual(movedResult.terminalId, firstResult.terminalId);
		assert.strictEqual(host.terminals[1].options.cwd, cwd, "the replacement opens in the requested directory");
	});

	test("cancellation during the directory change does not create a replacement", async () => {
		const cwd = temporaryDirectory("coco-test-target-"), otherCwd = path.resolve("coco-test-elsewhere");
		const first = manager.run({ command: "first" }, source.token);
		await host.next(1); host.complete(0);
		await first;
		Object.assign(host.terminals[0].terminal.shellIntegration!, { cwd: vscode.Uri.file(otherCwd) });
		const moved = manager.run({ command: "must not run", cwd }, source.token);
		await host.next(2);
		source.cancel();
		await assert.rejects(moved, error => error instanceof vscode.CancellationError);
		assert.strictEqual(host.terminals.length, 1);
		assert.strictEqual(host.terminals[0].disposals, 1);
		assert.strictEqual(host.terminals[0].calls.length, 2);
	});

	test("cancellation closes the replacement and leaves a user's command in the original terminal", async () => {
		const cwd = temporaryDirectory("coco-test-target-"), otherCwd = path.resolve("coco-test-elsewhere");
		const first = manager.run({ command: "first" }, source.token);
		await host.next(1); host.complete(0);
		await first;
		Object.assign(host.terminals[0].terminal.shellIntegration!, { cwd: vscode.Uri.file(otherCwd) });
		const moved = manager.run({ command: "replacement command", cwd }, source.token);
		await host.next(2); host.complete(1, 1);
		await host.next(3);
		const manual = {} as vscode.TerminalShellExecution;
		host.start.fire({ terminal: host.terminals[0].terminal, shellIntegration: host.terminals[0].terminal.shellIntegration!, execution: manual });
		source.cancel();
		await assert.rejects(moved, error => error instanceof vscode.CancellationError);
		assert.strictEqual(host.terminals[0].disposals, 0);
		assert.strictEqual(host.terminals[1].disposals, 1);
		assert.deepStrictEqual(host.terminals[1].calls, ["replacement command"]);
	});

	test("creates a replacement after the user closes the idle terminal", async () => {
		const first = manager.run({ command: "first" }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve)); host.complete(0);
		const firstResult = await first;
		host.terminals[0].terminal.dispose();
		const second = manager.run({ command: "next command" }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve)); host.complete(1);
		assert.notStrictEqual((await second).terminalId, firstResult.terminalId);
		assert.strictEqual(host.terminals.length, 2);
	});

	test("manual terminal closure releases a pending synchronous command without restarting it", async () => {
		const pending = manager.run({ command: "long command" }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve));
		host.terminals[0].terminal.dispose();
		const closed = await pending;
		assert.strictEqual(closed.state, "closed"); assert.deepStrictEqual(host.terminals[0].calls, ["long command"]);
		await assert.rejects(manager.run({ command: "again", terminalId: closed.terminalId }, source.token), /closed/);
	});

	test("timeout retains the running terminal for input, reading and explicit termination", async () => {
		const running = await manager.run({ command: "interactive command", timeoutMs: 0 }, source.token);
		assert.strictEqual(running.state, "running");
		manager.send(running.terminalId, "answer", true);
		assert.deepStrictEqual(host.terminals[0].input, [{ text: "answer", newLine: true }]);
		const reading = manager.read(running.terminalId, 60_000);
		manager.kill(running.terminalId);
		assert.strictEqual((await reading).state, "closed");
		assert.deepStrictEqual(host.terminals[0].calls, ["interactive command"]);
	});

	test("chat cancellation closes its running terminal and rejects the tool wait", async () => {
		const pending = manager.run({ command: "long command" }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve));
		source.cancel();
		await assert.rejects(pending, error => error instanceof vscode.CancellationError);
		assert.deepStrictEqual(host.terminals[0].calls, ["long command"]);
	});

	test("shows a hidden terminal once when shell integration does not activate in time, then fails", async () => {
		manager.dispose();
		const logs: string[] = [];
		manager = new CocoTerminalManager(host, 20, event => logs.push(event), "Chat");
		host.integrationEnabled = false;
		await assert.rejects(manager.run({ command: "must not run" }, source.token), /shell integration.*No command was sent/);
		assert.deepStrictEqual(host.terminals[0].calls, []);
		assert.deepStrictEqual(host.terminals[0].input, []);
		assert.strictEqual(host.terminals[0].shows, 1);
		assert.ok(logs.includes("coco.terminal.shown_for_integration"));
	});

	test("does not interrupt another command or mix concurrent terminal output", async () => {
		const first = await manager.run({ command: "first", timeoutMs: 0 }, source.token);
		await assert.rejects(manager.run({ command: "overwrite", terminalId: first.terminalId }, source.token), /busy/);
		const second = await manager.run({ command: "second", timeoutMs: 0 }, source.token);
		host.commands[0].push("first output"); host.commands[1].push("second output");
		host.complete(0); host.complete(1);
		assert.strictEqual((await manager.read(first.terminalId)).output, "first output");
		assert.strictEqual((await manager.read(second.terminalId)).output, "second output");
		const manual = {} as vscode.TerminalShellExecution;
		host.start.fire({ terminal: host.terminals[0].terminal, shellIntegration: host.terminals[0].terminal.shellIntegration!, execution: manual });
		await assert.rejects(manager.run({ command: "interrupt user", terminalId: first.terminalId }, source.token), /busy/);
		const automatic = await manager.run({ command: "use idle terminal", timeoutMs: 0 }, source.token);
		assert.strictEqual(automatic.terminalId, second.terminalId);
		assert.strictEqual(host.terminals.length, 2, "the user's active shell must be skipped without creating an unnecessary third shell");
	});

	test("waits for delayed output after the end event and finishes as soon as the stream drains", async () => {
		const pending = manager.run({ command: "delayed output" }, source.token);
		await host.next(1);
		const command = host.commands[0];
		host.end.fire({ terminal: command.terminal, shellIntegration: command.terminal.shellIntegration!, execution: command.execution, exitCode: 0 });
		let settled = false;
		void pending.then(() => { settled = true; });
		await new Promise<void>(resolve => setTimeout(resolve, 300));
		assert.strictEqual(settled, false, "the stream must not be cut off after 200 ms");
		command.push("late output"); command.finish();
		const result = await Promise.race([pending, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("did not finish promptly")), 1000))]);
		assert.strictEqual(result.output, "late output");
		assert.strictEqual(result.outputError, undefined);
	});

	test("an earlier command timeout also reports a stream still draining", async () => {
		const pending = manager.run({ command: "short wait", timeoutMs: 100 }, source.token);
		await host.next(1);
		const command = host.commands[0];
		host.end.fire({ terminal: command.terminal, shellIntegration: command.terminal.shellIntegration!, execution: command.execution, exitCode: 0 });
		const result = await pending;
		assert.strictEqual(result.state, "completed");
		assert.match(formatTerminalSnapshot(result, 12000), /still arriving.*read_terminal/);
		command.push("later"); command.finish();
		assert.strictEqual((await manager.read(result.terminalId)).output, "later");
	});

	test("bounds a never-ending stream and keeps later output available through read_terminal", async () => {
		manager.dispose();
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { drainTimeoutMs: 120 });
		const pending = manager.run({ command: "streaming" }, source.token);
		await host.next(1);
		const command = host.commands[0];
		host.end.fire({ terminal: command.terminal, shellIntegration: command.terminal.shellIntegration!, execution: command.execution, exitCode: 0 });
		const interval = setInterval(() => command.push("chunk "), 20);
		try {
			const result = await pending;
			assert.strictEqual(result.state, "completed");
			assert.match(formatTerminalSnapshot(result, 12000), /still arriving.*read_terminal.*terminalId/);
			assert.ok(result.output.includes("chunk"));
			command.push("after timeout"); command.finish();
			const read = await manager.read(result.terminalId, 1000);
			assert.match(read.output, /after timeout/);
			assert.strictEqual(read.outputError, undefined);
		} finally {
			clearInterval(interval);
		}
	});

	test("collapses progress before applying the output cap", async () => {
		const pending = manager.run({ command: "progress", maxChars: 128_000 }, source.token);
		await host.next(1);
		host.commands[0].push("Working\n".repeat(20_000) + "Done\n");
		host.complete(0);
		const result = await pending;
		assert.strictEqual(result.output, "Working\n… (repeated 20000 times)\nDone\n");
		assert.strictEqual(result.truncated, false);
	});

	test("returns only the requested number of output characters for a run", async () => {
		const pending = manager.run({ command: "long output", maxChars: 100 }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve));
		host.commands[0].push("head" + "x".repeat(500) + "tail"); host.complete(0);
		const snapshot = await pending;
		assert.strictEqual(snapshot.output.length, 100);
		assert.ok(snapshot.output.endsWith("tail"));
		assert.strictEqual(snapshot.truncated, true);
	});

	test("bounds noisy output and rejects invalid terminal identifiers", async () => {
		const pending = manager.run({ command: "noisy command" }, source.token);
		await new Promise<void>(resolve => setImmediate(resolve));
		host.commands[0].push("x".repeat(200_000) + "tail"); host.complete(0);
		const snapshot = await pending;
		assert.strictEqual(snapshot.output.length, 12_000); assert.ok(snapshot.truncated); assert.ok(snapshot.output.endsWith("tail"));
		assert.strictEqual((await manager.read(snapshot.terminalId, 0, 100)).output.length, 100);
		await assert.rejects(manager.read("not-my-terminal"), /Unknown terminal ID not-my-terminal/);
	});

	test("keeps extension reference names callable and removes agent-host shell tools from ACP", () => {
		const names = ["powershell", "read_powershell", "write_powershell", "stop_powershell", "list_powershell", "powershell_shutdown",
			"bash", "read_bash", "write_bash", "stop_bash", "list_bash", "bash_shutdown", "cocoRunInTerminal",
			"cocoReadTerminal", "cocoSendToTerminal", "cocoKillTerminal", "run_in_terminal", "read_file"];
		const tools = names.map(name => ({ name, description: name, inputSchema: { type: "object" } }));
		const selected = selectCocoChatTools(tools);
		assert.deepStrictEqual(selected.map(tool => tool.name), names.slice(12));
		const bridge = new CocoTurnBridge(tools, () => undefined);
		try {
			assert.strictEqual(bridge.clientTools.length, selected.length);
			assert.ok(bridge.clientTools.some(tool => String(tool.description).includes("cocoRunInTerminal")));
			assert.ok(!bridge.clientTools.some(tool => /VS Code Chat tool powershell\./.test(String(tool.description))));
		} finally { bridge.dispose(); }
	});

	test("onCommand announces each command once with its origin, output and end", async () => {
		manager.dispose();
		let now = 1_000;
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { now: () => now });
		const events = recordCommands(manager);
		try {
			const running = await manager.run({ command: "echo hi", origin: { chatId: "chat-1", callId: "call-2" }, timeoutMs: 0 }, source.token);
			await host.next(1);
			assert.strictEqual(events.started.length, 1);
			const started = events.started[0];
			assert.ok(started.id.length > 0);
			assert.strictEqual(started.command, "echo hi");
			assert.strictEqual(started.terminalName, running.terminalName);
			assert.match(started.terminalName, /^Chat \d+$/);
			assert.strictEqual(started.startedAt, 1_000);
			assert.deepStrictEqual(started.origin, { chatId: "chat-1", callId: "call-2" });
			host.commands[0].push("0123456789");
			await waitUntil(() => events.outputs.length === 1, "output event");
			assert.deepStrictEqual(events.outputs, [{ id: started.id, text: "0123456789" }]);
			assert.strictEqual(started.output(4), "6789");
			assert.strictEqual(started.output(50), "0123456789");
			now = 1_750;
			host.complete(0, 3);
			await manager.read(running.terminalId, 500);
			await waitUntil(() => events.ended.length === 1, "ended event");
			assert.deepStrictEqual(events.ended, [{ id: started.id, end: { exitCode: 3, durationMs: 750 } }]);
			const second = await manager.run({ command: "second", terminalId: running.terminalId, timeoutMs: 0 }, source.token);
			await host.next(2);
			assert.strictEqual(events.started.length, 2);
			assert.strictEqual(events.started[1].command, "second");
			assert.notStrictEqual(events.started[1].id, started.id);
			assert.strictEqual(events.started[1].origin, undefined);
			host.complete(1, 0);
			await manager.read(second.terminalId, 500);
			await waitUntil(() => events.ended.length === 2, "second ended event");
			assert.deepStrictEqual(events.ended[1], { id: events.started[1].id, end: { exitCode: 0, durationMs: 0 } });
		} finally {
			events.subscription.dispose();
		}
	});

	test("onCommand does not announce the preparation command or the cd before a command", async () => {
		const firstDir = temporaryDirectory("coco-events-a-"), secondDir = temporaryDirectory("coco-events-b-");
		manager.dispose();
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { prepareCommand: () => "prepare" });
		const events = recordCommands(manager);
		try {
			const first = manager.run({ command: "first", cwd: firstDir, timeoutMs: 0 }, source.token);
			await host.next(1);
			host.commands[0].push("prepare output");
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.strictEqual(events.started.length, 0, "the preparation command was announced");
			assert.strictEqual(events.outputs.length, 0, "preparation output reached the listeners");
			host.complete(0);
			await host.next(2);
			const firstSnapshot = await first;
			assert.strictEqual(events.started.length, 1);
			assert.strictEqual(events.started[0].command, "first");
			host.commands[1].push("first output");
			await waitUntil(() => events.outputs.length === 1, "first output");
			assert.deepStrictEqual(events.outputs[0], { id: events.started[0].id, text: "first output" });
			host.complete(1, 0);
			await waitUntil(() => events.ended.length === 1, "first ended");
			const second = manager.run({ command: "second", cwd: secondDir, timeoutMs: 0 }, source.token);
			await host.next(3);
			assert.deepStrictEqual(host.terminals[0].calls, ["prepare", "first", `cd "${secondDir}"`]);
			assert.strictEqual(events.started.length, 1, "the cd was announced");
			host.complete(2);
			await host.next(4);
			const secondSnapshot = await second;
			await waitUntil(() => events.started.length === 2, "second command announced");
			assert.strictEqual(events.started[1].command, "second");
			assert.strictEqual(secondSnapshot.terminalId, firstSnapshot.terminalId, "the command reused the terminal");
			host.commands[3].push("second output");
			await waitUntil(() => events.outputs.length === 2, "second output");
			assert.deepStrictEqual(events.outputs[1], { id: events.started[1].id, text: "second output" });
			host.complete(3, 0);
			await waitUntil(() => events.ended.length === 2, "second ended");
			assert.deepStrictEqual(events.started.map(command => command.command), ["first", "second"]);
			assert.deepStrictEqual(host.terminals[0].calls, ["prepare", "first", `cd "${secondDir}"`, "second"]);
		} finally {
			events.subscription.dispose();
		}
	});

	test("onCommand output chunks are cleaned of control sequences and split escapes", async () => {
		const events = recordCommands(manager);
		try {
			const running = await manager.run({ command: "colored", timeoutMs: 0 }, source.token);
			await host.next(1);
			assert.strictEqual(events.started.length, 1);
			host.commands[0].push("\u001b[31mred\u001b[0m ");
			await waitUntil(() => events.outputs.length === 1, "first chunk");
			assert.deepStrictEqual(events.outputs[0], { id: events.started[0].id, text: "red " });
			host.commands[0].push("\u001b[3");
			await new Promise<void>(resolve => setTimeout(resolve, 20));
			assert.strictEqual(events.outputs.length, 1, "an unfinished escape was reported as output");
			host.commands[0].push("2mgreen");
			await waitUntil(() => events.outputs.length === 2, "second chunk");
			assert.deepStrictEqual(events.outputs[1], { id: events.started[0].id, text: "green" });
			assert.strictEqual(events.started[0].output(4), "reen");
			assert.strictEqual(events.started[0].output(100), "red green");
			host.complete(0, 0);
			await manager.read(running.terminalId, 500);
			await waitUntil(() => events.ended.length === 1, "ended");
		} finally {
			events.subscription.dispose();
		}
	});

	test("interrupt sends Ctrl+C while the command runs and nothing after its end", async () => {
		const events = recordCommands(manager);
		try {
			const first = await manager.run({ command: "first", timeoutMs: 0 }, source.token);
			await host.next(1);
			events.started[0].interrupt();
			assert.deepStrictEqual(host.terminals[0].input, [{ text: "\u0003", newLine: false }]);
			host.complete(0, 0);
			await manager.read(first.terminalId, 500);
			await waitUntil(() => events.ended.length === 1, "first ended");
			events.started[0].interrupt();
			assert.strictEqual(host.terminals[0].input.length, 1, "Ctrl+C was sent after the command ended");
			const second = await manager.run({ command: "second", terminalId: first.terminalId, timeoutMs: 0 }, source.token);
			await host.next(2);
			assert.strictEqual(events.started.length, 2);
			events.started[0].interrupt();
			assert.strictEqual(host.terminals[0].input.length, 1, "the old command interrupted its replacement");
			events.started[1].interrupt();
			assert.deepStrictEqual(host.terminals[0].input, [
				{ text: "\u0003", newLine: false },
				{ text: "\u0003", newLine: false },
			]);
			host.complete(1, 0);
			await manager.read(second.terminalId, 500);
			await waitUntil(() => events.ended.length === 2, "second ended");
		} finally {
			events.subscription.dispose();
		}
	});

	test("ended carries exitCode and durationMs and closes without an exitCode", async () => {
		manager.dispose();
		let now = 1_000;
		manager = new CocoTerminalManager(host, 20, undefined, "Chat", { now: () => now });
		const events = recordCommands(manager);
		try {
			const first = await manager.run({ command: "first", timeoutMs: 0 }, source.token);
			await host.next(1);
			now = 2_400;
			host.complete(0, 5);
			await manager.read(first.terminalId, 500);
			await waitUntil(() => events.ended.length === 1, "first ended");
			assert.deepStrictEqual(events.ended[0], { id: events.started[0].id, end: { exitCode: 5, durationMs: 1_400 } });
			const second = await manager.run({ command: "closing", newTerminal: true, timeoutMs: 0 }, source.token);
			await host.next(2);
			assert.strictEqual(events.started.length, 2);
			now = 3_000;
			host.terminals[1].terminal.dispose();
			await waitUntil(() => events.ended.length === 2, "closed ended");
			assert.strictEqual(events.ended[1].id, events.started[1].id);
			assert.deepStrictEqual(events.ended[1].end, { durationMs: 600 });
			assert.strictEqual("exitCode" in events.ended[1].end, false);
			const closed = await manager.read(second.terminalId, 500);
			assert.strictEqual(closed.state, "closed");
			assert.strictEqual(closed.exitCode, undefined);
			assert.strictEqual(closed.durationMs, 600);
		} finally {
			events.subscription.dispose();
		}
	});

	test("a listener that throws does not break the run", async () => {
		manager.dispose();
		const now = 1_000;
		const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
		manager = new CocoTerminalManager(host, 20, (event, data) => logs.push({ event, data }), "Chat", { now: () => now });
		const bad = manager.onCommand({
			started: () => { throw new Error("started boom"); },
			output: () => { throw new Error("output boom"); },
			ended: () => { throw new Error("ended boom"); },
		});
		const events = recordCommands(manager);
		try {
			const pending = manager.run({ command: "work", timeoutMs: 0 }, source.token);
			await host.next(1);
			host.commands[0].push("ok");
			await waitUntil(() => events.outputs.length === 1, "good output");
			host.complete(0, 0);
			const running = await pending;
			await manager.read(running.terminalId, 500);
			await waitUntil(() => events.ended.length === 1, "good ended");
			assert.strictEqual(events.started.length, 1);
			assert.deepStrictEqual(events.outputs, [{ id: events.started[0].id, text: "ok" }]);
			assert.deepStrictEqual(events.ended, [{ id: events.started[0].id, end: { exitCode: 0, durationMs: 0 } }]);
			for (const message of ["started boom", "output boom", "ended boom"]) {
				assert.ok(logs.some(entry => entry.event === "coco.terminal.listener_failed" && String(entry.data.message).includes(message)), message);
			}
		} finally {
			events.subscription.dispose();
			bad.dispose();
		}
	});

	test("a disposed onCommand subscription hears nothing", async () => {
		const events = recordCommands(manager);
		events.subscription.dispose();
		const running = await manager.run({ command: "quiet", timeoutMs: 0 }, source.token);
		await host.next(1);
		host.commands[0].push("out");
		await new Promise<void>(resolve => setImmediate(resolve));
		host.complete(0, 0);
		await manager.read(running.terminalId, 500);
		await new Promise<void>(resolve => setTimeout(resolve, 20));
		assert.deepStrictEqual(events.started, []);
		assert.deepStrictEqual(events.outputs, []);
		assert.deepStrictEqual(events.ended, []);
	});

	test("dispose stops command events", async () => {
		const events = recordCommands(manager);
		const running = await manager.run({ command: "work", timeoutMs: 0 }, source.token);
		await host.next(1);
		assert.strictEqual(events.started.length, 1);
		host.commands[0].push("partial");
		await waitUntil(() => events.outputs.length === 1, "output before dispose");
		manager.dispose();
		await new Promise<void>(resolve => setTimeout(resolve, 20));
		assert.deepStrictEqual(events.ended, [], "a listener heard the end after dispose");
		assert.strictEqual(manager.whenFinished(running.terminalId), undefined);
	});

	test("command.output(0) returns no characters", async () => {
		const events = recordCommands(manager);
		try {
			const running = await manager.run({ command: "work", timeoutMs: 0 }, source.token);
			await host.next(1);
			host.commands[0].push("abcdef");
			await waitUntil(() => events.outputs.length === 1, "output");
			assert.strictEqual(events.started[0].output(3), "def");
			assert.strictEqual(events.started[0].output(0), "");
			host.complete(0, 0);
			await manager.read(running.terminalId, 500);
			await waitUntil(() => events.ended.length === 1, "ended");
		} finally {
			events.subscription.dispose();
		}
	});
});

suite("Terminal resource locks", function () {
	this.timeout(10_000);
	let dir: string;
	let host: TerminalHost;
	let manager: CocoTerminalManager;
	let source: vscode.CancellationTokenSource;
	let locks: ResourceLocks;

	const request = { command: "another command", chat: "Another chat" };
	const runner = (lockRules = compileCommandLockRules({})) => createChatTerminalTools({
		manager, locks, lockRules: () => lockRules, rules: () => [], isTrusted: () => true,
	})[0];

	setup(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-resource-test-"));
		host = new TerminalHost();
		manager = new CocoTerminalManager(host, 20);
		source = new vscode.CancellationTokenSource();
		locks = new ResourceLocks({
			dir, project: () => "Project Red", lookup: async () => [],
			exists: pid => pid === process.pid, now: () => Date.now(), pollMs: 5,
		});
	});
	teardown(() => {
		manager.dispose();
		host.dispose();
		source.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	test("names the shell in the lock before the command is sent", async () => {
		let recorded: unknown;
		const listener = host.onDidStartTerminalShellExecution(() => { recorded = JSON.parse(fs.readFileSync(path.join(dir, "gpu.json"), "utf8")); });
		await runner().invoke({ command: "server", mode: "async", lock: "gpu" }, source.token);
		listener.dispose();
		assert.strictEqual((recorded as { shellPid?: number }).shellPid, 4_242, "a crash right after the start leaves a lock that can be checked");
	});

	test("keeps an async command's lock until the execution ends", async () => {
		const run = runner();
		const result = await run.invoke({ command: "server", mode: "async", lock: "gpu" }, source.token);
		assert.match(String(result), /State: running/);
		assert.strictEqual(host.commands.length, 1);
		await assert.rejects(run.invoke({ command: "second", mode: "async", lock: "gpu" }, source.token), ResourceBusyError);
		assert.strictEqual(host.commands.length, 1, "a refused command must not be sent");
		host.complete(0);
		const next = await locks.acquire("gpu", request, 2_000, source.token);
		await next.release();
	});

	test("keeps the lock when a cancelled manager call leaves its sent command pending", async () => {
		let finish!: () => void;
		let sent!: () => void;
		const done = new Promise<void>(resolve => { finish = resolve; });
		const dispatched = new Promise<void>(resolve => { sent = resolve; });
		const fakeManager = {
			run: async (input: CocoTerminalRunInput, token: vscode.CancellationToken): Promise<CocoTerminalSnapshot> => {
				input.onSent?.(done);
				sent();
				return new Promise((_resolve, reject) => token.onCancellationRequested(() => reject(new vscode.CancellationError())));
			},
			read: manager.read.bind(manager), send: manager.send.bind(manager), kill: manager.kill.bind(manager),
		};
		const run = createChatTerminalTools({ manager: fakeManager, locks, rules: () => [], isTrusted: () => true })[0];
		const pending = run.invoke({ command: "long build", mode: "sync", lock: "gpu" }, source.token);
		const cancelled = assert.rejects(pending, vscode.CancellationError);
		await dispatched;
		source.cancel();
		await cancelled;
		const probe = new vscode.CancellationTokenSource();
		try {
			await assert.rejects(locks.acquire("gpu", request, 0, probe.token), ResourceBusyError);
			finish();
			const next = await locks.acquire("gpu", request, 2_000, probe.token);
			await next.release();
		} finally {
			probe.dispose();
		}
	});

	test("releases a lock when no command was sent", async () => {
		const run = runner();
		await assert.rejects(run.invoke({ command: "build", terminalId: "missing", lock: "gpu" }, source.token), /Unknown terminal ID/);
		assert.strictEqual(host.commands.length, 0);
		const next = await locks.acquire("gpu", request, 0, source.token);
		await next.release();
	});

	test("releases earlier locks when a later required lock is busy", async () => {
		const held = await locks.acquire("zeta", request, 0, source.token);
		const run = runner(compileCommandLockRules({ alpha: "build" }));
		await assert.rejects(run.invoke({ command: "build", lock: "zeta" }, source.token), ResourceBusyError);
		assert.strictEqual(host.commands.length, 0);
		const alpha = await locks.acquire("alpha", request, 0, source.token);
		await Promise.all([alpha.release(), held.release()]);
	});

	test("applies a matching lock rule when the call has no lock argument", async () => {
		const run = runner(compileCommandLockRules({ gpu: "model" }));
		const pending = run.invoke({ command: "start MODEL server", mode: "async" }, source.token);
		await host.next(1);
		await assert.rejects(locks.acquire("gpu", request, 0, source.token), ResourceBusyError);
		await pending;
		host.complete(0);
		const next = await locks.acquire("gpu", request, 2_000, source.token);
		await next.release();
	});

	test("rejects a lock request when no lock service is configured", async () => {
		const run = createChatTerminalTools({ manager, rules: () => [], isTrusted: () => true })[0];
		await assert.rejects(run.invoke({ command: "build", lock: "gpu" }, source.token), /Locks are not available/);
		assert.strictEqual(host.commands.length, 0);
		assert.strictEqual(host.terminals.length, 0);
	});
});

suite("Coco real terminal", () => {
	test("captures a command, accepts input and ends the shell when its terminal is closed", async function () {
		this.timeout(45_000);
		if (process.platform !== "win32") { this.skip(); return; }
		const shellPath = [
			process.env.COCO_TEST_SHELL_PATH,
			path.join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
			...(process.env.Path ?? process.env.PATH ?? "").split(path.delimiter).map(directory => path.join(directory, "pwsh.exe")),
		].find((candidate): candidate is string => Boolean(candidate && fs.existsSync(candidate)));
		if (!shellPath) { this.skip(); return; }
		let terminal!: vscode.Terminal;
		const manager = new CocoTerminalManager({
			createTerminal: options => { terminal = vscode.window.createTerminal({ ...options, shellPath }); return terminal; },
			onDidChangeTerminalShellIntegration: vscode.window.onDidChangeTerminalShellIntegration,
			onDidStartTerminalShellExecution: vscode.window.onDidStartTerminalShellExecution,
			onDidEndTerminalShellExecution: vscode.window.onDidEndTerminalShellExecution,
			onDidCloseTerminal: vscode.window.onDidCloseTerminal,
		});
		const source = new vscode.CancellationTokenSource();
		try {
			const first = await manager.run({ command: "$cocoReuseMarker = 'COCO_STATE'; Write-Output 'COCO_LIVE_FINITE'" }, source.token);
			assert.strictEqual(first.state, "completed"); assert.strictEqual(first.exitCode, 0);
			assert.match(first.output, /COCO_LIVE_FINITE/);
			const pid = await terminal.processId;
			assert.ok(pid, "a real shell process must own the terminal");
			const running = await manager.run({
				mode: "async",
				command: "$cocoReply = Read-Host 'COCO_INPUT_PROMPT'; Write-Output ('COCO_INPUT:' + $cocoReuseMarker + ':' + $cocoReply); Read-Host 'COCO_HOLD_PROMPT'",
			}, source.token);
			assert.strictEqual(running.state, "running");
			assert.strictEqual(running.terminalId, first.terminalId);
			assert.strictEqual(await terminal.processId, pid, "automatic reuse must retain the same shell process");
			manager.send(first.terminalId, "bridge-input", true);
			let output = "";
			for (let i = 0; i < 8; i++) {
				output = (await manager.read(first.terminalId, 1_000)).output;
				if (output.includes("COCO_INPUT:COCO_STATE:bridge-input")) { break; }
			}
			assert.match(output, /COCO_INPUT:COCO_STATE:bridge-input/, "input and preserved variables must reach the reused shell");
			process.kill(pid!, 0); // Verify that querying this live process is permitted before testing its exit.
			const waiting = manager.read(first.terminalId, 60_000);
			terminal.dispose(); // Same public terminal shutdown used by the panel's trash action.
			assert.strictEqual((await waiting).state, "closed");
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => { clearInterval(check); reject(new Error("The terminal shell process did not exit.")); }, 5_000);
				const check = setInterval(() => {
					try { process.kill(pid!, 0); }
					catch (error) {
						clearTimeout(timer); clearInterval(check);
						if ((error as NodeJS.ErrnoException).code === "ESRCH") { resolve(); } else { reject(error); }
					}
				}, 100);
			});
		} finally { manager.dispose(); source.dispose(); }
	});
});


