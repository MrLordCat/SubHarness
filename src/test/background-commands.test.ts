import * as assert from "node:assert";
import { BackgroundCommands } from "../chat/background-commands";
import type { ChatTrackedCommand } from "../chat/tools/types";

type CommandResult = Awaited<ChatTrackedCommand["finished"]>;

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

function command(name: string, overrides: Partial<Omit<ChatTrackedCommand, "finished">> = {}) {
	const finished = deferred<CommandResult>();
	const tracked: ChatTrackedCommand = {
		terminalId: `terminal-${name}`, terminalName: `Chat ${name}`, command: name,
		startedAt: 1_000, hold: true, holdMs: 10_000, ...overrides, finished: finished.promise,
	};
	return { tracked, ...finished };
}

async function finish(item: ReturnType<typeof command>, result: Partial<CommandResult> = {}): Promise<void> {
	item.resolve({ state: "completed", exitCode: 0, durationMs: 2_500, output: "finished output", truncated: false, ...result });
	await Promise.resolve();
}

suite("background commands", () => {
	let now: number;
	let commands: BackgroundCommands;
	let interrupted: ReturnType<typeof deferred<void>>;

	setup(() => {
		now = 1_000;
		commands = new BackgroundCommands(() => now);
		interrupted = deferred<void>();
	});
	teardown(() => commands.dispose());

	test("notes deliver only the owner's finished commands once with exit code, duration and output tail", async () => {
		const own = command("compile");
		const waiting = command("still-running");
		const other = command("other-owner");
		commands.track("alice", own.tracked);
		commands.track("alice", waiting.tracked);
		commands.track("bob", other.tracked);
		await finish(own, { exitCode: 3, durationMs: 62_000, output: `START-${"x".repeat(2_000)}-END` });
		await finish(other);

		const note = commands.takeNotes("alice");
		assert.match(note, /compile — exit code 3, after 1 min 2 s/);
		assert.ok(note.includes("End of its output:") && note.includes("-END"));
		assert.ok(!note.includes("START-") && !note.includes("other-owner") && !note.includes("still-running"));
		assert.ok(note.includes("…"), "a long output has a shortened tail");
		assert.strictEqual(commands.takeNotes("alice"), "");
		assert.match(commands.takeNotes("bob"), /other-owner/);
		assert.strictEqual(commands.takeNotes("bob"), "");
	});

	test("a command without output says it printed nothing", async () => {
		const item = command("quiet");
		commands.track("alice", item.tracked);
		await finish(item, { output: " \r\n\t" });
		assert.match(commands.takeNotes("alice"), /It printed nothing\.\]/);
	});

	test("small note room points to read_terminal and keeps the next note for later", async () => {
		const first = command("first");
		const second = command("second");
		commands.track("alice", first.tracked);
		commands.track("alice", second.tracked);
		await finish(first, { output: `first-output-${"x".repeat(300)}` });
		await finish(second, { output: "second-output" });

		const note = commands.takeNotes("alice", 180);
		assert.ok(note.includes("first") && note.includes("read_terminal"));
		assert.ok(!note.includes("first-output") && !note.includes("second"));
		const next = commands.takeNotes("alice");
		assert.ok(next.includes("second") && next.includes("second-output"));
		assert.strictEqual(commands.takeNotes("alice"), "");
	});

	test("reported removes only the command with the matching terminal and start time", async () => {
		const old = command("old", { terminalId: "same", startedAt: 1_000 });
		const newer = command("newer", { terminalId: "same", startedAt: 2_000 });
		const different = command("different", { terminalId: "other", startedAt: 2_000 });
		for (const item of [old, newer, different]) { commands.track("alice", item.tracked); await finish(item); }
		commands.reported("same", 2_000);
		const note = commands.takeNotes("alice");
		assert.ok(note.includes("old") && note.includes("different"));
		assert.ok(!note.includes("newer"));
		assert.strictEqual(commands.takeNotes("alice"), "");
	});

	test("reporting a held command wakes the answer waiting for it", async () => {
		const item = command("read-back");
		commands.track("alice", item.tracked);
		let settled = false;
		const wait = commands.settled("alice", interrupted.promise).then(() => { settled = true; });
		await Promise.resolve();
		assert.strictEqual(settled, false);
		commands.reported(item.tracked.terminalId, item.tracked.startedAt);
		await wait;
		assert.strictEqual(commands.waitingFor("alice"), undefined);
		await finish(item);
		assert.strictEqual(commands.takeNotes("alice"), "");
	});

	test("settled returns immediately for no held commands and does not wait for async mode", async () => {
		await commands.settled("alice", interrupted.promise);
		const item = command("async", { hold: false });
		const other = command("other-owner");
		commands.track("alice", item.tracked);
		commands.track("bob", other.tracked);
		assert.strictEqual(commands.waitingFor("alice"), undefined);
		await commands.settled("alice", interrupted.promise);
		assert.strictEqual(commands.pending("alice"), undefined);
		await finish(item);
		assert.ok(commands.pending("alice")?.text.includes("async"));
		assert.ok(commands.waitingFor("bob")?.includes("other-owner"));
	});

	test("settled waits for a held command and resolves when it ends", async () => {
		const item = command("build");
		commands.track("alice", item.tracked);
		let settled = false;
		const wait = commands.settled("alice", interrupted.promise).then(() => { settled = true; });
		await Promise.resolve();
		assert.strictEqual(settled, false);
		assert.match(commands.waitingFor("alice") ?? "", /build \(Chat build\)/);
		await finish(item);
		await wait;
		assert.strictEqual(settled, true);
		assert.strictEqual(commands.waitingFor("alice"), undefined);
	});

	test("settled returns when interrupted and preserves a later command result", async () => {
		const item = command("long-build");
		commands.track("alice", item.tracked);
		let settled = false;
		const wait = commands.settled("alice", interrupted.promise).then(() => { settled = true; });
		await Promise.resolve();
		assert.strictEqual(settled, false);
		interrupted.resolve(undefined);
		await wait;
		assert.ok(commands.waitingFor("alice")?.includes("long-build"));
		await finish(item, { exitCode: 1 });
		assert.match(commands.takeNotes("alice"), /long-build — exit code 1/);
	});

	test("an overdue held command is reported running once and its later end is delivered", async () => {
		const item = command("benchmark", { holdMs: 25 });
		commands.track("alice", item.tracked);
		let changes = 0;
		const listener = commands.onDidChange(() => { changes++; });
		let settled = false;
		const wait = commands.settled("alice", interrupted.promise).then(() => { settled = true; });
		await Promise.resolve();
		assert.strictEqual(settled, false);
		now += 1_000;
		await wait;
		assert.strictEqual(changes, 1, "the timeout fires onDidChange");
		assert.strictEqual(commands.waitingFor("alice"), undefined);
		const reports = commands.takeReports("alice");
		assert.strictEqual(reports.length, 1);
		assert.match(reports[0], /benchmark \(still running after 1\.0 s\)/);
		assert.ok(reports[0].includes("read_terminal"));
		assert.deepStrictEqual(commands.takeReports("alice"), []);
		assert.strictEqual(commands.pending("alice"), undefined);
		await finish(item, { output: "benchmark completed" });
		assert.ok(commands.takeNotes("alice").includes("benchmark completed"));
		assert.strictEqual(commands.pending("alice"), undefined);
		assert.strictEqual(changes, 2);
		listener.dispose();
	});

	test("takeReports delivers held completions once while async completions stay pending", async () => {
		const held = command("held");
		const asyncCommand = command("async", { hold: false });
		commands.track("alice", held.tracked);
		commands.track("alice", asyncCommand.tracked);
		await finish(held, { output: `BEGIN-${"a".repeat(2_100)}-END`, exitCode: 4 });
		await finish(asyncCommand, { output: "async output" });
		assert.deepStrictEqual(commands.takeReports("bob"), []);
		const reports = commands.takeReports("alice");
		assert.strictEqual(reports.length, 1);
		assert.ok(reports[0].includes("held (exit code 4") && reports[0].includes("-END"));
		assert.ok(!reports[0].includes("BEGIN-") && !reports[0].includes("async output"));
		assert.deepStrictEqual(commands.takeReports("alice"), []);
		const pending = commands.pending("alice");
		assert.ok(pending);
		assert.ok(pending.text.includes("async output"));
		pending.delivered();
		assert.strictEqual(commands.pending("alice"), undefined);
	});

	test("pending stays until delivered and keeps a command that ends after the snapshot", async () => {
		const first = command("first", { hold: false });
		const later = command("later", { hold: false });
		const other = command("other", { hold: false });
		commands.track("alice", first.tracked);
		commands.track("alice", later.tracked);
		commands.track("bob", other.tracked);
		await finish(first, { output: "first result" });
		await finish(other, { output: "other result" });
		const snapshot = commands.pending("alice");
		assert.ok(snapshot);
		assert.match(snapshot.text, /^<background_commands>\n[\s\S]*first[\s\S]*first result\n<\/background_commands>$/);
		assert.ok(!snapshot.text.includes("other result"));
		assert.strictEqual(commands.pending("alice")?.text, snapshot.text);
		await finish(later, { output: "later result" });
		snapshot.delivered();
		const next = commands.pending("alice");
		assert.ok(next);
		assert.ok(next.text.includes("later result"));
		assert.ok(!next.text.includes("first result"));
		assert.ok(commands.pending("bob")?.text.includes("other result"));
		next.delivered();
		assert.strictEqual(commands.pending("alice"), undefined);
	});

	test("a rejected finished promise removes the entry and wakes settled", async () => {
		const item = command("failed");
		commands.track("alice", item.tracked);
		let changes = 0;
		const listener = commands.onDidChange(() => { changes++; });
		const wait = commands.settled("alice", interrupted.promise);
		item.reject(new Error("terminal failed"));
		await wait;
		assert.strictEqual(changes, 1);
		assert.strictEqual(commands.waitingFor("alice"), undefined);
		assert.strictEqual(commands.pending("alice"), undefined);
		assert.strictEqual(commands.takeNotes("alice"), "");
		listener.dispose();
	});

	test("transfer hands one owner's commands to another; changes fire for it, completion and reporting", async () => {
		const running = command("still-running");
		const ended = command("ended-before");
		const other = command("other");
		commands.track("subagent", running.tracked);
		commands.track("subagent", ended.tracked);
		commands.track("bob", other.tracked);
		await finish(ended);
		let changes = 0;
		const listener = commands.onDidChange(() => { changes++; });
		const waiting = commands.settled("subagent", interrupted.promise);
		commands.transfer("subagent", "chat");
		await waiting;
		assert.strictEqual(changes, 1, "a wait that already runs ends with the transfer");
		commands.transfer("subagent", "chat");
		assert.strictEqual(changes, 1, "nothing left to move");
		assert.strictEqual(commands.waitingFor("subagent"), undefined);
		assert.strictEqual(commands.takeNotes("subagent"), "");
		assert.match(commands.takeNotes("chat"), /ended-before/);
		assert.ok(commands.waitingFor("chat")?.includes("still-running"));
		await finish(running);
		assert.ok(commands.takeReports("chat")[0].includes("still-running"));
		assert.ok(commands.waitingFor("bob")?.includes("other"));
		await finish(other);
		assert.strictEqual(changes, 3);
		assert.strictEqual(commands.size, 1);
		commands.reported(other.tracked.terminalId, other.tracked.startedAt);
		assert.strictEqual(changes, 4);
		assert.strictEqual(commands.size, 0);
		listener.dispose();
	});

	test("a note without any room waits for the next result", async () => {
		const item = command("build");
		commands.track("alice", item.tracked);
		await finish(item, { output: "built" });
		assert.strictEqual(commands.takeNotes("alice", 0), "");
		assert.match(commands.takeNotes("alice"), /built/);
	});
});
