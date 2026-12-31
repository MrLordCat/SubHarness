/** plugin.json: what a plugin is and what it asks for. docs/PLUGINS.md describes it for the agents that write plugins. */

/** The plugin API this version speaks. A plugin written for another one is not started. */
export const PLUGIN_API_VERSION = 1;
export const PLUGIN_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

/**
 * Where a view shows. "answer": at the end of the newest answer, so it stays with the agent's text while it writes;
 * "command": under the row of the command it belongs to; "strip": above the input, also while the chat is scrolled.
 */
export type PluginPlace = "answer" | "command" | "strip";
export const PLUGIN_PLACES: readonly PluginPlace[] = ["answer", "command", "strip"];

/** A tool the plugin gives the agent. */
export interface PluginToolSpec {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

/** CSS variables of the chat; "dark" and "light" win over "all" in themes of their kind. */
export type PluginThemeKind = "all" | "dark" | "light";
export type PluginTheme = Partial<Record<PluginThemeKind, Record<string, string>>>;
export const PLUGIN_THEME_KINDS: readonly PluginThemeKind[] = ["all", "dark", "light"];

export interface PluginManifest {
	id: string;
	name: string;
	version: string;
	api: number;
	description?: string;
	/** Module with the plugin's code, relative to its folder; absent when it only has instructions or a theme. */
	main?: string;
	/** Regular expressions; the plugin starts with the first command that matches one and hears only of those. */
	commands?: string[];
	view?: { html: string; css?: string; place: PluginPlace };
	/** Tools whose calls it may change or answer before they run; "*" for all. */
	beforeTool?: string[];
	/** Tools whose results it may change; "*" for all. */
	afterTool?: string[];
	tools?: PluginToolSpec[];
	/** Text file added to the agent's instructions. */
	instructions?: string;
	theme?: PluginTheme;
}

/** Runs as long as the window is open and hears of every command: nothing in the manifest says when it is needed. */
export function alwaysRuns(manifest: PluginManifest): boolean {
	return manifest.main !== undefined && !manifest.commands && !manifest.beforeTool && !manifest.afterTool && !manifest.tools;
}

/** What it changes in the chat, in words for the plugin list. */
export function pluginEffects(manifest: PluginManifest): string[] {
	const names = (tools: readonly string[]): string => tools.includes("*") ? "every tool" : tools.join(", ");
	return [
		...(manifest.view ? ["shows a view"] : []),
		...(manifest.beforeTool ? [`changes calls of ${names(manifest.beforeTool)}`] : []),
		...(manifest.afterTool ? [`changes results of ${names(manifest.afterTool)}`] : []),
		...(manifest.tools ? [`adds ${manifest.tools.map(tool => tool.name).join(", ")}`] : []),
		...(manifest.instructions ? ["adds instructions for the agent"] : []),
		...(manifest.theme ? ["changes the chat's colours"] : []),
	];
}

export type ManifestResult = { manifest: PluginManifest; problems?: undefined } | { manifest?: undefined; problems: string[] };

const KEYS: ReadonlySet<string> = new Set(["id", "name", "version", "api", "description", "main", "commands", "view", "beforeTool", "afterTool", "tools", "instructions", "theme", "$schema"]);
const VIEW_KEYS: ReadonlySet<string> = new Set(["html", "css", "place"]);
const MAX_COMMANDS = 20;
const MAX_PATTERN_CHARS = 500;
const MAX_TOOLS = 10;
const MAX_THEME_VALUES = 200;
const MAX_SCHEMA_CHARS = 10_000;
const TOOL_NAME = /^[a-z][a-z0-9_]{2,39}$/;
const HOOKED_TOOL = /^(?:\*|[A-Za-z][\w.-]{0,127})$/;
const THEME_NAME = /^--(?:vscode|aab)-[A-Za-z0-9-]{1,100}$/;
/** Colours, sizes and font names; nothing that ends a declaration or loads an address. */
const THEME_VALUE = /^(?![^]*(?:url|image|image-set|src)\s*\()[#\w\s(),.%+\-/"']{1,200}$/i;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A file inside the plugin's folder, with forward slashes; undefined for anything that could leave it. */
function innerPath(value: unknown): string | undefined {
	if (typeof value !== "string" || !value || value.length > 200 || value.includes("\0")) {
		return undefined;
	}
	const parts = value.replaceAll("\\", "/").replace(/^\.\//, "").split("/");
	return parts.some(part => !part || part === "." || part === ".." || part.includes(":")) ? undefined : parts.join("/");
}

function text(value: unknown, limit: number): string | undefined {
	return typeof value === "string" && value.trim() && value.length <= limit ? value.replace(/\s+/g, " ").trim() : undefined;
}

function hookedTools(value: unknown, field: string, problems: string[]): string[] | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!Array.isArray(value) || value.length === 0 || value.length > 50 || !value.every(item => typeof item === "string" && HOOKED_TOOL.test(item))) {
		problems.push(`"${field}" must be a list of tool names such as "run_in_terminal", or ["*"] for every tool.`);
		return undefined;
	}
	return value as string[];
}

function ownTools(value: unknown, problems: string[]): PluginToolSpec[] | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TOOLS) {
		problems.push(`"tools" must be a list of 1 to ${MAX_TOOLS} tools with "name", "description" and "inputSchema".`);
		return undefined;
	}
	const tools: PluginToolSpec[] = [];
	for (const item of value as unknown[]) {
		const tool = isObject(item) ? item : {};
		const name = typeof tool.name === "string" && TOOL_NAME.test(tool.name) ? tool.name : undefined;
		const description = typeof tool.description === "string" && tool.description.trim() && tool.description.length <= 1_000 ? tool.description.trim() : undefined;
		const schema = tool.inputSchema ?? { type: "object", properties: {} };
		if (!name || tools.some(known => known.name === name)) {
			problems.push("\"tools\": every \"name\" must be 3 to 40 lowercase letters, digits and underscores, and used once.");
		} else if (!description) {
			problems.push(`"tools": ${name} needs a "description" of up to 1000 characters; the agent decides by it when to call the tool.`);
		} else if (!isObject(schema) || schema.type !== "object" || JSON.stringify(schema).length > MAX_SCHEMA_CHARS) {
			problems.push(`"tools": the "inputSchema" of ${name} must be a JSON schema with "type": "object".`);
		} else {
			tools.push({ name, description, inputSchema: schema });
		}
	}
	return tools;
}

