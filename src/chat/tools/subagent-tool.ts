import { CHAT_TOOL_GROUPS, type ChatTool, type SubagentModelOption, type SubagentRequest, type UnavailableSubagentModel } from "./types";

/** Tool name used by the SubHarness chat. */
export const SUBAGENT_TOOL_NAME = "subagent";

/** Tool for releasing an open subagent. */
export const CLOSE_SUBAGENT_TOOL_NAME = "close_subagent";
export const WAIT_SUBAGENTS_TOOL_NAME = "wait_subagents";

// Coco CLI caps tool descriptions at COCO_TOOL_DESCRIPTION_LIMIT characters; the model list comes on top.
const DESCRIPTION_HEAD = [
	"Delegate one bounded, verifiable subtask to the cheapest model that can do it; it gets the same workspace tools.",
	"It starts without this conversation, so the prompt must hold everything: goal, files, constraints, change or only report, expected output.",
	"It returns only its report; its file changes join the same Keep/Undo set, so check the report.",
	"With keepOpen it stays open: send fixes with subagentId, close it with close_subagent.",
	// The project parameter and remote_projects explain themselves: this head is at the Coco limit.
].join(" ");

export interface SubagentToolOptions {
	/** Models a subagent may use right now, cheapest first. */
	models(): readonly SubagentModelOption[];
	/** Models whose subscription limit is used up; a call to one is answered at once instead of started. */
	unavailable?(): readonly UnavailableSubagentModel[];
}

/** "18:40" today, "Nov 28, 18:40" on another day. */
function formatResetTime(at: number, now = Date.now()): string {
	const date = new Date(at);
	const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
	return new Date(now).toDateString() === date.toDateString()
		? time
		: `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`;
}

function quotedLabels(models: readonly { label: string }[]): string {
	return models.map(option => `"${option.label}"`).join(", ");
}

/**
 * The answer to a call of a model whose limit is used up: nothing was started, so the agent picks another model
 * at once instead of waiting for a run that fails at the provider.
 */
export function subagentLimitMessage(model: UnavailableSubagentModel, available: readonly SubagentModelOption[], now = Date.now()): string {
	const reset = model.until !== undefined && model.until > now ? ` It resets at about ${formatResetTime(model.until, now)}.` : "";
	const next = available.length > 0
		? ` Choose another model: ${quotedLabels(available)}.`
		: " No other subagent model is available now; do the step yourself.";
	return `"${model.label}" cannot start: ${model.reason.replace(/[.\s]+$/, "")}.${reset} No subagent was started.${next}`;
}

function stringField(input: Record<string, unknown>, key: string): string {
	const value = input[key];
	return typeof value === "string" ? value.trim() : "";
}

const DESCRIPTION_MAX_LENGTH = 60;
// Cutting at a space this early would leave a fragment of one word or less, so the cut is hard there.
const DESCRIPTION_MIN_SPACE = 30;

/** The first non-empty prompt line with collapsed whitespace, cut at a word boundary to fit a title. */
export function promptDescription(prompt: string): string {
	const line = prompt.split(/\r\n|\n|\r/).find(value => value.trim().length > 0) ?? "";
	const text = line.replace(/\s+/gu, " ").trim();
	if (text.length <= DESCRIPTION_MAX_LENGTH) {
		return text;
	}
	// The ellipsis takes one character; never cut a surrogate pair in half.
	let end = DESCRIPTION_MAX_LENGTH - 1;
	const lastCode = text.charCodeAt(end - 1);
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
		end -= 1;
	}
	const prefix = text.slice(0, end);
	const space = prefix.lastIndexOf(" ");
	const cut = space >= DESCRIPTION_MIN_SPACE ? space : end;
	return `${prefix.slice(0, cut).trimEnd()}…`;
}

/** "DeepSeek Flash", "deepseek-flash" and "deepseek-flash (DeepSeek)" all become "deepseekflash". */
function modelKey(value: string): string {
	return (value.split("::").at(-1) ?? value).toLowerCase().replace(/\([^)]*\)/g, "").replace(/[^a-z0-9]/g, "");
}

