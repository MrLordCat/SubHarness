import * as vscode from "vscode";
import { CocoTerminalManager, type CocoTerminalRunInput, type CocoTerminalSnapshot } from "../../coco/terminal-manager";
import { formatDuration, formatLocalTime } from "../../coco/terminal-text";
import { commandKind } from "../approvals";
import { findDangerousCommands, type DangerousCommandRule } from "./danger";
import { commandLocks, type CommandLockRule, type ResourceLease, type ResourceLocks } from "../resource-lock";
import { resultBudget } from "./result-budget";
import { commandHints, unfinishedCommand } from "./shell-hints";
import { CHAT_TOOL_GROUPS, type ChatTool, type ChatToolConfirmation, type ChatToolInvokeContext } from "./types";

export interface ChatTerminalToolsOptions {
	manager: Pick<CocoTerminalManager, "run" | "read" | "send" | "kill"> & Partial<Pick<CocoTerminalManager, "whenFinished">>;
	/** Read on every call so edits to the setting apply to the next command. */
	rules: () => readonly DangerousCommandRule[];
	isTrusted?: () => boolean;
	/** Locks on what the computer has once, such as its GPU; without them the lock argument is refused. */
	locks?: Pick<ResourceLocks, "acquire">;
	/** llamacpp.chat.commandLocks: the commands that take a lock without being told to. */
	lockRules?: () => readonly CommandLockRule[];
	/** The shell new terminals run; without it a command gets no advice about its shell. */
	shell?: () => string | undefined;
}

function record(input: unknown): Record<string, unknown> {
	return typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
}

function requireString(input: Record<string, unknown>, key: string): string {
	const value = input[key];
	if (typeof value !== "string" || !value) {
		throw new Error(`${key} must be a non-empty string.`);
	}
	return value;
}

const optionalNumber = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const optionalString = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;

const OUTPUT_LIMIT = 128_000;
const RUN_DEFAULT_MAX_CHARS = 30_000;
/** send and kill return a snapshot with the manager's own default limit. */
const MANAGER_DEFAULT_MAX_CHARS = 12_000;
/** VS Code knows a shell's process at once; a terminal that never tells must not hold the command up. */
const SHELL_PROCESS_WAIT_MS = 2_000;

/**
 * The same clamp the manager applies, so the truncation note names the limit actually used. A model whose
 * provider takes less of one result gets less, so the provider does not cut the middle of the output.
 */
function terminalMaxChars(value: number | undefined, fallback: number, resultChars?: number): number {
	return resultBudget(Math.min(OUTPUT_LIMIT, Math.max(1, Math.round(value ?? fallback))), resultChars);
}

/** Plain text keeps newlines readable instead of routing every line through JSON escapes. */
export function formatTerminalSnapshot(snapshot: CocoTerminalSnapshot, limit: number, mode?: CocoTerminalRunInput["mode"], hints: readonly string[] = []): string {
	const state = snapshot.exitCode === undefined ? snapshot.state : `${snapshot.state}, exit code ${snapshot.exitCode}`;
	const lines = [`Terminal: ${snapshot.terminalName} (terminalId: ${snapshot.terminalId})`, `State: ${state}`];
	if (snapshot.startedAt !== undefined && snapshot.durationMs !== undefined) {
		const elapsed = snapshot.state === "running" || snapshot.state === "waiting for input" ? "running for" : "took";
		lines.push(`Time: started ${formatLocalTime(snapshot.startedAt)}, ${elapsed} ${formatDuration(snapshot.durationMs)}`);
	}
	if (snapshot.strayInput) {
		lines.push(`Note: the shell received "${snapshot.strayInput}" in front of this command (input left in the terminal), so its first statement probably failed. Check the output; run the command again if needed — the input line is cleared before every command.`);
	}
	if (snapshot.state === "waiting for input") { lines.push("The command is waiting for input. Answer with send_to_terminal, or interrupt it with send_to_terminal { interrupt: true }."); }
	if (snapshot.state === "running" && snapshot.notStarted) {
		lines.push("The shell has not started the command. It probably waits for the rest of it (a `>>` prompt after unbalanced quotes or brackets). "
			+ `Stop it with send_to_terminal { "terminalId": "${snapshot.terminalId}", "interrupt": true }, then fix the quoting or put the command in a script file.`);
	}
	if (snapshot.state === "running" && mode === "background") {
		lines.push(`The command runs in the background; go on with other work. Its exit code and the end of its output come with a later tool result. To wait for it now, call read_terminal { "terminalId": "${snapshot.terminalId}", "waitMs": 3600000 }. Do not start it again.`);
	} else if (snapshot.state === "running" && !snapshot.notStarted) {
		lines.push(`The command is still running; do not start it again. Wait for it with read_terminal { "terminalId": "${snapshot.terminalId}", "waitMs": 600000 }, or stop it with send_to_terminal { "interrupt": true }.`);
	}
	if (snapshot.outputError) { lines.push(`Note: ${snapshot.outputError}`); }
	hints.forEach(hint => lines.push(`Note: ${hint}`));
	if (!snapshot.output) {
		lines.push("Output: (none)");
	} else if (snapshot.truncated) {
		lines.push(`Output (the last ${limit.toLocaleString("en-US")} characters; earlier output was cut, so redirect long output to a file and read it with read_file):`);
		lines.push(snapshot.output);
	} else {
		lines.push("Output:");
		lines.push(snapshot.output);
	}
	return lines.join("\n");
}

