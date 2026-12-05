import * as assert from "node:assert";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cleanAbout, firstParagraph, MAX_ABOUT_CHARS, readProjectAbout } from "../remote/project-about";

suite("remote project description", () => {
	let root: string;

	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "subharness-about-"));
	});

	teardown(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	test("Markdown is reduced to one line and long text is cut at a word", () => {
		assert.strictEqual(cleanAbout("An **agent** chat with [tools](docs/TOOLS.md),\n`subagents` and snake_case ![logo](a.png)"), "An agent chat with tools, subagents and snake_case");
		assert.strictEqual(cleanAbout("  \n "), undefined);
		const long = cleanAbout("word ".repeat(100));
		assert.ok(long && long.length <= MAX_ABOUT_CHARS && long.endsWith("word…"), String(long));
	});

	test("the first paragraph of prose skips logos, headings, badges, lists and code", () => {
		const readme = [
			"<p align=\"center\"><img src=\"logo.png\"></p>",
			"",
			"# Title",
			"",
			"[![CI](https://x/badge.svg)](https://x)",
			"",
			"```bash",
			"npm install",
			"",
			"npm test",
			"```",
			"",
			"- a list item that is long enough",
			"",
			"Short.",
			"",
			"The server and web UI",
			"of the nodividin.ee site.",
		].join("\r\n");
		assert.strictEqual(firstParagraph(readme), "The server and web UI of the nodividin.ee site.");
		assert.strictEqual(firstParagraph("# Only a heading"), undefined);
	});

	test("package.json's description wins over the README; without either there is none", async () => {
		assert.strictEqual(await readProjectAbout(root), undefined);
		await fs.writeFile(path.join(root, "README.md"), "# App\n\nA tool that does one thing well.\n");
		assert.strictEqual(await readProjectAbout(root), "A tool that does one thing well.");
		await fs.writeFile(path.join(root, "package.json"), "\uFEFF" + JSON.stringify({ name: "app", description: "The app, in short." }));
		assert.strictEqual(await readProjectAbout(root), "The app, in short.");
		await fs.writeFile(path.join(root, "package.json"), "{ not json");
		assert.strictEqual(await readProjectAbout(root), "A tool that does one thing well.");
	});
});
