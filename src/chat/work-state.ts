import { execFile } from "node:child_process";
import * as path from "node:path";
import type * as vscode from "vscode";
import type { ChatCompactionPart } from "./lm-messages";
import type { ChatMessage, ChatPart } from "./shared/protocol";

export const WORK_STATE_MAX_CHARS = 8_000;
const STATUS_MAX_LINES = 40;

export interface WorkStateOptions {
	/** The chat's original messages, before any result was replaced by a stub. */
	history: readonly ChatMessage[];
	/** The new compaction: what it summarizes decides which commands and edits are listed. */
	part: Pick<ChatCompactionPart, "keepFromMessageId" | "trimmedTurn">;
	folders: readonly { name: string; fsPath: string }[];
	/** Path of git; without it the git section is left out. */
	git?: string;
	/** Absolute paths a tool call wrote (the chat's tool source knows). */
	writtenPaths?(name: string, input: unknown): string[];
	token?: vscode.CancellationToken;
	/** For all git commands together (default 8_000). */
	timeoutMs?: number;
	now?: () => number;
}

type ToolCall = Extract<ChatPart, { kind: "toolCall" }>;
interface GitResult { text?: string; timedOut?: boolean }
interface Command {
	order: number;
	label: string;
	cwd?: string;
	state?: string;
	time?: string;
	output?: string;
	checks?: boolean;
}
interface Snapshot {
	terminalId?: string;
	state: string;
	time?: string;
	output?: string;
}

/** Keep terminal output inside the summary and remove non-printing characters. */
function clean(text: string): string {
	// eslint-disable-next-line no-control-regex -- these bytes must not enter the summary.
	return text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
		.replace(/<\/conversation_summary>/gi, match => match.replace("</", "<\\/"));
}

function oneLine(text: string, limit: number): string {
	const line = clean(text).replace(/\s+/g, " ").trim();
	return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

function record(input: unknown): Record<string, unknown> {
	return input && typeof input === "object" ? input as Record<string, unknown> : {};
}

function localDate(time: number): string {
	const date = new Date(time);
	const pad = (number: number): string => String(number).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function summarizedParts(options: WorkStateOptions): ChatPart[] {
	const boundary = options.history.findIndex(message => message.id === options.part.keepFromMessageId);
	if (boundary < 0) {
		return [];
	}
	const parts: ChatPart[] = [];
	for (let index = 0; index < options.history.length; index++) {
		const message = options.history[index];
		if (index < boundary) {
			parts.push(...message.parts);
		} else if (message.id === options.part.trimmedTurn?.messageId) {
			parts.push(...message.parts.slice(0, Math.max(0, options.part.trimmedTurn.fromPart)));
		}
	}
	return parts;
}

function relativePath(file: string, folders: WorkStateOptions["folders"]): string {
	const absolute = path.normalize(file);
	let best: string | undefined;
	let longest = -1;
	for (const folder of folders) {
		const root = path.resolve(folder.fsPath);
		const relative = path.relative(root, absolute);
		if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && root.length > longest) {
			best = relative || ".";
			longest = root.length;
		}
	}
	return (best ?? absolute).replace(/\\/g, "/");
}

function parseSnapshot(text: string): Snapshot {
	const lines = clean(text).split("\n");
	const terminalId = /^Terminal: .*\(terminalId: ([^)]+)\)\s*$/.exec(lines[0])?.[1];
	const outputIndex = lines.findIndex(line => /^Output(?: \(.*\))?:/.test(line));
	const header = lines.slice(1, outputIndex >= 0 ? outputIndex : undefined);
	const state = header.find(line => line.startsWith("State: "));
	if (!terminalId || !state) {
		return { state: oneLine(lines[0] || "Result unavailable", 600) };
	}
	const time = header.find(line => line.startsWith("Time: "));
	const output = outputIndex >= 0 && !/^Output: \(none\)\s*$/.test(lines[outputIndex])
		? lines.slice(outputIndex + 1).join("\n").trim() : undefined;
	return { terminalId, state: oneLine(state, 600), ...(time ? { time: oneLine(time, 600) } : {}), ...(output ? { output } : {}) };
}

