import * as assert from "node:assert";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseChatChannelEvent, parseChatChannelRequest, REMOTE_FILE_LIMITS } from "../remote/chat-protocol";
import { readWorkspaceFile, type WorkspaceFileSource } from "../remote/workspace-files";

suite("remote workspace files", () => {
	let root: string;
	let source: WorkspaceFileSource;

	async function write(relative: string, content: string | Buffer): Promise<void> {
		const file = path.join(root, ...relative.split("/"));
		await fs.mkdir(path.dirname(file), { recursive: true });
		await fs.writeFile(file, content);
	}

	async function walk(folder: string): Promise<string[]> {
		const entries = await fs.readdir(folder, { withFileTypes: true });
		const nested = await Promise.all(entries.map(entry => entry.isDirectory() ? walk(path.join(folder, entry.name)) : Promise.resolve([path.join(folder, entry.name)])));
		return nested.flat();
	}

	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "subharness-workspace-files-"));
		source = {
			folders: () => [root],
			find: async (relative, limit) => (await walk(root)).filter(file => file.split(path.sep).join("/").endsWith(`/${relative}`)).slice(0, limit),
		};
		await write("README.md", "\uFEFF# Project\n");
		await write("docs/guide.md", "# Guide\n\nSee [notes](notes.md).");
		await write("docs/notes.md", "Notes next to the guide.");
		await write("notes.md", "Notes at the root.");
		await write("src/app.ts", "export const app = 1;\n");
		await write("src/a/util.ts", "a");
		await write("src/b/util.ts", "b");
	});

	teardown(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	test("finds a file by its path, next to the linking file, or by a unique name", async () => {
		assert.deepStrictEqual(await readWorkspaceFile("README.md", undefined, source), { file: { path: "README.md", text: "# Project\n", markdown: true, truncated: false } });
		assert.strictEqual((await readWorkspaceFile("notes.md", "docs/guide.md", source)).file?.text, "Notes next to the guide.", "a relative link starts next to its file");
		assert.strictEqual((await readWorkspaceFile("notes.md", undefined, source)).file?.text, "Notes at the root.");
		const code = await readWorkspaceFile("app.ts:1", undefined, source);
		assert.deepStrictEqual(code.file, { path: "src/app.ts", text: "export const app = 1;\n", markdown: false, truncated: false, line: 1 });
		assert.deepStrictEqual((await readWorkspaceFile("util.ts", undefined, source)).candidates?.sort(), ["src/a/util.ts", "src/b/util.ts"]);
		assert.strictEqual((await readWorkspaceFile(path.join(root, "src", "app.ts"), undefined, source)).file?.path, "src/app.ts", "an absolute path inside the folder");
	});

	test("refuses folders, missing files, paths outside, secrets and binary files", async () => {
		await write(".env", "TOKEN=1");
		await write("keys/server.pem", "-----BEGIN");
		await write("image.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
		assert.match((await readWorkspaceFile("docs", undefined, source)).reason ?? "", /docs is a folder/);
		assert.match((await readWorkspaceFile("missing.md", undefined, source)).reason ?? "", /No file missing\.md/);
		assert.match((await readWorkspaceFile("../outside.md", undefined, source)).reason ?? "", /No file \.\.\/outside\.md/);
		assert.match((await readWorkspaceFile(path.join(os.tmpdir(), "elsewhere.md"), undefined, source)).reason ?? "", /outside that window's folders/);
		assert.match((await readWorkspaceFile(".env", undefined, source)).reason ?? "", /may hold secrets/);
		assert.match((await readWorkspaceFile("keys/server.pem", undefined, source)).reason ?? "", /may hold secrets/);
		assert.match((await readWorkspaceFile("image.png", undefined, source)).reason ?? "", /not a text file/);
		assert.match((await readWorkspaceFile("https://example.com/a.md", undefined, source)).reason ?? "", /does not name a file/);
		assert.deepStrictEqual(await readWorkspaceFile("README.md", undefined, { ...source, folders: () => [] }), { reason: "That VS Code window has no folder open." });
	});

	test("a linked folder that leads outside is refused, and a large file is cut at 1 MiB", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "subharness-outside-"));
		try {
			await fs.writeFile(path.join(outside, "secret.md"), "outside");
			await fs.symlink(outside, path.join(root, "linked"), "junction");
			assert.match((await readWorkspaceFile("linked/secret.md", undefined, source)).reason ?? "", /links to a place outside/);
		} finally {
			await fs.rm(path.join(root, "linked"), { force: true }).catch(() => undefined);
			await fs.rm(outside, { recursive: true, force: true });
		}
		await write("big.md", `${"é".repeat(REMOTE_FILE_LIMITS.bytes / 2)}tail`);
		const big = (await readWorkspaceFile("big.md", undefined, source)).file;
		assert.ok(big?.truncated, "cut");
		assert.ok(big && big.text.length <= REMOTE_FILE_LIMITS.bytes && !big.text.includes("tail") && !big.text.endsWith("\uFFFD"));
	});

	test("the wire form of file.read and its answer is checked", () => {
		assert.deepStrictEqual(parseChatChannelRequest({ t: "file.read", target: "docs/a.md", base: "README.md" }), { t: "file.read", target: "docs/a.md", base: "README.md" });
		assert.strictEqual(parseChatChannelRequest({ t: "file.read", target: "" }), undefined);
		assert.strictEqual(parseChatChannelRequest({ t: "file.read", target: "x".repeat(1025) }), undefined);
		const file = { path: "a.md", text: "# A", markdown: true, truncated: false, line: 3 };
		assert.deepStrictEqual(parseChatChannelEvent({ t: "file", target: "a.md", file }), { t: "file", target: "a.md", file });
		assert.deepStrictEqual(parseChatChannelEvent({ t: "file", target: "a", candidates: ["x/a", "y/a"] }), { t: "file", target: "a", candidates: ["x/a", "y/a"] });
		assert.strictEqual(parseChatChannelEvent({ t: "file", target: "a.md", file: { ...file, line: 0 } }), undefined);
		assert.strictEqual(parseChatChannelEvent({ t: "file", target: "a.md", file: { ...file, text: "x".repeat(REMOTE_FILE_LIMITS.bytes + 1) } }), undefined);
		assert.strictEqual(parseChatChannelEvent({ t: "file", target: "a.md", reason: "r".repeat(301) }), undefined);
	});
});
