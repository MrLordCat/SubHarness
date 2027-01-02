import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { TerminalTextCleaner } from "./terminal-text";

export interface CocoTerminalHost {
	createTerminal(options: vscode.TerminalOptions): vscode.Terminal;
	onDidChangeTerminalShellIntegration: vscode.Event<vscode.TerminalShellIntegrationChangeEvent>;
	onDidStartTerminalShellExecution: vscode.Event<vscode.TerminalShellExecutionStartEvent>;
	onDidEndTerminalShellExecution: vscode.Event<vscode.TerminalShellExecutionEndEvent>;
	onDidCloseTerminal: vscode.Event<vscode.Terminal>;
}

/** Where a command came from: the chat and the tool call that started it. */
export interface TerminalCommandOrigin {
	chatId: string;
	/** Absent for a subagent's command, whose call is not a row of the chat. */
	callId?: string;
}

/** A command an agent started, for those who follow it while it runs. */
export interface TerminalCommand {
	readonly id: string;
	readonly command: string;
	readonly terminalName: string;
	readonly startedAt: number;
	readonly cwd?: string;
	readonly origin?: TerminalCommandOrigin;
	/** The end of the output so far. */
	output(maxChars: number): string;
	/** Ctrl+C, while the command still runs. */
	interrupt(): void;
}

export interface TerminalCommandListener {
	started(command: TerminalCommand): void;
	output?(id: string, text: string): void;
	ended(id: string, end: { exitCode?: number; durationMs: number }): void;
}

interface Command {
	/** Set once the command was announced to the listeners. */
	id?: string;
	text: string;
	mode: "sync" | "async" | "background";
	startedAt: number;
	endedAt?: number;
	lastOutputAt?: number;
	promptSuppressed?: boolean;
	/** The sync wait ended while the command still ran; with no output for a while the terminal counts as hung. */
	waitExpired?: boolean;
	/** The shell reported a start for this command (or for the execution adopted in its place). */
	started?: boolean;
	/** Characters the shell received in front of the command (input left at the prompt). */
	strayInput?: string;
	execution: vscode.TerminalShellExecution;
	output: string;
	truncated: boolean;
	state: "running" | "completed" | "closed";
	exitCode?: number;
	done: Promise<void>;
	finish: () => void;
	drain: Promise<void>;
	drainPending?: boolean;
	drainTimedOut?: boolean;
	outputError?: string;
}

interface Session {
	/** The chat or subagent run whose runs reuse this terminal. */
	owner?: string;
	id: string;
	terminal: vscode.Terminal;
	closed: boolean;
	starting: boolean;
	busy?: vscode.TerminalShellExecution;
	busySince?: number;
	command?: Command;
	/** Directory the terminal was created in; used until shell integration reports one. */
	createdCwd?: string;
	/** Directory reported by the last shell execution. */
	lastCwd?: string;
	/** The one-time preparation command (see shellPrepareCommand) was sent. */
	prepared?: boolean;
	/** The terminal was shown once because shell integration did not activate while hidden. */
	shown?: boolean;
}

export interface CocoTerminalRunInput {
	/** Owner whose idle terminals may be reused. */
	owner?: string;
	/** Label used for newly created terminals. */
	ownerLabel?: string;
	command: string;
	terminalId?: string;
	newTerminal?: boolean;
	cwd?: string;
	mode?: "sync" | "async" | "background";
	timeoutMs?: number;
	maxChars?: number;
	origin?: TerminalCommandOrigin;
	/** Runs right before the command is sent, with the process of its shell. */
	beforeSend?: (shellProcess: Thenable<number | undefined>) => Promise<void>;
	/** Called once the command was sent; `done` settles when it ends or its terminal closes, also after run() was cancelled. */
	onSent?: (done: Promise<void>) => void;
}

export interface CocoTerminalSnapshot {
	terminalId: string;
	terminalName: string;
	state: "ready" | "running" | "waiting for input" | "completed" | "closed";
	startedAt?: number;
	durationMs?: number;
	exitCode?: number;
	output: string;
	truncated: boolean;
	outputError?: string;
	/** The shell has not started the command several seconds after it was sent (for example a `>>` continuation prompt). */
	notStarted?: boolean;
	/** Leading input the shell received before this command; its first statement probably failed. */
	strayInput?: string;
	/** The command ended, and the last of its output is still on the way. */
	draining?: boolean;
}

const OUTPUT_LIMIT = 128_000;
/** How long a sent command may go without a start event before the snapshot reports it as not started. */
const NOT_STARTED_MS = 5_000;
/** Time for the shell to process the prompt-clearing key sequence before the command is sent. */
export const CLEAR_INPUT_SETTLE_MS = 150;

/**
 * PowerShell reports each command line to VS Code through the console, in the console code page. In a legacy
 * code page (437, 850, 1252...) every character outside it arrives as "?", VS Code then cannot match the
 * reported line to executeCommand, and the command never completes for the extension. UTF-8 also lets
 * native tools (git, rg) print non-ASCII text intact. ASCII only, so this command itself always matches.
 */
export const POWERSHELL_UTF8_COMMAND = "$OutputEncoding = [Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)";

/**
 * The UTF-8 setup plus PSReadLine bindings. The first binding gives us a layout-independent key (Ctrl+Shift+F12)
 * that empties the prompt line, so VS Code's prompt model sees an empty line before executeCommand. The second
 * makes the localized Ctrl+C (Russian layout, [char]0x441) cancel the line as Ctrl+C should, as a second layer.
 * ASCII only, so the shell reports the same command line and VS Code matches it.
 */
