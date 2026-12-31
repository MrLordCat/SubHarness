import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PLUGIN_API_VERSION } from "../plugins/manifest";
import { PluginProblems, PluginStore, projectKey, type PluginRecord } from "../plugins/store";

const DEFAULT_MAIN = "export default {};\n";

suite("Plugin store", function () {
	this.timeout(30_000);

	let root: string;
	let dir: string;
	let store: PluginStore;

	const writeTree = async (folder: string, files: Record<string, string>): Promise<void> => {
		for (const [name, content] of Object.entries(files)) {
			const file = path.join(folder, ...name.split("/"));
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, content, "utf8");
		}
	};

	const sourceFor = async (name: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): Promise<string> => {
		const folder = path.join(root, "sources", name);
		await writeTree(folder, {
			"plugin.json": JSON.stringify({ id: "demo", name: "Demo", api: PLUGIN_API_VERSION, main: "main.mjs", ...manifest }),
			"main.mjs": DEFAULT_MAIN,
			...files,
		});
		return folder;
	};

	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-store-test-"));
		dir = path.join(root, "store");
		await fs.mkdir(dir, { recursive: true });
		store = new PluginStore({ dir });
	});

	teardown(async () => {
		await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});

	test("install copies the files, including subfolders, and returns the plugin loaded from the copy", async () => {
		const source = path.join(root, "sources", "first");
		await writeTree(source, {
			"plugin.json": JSON.stringify({
				id: "demo", name: "Demo", version: "1.0.0", api: PLUGIN_API_VERSION, main: "lib/main.mjs",
				view: { html: "view.html", css: "view.css" },
			}),
			"lib/main.mjs": "export default { hello: \"world\" };\n",
			"lib/helpers/extra.mjs": "export const extra = 1;\n",
			"view.html": "<p>{{text}}</p>",
			"view.css": "p { color: red; }",
		});
		const installed = await store.install(source, {});
		assert.strictEqual(installed.plugin.manifest.id, "demo");
		assert.strictEqual(installed.plugin.manifest.main, "lib/main.mjs");
		assert.strictEqual(installed.plugin.folder, path.join(dir, "store", "demo", installed.record.folder));
		assert.notStrictEqual(installed.plugin.folder, source);
		assert.deepStrictEqual(installed.plugin.layout, { html: "<p>{{text}}</p>", css: "p { color: red; }" });
		assert.strictEqual(installed.record.version, "1.0.0");
		assert.strictEqual(installed.record.enabled, true);
		assert.strictEqual(installed.replaced, undefined);
		assert.strictEqual(await fs.readFile(path.join(installed.plugin.folder, "lib/helpers/extra.mjs"), "utf8"), "export const extra = 1;\n");
		assert.strictEqual(
			await fs.readFile(path.join(installed.plugin.folder, "plugin.json"), "utf8"),
			await fs.readFile(path.join(source, "plugin.json"), "utf8"),
		);
		const other = new PluginStore({ dir });
		assert.deepStrictEqual((await other.read()).get("demo"), installed.record);
	});

	test("stamp changes with every change to the registry", async () => {
		assert.strictEqual(await store.stamp(), "");
		const v1 = await sourceFor("stamp-v1", { version: "1.0.0" });
		const v2 = await sourceFor("stamp-v2", { version: "1.1.0" });
		await store.install(v1, {});
		const first = await store.stamp();
		assert.notStrictEqual(first, "");
		await store.install(v2, {});
		const second = await store.stamp();
		assert.notStrictEqual(second, first);
		await store.update("demo", record => {
			assert.ok(record);
			return { ...record, enabled: false };
		});
		const third = await store.stamp();
		assert.notStrictEqual(third, second);
		await store.remove("demo");
		const fourth = await store.stamp();
		assert.notStrictEqual(fourth, third);
	});

	test("node_modules and .git are not copied", async () => {
		const source = await sourceFor("skipped", { version: "1.0.0" });
		await writeTree(source, {
			"node_modules/pkg/index.js": "module.exports = 1;\n",
			"node_modules/pkg/package.json": "{}\n",
			".git/config": "[core]\n",
			".git/hooks/pre-commit": "#!/bin/sh\n",
			"lib/node_modules/nested/index.js": "export {};\n",
			"lib/ok.mjs": "export const ok = true;\n",
		});
		const installed = await store.install(source, {});
		const entries = (await fs.readdir(installed.plugin.folder, { recursive: true })).map(name => name.replaceAll("\\", "/"));
		assert.ok(entries.includes("plugin.json"), entries.join(", "));
		assert.ok(entries.includes("main.mjs"), entries.join(", "));
		assert.ok(entries.includes("lib/ok.mjs"), entries.join(", "));
		assert.ok(!entries.some(name => name.includes("node_modules") || name.includes(".git")), entries.join(", "));
		await assert.rejects(fs.stat(path.join(installed.plugin.folder, "node_modules")), { code: "ENOENT" });
		await assert.rejects(fs.stat(path.join(installed.plugin.folder, ".git")), { code: "ENOENT" });
	});

	test("a plugin with more than 200 files is refused", async () => {
		const extra: Record<string, string> = {};
		for (let index = 0; index < 199; index++) {
			extra[`files/f${index}.txt`] = "x";
		}
		const source = await sourceFor("many", { version: "1.0.0" }, extra);
		await assert.rejects(store.install(source, {}), error => {
			assert.ok(error instanceof PluginProblems);
			assert.match(error.message, /at most 200 files/);
			return true;
		});
		assert.strictEqual((await store.read()).size, 0);
	});

	test("a missing main file and a missing view file are both named", async () => {
		const source = await sourceFor("missing", {
			version: "1.0.0", main: "missing-main.mjs", view: { html: "missing-view.html", css: "missing-style.css" },
		});
		await assert.rejects(store.install(source, {}), error => {
			assert.ok(error instanceof PluginProblems);
			assert.match(error.message, /missing-main\.mjs/);
			assert.match(error.message, /missing-view\.html/);
			assert.match(error.message, /missing-style\.css/);
			return true;
		});
	});

	test("a plugin written for another API version is refused", async () => {
		const source = await sourceFor("api", { version: "1.0.0", api: PLUGIN_API_VERSION + 1 });
		await assert.rejects(store.install(source, {}), error => {
			assert.ok(error instanceof PluginProblems);
			assert.ok(error.message.includes(`plugin API ${PLUGIN_API_VERSION + 1}`), error.message);
			assert.ok(error.message.includes(`API ${PLUGIN_API_VERSION}`), error.message);
			return true;
		});
		assert.strictEqual((await store.read()).size, 0);
	});

	test("installing the same files again keeps one version", async () => {
		const source = await sourceFor("same", { version: "1.0.0" });
		const first = await store.install(source, {});
		const second = await store.install(source, {});
		assert.strictEqual(second.record.folder, first.record.folder);
		assert.strictEqual(second.record.version, "1.0.0");
		assert.strictEqual(second.replaced, undefined);
		assert.strictEqual(second.record.previous, undefined);
		const records = await store.read();
		assert.deepStrictEqual([...records.keys()], ["demo"]);
		assert.strictEqual(records.get("demo")?.folder, first.record.folder);
		assert.deepStrictEqual(await fs.readdir(path.join(dir, "store", "demo")), [first.record.folder]);
	});

	test("changed files with the same or a lower version are refused, naming the installed version", async () => {
		const same = await sourceFor("conflict-same", { version: "1.1.0" });
		const installed = await store.install(same, {});
		await writeTree(same, { "main.mjs": "export default { changed: true };\n" });
		await assert.rejects(store.install(same, {}), error => {
			assert.ok(error instanceof PluginProblems);
			assert.ok(error.message.includes("Version 1.1.0 is installed and its files differ"), error.message);
			return true;
		});
		const lower = await sourceFor("conflict-lower", { version: "1.0.0" });
		await assert.rejects(store.install(lower, {}), error => {
			assert.ok(error instanceof PluginProblems);
			assert.ok(error.message.includes("Version 1.1.0 is installed and its files differ"), error.message);
			return true;
		});
		const record = (await store.read()).get("demo");
		assert.strictEqual(record?.version, "1.1.0");
		assert.strictEqual(record?.folder, installed.record.folder);
		assert.deepStrictEqual(await fs.readdir(path.join(dir, "store", "demo")), [installed.record.folder]);
	});

	test("a higher version replaces the active one and keeps only the two newest copies", async () => {
		const first = await store.install(await sourceFor("up-1", { version: "1.0.0" }), {});
		const second = await store.install(await sourceFor("up-2", { version: "1.1.0" }), {});
		assert.strictEqual(second.replaced, "1.0.0");
		assert.deepStrictEqual(second.record.previous, { version: "1.0.0", folder: first.record.folder });
		const third = await store.install(await sourceFor("up-3", { version: "1.2.0" }), {});
		assert.strictEqual(third.replaced, "1.1.0");
		assert.deepStrictEqual(third.record.previous, { version: "1.1.0", folder: second.record.folder });
		const stored = (await fs.readdir(path.join(dir, "store", "demo"))).sort();
		assert.deepStrictEqual(stored, [second.record.folder, third.record.folder].sort());
		const record = (await new PluginStore({ dir }).read()).get("demo");
		assert.strictEqual(record?.version, "1.2.0");
		assert.strictEqual(record?.folder, third.record.folder);
		assert.deepStrictEqual(record?.previous, { version: "1.1.0", folder: second.record.folder });
		assert.strictEqual(record?.enabled, true);
	});

	test("prove gets the copy; when it throws the version before stays active and the new copy is gone", async () => {
		const first = await store.install(await sourceFor("prove-1", { version: "1.0.0" }), {});
		const source = await sourceFor("prove-2", { version: "1.1.0" });
		let seen: string | undefined;
		await assert.rejects(store.install(source, {
			prove: async plugin => {
				seen = plugin.folder;
				assert.strictEqual(plugin.manifest.version, "1.1.0");
				assert.ok(plugin.folder.startsWith(path.join(dir, "store", "demo")), plugin.folder);
				assert.notStrictEqual(plugin.folder, first.plugin.folder);
				assert.strictEqual(await fs.readFile(path.join(plugin.folder, "main.mjs"), "utf8"), DEFAULT_MAIN);
				await fs.writeFile(path.join(source, "main.mjs"), "export default { edited: true };\n", "utf8");
				assert.strictEqual(await fs.readFile(path.join(plugin.folder, "main.mjs"), "utf8"), DEFAULT_MAIN);
				throw new Error("prove failed on purpose");
			},
		}), /prove failed on purpose/);
		assert.ok(seen, "prove was not called");
		const record = (await store.read()).get("demo");
		assert.strictEqual(record?.version, "1.0.0");
		assert.strictEqual(record?.folder, first.record.folder);
		const stored = await fs.readdir(path.join(dir, "store", "demo"));
		assert.deepStrictEqual(stored, [first.record.folder]);
	});

	test("a project install records its projects and a second project adds to them", async () => {
		const source = await sourceFor("scope", { version: "1.0.0" });
		const projectA = path.join(root, "projects", "alpha");
		const projectB = path.join(root, "projects", "beta");
		const first = await store.install(source, { project: projectA });
		assert.deepStrictEqual(first.record.projects, [projectKey(projectA)]);
		const second = await store.install(source, { project: projectB });
		assert.deepStrictEqual(second.record.projects, [projectKey(projectA), projectKey(projectB)]);
		const record = (await new PluginStore({ dir }).read()).get("demo");
		assert.deepStrictEqual(record?.projects, [projectKey(projectA), projectKey(projectB)]);
	});

	test("an install without a project is for all projects and a later project install does not narrow it", async () => {
		const source = await sourceFor("scope-all", { version: "1.0.0" });
		const all = await store.install(source, {});
		assert.strictEqual(all.record.projects, undefined);
		const later = await store.install(source, { project: path.join(root, "projects", "gamma") });
		assert.strictEqual(later.record.projects, undefined);
		const record = (await store.read()).get("demo");
		assert.strictEqual(record?.projects, undefined);
	});

	test("rollback swaps the two versions and clears fault and provenWith", async () => {
		const first = await store.install(await sourceFor("rollback-1", { version: "1.0.0" }), {});
		const second = await store.install(await sourceFor("rollback-2", { version: "1.1.0" }), {});
		await store.update("demo", record => {
			assert.ok(record);
			return {
				...record,
				enabled: false,
				fault: { message: "it failed", at: 1_000, extension: "2.4.3" },
				provenWith: "2.4.3",
			};
		});
		const rolled = await store.rollback("demo");
		assert.strictEqual(rolled.version, "1.0.0");
		assert.strictEqual(rolled.folder, first.record.folder);
		assert.strictEqual(rolled.enabled, true);
		assert.deepStrictEqual(rolled.previous, { version: "1.1.0", folder: second.record.folder });
		assert.strictEqual(rolled.fault, undefined);
		assert.strictEqual(rolled.provenWith, undefined);
		const stored = (await new PluginStore({ dir }).read()).get("demo");
		assert.strictEqual(stored?.version, "1.0.0");
		assert.strictEqual(stored?.folder, first.record.folder);
		assert.strictEqual(stored?.fault, undefined);
		assert.strictEqual(stored?.provenWith, undefined);
		assert.deepStrictEqual(stored?.previous, { version: "1.1.0", folder: second.record.folder });
		const again = await store.rollback("demo");
		assert.strictEqual(again.version, "1.1.0");
		assert.strictEqual(again.folder, second.record.folder);
		assert.deepStrictEqual(again.previous, { version: "1.0.0", folder: first.record.folder });
	});

	test("rollback explains why it cannot go back", async () => {
		await assert.rejects(store.rollback("unknown"), /not installed/);
		await store.install(await sourceFor("rollback-only", { version: "1.0.0" }), {});
		await assert.rejects(store.rollback("demo"), /No earlier version of demo is kept/);
		const record = (await store.read()).get("demo");
		assert.strictEqual(record?.version, "1.0.0");
		assert.strictEqual(record?.enabled, true);
	});

	test("remove deletes the record, the copies and the log and reports whether it existed", async () => {
		const installed = await store.install(await sourceFor("remove", { version: "1.0.0" }), {});
		await fs.mkdir(path.dirname(store.logFile("demo")), { recursive: true });
		await fs.writeFile(store.logFile("demo"), "log line\n", "utf8");
		assert.strictEqual(await store.remove("demo"), true);
		assert.strictEqual((await store.read()).has("demo"), false);
		await assert.rejects(fs.stat(path.join(dir, "store", "demo")), { code: "ENOENT" });
		await assert.rejects(fs.stat(store.logFile("demo")), { code: "ENOENT" });
		await assert.rejects(fs.stat(installed.plugin.folder), { code: "ENOENT" });
		assert.strictEqual(await store.remove("demo"), false);
		assert.strictEqual(await store.remove("never-installed"), false);
	});

	test("remove does not delete anything outside the store for an unknown id", async () => {
		const victim = path.join(root, "victim");
		await fs.mkdir(victim, { recursive: true });
		await fs.writeFile(path.join(victim, "keep.txt"), "keep", "utf8");
		assert.strictEqual(await store.remove("../../victim"), false);
		assert.strictEqual(await fs.readFile(path.join(victim, "keep.txt"), "utf8"), "keep");
	});

	test("a damaged registry and records with a hostile folder are ignored", async () => {
		await fs.writeFile(path.join(dir, "registry.json"), "{ this is not json", "utf8");
		assert.strictEqual((await store.read()).size, 0);
		const good: PluginRecord = { version: "1.0.0", folder: "1.0.0-abc123", enabled: true, installedAt: 10 };
		await fs.writeFile(path.join(dir, "registry.json"), JSON.stringify({
			version: 1,
			plugins: {
				demo: good,
				hostile: { version: "1.0.0", folder: "../../x", enabled: true, installedAt: 11 },
				escaped: { version: "1.0.0", folder: "..\\..\\x", enabled: true, installedAt: 12 },
				absolute: { version: "1.0.0", folder: "C:/x", enabled: true, installedAt: 13 },
			},
		}), "utf8");
		const records = await new PluginStore({ dir }).read();
		assert.deepStrictEqual([...records.keys()], ["demo"]);
		assert.deepStrictEqual(records.get("demo"), good);
	});

	test("a registry record whose folder is the parent folder .. is ignored", async () => {
		await fs.writeFile(path.join(dir, "registry.json"), JSON.stringify({
			version: 1,
			plugins: { demo: { version: "1.0.0", folder: "..", enabled: true, installedAt: 1 } },
		}), "utf8");
		const records = await store.read();
		assert.deepStrictEqual([...records.keys()], []);
	});

	test("folderOf, logFile and update refuse ids that are not plugin ids", async () => {
		for (const id of ["", "../escape", "Bad_Id", "-a", "a".repeat(41)]) {
			assert.throws(() => store.folderOf(id, { folder: "1.0.0-abc123" }), /is not a plugin id/);
			assert.throws(() => store.logFile(id), /is not a plugin id/);
			await assert.rejects(store.update(id, () => undefined), /is not a plugin id/);
			assert.strictEqual(await store.remove(id), false);
		}
		assert.strictEqual(store.folderOf("demo-1", { folder: "1.0.0-abc123" }), path.join(dir, "store", "demo-1", "1.0.0-abc123"));
		assert.strictEqual(store.logFile("demo-1"), path.join(dir, "logs", "demo-1.log"));
		assert.strictEqual((await store.read()).size, 0);
		await assert.rejects(fs.stat(path.join(dir, "registry.json")), { code: "ENOENT" });
	});

	test("install throws when another window changes the plugin during the install", async () => {
		await store.install(await sourceFor("race-1", { version: "1.0.0" }), {});
		const source = await sourceFor("race-2", { version: "1.1.0" });
		const other = new PluginStore({ dir });
		await assert.rejects(store.install(source, {
			prove: async () => {
				await other.update("demo", record => {
					assert.ok(record);
					return { ...record, folder: "1.0.0-otherwin" };
				});
			},
		}), /Another window changed the plugin demo meanwhile/);
		const record = (await store.read()).get("demo");
		assert.strictEqual(record?.version, "1.0.0");
		assert.strictEqual(record?.folder, "1.0.0-otherwin");
		const retried = await store.install(source, {});
		assert.strictEqual(retried.record.version, "1.1.0");
		assert.strictEqual(retried.replaced, "1.0.0");
		assert.deepStrictEqual(retried.record.previous, { version: "1.0.0", folder: "1.0.0-otherwin" });
	});

	test("a damaged registry is copied to registry.damaged.json before the next change replaces it", async () => {
		const registry = path.join(dir, "registry.json");
		const copy = path.join(dir, "registry.damaged.json");
		const fresh = new PluginStore({ dir });
		assert.strictEqual((await fresh.read()).size, 0);
		await assert.rejects(fs.stat(copy), { code: "ENOENT" });
		const damaged = "{ \"version\": 1, \"plugins\": { \"demo\": { \"version\": \"1.0.0\", ";
		await fs.writeFile(registry, damaged, "utf8");
		assert.strictEqual((await fresh.read()).size, 0);
		assert.strictEqual(await fs.readFile(copy, "utf8"), damaged);
		assert.strictEqual(await fs.readFile(registry, "utf8"), damaged);
		await fresh.update("fresh", () => ({ version: "1.0.0", folder: "1.0.0-fresh123", enabled: true, installedAt: 5 }));
		assert.strictEqual(await fs.readFile(copy, "utf8"), damaged, "the copy stays after the registry is written again");
		const records = await new PluginStore({ dir }).read();
		assert.deepStrictEqual([...records.keys()], ["fresh"]);
	});

	test("ten parallel updates from two stores lose nothing", async () => {
		const other = new PluginStore({ dir });
		const updates = Array.from({ length: 10 }, (_, index) => {
			const target = index % 2 === 0 ? store : other;
			return target.update(`plugin-${index}`, () => ({
				version: "1.0.0", folder: `1.0.0-copy${index}`, enabled: true, installedAt: index + 1,
			}));
		});
		await Promise.all(updates);
		const records = await store.read();
		const expected = Array.from({ length: 10 }, (_, index) => `plugin-${index}`).sort();
		assert.deepStrictEqual([...records.keys()].sort(), expected);
		for (let index = 0; index < 10; index++) {
			assert.strictEqual(records.get(`plugin-${index}`)?.folder, `1.0.0-copy${index}`);
		}
		assert.strictEqual((await other.read()).size, 10);
	});

	test("editing the source folder does not change the installed copy", async () => {
		const source = await sourceFor("edit", { version: "1.0.0", view: { html: "view.html" } }, { "view.html": "<p>first</p>" });
		const installed = await store.install(source, {});
		await fs.writeFile(path.join(source, "main.mjs"), "export default { edited: true };\n", "utf8");
		await fs.writeFile(path.join(source, "view.html"), "<p>edited</p>", "utf8");
		const copy = store.folderOf("demo", installed.record);
		assert.strictEqual(await fs.readFile(path.join(copy, "main.mjs"), "utf8"), DEFAULT_MAIN);
		assert.strictEqual(await fs.readFile(path.join(copy, "view.html"), "utf8"), "<p>first</p>");
		const record = (await store.read()).get("demo");
		assert.strictEqual(record?.folder, installed.record.folder);
		await assert.rejects(store.install(source, {}), /its files differ/);
	});
});