function terminalOutput(output: string, limit: number, fromEnd: boolean): string {
	const clipped = fromEnd ? output.slice(-limit) : output.slice(0, limit);
	return clipped.split("\n").filter(line => line.trim().length > 0).map(line => `    ${line}`).join("\n");
}

function formatCommand(command: Command): string {
	const lines = [`- ${command.label}`];
	const details = [command.state, command.time, command.cwd ? `cwd: ${command.cwd}` : undefined].filter(Boolean).join(" · ");
	if (details) {
		lines.push(`  ${details}`);
	}
	if (command.output) {
		const output = terminalOutput(command.output, command.checks ? 600 : 400, !command.checks);
		if (output) { lines.push(output); }
	}
	return lines.join("\n");
}

function toolFacts(options: WorkStateOptions): { files: Array<{ path: string; count: number }>; commands: Command[] } {
	const calls = new Map<string, { call: ToolCall; order: number; command?: Command; target?: Command }>();
	const terminals = new Map<string, Command>();
	const rememberTerminal = (id: string, command: Command): void => {
		if ((terminals.get(id)?.order ?? -1) < command.order) { terminals.set(id, command); }
	};
	const edits: Array<{ order: number; files: string[] }> = [];
	const commands: Command[] = [];
	let order = 0;
	for (const part of summarizedParts(options)) {
		if (part.kind === "toolCall") {
			const input = record(part.input);
			const callOrder = order++;
			const target = typeof input.terminalId === "string" ? terminals.get(input.terminalId) : undefined;
			let command: Command | undefined;
			if (part.name === "run_in_terminal") {
				command = { order: callOrder, label: oneLine(typeof input.command === "string" ? input.command : "(command unavailable)", 300),
					...(typeof input.cwd === "string" ? { cwd: oneLine(input.cwd, 600) } : {}) };
				commands.push(command);
				if (typeof input.terminalId === "string") { rememberTerminal(input.terminalId, command); }
			} else if (part.name === "run_checks") {
				const names = Array.isArray(input.checks) ? input.checks.filter((name): name is string => typeof name === "string") : [];
				command = { order: callOrder, label: oneLine(`run_checks ${names.length ? names.join(", ") : "all"}`, 300), checks: true };
				commands.push(command);
			}
			calls.set(part.callId, { call: part, order: callOrder, ...(command ? { command } : {}), ...(target ? { target } : {}) });
		} else if (part.kind === "toolResult") {
			const found = calls.get(part.callId);
			if (!found) { continue; }
			const { call, command } = found;
			if (!part.isError && options.writtenPaths) {
				try {
					const files = options.writtenPaths(call.name, call.input).filter(file => typeof file === "string" && path.isAbsolute(file));
					if (files.length) { edits.push({ order: found.order, files }); }
				} catch {
					// An unsupported or malformed tool call does not hide other facts.
				}
			}
			if (call.name === "run_checks" && command) {
				command.output = clean(part.text);
			} else if (call.name === "run_in_terminal" && command) {
				const snapshot = parseSnapshot(part.text);
				Object.assign(command, snapshot);
				if (snapshot.terminalId) { rememberTerminal(snapshot.terminalId, command); }
			} else if (["read_terminal", "send_to_terminal", "kill_terminal"].includes(call.name)) {
				const snapshot = parseSnapshot(part.text);
				const inputId = record(call.input).terminalId;
				const id = snapshot.terminalId ?? (typeof inputId === "string" ? inputId : undefined);
				const previous = found.target ?? (id ? terminals.get(id) : undefined);
				if (previous) { Object.assign(previous, snapshot); }
			}
		}
	}
	const byPath = new Map<string, { path: string; count: number }>();
	for (const edit of edits.sort((a, b) => b.order - a.order)) {
		const inCall = new Set<string>();
		for (const file of edit.files) {
			const key = process.platform === "win32" ? path.normalize(file).toLowerCase() : path.normalize(file);
			if (inCall.has(key)) { continue; }
			inCall.add(key);
			const existing = byPath.get(key);
			if (existing) { existing.count++; }
			else { byPath.set(key, { path: clean(relativePath(file, options.folders)), count: 1 }); }
		}
	}
	return { files: [...byPath.values()], commands: commands.slice(-8) };
}

