import * as assert from "node:assert";
import * as vscode from "vscode";
import { CocoTerminalManager, shellClearInputSequence, shellPrepareCommand } from "../coco/terminal-manager";

suite("Coco live terminal prompt clearing", () => {
	let manager: CocoTerminalManager | undefined;
	let source: vscode.CancellationTokenSource | undefined;

	suiteSetup(function () {
		if (process.platform !== "win32" || !vscode.env.shell
			|| shellPrepareCommand(vscode.env.shell) === undefined || shellClearInputSequence(vscode.env.shell) === undefined) {
			this.skip();
		}
	});

	teardown(() => {
		manager?.dispose();
		manager = undefined;
		source?.dispose();
		source = undefined;
	});

	test("clears leftover input at the prompt before the next command", async function () {
		this.timeout(90_000);
		manager = new CocoTerminalManager(vscode.window, 20_000, undefined, "Live", {
			prepareCommand: terminal => shellPrepareCommand(terminal.state?.shell ?? vscode.env.shell),
			clearInput: terminal => shellClearInputSequence(terminal.state?.shell ?? vscode.env.shell),
		});
		source = new vscode.CancellationTokenSource();
		let first;
		try {
			first = await manager.run({ command: "echo first" }, source.token);
		} catch (error) {
			if (error instanceof Error && /shell integration did not activate/i.test(error.message)) {
				this.skip();
				return;
			}
			throw error;
		}
		assert.strictEqual(first.state, "completed");
		assert.strictEqual(first.exitCode, 0);
		const terminal = vscode.window.terminals.find(candidate => candidate.name === first.terminalName);
		assert.ok(terminal, `terminal ${first.terminalName} must exist`);
		terminal.sendText("abc", false);
		const second = await manager.run({ command: "echo second-ok", terminalId: first.terminalId }, source.token);
		assert.strictEqual(second.state, "completed");
		assert.strictEqual(second.exitCode, 0);
		assert.match(second.output, /second-ok/);
		assert.strictEqual(second.strayInput, undefined);
		assert.ok(!second.output.includes("abc"), `output must not contain the leftover input: ${second.output}`);
	});
});
