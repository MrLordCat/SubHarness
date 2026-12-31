/** The window's side of a plugin's process: starts it, watches that it answers, and says once why it is no use any more. */
import { fork, type ChildProcess } from "node:child_process";
import * as os from "node:os";
import type { FromPlugin, PluginToolCall, ToPlugin } from "./messages";

export interface PluginProcessTimings {
	/** Loading, activating and the plugin's own check together. */
	startMs?: number;
	pingMs?: number;
	/** Pings in a row without an answer; counted, not timed, so a computer that slept hangs nobody. */
	missedPings?: number;
	stopMs?: number;
	maxRss?: number;
}

export interface PluginProcessOptions {
	/** runner.js of this extension. */
	runner: string;
	init: Extract<ToPlugin, { t: "init" }>;
	message(message: FromPlugin): void;
	/** The process failed after it was ready; called at most once, and never after stop(). */
	fault(message: string): void;
	/** What the plugin printed or logged. */
	log(text: string): void;
	timings?: PluginProcessTimings;
}

const START_MS = 15_000;
const PING_MS = 5_000;
const MISSED_PINGS = 3;
const STOP_MS = 1_500;
const MAX_RSS = 400 * 1_048_576;
const HEAP_MB = 256;

const MESSAGE_KINDS: ReadonlySet<string> = new Set<FromPlugin["t"]>(["ready", "failed", "view", "data", "close", "listen", "interrupt", "answer", "log", "pong"]);

/** Checks what a plugin sent before anything of the window acts on it; a plugin can write to the channel itself. */
export function parseFromPlugin(value: unknown): FromPlugin | undefined {
	if (typeof value !== "object" || value === null || !MESSAGE_KINDS.has((value as { t?: string }).t ?? "")) {
		return undefined;
	}
	const message = value as Record<string, unknown>;
	const id = (field: unknown): field is string => typeof field === "string" && field.length > 0 && field.length <= 80;
	switch (message.t) {
		case "ready": return { t: "ready" };
		case "failed": return { t: "failed", message: String(message.message ?? "The plugin failed.").slice(0, 4_000) };
		case "view": return id(message.view) ? { t: "view", view: message.view, ...(id(message.command) ? { command: message.command } : {}) } : undefined;
		case "data":
			return id(message.view) && typeof message.data === "object" && message.data !== null && !Array.isArray(message.data)
				? { t: "data", view: message.view, data: message.data as Record<string, unknown> } : undefined;
		case "close": return id(message.view) ? { t: "close", view: message.view, ...(typeof message.summary === "string" && message.summary ? { summary: message.summary.slice(0, 200) } : {}) } : undefined;
		case "listen": return id(message.command) ? { t: "listen", command: message.command } : undefined;
		case "interrupt": return id(message.command) ? { t: "interrupt", command: message.command } : undefined;
		case "answer":
			return typeof message.n === "number" ? { t: "answer", n: message.n, value: message.value, ...(typeof message.error === "string" ? { error: message.error.slice(0, 4_000) } : {}) } : undefined;
		case "log": return { t: "log", text: String(message.text ?? "").slice(0, 4_000) };
		case "pong": return typeof message.n === "number" && typeof message.rss === "number" ? { t: "pong", n: message.n, rss: message.rss } : undefined;
		default: return undefined;
	}
}

function pluginEnvironment(): NodeJS.ProcessEnv {
	// The extension host's own executable is Electron; this makes it plain Node.
	const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
	delete env.NODE_OPTIONS;
	return env;
}

/** The plugin's own tool refused; the message is for the agent and no fault of the plugin. */
export class PluginToolError extends Error {}

export class PluginProcess {
	private readonly calls = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
	private callCount = 0;
	/** Settles once the plugin is active; rejects with the reason when it never got there. */
	readonly ready: Promise<void>;
	private readonly child: ChildProcess;
	private settleReady!: (error?: Error) => void;
	private isReady = false;
	private over = false;
	private stopping = false;
	private pings = 0;
	private answered = 0;
	private readonly startTimer: ReturnType<typeof setTimeout>;
	private readonly pingTimer: ReturnType<typeof setInterval>;
	private readonly exited: Promise<void>;