export const POWERSHELL_PREPARE_COMMAND = `${POWERSHELL_UTF8_COMMAND}; if (Get-Command Set-PSReadLineKeyHandler -ErrorAction Ignore) { try { Set-PSReadLineKeyHandler -Chord 'Ctrl+Shift+F12' -Function RevertLine } catch {}; try { Set-PSReadLineKeyHandler -Chord ('Ctrl+' + [char]0x441) -Function CancelLine } catch {} }`;

/** Longest line rg prints in an agent terminal; a longer one shows its start and how much was left out. */
export const TERMINAL_RG_MAX_COLUMNS = 500;

/**
 * Writes the ripgrep config of the agent terminals (passed as RIPGREP_CONFIG_PATH): the user's own config, if any,
 * plus a line-length cap. A match in a minified bundle is one line of megabytes; printed in full, xterm lays it out
 * on the window's UI thread and VS Code stops responding (`rg statsig node_modules/@cursor/sdk/dist` printed 12 MB
 * in 20 lines and froze the window until it was restarted). Returns undefined when the file cannot be written.
 */
export function writeTerminalRipgrepConfig(dir: string, userConfig: string | undefined = process.env.RIPGREP_CONFIG_PATH): string | undefined {
	let own = "";
	if (userConfig) {
		try {
			own = fs.readFileSync(userConfig, "utf8");
		} catch {
			// rg itself ignores a config it cannot read.
		}
	}
	// One argument per line; a column limit the user set wins.
	const capped = /^\s*(?:--max-columns\b|-M)/m.test(own);
	const lines = [
		...(own.trim() ? [own.trimEnd()] : []),
		...(capped ? [] : [
			"# SubHarness agent terminals: long lines (minified files) are cut so they cannot freeze the VS Code window.",
			`--max-columns=${TERMINAL_RG_MAX_COLUMNS}`,
			"--max-columns-preview",
		]),
	];
	try {
		fs.mkdirSync(dir, { recursive: true });
		const file = path.join(dir, "ripgreprc");
		fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
		return file;
	} catch {
		return undefined;
	}
}

const isWindowsPowerShell = (shell: string | undefined, platform: NodeJS.Platform): boolean => {
	if (platform !== "win32" || !shell) { return false; }
	const name = path.win32.basename(shell).replace(/\.exe$/i, "").toLowerCase();
	return name === "pwsh" || name === "powershell";
};

/** The command a new terminal runs once before its first command: PowerShell preparation on Windows, nothing elsewhere. */
export function shellPrepareCommand(shell: string | undefined, platform: NodeJS.Platform = process.platform, ripgrepDir?: string): string | undefined {
	if (!isWindowsPowerShell(shell, platform)) { return undefined; }
	// Models reach for rg in every project; VS Code brings one. The command has to stay ASCII (see above).
	return ripgrepDir && /^[\x20-\x7e]+$/.test(ripgrepDir) && !ripgrepDir.includes("'")
		? `${POWERSHELL_PREPARE_COMMAND}; if (-not (Get-Command rg -ErrorAction Ignore)) { $env:Path += ';${ripgrepDir}' }`
		: POWERSHELL_PREPARE_COMMAND;
}

/**
 * The key sequence (Ctrl+Shift+F12) that empties PowerShell's prompt line before a command. It relies on the
 * binding installed by POWERSHELL_PREPARE_COMMAND; undefined for shells without that preparation.
 */
export function shellClearInputSequence(shell: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
	return isWindowsPowerShell(shell, platform) ? "\x1b[24;6~" : undefined;
}

/** Detect common interactive prompts without treating ordinary log labels as questions. */
export function looksLikeInputPrompt(line: string): boolean {
	return /(?:\[(?:y\/n|yes\/no)\]|\((?:y\/n|yes\/no|y)\)|password:|passphrase[^:]*:|press (?:enter|any key)|continue\?|are you sure\??)\s*$/i.test(line)
		|| /^\s*\?\s+\S.*$/.test(line)
		|| /^\s*enter\s+.+:\s*$/i.test(line);
}

/** Reduce terminal redraws and repeated consecutive lines for model output. */
export function collapseProgress(text: string): string {
	const sourceLines = text.split("\n");
	const lines = sourceLines.map((line, index) => {
		const crlf = index < sourceLines.length - 1 && line.endsWith("\r");
		const parts = (crlf ? line.slice(0, -1) : line).split("\r");
		const last = parts[parts.length - 1] || [...parts].reverse().find(part => part.length > 0) || "";
		return last + (crlf ? "\r" : "");
	});
	const result: string[] = [];
	for (let i = 0; i < lines.length;) {
		let end = i + 1;
		while (end < lines.length && lines[end] === lines[i]) { end++; }
		const count = end - i;
		if (count >= 3) {
			result.push(lines[i], `… (repeated ${count} times)${lines[i].endsWith("\r") ? "\r" : ""}`);
		} else {
			result.push(...lines.slice(i, end));
		}
		i = end;
	}
	return result.join("\n");
}

/**
 * The model-supplied cwd becomes a `cd` the user never approved, so it must be
 * an existing directory: a newline would start a second command in cmd, and
 * quotes, `$`, backticks or `%` would be expanded by one of the shells.
 */
