/**
 * The process of one plugin. It loads the plugin's module, hands it the API of docs/PLUGINS.md and passes messages on.
 * An error nobody caught ends the process: the window then turns the plugin off and the chat goes on without it.
 *
 * Started with child_process.fork, so it may import Node only; of the extension it takes types.
 */
import { pathToFileURL } from "node:url";
import type { FromPlugin, PluginCommand, PluginToolCall, ToPlugin } from "./messages";

type Awaitable<T> = T | Promise<T>;

const MAX_DATA_CHARS = 64_000;
const MAX_SUMMARY_CHARS = 200;
const MAX_LOG_CHARS = 4_000;
const MIN_INTERVAL_MS = 200;
const GET_TIMEOUT_MS = 3_000;
const GET_MAX_CHARS = 4_000_000;

interface CommandEnd {
	exitCode?: number;
	durationMs: number;
}

let failing = false;

function post(message: FromPlugin, sent?: () => void): void {
	if (process.connected) {
		process.send?.(message, undefined, undefined, () => sent?.());
	} else {
		sent?.();
	}
}

function describe(error: unknown): string {
	if (error instanceof Error) {
		return error.stack?.includes(error.message) ? error.stack : `${error.name}: ${error.message}\n${error.stack ?? ""}`;
	}
	return typeof error === "string" ? error : JSON.stringify(error) ?? String(error);
}

function fail(error: unknown): void {
	if (failing) {
		return;
	}
	failing = true;
	post({ t: "failed", message: describe(error).slice(0, MAX_LOG_CHARS) }, () => process.exit(1));
	setTimeout(() => process.exit(1), 1_000).unref();
}

/** Runs the plugin's own function; what it throws, now or later, is a fault of the plugin. */
function guard<A extends unknown[]>(run: (...args: A) => unknown, ...args: A): void {
	try {
		void Promise.resolve(run(...args)).catch(fail);
	} catch (error) {
		fail(error);
	}
}

function requireFunction(value: unknown, name: string): void {
	if (typeof value !== "function") {
		throw new TypeError(`${name} takes a function.`);
	}
}

/** The plugin's side of one command. */
class Command {
	readonly id: string;
	readonly text: string;
	readonly terminal: string;
	readonly startedAt: number;
	readonly cwd: string | undefined;
	readonly #outputs: Array<(text: string) => unknown> = [];
	readonly #ends: Array<(end: CommandEnd) => unknown> = [];
	#end: CommandEnd | undefined;

