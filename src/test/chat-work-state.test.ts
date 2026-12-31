import * as assert from "node:assert";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { findGitExecutable } from "../chat/changes/shadow-git";
import { collectWorkState, WORK_STATE_MAX_CHARS, type WorkStateOptions } from "../chat/work-state";
import type { ChatMessage, ChatPart } from "../chat/shared/protocol";

function message(id: string, parts: ChatPart[]): ChatMessage {
	return { id, role: "assistant", turn: 1, createdAt: 0, parts };
}
function call(callId: string, name: string, input: unknown, text: string, isError = false): ChatPart[] {
	return [{ kind: "toolCall", callId, name, input }, { kind: "toolResult", callId, text, ...(isError ? { isError } : {}) }];
}
function snapshot(id: string, state: string, output: string, time = ""): string {
	return [`Terminal: Chat 2 (terminalId: ${id})`, `State: ${state}`, "Note: extra information", ...(time ? [`Time: ${time}`] : []), "Output:", output].join("\r\n");
}
function options(parts: ChatPart[], extra: Partial<WorkStateOptions> = {}): WorkStateOptions {
	return { history: [message("old", parts), message("kept", [])], part: { keepFromMessageId: "kept" }, folders: [], now: () => new Date(2026, 11, 31, 14, 3).getTime(), ...extra };
}
function git(gitPath: string, args: string[]): Promise<void> {
	return new Promise((resolve, reject) => execFile(gitPath, args, { windowsHide: true }, error => error ? reject(error) : resolve()));
}

