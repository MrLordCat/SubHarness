import * as assert from "node:assert";
import * as vscode from "vscode";
import { BackgroundSubagents } from "../chat/background-subagents";

suite("Background subagents", () => {
	let background: BackgroundSubagents, source: vscode.CancellationTokenSource;
	setup(() => { background = new BackgroundSubagents(); source = new vscode.CancellationTokenSource(); });
	teardown(() => { background.dispose(); source.dispose(); });

	/** Starts a task that ends with the report passed to the returned function. */
	const startTask = (id: string, owner: string): ((report: string) => void) => {
		let finish!: (report: string) => void;
		background.start(() => ({ id, description: "review", owner, run: () => new Promise<string>(resolve => { finish = resolve; }) }), source.token);
		return report => finish(report);
	};

	test("wait_subagents returns as soon as a task waits for the user, once per wait", async () => {
		const finish = startTask("bg-1", "subagent:one");
		const waiting = background.wait(undefined, 60_000, source.token);
		background.setWaiting("subagent:one", "approval of run_in_terminal (Run a dangerous command)");
		const early = await waiting;
		assert.match(early, /Still running: bg-1 \(review\) — waiting for the user: approval of run_in_terminal \(Run a dangerous command\)\./);
		assert.match(early, /answers the card in this chat/);
		// The parent already heard about this wait: no tool result note, and the next wait does not return early.
		assert.strictEqual(background.takeNotes(), "");
		assert.match(background.pendingSummary() ?? "", /^Waiting for background subagents: bg-1 \(review\) — waiting for the user/);
		const next = background.wait(undefined, 60_000, source.token);
		background.setWaiting("subagent:one", undefined);
		finish("done");
		assert.match(await next, /^## bg-1 — review \(ok\)\ndone$/);
		assert.strictEqual(background.pendingSummary(), undefined);
	});

	test("tool result notes report a new wait once and a finished task once", async () => {
		const finish = startTask("bg-2", "subagent:two");
		background.setWaiting("subagent:other", "approval of nothing");
		assert.strictEqual(background.takeNotes(), "");
		background.setWaiting("subagent:two", "approval of run_in_terminal (Run a dangerous command)");
		assert.match(background.takeNotes(), /^\[Background subagent bg-2 is waiting for the user: approval of run_in_terminal/);
		assert.strictEqual(background.takeNotes(), "");
		background.setWaiting("subagent:two", undefined);
		finish("report");
		await background.settled();
		assert.strictEqual(background.takeNotes(), "[Background subagent bg-2 finished; collect its report with wait_subagents.]");
		assert.strictEqual(background.takeNotes(), "");
	});
});