function findModel(models: readonly SubagentModelOption[], wanted: string): SubagentModelOption | undefined {
	const exact = models.find(option => option.label === wanted || option.id === wanted)
		?? models.find(option => option.label.toLowerCase() === wanted.toLowerCase());
	if (exact) {
		return exact;
	}
	const key = modelKey(wanted);
	const loose = key ? models.filter(option => modelKey(option.label) === key || modelKey(option.id) === key) : [];
	return loose.length === 1 ? loose[0] : undefined;
}

const MAX_TASK_FILES = 20;

/** Ids of open subagents that run in another project's window: `remote:<projectKey>:<chatId>`. */
export const REMOTE_SUBAGENT_PREFIX = "remote:";

/** Reads the call's arguments; throws a message the model can act on. */
export function parseSubagentInput(input: unknown, models: readonly SubagentModelOption[], unavailable: readonly UnavailableSubagentModel[] = []): SubagentRequest {
	const record = typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
	const prompt = stringField(record, "prompt");
	if (!prompt) {
		throw new Error("prompt is required: describe the subtask completely.");
	}
	const subagentId = stringField(record, "subagentId");
	const project = stringField(record, "project");
	const chat = stringField(record, "chat");
	if (chat && (!project || subagentId)) {
		throw new Error("chat goes with project, for a new task into one of that project's chats; a follow-up with subagentId goes to its chat already.");
	}
	const files = record.files === undefined ? [] : record.files;
	if (!Array.isArray(files) || files.some(file => typeof file !== "string" || !file.trim())) {
		throw new Error("files must be an array of workspace file paths.");
	}
	const given: { files?: string[] } = files.length > 0 ? { files: (files as string[]).map(file => file.trim()) } : {};
	if (files.length > MAX_TASK_FILES) {
		throw new Error(`files takes at most ${MAX_TASK_FILES} files; name the ones the task is about.`);
	}
	if (files.length > 0 && subagentId?.startsWith(REMOTE_SUBAGENT_PREFIX)) {
		throw new Error("files cannot go with a follow-up to another project's chat; put what it needs into prompt, or start a new task with project and files.");
	}
	if (project && !subagentId) {
		if (chat && stringField(record, "model")) {
			throw new Error("A task into an existing chat runs on that chat's model: pass chat without model, or model without chat for a new chat.");
		}
		// The model belongs to the other window; that side checks it.
		return {
			description: stringField(record, "description") || promptDescription(prompt), prompt, project, remoteModel: stringField(record, "model"),
			...(chat ? { chat } : {}),
			...(record.keepOpen === true ? { keepOpen: true } : {}), ...(record.background === true ? { background: true } : {}),
			// Another window gets whole files, so a line range means the file.
			...(given.files ? { files: [...new Set(given.files.map(file => file.replace(/:\d+(?:-\d+)?$/, "")))] } : {}),
		};
	}
	if (subagentId) {
		return { subagentId, prompt, ...given, description: stringField(record, "description"), ...(record.keepOpen === true ? { keepOpen: true } : {}), ...(record.background === true ? { background: true } : {}) };
	}
	const wanted = stringField(record, "model");
	const model = findModel(models, wanted);
	if (!model) {
		// A model whose limit is used up is known: say so instead of "unknown", and nothing starts.
		const match = findModel(unavailable.map(entry => ({ ...entry, useWhen: "" })), wanted);
		const limited = match ? unavailable.find(entry => entry.id === match.id) : undefined;
		if (limited) {
			throw new Error(subagentLimitMessage(limited, models));
		}
		throw new Error(`Unknown subagent model ${JSON.stringify(wanted)}. Use one of: ${quotedLabels(models)}.`);
	}
	return { description: stringField(record, "description") || promptDescription(prompt), prompt, model, ...given, ...(record.keepOpen === true ? { keepOpen: true } : {}), ...(record.background === true ? { background: true } : {}) };
}

/** Creates the tool that closes an open subagent. */
export function createCloseSubagentTool(options: SubagentToolOptions): ChatTool {
	return {
		name: CLOSE_SUBAGENT_TOOL_NAME,
		group: CHAT_TOOL_GROUPS.agents,
		description: "Close an open subagent of this chat once its work is accepted; it frees its context and its idle terminals. Open subagents are listed in the host context.",
		inputSchema: { type: "object", properties: { subagentId: { type: "string", description: "Id of the open subagent, as returned when it was started or shown in the host context." } }, required: ["subagentId"] },
		available: () => options.models().length > 0,
		invoke: async (input, _token, context) => {
			if (!context?.closeSubagent) {
				throw new Error("Only the main agent can close subagents.");
			}
			const id = stringField(typeof input === "object" && input !== null ? input as Record<string, unknown> : {}, "subagentId");
			if (!id) {
				throw new Error("subagentId is required.");
			}
			return context.closeSubagent(id);
		},
	};
}