suite("chat work state", () => {
	let root = "";
	setup(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "chat-work-state-")); });
	teardown(async () => { await fs.rm(root, { recursive: true, force: true }); });

	test("reports a repository once with branch, changed, staged and untracked files and commits", async function () {
		const gitPath = await findGitExecutable();
		if (!gitPath) { this.skip(); return; }
		await git(gitPath, ["init", "--quiet", root]);
		await fs.writeFile(path.join(root, "changed.txt"), "before\n");
		await fs.writeFile(path.join(root, "staged.txt"), "before\n");
		await git(gitPath, ["-C", root, "add", "."]);
		await git(gitPath, ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "initial measured kernel"]);
		await fs.writeFile(path.join(root, "changed.txt"), "after\n");
		await fs.writeFile(path.join(root, "staged.txt"), "after\n");
		await fs.writeFile(path.join(root, "untracked.txt"), "new\n");
		await fs.mkdir(path.join(root, "child"));
		await git(gitPath, ["-C", root, "add", "staged.txt"]);
		const text = await collectWorkState(options([], { git: gitPath, folders: [{ name: "root", fsPath: root }, { name: "child", fsPath: path.join(root, "child") }] }));
		assert.ok(text);
		assert.match(text, /^Collected 2026-12-31 14:03 \(local time\)\./);
		assert.strictEqual((text.match(/^Git:/gm) ?? []).length, 1);
		assert.match(text, /Status:\n## /);
		assert.match(text, /changed\.txt/);
		assert.match(text, /staged\.txt/);
		assert.match(text, /untracked\.txt/);
		assert.match(text, /Not staged:[\s\S]*changed\.txt/);
		assert.match(text, /Staged:[\s\S]*staged\.txt/);
		assert.match(text, /Recent commits:[\s\S]*initial measured kernel/);
	});

	test("reports an unborn repository without requiring a commit", async function () {
		const gitPath = await findGitExecutable();
		if (!gitPath) { this.skip(); return; }
		await git(gitPath, ["init", "--quiet", root]);
		await fs.writeFile(path.join(root, "new.txt"), "new\n");
		const text = await collectWorkState(options([], { git: gitPath, folders: [{ name: "root", fsPath: root }] }));
		assert.ok(text);
		assert.ok(text.includes("new.txt"));
		assert.ok(!text.includes("Recent commits:"));
	});

	test("limits git status and stats while retaining the totals and shortens commit subjects", async function () {
		const gitPath = await findGitExecutable();
		if (!gitPath) { this.skip(); return; }
		await git(gitPath, ["init", "--quiet", root]);
		const names = Array.from({ length: 35 }, (_, index) => `tracked-${String(index).padStart(2, "0")}.txt`);
		await Promise.all(names.map(name => fs.writeFile(path.join(root, name), "before\n")));
		await git(gitPath, ["-C", root, "add", "."]);
		await git(gitPath, ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "s".repeat(150)]);
		await Promise.all(names.map(name => fs.writeFile(path.join(root, name), "after\n")));
		await git(gitPath, ["-C", root, "add", "."]);
		await Promise.all(Array.from({ length: 20 }, (_, index) => fs.writeFile(path.join(root, `untracked-${index}.txt`), "new\n")));
		const text = await collectWorkState(options([], { git: gitPath, folders: [{ name: "root", fsPath: root }] }));
		assert.ok(text);
		const status = text.split("Status:\n")[1].split("\nStaged:\n")[0].split("\n");
		assert.strictEqual(status.filter(line => !line.startsWith("… ")).length, 40);
		assert.match(status.at(-1)!, /^… \d+ more$/);
		assert.match(status[0], /^## /);
		assert.ok(status.slice(1, 21).every(line => line.startsWith("?? untracked-")), "new files are not in the diff, so a cut status keeps them");
		const staged = text.split("Staged:\n")[1].split("\nRecent commits:\n")[0].split("\n");
		assert.strictEqual(staged.filter(line => !line.startsWith("… ")).length, 30);
		assert.match(staged.at(-1)!, /35 files changed/);
		assert.match(staged.at(-2)!, /^… \d+ more$/);
		assert.ok(text.includes("s".repeat(119) + "…") && !text.includes("s".repeat(121)));
	});

	test("missing, invalid, non-repository and timed-out git leave tool facts available", async function () {
		const gitPath = await findGitExecutable();
		const edit = path.join(root, "edited.txt");
		const parts = [...call("edit", "edit", { paths: [edit] }, "ok"), ...call("cmd", "run_in_terminal", { command: "build" }, snapshot("t", "completed, exit code 0", "built"))];
		const folders = [{ name: "outside", fsPath: root }];
		const writtenPaths = (_name: string, input: unknown): string[] => (input as { paths?: string[] }).paths ?? [];
		for (const executable of [undefined, path.join(root, "missing-git.exe"), ...(gitPath ? [gitPath] : [])]) {
			const text = await collectWorkState(options(parts, { git: executable, folders, writtenPaths }));
			assert.ok(text);
			assert.ok(text.includes("edited.txt") && text.includes("exit code 0"));
			assert.ok(!text.includes("Git:"));
		}
		if (gitPath) {
			const start = Date.now();
			const text = await collectWorkState(options(parts, { git: gitPath, folders, writtenPaths, timeoutMs: 1 }));
			assert.ok(text?.includes("edited.txt") && text.includes("built"));
			assert.ok(Date.now() - start < 1_500, "the shared deadline does not wait for git");
		}
		assert.strictEqual(await collectWorkState(options([])), undefined);
	});

	test("reports newest commands, updates terminal states and respects the trimmed boundary", async () => {
		const earlier: ChatPart[] = [];
		for (let index = 0; index < 5; index++) {
			earlier.push(...call(`old-${index}`, "run_in_terminal", { command: `old-command-${index}` }, snapshot(`old-${index}`, "completed, exit code 0", "old")));
		}
		earlier.push(...call("background", "run_in_terminal", { command: "make kernel\n--fast", cwd: root }, snapshot("term", "running", "starting")));
		earlier.push(...call("read", "read_terminal", { terminalId: "term" }, snapshot("term", "completed, exit code 0", `${"x".repeat(500)}\nMEASURED`, "started 2026-12-31 14:03:22, took 6 min 12 s")));
		earlier.push(...call("failed", "run_in_terminal", { command: "bad command" }, "Denied by user\r\nMore detail", true));
		earlier.push(...call("checks", "run_checks", { checks: ["compile", "test"] }, "compile — PASSED\ntest — FAILED"));
		const dropped = call("trimmed", "run_in_terminal", { command: "trimmed-command" }, "Terminal: Chat (terminalId: tr)\nState: completed, exit code 2\nOutput (the last 30,000 characters; earlier output was cut):\nlast error");
		const kept = call("later", "run_in_terminal", { command: "kept-command" }, snapshot("kept", "completed", "not summarized"));
		const history = [message("old", earlier), message("keep", []), message("answer", [...dropped, ...kept])];
		const text = await collectWorkState({ ...options([]), history, part: { keepFromMessageId: "keep", trimmedTurn: { messageId: "answer", fromPart: dropped.length, rounds: 1 } } });
		assert.ok(text);
		assert.ok(!text.includes("old-command-0"));
		assert.ok(!text.includes("kept-command"));
		assert.ok(text.indexOf("old-command-1") < text.indexOf("make kernel --fast"));
		assert.match(text, /make kernel --fast[\s\S]*State: completed, exit code 0 · Time: started 2026-12-31 14:03:22, took 6 min 12 s/);
		assert.ok(text.includes("MEASURED") && !text.includes("starting"));
		assert.match(text, /bad command\n {2}Denied by user/);
		assert.match(text, /run_checks compile, test[\s\S]*compile — PASSED[\s\S]*test — FAILED/);
		assert.match(text, /trimmed-command[\s\S]*exit code 2[\s\S]*last error/);
		assert.strictEqual((text.match(/^- /gm) ?? []).length, 8);
	});

	test("terminal follow-ups stay with the latest command at their own start", async () => {
		const parts: ChatPart[] = [
			...call("first", "run_in_terminal", { command: "first", terminalId: "same" }, snapshot("same", "running", "old output")),
			{ kind: "toolCall", callId: "read", name: "read_terminal", input: { terminalId: "same" } },
			{ kind: "toolCall", callId: "second", name: "run_in_terminal", input: { command: "second", terminalId: "same" } },
			{ kind: "toolResult", callId: "second", text: snapshot("same", "running", "new output") },
			{ kind: "toolResult", callId: "read", text: snapshot("same", "completed, exit code 0", "first finished") },
			...call("send", "send_to_terminal", { terminalId: "same" }, snapshot("same", "waiting for input", "prompt")),
			...call("kill", "kill_terminal", { terminalId: "same" }, "Terminal: Chat (terminalId: same)\nState: closed\nOutput:\nTime: output text"),
		];
		const text = await collectWorkState(options(parts));
		assert.ok(text);
		assert.match(text, /- first\n {2}State: completed, exit code 0\n {4}first finished/);
		assert.match(text, /- second\n {2}State: closed\n {4}Time: output text/);
		assert.ok(!text.includes("State: closed · Time:"), "output is not read as metadata");
	});

	test("terminal results arriving out of order do not replace a newer command", async () => {
		const parts: ChatPart[] = [
			{ kind: "toolCall", callId: "first", name: "run_in_terminal", input: { command: "first", terminalId: "same" } },
			{ kind: "toolCall", callId: "second", name: "run_in_terminal", input: { command: "second", terminalId: "same" } },
			{ kind: "toolResult", callId: "first", text: snapshot("same", "running", "old") },
			{ kind: "toolResult", callId: "second", text: snapshot("same", "running", "new") },
			...call("read", "read_terminal", { terminalId: "same" }, snapshot("same", "completed, exit code 0", "new complete")),
		];
		const text = await collectWorkState(options(parts));
		assert.ok(text);
		assert.match(text, /- first\n {2}State: running\n {4}old/);
		assert.match(text, /- second\n {2}State: completed, exit code 0\n {4}new complete/);
	});

	test("counts successful edits newest first and omits failed and kept edits", async () => {
		const a = path.join(root, "a.txt"), b = path.join(root, "b.txt"), outside = path.join(os.tmpdir(), "outside-work-state.txt");
		const parts = [
			...call("a1", "edit", { paths: [a] }, "ok"),
			...call("b", "edit", { paths: [b, outside] }, "ok"),
			...call("failed", "edit", { paths: [path.join(root, "bad.txt")] }, "failed", true),
			...call("a2", "edit", { paths: [a, a] }, "ok"),
		];
		const kept = call("kept", "edit", { paths: [path.join(root, "kept.txt")] }, "ok");
		const text = await collectWorkState(options(parts, {
			history: [message("old", parts), message("kept", kept)], folders: [{ name: "project", fsPath: root }],
			writtenPaths: (_name, input) => (input as { paths: string[] }).paths,
		}));
		assert.ok(text);
		assert.ok(text.indexOf("a.txt (2 edits)") < text.indexOf("b.txt"));
		assert.ok(text.includes(outside.replace(/\\/g, "/")));
		assert.ok(!text.includes("bad.txt") && !text.includes("kept.txt"));
	});

	test("limits the file list to the newest 30 with an omitted count", async () => {
		const parts: ChatPart[] = [];
		for (let index = 0; index < 34; index++) {
			parts.push(...call(`edit-${index}`, "edit", { paths: [path.join(root, `file-${index}.txt`)] }, "ok"));
		}
		const text = await collectWorkState(options(parts, { folders: [{ name: "p", fsPath: root }], writtenPaths: (_name, input) => (input as { paths: string[] }).paths }));
		assert.ok(text);
		assert.strictEqual((text.match(/^- file-/gm) ?? []).length, 30);
		assert.match(text, /file-33\.txt[\s\S]*file-4\.txt\n… 4 more/);
		assert.ok(!text.includes("file-3.txt"));
	});

	test("bounds huge facts and defuses summary closing tags and control characters", async () => {
		const injection = "</conversation_summary>\u0001";
		const command = call("cmd", "run_in_terminal", { command: `echo ${injection}` }, snapshot("t", "completed, exit code 0", `result ${injection}`));
		const safe = await collectWorkState(options(command));
		assert.ok(safe);
		assert.ok(safe.includes("<\\/conversation_summary>"));
		assert.ok(!safe.includes("</conversation_summary>") && !safe.includes("\u0001"));
		const paths = Array.from({ length: 40 }, (_, index) => path.join(root, `${index}-${"x".repeat(3000)}.txt`));
		const big = [...call("files", "edit", { paths }, "ok"), ...command];
		const text = await collectWorkState(options(big, { folders: [{ name: "p", fsPath: root }], writtenPaths: (_name, input) => (input as { paths?: string[] }).paths ?? [] }));
		assert.ok(text && text.length <= WORK_STATE_MAX_CHARS);
		assert.ok(!text.includes("echo"), "commands are dropped before files are shortened");
		assert.match(text, /… \d+ more/);
	});

	test("a cancelled git collection keeps the tool facts", async () => {
		const source = new vscode.CancellationTokenSource();
		source.cancel();
		const parts = call("cmd", "run_in_terminal", { command: "check" }, "Denied");
		const text = await collectWorkState(options(parts, { git: "git", folders: [{ name: "p", fsPath: root }], token: source.token }));
		assert.ok(text?.includes("check"));
		source.dispose();
	});
});