	constructor(private readonly options: PluginProcessOptions) {
		const timings = options.timings ?? {};
		this.ready = new Promise<void>((resolve, reject) => {
			this.settleReady = error => { if (error) { reject(error); } else { resolve(); } };
		});
		// Whoever waits hears of it; nobody waiting is no unhandled rejection of the window.
		this.ready.catch(() => undefined);
		this.child = fork(options.runner, [], {
			// Not the plugin's folder: on Windows a process keeps its working directory from being removed.
			cwd: os.homedir(), env: pluginEnvironment(), execArgv: [`--max-old-space-size=${HEAP_MB}`], silent: true,
		});
		let exit!: () => void;
		this.exited = new Promise(resolve => { exit = resolve; });
		for (const stream of [this.child.stdout, this.child.stderr]) {
			stream?.setEncoding("utf8");
			stream?.on("data", (text: string) => options.log(text.trimEnd()));
		}
		this.child.on("error", error => {
			this.fail(`Its process did not start: ${error.message}`);
			exit();
		});
		this.child.on("exit", (code, signal) => {
			exit();
			this.fail(`Its process ended by itself (${signal ? `signal ${signal}` : `code ${code}`}).`);
		});
		this.child.on("message", value => this.receive(value));
		this.startTimer = setTimeout(() => this.fail(`It did not start within ${Math.round((timings.startMs ?? START_MS) / 1_000)} seconds.`), timings.startMs ?? START_MS);
		this.pingTimer = setInterval(() => {
			if (this.pings - this.answered >= (timings.missedPings ?? MISSED_PINGS)) {
				this.fail("It stopped answering: an endless loop or a long blocking call.");
				return;
			}
			this.send({ t: "ping", n: ++this.pings });
		}, timings.pingMs ?? PING_MS);
		this.pingTimer.unref?.();
		this.send(options.init);
	}

	send(message: ToPlugin): void {
		if (!this.over && this.child.connected) {
			this.child.send(message, error => {
				if (error) {
					this.options.log(`A message did not reach the plugin: ${error.message}`);
				}
			});
		}
	}

	/** Calls that wait for an answer. */
	get openCalls(): number {
		return this.calls.size;
	}

	/**
	 * Asks the plugin about a tool call. Rejects when its process ends first. Without an answer in `faultMs` after its
	 * start it counts as broken; a call without that limit ends with `signal`.
	 */
	call(call: PluginToolCall, options: { faultMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
		if (this.over) {
			return Promise.reject(new Error("The plugin is not running."));
		}
		const n = ++this.callCount;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let abort: (() => void) | undefined;
		const answer = new Promise<unknown>((resolve, reject) => {
			this.calls.set(n, { resolve, reject });
			abort = () => {
				this.send({ t: "cancel", n });
				reject(new Error("The call was cancelled."));
			};
			options.signal?.addEventListener("abort", abort, { once: true });
			const { faultMs } = options;
			if (faultMs !== undefined) {
				this.ready.then(() => {
					if (this.calls.has(n)) {
						timer = setTimeout(() => this.fail(`It did not answer about a call of ${call.tool} within ${faultMs / 1_000} seconds.`), faultMs);
					}
				}, () => undefined);
			}
		});
		this.send({ t: "call", n, call });
		if (options.signal?.aborted) {
			abort?.();
		}
		return answer.finally(() => {
			this.calls.delete(n);
			clearTimeout(timer);
			if (abort) {
				options.signal?.removeEventListener("abort", abort);
			}
		});
	}

	/** Lets the plugin clean up for a moment, then ends its process. */
	async stop(): Promise<void> {
		if (!this.over) {
			this.send({ t: "stop" });
			this.stopping = true;
			this.finish(new Error("The plugin was stopped."));
		}
		const timer = setTimeout(() => this.child.kill("SIGKILL"), this.options.timings?.stopMs ?? STOP_MS);
		await this.exited;
		clearTimeout(timer);
	}

	private receive(value: unknown): void {
		const message = parseFromPlugin(value);
		if (!message || this.over) {
			return;
		}
		switch (message.t) {
			case "ready":
				this.isReady = true;
				clearTimeout(this.startTimer);
				this.settleReady();
				return;
			case "failed":
				this.fail(message.message);
				return;
			case "pong":
				this.answered = Math.max(this.answered, message.n);
				if (message.rss > (this.options.timings?.maxRss ?? MAX_RSS)) {
					this.fail(`It uses ${Math.round(message.rss / 1_048_576)} MB of memory.`);
				}
				return;
			case "answer":
				if (message.error === undefined) {
					this.calls.get(message.n)?.resolve(message.value);
				} else {
					this.calls.get(message.n)?.reject(new PluginToolError(message.error));
				}
				return;
			case "log":
				this.options.log(message.text);
				return;
			default:
				this.options.message(message);
		}
	}

	private fail(message: string): void {
		if (this.over || this.stopping) {
			return;
		}
		const wasReady = this.isReady;
		this.finish(new Error(message));
		this.child.kill("SIGKILL");
		if (wasReady) {
			this.options.fault(message);
		}
	}

	private finish(error: Error): void {
		this.over = true;
		clearTimeout(this.startTimer);
		clearInterval(this.pingTimer);
		for (const call of this.calls.values()) {
			call.reject(error);
		}
		if (!this.isReady) {
			this.settleReady(error);
		}
	}
}
