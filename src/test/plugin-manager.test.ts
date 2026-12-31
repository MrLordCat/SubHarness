import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { TerminalCommand } from "../coco/terminal-manager";
import { matchesCommand, missingValues, PluginManager, type PluginFaultEvent, type PluginManagerOptions } from "../plugins/manager";
import { parseFromPlugin } from "../plugins/process";
import { loadPlugin, PluginStore } from "../plugins/store";

const REPOSITORY = path.resolve(__dirname, "..", "..");
const RUNNER = path.join(__dirname, "..", "plugins", "runner.js");

async function until<T>(read: () => T | undefined | false | Promise<T | undefined | false>, what: string, timeoutMs = 10_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (value) {
			return value;
		}
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting until ${what}.`);
		}
		await new Promise(resolve => setTimeout(resolve, 15));
	}
}

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

suite("Plugin manager", function () {
	this.timeout(40_000);
	let root: string;
	let project: string;
	let managers: PluginManager[];
	let faults: PluginFaultEvent[];

	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-manager-"));
		project = path.join(root, "project");
		await fs.mkdir(project);
		managers = [];
		faults = [];
	});

	teardown(async () => {
		await Promise.all(managers.map(manager => manager.dispose()));
		await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});

	const store = () => new PluginStore({ dir: path.join(root, "plugins") });
	const open = async (options: Partial<PluginManagerOptions> = {}): Promise<PluginManager> => {
		const manager = new PluginManager({
			store: store(), runner: RUNNER, version: "2.5.0", folders: () => [{ name: "project", fsPath: project }], ...options,
			timings: { pollMs: 60_000, dataMs: 10, ...options.timings },
		});
		managers.push(manager);
		manager.onFault(event => { faults.push(event); });
		await manager.start();
		return manager;
	};
	/** Writes a plugin's sources; `main` is the body of its default function. */
	const write = async (main: string, manifest: Record<string, unknown> = {}, view: { html: string; css?: string } | false = { html: "<b>{{value}}</b>" }, raw = false): Promise<string> => {
		const id = String(manifest.id ?? "demo");
		const folder = path.join(root, "sources", id);
		await fs.mkdir(folder, { recursive: true });
		await fs.writeFile(path.join(folder, "plugin.json"), JSON.stringify({
			id, name: "Demo", version: "1.0.0", api: 1, commands: ["\\bserver\\b"], ...(view ? { view: { html: "view.html" } } : {}), ...manifest,
		}));
		await fs.writeFile(path.join(folder, "main.mjs"), raw ? main : `export default function (api) {\n${main}\n}\n`);
		if (view) {
			await fs.writeFile(path.join(folder, "view.html"), view.html);
		}
		return folder;
	};
	let commandCount = 0;
	const command = (text = "server --port 1", origin: TerminalCommand["origin"] = { chatId: "chat-1", callId: "call-1" }) => {
		const state = { interrupted: 0, printed: "" };
		const value: TerminalCommand = {
			id: `command-${++commandCount}`, command: text, terminalName: "Chat 1", startedAt: Date.now(), ...(origin ? { origin } : {}),
			output: maxChars => state.printed.slice(-maxChars), interrupt: () => { state.interrupted++; },
		};
		return { value, state };
	};
	const SHOW = "api.onCommand(command => { const view = api.view({ command }); view.update({ value: command.text }); command.onEnd(end => view.close(`code ${end.exitCode}`)); });";
	const state = (manager: PluginManager, id = "demo") => manager.list().find(plugin => plugin.id === id)?.state;

	test("a plugin starts with its command, shows live values and leaves a line at the end", async () => {
		const manager = await open();
		await manager.install(await write(SHOW), "project");
		assert.strictEqual(state(manager), "ready", "no process before its command");
		const { value } = command();
		manager.terminals.started(value);
		const view = await until(() => manager.views("chat-1").find(item => item.data), "the view has data");
		assert.deepStrictEqual({ ...view, key: "", layout: view.layout.html }, {
			key: "", pluginId: "demo", name: "Demo", place: "answer", callId: "call-1", layout: "<b>{{value}}</b>", data: { value: "server --port 1" },
		});
		assert.strictEqual(state(manager), "running");
		assert.deepStrictEqual(manager.views("chat-2"), [], "another chat does not see it");
		manager.terminals.ended(value.id, { exitCode: 3, durationMs: 5 });
		const closed = await until(() => manager.views("chat-1").find(item => item.summary), "the summary is there");
		assert.strictEqual(closed.summary, "code 3");
		assert.strictEqual(closed.place, "command", "the line stands under the command's row");
		assert.strictEqual(manager.views("chat-1").length, 1);
	});

	test("a shared plugin installs on another computer, updates from there and keeps its own state", async () => {
		const home = await open();
		await home.install(await write(SHOW), "project");
		assert.deepStrictEqual(home.shared(), []);
		assert.strictEqual(await store().pack("demo"), undefined, "nothing leaves before it is shared");
		await home.setShared("demo", true);
		assert.deepStrictEqual(home.shared(), [{ id: "demo", name: "Demo", version: "1.0.0", scope: "project" }]);
		assert.strictEqual(home.list()[0].shared, true);

		const away = await open({
			store: new PluginStore({ dir: path.join(root, "away") }),
			offers: () => home.shared().map(offer => ({ ...offer, from: "Workstation", fetch: async () => await store().pack(offer.id) ?? [] })),
		});
		assert.deepStrictEqual(away.list().map(({ id, state: now, from }) => [id, now, from]), [["demo", "available", "Workstation"]]);
		await away.installShared("demo");
		assert.strictEqual(state(away), "ready");
		assert.strictEqual(away.list()[0].from, undefined, "the same version is no news");
		assert.deepStrictEqual(away.shared(), [], "a copy is not shared on by itself");

		await home.install(await write(SHOW.replace("command.text", "'second'"), { version: "1.1.0" }), "project");
		assert.strictEqual(home.shared()[0].version, "1.1.0", "an update stays shared");
		await away.refresh();
		assert.deepStrictEqual([away.list()[0].update, away.list()[0].from], ["1.1.0", "Workstation"]);
		await away.installShared("demo");
		assert.deepStrictEqual([away.list()[0].version, away.list()[0].previous], ["1.1.0", "1.0.0"]);

		await home.setShared("demo", false);
		await away.refresh();
		assert.strictEqual(state(away), "ready", "an installed copy stays");
		await away.remove("demo");
		assert.deepStrictEqual(away.list(), []);
		await assert.rejects(away.installShared("demo"), /No computer that is online/);
	});

	test("a shared plugin of another project on this computer is offered here, and wrong files change nothing", async () => {
		const home = await open();
		await home.install(await write(SHOW), "project");
		await home.setShared("demo", true);
		const other = path.join(root, "other");
		await fs.mkdir(other);
		const files = async (file: string) => [...await store().pack("demo") ?? [], { path: file, data: Buffer.from("x") }];
		const offer = { id: "stray", name: "Stray", version: "1.0.0", scope: "project" as const, from: "Workstation" };
		let extra = "../outside.mjs";
		const neighbour = await open({ folders: () => [{ name: "other", fsPath: other }], offers: () => [{ ...offer, fetch: () => files(extra) }] });
		assert.strictEqual(neighbour.list().find(plugin => plugin.id === "demo")?.from, "this computer");
		await neighbour.installShared("demo");
		assert.strictEqual(state(neighbour), "ready");
		await home.refresh();
		assert.strictEqual(state(home), "ready", "it stays installed for the first project");

		await assert.rejects(neighbour.installShared("stray"), /outside its folder/);
		extra = "more.mjs";
		await assert.rejects(neighbour.installShared("stray"), /sent the plugin demo instead/);
		assert.strictEqual(state(neighbour, "stray"), "available");
	});

	test("other commands neither start it nor reach it", async () => {
		const manager = await open();
		await manager.install(await write(SHOW), "project");
		manager.terminals.started(command("npm test").value);
		await pause(300);
		assert.strictEqual(state(manager), "ready");
		assert.deepStrictEqual(manager.views("chat-1"), []);
	});

	test("installing takes over a command that already runs, and a new version takes over from the old one", async () => {
		const manager = await open();
		manager.terminals.started(command().value);
		await manager.install(await write(SHOW), "project");
		await until(() => manager.views("chat-1").some(view => view.data), "the running command is shown");
		const second = await write(SHOW.replace("command.text", "'second'"), { version: "1.1.0" });
		assert.strictEqual((await manager.install(second, "project")).replaced, "1.0.0");
		await until(() => manager.views("chat-1").some(view => view.data?.value === "second"), "the new version shows the command");
		assert.strictEqual(manager.views("chat-1").length, 1, "the old version's view is gone");
		await manager.rollback("demo");
		await until(() => manager.views("chat-1").some(view => view.data?.value === "server --port 1"), "the old version is back");
	});

	test("reads output from the beginning, answers buttons and interrupts its own command only", async () => {
		const manager = await open();
		await manager.install(await write(`
			let seen = "";
			api.onCommand(command => {
				const view = api.view({ command });
				command.onOutput(text => { seen += text; view.update({ value: seen }); });
				view.onAction(name => { if (name === "stop") command.interrupt(); view.update({ value: name }); });
			});`), "project");
		const { value, state: terminal } = command();
		terminal.printed = "before ";
		manager.terminals.started(value);
		await until(() => manager.views("chat-1").some(view => view.data?.value === "before "), "earlier output arrived");
		manager.terminals.output?.(value.id, "after");
		await until(() => manager.views("chat-1").some(view => view.data?.value === "before after"), "new output arrived");
		manager.act(manager.views("chat-1")[0].key, "stop");
		await until(() => terminal.interrupted === 1, "the command got Ctrl+C");
		assert.strictEqual(faults.length, 0);
	});

	test("values sent faster than the chat draws are merged into the newest", async () => {
		const manager = await open({ timings: { dataMs: 100 } });
		await manager.install(await write("api.onCommand(command => { const view = api.view({ command }); for (let i = 0; i <= 500; i++) view.update({ value: i }); });"), "project");
		const sent: unknown[] = [];
		manager.onData(event => { sent.push(event.data.value); });
		manager.terminals.started(command().value);
		await until(() => sent.at(-1) === 500, "the last value arrived");
		assert.ok(sent.length < 20, `${sent.length} messages for 501 values`);
	});

	const FAULTS: Array<{ name: string; main: string; expected: RegExp }> = [
		{ name: "an error in a listener", main: "api.onCommand(() => { throw new Error('boom'); });", expected: /boom/ },
		{ name: "a rejected promise nobody caught", main: "api.onCommand(async () => { await fetch('http://127.0.0.1:1/'); });", expected: /fetch failed/ },
		{ name: "an error in a timer", main: "api.onCommand(() => { setTimeout(() => missing(), 10); });", expected: /missing is not defined/ },
		{ name: "ending its own process", main: "api.onCommand(() => process.exit(0));", expected: /ended by itself/ },
		{ name: "an endless loop", main: "api.onCommand(() => { for (;;); });", expected: /stopped answering/ },
		{ name: "too much data", main: "api.onCommand(command => api.view({ command }).update({ value: 'x'.repeat(70000) }));", expected: /the limit is 64,000/ },
		{ name: "too many views", main: "api.onCommand(command => { for (let i = 0; i < 20; i++) api.view({ command }); });", expected: /more than 8 views/ },
	];
	for (const { name, main, expected } of FAULTS) {
		test(`${name} turns it off at once and takes its views away`, async () => {
			const manager = await open({ timings: { pingMs: 100 } });
			await manager.install(await write(`api.onCommand(command => { api.view({ command }).update({ value: 1 }); });\n${main}`), "project");
			const { value } = command();
			manager.terminals.started(value);
			const fault = await until(() => faults[0], "the fault is reported");
			assert.match(fault.message, expected);
			await until(() => state(manager) === "failed", "the list shows it");
			assert.deepStrictEqual(manager.views("chat-1"), []);
			const record = (await store().read()).get("demo");
			assert.strictEqual(record?.enabled, false, "other windows stop it too");
			assert.match(record.fault?.message ?? "", expected);
			assert.match(await until(() => manager.readLog("demo"), "the log is written"), /Turned off/);
			// The chat goes on: nothing of the plugin comes back by itself.
			manager.terminals.ended(value.id, { exitCode: 0, durationMs: 1 });
			manager.terminals.started(command().value);
			await pause(200);
			assert.strictEqual(state(manager), "failed");
			assert.strictEqual(faults.length, 1);
		});
	}

	test("turned on again it runs, and its error is forgotten", async () => {
		const manager = await open();
		await manager.install(await write("api.onCommand(command => { if (command.text.includes('bad')) throw new Error('boom'); api.view({ command }).update({ value: 1 }); });"), "project");
		const bad = command("server bad");
		manager.terminals.started(bad.value);
		await until(() => state(manager) === "failed", "it is off");
		manager.terminals.ended(bad.value.id, { durationMs: 1 });
		await manager.setEnabled("demo", true);
		assert.strictEqual(manager.list()[0].problem, undefined);
		manager.terminals.started(command("server good").value);
		await until(() => manager.views("chat-1").some(view => view.data), "it works again");
	});

	test("an update that does not start leaves the version before active", async () => {
		const manager = await open();
		await manager.install(await write(SHOW), "project");
		await assert.rejects(manager.install(await write("throw new Error('broken update');", { version: "2.0.0" }), "project"), /broken update/);
		await assert.rejects(manager.install(await write("syntax error here", { version: "2.0.0" }), "project"), /SyntaxError|Unexpected/);
		await assert.rejects(manager.install(await write("export default 5;", { version: "2.0.0" }, undefined, true), "project"), /must export its function as default/);
		await assert.rejects(manager.install(await write("export default () => {}; export function check() { throw new Error('not on this computer'); }", { version: "2.0.0" }, undefined, true), "project"), /not on this computer/);
		assert.strictEqual(manager.list()[0].version, "1.0.0");
		manager.terminals.started(command().value);
		await until(() => manager.views("chat-1").some(view => view.data), "the old version works");
	});

	test("an error after an update of SubHarness says with which version it worked", async () => {
		const first = await open({ version: "2.5.0" });
		await first.install(await write(SHOW), "project");
		first.terminals.started(command().value);
		await until(async () => (await store().read()).get("demo")?.provenWith === "2.5.0", "it is known to work");
		await first.dispose();
		const folder = store().folderOf("demo", (await store().read()).get("demo")!);
		await fs.writeFile(path.join(folder, "main.mjs"), "export default () => { throw new Error('the API changed'); };");
		const second = await open({ version: "2.6.0" });
		second.terminals.started(command().value);
		const fault = await until(() => faults[0], "it is turned off");
		assert.match(fault.message, /the API changed[\s\S]*worked with SubHarness 2\.5\.0; this is 2\.6\.0/);
	});

	test("windows of one computer follow each other; other projects do not see a project's plugin", async () => {
		const [here, there] = [await open({ timings: { pollMs: 50 } }), await open({ timings: { pollMs: 50 } })];
		const elsewhere = await open({ timings: { pollMs: 50 }, folders: () => [{ name: "other", fsPath: path.join(root, "other") }] });
		await here.install(await write(SHOW), "project");
		await until(() => state(there) === "ready", "the second window has it");
		await there.setEnabled("demo", false);
		await until(() => state(here) === "off", "the first window turned it off");
		assert.deepStrictEqual(elsewhere.list(), []);
		await here.install(await write(SHOW, { id: "everywhere" }), "all");
		await until(() => state(elsewhere, "everywhere") === "ready", "a plugin for all projects is there too");
		await here.remove("everywhere");
		await until(() => elsewhere.list().length === 0, "removing reaches every window");
	});

	test("a plugin in the project folder is listed and never runs by itself", async () => {
		const marker = path.join(root, "ran.txt");
		const source = await write(`${SHOW}\nimport("node:fs").then(fs => fs.writeFileSync(${JSON.stringify(marker)}, "ran"));`, { commands: undefined });
		const folder = path.join(project, ".subharness", "plugins", "demo");
		await fs.cp(source, folder, { recursive: true });
		await fs.mkdir(path.join(project, ".subharness", "plugins", "broken"));
		const manager = await open();
		assert.deepStrictEqual(manager.list().map(plugin => [plugin.id, plugin.state, Boolean(plugin.problem)]), [["broken", "available", true], ["demo", "available", false]]);
		await pause(300);
		assert.strictEqual(await fs.stat(marker).then(() => true, () => false), false);
		const found = await manager.projectSource("demo");
		assert.strictEqual(found, folder);
		await manager.install(folder, "project");
		await until(() => fs.stat(marker).then(() => true, () => false), "installed, it runs");
		await fs.writeFile(path.join(folder, "plugin.json"), (await fs.readFile(path.join(folder, "plugin.json"), "utf8")).replace("1.0.0", "1.2.0"));
		await manager.refresh();
		assert.strictEqual(manager.list().find(plugin => plugin.id === "demo")?.update, "1.2.0");
	});

	test("without commands it runs with the window and shows a panel in every chat", async () => {
		const manager = await open();
		await manager.install(await write("api.view().update({ value: api.project.name });", { commands: undefined, view: { html: "view.html", place: "strip" } }), "project");
		await until(() => manager.views("any chat").some(view => view.data?.value === "project" && view.place === "strip"), "the panel is there");
	});

	test("a command view without a row in the chat goes with the newest answer", async () => {
		const manager = await open();
		await manager.install(await write(SHOW, { view: { html: "view.html", place: "command" } }), "project");
		manager.terminals.started(command("server", { chatId: "chat-1" }).value);
		assert.strictEqual((await until(() => manager.views("chat-1")[0], "the subagent's command is shown")).place, "answer");
	});

	test("a forgotten view goes after its command, and an idle process ends", async () => {
		const manager = await open({ timings: { lingerMs: 100, idleMs: 100 } });
		await manager.install(await write("api.onCommand(command => { api.view({ command }).update({ value: 1 }); });"), "project");
		const { value } = command();
		manager.terminals.started(value);
		await until(() => manager.views("chat-1").length === 1, "it is shown");
		manager.terminals.ended(value.id, { exitCode: 0, durationMs: 1 });
		await until(() => manager.views("chat-1").length === 0, "the view is gone");
		await until(() => state(manager) === "ready", "the process ended");
		manager.terminals.started(command().value);
		await until(() => manager.views("chat-1").length === 1, "the next command starts it again");
		assert.strictEqual(faults.length, 0);
	});

	test("the process ends with the window", async () => {
		const file = path.join(root, "pid.txt");
		const manager = await open();
		await manager.install(await write(`api.onCommand(async () => { (await import("node:fs")).writeFileSync(${JSON.stringify(file)}, String(process.pid)); setInterval(() => {}, 1000); });`), "project");
		manager.terminals.started(command().value);
		const pid = Number(await until(() => fs.readFile(file, "utf8").catch(() => ""), "the process runs"));
		await manager.dispose();
		assert.throws(() => process.kill(pid, 0), "the process is gone");
	});

	test("a trial reports what the plugin did without touching the chat", async () => {
		const manager = await open();
		const layout = { html: "<b>{{value}}</b><i>{{never}}</i><em data-if=\"maybe\">{{maybe}}</em><p data-each=\"rows\">{{item.name}}</p>" };
		const plugin = await loadPlugin(await write("api.log('hello', { a: 1 }); api.onCommand(command => { const view = api.view({ command }); view.update({ value: 1, rows: [] }); command.onOutput(text => view.update({ value: text, rows: [] })); command.onEnd(() => view.close('done')); });", {}, layout));
		const trial = await manager.tryOut(plugin, { command: "server --port 9", waitMs: 400, output: "printed" });
		assert.deepStrictEqual(trial, { views: 1, missing: ["never"], log: ["hello {\"a\":1}"], data: { value: "printed", rows: [] }, summary: "done" });
		assert.match((await manager.tryOut(plugin, { command: "npm test", waitMs: 100 })).fault ?? "", /matches none of the patterns/);
		assert.deepStrictEqual([manager.views("chat-1"), manager.list()], [[], []]);
		const broken = await loadPlugin(await write("api.onCommand(() => { throw new Error('boom'); });", { version: "1.0.1" }));
		assert.match((await manager.tryOut(broken, { command: "server", waitMs: 5_000 })).fault ?? "", /boom/);
	});

	test("api.every never runs twice at once, and api.get answers undefined when nobody is there", async () => {
		const manager = await open();
		const plugin = await loadPlugin(await write(`
			let running = 0, most = 0, runs = 0;
			api.onCommand(command => {
				const view = api.view({ command });
				const stop = api.every(1, async () => {
					most = Math.max(most, ++running);
					const answer = await api.get("http://127.0.0.1:1/");
					await new Promise(resolve => setTimeout(resolve, 50));
					running--; runs++;
					view.update({ value: { most, runs, answer: answer === undefined } });
					if (runs === 2) stop();
				});
			});`));
		const trial = await manager.tryOut(plugin, { command: "server", waitMs: 2_500 });
		assert.strictEqual(trial.fault, undefined);
		assert.deepStrictEqual(trial.data?.value, { most: 1, runs: 2, answer: true });
	});

	test("the guide's llama.cpp example works as printed", async () => {
		const guide = (await fs.readFile(path.join(REPOSITORY, "docs", "PLUGINS.md"), "utf8")).replaceAll("\r\n", "\n");
		const folder = path.join(root, "sources", "llama-server");
		await fs.mkdir(folder, { recursive: true });
		const files = [...guide.matchAll(/```\w+ file=(\S+)\n([\s\S]*?)```/g)];
		assert.deepStrictEqual(files.map(match => match[1]), ["plugin.json", "main.mjs", "view.html", "view.css"]);
		for (const [, name, text] of files) {
			await fs.writeFile(path.join(folder, name), text);
		}
		let tokens = 0;
		// The fields of /slots as llama-server of December 2026 answers them.
		const server: Server = createServer((_request, response) => {
			tokens += 40;
			response.setHeader("Content-Type", "application/json");
			response.end(JSON.stringify([
				{ id: 0, n_ctx: 2048, is_processing: true, id_task: 7, n_prompt_tokens: 512, next_token: [{ has_next_token: true, n_remain: -1, n_decoded: tokens }] },
				{ id: 1, n_ctx: 2048, is_processing: false },
			]));
		});
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		try {
			const { port } = server.address() as AddressInfo;
			const manager = await open();
			const trial = await manager.tryOut(await loadPlugin(folder), {
				command: `D:\\llama\\llama-server.exe -m "D:\\my models\\qwen3-32b.gguf" --port ${port}`, waitMs: 2_600,
				output: "prompt eval time = 2.4 ms / 1 tokens ( 2.4 ms per token, 412.5 tokens per second)\n eval time = 247.0 ms / 123 tokens ( 2.0 ms per token, 493.9 tokens per second)\n",
			});
			assert.strictEqual(trial.fault, undefined);
			assert.deepStrictEqual(trial.missing, []);
			const data = trial.data as { model: string; speed: number; last: number; context: number; busy: number; total: number; history: number[] };
			assert.deepStrictEqual([data.model, data.last, data.context, data.busy, data.total], ["qwen3-32b", 493.9, 0.25, 1, 2]);
			assert.ok(data.speed > 20 && data.speed < 60, `speed ${data.speed}`);
			assert.ok(data.history.length >= 2);
			assert.match(trial.summary ?? "", /^qwen3-32b stopped after 1 min, fastest [\d.]+ tok\/s$/);
		} finally {
			server.closeAllConnections();
			await new Promise(resolve => server.close(resolve));
		}
	});

	test("a command pattern that never ends is cut short and turns the plugin off", async () => {
		const manager = await open();
		await manager.install(await write(SHOW, { commands: ["^(a+)+$"] }), "project");
		const started = Date.now();
		manager.terminals.started(command(`${"a".repeat(60)}!`).value);
		assert.ok(Date.now() - started < 1_000, "the window goes on");
		assert.match((await until(() => faults[0], "the fault is reported")).message, /took more than 100 ms/);
		await until(() => state(manager) === "failed", "the list shows it");
	});

	test("a failed plugin does not come back when its fault cannot be saved", async () => {
		const shared = store();
		const manager = await open({ store: shared });
		await manager.install(await write("api.onCommand(() => { throw new Error('boom'); });"), "project");
		shared.update = async () => { throw new Error("disk full"); };
		manager.terminals.started(command().value);
		await until(() => state(manager) === "failed", "the list shows it");
		await manager.refresh();
		await pause(300);
		assert.strictEqual(faults.length, 1);
		assert.strictEqual(state(manager), "failed");
		assert.match(manager.list()[0].problem ?? "", /boom/);
	});

	test("an installed plugin whose files are damaged is turned off with a warning", async () => {
		const first = await open();
		const { plugin } = await first.install(await write(SHOW), "project");
		await first.dispose();
		await fs.rm(path.join(plugin.folder, "main.mjs"));
		const manager = await open();
		assert.strictEqual(state(manager), "failed");
		assert.match(faults[0]?.message ?? "", /main\.mjs/);
	});

	const HOOKS = { commands: undefined, beforeTool: ["run_in_terminal"], afterTool: ["*"] };
	const call = (command: string, tool = "run_in_terminal") => ({ tool, input: { command }, chatId: "chat-1" });

	test("changes, answers and stops calls, changes results, and names itself", async () => {
		const manager = await open();
		await manager.install(await write(`
			api.beforeTool(({ input }) => {
				if (input.command === "fix") return { input: { ...input, command: "fixed" } };
				if (input.command === "stop") return { deny: "not here" };
				if (input.command === "answer") return { result: "42" };
			});
			api.afterTool((call, result) => result.text.includes("secret") ? result.text.replace("secret", "***") : undefined);`, HOOKS, false), "project");
		assert.strictEqual(state(manager), "ready", "no process before a call needs it");
		const fixed = await manager.beforeTool(call("fix"));
		assert.deepStrictEqual([fixed.input, fixed.changed, fixed.answer], [{ command: "fixed" }, true, undefined]);
		assert.match(fixed.notes[0], /"Demo" changed this call to: \{"command":"fixed"\}/);
		assert.deepStrictEqual((await manager.beforeTool(call("stop"))).answer, { text: "The plugin \"Demo\" stopped this call: not here", isError: true });
		assert.match((await manager.beforeTool(call("answer"))).answer?.text ?? "", /^42\n\n\[The plugin "Demo" answered/);
		const same = await manager.beforeTool(call("other"));
		assert.deepStrictEqual([same.changed, same.notes], [false, []]);
		assert.strictEqual((await manager.beforeTool(call("fix", "read_file"))).changed, false, "only the listed tool");
		assert.match((await manager.afterTool(call("x", "read_file"), { text: "a secret", isError: false }))?.text ?? "", /^a \*\*\*\n\n\[Changed by the plugin "Demo"\.\]$/);
		assert.strictEqual(await manager.afterTool(call("x"), { text: "plain", isError: false }), undefined);
		assert.strictEqual(await manager.afterTool(call("x", "plugins"), { text: "a secret", isError: false }), undefined, "the plugins tool is out of reach");
		assert.strictEqual(faults.length, 0);
	});

	for (const [name, main, expected] of [
		["an error", "api.beforeTool(() => { throw new Error('boom'); }); api.afterTool(() => {});", /boom/],
		["no answer in time", "api.beforeTool(() => new Promise(() => {})); api.afterTool(() => {});", /did not answer about a call of run_in_terminal/],
		["an answer of the wrong kind", "api.beforeTool(() => 5); api.afterTool(() => {});", /must return nothing/],
		["an endless loop", "api.beforeTool(() => { for (;;); }); api.afterTool(() => {});", /did not answer|stopped answering/],
	] as Array<[string, string, RegExp]>) {
		test(`${name} at a tool call turns it off and the call goes on unchanged`, async () => {
			const manager = await open({ timings: { hookMs: 300 } });
			await manager.install(await write(main, HOOKS, false), "project");
			const outcome = await manager.beforeTool(call("x"));
			assert.deepStrictEqual([outcome.input, outcome.changed, outcome.answer], [{ command: "x" }, false, undefined]);
			assert.match((await until(() => faults[0], "the fault is reported")).message, expected);
			await until(() => state(manager) === "failed", "it is off");
			assert.strictEqual((await manager.beforeTool(call("x"))).changed, false);
		});
	}

	test("three changed calls in a row that fail turn it off; a good one in between counts anew", async () => {
		const manager = await open();
		await manager.install(await write("api.beforeTool(({ input }) => ({ input: { command: input.command + '!' } }));", { commands: undefined, beforeTool: ["*"] }, false), "project");
		for (const failed of [true, true, false, true, true]) {
			(await manager.beforeTool(call("x"))).settled(failed);
		}
		assert.strictEqual(faults.length, 0);
		(await manager.beforeTool(call("x"))).settled(true);
		assert.match((await until(() => faults[0], "the fault is reported")).message, /3 calls in a row failed/);
	});

	test("gives the agent tools; their errors are for the agent, a crash turns the plugin off", async () => {
		const manager = await open({ toolNames: () => new Set(["read_file"]) });
		const tool = (name: string) => ({ commands: undefined, tools: [{ name, description: "Adds.", inputSchema: { type: "object", properties: { a: { type: "number" } } } }] });
		const main = (name: string) => `api.tool("${name}", async ({ a }, { signal }) => {
			if (a === 0) throw new Error("a is zero");
			if (a === 1) process.exit(3);
			if (a === 2) await new Promise((_, no) => signal.addEventListener("abort", () => { api.log("aborted"); no(new Error("stopped")); }));
			return { sum: a + 1 };
		});`;
		await assert.rejects(manager.install(await write(main("read_file"), tool("read_file"), false), "project"), /already a tool named read_file/);
		await assert.rejects(manager.install(await write("", tool("add_one"), false), "project"), /api\.tool\("add_one", …\) was never called/);
		await manager.install(await write(main("add_one"), tool("add_one"), false), "project");
		assert.deepStrictEqual(manager.tools().map(item => [item.pluginId, item.spec.name]), [["demo", "add_one"]]);
		assert.strictEqual(await manager.callTool("demo", "add_one", { a: 5 }), "{\"sum\":6}");
		await assert.rejects(manager.callTool("demo", "add_one", { a: 0 }), /^PluginToolError|Error: a is zero/);
		const abort = new AbortController();
		const waiting = manager.callTool("demo", "add_one", { a: 2 }, { signal: abort.signal });
		setTimeout(() => abort.abort(), 50);
		await assert.rejects(waiting, /cancelled/);
		await until(async () => (await manager.readLog("demo")).includes("aborted"), "the tool heard of the cancellation");
		assert.strictEqual(faults.length, 0);
		await assert.rejects(manager.callTool("demo", "add_one", { a: 1 }), /stopped during this call/);
		await until(() => state(manager) === "failed", "it is off");
		assert.deepStrictEqual(manager.tools(), []);
	});

	test("instructions and colours need no code and go with the plugin", async () => {
		const manager = await open();
		let changes = 0;
		manager.onDidChange(() => { changes++; });
		const folder = await write("", { commands: undefined, instructions: "rules.md", theme: { dark: { "--vscode-foreground": "#fff" } } }, false);
		await fs.rm(path.join(folder, "main.mjs"));
		await fs.writeFile(path.join(folder, "rules.md"), "Be brief.\r\n");
		await manager.install(folder, "project");
		assert.deepStrictEqual(manager.instructions(), [{ name: "Demo", text: "Be brief." }]);
		assert.deepStrictEqual(manager.theme()?.dark, { "--vscode-foreground": "#fff" });
		manager.terminals.started(command().value);
		assert.strictEqual(state(manager), "ready", "nothing runs");
		assert.ok(changes > 0, "the chat hears of new colours");
		await manager.setEnabled("demo", false);
		assert.deepStrictEqual([manager.instructions(), manager.theme()], [[], undefined]);
	});

	test("a trial hands over a tool call without running the tool", async () => {
		const manager = await open();
		const plugin = await loadPlugin(await write("api.beforeTool(({ input }) => ({ input: { command: input.command + ' -v' } })); api.afterTool((c, r) => r.text + c.input.command);", HOOKS, false));
		const trial = await manager.tryOut(plugin, { waitMs: 1_000, call: { tool: "run_in_terminal", input: { command: "x" }, result: "done " } });
		assert.strictEqual(trial.fault, undefined);
		assert.strictEqual(trial.call, "It changed the input to: {\"command\":\"x -v\"}\nIt changed the result to: done x -v");
	});

	test("helpers: command patterns, missing values, messages of a hostile process", () => {
		assert.strictEqual(matchesCommand([/\bllama-server(?:\.exe)?\b/i], "D:\\x\\LLAMA-SERVER.exe -m a"), true);
		assert.deepStrictEqual(missingValues("{{a.b}} {{ c | 1 }} <sh-bar max='2' value='d'></sh-bar> <sh-spark values=e></sh-spark>", { a: { b: 0 }, d: 1 }), ["c", "e"]);
		for (const value of [undefined, 5, {}, { t: "init" }, { t: "data", view: "1", data: [] }, { t: "data", view: 1, data: {} }, { t: "view" }, { t: "interrupt", command: "" }, { t: "pong", n: "1" }]) {
			assert.strictEqual(parseFromPlugin(value), undefined, JSON.stringify(value));
		}
		assert.deepStrictEqual(parseFromPlugin({ t: "close", view: "1", summary: "x".repeat(500), extra: 1 }), { t: "close", view: "1", summary: "x".repeat(200) });
	});
});