	constructor(command: PluginCommand, private readonly events: Map<string, { output(text: string): void; end(end: CommandEnd): void }>) {
		this.id = command.id;
		this.text = command.command;
		this.terminal = command.terminalName;
		this.startedAt = command.startedAt;
		this.cwd = command.cwd;
		events.set(command.id, {
			output: text => { this.#outputs.forEach(listener => guard(listener, text)); },
			end: end => {
				this.#end = end;
				events.delete(this.id);
				this.#ends.forEach(listener => guard(listener, end));
			},
		});
	}

	get running(): boolean {
		return this.#end === undefined;
	}

	onOutput(listener: (text: string) => unknown): void {
		requireFunction(listener, "command.onOutput");
		this.#outputs.push(listener);
		if (this.#outputs.length === 1) {
			post({ t: "listen", command: this.id });
		}
	}

	onEnd(listener: (end: CommandEnd) => unknown): void {
		requireFunction(listener, "command.onEnd");
		if (this.#end) {
			guard(listener, this.#end);
		} else {
			this.#ends.push(listener);
		}
	}

	/** Ctrl+C in the command's terminal. */
	interrupt(): void {
		post({ t: "interrupt", command: this.id });
	}
}

class View {
	readonly id: string;
	readonly #actions: Array<(name: string) => unknown> = [];
	#open = true;

	constructor(id: string, private readonly views: Map<string, (name: string) => void>) {
		this.id = id;
		views.set(id, name => { this.#actions.forEach(listener => guard(listener, name)); });
	}

	update(data: Record<string, unknown>): void {
		if (typeof data !== "object" || data === null || Array.isArray(data)) {
			throw new TypeError("view.update takes an object with the values of the layout.");
		}
		if (!this.#open) {
			return;
		}
		const size = JSON.stringify(data).length;
		if (size > MAX_DATA_CHARS) {
			throw new RangeError(`view.update got ${size.toLocaleString("en-US")} characters of data; the limit is ${MAX_DATA_CHARS.toLocaleString("en-US")}.`);
		}
		post({ t: "data", view: this.id, data });
	}

	/** Takes the view away; a summary stays as one line of text. */
	close(summary?: string): void {
		if (this.#open) {
			this.#open = false;
			this.views.delete(this.id);
			post({ t: "close", view: this.id, ...(summary ? { summary: String(summary).slice(0, MAX_SUMMARY_CHARS) } : {}) });
		}
	}

	onAction(listener: (name: string) => unknown): void {
		requireFunction(listener, "view.onAction");
		this.#actions.push(listener);
	}
}

/** What a request got; undefined when nobody answered, which is normal while a server starts. */
async function get(url: string, options: { timeoutMs?: number; headers?: Record<string, string> } = {}): Promise<{ ok: boolean; status: number; text: string } | undefined> {
	try {
		const response = await fetch(url, { headers: options.headers, signal: AbortSignal.timeout(options.timeoutMs ?? GET_TIMEOUT_MS) });
		return { ok: response.ok, status: response.status, text: (await response.text()).slice(0, GET_MAX_CHARS) };
	} catch (error) {
		if (error instanceof TypeError && /invalid url/i.test(`${error.message} ${String((error as { cause?: unknown }).cause ?? "")}`)) {
			throw error;
		}
		return undefined;
	}
}

/** Runs now and then again `ms` after each run ended, so slow runs never pile up; returns what stops it. */
function every(ms: number, run: () => unknown): () => void {
	requireFunction(run, "api.every");
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const step = async (): Promise<void> => {
		await run();
		if (!stopped) {
			timer = setTimeout(() => guard(step), Math.max(MIN_INTERVAL_MS, Number(ms) || 0));
		}
	};
	guard(step);
	return () => {
		stopped = true;
		clearTimeout(timer);
	};
}

/** What a listener of tool calls gets. */
interface ToolCallEvent {
	tool: string;
	input: unknown;
	chatId?: string;
	subagent: boolean;
}

type BeforeTool = (call: ToolCallEvent) => unknown;
type AfterTool = (call: ToolCallEvent, result: { text: string; isError: boolean }) => unknown;
type ToolHandler = (input: unknown, context: { signal: AbortSignal; chatId?: string }) => unknown;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Listeners run one after another, each with what the one before made of the call. */
async function runBefore(listeners: readonly BeforeTool[], event: ToolCallEvent): Promise<unknown> {
	let changed: unknown;
	for (const listener of listeners) {
		const out = await listener({ ...event, ...(changed === undefined ? {} : { input: changed }) });
		if (out === undefined || out === null) {
			continue;
		}
		if (isRecord(out) && (typeof out.deny === "string" || typeof out.result === "string")) {
			return typeof out.deny === "string" ? { deny: out.deny } : { result: out.result };
		}
		if (!isRecord(out) || !isRecord(out.input)) {
			throw new TypeError("api.beforeTool must return nothing, { input: { … } }, { deny: \"why\" } or { result: \"text\" }.");
		}
		changed = out.input;
	}
	return changed === undefined ? undefined : { input: changed };
}

async function runAfter(listeners: readonly AfterTool[], event: ToolCallEvent, result: { text: string; isError: boolean }): Promise<unknown> {
	let current = result;
	for (const listener of listeners) {
		const out = await listener(event, { ...current });
		if (out === undefined || out === null) {
			continue;
		}
		if (typeof out === "string") {
			current = { ...current, text: out };
		} else if (isRecord(out) && typeof out.text === "string") {
			current = { text: out.text, isError: typeof out.isError === "boolean" ? out.isError : current.isError };
		} else {
			throw new TypeError("api.afterTool must return nothing, a text, or { text, isError }.");
		}
	}
	return current === result ? undefined : current;
}

function start(init: Extract<ToPlugin, { t: "init" }>): (message: ToPlugin) => void {
	const commands = new Map<string, { output(text: string): void; end(end: CommandEnd): void }>();
	const views = new Map<string, (name: string) => void>();
	const listeners: Array<(command: Command) => unknown> = [];
	const stops: Array<() => unknown> = [];
	const befores: BeforeTool[] = [];
	const afters: AfterTool[] = [];
	const tools = new Map<string, ToolHandler>();
	const running = new Map<number, AbortController>();
	let viewCount = 0;
	const api = Object.freeze({
		id: init.id,
		version: init.version,
		/** Folder and name of the project the window has open; undefined in a window without a folder. */
		project: init.project ? Object.freeze({ ...init.project }) : undefined,
		log: (...values: unknown[]): void => {
			post({ t: "log", text: values.map(value => typeof value === "string" ? value : value instanceof Error ? describe(value) : JSON.stringify(value) ?? String(value)).join(" ").slice(0, MAX_LOG_CHARS) });
		},
		onCommand: (listener: (command: Command) => unknown): void => {
			requireFunction(listener, "api.onCommand");
			listeners.push(listener);
		},
		beforeTool: (listener: BeforeTool): void => {
			requireFunction(listener, "api.beforeTool");
			if (!init.expects?.before) {
				throw new Error("api.beforeTool needs \"beforeTool\" in plugin.json: the tools it is for, such as [\"run_in_terminal\"].");
			}
			befores.push(listener);
		},
		afterTool: (listener: AfterTool): void => {
			requireFunction(listener, "api.afterTool");
			if (!init.expects?.after) {
				throw new Error("api.afterTool needs \"afterTool\" in plugin.json: the tools it is for, such as [\"run_in_terminal\"].");
			}
			afters.push(listener);
		},
		tool: (name: string, handler: ToolHandler): void => {
			requireFunction(handler, "api.tool");
			if (!init.expects?.tools?.includes(name)) {
				throw new Error(`The tool ${name} is not in "tools" of plugin.json.`);
			}
			tools.set(name, handler);
		},
		onStop: (listener: () => unknown): void => {
			requireFunction(listener, "api.onStop");
			stops.push(listener);
		},
		view: (options: { command?: Command } = {}): View => {
			if (!init.hasView) {
				throw new Error("api.view needs a \"view\" in plugin.json.");
			}
			const view = new View(String(++viewCount), views);
			post({ t: "view", view: view.id, ...(options.command ? { command: options.command.id } : {}) });
			return view;
		},
		get,
		every,
	});

	const answer = async (n: number, call: PluginToolCall): Promise<void> => {
		const event: ToolCallEvent = { tool: call.tool, input: call.input, subagent: call.subagent === true, ...(call.chatId ? { chatId: call.chatId } : {}) };
		if (call.kind !== "tool") {
			const value = call.kind === "before" ? await runBefore(befores, event) : await runAfter(afters, event, call.result ?? { text: "", isError: false });
			post({ t: "answer", n, value });
			return;
		}
		const abort = new AbortController();
		running.set(n, abort);
		try {
			const value = await tools.get(call.tool)?.(call.input, { signal: abort.signal, ...(call.chatId ? { chatId: call.chatId } : {}) });
			post({ t: "answer", n, value: typeof value === "string" ? value : JSON.stringify(value) ?? "Done." });
		} catch (error) {
			// As with every tool: the agent reads what went wrong and can try something else.
			post({ t: "answer", n, error: error instanceof Error ? error.message || error.name : String(error) });
		} finally {
			running.delete(n);
		}
	};

	// What arrives while the plugin still loads waits until it is active.
	let waiting: ToPlugin[] | undefined = [];
	const receive = (message: ToPlugin): void => {
		switch (message.t) {
			case "command": {
				const command = new Command(message.command, commands);
				listeners.forEach(listener => guard(listener, command));
				return;
			}
			case "output": commands.get(message.command)?.output(message.text); return;
			case "end": commands.get(message.command)?.end({ exitCode: message.exitCode, durationMs: message.durationMs }); return;
			case "call": guard(answer, message.n, message.call); return;
			case "cancel": running.get(message.n)?.abort(); return;
			case "action": views.get(message.view)?.(message.name); return;
			case "stop":
				void Promise.allSettled(stops.map(async stop => { await stop(); })).then(() => process.exit(0));
				return;
			default: return;
		}
	};
	guard(async () => {
		const module = await import(pathToFileURL(init.main).href) as { default?: unknown; check?: unknown };
		if (typeof module.default !== "function") {
			throw new TypeError("The plugin's module must export its function as default: export default function (api) { … }.");
		}
		await (module.default as (value: typeof api) => Awaitable<unknown>)(api);
		const { expects } = init;
		const absent = [
			...(expects?.before && befores.length === 0 ? ["api.beforeTool"] : []), ...(expects?.after && afters.length === 0 ? ["api.afterTool"] : []),
			...(expects?.tools ?? []).filter(name => !tools.has(name)).map(name => `api.tool("${name}", …)`),
		];
		if (absent.length > 0) {
			throw new Error(`plugin.json promises more than the code sets up: ${absent.join(", ")} was never called.`);
		}
		if (typeof module.check === "function") {
			await (module.check as (value: typeof api) => Awaitable<unknown>)(api);
		}
		if (failing) {
			return;
		}
		post({ t: "ready" });
		const queued = waiting ?? [];
		waiting = undefined;
		queued.forEach(receive);
	});
	return message => {
		if (waiting && message.t !== "stop") {
			waiting.push(message);
		} else {
			receive(message);
		}
	};
}

process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
// The window is gone, closed or crashed: a plugin never outlives it.
process.on("disconnect", () => process.exit(0));

let handle: ((message: ToPlugin) => void) | undefined;
process.on("message", (message: ToPlugin) => {
	if (message.t === "ping") {
		post({ t: "pong", n: message.n, rss: process.memoryUsage().rss });
	} else if (message.t === "init") {
		handle ??= start(message);
	} else {
		handle?.(message);
	}
});
