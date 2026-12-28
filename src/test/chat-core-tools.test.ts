import * as assert from "node:assert";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { createCoreTools, findBundledRipgrep } from "../chat/tools/core-tools";
import { MAX_IMAGE_BYTES, type ChatTool, type ChatToolOutput } from "../chat/tools/types";
import { displayPath, isInsideWorkspace, resolveToolPath } from "../chat/tools/workspace-paths";

suite("Chat core tools", () => {
	let tmpDir: string;
	let tools: ChatTool[];
	const tokens: vscode.CancellationTokenSource[] = [];

	setup(async () => {
		tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "chat-core-tools-"));
		tools = createCoreTools({ roots: { roots: () => [tmpDir] }, diagnostics: false });
	});

	teardown(async () => {
		for (const token of tokens.splice(0)) {
			token.dispose();
		}
		await fsp.rm(tmpDir, { recursive: true, force: true });
	});

	function tool(name: string): ChatTool {
		const found = tools.find(candidate => candidate.name === name);
		assert.ok(found, `tool ${name} must exist`);
		return found;
	}

	async function invoke(name: string, input: unknown): Promise<string> {
		return (await invokeOutput(name, input)).text;
	}

	async function invokeOutput(name: string, input: unknown, resultChars?: number): Promise<ChatToolOutput> {
		const source = new vscode.CancellationTokenSource();
		tokens.push(source);
		const result = await tool(name).invoke(input, source.token, resultChars === undefined ? undefined : { resultChars });
		return typeof result === "string" ? { text: result } : result;
	}

	test("resolveToolPath resolves absolute and relative paths and rejects bad values", () => {
		assert.strictEqual(resolveToolPath("src/file.ts", [tmpDir]), path.resolve(tmpDir, "src", "file.ts"));
		assert.strictEqual(
			resolveToolPath(path.join(tmpDir, "src", "..", "file.ts"), []),
			path.resolve(tmpDir, "file.ts")
		);
		assert.throws(() => resolveToolPath("file.ts", []), /workspace folder is required/);
		assert.throws(() => resolveToolPath("", [tmpDir]), /must not be empty/);
		assert.throws(() => resolveToolPath(42, [tmpDir]), /must be a string/);
	});

	test("isInsideWorkspace rejects prefix siblings and parent traversal", () => {
		const root = path.join(tmpDir, "repo");
		const sibling = path.join(tmpDir, "repo2", "file.ts");
		assert.strictEqual(isInsideWorkspace(root, [root]), true);
		assert.strictEqual(isInsideWorkspace(path.join(root, "src", "file.ts"), [root]), true);
		assert.strictEqual(isInsideWorkspace(sibling, [root]), false);
		assert.strictEqual(isInsideWorkspace(path.join(root, "..", "escape.ts"), [root]), false);
		if (process.platform === "win32") {
			assert.strictEqual(isInsideWorkspace(path.join(root.toUpperCase(), "File.ts"), [root]), true);
		}
	});

	test("displayPath shows workspace-relative forward slashes", () => {
		const root = path.join(tmpDir, "repo");
		assert.strictEqual(displayPath(path.join(root, "src", "file.ts"), [root]), "src/file.ts");
		assert.strictEqual(displayPath(path.join(tmpDir, "other.txt"), [root]), path.join(tmpDir, "other.txt"));
	});

	test("read_file returns the requested range with a header", async () => {
		const lines = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`);
		await fsp.writeFile(path.join(tmpDir, "ten.txt"), `${lines.join("\n")}\n`, "utf8");
		const result = await invoke("read_file", { filePath: "ten.txt", startLine: 3, endLine: 5 });
		assert.strictEqual(result, "File: ten.txt (lines 3-5 of 10)\nline 3\nline 4\nline 5");
	});

	test("read_file returns unsaved document text with paging and the dirty header", async () => {
		const file = path.join(tmpDir, "dirty.txt");
		await fsp.writeFile(file, "disk one\ndisk two\n", "utf8");
		const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
		const edit = new vscode.WorkspaceEdit();
		edit.replace(document.uri, new vscode.Range(0, 0, 1, 8), "unsaved one\nunsaved two\nextra");
		assert.strictEqual(await vscode.workspace.applyEdit(edit), true);
		assert.strictEqual(document.isDirty, true);
		assert.strictEqual(await invoke("read_file", { filePath: file, startLine: 2, endLine: 2 }),
			"File: dirty.txt (lines 2-2 of 3, with unsaved changes)\nunsaved two");
		assert.strictEqual(await fsp.readFile(file, "utf8"), "disk one\ndisk two\n");
		await invoke("replace_string_in_file", { filePath: file, oldString: "unsaved two", newString: "saved two" });
		assert.strictEqual(await fsp.readFile(file, "utf8"), "unsaved one\nsaved two\nextra\n");
	});

	test("read_file reads multiple ranges and reports errors without losing other parts", async () => {
		await fsp.writeFile(path.join(tmpDir, "multi.txt"), "one\ntwo\nthree\nfour\n", "utf8");
		await fsp.writeFile(path.join(tmpDir, "other.txt"), "other\n", "utf8");
		const result = await invoke("read_file", { files: [
			{ filePath: "multi.txt", startLine: 1, endLine: 2 },
			{ filePath: "missing.txt" },
			{ filePath: "multi.txt", startLine: 2, endLine: 3 },
			{ filePath: "other.txt" },
		] });
		assert.strictEqual(result, "File: multi.txt (lines 1-2 of 4)\none\ntwo\n\nFile: missing.txt: File not found: missing.txt\n\nFile: multi.txt (lines 2-3 of 4)\ntwo\nthree\n\nFile: other.txt (lines 1-1 of 1)\nother");
		for (const input of [{}, { files: [], filePath: "multi.txt" }, { files: [], startLine: 1 }, { files: [] }, { files: Array(11).fill({ filePath: "multi.txt" }) }]) {
			await assert.rejects(invoke("read_file", input), /either|1 to 10/);
		}
	});

	test("read_file shares its output limit fairly while keeping small parts complete", async () => {
		const long = Array.from({ length: 200 }, (_, index) => `line ${index + 1} ${"x".repeat(55)}`).join("\n");
		await fsp.writeFile(path.join(tmpDir, "long-a.txt"), long, "utf8");
		await fsp.writeFile(path.join(tmpDir, "long-b.txt"), long, "utf8");
		await fsp.writeFile(path.join(tmpDir, "short.txt"), "short complete", "utf8");
		const result = (await invokeOutput("read_file", { files: [{ filePath: "long-a.txt" }, { filePath: "short.txt" }, { filePath: "long-b.txt" }] }, 2000)).text;
		assert.ok(result.length <= 2000, `got ${result.length} characters`);
		const parts = result.split("\n\n");
		assert.strictEqual(parts.length, 3);
		assert.strictEqual(parts[1], "File: short.txt (lines 1-1 of 1)\nshort complete");
		assert.match(parts[0], /Continue with startLine: \d+/);
		assert.match(parts[2], /Continue with startLine: \d+/);
		assert.ok(Math.abs(parts[0].length - parts[2].length) < 150);
	});

	test("read_file keeps ten long ranges within a small shared limit", async () => {
		const files = Array.from({ length: 10 }, (_, index) => ({ filePath: `long-${index}.txt` }));
		for (const file of files) { await fsp.writeFile(path.join(tmpDir, file.filePath), Array(40).fill("a long line of text").join("\n"), "utf8"); }
		const result = (await invokeOutput("read_file", { files }, 1000)).text;
		assert.ok(result.length <= 1000, `got ${result.length} characters`);
		const parts = result.split("\n\n");
		assert.strictEqual(parts.length, 10);
		for (let index = 0; index < parts.length; index++) {
			assert.ok(parts[index].startsWith(`File: long-${index}.txt (lines`));
			assert.match(parts[index], /Continue with startLine: \d+/);
		}
	});

	test("read_file bounds long error paths under a small shared limit", async () => {
		const files = Array.from({ length: 10 }, (_, index) => ({ filePath: `${"missing".repeat(15)}-${index}.txt` }));
		const result = (await invokeOutput("read_file", { files }, 1000)).text;
		assert.ok(result.length <= 1000, `got ${result.length} characters`);
		const parts = result.split("\n\n");
		assert.strictEqual(parts.length, 10);
		assert.ok(parts.every(part => part.startsWith("File: ") && part.includes(": File not")));
	});

	test("read_file caps a default read at 2000 lines and says so", async () => {
		const lines = Array.from({ length: 2005 }, (_, index) => `line ${index + 1}`);
		await fsp.writeFile(path.join(tmpDir, "long.txt"), lines.join("\n"), "utf8");
		const result = await invoke("read_file", { filePath: "long.txt" });
		assert.ok(result.startsWith("File: long.txt (lines 1-2000 of 2005)\n"));
		assert.ok(result.endsWith("\n… (stopped at the 2000-line limit). Continue with startLine: 2001."));
		assert.strictEqual(result.split("\n").filter(line => line.startsWith("line ")).length, 2000);
	});

	test("read_file pages a long file to the model's tool-result limit and names the next startLine", async () => {
		const lines = Array.from({ length: 300 }, (_, index) => `line ${String(index + 1).padStart(3, "0")} ${"x".repeat(40)}`);
		await fsp.writeFile(path.join(tmpDir, "paged.txt"), lines.join("\n"), "utf8");
		// 2,000 characters for the model leave 1,400 for the page: 28 lines of 49 characters plus newlines.
		const first = (await invokeOutput("read_file", { filePath: "paged.txt" }, 2_000)).text;
		assert.ok(first.startsWith("File: paged.txt (lines 1-28 of 300)\nline 001 "));
		assert.ok(first.endsWith("… (stopped at 1,400 characters, about what your model takes in one tool result). Continue with startLine: 29."));
		assert.ok(first.length <= 2_000);
		const next = (await invokeOutput("read_file", { filePath: "paged.txt", startLine: 29 }, 2_000)).text;
		assert.ok(next.startsWith("File: paged.txt (lines 29-56 of 300)\nline 029 "));
		// A range that fits is returned whole without a note; a model without a limit gets the whole file.
		assert.strictEqual((await invokeOutput("read_file", { filePath: "paged.txt", startLine: 299 }, 2_000)).text.split("\n").length, 3);
		assert.ok((await invoke("read_file", { filePath: "paged.txt" })).startsWith("File: paged.txt (lines 1-300 of 300)"));
	});

	test("read_file shows a line longer than the page cut and moves on to the next line", async () => {
		await fsp.writeFile(path.join(tmpDir, "wide.txt"), `${"y".repeat(5_000)}\nsecond\n`, "utf8");
		const result = (await invokeOutput("read_file", { filePath: "wide.txt" }, 2_000)).text;
		assert.ok(result.startsWith(`File: wide.txt (lines 1-1 of 2)\n${"y".repeat(1_400)}\n`));
		assert.ok(result.endsWith("line 1 has 5,000 characters, only the first 1,400 are shown). Continue with startLine: 2."));
	});

	test("read_file rejects binary files and missing files", async () => {
		await fsp.writeFile(path.join(tmpDir, "binary.bin"), Buffer.from([0x41, 0x00, 0x42]));
		await assert.rejects(invoke("read_file", { filePath: "binary.bin" }), /looks like a binary file/);
		await assert.rejects(invoke("read_file", { filePath: "missing.txt" }), /File not found/);
		await fsp.mkdir(path.join(tmpDir, "folder"));
		await assert.rejects(invoke("read_file", { filePath: "folder" }), /use list_dir/);
	});

	test("read_file names a bad line number and says how to recover", async () => {
		await fsp.writeFile(path.join(tmpDir, "two.txt"), "a\nb\n", "utf8");
		await assert.rejects(
			invoke("read_file", { filePath: "two.txt", startLine: 1.5 }),
			/"startLine" must be a whole number ≥ 1; got 1\.5\. Omit it to use the default\./
		);
	});

	test("view_image returns a PNG as text and base64 image data", async () => {
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
		await fsp.writeFile(path.join(tmpDir, "pixel.png"), png);
		const output = await invokeOutput("view_image", { filePath: "pixel.png" });
		assert.strictEqual(output.text, `Image pixel.png: image/png, ${png.byteLength} B (1×1).`);
		assert.deepStrictEqual(output.images?.map(image => [image.mimeType, image.byteLength, image.name]), [["image/png", png.byteLength, "pixel.png"]]);
		assert.deepStrictEqual(Buffer.from(output.images?.[0].data ?? "", "base64"), png);
	});

	test("view_image detects JPEG, GIF and WebP by magic bytes and reads GIF dimensions", async () => {
		await fsp.writeFile(path.join(tmpDir, "photo.jpeg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
		await fsp.writeFile(path.join(tmpDir, "anim.gif"), Buffer.concat([Buffer.from("GIF89a", "latin1"), Buffer.from([0x02, 0x00, 0x03, 0x00])]));
		await fsp.writeFile(path.join(tmpDir, "picture.webp"), Buffer.from("RIFF\x10\x00\x00\x00WEBP", "latin1"));
		assert.match((await invokeOutput("view_image", { filePath: "photo.jpeg" })).text, /^Image photo\.jpeg: image\/jpeg, 6 B\.$/);
		assert.match((await invokeOutput("view_image", { filePath: "anim.gif" })).text, /: image\/gif, 10 B \(2×3\)\.$/);
		assert.match((await invokeOutput("view_image", { filePath: "picture.webp" })).text, /: image\/webp, 12 B\.$/);
	});

	test("view_image rejects text files, missing files and oversized images", async () => {
		await fsp.writeFile(path.join(tmpDir, "notes.txt"), "plain text", "utf8");
		await assert.rejects(invoke("view_image", { filePath: "notes.txt" }), /is not a PNG, JPEG, GIF or WebP image/);
		await assert.rejects(invoke("view_image", { filePath: "missing.png" }), /File not found/);
		await fsp.writeFile(path.join(tmpDir, "huge.png"), Buffer.alloc(MAX_IMAGE_BYTES + 1));
		await assert.rejects(invoke("view_image", { filePath: "huge.png" }), /is 3\.6 MB; view_image accepts up to 3\.75 MB/);
	});

	test("list_dir sorts directories first and marks them with a slash", async () => {
		await fsp.mkdir(path.join(tmpDir, "beta"));
		await fsp.mkdir(path.join(tmpDir, "Alpha"));
		await fsp.writeFile(path.join(tmpDir, "z.txt"), "", "utf8");
		await fsp.writeFile(path.join(tmpDir, "a.txt"), "", "utf8");
		const result = await invoke("list_dir", { path: "." });
		assert.strictEqual(result, "Alpha/\nbeta/\na.txt\nz.txt");
	});

	test("file_search asks for one extra result and reports only a real cutoff", async () => {
		const matches = Array.from({ length: 201 }, (_, index) => vscode.Uri.file(path.join(tmpDir, `match-${index}.txt`)));
		const requested: number[] = [];
		const searchOptions = { roots: { roots: () => [tmpDir] }, diagnostics: false as const, findFiles: async (_query: string | vscode.RelativePattern, limit: number) => {
			requested.push(limit);
			return matches.slice(0, limit);
		} };
		tools = createCoreTools(searchOptions);
		const limited = await invoke("file_search", { query: "*.txt", maxResults: 2 });
		assert.deepStrictEqual(requested, [3]);
		assert.strictEqual(limited.split("\n").length, 3);
		assert.match(limited, /more than 2 files match; narrow the pattern or raise maxResults/);
		assert.doesNotMatch(await invoke("file_search", { query: "*.txt", maxResults: 201 }), /more than/);
		assert.match(await invoke("file_search", { query: "*.txt" }), /more than 200 files match/);
		assert.deepStrictEqual(requested, [3, 202, 201]);
	});

	test("create_file creates parent directories and refuses an existing file", async () => {
		await fsp.mkdir(path.join(tmpDir, "nested"));
		await fsp.writeFile(path.join(tmpDir, "nested", "seed.txt"), "x\ny\n", "utf8");
		const result = await invoke("create_file", { filePath: "nested/deep/note.txt", content: "a\nb\n" });
		assert.strictEqual(result, "Created nested/deep/note.txt (2 lines, LF).");
		assert.strictEqual(await fsp.readFile(path.join(tmpDir, "nested", "deep", "note.txt"), "utf8"), "a\nb\n");
		await assert.rejects(
			invoke("create_file", { filePath: "nested/deep/note.txt", content: "changed" }),
			/already exists/
		);
	});

	test("create_file refuses a file created by another process after the existence check", async () => {
		const target = path.join(tmpDir, "raced.txt");
		const writeFile = fs.promises.writeFile;
		let injected = false;
		fs.promises.writeFile = async (...args: Parameters<typeof writeFile>): ReturnType<typeof writeFile> => {
			if (args[0] === target && !injected) {
				injected = true;
				await writeFile(target, "external content", "utf8");
			}
			return writeFile(...args);
		};
		try {
			await assert.rejects(invoke("create_file", { filePath: target, content: "must not overwrite" }), /already exists/);
			assert.strictEqual(injected, true);
			assert.strictEqual(await fsp.readFile(target, "utf8"), "external content");
		} finally {
			fs.promises.writeFile = writeFile;
		}
	});

	test("create_file uses CRLF when nearby files of the same extension use CRLF", async () => {
		await fsp.writeFile(path.join(tmpDir, "style.ts"), "const a = 1;\r\nconst b = 2;\r\n", "utf8");
		const result = await invoke("create_file", { filePath: "nested/fresh.ts", content: "one\ntwo\n" });
		assert.strictEqual(result, "Created nested/fresh.ts (2 lines, CRLF).");
		assert.strictEqual(await fsp.readFile(path.join(tmpDir, "nested", "fresh.ts"), "utf8"), "one\r\ntwo\r\n");
	});

	test("create_file uses LF when nearby files of the same extension use LF", async () => {
		await fsp.writeFile(path.join(tmpDir, "style.txt"), "one\ntwo\n", "utf8");
		const result = await invoke("create_file", { filePath: "fresh.txt", content: "one\r\ntwo\n" });
		assert.strictEqual(result, "Created fresh.txt (2 lines, LF).");
		assert.strictEqual(await fsp.readFile(path.join(tmpDir, "fresh.txt"), "utf8"), "one\ntwo\n");
	});

	test("create_file writes single-line content as it is", async () => {
		await fsp.writeFile(path.join(tmpDir, "seed.txt"), "a\nb\n", "utf8");
		const result = await invoke("create_file", { filePath: "single.txt", content: "just one line" });
		assert.strictEqual(result, "Created single.txt (1 lines, LF).");
		assert.strictEqual(await fsp.readFile(path.join(tmpDir, "single.txt"), "utf8"), "just one line");
	});

	test("create_file and replace_string_in_file report the paths they may write", () => {
		const create = tool("create_file");
		const replace = tool("replace_string_in_file");
		assert.deepStrictEqual(
			create.writes?.({ filePath: "nested/deep/note.txt", content: "" }),
			[path.resolve(tmpDir, "nested", "deep", "note.txt")]
		);
		assert.deepStrictEqual(
			replace.writes?.({ filePath: "edit.txt", oldString: "a", newString: "b" }),
			[path.resolve(tmpDir, "edit.txt")]
		);
		assert.deepStrictEqual(create.writes?.({ filePath: 42, content: "" }), []);
		assert.deepStrictEqual(create.writes?.({}), []);
		assert.deepStrictEqual(replace.writes?.("not an object"), []);
	});

	test("needsConfirmation flags paths outside the workspace only", () => {
		const outside = path.join(tmpDir, "..", "outside-file.txt");
		const create = tool("create_file");
		assert.strictEqual(create.needsConfirmation?.({ filePath: "inside.txt", content: "" }), undefined);
		assert.strictEqual(create.needsConfirmation?.({}), undefined);
		const confirmation = create.needsConfirmation?.({ filePath: outside, content: "" });
		assert.deepStrictEqual(confirmation?.kinds?.map(kind => kind.key), ["write-outside-workspace"]);
		assert.deepStrictEqual(tool("replace_string_in_file").needsConfirmation?.({ filePath: outside })?.kinds?.map(kind => kind.key), ["write-outside-workspace"]);
		assert.strictEqual(confirmation?.title, "Create a file outside the workspace");
		assert.strictEqual(confirmation?.detail, path.resolve(outside));
		const edit = tool("replace_string_in_file");
		assert.strictEqual(edit.needsConfirmation?.({ filePath: outside, oldString: "a", newString: "b" })?.title, "Edit a file outside the workspace");
	});

	test("replace_string_in_file replaces one unique occurrence", async () => {
		await fsp.writeFile(path.join(tmpDir, "edit.txt"), "alpha\nbeta\ngamma\n", "utf8");
		const result = await invoke("replace_string_in_file", { filePath: "edit.txt", oldString: "beta", newString: "BETA" });
		assert.strictEqual(result, "Edited edit.txt: replaced 1 occurrence (lines 2-2).");
		assert.strictEqual(await fsp.readFile(path.join(tmpDir, "edit.txt"), "utf8"), "alpha\nBETA\ngamma\n");
	});

	test("replace_string_in_file reports missing and repeated old strings", async () => {
		await fsp.writeFile(path.join(tmpDir, "edit.txt"), "dup\ndup\n", "utf8");
		await assert.rejects(
			invoke("replace_string_in_file", { filePath: "edit.txt", oldString: "absent", newString: "x" }),
			/oldString was not found/
		);
		await assert.rejects(
			invoke("replace_string_in_file", { filePath: "edit.txt", oldString: "dup", newString: "x" }),
			/oldString occurs 2 times/
		);
	});

	test("replacement errors show bounded actual text for whitespace matches", async () => {
		await fsp.writeFile(path.join(tmpDir, "similar.txt"), "  begin\n\tactual one\n\tbegin  \n  actual two\n begin\nthird\n begin\nfourth\n", "utf8");
		await assert.rejects(invoke("replace_string_in_file", { filePath: "similar.txt", oldString: "\n\tbegin\nexpected", newString: "x" }), error => {
			assert.ok(error instanceof Error);
			assert.match(error.message, /Similar lines: 1, 3, 5/);
			assert.match(error.message, /1: {3}begin\n2: \tactual one/);
			assert.match(error.message, /3: \tbegin {2}/);
			return true;
		});
		await fsp.writeFile(path.join(tmpDir, "wide-similar.txt"), ` begin\n${"x".repeat(2000)}\n`, "utf8");
		await assert.rejects(invoke("replace_string_in_file", { filePath: "wide-similar.txt", oldString: "begin\nexpected", newString: "x" }), error => {
			assert.ok(error instanceof Error);
			const excerpt = error.message.split("Actual text:\n")[1];
			assert.ok(excerpt.length <= 800);
			return true;
		});
	});

	test("closed non-UTF-8 files are refused without changing any bytes", async () => {
		const cases = [
			Buffer.from([0x61, 0x62, 0x63, 0x20, 0xe9, 0x0a]),
			Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00]),
			Buffer.from([0xfe, 0xff, 0x00, 0x61, 0x00, 0x62]),
		];
		for (let index = 0; index < cases.length; index++) {
			const file = path.join(tmpDir, `encoding-${index}.txt`);
			await fsp.writeFile(file, cases[index]);
			await assert.rejects(invoke("replace_string_in_file", { filePath: file, oldString: "a", newString: "b" }), /not UTF-8.*VS Code.*encoding/);
			assert.deepStrictEqual(await fsp.readFile(file), cases[index]);
		}
	});

	test("replace_string_in_file converts bare LF to CRLF in a CRLF file", async () => {
		await fsp.writeFile(path.join(tmpDir, "crlf.txt"), "alpha\r\nbeta\r\ngamma\r\n", "utf8");
		await invoke("replace_string_in_file", {
			filePath: "crlf.txt",
			oldString: "alpha\nbeta",
			newString: "alpha\nBETA",
		});
		const text = await fsp.readFile(path.join(tmpDir, "crlf.txt"), "utf8");
		assert.strictEqual(text, "alpha\r\nBETA\r\ngamma\r\n");
		assert.ok(!/(?<!\r)\n/.test(text), "the file must not contain bare LF");
	});

	test("replace_string_in_file preserves a UTF-8 BOM", async () => {
		await fsp.writeFile(path.join(tmpDir, "bom.txt"), "\uFEFFhello\n", "utf8");
		await invoke("replace_string_in_file", { filePath: "bom.txt", oldString: "hello", newString: "hi" });
		const text = await fsp.readFile(path.join(tmpDir, "bom.txt"), "utf8");
		assert.strictEqual(text, "\uFEFFhi\n");
	});

	test("replace_string_in_file edits an open document and saves it", async () => {
		const file = path.join(tmpDir, "open.txt");
		await fsp.writeFile(file, "one\ntwo\n", "utf8");
		const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
		const result = await invoke("replace_string_in_file", { filePath: file, oldString: "two", newString: "three" });
		assert.strictEqual(result, "Edited open.txt: replaced 1 occurrence (lines 2-2).");
		assert.strictEqual(document.getText(), "one\nthree\n");
		assert.strictEqual(await fsp.readFile(file, "utf8"), "one\nthree\n");
	});

	test("an open UTF-16 document is edited through VS Code", async () => {
		const file = path.join(tmpDir, "open-utf16.txt");
		await fsp.writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello\n", "utf16le")]));
		const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
		assert.strictEqual(document.getText(), "hello\n");
		await invoke("replace_string_in_file", { filePath: file, oldString: "hello", newString: "updated" });
		assert.strictEqual(document.getText(), "updated\n");
		const saved = await fsp.readFile(file);
		assert.deepStrictEqual(saved, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("updated\n", "utf16le")]));
	});

	test("concurrent tool instances serialize edits, creates and deletes by file", async () => {
		const file = path.join(tmpDir, "concurrent.txt");
		const words = Array.from({ length: 24 }, (_, index) => `word-${String(index).padStart(2, "0")}`);
		await fsp.writeFile(file, words.join("\n"), "utf8");
		const other = createCoreTools({ roots: { roots: () => [tmpDir] }, diagnostics: false });
		const source = new vscode.CancellationTokenSource();
		tokens.push(source);
		const secondReplace = other.find(candidate => candidate.name === "replace_string_in_file")!;
		await Promise.all(words.map((word, index) => index % 2 === 0
			? invoke("replace_string_in_file", { filePath: file, oldString: word, newString: word.toUpperCase() })
			: secondReplace.invoke({ filePath: file, oldString: word, newString: word.toUpperCase() }, source.token)));
		assert.strictEqual(await fsp.readFile(file, "utf8"), words.map(word => word.toUpperCase()).join("\n"));
		await Promise.all([
			invoke("multi_replace_string_in_file", { replacements: [
				{ filePath: file, oldString: "WORD-00", newString: "first" },
				{ filePath: file, oldString: "first", newString: "done" },
			] }),
			invoke("replace_string_in_file", { filePath: file, oldString: "WORD-01", newString: "second" }),
		]);
		assert.match(await fsp.readFile(file, "utf8"), /^done\nsecond\n/);
		const target = path.join(tmpDir, "created.txt");
		const results = await Promise.allSettled([
			invoke("create_file", { filePath: target, content: "first" }),
			invoke("create_file", { filePath: target, content: "second" }),
		]);
		assert.strictEqual(results.filter(result => result.status === "fulfilled").length, 1);
		assert.strictEqual(results.filter(result => result.status === "rejected").length, 1);
		assert.strictEqual(await fsp.readFile(target, "utf8"), "first");
		await Promise.all([
			invoke("delete_file", { filePath: target }),
			invoke("create_file", { filePath: target, content: "after delete" }),
		]);
		assert.strictEqual(await fsp.readFile(target, "utf8"), "after delete");
		const afterFailure = await Promise.allSettled([
			invoke("replace_string_in_file", { filePath: target, oldString: "missing", newString: "x" }),
			invoke("replace_string_in_file", { filePath: target, oldString: "after delete", newString: "queue released" }),
		]);
		assert.deepStrictEqual(afterFailure.map(result => result.status), ["rejected", "fulfilled"]);
		assert.strictEqual(await fsp.readFile(target, "utf8"), "queue released");
	});

	test("multi_replace_string_in_file applies edits in order across files", async () => {
		await fsp.writeFile(path.join(tmpDir, "first.txt"), "alpha\nbeta\n", "utf8");
		await fsp.writeFile(path.join(tmpDir, "second.txt"), "one\ntwo\n", "utf8");
		const result = await invoke("multi_replace_string_in_file", {
			replacements: [
				{ filePath: "first.txt", oldString: "alpha", newString: "ALPHA" },
				{ filePath: "first.txt", oldString: "ALPHA\nbeta", newString: "ALPHA\nBETA" },
				{ filePath: "second.txt", oldString: "two", newString: "TWO" },
			],
		});
		assert.strictEqual(
			result,
			"Applied 3 of 3 replacements:\n1. Edited first.txt: replaced 1 occurrence (lines 1-1).\n"
			+ "2. Edited first.txt: replaced 1 occurrence (lines 1-2).\n3. Edited second.txt: replaced 1 occurrence (lines 2-2)."
		);
		assert.strictEqual(await fsp.readFile(path.join(tmpDir, "first.txt"), "utf8"), "ALPHA\nBETA\n");
		assert.strictEqual(await fsp.readFile(path.join(tmpDir, "second.txt"), "utf8"), "one\nTWO\n");
	});

	test("multi_replace_string_in_file reports failed items and keeps going", async () => {
		await fsp.writeFile(path.join(tmpDir, "partial.txt"), "one\ntwo\nthree\n", "utf8");
		const result = await invoke("multi_replace_string_in_file", {
			replacements: [
				{ filePath: "partial.txt", oldString: "one", newString: "ONE" },
				{ filePath: "partial.txt", oldString: "absent", newString: "x" },
				{ filePath: "partial.txt", oldString: "three", newString: "THREE" },
			],
		});
		assert.match(result, /^Applied 2 of 3 replacements:\n/);
		assert.match(result, /\n2\. Failed: oldString was not found in partial\.txt\./);
		assert.match(result, /\n3\. Edited partial\.txt: replaced 1 occurrence/);
		assert.strictEqual(await fsp.readFile(path.join(tmpDir, "partial.txt"), "utf8"), "ONE\ntwo\nTHREE\n");
	});

	test("multi_replace_string_in_file throws when every replacement fails", async () => {
		await fsp.writeFile(path.join(tmpDir, "none.txt"), "only\n", "utf8");
		await assert.rejects(
			invoke("multi_replace_string_in_file", {
				replacements: [
					{ filePath: "none.txt", oldString: "missing", newString: "x" },
					{ filePath: "gone.txt", oldString: "a", newString: "b" },
				],
			}),
			/None of the 2 replacements applied:\n1\. Failed: oldString was not found[\s\S]*2\. Failed: File not found/
		);
	});

	test("multi_replace_string_in_file validates its replacements array", async () => {
		await assert.rejects(invoke("multi_replace_string_in_file", { replacements: [] }), /non-empty array/);
		await assert.rejects(invoke("multi_replace_string_in_file", { replacements: "x" }), /non-empty array/);
		await assert.rejects(invoke("multi_replace_string_in_file", {}), /non-empty array/);
		await assert.rejects(
			invoke("multi_replace_string_in_file", { replacements: Array.from({ length: 51 }, () => ({ filePath: "x.txt", oldString: "a", newString: "b" })) }),
			/at most 50 items/
		);
	});

	test("multi_replace_string_in_file keeps CRLF files in CRLF", async () => {
		await fsp.writeFile(path.join(tmpDir, "multi-crlf.txt"), "alpha\r\nbeta\r\ngamma\r\n", "utf8");
		await invoke("multi_replace_string_in_file", {
			replacements: [
				{ filePath: "multi-crlf.txt", oldString: "alpha\nbeta", newString: "alpha\nBETA" },
				{ filePath: "multi-crlf.txt", oldString: "gamma", newString: "GAMMA" },
			],
		});
		const text = await fsp.readFile(path.join(tmpDir, "multi-crlf.txt"), "utf8");
		assert.strictEqual(text, "alpha\r\nBETA\r\nGAMMA\r\n");
		assert.ok(!/(?<!\r)\n/.test(text), "the file must not contain bare LF");
	});

	test("multi_replace_string_in_file reports its resolved write paths once", () => {
		const multi = tool("multi_replace_string_in_file");
		assert.deepStrictEqual(
			multi.writes?.({
				replacements: [
					{ filePath: "one.txt", oldString: "a", newString: "b" },
					{ filePath: path.join(tmpDir, "one.txt"), oldString: "c", newString: "d" },
					{ filePath: "two.txt", oldString: "e", newString: "f" },
					{ filePath: 42, oldString: "g", newString: "h" },
				],
			}),
			[path.resolve(tmpDir, "one.txt"), path.resolve(tmpDir, "two.txt")]
		);
		assert.deepStrictEqual(multi.writes?.({}), []);
		assert.deepStrictEqual(multi.writes?.("not an object"), []);
	});

	test("multi_replace_string_in_file needs confirmation for outside paths", () => {
		const multi = tool("multi_replace_string_in_file");
		assert.strictEqual(multi.needsConfirmation?.({
			replacements: [{ filePath: "inside.txt", oldString: "a", newString: "b" }],
		}), undefined);
		assert.strictEqual(multi.needsConfirmation?.({}), undefined);
		const outside = path.join(tmpDir, "..", "outside-multi.txt");
		const confirmation = multi.needsConfirmation?.({
			replacements: [
				{ filePath: "inside.txt", oldString: "a", newString: "b" },
				{ filePath: outside, oldString: "c", newString: "d" },
			],
		});
		assert.deepStrictEqual(confirmation?.kinds?.map(kind => kind.key), ["write-outside-workspace"]);
		assert.strictEqual(confirmation?.title, "Edit files outside the workspace");
		assert.strictEqual(confirmation?.detail, path.resolve(outside));
		assert.strictEqual(confirmation?.reason, "The path is outside the open workspace folders.");
		const unrooted = createCoreTools({ roots: { roots: () => [] } }).find(candidate => candidate.name === "multi_replace_string_in_file");
		const unrootedConfirmation = unrooted?.needsConfirmation?.({
			replacements: [{ filePath: "relative.txt", oldString: "a", newString: "b" }],
		});
		assert.strictEqual(unrootedConfirmation?.detail, path.resolve("relative.txt"));
	});

	test("delete_file deletes a file and reports missing files", async () => {
		await fsp.writeFile(path.join(tmpDir, "gone.txt"), "bye\n", "utf8");
		assert.strictEqual(await invoke("delete_file", { filePath: "gone.txt" }), "Deleted gone.txt.");
		await assert.rejects(fsp.stat(path.join(tmpDir, "gone.txt")), /ENOENT/);
		await assert.rejects(invoke("delete_file", { filePath: "gone.txt" }), /File not found: gone\.txt/);
	});

	test("delete_file refuses a non-empty folder unless recursive is true", async () => {
		await fsp.mkdir(path.join(tmpDir, "folder"));
		await fsp.writeFile(path.join(tmpDir, "folder", "inner.txt"), "x\n", "utf8");
		await assert.rejects(invoke("delete_file", { filePath: "folder" }), /not empty; pass recursive: true/);
		assert.ok(await fsp.stat(path.join(tmpDir, "folder")));
		assert.strictEqual(await invoke("delete_file", { filePath: "folder", recursive: true }), "Deleted folder folder.");
		await assert.rejects(fsp.stat(path.join(tmpDir, "folder")), /ENOENT/);
	});

	test("delete_file refuses to delete the workspace folder", async () => {
		await assert.rejects(invoke("delete_file", { filePath: tmpDir, recursive: true }), /workspace folder/);
		assert.ok(await fsp.stat(tmpDir));
	});

	test("delete_file needs confirmation for recursive folders and outside paths", async () => {
		const remove = tool("delete_file");
		await fsp.mkdir(path.join(tmpDir, "folder"));
		await fsp.writeFile(path.join(tmpDir, "plain.txt"), "x\n", "utf8");
		assert.strictEqual(remove.needsConfirmation?.({ filePath: "plain.txt", recursive: true }), undefined);
		assert.strictEqual(remove.needsConfirmation?.({ filePath: "folder" }), undefined);
		assert.strictEqual(remove.needsConfirmation?.({ filePath: "missing", recursive: true }), undefined);
		const folder = remove.needsConfirmation?.({ filePath: "folder", recursive: true });
		assert.deepStrictEqual(folder?.kinds?.map(kind => kind.key), ["delete-folder"]);
		const outsideFolder = path.join(tmpDir, "..", path.basename(tmpDir) + "-outside");
		await fsp.mkdir(outsideFolder);
		try {
			const outsideFile = path.join(outsideFolder, "file.txt");
			await fsp.writeFile(outsideFile, "x");
			assert.deepStrictEqual(remove.needsConfirmation?.({ filePath: outsideFile, recursive: true })?.kinds?.map(kind => kind.key), ["write-outside-workspace"]);
			await fsp.unlink(outsideFile);
			const both = remove.needsConfirmation?.({ filePath: outsideFolder, recursive: true });
			assert.strictEqual(both?.title, "Delete a folder outside the workspace");
			assert.deepStrictEqual(both?.kinds?.map(kind => kind.key), ["write-outside-workspace", "delete-folder"]);
		} finally {
			await fsp.rmdir(outsideFolder);
		}
		assert.strictEqual(folder?.title, "Delete a folder");
		assert.strictEqual(folder?.detail, path.resolve(tmpDir, "folder"));
		assert.strictEqual(folder?.reason, "Deletes the folder and everything in it.");
		const outside = path.join(tmpDir, "..", "outside-delete.txt");
		const confirmation = remove.needsConfirmation?.({ filePath: outside });
		assert.deepStrictEqual(confirmation?.kinds?.map(kind => kind.key), ["write-outside-workspace"]);
		assert.strictEqual(confirmation?.title, "Delete outside the workspace");
		assert.strictEqual(confirmation?.detail, path.resolve(outside));
		assert.strictEqual(confirmation?.reason, "The path is outside the open workspace folders.");
	});

	test("grep_search matches a literal string with the bundled ripgrep", async function () {
		if (!findBundledRipgrep()) {
			this.skip();
			return;
		}
		await fsp.writeFile(
			path.join(tmpDir, "sample.ts"),
			"const a = \"a.b(\";\nconst b = \"axb(\";\n",
			"utf8"
		);
		const result = await invoke("grep_search", { query: "a.b(", includePattern: "*.ts" });
		assert.match(result, /sample\.ts:1: const a = "a\.b\("/);
		assert.doesNotMatch(result, /sample\.ts:2:/);
	});

	test("grep_search merges numbered context groups and counts only matches", async function () {
		if (!findBundledRipgrep()) { this.skip(); return; }
		await fsp.writeFile(path.join(tmpDir, "context.txt"), "zero\n  hit one\nafter\nhit two\nend\ngap\nmore\nlast hit\ntail\n", "utf8");
		const result = await invoke("grep_search", { query: "hit", includePattern: "context.txt", contextLines: 1 });
		assert.strictEqual(result, ["context.txt:1- zero", "context.txt:2: hit one", "context.txt:3- after", "context.txt:4: hit two", "context.txt:5- end", "--", "context.txt:7- more", "context.txt:8: last hit", "context.txt:9- tail"].join("\n"));
		const limited = await invoke("grep_search", { query: "hit", includePattern: "context.txt", contextLines: 1, maxResults: 1 });
		assert.match(limited, /context\.txt:1- zero\ncontext\.txt:2: hit one\ncontext\.txt:3- after/);
		assert.doesNotMatch(limited, /context\.txt:4:/);
		assert.match(limited, /stopped at 1 matches/);
		assert.doesNotMatch(await invoke("grep_search", { query: "hit", includePattern: "context.txt" }), /context\.txt:1-/);
		await assert.rejects(invoke("grep_search", { query: "hit", contextLines: -1 }), /contextLines/);
	});

	test("grep_search includes context in the workspace scan fallback", async () => {
		const file = path.join(tmpDir, "scan.txt");
		await fsp.writeFile(file, "before\nmatch\n  after\n", "utf8");
		tools = createCoreTools({ roots: { roots: () => [tmpDir] }, diagnostics: false, ripgrepPath: () => "", findFiles: async () => [vscode.Uri.file(file)] });
		assert.strictEqual(await invoke("grep_search", { query: "match", contextLines: 1 }), "scan.txt:1- before\nscan.txt:2: match\nscan.txt:3-   after");
	});

	test("grep_search supports regular expressions", async function () {
		if (!findBundledRipgrep()) {
			this.skip();
			return;
		}
		await fsp.writeFile(path.join(tmpDir, "regex.ts"), "first\nsixth\nthird\n", "utf8");
		const result = await invoke("grep_search", {
			query: "^s(econ|ix)th$",
			isRegexp: true,
			includePattern: "*.ts",
			caseSensitive: true,
		});
		assert.match(result, /regex\.ts:2: sixth/);
	});

	test("grep_search reports no matches", async function () {
		if (!findBundledRipgrep()) {
			this.skip();
			return;
		}
		await fsp.writeFile(path.join(tmpDir, "nomatch.ts"), "nothing here\n", "utf8");
		assert.strictEqual(
			await invoke("grep_search", { query: "definitely-absent", includePattern: "*.ts" }),
			"No matches."
		);
	});

	test("grep_search applies a slash includePattern relative to the workspace root", async function () {
		if (!findBundledRipgrep()) {
			this.skip();
			return;
		}
		await fsp.mkdir(path.join(tmpDir, "sub", "dir"), { recursive: true });
		await fsp.mkdir(path.join(tmpDir, "other"), { recursive: true });
		await fsp.writeFile(path.join(tmpDir, "sub", "dir", "a.ts"), "const globMarker = 1;\n", "utf8");
		await fsp.writeFile(path.join(tmpDir, "other", "a.ts"), "const globMarker = 2;\n", "utf8");
		const result = await invoke("grep_search", { query: "globMarker", includePattern: "sub/dir/*.ts" });
		assert.match(result, /sub\/dir\/a\.ts:1: const globMarker = 1;/);
		assert.doesNotMatch(result, /other\/a\.ts/);
	});

	test("grep_search turns an absolute includePattern folder into a root-relative glob", async function () {
		if (!findBundledRipgrep()) {
			this.skip();
			return;
		}
		await fsp.mkdir(path.join(tmpDir, "abs", "nested"), { recursive: true });
		await fsp.writeFile(path.join(tmpDir, "abs", "nested", "one.ts"), "const absoluteMarker = 1;\n", "utf8");
		await fsp.writeFile(path.join(tmpDir, "absolute.ts"), "const absoluteMarker = 2;\n", "utf8");
		const result = await invoke("grep_search", { query: "absoluteMarker", includePattern: path.join(tmpDir, "abs") });
		assert.match(result, /abs\/nested\/one\.ts:1: const absoluteMarker = 1;/);
		assert.doesNotMatch(result, /absolute\.ts/);
		await assert.rejects(
			invoke("grep_search", { query: "absoluteMarker", includePattern: path.join(tmpDir, "..") }),
			/must be inside the workspace/
		);
	});

	test("grep_search strips a leading ./ from includePattern", async function () {
		if (!findBundledRipgrep()) {
			this.skip();
			return;
		}
		await fsp.mkdir(path.join(tmpDir, "sub", "deep"), { recursive: true });
		await fsp.mkdir(path.join(tmpDir, "other"), { recursive: true });
		await fsp.writeFile(path.join(tmpDir, "sub", "a.ts"), "const dotMarker = 1;\n", "utf8");
		await fsp.writeFile(path.join(tmpDir, "sub", "deep", "b.ts"), "const dotMarker = 2;\n", "utf8");
		await fsp.writeFile(path.join(tmpDir, "other", "a.ts"), "const dotMarker = 3;\n", "utf8");
		const result = await invoke("grep_search", { query: "dotMarker", includePattern: "./sub/**" });
		assert.match(result, /sub\/a\.ts:1: const dotMarker = 1;/);
		assert.match(result, /sub\/deep\/b\.ts:1: const dotMarker = 2;/);
		assert.doesNotMatch(result, /other\/a\.ts/);
	});

	test("get_errors returns a string without throwing", async () => {
		const file = path.join(tmpDir, "clean.ts");
		await fsp.writeFile(file, "export const value = 1;\n", "utf8");
		assert.strictEqual(await invoke("get_errors", { filePaths: [file] }), "No errors or warnings.");
		assert.strictEqual(typeof await invoke("get_errors", {}), "string");
	});
});
