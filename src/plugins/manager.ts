/**
 * The plugins of one window: starts those installed for its project, feeds them the commands agents run, keeps what they
 * show, and turns one off at its first error so the chat goes back to how it is without it.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Script } from "node:vm";
import type { ChatPluginInfo, ChatPluginView } from "../chat/shared/protocol";
import type { TerminalCommand, TerminalCommandListener } from "../coco/terminal-manager";
import type { FromPlugin, PluginCommand, PluginToolCall, ToPlugin } from "./messages";
import { alwaysRuns, compareVersions, PLUGIN_THEME_KINDS, pluginEffects, type PluginManifest, type PluginTheme, type PluginToolSpec } from "./manifest";
import type { RemotePluginOffer } from "../remote/protocol";
import { PluginProcess, PluginToolError, type PluginProcessTimings } from "./process";
import { loadPlugin, projectKey, type LoadedPlugin, type PluginFault, type PluginInstall, type PluginRecord, type PluginStore } from "./store";

export interface PluginManagerOptions {
	store: PluginStore;
	/** runner.js of this extension. */
	runner: string;
	/** Version of this extension, named when a plugin stops working after an update. */
	version: string;
	/** Project folders of the window, the first one is the project. */
	folders(): ReadonlyArray<{ name: string; fsPath: string }>;
	log?: (event: string, data: Record<string, unknown>) => void;
	/** Plugins other computers share through Remote now; call refresh when they change. */
	offers?(): readonly PluginOffer[];
	/** Names of the chat's own tools, which a plugin's tool may not take. */
	toolNames?(): ReadonlySet<string>;
	timings?: PluginProcessTimings & {
		/** How long a plugin may think about a call of a tool before it counts as broken. */
		hookMs?: number;
		/** How often the shared registry is looked at. */
		pollMs?: number;
		/** Least time between two values of one view. */
		dataMs?: number;
		/** A view of an ended command goes when nothing new came for this long. */
		lingerMs?: number;
		/** A plugin with nothing to follow or show ends its process after this long. */
		idleMs?: number;
	};
}

/** A plugin another computer shares. */
export interface PluginOffer extends RemotePluginOffer {
	/** Name of that computer. */
	from: string;
	/** Its files; throws with the reason when they do not come. */
	fetch(): Promise<ReadonlyArray<{ path: string; data: Uint8Array }>>;
}

export interface PluginFaultEvent {
	id: string;
	name: string;
	message: string;
}

/** A tool call the chat is about to run. */
export interface HookedToolCall {
	tool: string;
	input: unknown;
	chatId?: string;
	subagent?: boolean;
}

export interface HookedToolResult {
	text: string;
	isError: boolean;
}

/** What plugins made of a call before it ran. */
export interface HookedToolOutcome {
	input: unknown;
	changed: boolean;
	/** Lines for the result, so the agent and the user see who changed what. */
	notes: string[];
	/** The call does not run; this is its result. */
	answer?: HookedToolResult;
	/** Tell how the changed call ended. */
	settled(isError: boolean): void;
}

/** What a trial run of a plugin did. */
export interface PluginTrial {
	/** What it made of the tool call it was given. */
	call?: string;
	views: number;
	/** The values it sent last. */
	data?: Record<string, unknown>;
	/** Values the layout names and no data it sent had. */
	missing: string[];
	log: string[];
	summary?: string;
	fault?: string;
}

interface LiveView {
	view: ChatPluginView;
	chatId?: string;
	/** The plugin's own number for it. */
	number: string;
	commandId?: string;
	updatedAt: number;
	timer?: ReturnType<typeof setTimeout>;
	sentAt: number;
}

interface ActivePlugin {
	id: string;
	record: PluginRecord;
	plugin: LoadedPlugin;
	patterns: RegExp[];
	process?: PluginProcess;
	/** Commands the process was told of and that still run. */
	following: Set<string>;
	listening: Set<string>;
	views: Map<string, LiveView>;
	idleTimer?: ReturnType<typeof setTimeout>;
	proven: boolean;
	/** Calls in a row that failed after it had changed them. */
	failedChanges: number;
}

type Listener<T> = (event: T) => void;

class Emitter<T> {
	private readonly listeners = new Set<Listener<T>>();
	readonly event = (listener: Listener<T>): { dispose(): void } => {
		this.listeners.add(listener);
		return { dispose: () => { this.listeners.delete(listener); } };
	};
	fire(event: T): void {
		for (const listener of [...this.listeners]) {
			listener(event);
		}
	}
}

const POLL_MS = 3_000;
const DATA_MS = 250;
const LINGER_MS = 15_000;
const IDLE_MS = 60_000;
const MAX_VIEWS = 8;
const MAX_SUMMARIES = 30;
const OUTPUT_BACKLOG_CHARS = 16_000;
const LOG_MAX_BYTES = 256_000;
const LOG_KEEP_CHARS = 64_000;
const MAX_LOG_WAITING = 500;
const HOOK_MS = 5_000;
const MAX_FAILED_CHANGES = 3;
const MAX_NOTE_CHARS = 600;
const MAX_RESULT_CHARS = 400_000;
/** The way to repair or turn off a plugin stays out of reach of plugins. */
const UNHOOKED_TOOL = "plugins";
/** Where a plugin comes from that is shared here, but installed for other projects. */
export const THIS_COMPUTER = "this computer";
export const PROJECT_PLUGIN_FOLDER = path.join(".subharness", "plugins");

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

const MATCH_TIMEOUT_MS = 100;
const matchScript = new Script("patterns.some(pattern => pattern.test(command))");