export function directoryForCd(cwd: string, workspaceRoot?: string): string | undefined {
	if (/["`$%]/.test(cwd) || [...cwd].some(character => character.charCodeAt(0) < 0x20)) { return undefined; }
	const resolved = path.isAbsolute(cwd) ? cwd : workspaceRoot ? path.resolve(workspaceRoot, cwd) : undefined;
	if (!resolved) { return undefined; }
	try {
		if (!fs.statSync(resolved).isDirectory()) { return undefined; }
	} catch {
		return undefined;
	}
	// In bash `cd "D:\"` escapes the closing quote and leaves the prompt waiting.
	return /[\\/]$/.test(resolved) ? resolved + "." : resolved;
}
const bounded = (value: number | undefined, fallback: number, max: number): number =>
	Math.min(max, Math.max(0, Number.isFinite(value) ? Math.round(value!) : fallback));

/** Owns real integrated terminals. Closing the tab closes its shell and settles the tool. */
export class CocoTerminalManager implements vscode.Disposable {
	private readonly sessions = new Map<string, Session>();
	private readonly closedIds = new Map<string, { owner?: string; reason: string }>();
	private readonly subscriptions: vscode.Disposable[];
	private readonly commandListeners = new Set<TerminalCommandListener>();
	private disposed = false;
	private sequence = 0;

	constructor(
		private readonly host: CocoTerminalHost = vscode.window,
		private readonly integrationTimeoutMs = 20_000,
		private readonly onLog?: (event: string, data: Record<string, unknown>) => void,
		private readonly terminalName = "Coco",
		/**
		 * hungQuietMs: silence after a sync timeout that makes a terminal hung (60 s); maxPerOwner: open terminals per owner (4);
		 * prepareCommand: what a new terminal runs once before its first command (see shellPrepareCommand);
		 * clearInput: the key sequence that empties the prompt line before each command (see shellClearInputSequence);
		 * env: extra environment of new terminals (see writeTerminalRipgrepConfig).
		 */
		private readonly options: {
			hungQuietMs?: number; maxPerOwner?: number; now?: () => number; promptQuietMs?: number; drainTimeoutMs?: number;
			prepareCommand?: (terminal: vscode.Terminal) => string | undefined;
			clearInput?: (terminal: vscode.Terminal) => string | undefined;
			env?: Readonly<Record<string, string>>;
		} = {},
	) {
		this.subscriptions = [
			host.onDidStartTerminalShellExecution(event => {
				const session = this.find(event.terminal);
				if (!session) { return; }
				session.busy = event.execution;
				session.busySince = this.now();
				if (event.execution.cwd) { session.lastCwd = event.execution.cwd.fsPath; }
				const command = session.command;
				if (!command || command.state !== "running" || command.started) { return; }
				command.started = true;
				if (command.execution === event.execution) { return; }
				// VS Code pairs a started command with executeCommand by its text. When the shell reports other text
				// (see POWERSHELL_UTF8_COMMAND), the execution we hold never starts or ends, and the first one that
				// starts in this terminal after the send is ours.
				const reported = event.execution.commandLine?.value;
				if (reported && reported !== command.text) {
					const firstLine = command.text.split(/\r?\n/, 1)[0];
					const index = firstLine ? reported.indexOf(firstLine) : -1;
					if (index > 0) { command.strayInput = reported.slice(0, index).slice(0, 40); }
				}
				this.onLog?.("coco.terminal.execution_adopted", {
					terminalId: session.id, sent: command.text.slice(0, 160), reported: reported?.slice(0, 160), strayInput: command.strayInput,
				});
				command.execution = event.execution;
				// Read at once: read() does not replay output written before the first call.
				command.drain = this.capture(event.execution.read(), command);
			}),
			host.onDidEndTerminalShellExecution(event => {
				const session = this.find(event.terminal);
				if (!session) { return; }
				if (session.busy === event.execution) { session.busy = undefined; session.busySince = undefined; }
				const command = session.command;
				if (command?.execution !== event.execution || command.state !== "running") { return; }
				command.state = "completed";
				command.endedAt = this.now();
				command.exitCode = event.exitCode;
				// The end event can precede the last output chunk; bound the wait even if the stream never ends.
				command.drainPending = true;
				const timer = setTimeout(() => {
					command.drainTimedOut = true;
					command.finish();
				}, this.options.drainTimeoutMs ?? 5_000);
				void command.drain.then(() => {
					clearTimeout(timer);
					command.drainPending = false;
					command.finish();
				});
			}),
			host.onDidCloseTerminal(terminal => {
				const session = this.find(terminal);
				if (session) { this.markClosed(session); }
			}),
		];
	}

	async run(input: CocoTerminalRunInput, token: vscode.CancellationToken): Promise<CocoTerminalSnapshot> {
		if (this.disposed) { throw new Error("Coco terminal service is closed."); }
		if (typeof input.command !== "string" || !input.command.trim()) { throw new Error("A non-empty command is required."); }
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		if (input.terminalId && input.newTerminal) { throw new Error("Use either terminalId or newTerminal, not both."); }
		const selection = this.select(input);
		const session = selection.session;
		this.onLog?.("coco.terminal.run", {
			command: input.command.slice(0, 160),
			owner: input.owner,
			cwd: input.cwd,
			requestedId: input.terminalId,
			newTerminal: input.newTerminal === true,
			action: selection.created ? "create" : "reuse",
			reason: selection.reason,
			terminalId: session.id,
			terminalName: (session.terminal as { name?: string }).name,
			idleCount: [...this.sessions.values()].filter(candidate => this.isIdle(candidate)).length,
			sessionCwd: this.knownCwd(session),
		});
		if (session.closed) { throw new Error("This terminal was closed. Omit terminalId to select another terminal."); }
		if (session.starting || session.busy || session.command?.state === "running"
			|| (session.command?.drainPending && !session.command.drainTimedOut)) {
			throw new Error("This terminal is busy. Read its output, or use a new terminal; do not interrupt the user's command.");
		}
		if (input.terminalId && input.cwd && !this.matchesCwd(session, input.cwd)) {
			const actual = this.knownCwd(session);
			throw new Error(`cwd does not match this terminal's reported directory (${actual ?? "unknown"}). Omit cwd to preserve shell state, or omit terminalId to select a terminal in that directory.`);
		}
		session.starting = true;
		// Keep selection ordered by last use, including explicitly selected terminals.
		this.sessions.delete(session.id);
		this.sessions.set(session.id, session);
		let activeSession = session;
		const cancellation = token.onCancellationRequested(() => {
			if (!activeSession.busy || activeSession.busy === activeSession.command?.execution) { this.close(activeSession); }
		});
		try {
			const integration = await this.waitForIntegration(session, token);
			if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
			if (session.closed || session.busy) { throw new Error("The terminal was closed or became busy before execution. No command was sent."); }
			await this.prepareShell(session, integration, token);
			// Reusing a terminal that sits in another directory: enter the requested
			// directory first instead of leaving an extra terminal behind.
			if (!input.terminalId && input.cwd && !this.matchesCwd(session, input.cwd)) {
				const entered = await this.enterDirectory(session, integration, input.cwd, token).catch(() => false);
				if (!entered) {
					if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
					// The shell refused the change; a terminal created there is the honest option.
					const replacement = this.createForRun(input);
					activeSession = replacement;
					this.onLog?.("coco.terminal.run", {
						command: input.command.slice(0, 160), cwd: input.cwd, owner: input.owner,
						action: "create", reason: "directory-change-failed",
						terminalId: replacement.id, idleCount: [...this.sessions.values()].filter(candidate => this.isIdle(candidate)).length,
					});
					// A parallel run must not pick the replacement while it is still starting.
					replacement.starting = true;
					try {
						await this.prepareSession(replacement, token);
						const replacementIntegration = replacement.terminal.shellIntegration
							?? await this.waitForIntegration(replacement, token);
						return await this.executeIn(replacement, input, token, replacementIntegration);
					} finally {
						replacement.starting = false;
					}
				}
			}
			return await this.executeIn(session, input, token, integration);
		} catch (error) {
			// If initialization failed, leave no empty terminal behind. Never replay a command.
			if (!activeSession.command && !activeSession.busy) { this.close(activeSession); }
			if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
			throw error;
		} finally {
			session.starting = false;
			cancellation.dispose();
		}
	}

	/** Marks the session as recently used and waits until shell integration can execute commands. */
	private async prepareSession(session: Session, token: vscode.CancellationToken): Promise<vscode.TerminalShellIntegration> {
		this.sessions.delete(session.id);
		this.sessions.set(session.id, session);
		const integration = await this.waitForIntegration(session, token);
		await this.prepareShell(session, integration, token);
		return integration;
	}

	/** Runs the preparation command once per terminal, before its first command; its output is not reported. */
	private async prepareShell(session: Session, integration: vscode.TerminalShellIntegration, token: vscode.CancellationToken): Promise<void> {
		if (session.prepared) { return; }
		const text = this.options.prepareCommand?.(session.terminal);
		if (!text) { return; }
		session.prepared = true;
		const command = this.dispatch(session, integration, text, "sync");
		await this.waitFor(command.done, 10_000, token);
		this.onLog?.("coco.terminal.prepare", { terminalId: session.id, state: command.state, exitCode: command.exitCode });
		// A preparation that still runs keeps the terminal busy, so the run reports that instead of queueing behind it.
		if (command.state !== "running" && session.command === command) { session.command = undefined; }
	}

	/** Empties PowerShell's prompt line before a command, once the one-time preparation installed the key binding. */
	private async clearInputLine(session: Session, token: vscode.CancellationToken): Promise<void> {
		if (!session.prepared) { return; }
		const sequence = this.options.clearInput?.(session.terminal);
		if (!sequence) { return; }
		session.terminal.sendText(sequence, false);
		await this.delay(CLEAR_INPUT_SETTLE_MS, token);
	}

	/** Sends a command through shell integration and makes it the session's current command. */
	private dispatch(session: Session, integration: vscode.TerminalShellIntegration, text: string, mode: "sync" | "async" | "background"): Command {
		const execution = integration.executeCommand(text);
		let finish!: () => void;
		const command: Command = {
			execution, text, mode, startedAt: this.now(), output: "", truncated: false, state: "running",
			// A host that reports the start while executeCommand runs has already made it the busy execution.
			started: session.busy === execution,
			done: new Promise<void>(resolve => { finish = resolve; }), finish: () => finish(), drain: Promise.resolve(),
		};
		session.command = command;
		// Subscribe immediately: read() does not replay earlier terminal output.
		command.drain = this.capture(execution.read(), command);
		return command;
	}

	private async executeIn(
		session: Session,
		input: CocoTerminalRunInput,
		token: vscode.CancellationToken,
		integration: vscode.TerminalShellIntegration,
	): Promise<CocoTerminalSnapshot> {
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		if (session.closed || session.busy) { throw new Error("The terminal was closed or became busy before execution. No command was sent."); }
		await input.beforeSend?.(session.terminal.processId);
		await this.clearInputLine(session, token);
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		if (session.closed || session.busy) { throw new Error("The terminal was closed or became busy before execution. No command was sent."); }
		const command = this.dispatch(session, integration, input.command, input.mode ?? "sync");
		input.onSent?.(command.done);
		this.announce(session, command, input.origin);
		const waitMs = input.mode === "async" || input.mode === "background" ? 1_000 : bounded(input.timeoutMs, 120_000, 3_600_000);
		let waiting = false;
		if (input.mode === "async" || input.mode === "background") {
			await this.waitFor(command.done, waitMs, token);
		} else {
			waiting = await this.waitForPrompt(command, waitMs, token);
		}
		if (!waiting && command.state === "running" && command.mode === "sync") {
			command.waitExpired = true;
		}
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		return this.snapshot(session, bounded(input.maxChars, 12_000, OUTPUT_LIMIT), waiting);
	}

	/** Runs `cd` in the reused terminal; false when the shell could not enter the directory. */
	private async enterDirectory(
		session: Session,
		integration: vscode.TerminalShellIntegration,
		cwd: string,
		token: vscode.CancellationToken,
	): Promise<boolean> {
		// A double-quoted path works in PowerShell, bash and cmd; anything else
		// falls back to a new terminal opened in that directory.
		const directory = directoryForCd(cwd, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
		if (!directory) { return false; }
		await this.clearInputLine(session, token);
		if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
		if (session.closed || session.busy) { return false; }
		const directoryChange = this.dispatch(session, integration, `cd "${directory}"`, "sync");
		await this.waitFor(directoryChange.done, 10_000, token);
		const entered = directoryChange.state === "completed" && directoryChange.exitCode === 0;
		this.onLog?.("coco.terminal.change_directory", {
			terminalId: session.id, cwd, exitCode: directoryChange.exitCode, state: directoryChange.state, entered,
		});
		return entered && !token.isCancellationRequested;
	}

	/** Follows the commands agents run here, from the next one on. */
	onCommand(listener: TerminalCommandListener): vscode.Disposable {
		this.commandListeners.add(listener);
		return { dispose: () => { this.commandListeners.delete(listener); } };
	}

	private announce(session: Session, command: Command, origin: TerminalCommandOrigin | undefined): void {
		if (this.commandListeners.size === 0) { return; }
		const id = randomUUID();
		command.id = id;
		const cwd = this.knownCwd(session);
		this.notify(listener => listener.started({
			id, command: command.text, terminalName: session.terminal.name, startedAt: command.startedAt, ...(cwd ? { cwd } : {}), ...(origin ? { origin } : {}),
			output: maxChars => maxChars > 0 ? collapseProgress(command.output).slice(-maxChars) : "",
			interrupt: () => { if (command.state === "running" && session.command === command) { this.send(session.id, "\u0003", false); } },
		}));
		void command.done.then(() => this.notify(listener => listener.ended(id, {
			...(command.exitCode === undefined ? {} : { exitCode: command.exitCode }), durationMs: Math.max(0, (command.endedAt ?? this.now()) - command.startedAt),
		})));
	}

	/** A listener's error must not reach the command it follows. */
	private notify(tell: (listener: TerminalCommandListener) => void): void {
		for (const listener of [...this.commandListeners]) {
			try { tell(listener); } catch (error) {
				this.onLog?.("coco.terminal.listener_failed", { message: error instanceof Error ? error.message : String(error) });
			}
		}
	}

	/** Resolves for the current command even if the terminal is reused before the promise runs. */
	whenFinished(terminalId: string, ownerId?: string, maxChars = 12_000): Promise<CocoTerminalSnapshot> | undefined {
		let session: Session;
		try { session = this.get(terminalId, ownerId); } catch { return undefined; }
		const command = session.command;
		if (session.closed || !command || command.state !== "running") { return undefined; }
		const limit = bounded(maxChars, 12_000, OUTPUT_LIMIT);
		return command.done.then(() => this.snapshot(session, limit, false, command, true)).catch(() => ({
			terminalId: session.id, terminalName: session.terminal.name, state: command.state,
			startedAt: command.startedAt, durationMs: Math.max(0, (command.endedAt ?? this.now()) - command.startedAt),
			exitCode: command.exitCode, output: limit > 0 ? command.output.slice(-limit) : "", truncated: command.truncated || command.output.length > limit,
		}));
	}

	async read(terminalId: string, waitMs = 0, maxChars = 12_000, token?: vscode.CancellationToken, ownerId?: string): Promise<CocoTerminalSnapshot> {
		const session = this.get(terminalId, ownerId);
		if (token?.isCancellationRequested) { throw new vscode.CancellationError(); }
		let waiting = false;
		if (session.command) {
			if (session.command.state === "running") {
				waiting = await this.waitForPrompt(session.command, bounded(waitMs, 0, 3_600_000), token);
			} else if (session.command.drainPending && waitMs > 0) {
				await this.waitFor(session.command.drain, bounded(waitMs, 0, 3_600_000), token);
			} else {
				await this.waitFor(session.command.done, 200, token);
			}
		}
		return this.snapshot(session, bounded(maxChars, 12_000, OUTPUT_LIMIT), waiting);
	}

	send(terminalId: string, text: string, addNewLine = true, ownerId?: string): CocoTerminalSnapshot {
		const session = this.get(terminalId, ownerId);
		if (session.closed) { throw new Error("This terminal was closed."); }
		if (!session.command || session.command.state !== "running") {
			throw new Error("Use the run tool for a new command. Input is only accepted while a command is running.");
		}
		session.terminal.sendText(text, addNewLine);
		const command = session.command;
		command.promptSuppressed = true;
		// Ctrl+C at a continuation prompt discards the input: no execution will ever start or end for it.
		if (text === "\u0003" && !command.started && !session.busy) {
			command.state = "completed";
			command.endedAt = this.now();
			command.outputError = "The shell never started this command; Ctrl+C discarded it, and the terminal accepts a new command.";
			command.finish();
		}
		return this.snapshot(session);
	}

	kill(terminalId: string, ownerId?: string): CocoTerminalSnapshot {
		const session = this.get(terminalId, ownerId);
		this.close(session, "closed by kill_terminal");
		return this.snapshot(session);
	}

	dispose(): void {
		this.disposed = true;
		this.commandListeners.clear();
		for (const session of this.sessions.values()) { this.close(session); }
		for (const subscription of this.subscriptions) { subscription.dispose(); }
		this.sessions.clear();
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}

	private quietMs(session: Session): number | undefined {
		const command = session.command;
		if (session.closed || !command || command.state !== "running" || command.mode !== "sync" || !command.waitExpired) {
			return undefined;
		}
		return this.now() - (command.lastOutputAt ?? command.startedAt);
	}

	private untrackedBusyMs(session: Session): number | undefined {
		const command = session.command;
		if (!session.busy || command?.state === "running" || session.busy === command?.execution || session.busySince === undefined) {
			return undefined;
		}
		return this.now() - session.busySince;
	}

	private hungFor(session: Session): number | undefined {
		const threshold = this.options.hungQuietMs ?? 60_000;
		const quiet = this.quietMs(session);
		if (quiet !== undefined && quiet >= threshold) { return quiet; }
		const busy = this.untrackedBusyMs(session);
		return busy !== undefined && busy >= threshold ? busy : undefined;
	}

	private isHung(session: Session): boolean {
		return this.hungFor(session) !== undefined;
	}

	/** Closes idle or hung terminals belonging to an owner. */
	closeOwner(owner: string): number {
		let count = 0;
		for (const session of this.sessions.values()) {
			if (session.owner === owner && (this.isIdle(session) || this.isHung(session))) {
				this.close(session, "closed because its owner ended");
				count++;
			}
		}
		this.onLog?.("coco.terminal.close_owner", { owner, count });
		return count;
	}

	private createForRun(input: CocoTerminalRunInput): Session {
		const owned = [...this.sessions.values()].filter(session => !session.closed && !session.terminal.exitStatus && session.owner === input.owner);
		const hung = owned.filter(session => this.isHung(session)).sort((a, b) => this.hungFor(b)! - this.hungFor(a)!)[0];
		if (hung) {
			this.onLog?.("coco.terminal.replace_hung", { terminalId: hung.id, owner: input.owner, command: hung.command?.text.slice(0, 160), quietMs: this.hungFor(hung) });
			this.close(hung, "replaced after timeout");
		} else if (owned.length >= (this.options.maxPerOwner ?? 4)) {
			// newTerminal can reach the limit with an idle terminal; replace the oldest idle one instead of failing.
			const idle = owned.find(session => this.isIdle(session));
			if (idle) {
				this.onLog?.("coco.terminal.replace_idle", { terminalId: idle.id, owner: input.owner, command: idle.command?.text.slice(0, 160) });
				this.close(idle, "replaced while idle");
			} else {
				this.onLog?.("coco.terminal.owner_limit", { owner: input.owner, count: owned.length });
				const listing = owned.map(session => {
					const state = session.starting || session.busy || session.command?.state === "running" ? "running" : "idle";
					return `- ${session.id}: ${(session.command?.text ?? "").slice(0, 80)} (${state})`;
				}).join("\n");
				throw new Error(`All ${owned.length} ${input.ownerLabel ?? this.terminalName} terminals are busy:\n${listing}\n`
					+ "Read one with read_terminal, stop it with send_to_terminal interrupt, or close it with kill_terminal before starting another.");
			}
		}
		return this.create(input.cwd, input.owner, input.ownerLabel);
	}

	private create(cwd?: string, owner?: string, ownerLabel?: string): Session {
		if (this.sessions.size >= 64) {
			for (const [id, session] of this.sessions) {
				if (session.closed) { this.sessions.delete(id); }
				if (this.sessions.size < 64) { break; }
			}
		}
		if ([...this.sessions.values()].filter(session => !session.closed).length >= 32) {
			throw new Error(`Close an unused ${this.terminalName} terminal before creating another.`);
		}
		const session: Session = {
			id: randomUUID(), owner, closed: false, starting: false,
			createdCwd: cwd,
			terminal: this.host.createTerminal({
				name: `${ownerLabel ?? this.terminalName} ${++this.sequence}`, cwd: cwd || vscode.workspace.workspaceFolders?.[0]?.uri,
				location: vscode.TerminalLocation.Panel,
				// Git otherwise opens a pager in the panel and waits for "q".
				env: { GIT_PAGER: "cat", PAGER: "cat", ...this.options.env },
			}),
		};
		this.sessions.set(session.id, session);
		return session;
	}

	/**
	 * Picks the terminal for a run. A cwd only forces a new terminal when no idle
	 * one is in that directory: models pass cwd on most calls, and creating a tab
	 * per command left the panel full of terminals.
	 */
	private select(input: CocoTerminalRunInput): { session: Session; created: boolean; reason: string } {
		if (input.terminalId) {
			return { session: this.get(input.terminalId, input.owner), created: false, reason: "explicit-terminal-id" };
		}
		const idle = [...this.sessions.values()].reverse().filter(candidate => candidate.owner === input.owner && this.isIdle(candidate));
		if (input.newTerminal) {
			return { session: this.createForRun(input), created: true, reason: "new-terminal-requested" };
		}
		if (!input.cwd) {
			const session = idle[0];
			return session
				? { session, created: false, reason: "idle-terminal" }
				: { session: this.createForRun(input), created: true, reason: "no-idle-terminal" };
		}
		const matching = idle.find(candidate => this.matchesCwd(candidate, input.cwd!));
		if (matching) {
			return { session: matching, created: false, reason: "idle-terminal-in-cwd" };
		}
		const reusable = idle[0];
		if (reusable) {
			return { session: reusable, created: false, reason: "idle-terminal-other-cwd" };
		}
		return { session: this.createForRun(input), created: true, reason: "no-idle-terminal" };
	}

	/** Shell-reported directory, then the last execution's, then the creation directory. */
	private knownCwd(session: Session): string | undefined {
		return session.terminal.shellIntegration?.cwd?.fsPath ?? session.lastCwd ?? session.createdCwd;
	}

	private isIdle(session: Session): boolean {
		return !session.closed && !session.terminal.exitStatus && !session.starting && !session.busy
			&& session.command?.state !== "running" && !(session.command?.drainPending && !session.command.drainTimedOut);
	}

	private matchesCwd(session: Session, cwd: string): boolean {
		const actual = this.knownCwd(session);
		if (!actual) { return false; }
		const normalize = (directory: string) => {
			const resolved = path.resolve(directory);
			return process.platform === "win32" ? resolved.toLowerCase() : resolved;
		};
		return normalize(actual) === normalize(cwd);
	}

	private get(id: string, ownerId?: string): Session {
		const session = this.sessions.get(id);
		if (session) { return session; }
		const closed = this.closedIds.get(id);
		const reason = closed
			? `It was ${closed.reason}.`
			: "It was closed (kill_terminal, the user, or idle replacement) or the window was reloaded — terminals do not survive a reload.";
		const live = [...this.sessions.values()].filter(candidate => !candidate.closed && !candidate.terminal.exitStatus && (ownerId === undefined || candidate.owner === ownerId));
		const listing = live.map(candidate => {
			const running = candidate.starting || candidate.busy || candidate.command?.state === "running";
			return `${candidate.id} "${candidate.terminal.name}" (${running ? `running: ${(candidate.command?.text ?? "").slice(0, 80)}` : "idle"})`;
		}).join(", ");
		throw new Error(`Unknown terminal ID ${id}. ${reason} ${listing ? `Live terminals of this chat: ${listing}.` : "No terminals are open; run_in_terminal opens one."}`);
	}

	private find(terminal: vscode.Terminal): Session | undefined {
		return [...this.sessions.values()].find(session => session.terminal === terminal);
	}

	private close(session: Session, reason = "closed"): void {
		if (session.closed) { return; }
		this.markClosed(session, reason);
		session.terminal.dispose();
	}

	private markClosed(session: Session, reason = "closed by the user"): void {
		if (session.closed) { return; }
		this.closedIds.set(session.id, { owner: session.owner, reason });
		if (this.closedIds.size > 50) { this.closedIds.delete(this.closedIds.keys().next().value!); }
		session.closed = true;
		session.busy = undefined;
		session.busySince = undefined;
		if (session.command?.state === "running") {
			session.command.state = "closed";
			session.command.endedAt = this.now();
		}
		// A completed command can still be waiting for its output stream to drain.
		session.command?.finish();
	}

	private snapshot(session: Session, maxChars = 12_000, waiting = false, command = session.command, commandOnly = false): CocoTerminalSnapshot {
		const output = collapseProgress(command?.output ?? "");
		return {
			terminalId: session.id, terminalName: session.terminal.name,
			state: session.closed && !commandOnly ? "closed" : waiting && command?.state === "running" ? "waiting for input" : command?.state ?? "ready",
			...(command ? { startedAt: command.startedAt, durationMs: Math.max(0, (command.endedAt ?? this.now()) - command.startedAt) } : {}),
			exitCode: command?.exitCode, output: maxChars > 0 ? output.slice(-maxChars) : "",
			truncated: Boolean(command?.truncated || output.length > maxChars),
			...((command?.outputError || command?.drainPending) ? {
				outputError: [command.outputError, command.drainPending
					? `Output was still arriving when the wait ended; call read_terminal with terminalId ${session.id} to collect the rest.` : undefined].filter(Boolean).join(" "),
			} : {}),
			...(command?.drainPending ? { draining: true } : {}),
			...(command?.strayInput ? { strayInput: command.strayInput } : {}),
			...(!session.closed && command?.state === "running" && !command.started && !output
				&& this.now() - command.startedAt >= NOT_STARTED_MS ? { notStarted: true } : {}),
		};
	}

	private async capture(stream: AsyncIterable<string>, command: Command): Promise<void> {
		const cleaner = new TerminalTextCleaner();
		const append = (text: string) => {
			command.output += text;
			const id = command.id;
			if (id && text) { this.notify(listener => listener.output?.(id, text)); }
			if (command.output.length > OUTPUT_LIMIT) {
				command.output = collapseProgress(command.output);
				if (command.output.length > OUTPUT_LIMIT) {
					command.output = command.output.slice(-OUTPUT_LIMIT);
					command.truncated = true;
				}
			}
		};
		try {
			for await (const chunk of stream) {
				command.lastOutputAt = this.now();
				command.promptSuppressed = false;
				append(cleaner.push(chunk));
			}
		} catch {
			command.outputError = "VS Code stopped providing terminal output. Inspect the terminal panel; do not run the command again automatically.";
		} finally {
			append(cleaner.end());
		}
	}

	private waitForIntegration(session: Session, token: vscode.CancellationToken): Promise<vscode.TerminalShellIntegration> {
		if (session.terminal.shellIntegration) { return Promise.resolve(session.terminal.shellIntegration); }
		return new Promise((resolve, reject) => {
			const subscriptions: vscode.Disposable[] = [];
			const settle = (integration?: vscode.TerminalShellIntegration, error?: Error) => {
				clearTimeout(timer);
				for (const subscription of subscriptions) { subscription.dispose(); }
				if (integration) { resolve(integration); } else { reject(error); }
			};
			const onTimeout = () => {
				if (!session.shown) {
					// A hidden terminal may not activate integration on some setups: show it once and wait again.
					session.shown = true;
					session.terminal.show(true);
					this.onLog?.("coco.terminal.shown_for_integration", { terminalId: session.id });
					timer = setTimeout(onTimeout, this.integrationTimeoutMs);
					return;
				}
				settle(undefined, new Error(
					"Terminal shell integration did not activate. Enable terminal.integrated.shellIntegration.enabled and select a supported shell (PowerShell 7, bash or zsh). No command was sent."
				));
			};
			let timer: ReturnType<typeof setTimeout> = setTimeout(onTimeout, this.integrationTimeoutMs);
			subscriptions.push(
				this.host.onDidChangeTerminalShellIntegration(event => {
					if (event.terminal === session.terminal) { settle(event.shellIntegration); }
				}),
				this.host.onDidCloseTerminal(terminal => {
					if (terminal === session.terminal) { settle(undefined, new Error("Terminal closed before execution. No command was sent.")); }
				}),
				token.onCancellationRequested(() => settle(undefined, new vscode.CancellationError())),
			);
			if (token.isCancellationRequested) { settle(undefined, new vscode.CancellationError()); }
		});
	}

	private delay(ms: number, token: vscode.CancellationToken): Promise<void> {
		return new Promise((resolve, reject) => {
			if (token.isCancellationRequested) { reject(new vscode.CancellationError()); return; }
			const timer = setTimeout(() => { cancellation.dispose(); resolve(); }, ms);
			const cancellation = token.onCancellationRequested(() => {
				clearTimeout(timer);
				reject(new vscode.CancellationError());
			});
		});
	}

	private waitForPrompt(command: Command, ms: number, token?: vscode.CancellationToken): Promise<boolean> {
		const deadline = Date.now() + ms;
		const quietMs = Math.max(1, this.options.promptQuietMs ?? 2_000);
		return new Promise((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let settled = false;
			const settle = (waiting: boolean, cancelled = false) => {
				if (settled) { return; }
				settled = true;
				if (timer) { clearTimeout(timer); }
				cancellation?.dispose();
				if (cancelled) { reject(new vscode.CancellationError()); } else { resolve(waiting); }
			};
			const check = () => {
				if (command.state === "running" && !command.promptSuppressed && command.lastOutputAt !== undefined
					&& this.now() - command.lastOutputAt >= quietMs) {
					const lastLine = collapseProgress(command.output).split(/\r?\n/).reverse().find(line => line.trim().length > 0);
					if (lastLine && looksLikeInputPrompt(lastLine)) { settle(true); return; }
				}
				const remaining = deadline - Date.now();
				if (remaining <= 0) { settle(false); return; }
				timer = setTimeout(check, Math.min(remaining, Math.min(quietMs, 100)));
			};
			const cancellation = token?.onCancellationRequested(() => settle(false, true));
			void command.done.then(() => settle(false));
			if (token?.isCancellationRequested) { settle(false, true); } else { check(); }
		});
	}

	private waitFor(done: Promise<void>, ms: number, token?: vscode.CancellationToken): Promise<void> {
		return new Promise((resolve, reject) => {
			const settle = (cancelled = false) => {
				clearTimeout(timer); cancellation?.dispose();
				if (cancelled) { reject(new vscode.CancellationError()); } else { resolve(); }
			};
			const timer = setTimeout(() => settle(), ms);
			const cancellation = token?.onCancellationRequested(() => settle(true));
			void done.then(() => settle());
			if (token?.isCancellationRequested) { settle(true); }
		});
	}
}