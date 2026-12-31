import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type * as vscode from "vscode";
import { createPluginTool, describeTrial, PLUGINS_TOOL_NAME, type PluginToolOptions } from "../chat/tools/plugin-tool";
import type { ChatTool } from "../chat/tools/types";
import type { ChatPluginInfo } from "../chat/shared/protocol";
import { PLUGIN_API_VERSION } from "../plugins/manifest";
import type { PluginTrial } from "../plugins/manager";
import type { LoadedPlugin, PluginInstall, PluginRecord } from "../plugins/store";

const TOKEN = undefined as unknown as vscode.CancellationToken;

type Manager = PluginToolOptions["manager"];

class FakeManager implements Manager {
	infos: ChatPluginInfo[] = [];
	refreshes = 0;
	installs: Array<{ folder: string; scope: "all" | "project" }> = [];
	trials: Array<{ plugin: LoadedPlugin; options: { command?: string; waitMs: number; output?: string } }> = [];
	enabled: Array<{ id: string; enabled: boolean }> = [];
	sharedInstalls: string[] = [];
	rolledBack: string[] = [];
	removed: string[] = [];
	lastLog = "";
	rollbackVersion = "1.0.0";
	trial: PluginTrial = { views: 0, missing: [], log: [] };
	installResult: (folder: string, scope: "all" | "project") => Promise<PluginInstall> = async (folder, scope) => ({
		plugin: { manifest: { id: "demo", name: "Demo", version: "1.2.0", api: PLUGIN_API_VERSION, main: "main.mjs", commands: ["demo"] }, folder },
		record: { version: "1.2.0", folder: "1.2.0-copy", enabled: true, installedAt: 1, ...(scope === "project" ? { projects: ["project"] } : {}) },
	});

	list(): ChatPluginInfo[] {
		return this.infos;
	}

	async refresh(): Promise<void> {
		this.refreshes++;
	}

	async install(folder: string, scope: "all" | "project"): Promise<PluginInstall> {
		this.installs.push({ folder, scope });
		return await this.installResult(folder, scope);
	}

	async installShared(id: string): Promise<{ name: string; version: string }> {
		this.sharedInstalls.push(id);
		return { name: "Meter", version: "1.1.0" };
	}

	async tryOut(plugin: LoadedPlugin, options: { command?: string; waitMs: number; output?: string }): Promise<PluginTrial> {
		this.trials.push({ plugin, options });
		return this.trial;
	}

	async setEnabled(id: string, enabled: boolean): Promise<void> {
		this.enabled.push({ id, enabled });
	}

	async rollback(id: string): Promise<PluginRecord> {
		this.rolledBack.push(id);
		return { version: this.rollbackVersion, folder: "1.0.0-copy", enabled: true, installedAt: 1 };
	}

	async remove(id: string): Promise<boolean> {
		this.removed.push(id);
		return true;
	}

	async readLog(_id: string): Promise<string> {
		return this.lastLog;
	}
}

function pluginInfo(extra: Partial<ChatPluginInfo> & Pick<ChatPluginInfo, "id" | "state">): ChatPluginInfo {
	return { name: extra.id, version: "1.0.0", scope: "project", ...extra };
}

async function run(tool: ChatTool, input: Record<string, unknown>): Promise<string> {
	const result = await tool.invoke(input, TOKEN);
	assert.strictEqual(typeof result, "string");
	return result as string;
}