function dangerous(text: unknown, cwd: unknown, rules: readonly DangerousCommandRule[], title: string): ChatToolConfirmation | undefined {
	if (typeof text !== "string") {
		return undefined;
	}
	const matches = findDangerousCommands(text, rules);
	if (!matches.length) {
		return undefined;
	}
	const directory = typeof cwd === "string" && cwd ? `\n\nDirectory: ${cwd}` : "";
	return { title, detail: `${text}${directory}`, reason: matches.map(match => `Matches the dangerous-command rule for "${match.text}".`).join("\n"), kinds: matches.map(commandKind) };
}

function isInterruptText(value: unknown): boolean {
	return typeof value === "string" && ["\u0003", "\\U0003", "\\X03", "^C"].includes(value.trim().toUpperCase());
}

/** Stops a later host report when this result already contains the end of the command. */
function reportFinished(snapshot: CocoTerminalSnapshot, context?: ChatToolInvokeContext): void {
	if ((snapshot.state === "completed" || snapshot.state === "closed") && !snapshot.draining) { context?.commandReported?.(snapshot.terminalId, snapshot.startedAt); }
}

/**
 * Runs the command under its locks. They are taken before a terminal is opened and end with the command, not with
 * this call: a server keeps its lock while it runs. Closing its terminal, as a Stop does with a command the answer waits
 * for, ends both. A command that was never sent holds nothing.
 */
async function runLocked(options: ChatTerminalToolsOptions, run: CocoTerminalRunInput, named: string | undefined, waitMs: number, token: vscode.CancellationToken): Promise<CocoTerminalSnapshot> {
	const resources = commandLocks(run.command, named, options.lockRules?.() ?? []);
	if (resources.length === 0) {
		return options.manager.run(run, token);
	}
	const locks = options.locks;
	if (!locks) {
		throw new Error("Locks are not available here; the command was not started.");
	}
	const leases: ResourceLease[] = [];
	const releaseAll = async (): Promise<void> => { await Promise.all(leases.map(lease => lease.release())); };
	let sent = false;
	try {
		const deadline = Date.now() + waitMs;
		for (const resource of resources) {
			leases.push(await locks.acquire(resource, { command: run.command, chat: run.ownerLabel ?? "Chat" }, Math.max(0, deadline - Date.now()), token));
		}
		return await options.manager.run({
			...run,
			// Before the command: should this window crash right after, the lock still names the shell that runs it.
			beforeSend: async shellProcess => {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const pid = await Promise.race([
					Promise.resolve(shellProcess).catch(() => undefined),
					new Promise<undefined>(resolve => { timer = setTimeout(resolve, SHELL_PROCESS_WAIT_MS, undefined); }),
				]);
				clearTimeout(timer);
				await Promise.all(leases.map(lease => lease.setShell(pid)));
			},
			onSent: done => {
				sent = true;
				void done.then(releaseAll);
			},
		}, token);
	} finally {
		if (!sent) {
			await releaseAll();
		}
	}
}

