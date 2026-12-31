import * as path from "node:path";
import type { PluginManager, PluginTrial } from "../../plugins/manager";
import { loadPlugin } from "../../plugins/store";
import type { ChatPluginInfo } from "../shared/protocol";
import { CHAT_TOOL_GROUPS, type ChatTool } from "./types";

export const PLUGINS_TOOL_NAME = "plugins";

export interface PluginToolOptions {
	manager: Pick<PluginManager, "list" | "refresh" | "install" | "installShared" | "tryOut" | "setEnabled" | "rollback" | "remove" | "readLog">;
	/** docs/PLUGINS.md of this version. */
	guide(): Promise<string>;
	/** Relative folders are read from here. */
	projectFolder(): string | undefined;
}

const ACTIONS = ["guide", "example", "list", "try", "install", "log", "enable", "disable", "rollback", "remove"] as const;
type Action = typeof ACTIONS[number];
const TRY_DEFAULT_SECONDS = 5;
const TRY_MAX_SECONDS = 60;
const MAX_DATA_CHARS = 4_000;
/** The guide's last chapter; providers that cut long results get it as an answer of its own. */
const EXAMPLE_HEADING = "## A complete example";

const STATES: Record<ChatPluginInfo["state"], string> = {
	running: "on, running now",
	ready: "on, starts when it is needed",
	off: "off",
	failed: "turned off after an error",
	available: "in the project folder, not installed",
};

function describePlugin(plugin: ChatPluginInfo): string {
	const lines = [`- ${plugin.id} ${plugin.version} "${plugin.name}": ${plugin.state === "available" && plugin.from ? `shared by ${plugin.from}, not installed here` : STATES[plugin.state]}; ${plugin.scope === "all" ? "for all projects" : "for this project"}`];
	if (plugin.effects && plugin.effects.length > 0) {
		lines.push(`  It ${plugin.effects.join("; ")}.`);
	}
	if (plugin.problem) {
		lines.push(`  Problem: ${plugin.problem.replaceAll("\n", "\n  ")}`);
	}
	if (plugin.update) {
		lines.push(plugin.from ? `  ${plugin.from} shares version ${plugin.update}; install it by its id.` : `  The project folder has version ${plugin.update}; install it to use it.`);
	}
	if (plugin.previous) {
		lines.push(`  Version ${plugin.previous} is kept; action rollback goes back to it.`);
	}
	return lines.join("\n");
}

export function describeTrial(trial: PluginTrial, command: string | undefined, seconds: number): string {
	const lines = [trial.fault ? `The trial FAILED; in the chat this would turn the plugin off:\n${trial.fault}` : `The trial ran ${seconds} s without an error.`];
	if (trial.call) {
		lines.push(trial.call);
	}
	if (!trial.call || trial.views > 0) {
		lines.push(`Views opened: ${trial.views}.${trial.views === 0 && command === undefined ? " It got no command; pass command with the full command line to test api.onCommand, or tool and input to test api.beforeTool, api.afterTool and api.tool." : ""}`);
	}
	if (trial.data) {
		const data = JSON.stringify(trial.data);
		lines.push(`Last data: ${data.length > MAX_DATA_CHARS ? `${data.slice(0, MAX_DATA_CHARS)}… (${data.length} characters)` : data}`);
	} else if (trial.views > 0) {
		lines.push("It sent no data, so the chat would show nothing: call view.update({ … }).");
	}
	if (trial.missing.length > 0) {
		lines.push(`The layout names values that no data had (shown as "–"): ${trial.missing.join(", ")}.`);
	}
	if (trial.summary) {
		lines.push(`Summary left when the command ended: ${trial.summary}`);
	}
	if (trial.log.length > 0) {
		lines.push(`Log:\n${trial.log.join("\n").slice(-MAX_DATA_CHARS)}`);
	}
	return lines.join("\n");
}