function themeOf(value: unknown, problems: string[]): PluginTheme | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (!isObject(value) || Object.keys(value).length === 0 || Object.keys(value).some(key => !PLUGIN_THEME_KINDS.includes(key as PluginThemeKind))) {
		problems.push("\"theme\" must be an object with \"all\", \"dark\" or \"light\", each holding CSS variables such as { \"--vscode-foreground\": \"#e6e6e6\" }.");
		return undefined;
	}
	const theme: PluginTheme = {};
	for (const kind of PLUGIN_THEME_KINDS) {
		const values = value[kind];
		if (values === undefined) {
			continue;
		}
		if (!isObject(values) || Object.keys(values).length > MAX_THEME_VALUES) {
			problems.push(`"theme.${kind}" must be an object of up to ${MAX_THEME_VALUES} CSS variables.`);
			continue;
		}
		const kept: Record<string, string> = {};
		for (const [name, text] of Object.entries(values)) {
			if (!THEME_NAME.test(name)) {
				problems.push(`"theme.${kind}": ${name.slice(0, 80)} is not a variable of the chat; names start with --vscode- or --aab-.`);
			} else if (typeof text !== "string" || !THEME_VALUE.test(text)) {
				problems.push(`"theme.${kind}": the value of ${name} must be a plain CSS value such as "#1e1e2e", without url().`);
			} else {
				kept[name] = text;
			}
		}
		theme[kind] = kept;
	}
	return theme;
}

