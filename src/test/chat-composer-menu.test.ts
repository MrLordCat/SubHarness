import * as assert from "node:assert";
import { rankFiles } from "../chat/file-search";
import { commandQuery, insertMention, mentionAt, slashCommands } from "../chat/webview/composer-tokens";

suite("chat composer menu", () => {
	test("a slash is a command only as the whole message", () => {
		assert.strictEqual(commandQuery("/", 1), "");
		assert.strictEqual(commandQuery("/Com", 4), "com");
		assert.strictEqual(commandQuery("/com", 2), undefined, "the caret is inside");
		for (const text of ["", "see /com", "/usr/bin", "/compact now", "/com\n"]) {
			assert.strictEqual(commandQuery(text, text.length), undefined, text);
		}
	});

	test("an @ word is found at the caret, but not inside an address", () => {
		assert.deepStrictEqual(mentionAt("look at @src/ap please", 15), { start: 8, query: "src/ap" });
		assert.deepStrictEqual(mentionAt("@", 1), { start: 0, query: "" });
		assert.deepStrictEqual(mentionAt("глянь\n@чат", 10), { start: 6, query: "чат" });
		assert.strictEqual(mentionAt("me@example.com", 14), undefined);
		assert.strictEqual(mentionAt("@app done", 9), undefined, "the word has ended");
	});

	test("a chosen file replaces the whole word", () => {
		assert.deepStrictEqual(insertMention("see @ap", { start: 4, query: "ap" }, "src/app.ts"), { text: "see @src/app.ts ", caret: 16 });
		assert.deepStrictEqual(insertMention("see @apxx and fix", { start: 4, query: "ap" }, "src/app.ts"), { text: "see @src/app.ts and fix", caret: 16 });
	});

	test("commands say why they cannot run; a phone gets only its own", () => {
		const state = { remote: false, running: false, empty: false, continues: false };
		assert.deepStrictEqual(slashCommands(state).map(command => command.name), ["new", "model", "compact", "export", "memory"]);
		assert.ok(slashCommands(state).every(command => !command.unavailable));
		assert.deepStrictEqual(slashCommands({ ...state, empty: true }).filter(command => command.unavailable).map(command => command.name), ["compact", "export"]);
		assert.deepStrictEqual(slashCommands({ ...state, running: true }).filter(command => command.unavailable).map(command => command.name), ["compact"]);
		assert.deepStrictEqual(slashCommands({ ...state, continues: true }).filter(command => command.unavailable).map(command => command.name), ["compact"]);
		assert.deepStrictEqual(slashCommands({ ...state, remote: true }).map(command => command.name), ["model", "compact"]);
	});

	test("the plugins command is offered where the window has plugins", () => {
		const state = { remote: false, running: false, empty: false, continues: false };
		assert.strictEqual(slashCommands(state).some(command => command.name === "plugins"), false);
		assert.strictEqual(slashCommands({ ...state, plugins: false }).some(command => command.name === "plugins"), false);
		assert.deepStrictEqual(slashCommands({ ...state, plugins: true }).find(command => command.name === "plugins"), { name: "plugins", description: "Show the plugins" });
		assert.deepStrictEqual(slashCommands({ ...state, remote: true, plugins: true }).map(command => command.name), ["model", "compact", "plugins"]);
	});

	test("files are ranked by name, then open files, then short paths", () => {
		const file = (path: string) => ({ path, uri: `file:///${path}` });
		const files = ["docs/app/notes.md", "src/deep/app.ts", "src/app.ts", "src/my-app.ts", "src/application.ts", "a/p/x/p.md", "README.md"].map(file);
		const paths = (query: string, open: string[] = []) => rankFiles(files, query, new Set(open.map(path => `file:///${path}`))).map(item => item.path);
		assert.deepStrictEqual(paths("app"), ["src/app.ts", "src/deep/app.ts", "src/application.ts", "src/my-app.ts", "docs/app/notes.md"]);
		assert.deepStrictEqual(paths("app", ["src/deep/app.ts"]).slice(0, 2), ["src/deep/app.ts", "src/app.ts"]);
		assert.strictEqual(paths("src\\APP.ts")[0], "src/app.ts", "Windows slashes and any case");
		assert.deepStrictEqual(paths("rdme"), ["README.md"]);
		assert.deepStrictEqual(paths("", ["README.md"]), ["README.md"]);
		assert.strictEqual(rankFiles(files, "a", new Set(), 2).length, 2);
	});
});