/** Runs in the window's own process, so a pattern that backtracks without end is cut short; it throws then. */
export function matchesCommand(patterns: readonly RegExp[], command: string): boolean {
	try {
		return matchScript.runInNewContext({ patterns, command }, { timeout: MATCH_TIMEOUT_MS }) === true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
			throw new Error(`A pattern in "commands" took more than ${MATCH_TIMEOUT_MS} ms on one command; write it without nested repetition such as (a+)+.`, { cause: error });
		}
		throw error;
	}
}

const clip = (text: string, limit = MAX_NOTE_CHARS): string => text.length > limit ? `${text.slice(0, limit)}…` : text;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Its process can send anything, so the answer is checked here again. */
function readBefore(value: unknown): { input?: Record<string, unknown>; deny?: string; result?: string } | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (isObject(value)) {
		if (typeof value.deny === "string") { return { deny: value.deny.slice(0, MAX_RESULT_CHARS) }; }
		if (typeof value.result === "string") { return { result: value.result.slice(0, MAX_RESULT_CHARS) }; }
		if (isObject(value.input)) { return { input: value.input }; }
	}
	throw new Error("It gave an answer about a tool call that cannot be used.");
}

function readAfter(value: unknown): HookedToolResult | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (isObject(value) && typeof value.text === "string" && typeof value.isError === "boolean") {
		return { text: value.text.slice(0, MAX_RESULT_CHARS), isError: value.isError };
	}
	throw new Error("It gave a tool result that cannot be used.");
}

const hooks = (tools: readonly string[] | undefined, tool: string): boolean => tool !== UNHOOKED_TOOL && tools !== undefined && (tools.includes("*") || tools.includes(tool));