suite("Plugin tool", function () {
	this.timeout(15_000);

	let root = "";
	let project = "";
	let manager: FakeManager;
	let tool: ChatTool;

	const writePlugin = async (relative: string, manifest: Record<string, unknown> = {}, html?: string): Promise<string> => {
		const folder = path.join(project, ...relative.split("/"));
		await fs.mkdir(folder, { recursive: true });
		await fs.writeFile(path.join(folder, "plugin.json"), JSON.stringify({
			id: "demo", name: "Demo", version: "1.0.0", api: PLUGIN_API_VERSION, main: "main.mjs",
			...(html ? { view: { html: "view.html" } } : {}),
			...manifest,
		}), "utf8");
		await fs.writeFile(path.join(folder, "main.mjs"), "export default {};\n", "utf8");
		if (html) {
			await fs.writeFile(path.join(folder, "view.html"), html, "utf8");
		}
		return folder;
	};

	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-tool-test-"));
		project = path.join(root, "project");
		await fs.mkdir(project, { recursive: true });
		manager = new FakeManager();
		tool = createPluginTool({ manager, guide: async () => "# Plugin guide\nWrite plugin.json.", projectFolder: () => project });
	});

	teardown(async () => {
		await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	});

	test("install by id takes only a plugin another computer shares", async () => {
		manager.infos = [pluginInfo({ id: "meter", state: "available", from: "Workstation" }), pluginInfo({ id: "local", state: "available" })];
		assert.match(await run(tool, { action: "list" }), /meter 1\.0\.0 "meter": shared by Workstation, not installed here/);
		assert.match(await run(tool, { action: "install", id: "meter" }), /Installed meter 1\.1\.0 "Meter"/);
		await assert.rejects(run(tool, { action: "install", id: "local" }), /No computer shares a plugin local/);
		assert.deepStrictEqual(manager.sharedInstalls, ["meter"]);
		assert.deepStrictEqual(manager.installs, []);
	});

	test("guide returns the plugin guide and unknown actions are refused", async () => {
		assert.strictEqual(tool.name, PLUGINS_TOOL_NAME);
		assert.strictEqual(tool.group, "bridge");
		assert.strictEqual(await run(tool, { action: "guide" }), "# Plugin guide\nWrite plugin.json.");
		const long = createPluginTool({ manager, guide: async () => `# Guide\n${"a".repeat(100)}\n## A complete example\n${"b".repeat(100)}`, projectFolder: () => project });
		const cut = String(await long.invoke({ action: "guide" }, TOKEN, { resultChars: 200 } as Parameters<typeof long.invoke>[2]));
		assert.ok(cut.startsWith("# Guide") && !cut.includes("bbb") && cut.includes("action example"), cut);
		assert.match(await run(long, { action: "guide" }), /b{100}$/);
		assert.match(await run(long, { action: "example" }), /^## A complete example\nb{100}$/);
		assert.strictEqual(manager.refreshes, 0);
		for (const input of [{ action: "fix" }, {}, { action: 42 }]) {
			await assert.rejects(tool.invoke(input, TOKEN),
				/action must be one of guide, example, list, try, install, log, enable, disable, rollback, remove\./);
		}
	});

	test("list tells when there are no plugins and describes each state with its problem, update and previous", async () => {
		assert.strictEqual(await run(tool, { action: "list" }), "No plugins are installed for this project. Action guide tells how to write one.");
		manager.infos = [
			pluginInfo({ id: "run", name: "Runner", version: "1.2.3", state: "running", scope: "all" }),
			pluginInfo({ id: "ready", name: "Ready", version: "1.0.0", state: "ready", scope: "project" }),
			pluginInfo({ id: "off", name: "Off", version: "1.0.0", state: "off", scope: "project" }),
			pluginInfo({ id: "failed", name: "Failed", version: "2.0.0", state: "failed", scope: "project", problem: "line one\nline two", update: "2.1.0", previous: "1.9.0" }),
			pluginInfo({ id: "avail", name: "Avail", version: "1.0.0", state: "available", scope: "project" }),
		];
		const before = manager.refreshes;
		assert.strictEqual(await run(tool, { action: "list" }), [
			"- run 1.2.3 \"Runner\": on, running now; for all projects",
			"- ready 1.0.0 \"Ready\": on, starts when it is needed; for this project",
			"- off 1.0.0 \"Off\": off; for this project",
			"- failed 2.0.0 \"Failed\": turned off after an error; for this project",
			"  Problem: line one",
			"  line two",
			"  The project folder has version 2.1.0; install it to use it.",
			"  Version 1.9.0 is kept; action rollback goes back to it.",
			"- avail 1.0.0 \"Avail\": in the project folder, not installed; for this project",
		].join("\n"));
		assert.strictEqual(manager.refreshes, before + 1);
	});

	test("try resolves a relative folder and passes the command, output and clamped seconds", async () => {
		const folder = await writePlugin(".subharness/plugins/demo", {}, "<p>{{value}}</p>");
		manager.trial = { views: 1, data: { value: 42 }, missing: ["speed"], log: ["started", "done"], summary: "All good" };
		const message = await run(tool, {
			action: "try", folder: ".subharness/plugins/demo", command: "  demo status  ", output: "line1\nline2", seconds: 120,
		});
		assert.strictEqual(manager.trials.length, 1);
		assert.strictEqual(manager.trials[0].plugin.manifest.id, "demo");
		assert.strictEqual(manager.trials[0].plugin.folder, folder);
		assert.deepStrictEqual(manager.trials[0].plugin.layout, { html: "<p>{{value}}</p>" });
		assert.deepStrictEqual(manager.trials[0].options, { waitMs: 60_000, command: "demo status", output: "line1\nline2" });
		assert.strictEqual(manager.refreshes, 0);
		assert.strictEqual(message, [
			"The trial ran 60 s without an error.",
			"Views opened: 1.",
			"Last data: {\"value\":42}",
			"The layout names values that no data had (shown as \"–\"): speed.",
			"Summary left when the command ended: All good",
			"Log:\nstarted\ndone",
		].join("\n"));
	});

	test("try defaults seconds to 5, clamps them to 1..60 and omits blank optional fields", async () => {
		await writePlugin("plugins/one");
		await run(tool, { action: "try", folder: "plugins/one" });
		await run(tool, { action: "try", folder: "plugins/one", seconds: 0.2 });
		await run(tool, { action: "try", folder: "plugins/one", seconds: 7, command: "   ", output: 42 });
		await run(tool, { action: "try", folder: "plugins/one", seconds: -5, output: "", command: " demo run " });
		assert.deepStrictEqual(manager.trials.map(entry => entry.options), [
			{ waitMs: 5_000 },
			{ waitMs: 1_000 },
			{ waitMs: 7_000 },
			{ waitMs: 1_000, output: "", command: "demo run" },
		]);
		assert.strictEqual("command" in manager.trials[0].options, false);
		assert.strictEqual("output" in manager.trials[0].options, false);
		assert.strictEqual("command" in manager.trials[2].options, false);
		assert.strictEqual("output" in manager.trials[2].options, false);
	});

	test("describeTrial formats a good trial, a failed one, missing values, no data and no command", () => {
		assert.strictEqual(describeTrial({ views: 2, data: { ok: true }, missing: [], log: [] }, "demo run", 3),
			"The trial ran 3 s without an error.\nViews opened: 2.\nLast data: {\"ok\":true}");
		assert.strictEqual(describeTrial({ views: 0, missing: [], log: [], fault: "TypeError: boom" }, "demo run", 4),
			"The trial FAILED; in the chat this would turn the plugin off:\nTypeError: boom\nViews opened: 0.");
		assert.strictEqual(describeTrial({ views: 1, missing: ["count", "rate"], log: [] }, "demo run", 5),
			"The trial ran 5 s without an error.\nViews opened: 1.\nIt sent no data, so the chat would show nothing: call view.update({ … }).\n"
			+ "The layout names values that no data had (shown as \"–\"): count, rate.");
		assert.strictEqual(describeTrial({ views: 0, missing: [], log: [] }, undefined, 5),
			"The trial ran 5 s without an error.\nViews opened: 0. It got no command; pass command with the full command line to test api.onCommand, or tool and input to test api.beforeTool, api.afterTool and api.tool.");
		assert.strictEqual(describeTrial({ views: 0, missing: [], log: [] }, "demo run", 5),
			"The trial ran 5 s without an error.\nViews opened: 0.");
		const big = "x".repeat(5_000);
		const json = JSON.stringify({ text: big });
		const long = describeTrial({ views: 1, data: { text: big }, missing: [], log: [] }, "demo run", 5);
		assert.ok(long.includes(`Last data: ${json.slice(0, 4_000)}… (${json.length} characters)`), "long data is cut and measured");
		const lines = ["a".repeat(5_000), "last"];
		const logged = describeTrial({ views: 0, missing: [], log: lines }, "demo run", 5);
		assert.ok(logged.endsWith(`Log:\n${lines.join("\n").slice(-4_000)}`), "log keeps its last characters");
	});

	test("install defaults to the project scope, passes all and names the replaced version", async () => {
		const folder = await writePlugin("plugins/install");
		manager.infos = [pluginInfo({ id: "demo", name: "Demo", version: "1.2.0", state: "ready", scope: "project" })];
		manager.installResult = async (given, scope) => ({
			plugin: { manifest: { id: "demo", name: "Demo", version: "1.2.0", api: PLUGIN_API_VERSION, main: "main.mjs", commands: ["demo"] }, folder: given },
			record: { version: "1.2.0", folder: "1.2.0-copy", enabled: true, installedAt: 1, ...(scope === "project" ? { projects: ["project"] } : {}) },
			replaced: "1.1.0",
		});
		const byDefault = await run(tool, { action: "install", folder: "plugins/install" });
		assert.deepStrictEqual(manager.installs[0], { folder, scope: "project" });
		assert.strictEqual(byDefault, [
			"Installed demo 1.2.0 \"Demo\" in place of 1.1.0, which is kept for rollback, for this project. No reload is needed.",
			"State: on, starts when it is needed.",
			"The user sees it in the Plugins list at the top of the chat and can turn it off there.",
		].join("\n"));
		manager.infos = [pluginInfo({ id: "demo", name: "Demo", version: "1.2.0", state: "off", scope: "all" })];
		manager.installResult = async (given, scope) => ({
			plugin: { manifest: { id: "demo", name: "Demo", version: "1.2.0", api: PLUGIN_API_VERSION, main: "main.mjs", commands: ["demo"] }, folder: given },
			record: { version: "1.2.0", folder: "1.2.0-copy", enabled: true, installedAt: 1, ...(scope === "project" ? { projects: ["project"] } : {}) },
		});
		const all = await run(tool, { action: "install", folder: "plugins/install", scope: "all" });
		assert.deepStrictEqual(manager.installs[1], { folder, scope: "all" });
		assert.strictEqual(all, [
			"Installed demo 1.2.0 \"Demo\", for all projects on this computer. No reload is needed.",
			"State: off.",
			"The user sees it in the Plugins list at the top of the chat and can turn it off there.",
		].join("\n"));
		manager.infos = [];
		const unlisted = await run(tool, { action: "install", folder: "plugins/install", scope: "other" });
		assert.strictEqual(manager.installs[2].scope, "project");
		assert.strictEqual(unlisted, [
			"Installed demo 1.2.0 \"Demo\", for this project. No reload is needed.",
			"The user sees it in the Plugins list at the top of the chat and can turn it off there.",
		].join("\n"));
	});

	test("log, enable, disable, rollback and remove reach the manager for a plugin that is not available only", async () => {
		manager.infos = [pluginInfo({ id: "demo", state: "ready" }), pluginInfo({ id: "avail", state: "available" })];
		manager.lastLog = "wrote line\n";
		assert.strictEqual(await run(tool, { action: "log", id: "  demo  " }), "wrote line\n");
		manager.lastLog = "";
		assert.strictEqual(await run(tool, { action: "log", id: "demo" }), "The plugin demo has printed nothing.");
		assert.strictEqual(await run(tool, { action: "enable", id: "demo" }), "The plugin demo is on.");
		assert.strictEqual(await run(tool, { action: "disable", id: "demo" }), "The plugin demo is off.");
		assert.strictEqual(await run(tool, { action: "rollback", id: "demo" }), "The plugin demo is back at version 1.0.0.");
		assert.strictEqual(await run(tool, { action: "remove", id: "demo" }), "The plugin demo is removed from this computer. Files in the project folder stay.");
		assert.deepStrictEqual(manager.enabled, [{ id: "demo", enabled: true }, { id: "demo", enabled: false }]);
		assert.deepStrictEqual(manager.rolledBack, ["demo"]);
		assert.deepStrictEqual(manager.removed, ["demo"]);
		assert.strictEqual(manager.refreshes, 6);
	});

	test("log, enable, disable, rollback and remove refuse missing, unknown and only available ids", async () => {
		manager.infos = [pluginInfo({ id: "avail", state: "available" })];
		for (const action of ["log", "enable", "disable", "rollback", "remove"]) {
			await assert.rejects(tool.invoke({ action }, TOKEN), new RegExp(`Action ${action} needs id\\.`));
			await assert.rejects(tool.invoke({ action, id: "   " }, TOKEN), new RegExp(`Action ${action} needs id\\.`));
			await assert.rejects(tool.invoke({ action, id: 7 }, TOKEN), new RegExp(`Action ${action} needs id\\.`));
			await assert.rejects(tool.invoke({ action, id: "missing" }, TOKEN), /The plugin missing is not installed here\. Action list shows the plugins of this project\./);
			await assert.rejects(tool.invoke({ action, id: "avail" }, TOKEN), /The plugin avail is not installed here\. Action list shows the plugins of this project\./);
		}
		assert.deepStrictEqual(manager.enabled, []);
		assert.deepStrictEqual(manager.rolledBack, []);
		assert.deepStrictEqual(manager.removed, []);
		assert.strictEqual(manager.refreshes, 10);
	});

	test("missing folders and relative folders without a project are refused clearly", async () => {
		await assert.rejects(tool.invoke({ action: "try" }, TOKEN), /Action try needs folder\./);
		await assert.rejects(tool.invoke({ action: "try", folder: "   " }, TOKEN), /Action try needs folder\./);
		await assert.rejects(tool.invoke({ action: "install", folder: 7 }, TOKEN), /Action install needs folder\./);
		const bare = createPluginTool({ manager, guide: async () => "", projectFolder: () => undefined });
		await assert.rejects(bare.invoke({ action: "try", folder: "relative/demo" }, TOKEN), /This window has no project folder; give folder as an absolute path\./);
		await assert.rejects(bare.invoke({ action: "install", folder: "relative/demo" }, TOKEN), /This window has no project folder; give folder as an absolute path\./);
		const absolute = await writePlugin("absolute/demo");
		await bare.invoke({ action: "try", folder: absolute }, TOKEN);
		assert.strictEqual(manager.trials.at(-1)?.plugin.folder, absolute);
	});
});