/** All git invocations share one deadline, including repository discovery. */
function runGit(options: WorkStateOptions, folder: string, args: string[], deadline: number): Promise<GitResult> {
	return new Promise(resolve => {
		const remaining = deadline - Date.now();
		if (!options.git || options.token?.isCancellationRequested || remaining <= 0) {
			resolve(remaining <= 0 && !options.token?.isCancellationRequested ? { timedOut: true } : {});
			return;
		}
		let settled = false;
		let child: ReturnType<typeof execFile> | undefined;
		const subscription: { current?: vscode.Disposable } = {};
		const finish = (result: GitResult): void => {
			if (settled) { return; }
			settled = true;
			clearTimeout(timer);
			subscription.current?.dispose();
			resolve(result);
		};
		const stop = (timedOut: boolean): void => {
			try { child?.kill(); } catch { /* The process may already have exited. */ }
			finish(timedOut ? { timedOut: true } : {});
		};
		const timer = setTimeout(() => stop(true), remaining);
		subscription.current = options.token?.onCancellationRequested(() => stop(false));
		if (options.token?.isCancellationRequested) { stop(false); return; }
		try {
			child = execFile(options.git, ["-c", "core.fsmonitor=false", "-c", "color.ui=false", "-c", "core.quotepath=false", "-C", folder, ...args], {
				windowsHide: true, encoding: "utf8", maxBuffer: 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
			}, (error, stdout) => finish(error ? {} : { text: stdout }));
		} catch {
			finish({});
		}
	});
}

function limitedLines(text: string, limit: number, keepLast = false): string {
	const lines = clean(text).trim().split("\n").filter(line => line.length > 0);
	if (lines.length <= limit) { return lines.join("\n"); }
	if (keepLast) { return [...lines.slice(0, limit - 1), `… ${lines.length - limit} more`, lines[lines.length - 1]].join("\n"); }
	return [...lines.slice(0, limit), `… ${lines.length - limit} more`].join("\n");
}

/** A long status loses its end, where git lists new files. Edited files are in the diff as well, so they go last. */
function newFilesFirst(text: string, limit: number): string {
	const lines = text.split(/\r?\n/).filter(line => line.length > 0);
	if (lines.length <= limit) { return text; }
	const edited = (line: string): boolean => /^ ?M/.test(line);
	return [...lines.filter(line => !edited(line)), ...lines.filter(edited)].join("\n");
}

function formatGitPart(label: string, command: string, result: GitResult, limit: number, keepLast = false): string {
	if (result.timedOut) { return `${label}:\n${command}: not available (timed out)`; }
	if (!result.text?.trim()) { return ""; }
	const text = command === "git log" ? result.text.split(/\r?\n/).map(line => {
		const match = /^(\S+\s+\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d{4}\s)(.*)$/.exec(line);
		return match ? `${match[1]}${oneLine(match[2], 120)}` : line;
	}).join("\n") : result.text;
	return `${label}:\n${limitedLines(text, limit, keepLast)}`;
}