/** Lets an agent in any project write, test and install plugins for this chat. */
export function createPluginTool(options: PluginToolOptions): ChatTool {
	const { manager } = options;
	return {
		name: PLUGINS_TOOL_NAME,
		group: CHAT_TOOL_GROUPS.bridge,
		description: "Plugins for this SubHarness chat. They show live panels in the chat (the metrics of a model server you started, the progress of a long job, the output of a terminal), change or repair tool calls and results, for example of a command that keeps failing here, add tools and instructions for you, and change the chat's colours. You can write one yourself in any project and install it at once, without a reload. "
			+ "Call it with action guide first: it documents plugin.json, the layout and the API. Then write the files to .subharness/plugins/<id>/, test them with try, and use install. A plugin that fails is turned off by itself; list and log tell why.",
		inputSchema: {
			type: "object",
			properties: {
				action: { type: "string", enum: [...ACTIONS], description: "guide: how to write a plugin; example: only the guide's complete example, a llama.cpp server; list: plugins of this project with their state; try: check a folder and run it on the side; install: check, run and activate a folder in all open windows it applies to; log: what a plugin printed and its errors; enable, disable, rollback (to the version before), remove." },
				folder: { type: "string", description: "With try and install: the plugin's folder, absolute or relative to the project." },
				id: { type: "string", description: "With log, enable, disable, rollback and remove: the plugin's id. With install, instead of folder: a plugin list shows as shared by another computer." },
				command: { type: "string", description: "With try: a full command line to hand to the plugin as if it had just started, for example the one of a server that runs now." },
				output: { type: "string", description: "With try: output of that command for a plugin that reads it." },
				tool: { type: "string", description: "With try: name of a tool whose call the plugin gets, one it changes or one of its own. The tool itself does not run." },
				input: { type: "object", description: "With try and tool: the input of that call.", additionalProperties: true },
				result: { type: "string", description: "With try and tool: a result of the tool, to test api.afterTool." },
				seconds: { type: "number", minimum: 1, maximum: TRY_MAX_SECONDS, description: `With try: how long to run (default ${TRY_DEFAULT_SECONDS}).` },
				scope: { type: "string", enum: ["project", "all"], default: "project", description: "With install: for this project, or for every project on this computer." },
			},
			required: ["action"],
			additionalProperties: false,
		},
		invoke: async (input, _token, context) => {
			const value = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
			const action = ACTIONS.find(item => item === value.action) as Action | undefined;
			const text = (key: string): string => {
				const field = value[key];
				if (typeof field !== "string" || !field.trim()) {
					throw new Error(`Action ${String(value.action)} needs ${key}.`);
				}
				return field.trim();
			};
			const folder = (): string => {
				const given = text("folder");
				const root = options.projectFolder();
				if (!path.isAbsolute(given) && !root) {
					throw new Error("This window has no project folder; give folder as an absolute path.");
				}
				return path.resolve(root ?? "", given);
			};
			const known = async (): Promise<string> => {
				const id = text("id");
				await manager.refresh();
				if (!manager.list().some(plugin => plugin.id === id && plugin.state !== "available")) {
					throw new Error(`The plugin ${id} is not installed here. Action list shows the plugins of this project.`);
				}
				return id;
			};
			switch (action) {
				case "guide": {
					const guide = await options.guide();
					const example = guide.indexOf(EXAMPLE_HEADING);
					return example < 0 || guide.length <= (context?.resultChars ?? Infinity)
						? guide : `${guide.slice(0, example)}The guide ends with a complete llama.cpp example: call plugins with action example to read it.`;
				}
				case "example": {
					const guide = await options.guide();
					return guide.slice(Math.max(0, guide.indexOf(EXAMPLE_HEADING)));
				}
				case "list": {
					await manager.refresh();
					const plugins = manager.list();
					return plugins.length > 0 ? plugins.map(describePlugin).join("\n") : "No plugins are installed for this project. Action guide tells how to write one.";
				}
				case "try": {
					const seconds = Math.min(TRY_MAX_SECONDS, Math.max(1, typeof value.seconds === "number" ? value.seconds : TRY_DEFAULT_SECONDS));
					const command = typeof value.command === "string" && value.command.trim() ? value.command.trim() : undefined;
					const plugin = await loadPlugin(folder());
					if (!plugin.manifest.main) {
						return "The files are fine. The plugin has no code to run: it only adds instructions or colours, which apply once it is installed.";
					}
					const tool = typeof value.tool === "string" && value.tool.trim() ? value.tool.trim() : undefined;
					const call = tool ? { tool, input: value.input ?? {}, ...(typeof value.result === "string" ? { result: value.result } : {}) } : undefined;
					const trial = await manager.tryOut(plugin, { waitMs: seconds * 1_000, ...(command ? { command } : {}), ...(call ? { call } : {}), ...(typeof value.output === "string" ? { output: value.output } : {}) });
					return describeTrial(trial, command, seconds);
				}
				case "install": {
					if (value.folder === undefined && typeof value.id === "string") {
						const id = text("id");
						await manager.refresh();
						if (!manager.list().some(plugin => plugin.id === id && plugin.from)) {
							throw new Error(`No computer shares a plugin ${id} that is new here. To install one from a folder, give folder.`);
						}
						const shared = await manager.installShared(id);
						return `Installed ${id} ${shared.version} "${shared.name}". No reload is needed.`;
					}
					const installed = await manager.install(folder(), value.scope === "all" ? "all" : "project");
					const { id, name, version } = installed.plugin.manifest;
					const state = manager.list().find(plugin => plugin.id === id)?.state;
					return [
						`Installed ${id} ${version} "${name}"${installed.replaced ? ` in place of ${installed.replaced}, which is kept for rollback` : ""}, ${installed.record.projects ? "for this project" : "for all projects on this computer"}. No reload is needed.`,
						state ? `State: ${STATES[state]}.` : "",
						"The user sees it in the Plugins list at the top of the chat and can turn it off there.",
					].filter(Boolean).join("\n");
				}
				case "log": {
					const id = await known();
					return await manager.readLog(id) || `The plugin ${id} has printed nothing.`;
				}
				case "enable":
				case "disable": {
					const id = await known();
					await manager.setEnabled(id, action === "enable");
					return `The plugin ${id} is ${action === "enable" ? "on" : "off"}.`;
				}
				case "rollback": {
					const id = await known();
					return `The plugin ${id} is back at version ${(await manager.rollback(id)).version}.`;
				}
				case "remove": {
					const id = await known();
					await manager.remove(id);
					return `The plugin ${id} is removed from this computer. Files in the project folder stay.`;
				}
				default: throw new Error(`action must be one of ${ACTIONS.join(", ")}.`);
			}
		},
	};
}