/** Collects reports from background runs in this turn. */
export function createWaitSubagentsTool(options: SubagentToolOptions): ChatTool {
	return {
		name: WAIT_SUBAGENTS_TOOL_NAME,
		group: CHAT_TOOL_GROUPS.agents,
		readOnly: true,
		description: "Wait for background subagents and collect their reports once. Reports not collected arrive automatically after the answer.",
		inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, description: "Background subagent ids; omit to wait for all." }, timeoutMs: { type: "number", minimum: 1000, maximum: 1800000, description: "Maximum wait (default 600000)." } } },
		available: () => options.models().length > 0,
		invoke: async (input, token, context) => {
			if (!context?.waitSubagents) { throw new Error("Only the main agent can wait for subagents."); }
			const value = typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
			if (value.ids !== undefined && (!Array.isArray(value.ids) || value.ids.some(id => typeof id !== "string"))) { throw new Error("ids must be an array of strings."); }
			if (value.timeoutMs !== undefined && (typeof value.timeoutMs !== "number" || !Number.isFinite(value.timeoutMs) || value.timeoutMs < 1000 || value.timeoutMs > 1800000)) { throw new Error("timeoutMs must be between 1000 and 1800000."); }
			return context.waitSubagents(value.ids as string[] | undefined, (value.timeoutMs as number | undefined) ?? 600000, token);
		},
	};
}

/** The subagent tool; the chat controller supplies runSubagent, so the tool cannot run anywhere else. */
export function createSubagentTool(options: SubagentToolOptions): ChatTool {
	return {
		name: SUBAGENT_TOOL_NAME,
		group: CHAT_TOOL_GROUPS.agents,
		get description(): string {
			const models = options.models().map(option => `- "${option.label}": ${option.useWhen}.`);
			const limited = options.unavailable?.() ?? [];
			// Listed without the reset time: a time in the description would change the tools, and the prompt cache, every minute.
			const note = limited.length > 0
				? `\nLimit used up now, a call returns at once with the reset time: ${quotedLabels(limited)}.`
				: "";
			return `${DESCRIPTION_HEAD}\nModels (pass the quoted name as model):\n${models.join("\n")}${note}`;
		},
		// Static, without an enum: providers check calls against the schema and may keep an old copy of it.
		inputSchema: {
			type: "object",
			properties: {
				description: { type: "string", description: "A short (3-6 words) label for the subtask, shown to the user." },
				prompt: { type: "string", description: "The complete task for the subagent." },
				model: { type: "string", description: "One of the model names listed in this tool's description." },
				background: { type: "boolean", description: "Start the subagent and return at once; collect its report with wait_subagents. Use for independent work while you continue." },
				keepOpen: { type: "boolean", description: "Keep the subagent open after its report, with its context, so you can send it follow-up tasks with subagentId. Close it with close_subagent once its work is accepted." },
				subagentId: { type: "string", description: "Id of an open subagent — kept open, or stopped or failed and kept — to continue with prompt as its next task; it keeps its model and context. Pass keepOpen to keep it after this task. A running subagent receives prompt as a message after its current step." },
				project: { type: "string", description: "Optional: run the task in another project's window (never this one), named as remote_projects lists it; model is then one of that project's task models." },
				files: { type: "array", items: { type: "string" }, description: "Workspace files the task is about, at most 20, each as path or path:120-260. Their text goes into the task, so the subagent need not search for it. With project the whole files are sent (10 MiB in all), and files that agent sends back are listed in its report." },
				chat: { type: "string", description: "Optional, with project and without model: add the task to that project's existing chat (an id remote_projects with project lists), which keeps its model and context." },
			},
			required: ["prompt"],
		},
		available: () => options.models().length > 0,
		invoke: async (input, token, context) => {
			if (!context?.runSubagent) {
				throw new Error("A subagent cannot start another subagent.");
			}
			return context.runSubagent(parseSubagentInput(input, options.models(), options.unavailable?.() ?? []), token);
		},
	};
}