/** Reads the manifest and says everything that is wrong with it at once, so one correction is enough. */
export function parseManifest(source: string): ManifestResult {
	let value: unknown;
	try {
		value = JSON.parse(source.replace(/^\ufeff/, ""));
	} catch (error) {
		return { problems: [`plugin.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`] };
	}
	if (!isObject(value)) {
		return { problems: ["plugin.json must hold a JSON object."] };
	}
	const problems: string[] = [];
	for (const key of Object.keys(value)) {
		if (!KEYS.has(key)) {
			problems.push(`"${key}" is not a field of plugin.json. Fields: ${[...KEYS].filter(name => name !== "$schema").join(", ")}.`);
		}
	}
	const id = typeof value.id === "string" && PLUGIN_ID.test(value.id) ? value.id : undefined;
	if (!id) {
		problems.push("\"id\" must be 1 to 40 lowercase letters, digits and inner hyphens, for example \"llama-server\".");
	}
	const name = text(value.name, 60);
	if (!name) {
		problems.push("\"name\" must be a text of up to 60 characters.");
	}
	const version = typeof value.version === "string" && VERSION.test(value.version) ? value.version : undefined;
	if (!version) {
		problems.push("\"version\" must be three numbers such as \"1.0.0\".");
	}
	const api = typeof value.api === "number" && Number.isInteger(value.api) && value.api > 0 ? value.api : undefined;
	if (!api) {
		problems.push(`"api" must be the plugin API number, now ${PLUGIN_API_VERSION}.`);
	}
	const description = value.description === undefined ? undefined : text(value.description, 300);
	if (value.description !== undefined && !description) {
		problems.push("\"description\" must be a text of up to 300 characters.");
	}
	const beforeTool = hookedTools(value.beforeTool, "beforeTool", problems);
	const afterTool = hookedTools(value.afterTool, "afterTool", problems);
	const tools = ownTools(value.tools, problems);
	const theme = themeOf(value.theme, problems);
	const instructions = value.instructions === undefined ? undefined : innerPath(value.instructions);
	if (value.instructions !== undefined && !instructions) {
		problems.push("\"instructions\" must be a text file inside the plugin's folder, for example \"instructions.md\".");
	}
	const hasCode = value.main !== undefined || (value.theme === undefined && value.instructions === undefined)
		|| [value.commands, value.view, value.beforeTool, value.afterTool, value.tools].some(field => field !== undefined);
	const main = hasCode ? innerPath(value.main ?? "main.mjs") : undefined;
	if (hasCode && (!main || !/\.m?js$/.test(main))) {
		problems.push("\"main\" must be a .mjs or .js file inside the plugin's folder.");
	}
	const commands: string[] = [];
	if (value.commands !== undefined) {
		if (!Array.isArray(value.commands) || value.commands.length === 0 || value.commands.length > MAX_COMMANDS) {
			problems.push(`"commands" must be a list of 1 to ${MAX_COMMANDS} regular expressions.`);
		} else {
			for (const pattern of value.commands as unknown[]) {
				if (typeof pattern !== "string" || !pattern || pattern.length > MAX_PATTERN_CHARS) {
					problems.push(`Every entry of "commands" must be a regular expression of up to ${MAX_PATTERN_CHARS} characters.`);
					continue;
				}
				try {
					new RegExp(pattern, "i");
					commands.push(pattern);
				} catch (error) {
					problems.push(`"commands": ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		}
	}
	let view: PluginManifest["view"];
	if (value.view !== undefined) {
		if (!isObject(value.view)) {
			problems.push("\"view\" must be an object with \"html\" and optional \"css\" and \"place\".");
		} else {
			for (const key of Object.keys(value.view)) {
				if (!VIEW_KEYS.has(key)) {
					problems.push(`"view.${key}" is not a field. Fields of "view": ${[...VIEW_KEYS].join(", ")}.`);
				}
			}
			const html = innerPath(value.view.html);
			const css = value.view.css === undefined ? undefined : innerPath(value.view.css);
			const place = value.view.place === undefined ? "answer" : PLUGIN_PLACES.find(item => item === (value.view as { place?: unknown }).place);
			if (!html) {
				problems.push("\"view.html\" must be a file inside the plugin's folder.");
			}
			if (value.view.css !== undefined && !css) {
				problems.push("\"view.css\" must be a file inside the plugin's folder.");
			}
			if (!place) {
				problems.push(`"view.place" must be one of ${PLUGIN_PLACES.join(", ")}.`);
			}
			if (html && place) {
				view = { html, ...(css ? { css } : {}), place };
			}
		}
	}
	if (problems.length > 0 || !id || !name || !version || !api) {
		return { problems };
	}
	return {
		manifest: {
			id, name, version, api, ...(main ? { main } : {}), ...(description ? { description } : {}), ...(commands.length > 0 ? { commands } : {}), ...(view ? { view } : {}),
			...(beforeTool ? { beforeTool } : {}), ...(afterTool ? { afterTool } : {}), ...(tools ? { tools } : {}), ...(instructions ? { instructions } : {}), ...(theme ? { theme } : {}),
		},
	};
}

/** Negative when `left` is older; both are versions parseManifest accepted. */
export function compareVersions(left: string, right: string): number {
	const [a, b] = [left, right].map(version => version.split(".").map(Number));
	return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}