/** Terminal tools for the bridge chat; they reuse the Coco terminal manager under the name "Chat". */
export function createChatTerminalTools(options: ChatTerminalToolsOptions): ChatTool[] {
	const { manager, rules } = options;
	const isTrusted = options.isTrusted ?? (() => vscode.workspace.isTrusted);
	return [
		{
			name: "run_in_terminal",
			group: CHAT_TOOL_GROUPS.terminal,
			description: "Run a shell command in a VS Code terminal the user can see. Without terminalId an idle terminal of this chat or subagent is reused, or a new one opens; cwd changes its directory first. A terminalId lives until kill_terminal, the user closes it, a silent timed-out command is replaced, or the window reloads. mode sync waits up to timeoutMs (default 120000); background returns at once and reports its end, for long builds and tests; async is for servers and watchers. Do not rerun a running command.",
			inputSchema: {
				type: "object",
				properties: {
					command: { type: "string", description: "Exact command for the default terminal shell. Its output is drawn in the user's window: never print minified, bundled or generated files, whose megabyte-long lines freeze VS Code (rg here cuts lines over 500 characters)." },
					cwd: { type: "string", description: "Directory for the command. Omit to keep the current directory of the reused shell." },
					mode: { type: "string", enum: ["sync", "background", "async"], default: "sync", description: "\"sync\" waits for the command and returns its output; \"background\" returns after about a second and its end is reported to you by itself, for long builds, tests and measurements; \"async\" is for servers and watchers that do not end." },
					timeoutMs: { type: "number", minimum: 0, maximum: 3_600_000, description: "Sync wait limit; with background, how long the finished answer waits for the command. A timeout leaves the command running." },
					terminalId: { type: "string", description: "Use this idle chat terminal. Omit to reuse the last idle one." },
					newTerminal: { type: "boolean", default: false, description: "Open a separate terminal even if one is idle." },
					maxChars: { type: "number", minimum: 1, maximum: 128_000, description: "Most recent output characters to return (default 30000, less when your model takes less in one tool result)." },
					lock: { type: "string", description: "Name of something this computer has once and the command needs alone, for example \"gpu\" for a model server or a benchmark. One command at a time holds a name, across all chats, subagents and VS Code windows; the lock ends with the command, so run a server in the foreground of its terminal (mode async)." },
					lockWaitMs: { type: "number", minimum: 0, maximum: 3_600_000, description: "How long to wait for a lock another command holds (default 0: the call fails at once and names the holder)." },
				},
				required: ["command"],
				additionalProperties: false,
			},
			needsConfirmation: input => dangerous(record(input).command, record(input).cwd, rules(), "Run a dangerous command"),
			invoke: async (input, token, context) => {
				if (!isTrusted()) {
					throw new Error("Trust this workspace before running terminal commands.");
				}
				const value = record(input);
				const maxChars = terminalMaxChars(optionalNumber(value.maxChars), RUN_DEFAULT_MAX_CHARS, context?.resultChars);
				const run: CocoTerminalRunInput = {
					owner: context?.terminalOwner?.id,
					ownerLabel: context?.terminalOwner?.label,
					...(context?.chatId ? { origin: { chatId: context.chatId, ...(context.runSubagent && context.callId ? { callId: context.callId } : {}) } } : {}),
					command: requireString(value, "command"),
					cwd: optionalString(value.cwd),
					mode: value.mode === "async" || value.mode === "background" ? value.mode : "sync",
					timeoutMs: optionalNumber(value.timeoutMs),
					terminalId: optionalString(value.terminalId),
					newTerminal: value.newTerminal === true,
					maxChars,
				};
				const shell = options.shell?.();
				const unfinished = unfinishedCommand(run.command, shell);
				if (unfinished) {
					throw new Error(unfinished);
				}
				const lockWaitMs = Math.min(3_600_000, Math.max(0, Math.round(optionalNumber(value.lockWaitMs) ?? 0)));
				let snapshot = await runLocked(options, run, optionalString(value.lock), lockWaitMs, token);
				if ((snapshot.state === "running" || snapshot.state === "waiting for input") && context?.trackCommand && manager.whenFinished) {
					const finished = manager.whenFinished(snapshot.terminalId, run.owner, 2_000);
					if (finished && snapshot.startedAt !== undefined) {
						context.trackCommand({
							terminalId: snapshot.terminalId, terminalName: snapshot.terminalName, command: run.command, startedAt: snapshot.startedAt,
							hold: run.mode === "background",
							holdMs: run.mode === "background" && run.timeoutMs !== undefined ? Math.min(3_600_000, Math.max(0, Math.round(run.timeoutMs))) : 1_800_000,
							finished: finished.then(result => ({ state: result.state, exitCode: result.exitCode, durationMs: result.durationMs, output: result.output, truncated: result.truncated })),
						});
					} else if (!finished) {
						// The command may have ended between run's snapshot and registration.
						snapshot = await manager.read(snapshot.terminalId, 0, maxChars, token, run.owner).catch(() => snapshot);
					}
				}
				reportFinished(snapshot, context);
				return formatTerminalSnapshot(snapshot, maxChars, run.mode, snapshot.state === "completed" ? commandHints(run.command, snapshot, shell) : []);
			},
		},
		{
			name: "read_terminal",
			group: CHAT_TOOL_GROUPS.terminal,
			readOnly: true,
			description: "Read the bounded output and state of a command started by run_in_terminal. Without waitMs or with 0, returns the current output at once. A positive waitMs (up to 3600000) waits for the running command to finish or ask for input; use it after run_in_terminal returns state running.",
			inputSchema: {
				type: "object",
				properties: {
					terminalId: { type: "string", description: "Id of the terminal to read, as shown in run_in_terminal's result." },
					waitMs: { type: "number", minimum: 0, maximum: 3_600_000, description: "Wait up to 3600000 milliseconds for a running command to finish or ask for input; 0 returns immediately." },
					maxChars: { type: "number", minimum: 1, maximum: 128_000, description: "Most recent output characters to return (default 30000, less when your model takes less in one tool result)." },
				},
				required: ["terminalId"],
				additionalProperties: false,
			},
			invoke: async (input, token, context) => {
				const value = record(input);
				const maxChars = terminalMaxChars(optionalNumber(value.maxChars), RUN_DEFAULT_MAX_CHARS, context?.resultChars);
				const snapshot = await manager.read(requireString(value, "terminalId"), optionalNumber(value.waitMs), maxChars, token, context?.terminalOwner?.id);
				reportFinished(snapshot, context);
				return formatTerminalSnapshot(snapshot, maxChars);
			},
		},
		{
			name: "send_to_terminal",
			group: CHAT_TOOL_GROUPS.terminal,
			description: "Send input to a command that is running in a chat terminal. text is required unless interrupt is true. addNewLine defaults to true; use interrupt: true to send Ctrl+C. Never ask the user for passwords or tokens through this tool; they can type in the terminal themselves. kill_terminal closes the shell instead.",
			inputSchema: {
				type: "object",
				properties: {
					terminalId: { type: "string", description: "Id of the chat terminal to send to, as shown in run_in_terminal's result." },
					text: { type: "string", description: "Text to send. Required unless interrupt is true; empty text is rejected." },
					interrupt: { type: "boolean", description: "Send Ctrl+C to stop the running command; text and addNewLine are then ignored." },
					addNewLine: { type: "boolean", default: true, description: "Press Enter after the text (default true); false types it without running it." },
				},
				required: ["terminalId"],
				additionalProperties: false,
			},
			needsConfirmation: input => record(input).interrupt === true || isInterruptText(record(input).text) ? undefined : dangerous(record(input).text, undefined, rules(), "Send a dangerous command to a terminal"),
			invoke: async (input, token, context) => {
				if (token.isCancellationRequested) {
					throw new vscode.CancellationError();
				}
				const value = record(input);
				const terminalId = requireString(value, "terminalId");
				if (value.interrupt === true || isInterruptText(value.text)) {
					const snapshot = manager.send(terminalId, "\u0003", false, context?.terminalOwner?.id);
					reportFinished(snapshot, context);
					return formatTerminalSnapshot(snapshot, MANAGER_DEFAULT_MAX_CHARS);
				}
				if (typeof value.text !== "string" || value.text.trim() === "") {
					throw new Error("text must be a non-empty string; use interrupt: true to stop a command.");
				}
				const snapshot = manager.send(terminalId, value.text, value.addNewLine !== false, context?.terminalOwner?.id);
				reportFinished(snapshot, context);
				return formatTerminalSnapshot(snapshot, MANAGER_DEFAULT_MAX_CHARS);
			},
		},
		{
			name: "kill_terminal",
			group: CHAT_TOOL_GROUPS.terminal,
			description: "Close a chat terminal and stop its shell. Settles any command still waiting on it as closed.",
			inputSchema: {
				type: "object",
				properties: { terminalId: { type: "string", description: "Id of the chat terminal to close; its command is settled as closed." } },
				required: ["terminalId"],
				additionalProperties: false,
			},
			invoke: async (input, token, context) => {
				if (token.isCancellationRequested) {
					throw new vscode.CancellationError();
				}
				const snapshot = manager.kill(requireString(record(input), "terminalId"), context?.terminalOwner?.id);
				reportFinished(snapshot, context);
				return formatTerminalSnapshot(snapshot, MANAGER_DEFAULT_MAX_CHARS);
			},
		},
	];
}
