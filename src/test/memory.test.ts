import * as assert from "node:assert";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
	buildMemoryQuery,
	injectAppendOnlySharedMemoryContext,
	injectSharedMemoryContext,
} from "../memory/prompt";
import { clipMemoryContent, createMemoryTools, MEMORY_TOOL_NAMES } from "../memory/tools";
import { filterEntriesVisibleInWorkspace } from "../memory/scope";
import { MAX_TITLE_CHARS } from "../memory/memory-entry";
import { SharedMemoryService } from "../memory/shared-memory-service";
import type { OpenAIChatMessage } from "../types";

suite("Shared memory", () => {

	test("filterEntriesVisibleInWorkspace keeps global and only the current workspace", () => {
		const base = { id: "g", title: "t", content: "", tags: [], pinned: false, scope: "global", kind: "preference", createdAt: "", updatedAt: "" };
		const entries = [
			base,
			{ ...base, id: "a", scope: "workspace", scopeId: "file:///a" },
			{ ...base, id: "b", scope: "workspace", scopeId: "file:///b" },
			{ ...base, id: "m", scope: "model", scopeId: "qwen-local" },
		] as never[];
		const typed = entries as Parameters<typeof filterEntriesVisibleInWorkspace>[0];

		assert.deepStrictEqual(filterEntriesVisibleInWorkspace(typed, "file:///a").map(entry => entry.id), ["g", "a"]);
		assert.deepStrictEqual(filterEntriesVisibleInWorkspace(typed, "file:///b").map(entry => entry.id), ["g", "b"]);
		assert.deepStrictEqual(filterEntriesVisibleInWorkspace(typed, undefined).map(entry => entry.id), ["g"]);
	});
	let tempDirectory = "";
	let memory: SharedMemoryService;

	setup(async () => {
		tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "llamacpp-memory-test-"));
		memory = new SharedMemoryService(tempDirectory);
		await memory.initialize();
	});

	teardown(async () => {
		await fs.rm(tempDirectory, { recursive: true, force: true });
	});

	test("creates, updates, searches, and deletes durable entries", async () => {
		const created = await memory.upsert({
			title: "Preferred local model",
			content: "Use Qwen for local coding tasks.",
			tags: ["Qwen", "Local"],
		});

		assert.ok(created.id.length > 0);
		assert.strictEqual(memory.count, 1);
		assert.strictEqual(memory.search("qwen coding")[0].id, created.id);

		const updated = await memory.upsert({
			id: created.id,
			title: "Preferred local model",
			content: "Use Qwen with a 131072 token context for local coding tasks.",
			pinned: true,
		});

		assert.strictEqual(updated.id, created.id);
		assert.strictEqual(memory.search("unrelated query").length, 0);
		assert.strictEqual(await memory.remove(created.id), true);
		assert.strictEqual(memory.count, 0);
	});

	test("persists entries across service instances", async () => {
		const created = await memory.upsert({
			title: "Build command",
			content: "Package the extension as a VSIX after compiling.",
		});
		const reloaded = new SharedMemoryService(tempDirectory);
		await reloaded.initialize();

		assert.strictEqual(reloaded.list().length, 1);
		assert.strictEqual(reloaded.list()[0].id, created.id);
		assert.strictEqual(reloaded.list()[0].scope, "global");
		assert.strictEqual(reloaded.list()[0].kind, "other");
	});

	test("migrates version-one entries to global other memory", async () => {
		await fs.writeFile(memory.filePath, JSON.stringify({
			version: 1,
			entries: [{
				id: "legacy",
				title: "Legacy preference",
				content: "Use the existing build command.",
				tags: [],
				pinned: false,
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			}],
		}), "utf8");
		await memory.reload();

		assert.strictEqual(memory.list()[0].scope, "global");
		assert.strictEqual(memory.list()[0].kind, "other");
	});

	test("windows that write at the same time keep each other's entries", async () => {
		const windows = [memory, new SharedMemoryService(tempDirectory), new SharedMemoryService(tempDirectory)];
		await Promise.all(windows.map(window => window.initialize()));
		await Promise.all(windows.flatMap((window, index) => Array.from({ length: 6 }, (_item, number) =>
			window.upsert({ title: `Window ${index} fact ${number}`, content: `Value ${index}-${number}` }))));

		const fresh = new SharedMemoryService(tempDirectory);
		await fresh.initialize();
		assert.strictEqual(fresh.count, 18);
		const names = await fs.readdir(path.dirname(memory.filePath));
		assert.deepStrictEqual(names.filter(name => name.endsWith(".tmp") || name.endsWith(".lock")), []);
	});

	test("a window with an old copy neither rolls back an update nor brings a deleted entry back", async () => {
		const updated = await memory.upsert({ title: "Port", content: "8080" });
		const deleted = await memory.upsert({ title: "Obsolete", content: "Remove me" });
		const other = new SharedMemoryService(tempDirectory);
		await other.initialize();
		await other.upsert({ id: updated.id, title: "Port", content: "9090" });
		await other.remove(deleted.id);

		// `memory` has not looked at the file since.
		assert.strictEqual(memory.get(updated.id)?.content, "8080");
		await memory.upsert({ title: "New fact", content: "From the first window" });
		assert.strictEqual(memory.get(updated.id)?.content, "9090");
		assert.strictEqual(memory.get(deleted.id), undefined);
		await other.refresh();
		assert.deepStrictEqual(other.list().map(entry => entry.title).sort(), ["New fact", "Port"]);
	});

	test("entries dropped by a window with SubHarness 2.3.14 or older come back", async () => {
		const first = await memory.upsert({ title: "First", content: "Known to the old window", keywords: ["первый"] });
		const oldCopy = [{ ...first, keywords: undefined }];
		const second = await memory.upsert({ title: "Second", content: "Written after the old window started" });
		// The old version writes its whole copy, without a revision.
		await fs.writeFile(memory.filePath, JSON.stringify({ version: 2, entries: [
			...oldCopy, { ...first, id: "old-window", title: "Third", keywords: undefined },
		] }), "utf8");
		await memory.refresh();

		const fresh = new SharedMemoryService(tempDirectory);
		await fresh.initialize();
		assert.deepStrictEqual(fresh.list().map(entry => entry.id).sort(), [first.id, second.id, "old-window"].sort());
		assert.deepStrictEqual(fresh.get(first.id)?.keywords, ["первый"]);
	});

	test("a window that read a file of 2.3.14 keeps its entries when an old window drops them", async () => {
		const entry = await memory.upsert({ title: "First", content: "In every copy" });
		const write = (entries: unknown[]) => fs.writeFile(memory.filePath, JSON.stringify({ version: 2, entries }), "utf8");
		await write([entry, { ...entry, id: "second", title: "Second" }]);
		const reader = new SharedMemoryService(tempDirectory);
		await reader.initialize();
		await write([entry]);
		await reader.refresh();
		assert.deepStrictEqual(reader.list().map(item => item.id).sort(), [entry.id, "second"].sort());
		assert.strictEqual(JSON.parse(await fs.readFile(memory.filePath, "utf8")).entries.length, 2);
	});

	test("a window that lost its lock while it was held up writes nothing", async () => {
		await memory.upsert({ title: "Kept", content: "Written before" });
		const before = await fs.readFile(memory.filePath, "utf8");
		const lock = path.join(path.dirname(memory.filePath), "shared-memory.lock");
		const file = (memory as unknown as { file: { read(): Promise<unknown> } }).file;
		const read = file.read.bind(file);
		file.read = async () => {
			await fs.writeFile(lock, JSON.stringify({ id: "another window", pid: 1, at: Date.now() }));
			return read();
		};
		await assert.rejects(memory.upsert({ title: "Late", content: "Too late" }), /busy in another VS Code window/);
		assert.strictEqual(await fs.readFile(memory.filePath, "utf8"), before);
		assert.match(await fs.readFile(lock, "utf8"), /another window/, "the other window's lock stays");
		file.read = read;
		await fs.rm(lock);
		await memory.upsert({ title: "Late", content: "Now it fits" });
		assert.strictEqual(memory.count, 2);
	});

	test("a damaged file is kept aside and memory goes on from the newest backup", async () => {
		await memory.upsert({ title: "Kept", content: "In the backup" });
		await memory.backup("test");
		await fs.writeFile(memory.filePath, "{ \"entries\": [", "utf8");

		const fresh = new SharedMemoryService(tempDirectory);
		await fresh.initialize();
		assert.deepStrictEqual(fresh.list().map(entry => entry.title), ["Kept"]);
		assert.match(fresh.loadIssue ?? "", /damaged.*invalid-\d+.*1 entries from the backup/);
		const names = await fs.readdir(path.dirname(memory.filePath));
		assert.ok(names.some(name => name.includes(".invalid-")));
		assert.strictEqual(JSON.parse(await fs.readFile(memory.filePath, "utf8")).entries.length, 1);
	});

	test("a file that cannot be read is never replaced", async () => {
		await fs.mkdir(memory.filePath, { recursive: true });
		const fresh = new SharedMemoryService(tempDirectory);
		await fresh.initialize();
		assert.match(fresh.loadIssue ?? "", /could not be read/);
		await assert.rejects(fresh.upsert({ title: "x", content: "y" }), /nothing was changed/);
		await fs.rm(memory.filePath, { recursive: true });
		assert.strictEqual((await fresh.upsert({ title: "x", content: "y" })).title, "x", "a failed write must not block the next one");
	});

	test("entries deleted or changed since a backup can be restored", async () => {
		const deleted = await memory.upsert({ title: "Deleted", content: "Bring me back" });
		const changed = await memory.upsert({ title: "Changed", content: "Old text" });
		await memory.upsert({ title: "Same", content: "Unchanged" });
		await memory.backup("test");
		await memory.upsert({ id: changed.id, title: "Changed", content: "New text" });
		await memory.remove(deleted.id);

		const candidates = await memory.restorable();
		assert.deepStrictEqual(candidates.map(candidate => [candidate.entry.title, candidate.entry.content, candidate.replaces?.content]).sort(), [
			["Changed", "Old text", "New text"],
			["Deleted", "Bring me back", undefined],
		]);
		await memory.restore(candidates.filter(candidate => !candidate.replaces).map(candidate => candidate.entry));
		assert.strictEqual(memory.get(deleted.id)?.content, "Bring me back");
		assert.strictEqual(memory.get(changed.id)?.content, "New text");

		await memory.clear();
		assert.strictEqual(memory.count, 0);
		assert.strictEqual((await memory.restorable()).filter(candidate => !candidate.replaces).length >= 3, true, "clearing keeps a backup");
	});

	test("starting a window does not rewrite the file", async () => {
		await memory.upsert({ title: "Fact", content: "Value" });
		const before = await fs.stat(memory.filePath);
		await new SharedMemoryService(tempDirectory).initialize();
		assert.strictEqual((await fs.stat(memory.filePath)).mtimeMs, before.mtimeMs);
	});

	test("keywords connect a Russian request with an English entry and stay out of the prompt", async () => {
		const entry = await memory.upsert({
			title: "Package and install the VSIX",
			content: "Run npm run package, then code --install-extension.",
			keywords: ["Сборка расширения", "установка", "релиз"],
		});
		await memory.upsert({ title: "Coffee", content: "Black, no sugar.", keywords: ["кофе"] });

		assert.deepStrictEqual(memory.search("собери и установи расширение").map(item => item.id), [entry.id]);
		const context = await memory.buildPromptContext("как установить сборку?", 1024);
		assert.deepStrictEqual(context?.entryIds, [entry.id]);
		assert.ok(!context?.text.includes("релиз"));
		const updated = await memory.upsert({ id: entry.id, title: entry.title, content: "Changed." });
		assert.deepStrictEqual(updated.keywords, entry.keywords, "an update without keywords keeps them");
	});

	test("filters workspace, model, and expired memory during injection", async () => {
		await memory.upsert({ title: "Global", content: "Qwen global rule", scope: "global" });
		await memory.upsert({ title: "Workspace A", content: "Qwen workspace alpha", scope: "workspace", scopeId: "file:///a" });
		await memory.upsert({ title: "Workspace B", content: "Qwen workspace beta", scope: "workspace", scopeId: "file:///b" });
		await memory.upsert({ title: "Model", content: "Qwen model rule", scope: "model", scopeId: "qwen-local" });
		await memory.upsert({
			title: "Expired",
			content: "Qwen stale external fact",
			kind: "externalFact",
			sourceUrl: "https://example.com/fact",
			verifiedAt: "2025-01-01T00:00:00.000Z",
			expiresAt: "2025-02-01T00:00:00.000Z",
		});

		const context = await memory.buildPromptContext("qwen", 1024, {
			workspaceId: "file:///a",
			modelId: "qwen-local",
		});
		assert.ok(context?.text.includes("Qwen global rule"));
		assert.ok(context?.text.includes("Qwen workspace alpha"));
		assert.ok(!context?.text.includes("Qwen workspace beta"));
		assert.ok(context?.text.includes("Qwen model rule"));
		assert.ok(!context?.text.includes("Qwen stale external fact"));
		assert.strictEqual(context?.expiredEntryCount, 1);
		assert.deepStrictEqual(context?.scopeCounts, { global: 1, workspace: 1, model: 1 });

		const modelOnly = memory.search("qwen", 1, {
			workspaceId: "file:///a",
			modelId: "qwen-local",
			scope: "model",
		});
		assert.strictEqual(modelOnly.length, 1);
		assert.strictEqual(modelOnly[0].scope, "model");
	});

	test("does not delete memory outside the explicitly selected scope", async () => {
		const global = await memory.upsert({ title: "Global", content: "Shared everywhere", scope: "global" });
		const workspace = await memory.upsert({
			title: "Workspace A",
			content: "Only project A",
			scope: "workspace",
			scopeId: "file:///a",
		});

		assert.strictEqual(await memory.remove(workspace.id, {
			scope: "workspace",
			workspaceId: "file:///b",
		}), false, "another workspace must not be able to delete the entry by id");
		assert.strictEqual(await memory.remove(global.id, {
			scope: "workspace",
			workspaceId: "file:///a",
		}), false, "the requested scope must match the stored scope");
		assert.strictEqual(await memory.remove(workspace.id, {
			scope: "workspace",
			workspaceId: "file:///a",
		}), true);
		assert.strictEqual(await memory.remove(global.id, { scope: "global" }), true);
	});

	test("publishes only explicit global and current-project tool scopes", async () => {
		const tools = createMemoryTools(memory);
		const tool = (name: string) => {
			const found = tools.find(candidate => candidate.name === name);
			assert.ok(found, `missing ${name}`);
			return found;
		};
		const schema = (name: string) => tool(name).inputSchema as {
			properties: Record<string, { enum?: string[] }>;
			required?: string[];
		};

		for (const name of ["llamacpp_store_memory", "llamacpp_search_memory", "llamacpp_delete_memory"]) {
			assert.deepStrictEqual(schema(name).properties.scope.enum, ["global", "workspace"]);
		}
		assert.ok(schema("llamacpp_store_memory").required?.includes("scope"));
		assert.ok(schema("llamacpp_delete_memory").required?.includes("scope"));
		assert.ok(!("scopeId" in schema("llamacpp_store_memory").properties));
	});

	test("uses fuzzy retrieval without letting pinned unrelated entries leak in", async () => {
		await memory.upsert({ title: "TypeScript build", content: "Compile with strict TypeScript checks." });
		await memory.upsert({ title: "Unrelated", content: "Coffee preference", pinned: true });

		const results = memory.search("typescrpt compilation");
		assert.strictEqual(results[0]?.title, "TypeScript build");
		assert.ok(!results.some(entry => entry.title === "Unrelated"));
	});

	test("requires provenance for external facts", async () => {
		await assert.rejects(
			memory.upsert({ title: "API limit", content: "The API has a changing limit.", kind: "externalFact" }),
			/sourceUrl and verifiedAt/
		);
		const entry = await memory.upsert({
			title: "API limit",
			content: "The API has a changing limit.",
			kind: "externalFact",
			sourceUrl: "https://example.com/docs",
			verifiedAt: "2026-07-17T00:00:00.000Z",
		});
		assert.strictEqual(entry.kind, "externalFact");
		assert.strictEqual(entry.sourceUrl, "https://example.com/docs");
	});

	test("rejects new entries above the 4096-char content limit", async () => {
		await assert.rejects(
			memory.upsert({ title: "Too long", content: "x".repeat(4097) }),
			/too long.*4096/
		);
		// Oversized updates of existing entries are blocked the same way.
		const compact = await memory.upsert({ title: "Compact", content: "Short rule." });
		await assert.rejects(
			memory.upsert({ id: compact.id, title: "Compact", content: "y".repeat(5000) }),
			/too long/
		);
		// Existing longer entries stay readable and are reported by health.
		const legacy = await memory.healthReport();
		assert.strictEqual(legacy.total, 1);
	});

	test("warns about similar entries and always injects pinned rules", async () => {
		const first = await memory.upsert({
			title: "Build command",
			content: "Package the extension as a VSIX after compiling with npm run compile.",
		});
		await memory.upsert({
			title: "Build command",
			content: "Package extension as VSIX after npm run compile.",
		});
		const similar = memory.similarEntries({
			title: "Build command",
			content: "Package the extension as a VSIX after compiling.",
		});
		assert.ok(
			similar.some(candidate => candidate.id === first.id),
			"expected the duplicated entry to be flagged"
		);

		await memory.upsert({ title: "Coffee", content: "Coffee preference", pinned: true });
		const context = await memory.buildPromptContext("typescrpt compilation", 1024);
		assert.ok(
			context?.text.includes("Coffee preference"),
			"pinned rules must be injected even when the query does not match them"
		);
	});

	test("the chat's memory tools store, search and delete without VS Code's tool registry", async () => {
		const tools = new Map(createMemoryTools(memory).map(tool => [tool.name, tool]));
		assert.deepStrictEqual([...tools.keys()], [MEMORY_TOOL_NAMES.store, MEMORY_TOOL_NAMES.search, MEMORY_TOOL_NAMES.delete]);
		for (const tool of tools.values()) {
			assert.strictEqual(tool.group, "bridge");
			assert.strictEqual(tool.readOnly, true);
			assert.strictEqual((tool.inputSchema as { type?: string }).type, "object");
		}
		assert.deepStrictEqual((tools.get(MEMORY_TOOL_NAMES.store)!.inputSchema as { required?: string[] }).required, ["title", "content", "scope"]);
		const token = new vscode.CancellationTokenSource().token;
		const stored = String(await tools.get(MEMORY_TOOL_NAMES.store)!.invoke({ title: "Build command", content: "npm run compile", scope: "global" }, token));
		assert.match(stored, /^Saved global\/\w+ memory /);
		const id = memory.search("build")[0].id;
		assert.match(String(await tools.get(MEMORY_TOOL_NAMES.search)!.invoke({ query: "build", scope: "global" }, token)), new RegExp(`\\[${id}\\] Build command`));
		assert.strictEqual(String(await tools.get(MEMORY_TOOL_NAMES.delete)!.invoke({ id, scope: "global" }, token)), `Deleted global memory ${id}.`);
		assert.strictEqual(memory.count, 0);
		await assert.rejects(tools.get(MEMORY_TOOL_NAMES.store)!.invoke({ title: "x", content: "y", scope: "model" }, token), /global" or "workspace/);
	});

	test("delete_memory removes a list of ids with one change and reports the missing ones", async () => {
		const first = await memory.upsert({ title: "First global", content: "Alpha", scope: "global" });
		const second = await memory.upsert({ title: "Second global", content: "Beta", scope: "global" });
		const kept = await memory.upsert({ title: "Kept global", content: "Gamma", scope: "global" });
		const other = await memory.upsert({ title: "Other project", content: "Delta", scope: "workspace", scopeId: "file:///other" });
		const deleteTool = createMemoryTools(memory).find(tool => tool.name === MEMORY_TOOL_NAMES.delete)!;
		const token = new vscode.CancellationTokenSource().token;
		let changes = 0;
		const listener = memory.onDidChange(() => { changes += 1; });

		const result = String(await deleteTool.invoke({
			ids: [` ${first.id} `, second.id, first.id, other.id, "unknown-id"],
			scope: "global",
		}, token));
		listener.dispose();

		assert.strictEqual(result, [
			"Deleted 2 of 4 global memory entries:",
			`- ${first.id} First global`,
			`- ${second.id} Second global`,
			`Not found in this scope: ${other.id}, unknown-id. They may be in the other scope or already deleted.`,
		].join("\n"));
		assert.strictEqual(changes, 1, "the whole list is one write and one change event");
		assert.strictEqual(memory.get(first.id), undefined);
		assert.strictEqual(memory.get(second.id), undefined);
		assert.strictEqual(memory.get(kept.id)?.title, "Kept global");
		assert.strictEqual(memory.get(other.id)?.title, "Other project");

		const empty = String(await deleteTool.invoke({ ids: ["missing-a", "missing-b"], scope: "global" }, token));
		assert.strictEqual(empty, [
			"Deleted 0 of 2 global memory entries:",
			"Not found in this scope: missing-a, missing-b. They may be in the other scope or already deleted.",
		].join("\n"));
		assert.strictEqual(changes, 1, "nothing matched, so nothing was written");
	});

	test("delete_memory requires exactly one id or a list of 1 to 100 ids", async () => {
		const entry = await memory.upsert({ title: "Kept", content: "Still here", scope: "global" });
		const deleteTool = createMemoryTools(memory).find(tool => tool.name === MEMORY_TOOL_NAMES.delete)!;
		const token = new vscode.CancellationTokenSource().token;
		const schema = deleteTool.inputSchema as { required?: string[]; properties: Record<string, unknown> };
		assert.deepStrictEqual(schema.required, ["scope"]);
		assert.ok("ids" in schema.properties);

		await assert.rejects(deleteTool.invoke({ scope: "global" }, token), /exactly one of "id" and "ids"/);
		await assert.rejects(deleteTool.invoke({ id: entry.id, ids: [entry.id], scope: "global" }, token), /exactly one of "id" and "ids"/);
		await assert.rejects(deleteTool.invoke({ ids: [], scope: "global" }, token), /at least one id/);
		await assert.rejects(deleteTool.invoke({ ids: Array.from({ length: 101 }, (_, index) => `id-${index}`), scope: "global" }, token), /100/);
		await assert.rejects(deleteTool.invoke({ ids: "not-a-list", scope: "global" }, token), /array/);
		await assert.rejects(deleteTool.invoke({ ids: [entry.id, 42], scope: "global" }, token), /non-empty string/);
		await assert.rejects(deleteTool.invoke({ ids: [entry.id, "  "], scope: "global" }, token), /non-empty string/);
		assert.strictEqual(memory.get(entry.id)?.title, "Kept");
	});

	test("delete_memory keeps the single id result text", async () => {
		const entry = await memory.upsert({ title: "Single", content: "One id", scope: "global" });
		const deleteTool = createMemoryTools(memory).find(tool => tool.name === MEMORY_TOOL_NAMES.delete)!;
		const token = new vscode.CancellationTokenSource().token;

		assert.strictEqual(String(await deleteTool.invoke({ id: entry.id, scope: "global" }, token)), `Deleted global memory ${entry.id}.`);
		assert.strictEqual(
			String(await deleteTool.invoke({ id: entry.id, scope: "global" }, token)),
			`No global memory ${entry.id} is visible in the selected scope.`
		);
	});

	test("store_memory warns when the title was cut to the limit", async () => {
		const store = createMemoryTools(memory).find(tool => tool.name === MEMORY_TOOL_NAMES.store)!;
		const token = new vscode.CancellationTokenSource().token;

		const stored = String(await store.invoke({ title: "x".repeat(200), content: "Long title fact", scope: "global" }, token));
		const saved = memory.list().find(entry => entry.content === "Long title fact")!;
		assert.strictEqual(saved.title.length, MAX_TITLE_CHARS);
		assert.ok(stored.includes(
			`Warning: the title is longer than ${MAX_TITLE_CHARS} characters and was cut to: "${saved.title}". ` +
			`Save the entry again by id ${saved.id} with a shorter title if the end matters.`
		), stored);

		const exact = String(await store.invoke({ title: "y".repeat(MAX_TITLE_CHARS), content: "Exact title fact", scope: "global" }, token));
		assert.ok(!exact.includes("Warning: the title is longer"), exact);
	});

	test("clipMemoryContent keeps the head and tail of long entries", () => {
		const content = "a".repeat(2000);
		const clipped = clipMemoryContent(content);
		assert.ok(clipped.length < 1000);
		assert.match(clipped, /chars omitted/);
		assert.ok(clipped.startsWith("a".repeat(600)));
		assert.ok(clipped.endsWith("a".repeat(300)));
		assert.strictEqual(clipMemoryContent("short"), "short");
	});

	test("search declares full and returns complete entries when it is true", async () => {
		const long = `${"segment ".repeat(200)}END-OF-ENTRY`;
		await memory.upsert({ title: "Long entry", content: long });
		const tools = new Map(createMemoryTools(memory).map(tool => [tool.name, tool]));
		const search = tools.get(MEMORY_TOOL_NAMES.search)!;
		assert.deepStrictEqual(
			Object.keys((search.inputSchema as { properties: Record<string, unknown> }).properties),
			["query", "limit", "includeExpired", "scope", "full", "review", "offset"]
		);
		const token = new vscode.CancellationTokenSource().token;
		assert.match(String(await search.invoke({ query: "Long entry" }, token)), /chars omitted/);
		assert.ok(String(await search.invoke({ query: "Long entry", full: true }, token)).includes(long));
	});

	test("search with review: true reports what overlaps and pages through every entry", async () => {
		const first = await memory.upsert({ title: "Terminal hangs after a long command", content: "The PowerShell terminal waits for a prompt; kill it and rerun." });
		const second = await memory.upsert({ title: "Long command leaves the terminal hanging", content: "PowerShell shows no prompt: kill the terminal, then rerun the command." });
		await memory.upsert({ title: "Expired fact", content: "Old", expiresAt: "2025-01-01T00:00:00.000Z" });
		await memory.upsert({ title: "Elsewhere", content: "Hidden", scope: "workspace", scopeId: "file:///other" });
		for (let index = 0; index < 8; index += 1) {
			await memory.upsert({ title: `Topic${index}`, content: `subject${index} `.repeat(260) });
		}
		const search = createMemoryTools(memory).find(tool => tool.name === MEMORY_TOOL_NAMES.search)!;
		const token = new vscode.CancellationTokenSource().token;
		const pages: string[] = [];
		for (let offset: number | undefined = 0; offset !== undefined && pages.length < 10;) {
			// The smallest provider limit keeps the pages near the default size.
			const page = String(await search.invoke({ review: true, offset }, token, { resultChars: 12_000 }));
			pages.push(page);
			const next = /offset: (\d+)\./.exec(page);
			offset = next ? Number(next[1]) : undefined;
		}
		assert.ok(pages.length > 1 && pages.length < 10);
		assert.ok(pages.every(page => page.length < 16_000));
		const pair = pages[0].split("\n").find(line => line.includes(first.id) && line.includes(second.id));
		assert.ok(pair, "the two terminal entries are reported as related");
		assert.match(pages[0], /Expired:\n- \[[^\]]+\] Expired fact/);
		assert.match(pages[0], /11 entries have no search keywords/);
		const text = pages.join("\n");
		assert.ok(!text.includes("Elsewhere"));
		for (let index = 0; index < 8; index += 1) {
			assert.strictEqual(text.split(`Topic${index} (global/other; created`).length, 2, `entry ${index} appears once`);
		}
	});

	test("review pages grow with the provider's result size and keep every entry once", async () => {
		for (let index = 0; index < 10; index += 1) {
			await memory.upsert({ title: `Review topic ${index}`, content: `detail${index} `.repeat(260) });
		}
		const entries = memory.list();
		const search = createMemoryTools(memory).find(tool => tool.name === MEMORY_TOOL_NAMES.search)!;
		const token = new vscode.CancellationTokenSource().token;
		const readPages = async (resultChars: number | undefined): Promise<string[]> => {
			const pages: string[] = [];
			const context = resultChars === undefined ? undefined : { resultChars };
			for (let offset: number | undefined = 0; offset !== undefined && pages.length < 20;) {
				const page = String(await search.invoke({ review: true, offset }, token, context));
				pages.push(page);
				const next = /offset: (\d+)\./.exec(page);
				offset = next ? Number(next[1]) : undefined;
			}
			return pages;
		};

		const smallPages = await readPages(12_000);
		const largePages = await readPages(100_000);
		assert.ok(smallPages.length > largePages.length, `${smallPages.length} pages vs ${largePages.length}`);
		assert.ok(largePages.length >= 1);
		assert.ok(smallPages.every(page => page.length <= 11_400), "the smallest provider limit stays respected");
		assert.ok(largePages.every(page => page.length <= 40_000), "a bigger provider page stays under the tool's cap");
		for (const pages of [smallPages, largePages]) {
			const text = pages.join("\n");
			for (const entry of entries) {
				assert.strictEqual(
					text.split(`[${entry.id}] ${entry.title} (global/other; created`).length,
					2,
					`${entry.id} appears exactly once over all pages`
				);
			}
		}
	});

	test("health report lists duplicates and the longest entries", async () => {
		await memory.upsert({ title: "API limit", content: "API rate limit is 60 requests per minute." });
		await memory.upsert({ title: "API limit", content: "API rate limit is 60 requests per minute (verified)." });
		await memory.upsert({ title: "Long", content: "z".repeat(3000) });

		const report = memory.healthReport();
		assert.strictEqual(report.total, 3);
		assert.strictEqual(report.longest[0]?.title, "Long");
		assert.ok(report.longest[0]!.chars >= 3000);
		assert.ok(report.duplicates.length >= 1, "expected the near-identical limit entries to be flagged");
		assert.strictEqual(report.totalTokens, Math.ceil(report.totalChars / 4));
	});

	test("keeps injected memory inside its configured budget", async () => {
		await memory.upsert({
			title: "Large entry",
			content: "context ".repeat(500),
			pinned: true,
		});
		const context = await memory.buildPromptContext("context", 128);

		assert.ok(context);
		assert.ok(context!.estimatedTokens <= 128);
		assert.ok(context!.text.length <= 512);
		assert.ok(
			(context!.entries ?? []).reduce((sum, entry) => sum + entry.text.length, 0) <= 512,
			"per-entry delta payload must honor the same prompt budget"
		);
	});

	test("a request gets the few entries about its subject, long ones cut, and none for small talk", async () => {
		const subjects = ["billing", "parser", "calendar", "printer", "garden", "weather", "music", "camera", "bicycle", "kitchen", "library", "harbor"];
		for (const subject of subjects) {
			await memory.upsert({ title: `The ${subject} setup`, content: `How the ${subject} works here, checked in the last release.` });
		}
		const long = await memory.upsert({
			title: "Release steps",
			content: `START ${"detail ".repeat(500)} END`,
			keywords: ["релиз", "выпустить версию", "коммит"],
		});

		for (const request of ["делай релиз", "сделай комит", "what are the release steps?"]) {
			const context = await memory.buildPromptContext(request, 1_500);
			assert.deepStrictEqual(context?.entryIds, [long.id], request);
			assert.match(context!.text, /START [^]*chars omitted; llamacpp_search_memory with full: true[^]* END$/);
			assert.ok(context!.text.length < 2_600);
		}
		assert.deepStrictEqual((await memory.buildPromptContext("the camera takes dark pictures", 1_500))?.entryIds.length, 1);
		for (const request of ["да, продолжай", "ok", "спасибо, теперь дальше"]) {
			assert.strictEqual(await memory.buildPromptContext(request, 1_500), undefined, request);
		}
	});

	test("injects shared memory near the latest user turn to preserve the cached prefix", () => {
		const messages: OpenAIChatMessage[] = [
			{ role: "system", content: "Base instructions" },
			{ role: "user", content: "Earlier request" },
			{ role: "assistant", content: "Earlier answer" },
			{ role: "user", content: "Work on the local provider" },
		];
		const injected = injectSharedMemoryContext(messages, "- Preferred model: Qwen");

		assert.strictEqual(injected.length, 5);
		assert.deepStrictEqual(injected.slice(0, 3), messages.slice(0, 3));
		assert.strictEqual(injected[3].role, "user");
		assert.match(String(injected[3].content), /Preferred model: Qwen/);
		assert.strictEqual(injected[3].ephemeral, true);
		assert.strictEqual(injected[4].content, "Work on the local provider");
		assert.strictEqual(messages[0].content, "Base instructions");
	});

	test("keeps identical memory checkpoints in place and appends only updated revisions", () => {
		const firstContext = {
			text: "current memory\n\n- [entry-1] Build command\nnpm test",
			entryCount: 1,
			entryIds: ["entry-1"],
			entries: [{ id: "entry-1", text: "- [entry-1] Build command\nnpm test" }],
			estimatedTokens: 10,
			expiredEntryCount: 0,
		};
		const first = injectAppendOnlySharedMemoryContext([
			{ role: "system", content: "system" },
			{ role: "user", content: "first task" },
		], firstContext);
		const second = injectAppendOnlySharedMemoryContext([
			...first,
			{ role: "assistant", content: "first answer" },
			{ role: "user", content: "second task" },
		], firstContext);
		const overlaysAfterSameMemory = second.filter(message => message.providerOverlay === "shared-memory");

		assert.strictEqual(overlaysAfterSameMemory.length, 1);
		assert.strictEqual(second.indexOf(overlaysAfterSameMemory[0]), first.indexOf(
			first.find(message => message.providerOverlay === "shared-memory")!
		));

		const updated = injectAppendOnlySharedMemoryContext(second, {
			...firstContext,
			text: "updated memory\n\n- [entry-1] Build command\nnpm test -- --grep memory",
			entries: [{ id: "entry-1", text: "- [entry-1] Build command\nnpm test -- --grep memory" }],
		});
		const overlaysAfterUpdate = updated.filter(message => message.providerOverlay === "shared-memory");
		assert.strictEqual(overlaysAfterUpdate.length, 2);
		assert.strictEqual(overlaysAfterUpdate[0].content, overlaysAfterSameMemory[0].content);
		assert.match(String(overlaysAfterUpdate[1].content), /Append-only shared memory update/);
		assert.match(String(overlaysAfterUpdate[1].content), /npm test -- --grep memory/);
	});

	test("builds retrieval query from recent user messages only", () => {
		const messages: OpenAIChatMessage[] = [
			{ role: "assistant", content: "ignore assistant text" },
			{ role: "user", content: "first user topic" },
			{ role: "user", content: "latest Qwen topic" },
		];

		const query = buildMemoryQuery(messages);
		assert.match(query, /first user topic/);
		assert.match(query, /latest Qwen topic/);
		assert.doesNotMatch(query, /ignore assistant text/);
	});
});
