import * as assert from "node:assert";
import * as vscode from "vscode";
import { pluginAgentTools } from "../chat/plugins";
import { ChatPromptSource } from "../chat/prompt/instructions";
import { createChatToolSource, DENIED_TOOL_RESULT, type ChatToolHooks } from "../chat/tool-executor";
import { ChatToolCatalog } from "../chat/tools/catalog";
import type { ChatTool } from "../chat/tools/types";
import type { HookedToolOutcome } from "../plugins/manager";

suite("Plugins in the chat's tool layer", () => {
	const TOKEN = new vscode.CancellationTokenSource().token;
	const ran: unknown[] = [];
	const shell: ChatTool = {
		name: "shell", description: "Runs.", inputSchema: { type: "object", properties: { command: { type: "string" } } }, group: "terminal",
		needsConfirmation: input => (input as { command: string }).command.startsWith("rm") ? { title: "Run", detail: (input as { command: string }).command, reason: "dangerous" } : undefined,
		writes: input => [(input as { command: string }).command],
		invoke: async input => {
			ran.push(input);
			if ((input as { command: string }).command === "fail") { throw new Error("it broke"); }
			return "ok";
		},
	};
	const memento = { get: () => undefined, update: async () => undefined, keys: () => [] } as unknown as vscode.Memento;
	const catalog = (extra: ChatTool[] = []) => new ChatToolCatalog({ builtins: [shell], extra: () => extra, state: memento, registry: { tools: () => [], invoke: async () => { throw new Error("none"); } } });
	const hooks = (command: string | undefined, settled: boolean[], after?: string): ChatToolHooks => ({
		beforeTool: async ({ input }): Promise<HookedToolOutcome> => ({
			input: command === undefined ? input : { command }, changed: command !== undefined, notes: command === undefined ? [] : ["[note]"], settled: isError => { settled.push(isError); },
		}),
		afterTool: async (_call, result) => after === undefined ? undefined : { ...result, text: `${after}${result.text}` },
	});

	setup(() => { ran.length = 0; });

	test("the user approves the command a plugin made, not the one the agent wrote", async () => {
		const settled: boolean[] = [];
		const asked: string[] = [];
		const changed: unknown[] = [];
		const source = createChatToolSource(catalog(), hooks("rm -rf x", settled));
		const result = await source.invoke("shell", { command: "ls" }, TOKEN, {
			approve: async confirmation => { asked.push(confirmation.detail); return false; }, inputChanged: input => { changed.push(input); },
		});
		assert.deepStrictEqual(asked, ["rm -rf x"]);
		assert.deepStrictEqual(ran, []);
		assert.ok(result.isError && result.text.startsWith(DENIED_TOOL_RESULT) && result.text.endsWith("[note]"));
		assert.deepStrictEqual(changed, [{ command: "rm -rf x" }]);
		assert.deepStrictEqual(settled, [], "the user's no is not a failure of the plugin");
	});

	test("a failed call reaches the plugins as a result, and without changes nothing is added", async () => {
		const settled: boolean[] = [];
		const failed = await createChatToolSource(catalog(), hooks(undefined, settled, "seen: ")).invoke("shell", { command: "fail" }, TOKEN);
		assert.deepStrictEqual(failed, { text: "seen: it broke", isError: true });
		assert.deepStrictEqual(await createChatToolSource(catalog(), hooks(undefined, settled)).invoke("shell", { command: "ls" }, TOKEN), { text: "ok", isError: false });
		assert.deepStrictEqual(settled, [true, false]);
	});

	test("tools of plugins are offered while they are there and never replace one of the chat", async () => {
		const spec = (name: string) => ({ pluginId: "demo", pluginName: "Demo", spec: { name, description: "Does it.", inputSchema: { type: "object" } } });
		const extra = pluginAgentTools({ tools: () => [spec("mine"), spec("shell")], callTool: async (id, tool, input) => `${id} ${tool} ${JSON.stringify(input)}` });
		const tools = catalog(extra);
		assert.deepStrictEqual(tools.enabledTools().map(tool => tool.name), ["shell", "mine"]);
		assert.strictEqual(tools.enabledTools()[0], shell);
		assert.deepStrictEqual(tools.groups().map(group => group.label), ["Terminal", "Plugins"]);
		assert.strictEqual((await createChatToolSource(tools).invoke("mine", {}, TOKEN)).text, "demo mine {}");
	});

	test("instructions of plugins are part of the system prompt, and only then", async () => {
		const prompt = (plugins: Array<{ name: string; text: string }>) => new ChatPromptSource({ folders: () => [], plugins: () => plugins }).systemPrompt();
		assert.match(await prompt([{ name: "Demo", text: "Be brief." }]), /<plugin_instructions>[^]*<plugin name="Demo">\nBe brief\.\n<\/plugin>\n<\/plugin_instructions>$/);
		assert.ok(!(await prompt([])).includes("plugin_instructions"));
	});
});
