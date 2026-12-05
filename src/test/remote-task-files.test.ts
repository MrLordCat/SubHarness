import * as assert from "node:assert";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseTaskFiles, REMOTE_TASK_LIMITS } from "../remote/chat-protocol";
import { readOutbox, readTaskFiles, safeFileName, saveTaskFiles } from "../remote/task-files";

suite("remote task files", () => {
	let root: string;

	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "subharness-task-files-"));
	});

	teardown(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	test("reads workspace files and refuses paths outside it, folders and twin names", async () => {
		await fs.mkdir(path.join(root, "docs", "b"), { recursive: true });
		await fs.writeFile(path.join(root, "docs", "spec.md"), "spec");
		await fs.writeFile(path.join(root, "docs", "b", "spec.md"), "other");
		const files = await readTaskFiles(root, ["docs/spec.md"]);
		assert.deepStrictEqual(files, [{ name: "spec.md", data: Buffer.from("spec").toString("base64") }]);
		await assert.rejects(readTaskFiles(root, ["../outside.txt"]), /outside this workspace/);
		await assert.rejects(readTaskFiles(root, ["docs"]), /does not exist or is not a file/);
		await assert.rejects(readTaskFiles(root, ["docs/spec.md", "docs/b/spec.md"]), /Two files are named spec\.md/);
		await assert.rejects(readTaskFiles(root, Array.from({ length: REMOTE_TASK_LIMITS.files + 1 }, (_, index) => `f${index}`)), /at most 20 files/);
	});

	test("a linked folder that points outside the workspace is refused", async () => {
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "subharness-outside-"));
		try {
			await fs.writeFile(path.join(outside, "secret.txt"), "secret");
			await fs.symlink(outside, path.join(root, "linked"), "junction");
			await assert.rejects(readTaskFiles(root, ["linked/secret.txt"]), /links to a place outside this workspace/);
		} finally {
			await fs.rm(path.join(root, "linked"), { force: true, recursive: false }).catch(() => undefined);
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	test("saves into the task folder, hides it from git, and reads the outbox back", async () => {
		const saved = await saveTaskFiles(root, "task-1", "in", [
			{ name: "spec.md", data: Buffer.from("spec").toString("base64") },
			{ name: "../evil.txt", data: Buffer.from("x").toString("base64") },
		]);
		assert.deepStrictEqual(saved, [".subharness/remote/task-1/in/spec.md", ".subharness/remote/task-1/in/evil.txt"]);
		assert.strictEqual(await fs.readFile(path.join(root, ".subharness", "remote", "task-1", "in", "spec.md"), "utf8"), "spec");
		assert.match(await fs.readFile(path.join(root, ".subharness", ".gitignore"), "utf8"), /^\*$/m);
		await assert.rejects(fs.stat(path.join(root, ".subharness", "remote", "evil.txt")));

		assert.deepStrictEqual(await readOutbox(root, "task-1"), [], "no out folder yet");
		const out = path.join(root, ".subharness", "remote", "task-1", "out");
		await fs.mkdir(path.join(out, "nested"), { recursive: true });
		await fs.writeFile(path.join(out, "result.txt"), "done");
		await fs.writeFile(path.join(out, ".hidden"), "skip");
		assert.deepStrictEqual(await readOutbox(root, "task-1"), [{ name: "result.txt", data: Buffer.from("done").toString("base64") }]);
	});

	test("names and wire files are checked", () => {
		assert.strictEqual(safeFileName("a/b\\c.txt"), "c.txt");
		for (const bad of ["", ".env", "con.txt", "a:b", "a\u0001b"]) {
			assert.strictEqual(safeFileName(bad), undefined, bad);
		}
		assert.deepStrictEqual(parseTaskFiles([{ name: "a.txt", data: "aGk=" }]), [{ name: "a.txt", data: "aGk=" }]);
		assert.strictEqual(parseTaskFiles([{ name: "x/a.txt", data: "aGk=" }]), undefined);
		assert.strictEqual(parseTaskFiles([{ name: "a.txt", data: "not base64!" }]), undefined);
		assert.strictEqual(parseTaskFiles("nope"), undefined);
	});
});
