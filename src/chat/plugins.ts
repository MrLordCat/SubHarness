import type { PluginManager } from "../plugins/manager";
import type { ChatPluginSource } from "./chat-controller";
import { CHAT_TOOL_GROUPS, type ChatTool } from "./tools/types";

/** The tools active plugins give the agent, as the chat's tool catalog takes them. */
export function pluginAgentTools(manager: Pick<PluginManager, "tools" | "callTool">): ChatTool[] {
	return manager.tools().map(({ pluginId, pluginName, spec }): ChatTool => ({
		name: spec.name,
		description: `${spec.description} (Tool of the chat plugin "${pluginName}".)`,
		inputSchema: spec.inputSchema,
		group: CHAT_TOOL_GROUPS.plugins,
		invoke: async (input, token, context) => {
			const abort = new AbortController();
			const cancelled = token.onCancellationRequested(() => abort.abort());
			try {
				return await manager.callTool(pluginId, spec.name, input, { signal: abort.signal, ...(context?.chatId ? { chatId: context.chatId } : {}) });
			} finally {
				cancelled.dispose();
			}
		},
	}));
}

export interface ChatPluginHost {
	/** Shows a plugin's log file. */
	openLog(id: string): Promise<void>;
	/** Tells the user why a change from the list did not work. */
	showError(message: string): void;
}

/** The request the agent gets with a plugin that was turned off. */
export function pluginRepairText(plugin: { id: string; name: string; version: string; problem?: string }, folder: string): string {
	return [
		`The SubHarness plugin "${plugin.name}" (id ${plugin.id}, version ${plugin.version}) was turned off after an error. Find the cause, repair it and install it again.`,
		"",
		`Error:\n${plugin.problem ?? "none was recorded"}`,
		"",
		`Its files: ${folder}`,
		`Call the plugins tool with action "guide" for the current plugin API, then "log" for what it printed. If these files are the installed copy under .subharness/plugins/store, copy them to .subharness/plugins/${plugin.id} of this project and edit them there. Raise "version" in plugin.json, check it with action "try", then use "install".`,
		"If the plugin worked around a bug that SubHarness no longer has, say so instead of repairing it.",
	].join("\n");
}

/** The plugin manager as the chat sees it. */
export function createChatPluginSource(manager: PluginManager, folderOf: (id: string) => Promise<string | undefined>, host: ChatPluginHost): ChatPluginSource {
	return {
		list: () => manager.list(),
		theme: () => manager.theme(),
		views: chatId => manager.views(chatId),
		act: (key, action) => { manager.act(key, action); },
		refresh: () => manager.refresh(),
		onDidChange: manager.onDidChange,
		onDidChangeViews: manager.onDidChangeViews,
		onData: manager.onData,
		async manage(id, change) {
			try {
				switch (change) {
					case "enable": await manager.setEnabled(id, true); return;
					case "disable": await manager.setEnabled(id, false); return;
					case "rollback": await manager.rollback(id); return;
					case "remove": await manager.remove(id); return;
					case "log": await host.openLog(id); return;
					case "share": await manager.setShared(id, true); return;
					case "unshare": await manager.setShared(id, false); return;
					case "install": {
						if (manager.list().find(plugin => plugin.id === id)?.from) {
							await manager.installShared(id);
							return;
						}
						const folder = await manager.projectSource(id);
						if (!folder) {
							throw new Error("Its files are no longer in the project folder.");
						}
						await manager.install(folder, "project");
						return;
					}
				}
			} catch (error) {
				const message = `${id}: ${error instanceof Error ? error.message : String(error)}`;
				host.showError(message);
				return message;
			}
		},
		async repairRequest(id) {
			const plugin = manager.list().find(item => item.id === id);
			const folder = await manager.projectSource(id) ?? await folderOf(id);
			return plugin && folder ? pluginRepairText(plugin, folder) : undefined;
		},
	};
}