async function gitFacts(options: WorkStateOptions): Promise<string> {
	if (!options.git || !options.folders.length) { return ""; }
	const timeout = Number.isFinite(options.timeoutMs) ? Math.max(0, options.timeoutMs!) : 8_000;
	const deadline = Date.now() + timeout;
	const seen = new Set<string>();
	const sections: Array<{ index: number; text: string }> = [];
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < options.folders.length && seen.size < 4 && !options.token?.isCancellationRequested && Date.now() < deadline) {
			const index = next++;
			const folder = options.folders[index];
			const discovery = await runGit(options, folder.fsPath, ["rev-parse", "--show-toplevel"], deadline);
			const root = discovery.text?.trim();
			if (!root || seen.size >= 4) { continue; }
			const key = process.platform === "win32" ? root.toLowerCase() : root;
			if (seen.has(key)) { continue; }
			seen.add(key);
			const [status, unstaged, staged, log] = await Promise.all([
				runGit(options, root, ["status", "--short", "--branch"], deadline),
				runGit(options, root, ["diff", "--stat=120", "--no-ext-diff", "--no-textconv"], deadline),
				runGit(options, root, ["diff", "--cached", "--stat=120", "--no-ext-diff", "--no-textconv"], deadline),
				runGit(options, root, ["log", "-5", "--date=iso", "--format=%h %ad %s"], deadline),
			]);
			if (status.text) { status.text = newFilesFirst(status.text, STATUS_MAX_LINES); }
			const parts = [formatGitPart("Status", "git status", status, STATUS_MAX_LINES), formatGitPart("Not staged", "git diff", unstaged, 30, true),
				formatGitPart("Staged", "git diff --cached", staged, 30, true), formatGitPart("Recent commits", "git log", log, 5)].filter(Boolean);
			if (parts.length) { sections.push({ index, text: `Git: ${clean(folder.name)} (${clean(root)})\n${parts.join("\n")}` }); }
		}
	};
	await Promise.all(Array.from({ length: Math.min(4, options.folders.length) }, () => worker()));
	return sections.sort((a, b) => a.index - b.index).map(section => section.text).join("\n\n");
}

function fitGit(text: string, max: number): string {
	if (text.length <= max) { return text; }
	if (max < 1) { return ""; }
	const prefix = text.slice(0, Math.max(0, max - 2));
	const end = prefix.lastIndexOf("\n");
	return end >= 0 ? `${prefix.slice(0, end)}\n…` : "…";
}

/** Collect bounded facts without relying on the model that wrote the summary. */
export async function collectWorkState(options: WorkStateOptions): Promise<string | undefined> {
	const { files, commands } = toolFacts(options);
	let git = await gitFacts(options);
	if (!git && !files.length && !commands.length) { return undefined; }
	const stamp = `Collected ${localDate(options.now?.() ?? Date.now())} (local time).`;
	let fileCount = Math.min(30, files.length);
	const remainingCommands = [...commands];
	const render = (): string => {
		const fileLines = files.slice(0, fileCount).map(file => `- ${file.path}${file.count > 1 ? ` (${file.count} edits)` : ""}`);
		if (fileCount < files.length) { fileLines.push(`… ${files.length - fileCount} more`); }
		const fileSection = fileLines.length ? `Files edited with tools in the summarized part, newest first:\n${fileLines.join("\n")}` : "";
		const commandSection = remainingCommands.length ? `Last commands of the summarized part, oldest first:\n${remainingCommands.map(formatCommand).join("\n")}` : "";
		return [stamp, git, fileSection, commandSection].filter(Boolean).join("\n\n");
	};
	let text = render();
	while (text.length > WORK_STATE_MAX_CHARS && remainingCommands.length) { remainingCommands.shift(); text = render(); }
	while (text.length > WORK_STATE_MAX_CHARS && fileCount > 0) { fileCount--; text = render(); }
	if (text.length > WORK_STATE_MAX_CHARS && git) {
		const otherLength = text.length - git.length;
		git = fitGit(git, WORK_STATE_MAX_CHARS - otherLength);
		text = render();
	}
	return text.length <= WORK_STATE_MAX_CHARS ? text : `${text.slice(0, WORK_STATE_MAX_CHARS - 2)}\n…`;
}