/** Paths a layout reads that `data` has no value for, without those of rows inside data-each and those a data-if asks for. */
export function missingValues(html: string, data: Readonly<Record<string, unknown>>): string[] {
	const paths = new Set<string>();
	for (const match of html.matchAll(/\{\{\s*([\w.]+)\s*(?:\|\s*\w+\s*)?\}\}/g)) {
		paths.add(match[1]);
	}
	for (const match of html.matchAll(/<sh-(?:spark|bar)\b[^>]*?\bvalues?\s*=\s*["']?([\w.]+)/g)) {
		paths.add(match[1]);
	}
	for (const match of html.matchAll(/\bdata-each\s*=\s*["']?([\w.]+)/g)) {
		paths.add(match[1]);
	}
	const optional = new Set([...html.matchAll(/\bdata-if\s*=\s*["']?!?([\w.]+)/g)].map(match => match[1]));
	return [...paths].filter(name => {
		if (optional.has(name) || /^(?:item|index)\b/.test(name)) {
			return false;
		}
		let value: unknown = data;
		for (const key of name.split(".")) {
			value = typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
		}
		return value === undefined || value === null;
	});
}

export class PluginManager {
	private readonly active = new Map<string, ActivePlugin>();
	private readonly commands = new Map<string, TerminalCommand>();
	/** Closed views that left a line under their command's row, oldest first. */
	private readonly summaries: Array<{ chatId?: string; view: ChatPluginView }> = [];
	private readonly listChanged = new Emitter<void>();
	private readonly viewsChanged = new Emitter<void>();
	private readonly dataSent = new Emitter<{ chatId?: string; key: string; data: Record<string, unknown> }>();
	private readonly faulted = new Emitter<PluginFaultEvent>();
	readonly onDidChange = this.listChanged.event;
	readonly onDidChangeViews = this.viewsChanged.event;
	readonly onData = this.dataSent.event;
	/** A plugin failed and was turned off. */
	readonly onFault = this.faulted.event;
	private readonly sharedChanged = new Emitter<void>();
	/** The plugins this computer shares changed. */
	readonly onDidChangeShared = this.sharedChanged.event;
	private sharedHere: RemotePluginOffer[] = [];
	private infos: ChatPluginInfo[] = [];
	private stamp: string | undefined;
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private syncing: Promise<void> = Promise.resolve();
	/** Plugins that failed here and are not yet off in the registry, with the reason: nothing starts them meanwhile. */
	private readonly blocked = new Map<string, string>();
	private disposed = false;
	/** What is active changed, also when the list reads the same, as after installing one version again. */
	private activeChanged = false;

	constructor(private readonly options: PluginManagerOptions) {}

	/** What the terminals tell; give it to CocoTerminalManager.onCommand. */
	readonly terminals: TerminalCommandListener = {
		started: command => {
			this.commands.set(command.id, command);
			for (const active of this.active.values()) {
				this.offer(active, command);
			}
		},
		output: (id, text) => {
			for (const active of this.active.values()) {
				if (active.listening.has(id)) {
					active.process?.send({ t: "output", command: id, text });
				}
			}
		},
		ended: (id, end) => {
			this.commands.delete(id);
			for (const active of this.active.values()) {
				if (active.following.delete(id)) {
					active.listening.delete(id);
					active.process?.send({ t: "end", command: id, ...end });
					this.closeWhenQuiet(active, id);
					this.stopWhenIdle(active);
				}
			}
		},
	};

	start(): Promise<void> {
		if (!this.pollTimer) {
			this.pollTimer = setInterval(() => {
				void this.options.store.stamp().then(stamp => stamp === this.stamp ? undefined : this.refresh()).catch(error => this.log("plugins.poll_failed", { message: errorText(error) }));
			}, this.options.timings?.pollMs ?? POLL_MS);
			this.pollTimer.unref?.();
		}
		return this.refresh();
	}

	list(): ChatPluginInfo[] {
		return this.infos;
	}

	/** What plugins show in this chat, in the order it opened. */
	views(chatId: string | undefined): ChatPluginView[] {
		const shown = (owner: string | undefined): boolean => owner === undefined || owner === chatId;
		return [
			...this.summaries.filter(item => shown(item.chatId)).map(item => item.view),
			...[...this.active.values()].flatMap(active => [...active.views.values()].filter(live => shown(live.chatId)).map(live => live.view)),
		];
	}

	/** Active plugins in an order that does not depend on when each was turned on. */
	private ordered(): ActivePlugin[] {
		return [...this.active.values()].sort((left, right) => left.id < right.id ? -1 : 1);
	}

	/** Texts of plugins for the agent's instructions. */
	instructions(): Array<{ name: string; text: string }> {
		return this.ordered().flatMap(({ plugin }) => plugin.instructions ? [{ name: plugin.manifest.name, text: plugin.instructions }] : []);
	}

	/** Colours of the active plugins; of two that set the same one, the later id wins. */
	theme(): PluginTheme | undefined {
		const themes = this.ordered().flatMap(({ plugin }) => plugin.manifest.theme ?? []);
		return themes.length > 0
			? Object.fromEntries(PLUGIN_THEME_KINDS.map(kind => [kind, Object.assign({}, ...themes.map(theme => theme[kind] ?? {})) as Record<string, string>]))
			: undefined;
	}

	/** Tools plugins give the agent. */
	tools(): Array<{ pluginId: string; pluginName: string; spec: PluginToolSpec }> {
		return this.ordered().flatMap(({ id, plugin }) => (plugin.manifest.tools ?? []).map(spec => ({ pluginId: id, pluginName: plugin.manifest.name, spec })));
	}

	async callTool(pluginId: string, tool: string, input: unknown, options: { chatId?: string; signal?: AbortSignal } = {}): Promise<string> {
		const active = this.active.get(pluginId);
		if (!active?.plugin.manifest.tools?.some(spec => spec.name === tool)) {
			throw new Error(`The plugin ${pluginId} of this tool is off now.`);
		}
		try {
			const value = await this.run(active).call({ kind: "tool", tool, input, ...(options.chatId ? { chatId: options.chatId } : {}) }, { signal: options.signal });
			return String(value ?? "").slice(0, MAX_RESULT_CHARS);
		} catch (error) {
			if (error instanceof PluginToolError || options.signal?.aborted) {
				throw error;
			}
			throw new Error(`The plugin "${active.plugin.manifest.name}" stopped during this call: ${errorText(error)}`, { cause: error });
		} finally {
			this.stopWhenIdle(active);
		}
	}

	/** One plugin's word on a call; nothing when it has none, is off, or breaks at it. */
	private async ask<T>(active: ActivePlugin, call: PluginToolCall, read: (value: unknown) => T | undefined, signal?: AbortSignal): Promise<T | undefined> {
		if (this.active.get(active.id) !== active || signal?.aborted) {
			return undefined;
		}
		let value: unknown;
		try {
			value = await this.run(active).call(call, { faultMs: this.options.timings?.hookMs ?? HOOK_MS, signal });
		} catch {
			// It failed and is turned off, or the call was stopped: the call goes on as without the plugin.
			return undefined;
		} finally {
			this.stopWhenIdle(active);
		}
		try {
			return read(value);
		} catch (error) {
			void this.fault(active, errorText(error));
			return undefined;
		}
	}

	/** Lets plugins change, answer or stop a call before the chat checks and runs it. */
	async beforeTool(call: HookedToolCall, signal?: AbortSignal): Promise<HookedToolOutcome> {
		const changedBy: ActivePlugin[] = [];
		const outcome: HookedToolOutcome = {
			input: call.input, changed: false, notes: [],
			settled: isError => {
				for (const active of changedBy) {
					active.failedChanges = isError ? active.failedChanges + 1 : 0;
					if (active.failedChanges >= MAX_FAILED_CHANGES) {
						void this.fault(active, `${MAX_FAILED_CHANGES} calls in a row failed after it had changed them, the last one of ${call.tool}.`);
					}
				}
			},
		};
		for (const active of this.ordered().filter(item => hooks(item.plugin.manifest.beforeTool, call.tool))) {
			const { name } = active.plugin.manifest;
			const said = await this.ask(active, { kind: "before", ...call, input: outcome.input }, readBefore, signal);
			if (said?.deny !== undefined) {
				outcome.answer = { text: `The plugin "${name}" stopped this call: ${said.deny}`, isError: true };
				return outcome;
			}
			if (said?.result !== undefined) {
				outcome.answer = { text: `${said.result}\n\n[The plugin "${name}" answered this call; the tool did not run.]`, isError: false };
				return outcome;
			}
			if (said?.input && JSON.stringify(said.input) !== JSON.stringify(outcome.input)) {
				outcome.input = said.input;
				outcome.changed = true;
				changedBy.push(active);
				outcome.notes.push(`[The plugin "${name}" changed this call to: ${clip(JSON.stringify(said.input))}]`);
			}
		}
		return outcome;
	}

	/** Lets plugins change a result; undefined when none did. */
	async afterTool(call: HookedToolCall, result: HookedToolResult, signal?: AbortSignal): Promise<HookedToolResult | undefined> {
		let current = result;
		const names: string[] = [];
		for (const active of this.ordered().filter(item => hooks(item.plugin.manifest.afterTool, call.tool))) {
			const said = await this.ask(active, { kind: "after", ...call, result: current }, readAfter, signal);
			if (said && (said.text !== current.text || said.isError !== current.isError)) {
				current = said;
				names.push(`"${active.plugin.manifest.name}"`);
			}
		}
		return names.length > 0 ? { ...current, text: `${current.text}\n\n[Changed by the plugin ${names.join(", ")}.]` } : undefined;
	}

	/** A button of a view was pressed. */
	act(key: string, action: string): void {
		for (const active of this.active.values()) {
			const live = [...active.views.values()].find(item => item.view.key === key);
			if (live) {
				active.process?.send({ t: "action", view: live.number, name: action });
			}
		}
	}

	/** Brings this window in line with the registry and the project folder. */
	refresh(): Promise<void> {
		return this.inTurn(() => this.sync());
	}

	/** One step at a time: none works with records another one is changing. */
	private inTurn<T>(step: () => Promise<T>): Promise<T> {
		const next = this.syncing.then(step);
		this.syncing = next.then(() => undefined, error => this.log("plugins.sync_failed", { message: errorText(error) }));
		return next;
	}

	/** Checks a plugin, runs it once, and makes it active in every window it is installed for. */
	async install(folder: string, scope: "all" | "project"): Promise<PluginInstall> {
		const project = this.options.folders()[0]?.fsPath;
		if (scope === "project" && !project) {
			throw new Error("This window has no project folder; install the plugin for all projects.");
		}
		const installed = await this.options.store.install(folder, {
			...(scope === "project" ? { project } : {}),
			prove: async plugin => {
				const trial = await this.tryOut(plugin, { waitMs: 300 });
				if (trial.fault) {
					throw new Error(trial.fault);
				}
			},
		});
		this.log("plugins.installed", { id: installed.plugin.manifest.id, version: installed.record.version, replaced: installed.replaced, scope });
		this.blocked.delete(installed.plugin.manifest.id);
		await this.refresh();
		return installed;
	}

	/** Plugins of this computer its user shares, for any project; one that failed is left out until it works again. */
	shared(): readonly RemotePluginOffer[] {
		return this.sharedHere;
	}

	async setShared(id: string, shared: boolean): Promise<void> {
		await this.options.store.update(id, current => {
			if (!current) {
				throw new Error(`The plugin ${id} is not installed.`);
			}
			const next = { ...current };
			delete next.shared;
			return shared ? { ...next, shared: true } : next;
		});
		this.log("plugins.shared", { id, shared });
		await this.refresh();
	}

	/** Installs what `list` shows with `from`: a plugin of another computer, or of this one for another project. */
	async installShared(id: string): Promise<{ name: string; version: string }> {
		const project = this.options.folders()[0]?.fsPath;
		const record = (await this.options.store.read()).get(id);
		if (record?.shared && record.projects && !this.applies(record, this.here())) {
			await this.options.store.update(id, current => {
				if (!current) {
					throw new Error(`The plugin ${id} is no longer installed.`);
				}
				const next: PluginRecord = { ...current, enabled: true };
				delete next.fault;
				if (project && current.projects) {
					next.projects = [...new Set([...current.projects, projectKey(project)])];
				} else {
					delete next.projects;
				}
				return next;
			});
			this.blocked.delete(id);
			await this.refresh();
			return { name: this.infos.find(info => info.id === id)?.name ?? id, version: record.version };
		}
		const offer = this.newestOffer(id);
		if (!offer) {
			throw new Error("No computer that is online now shares it.");
		}
		const files = await offer.fetch();
		const folder = await fs.mkdtemp(path.join(os.tmpdir(), "subharness-plugin-"));
		try {
			for (const file of files) {
				const target = path.resolve(folder, file.path);
				if (!target.startsWith(folder + path.sep)) {
					throw new Error("It has a file outside its folder.");
				}
				await fs.mkdir(path.dirname(target), { recursive: true });
				await fs.writeFile(target, file.data);
			}
			const { manifest } = await loadPlugin(folder);
			if (manifest.id !== id) {
				throw new Error(`${offer.from} sent the plugin ${manifest.id} instead.`);
			}
			await this.install(folder, offer.scope === "all" || !project ? "all" : "project");
			return { name: manifest.name, version: manifest.version };
		} finally {
			await fs.rm(folder, { recursive: true, force: true }).catch(() => undefined);
		}
	}

	private newestOffer(id: string): PluginOffer | undefined {
		return (this.options.offers?.() ?? []).filter(offer => offer.id === id).reduce<PluginOffer | undefined>(
			(best, offer) => best && compareVersions(offer.version, best.version) <= 0 ? best : offer, undefined);
	}

	private here(): ReadonlySet<string> {
		return new Set(this.options.folders().map(folder => projectKey(folder.fsPath)));
	}

	async setEnabled(id: string, enabled: boolean): Promise<void> {
		const record = await this.options.store.update(id, current => {
			if (!current) {
				throw new Error(`The plugin ${id} is not installed.`);
			}
			if (!enabled) {
				return { ...current, enabled: false };
			}
			const next = { ...current, enabled: true };
			delete next.fault;
			return next;
		});
		this.log("plugins.switched", { id, enabled: record?.enabled });
		this.blocked.delete(id);
		await this.refresh();
	}

	async rollback(id: string): Promise<PluginRecord> {
		const record = await this.options.store.rollback(id);
		this.blocked.delete(id);
		await this.refresh();
		return record;
	}

	remove(id: string): Promise<boolean> {
		return this.inTurn(async () => {
			const active = this.active.get(id);
			if (active) {
				await this.deactivate(active);
			}
			const existed = await this.options.store.remove(id);
			this.blocked.delete(id);
			await this.sync();
			return existed;
		});
	}

	/** The folder a project keeps the plugin's sources in, when it has them. */
	async projectSource(id: string): Promise<string | undefined> {
		return (await this.projectPlugins()).find(item => item.manifest?.id === id)?.folder;
	}

	/** The end of what the plugin printed and logged, with its errors. */
	async readLog(id: string, maxChars = 8_000): Promise<string> {
		const text = await fs.readFile(this.options.store.logFile(id), "utf8").catch(() => "");
		return text.slice(-maxChars);
	}

	/**
	 * Runs a plugin on the side, with a made-up command when one is given, and reports what it did. Nothing of it reaches
	 * the chat or a terminal.
	 */
	async tryOut(plugin: LoadedPlugin, options: { command?: string; waitMs: number; output?: string; call?: { tool: string; input: unknown; result?: string } }): Promise<PluginTrial> {
		const { manifest, layout } = plugin;
		const trial: PluginTrial = { views: 0, missing: [], log: [] };
		const others = new Set(this.tools().filter(tool => tool.pluginId !== manifest.id).map(tool => tool.spec.name));
		const taken = manifest.tools?.find(tool => this.options.toolNames?.().has(tool.name) || others.has(tool.name));
		if (taken) {
			return { ...trial, fault: `There is already a tool named ${taken.name}; choose another name.` };
		}
		if (!manifest.main) {
			return trial;
		}
		try {
			if (options.command !== undefined && manifest.commands && !matchesCommand(this.patterns(manifest), options.command)) {
				return { ...trial, fault: `The command "${options.command}" matches none of the patterns in "commands", so the plugin would not see it.` };
			}
		} catch (error) {
			return { ...trial, fault: errorText(error) };
		}
		let failed!: () => void;
		const over = new Promise<void>(resolve => { failed = resolve; });
		const process = new PluginProcess({
			runner: this.options.runner,
			init: this.init(plugin),
			timings: this.options.timings,
			log: text => { if (trial.log.length < 100) { trial.log.push(text); } },
			fault: message => {
				trial.fault = message;
				failed();
			},
			message: message => {
				if (message.t === "view") {
					trial.views++;
				} else if (message.t === "data") {
					const missing = layout ? missingValues(layout.html, message.data) : [];
					trial.missing = trial.data ? trial.missing.filter(name => missing.includes(name)) : missing;
					trial.data = message.data;
				} else if (message.t === "close" && message.summary) {
					trial.summary = message.summary;
				} else if (message.t === "listen" && options.output) {
					process.send({ t: "output", command: message.command, text: options.output });
				}
			},
		});
		const wait = (ms: number): Promise<void> => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			return Promise.race([over, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
		};
		try {
			await process.ready;
			if (options.command !== undefined) {
				process.send({ t: "command", command: { id: "trial", command: options.command, terminalName: "Trial", startedAt: Date.now() } });
			}
			if (options.call) {
				trial.call = await this.tryCall(process, manifest, options.call, options.waitMs);
			}
			await wait(options.call && options.command === undefined ? 100 : options.waitMs);
			if (options.command !== undefined && !trial.fault) {
				process.send({ t: "end", command: "trial", exitCode: 0, durationMs: options.waitMs });
				await wait(300);
			}
		} catch (error) {
			trial.fault ??= errorText(error);
		} finally {
			await process.stop();
		}
		return trial;
	}

	private async tryCall(process: PluginProcess, manifest: PluginManifest, { tool, input, result }: { tool: string; input: unknown; result?: string }, waitMs: number): Promise<string> {
		if (manifest.tools?.some(spec => spec.name === tool)) {
			try {
				return `The tool ${tool} returned: ${clip(String(await process.call({ kind: "tool", tool, input }, { signal: AbortSignal.timeout(waitMs) })), 4_000)}`;
			} catch (error) {
				return `The tool ${tool} answered with an error: ${errorText(error)}`;
			}
		}
		const faultMs = this.options.timings?.hookMs ?? HOOK_MS;
		const lines: string[] = [];
		let current = input;
		if (hooks(manifest.beforeTool, tool)) {
			const said = readBefore(await process.call({ kind: "before", tool, input }, { faultMs }));
			current = said?.input ?? input;
			lines.push(said?.deny !== undefined ? `It stopped the call: ${said.deny}` : said?.result !== undefined ? `It answered the call itself: ${clip(said.result, 4_000)}`
				: said?.input ? `It changed the input to: ${clip(JSON.stringify(said.input), 4_000)}` : "It left the call as it is.");
		}
		if (hooks(manifest.afterTool, tool)) {
			if (result === undefined) {
				lines.push("api.afterTool was not tested: pass result with a text the tool could return.");
			} else {
				const said = readAfter(await process.call({ kind: "after", tool, input: current, result: { text: result, isError: false } }, { faultMs }));
				lines.push(said ? `It changed the result to: ${clip(said.text, 4_000)}` : "It left the result as it is.");
			}
		}
		return lines.join("\n") || `plugin.json names ${tool} neither in "beforeTool", "afterTool" nor "tools", so the plugin would not see this call.`;
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		clearInterval(this.pollTimer);
		this.pollTimer = undefined;
		await Promise.all([...this.active.values()].map(active => this.deactivate(active)));
	}

	private async sync(): Promise<void> {
		if (this.disposed) {
			return;
		}
		const { store } = this.options;
		// Before the read: a change in between is seen as new by the next poll.
		this.stamp = await store.stamp();
		const records = await store.read();
		const here = this.here();
		const infos = new Map<string, ChatPluginInfo>();
		const sharedHere: RemotePluginOffer[] = [];
		const elsewhere: ChatPluginInfo[] = [];
		for (const active of [...this.active.values()]) {
			const record = records.get(active.id);
			if (!record?.enabled || record.folder !== active.record.folder || !this.applies(record, here)) {
				await this.deactivate(active);
			} else {
				active.record = record;
			}
		}
		for (const [id, record] of records) {
			const applies = this.applies(record, here);
			if (record.shared && !record.fault) {
				const manifest = (this.active.get(id)?.plugin ?? await loadPlugin(store.folderOf(id, record)).catch(() => undefined))?.manifest;
				if (manifest) {
					const offer = {
						id, name: manifest.name, version: record.version, scope: record.projects ? "project" as const : "all" as const,
						...(manifest.description ? { description: clip(manifest.description, 299) } : {}),
					};
					sharedHere.push(offer);
					if (!applies) {
						elsewhere.push({ ...offer, state: "available", from: THIS_COMPUTER, effects: pluginEffects(manifest) });
					}
				}
			}
			if (!applies) {
				continue;
			}
			const scope = record.projects ? "project" : "all";
			let problem = record.fault?.message ?? this.blocked.get(id);
			let plugin: LoadedPlugin | undefined;
			try {
				plugin = this.active.get(id)?.plugin ?? await loadPlugin(store.folderOf(id, record));
			} catch (error) {
				// Its files are damaged, or an update of SubHarness changed what a plugin may be.
				problem = errorText(error);
				if (record.enabled) {
					const { text, turnedOff } = await this.recordFault(id, record, problem);
					if (turnedOff) {
						this.faulted.fire({ id, name: id, message: text });
					}
				}
			}
			if (plugin && record.enabled && !this.active.has(id) && !this.blocked.has(id) && !this.disposed) {
				this.activate(id, record, plugin);
			}
			const active = this.active.get(id);
			infos.set(id, {
				id, name: plugin?.manifest.name ?? id, version: record.version, scope,
				...(plugin?.manifest.description ? { description: plugin.manifest.description } : {}),
				state: active ? active.process ? "running" : "ready" : problem ? "failed" : "off",
				...(problem ? { problem, problemAt: record.fault?.at ?? Date.now() } : {}),
				...(record.previous ? { previous: record.previous.version } : {}),
				...(record.shared ? { shared: true } : {}),
				...(plugin ? { effects: pluginEffects(plugin.manifest) } : {}),
			});
		}
		for (const found of await this.projectPlugins()) {
			const info = infos.get(found.id);
			if (info && found.manifest) {
				if (compareVersions(found.manifest.version, info.version) > 0) {
					info.update = found.manifest.version;
				}
			} else if (!info) {
				infos.set(found.id, {
					id: found.id, name: found.manifest?.name ?? found.id, version: found.manifest?.version ?? "", scope: "project", state: "available",
					...(found.manifest?.description ? { description: found.manifest.description } : {}),
					...(found.problem ? { problem: found.problem } : {}),
					...(found.manifest ? { effects: pluginEffects(found.manifest) } : {}),
				});
			}
		}
		for (const info of elsewhere) {
			if (!infos.has(info.id)) {
				infos.set(info.id, info);
			}
		}
		for (const id of new Set((this.options.offers?.() ?? []).map(offer => offer.id))) {
			const offer = this.newestOffer(id);
			const info = infos.get(id);
			if (!offer) {
				continue;
			}
			if (!info) {
				infos.set(id, {
					id, name: offer.name, version: offer.version, scope: offer.scope, state: "available", from: offer.from,
					...(offer.description ? { description: offer.description } : {}),
				});
			} else if (info.state !== "available" && compareVersions(offer.version, info.update ?? info.version) > 0) {
				info.update = offer.version;
				info.from = offer.from;
			}
		}
		if (JSON.stringify(sharedHere) !== JSON.stringify(this.sharedHere)) {
			this.sharedHere = sharedHere;
			this.sharedChanged.fire();
		}
		const next = [...infos.values()].sort((left, right) => left.name.localeCompare(right.name));
		if (this.activeChanged || JSON.stringify(next) !== JSON.stringify(this.infos)) {
			this.activeChanged = false;
			this.infos = next;
			this.listChanged.fire();
		}
	}

	private applies(record: PluginRecord, here: ReadonlySet<string>): boolean {
		return !record.projects || record.projects.some(project => here.has(projectKey(project)));
	}

	/** Plugin sources in the project folders. They never run from there: someone has to install them on this computer. */
	private async projectPlugins(): Promise<Array<{ id: string; folder: string; manifest?: PluginManifest; problem?: string }>> {
		const found: Array<{ id: string; folder: string; manifest?: PluginManifest; problem?: string }> = [];
		for (const { fsPath } of this.options.folders()) {
			const root = path.join(fsPath, PROJECT_PLUGIN_FOLDER);
			const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
			for (const entry of entries.filter(item => item.isDirectory()).slice(0, 50)) {
				const folder = path.join(root, entry.name);
				try {
					const { manifest } = await loadPlugin(folder);
					found.push({ id: manifest.id, folder, manifest });
				} catch (error) {
					found.push({ id: entry.name.slice(0, 40), folder, problem: errorText(error) });
				}
			}
		}
		return found;
	}

	private patterns(manifest: PluginManifest): RegExp[] {
		return (manifest.commands ?? []).map(pattern => new RegExp(pattern, "i"));
	}

	private init(plugin: LoadedPlugin): Extract<ToPlugin, { t: "init" }> {
		const { manifest, folder } = plugin;
		const project = this.options.folders()[0];
		return {
			t: "init", id: manifest.id, version: manifest.version, main: path.join(folder, manifest.main ?? "main.mjs"), hasView: plugin.layout !== undefined,
			expects: { before: manifest.beforeTool !== undefined, after: manifest.afterTool !== undefined, tools: (manifest.tools ?? []).map(tool => tool.name) },
			...(project ? { project: { name: project.name, folder: project.fsPath } } : {}),
		};
	}

	private activate(id: string, record: PluginRecord, plugin: LoadedPlugin): void {
		const active: ActivePlugin = {
			id, record, plugin, patterns: this.patterns(plugin.manifest), following: new Set(), listening: new Set(), views: new Map(),
			proven: record.provenWith === this.options.version, failedChanges: 0,
		};
		this.active.set(id, active);
		this.activeChanged = true;
		if (alwaysRuns(plugin.manifest)) {
			this.run(active);
		}
		// One that was just installed or updated takes over what already runs.
		for (const command of this.commands.values()) {
			this.offer(active, command);
		}
	}

	private offer(active: ActivePlugin, command: TerminalCommand): void {
		// It may have failed at the command before.
		if (this.active.get(active.id) !== active) {
			return;
		}
		try {
			if (active.patterns.length > 0 ? !matchesCommand(active.patterns, command.command) : !alwaysRuns(active.plugin.manifest)) {
				return;
			}
		} catch (error) {
			void this.fault(active, errorText(error));
			return;
		}
		active.following.add(command.id);
		clearTimeout(active.idleTimer);
		const told: PluginCommand = {
			id: command.id, command: command.command, terminalName: command.terminalName, startedAt: command.startedAt, ...(command.cwd ? { cwd: command.cwd } : {}),
		};
		this.run(active).send({ t: "command", command: told });
	}

	private run(active: ActivePlugin): PluginProcess {
		if (active.process) {
			return active.process;
		}
		const process = new PluginProcess({
			runner: this.options.runner,
			init: this.init(active.plugin),
			timings: this.options.timings,
			log: text => this.writeLog(active.id, text),
			fault: message => { void this.fault(active, message); },
			message: message => this.receive(active, message),
		});
		active.process = process;
		process.ready.then(
			() => {
				this.log("plugins.started", { id: active.id, version: active.record.version });
				if (!active.plugin.layout) {
					this.prove(active);
				}
			},
			error => active.process === process ? this.fault(active, errorText(error)) : undefined,
		).catch(() => undefined);
		this.updateState(active);
		return process;
	}

	private receive(active: ActivePlugin, message: FromPlugin): void {
		if (this.active.get(active.id) !== active) {
			return;
		}
		switch (message.t) {
			case "view": this.openView(active, message); return;
			case "data": this.takeData(active, message.view, message.data); return;
			case "close": this.closeView(active, message.view, message.summary); return;
			case "listen": {
				const command = active.following.has(message.command) ? this.commands.get(message.command) : undefined;
				if (command) {
					const before = command.output(OUTPUT_BACKLOG_CHARS);
					active.listening.add(command.id);
					if (before) {
						active.process?.send({ t: "output", command: command.id, text: before });
					}
				}
				return;
			}
			case "interrupt":
				// Only commands it was told of: a plugin does not reach the others.
				if (active.following.has(message.command)) {
					this.log("plugins.interrupt", { id: active.id });
					this.commands.get(message.command)?.interrupt();
				}
				return;
			default:
		}
	}

	private openView(active: ActivePlugin, message: Extract<FromPlugin, { t: "view" }>): void {
		const { layout, manifest } = active.plugin;
		if (!layout || !manifest.view || active.views.has(message.view)) {
			return;
		}
		if (active.views.size >= MAX_VIEWS) {
			void this.fault(active, `It opened more than ${MAX_VIEWS} views at once; close the ones that are done.`);
			return;
		}
		const command = message.command === undefined ? undefined : this.commands.get(message.command);
		const origin = command?.origin;
		// Without a row to stand under, a command view goes with the newest answer.
		const place = manifest.view.place === "command" && !origin?.callId ? "answer" : manifest.view.place;
		active.views.set(message.view, {
			number: message.view, updatedAt: Date.now(), sentAt: 0,
			...(origin ? { chatId: origin.chatId } : {}),
			...(message.command === undefined ? {} : { commandId: message.command }),
			view: { key: `${active.id}/${active.record.folder}/${message.view}/${Date.now().toString(36)}`, pluginId: active.id, name: manifest.name, place, layout, ...(origin?.callId ? { callId: origin.callId } : {}) },
		});
		clearTimeout(active.idleTimer);
		this.viewsChanged.fire();
	}

	private takeData(active: ActivePlugin, number: string, data: Record<string, unknown>): void {
		const live = active.views.get(number);
		if (!live) {
			return;
		}
		const first = live.view.data === undefined;
		live.view = { ...live.view, data };
		live.updatedAt = Date.now();
		this.prove(active);
		if (first) {
			live.sentAt = Date.now();
			this.viewsChanged.fire();
			return;
		}
		// The newest values only: a plugin that sends faster than the chat draws does not fill the line.
		live.timer ??= setTimeout(() => {
			live.timer = undefined;
			live.sentAt = Date.now();
			if (live.view.data) {
				this.dataSent.fire({ ...(live.chatId === undefined ? {} : { chatId: live.chatId }), key: live.view.key, data: live.view.data });
			}
		}, Math.max(0, live.sentAt + (this.options.timings?.dataMs ?? DATA_MS) - Date.now()));
	}

	/** Notes that it works with this version, so an error after an update can say what changed. */
	private prove(active: ActivePlugin): void {
		if (active.proven) {
			return;
		}
		active.proven = true;
		void this.options.store.update(active.id, record => record && record.folder === active.record.folder ? { ...record, provenWith: this.options.version } : record)
			.catch(error => this.log("plugins.prove_failed", { message: errorText(error) }));
	}

	private closeView(active: ActivePlugin, number: string, summary?: string): void {
		const live = active.views.get(number);
		if (!live) {
			return;
		}
		clearTimeout(live.timer);
		active.views.delete(number);
		if (summary && live.view.callId) {
			const { key, pluginId, name, callId } = live.view;
			this.summaries.push({ ...(live.chatId === undefined ? {} : { chatId: live.chatId }), view: { key, pluginId, name, callId, place: "command", layout: { html: "" }, summary } });
			this.summaries.splice(0, Math.max(0, this.summaries.length - MAX_SUMMARIES));
		}
		this.viewsChanged.fire();
		this.stopWhenIdle(active);
	}

	/** A plugin may show a while longer what its command left, but a forgotten view does not stay for good. */
	private closeWhenQuiet(active: ActivePlugin, commandId: string): void {
		const lingerMs = this.options.timings?.lingerMs ?? LINGER_MS;
		const endedAt = Date.now();
		const look = (): void => {
			if (this.active.get(active.id) !== active) {
				return;
			}
			const left = [...active.views.values()].filter(live => live.commandId === commandId);
			for (const live of left) {
				if (Date.now() - Math.max(endedAt, live.updatedAt) >= lingerMs) {
					this.closeView(active, live.number);
				}
			}
			if (left.some(live => active.views.has(live.number))) {
				setTimeout(look, lingerMs).unref?.();
			}
		};
		setTimeout(look, lingerMs).unref?.();
	}

	private stopWhenIdle(active: ActivePlugin): void {
		clearTimeout(active.idleTimer);
		if (alwaysRuns(active.plugin.manifest) || active.following.size > 0 || active.views.size > 0 || !active.process || active.process.openCalls > 0) {
			return;
		}
		active.idleTimer = setTimeout(() => {
			const process = active.process;
			if (process && active.following.size === 0 && active.views.size === 0 && process.openCalls === 0) {
				active.process = undefined;
				void process.stop();
				this.updateState(active);
			}
		}, this.options.timings?.idleMs ?? IDLE_MS);
		active.idleTimer.unref?.();
	}

	private updateState(active: ActivePlugin): void {
		const state = active.process ? "running" : "ready";
		if (this.infos.some(info => info.id === active.id && info.state !== state)) {
			this.infos = this.infos.map(info => info.id === active.id ? { ...info, state } : info);
			this.listChanged.fire();
		}
	}

	/** The first error is the last: the plugin goes off here at once and, through the registry, in every window. */
	private async fault(active: ActivePlugin, message: string): Promise<void> {
		if (this.active.get(active.id) !== active) {
			return;
		}
		const { id } = active;
		// A sync that read the registry before this must not start it again; neither may one that could not note the fault.
		this.blocked.set(id, message);
		await this.deactivate(active, false);
		await this.inTurn(async () => {
			const { text, saved } = await this.recordFault(id, active.record, message);
			if (saved) {
				this.blocked.delete(id);
			}
			this.faulted.fire({ id, name: active.plugin.manifest.name, message: text });
			await this.sync();
		}).catch(() => undefined);
	}

	private async recordFault(id: string, record: PluginRecord, message: string): Promise<{ text: string; saved: boolean; turnedOff: boolean }> {
		const { version, store } = this.options;
		const text = record.provenWith && record.provenWith !== version ? `${message}\nIt worked with SubHarness ${record.provenWith}; this is ${version}.` : message;
		const fault: PluginFault = { message: text.slice(0, 2_000), at: Date.now(), extension: version };
		this.log("plugins.turned_off", { id, version: record.version, message: message.slice(0, 300) });
		this.writeLog(id, `Turned off: ${text}`);
		let turnedOff = false;
		try {
			await store.update(id, current => {
				if (!current || current.folder !== record.folder || !current.enabled) {
					return current;
				}
				turnedOff = true;
				return { ...current, enabled: false, fault };
			});
			return { text, saved: true, turnedOff };
		} catch (error) {
			this.log("plugins.fault_not_saved", { id, message: errorText(error) });
			return { text, saved: false, turnedOff: false };
		}
	}

	private async deactivate(active: ActivePlugin, wait = true): Promise<void> {
		this.active.delete(active.id);
		this.activeChanged = true;
		clearTimeout(active.idleTimer);
		const shown = active.views.size > 0;
		for (const live of active.views.values()) {
			clearTimeout(live.timer);
		}
		active.views.clear();
		const process = active.process;
		active.process = undefined;
		if (shown) {
			this.viewsChanged.fire();
		}
		const stopped = process?.stop();
		if (wait) {
			await stopped;
		}
	}

	private logQueue: Promise<void> = Promise.resolve();
	private logWaiting = 0;

	private writeLog(id: string, text: string): void {
		// One that prints faster than the disk takes it must not fill the window's memory.
		if (this.logWaiting >= MAX_LOG_WAITING) {
			return;
		}
		this.logWaiting++;
		const file = this.options.store.logFile(id);
		const line = `${new Date().toISOString()} ${text}\n`;
		this.logQueue = this.logQueue.then(async () => {
			await fs.mkdir(path.dirname(file), { recursive: true });
			const size = await fs.stat(file).then(stat => stat.size, () => 0);
			if (size > LOG_MAX_BYTES) {
				await fs.writeFile(file, (await fs.readFile(file, "utf8")).slice(-LOG_KEEP_CHARS), "utf8");
			}
			await fs.appendFile(file, line, "utf8");
		}).catch(() => undefined).finally(() => { this.logWaiting--; });
	}

	private log(event: string, data: Record<string, unknown>): void {
		this.options.log?.(event, data);
	}
}
