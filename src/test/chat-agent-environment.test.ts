import * as assert from "node:assert";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { ChatPromptSource, instructionsForSubagent, SHARED_MEMORY_INSTRUCTIONS } from "../chat/prompt/instructions";
import { SubagentFiles } from "../chat/subagent-files";
import { runAutoChecks, type AutoCheckResult } from "../chat/tools/auto-checks";
import { resolveChecks, withProjectLock } from "../chat/tools/check-tools";
import { compileDangerousCommandRules, DEFAULT_DANGEROUS_COMMANDS } from "../chat/tools/danger";
import { commandHints, NO_MATCH_HINT, shellKind, shellNotes, unfinishedCommand } from "../chat/tools/shell-hints";
import { formatTerminalSnapshot } from "../chat/tools/terminal-tools";
import { parseTerminalResult, terminalRowDetail } from "../chat/webview/tool-details";

const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
const WINDOWS_POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

suite("Agent environment", () => {
	let root: string;
	setup(async () => { root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-env-"))); });
	teardown(async () => { await fs.rm(root, { recursive: true, force: true }); });

	async function write(name: string, text: string): Promise<string> {
		const file = path.join(root, name);
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, text);
		return file;
	}

	suite("PowerShell", () => {
		test("a command PowerShell would wait for is found before it runs", () => {
			for (const command of [
				"rg -n \"\\.subagent|\\\"auto\" package.json",
				"echo 'it is",
				"node -e \"console.log(1)",
				"foreach ($i in 1..3) { $i",
				"echo \"$(Get-Date\"",
			]) {
				assert.match(unfinishedCommand(command, PWSH) ?? "", /^The command was not started: /, command);
			}
			assert.match(unfinishedCommand("rg \"a\\\"b\" src", PWSH) ?? "", /backslash does not escape a quote/);
			assert.match(unfinishedCommand("echo 'x", PWSH) ?? "", /'' for a quote inside single quotes/);
		});

		test("complete commands run, also unusual ones", () => {
			for (const command of [
				"rg -n 'a\"b' src -g '*.ts'",
				"echo \"a `\" b\" 'it''s' \"say \"\"hi\"\"\"",
				"\"$(Get-Date -Format \"yyyy\") and $($x.y)\"",
				"$a = @{ b = @(1, 2); c = $d['e'] } # a ' in a comment",
				"<# it's a block #> ls",
				"$t = @\"\nit's \"here\"\n\"@",
				"cmd --% /c echo \"",
				"[char]0x441; ${env:Path}",
				"git log --format='%h %s' -3 | Select-Object -First 2",
				"node -e \"const a = { b: [1] }; console.log(a)\"",
				"echo )",
				"if ($true) { 1 }# don't",
				"$a = 1# it's",
				"${a'b}",
				"",
			]) {
				assert.strictEqual(unfinishedCommand(command, PWSH), undefined, command);
			}
			assert.strictEqual(unfinishedCommand("echo 'x", "/bin/bash"), undefined, "only PowerShell's rules are known");
			assert.strictEqual(unfinishedCommand("echo 'x", undefined), undefined);
		});

		test("failures come with what to write instead", () => {
			const hint = (command: string, output: string, shell = PWSH) => commandHints(command, { output, exitCode: 1 }, shell).join("\n");
			assert.match(hint("rg a src/*.ts", "rg: src/*.ts: The filename, directory name, or volume label syntax is incorrect. (os error 123)"), /^PowerShell passes \* to rg/);
			assert.match(hint("ls | head -5", "head: The term 'head' is not recognized as a name of a cmdlet"), /no head\. Use Select-Object -First/);
			assert.match(hint("a && b", "The token '&&' is not a valid statement separator in this version.", WINDOWS_POWERSHELL), /no && and \|\|/);
			assert.strictEqual(hint("foo", "The term 'foo' is not recognized as a name of a cmdlet"), "", "nothing useful to say");
			assert.strictEqual(hint("npm test", "1 failing"), "");
			assert.deepStrictEqual(commandHints("echo ok", { output: "ok", exitCode: 0 }, PWSH), []);
		});

		test("Windows PowerShell takes double quotes out of a program's argument, and the result says so", () => {
			const hints = (command: string, shell = WINDOWS_POWERSHELL) => commandHints(command, { output: "", exitCode: 1 }, shell);
			const changed = hints("cd x; rg -n '\"version\": \"2\"' package.json");
			assert.match(changed[0], /^Windows PowerShell removed the double quotes inside an argument of rg/);
			assert.strictEqual(changed.length, 1, "a search for another text proves nothing by finding nothing");
			assert.match(hints("node -e 'console.log(\"x\")'")[0], /argument of node/);
			assert.match(hints("git log --grep \"a `\"b`\"\"")[0], /argument of git/);
			for (const command of ["rg '\\\"version\\\"' package.json", "rg \"plain\" src", "Select-String '\"a\"' b.txt", "rg a src | Select-String '\"b\"'", "echo 'rg \"a\"'"]) {
				assert.ok(!hints(command).some(hint => hint.startsWith("Windows PowerShell removed")), command);
			}
			assert.ok(!hints("rg '\"version\"' package.json", PWSH).some(hint => hint.startsWith("Windows PowerShell removed")), "PowerShell 7 keeps them");
			assert.match(unfinishedCommand("rg \"a\\\"b\" src", WINDOWS_POWERSHELL) ?? "", /rg '\\"name\\"' src/);
			assert.match(unfinishedCommand("rg \"a\\\"b\" src", PWSH) ?? "", /rg '"name"' src/);
		});

		test("a search without matches is not a failure, for the model and in the chat", () => {
			assert.ok(commandHints("cd src; rg -n nothing .", { output: "", exitCode: 1 }, PWSH)[0].startsWith(NO_MATCH_HINT));
			assert.ok(commandHints("rg a; rg b", { output: "x.ts:1:a", exitCode: 1 }, "/bin/bash")[0].startsWith(NO_MATCH_HINT));
			assert.deepStrictEqual(commandHints("rg '(' src", { output: "rg: regex parse error:", exitCode: 1 }, PWSH), []);
			assert.deepStrictEqual(commandHints("rg a | foo", { output: "", exitCode: 1 }, PWSH), []);
			assert.deepStrictEqual(commandHints("rg a", { output: "", exitCode: 0 }, PWSH), []);
			const snapshot = { terminalId: "t", terminalName: "Chat", state: "completed" as const, exitCode: 1, startedAt: 1, durationMs: 400, output: "", truncated: false };
			const parsed = parseTerminalResult(formatTerminalSnapshot(snapshot, 1_000, "sync", commandHints("rg a", snapshot, PWSH)));
			assert.ok(parsed?.nothingFound);
			assert.deepStrictEqual(parsed.notes, []);
			assert.match(terminalRowDetail(parsed), /^nothing found · /);
		});

		test("the prompt names the traps of the user's shell only", () => {
			assert.deepStrictEqual([PWSH, WINDOWS_POWERSHELL, "pwsh", "/bin/zsh", undefined].map(shellKind), ["pwsh", "powershell", "pwsh", "other", "other"]);
			assert.ok(shellNotes(WINDOWS_POWERSHELL)?.includes("&& and ||"));
			assert.ok(!shellNotes(PWSH)?.includes("&& and ||"));
			assert.strictEqual(shellNotes("/bin/zsh"), undefined);
		});
	});

	suite("checks", () => {
		const check = (files: string[], onStart?: (names: string[]) => void, token = new vscode.CancellationTokenSource().token): Promise<AutoCheckResult | undefined> => runAutoChecks(files, {
			roots: () => [root], rules: () => compileDangerousCommandRules([...DEFAULT_DANGEROUS_COMMANDS]), isTrusted: () => true,
		}, token, onStart);
		const config = (folder: string, checks: object[]) => write(path.join(folder, ".subharness/checks.json"), JSON.stringify({ checks }));

		test("are found for projects without package.json", async () => {
			const names = async (files: Record<string, string>) => {
				await fs.rm(root, { recursive: true, force: true });
				for (const [name, text] of Object.entries(files)) { await write(name, text); }
				return resolveChecks(root).map(item => `${item.name}${item.auto ? "*" : ""}: ${item.command}`);
			};
			assert.deepStrictEqual(await names({ "Cargo.toml": "" }), ["compile*: cargo check", "test: cargo test"]);
			assert.deepStrictEqual(await names({ "go.mod": "" }), ["compile*: go build ./...", "lint*: go vet ./...", "test: go test ./..."]);
			assert.deepStrictEqual(await names({ "pyproject.toml": "[tool.ruff]\n[tool.pytest.ini_options]" }), ["lint*: python -m ruff check .", "test: python -m pytest -q"]);
			assert.deepStrictEqual(await names({ "setup.cfg": "[metadata]" }), []);
			assert.deepStrictEqual(await names({ "CMakeLists.txt": "" }), [], "a project that was never configured");
			assert.deepStrictEqual(await names({ "CMakeLists.txt": "", "build/CMakeCache.txt": "", "build/CTestTestfile.cmake": "" }),
				["compile: cmake --build build", "test: ctest --test-dir build --output-on-failure"], "a build may take long, so it does not run unasked");
			assert.deepStrictEqual(await names({ "package.json": JSON.stringify({ scripts: { build: "x", typecheck: "x", lint: "x", test: "x" } }) }),
				["compile: npm run build", "typecheck*: npm run typecheck", "lint*: npm run lint", "test: npm run test"]);
			await config(".", [{ name: "lint", command: "x", auto: false }, { name: "unit", command: "y", auto: true }]);
			assert.deepStrictEqual(resolveChecks(root).filter(item => item.auto).map(item => item.name), ["unit"]);
			await config(".", [{ name: "lint", command: "x", auto: "yes" }]);
			assert.throws(() => resolveChecks(root), /auto in checks\.json/);
		});

		test("run unasked for the project a file belongs to, and report only failures", async () => {
			await config(".", [{ name: "compile", command: "node -e \"process.exit(1)\"" }]);
			await config("inner", [
				{ name: "compile", command: "node -e \"console.log('src/a.ts(1,2): error TS1: bad'); process.exit(2)\"" },
				{ name: "lint", command: "node -v" },
				{ name: "test", command: "node -e \"process.exit(9)\"" },
			]);
			const started: string[][] = [];
			const result = await check([path.join(root, "inner", "src", "a.ts")], names => started.push(names));
			assert.deepStrictEqual(started, [["compile", "lint"]]);
			assert.strictEqual(result?.summary, "compile in inner FAILED (exit 2), lint in inner PASSED");
			assert.match(result?.failures ?? "", /^compile \(node .* in inner\) FAILED \(exit 2\)\nTypeScript errors: 1\nsrc\/a\.ts\(1,2\)/);
			await config("inner", [{ name: "lint", command: "node -v" }]);
			assert.deepStrictEqual(await check([path.join(root, "inner", "a.ts")]), { summary: "lint in inner PASSED" });
		});

		test("do not wait for long when another check keeps the project busy, and run once per project", async () => {
			await config(".", [{ name: "lint", command: "node -v" }]);
			let release = (): void => undefined;
			const gate = new Promise<void>(resolve => { release = resolve; });
			const token = new vscode.CancellationTokenSource().token;
			const busy = withProjectLock(root, token, () => gate);
			const options = { roots: () => [root], rules: () => [], isTrusted: () => true };
			assert.deepStrictEqual(await runAutoChecks([path.join(root, "a.ts")], { ...options, timeoutMs: 50 }, token), { summary: "lint did not run, another check kept the project busy" });
			release();
			await busy;
			if (process.platform === "win32") {
				const started: string[][] = [];
				await runAutoChecks([path.join(root, "a.ts"), path.join(root.toUpperCase(), "b.ts")], options, token, names => started.push(names));
				assert.deepStrictEqual(started, [["lint"]]);
			}
		});

		test("stay out for texts, other folders, untrusted workspaces and commands that need a yes or repair files", async () => {
			await config(".", [{ name: "lint", command: "node -v" }]);
			assert.strictEqual(await check([path.join(root, "README.md"), path.join(root, "node_modules", "x", "a.js"), path.join(path.dirname(root), "elsewhere.ts")]), undefined);
			assert.strictEqual(await runAutoChecks([path.join(root, "a.ts")], { roots: () => [root], rules: () => [], isTrusted: () => false }, new vscode.CancellationTokenSource().token), undefined);
			await fs.rm(path.join(root, ".subharness"), { recursive: true });
			await write("package.json", JSON.stringify({ scripts: { compile: "rm -rf out && tsc", lint: "eslint --fix ." } }));
			assert.strictEqual(await check([path.join(root, "a.ts")]), undefined);
			await write("package.json", "not json");
			assert.strictEqual(await check([path.join(root, "a.ts")]), undefined);
		});

		test("take turns in a folder, and a cancelled one does not wait", async () => {
			const order: string[] = [];
			let release = (): void => undefined;
			const gate = new Promise<void>(resolve => { release = resolve; });
			const never = new vscode.CancellationTokenSource();
			const first = withProjectLock(root, never.token, async () => { order.push("first"); await gate; order.push("first ends"); });
			const source = new vscode.CancellationTokenSource();
			const second = withProjectLock(root, source.token, async () => { order.push("cancelled"); });
			const third = withProjectLock(root, never.token, async () => { order.push("third"); });
			await new Promise(resolve => setTimeout(resolve, 20));
			assert.deepStrictEqual(order, ["first"]);
			source.cancel();
			await second;
			await new Promise(resolve => setTimeout(resolve, 20));
			const gone = new vscode.CancellationTokenSource();
			const last = withProjectLock(root, gone.token, async () => { order.push("last"); });
			gone.cancel();
			await last;
			const later = withProjectLock(root, never.token, async () => { order.push("later"); });
			await new Promise(resolve => setTimeout(resolve, 20));
			assert.deepStrictEqual(order, ["first", "cancelled", "last"], "the others still wait for the first");
			release();
			await Promise.all([first, third, later]);
			assert.deepStrictEqual(order, ["first", "cancelled", "last", "first ends", "third", "later"]);
		});
	});

	suite("subagents", () => {
		test("get short instructions without the main agent's sections", async () => {
			const rules = "# Rules\n\n<!-- subharness:main -->\n## Release\n\nTag it.\n<!-- /subharness:main -->\n\n## Code\n\nTabs.\n\n  <!-- subharness:main -->\nDelegate.\n  <!-- /subharness:main -->\n";
			assert.strictEqual(instructionsForSubagent(rules), "# Rules\n\n## Code\n\nTabs.");
			assert.strictEqual(instructionsForSubagent("Use <!-- subharness:main --> inline"), "Use <!-- subharness:main --> inline", "an unfinished mark hides nothing");
			await write("AGENTS.md", rules.replaceAll("\n", "\r\n"));
			const source = new ChatPromptSource({ folders: () => [{ name: "repo", fsPath: root }], memoryEnabled: () => true });
			const main = await source.systemPrompt();
			const sub = await source.systemPrompt({ forSubagent: true });
			assert.ok(main.includes("Tag it.") && main.includes(SHARED_MEMORY_INSTRUCTIONS));
			assert.ok(!sub.includes("Tag it.") && !sub.includes("Delegate.") && !sub.includes(SHARED_MEMORY_INSTRUCTIONS));
			assert.ok(sub.includes("Tabs.") && sub.includes("run_checks") && sub.includes("<environment_info>"));
			await write("AGENTS.md", "<!-- subharness:main -->\nOnly for the main agent.\n<!-- /subharness:main -->\n");
			assert.ok(!(await source.systemPrompt({ forSubagent: true })).includes("<instructions>"));
		});

		test("answer for files their commands wrote, not for those other agents did", async () => {
			const own = await write("own.ts", "one\n");
			const other = await write("other.ts", "one\n");
			const old = new Date(Date.now() - 60_000);
			await fs.utimes(own, old, old);
			await fs.utimes(other, old, old);
			const files = new SubagentFiles();
			await files.watch([own, other]);
			assert.strictEqual(await files.during(async () => { await fs.writeFile(own, "two\n"); return "ran"; }), "ran");
			await new Promise(resolve => setTimeout(resolve, 60));
			await fs.writeFile(other, "two\n");
			assert.deepStrictEqual(await files.changed(), [own]);
			assert.strictEqual(await files.report([root]), "\n\nFiles changed by this subagent:\n- own.ts (+1, −1; written while a command ran)");
			await fs.writeFile(own, "one\n");
			assert.deepStrictEqual(await files.changed(), [], "the old text is back");
			const created = path.join(root, "new.ts");
			await files.capture([created]);
			assert.deepStrictEqual(await files.changed(), []);
			await fs.writeFile(created, "x");
			assert.deepStrictEqual(await files.changed(), [created]);
		});
	});
});
