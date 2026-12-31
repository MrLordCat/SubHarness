import * as vscode from "vscode";
import { formatDuration } from "../coco/terminal-text";
import type { ChatTrackedCommand } from "./tools/types";

type CommandResult = Awaited<ChatTrackedCommand["finished"]>;

interface TrackedEntry {
	owner: string;
	command: ChatTrackedCommand;
	/** Set once the command ended. */
	result?: CommandResult;
	/** The answer still waits for it; off once holdMs passed. */
	hold: boolean;
	/** holdMs passed while it ran, and the model does not know yet. */
	overdue?: boolean;
}

/** How a chat hands itself what its background commands did: a queued message the user did not write. */
export const COMMAND_REPORTS_PREFIX = "Background command reports:";

const MAX_COMMAND_CHARS = 200;
const NOTE_OUTPUT_CHARS = 1_500;
const REPORT_OUTPUT_CHARS = 2_000;
/** With less room than this a note goes without the output; read_terminal still shows it. */
const MIN_OUTPUT_CHARS = 200;

function oneLine(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > MAX_COMMAND_CHARS ? `${line.slice(0, MAX_COMMAND_CHARS - 1)}…` : line;
}

function outcome(result: CommandResult): string {
	const state = result.state === "closed" ? "its terminal was closed" : result.exitCode === undefined ? "ended without an exit code" : `exit code ${result.exitCode}`;
	return result.durationMs === undefined ? state : `${state}, after ${formatDuration(result.durationMs)}`;
}

function tail(output: string, limit: number): string {
	const text = output.trim();
	return text.length > limit ? `…${text.slice(-(limit - 1))}` : text;
}

/**
 * Commands of one chat that outlived the tool call that started them. The end of each reaches the model once: with
 * the next tool result, with a message once the answer waited for it, or with the next request.
 */
export class BackgroundCommands implements vscode.Disposable {
	private readonly entries = new Set<TrackedEntry>();
	private readonly changed = new vscode.EventEmitter<void>();

	constructor(private readonly now: () => number = Date.now) {}

	/** Fires when a command ends or the answer stops waiting for one. */
	readonly onDidChange = this.changed.event;

	dispose(): void {
		this.entries.clear();
		this.changed.dispose();
	}

	track(owner: string, command: ChatTrackedCommand): void {
		const entry: TrackedEntry = { owner, command, hold: command.hold };
		this.entries.add(entry);
		void command.finished.then(result => {
			entry.result = result;
			if (this.entries.has(entry)) {
				this.changed.fire();
			}
		}, () => {
			this.entries.delete(entry);
			this.changed.fire();
		});
	}

	/** The command's end already reached the model, for example with read_terminal. */
	reported(terminalId: string, startedAt: number | undefined): void {
		for (const entry of this.entries) {
			if (entry.command.terminalId === terminalId && entry.command.startedAt === startedAt) {
				this.entries.delete(entry);
				this.changed.fire();
			}
		}
	}

	/** Commands whose end the model does not know yet. */
	get size(): number {
		return this.entries.size;
	}

	/** The commands of a subagent that is gone go on in their terminals; their end is told to the chat then. */
	transfer(owner: string, to: string): void {
		let moved = false;
		for (const entry of this.entries) {
			if (entry.owner === owner) {
				entry.owner = to;
				moved = true;
			}
		}
		if (moved) {
			this.changed.fire();
		}
	}

	/** Notes on commands that ended, for the owner's next tool result; those that do not fit into `room` wait for the one after. */
	takeNotes(owner: string, room = Number.POSITIVE_INFINITY): string {
		const notes: string[] = [];
		let left = room;
		for (const entry of this.entries) {
			if (entry.owner !== owner || !entry.result) {
				continue;
			}
			const head = `[The command in ${entry.command.terminalName} ended (terminalId: ${entry.command.terminalId}): ${oneLine(entry.command.command)} — ${outcome(entry.result)}.`;
			const output = entry.result.output.trim();
			const space = Math.min(NOTE_OUTPUT_CHARS, left - head.length - 40);
			const note = !output ? `${head} It printed nothing.]`
				: space >= Math.min(MIN_OUTPUT_CHARS, output.length) ? `${head} End of its output:\n${tail(output, space)}]`
				: `${head} read_terminal shows its output.]`;
			if (note.length > left) {
				break;
			}
			notes.push(note);
			left -= note.length + 1;
			this.entries.delete(entry);
		}
		return notes.join("\n");
	}

	/** What the finished answer still waits for; undefined when nothing. */
	waitingFor(owner: string): string | undefined {
		const waiting = this.held(owner);
		return waiting.length > 0 ? `Waiting for background commands: ${waiting.map(entry => `${oneLine(entry.command.command)} (${entry.command.terminalName})`).join(", ")}` : undefined;
	}

	/** Resolves when no command holds the owner's answer any more, or `interrupted` settles first. */
	async settled(owner: string, interrupted: Promise<unknown>): Promise<void> {
		let stopped = false;
		void interrupted.then(() => { stopped = true; }, () => { stopped = true; });
		while (!stopped) {
			const held = this.held(owner);
			if (held.length === 0) {
				return;
			}
			const remaining = Math.min(...held.map(entry => entry.command.startedAt + entry.command.holdMs - this.now()));
			if (remaining <= 0) {
				for (const entry of held) {
					if (entry.command.startedAt + entry.command.holdMs <= this.now()) {
						entry.hold = false;
						entry.overdue = true;
					}
				}
				this.changed.fire();
				continue;
			}
			let timer: ReturnType<typeof setTimeout> | undefined;
			let listener: vscode.Disposable | undefined;
			try {
				await Promise.race([
					interrupted.catch(() => undefined),
					new Promise<void>(resolve => { timer = setTimeout(resolve, Math.min(remaining, 2_147_483_647)); }),
					new Promise<void>(resolve => { listener = this.changed.event(() => resolve()); }),
				]);
			} finally {
				clearTimeout(timer);
				listener?.dispose();
			}
		}
	}

	/** Reports of the owner's background commands that ended, or outlasted their wait, while the answer waited. */
	takeReports(owner: string): string[] {
		const reports: string[] = [];
		for (const entry of this.entries) {
			if (entry.owner !== owner || !entry.command.hold || !(entry.result || entry.overdue)) {
				continue;
			}
			const { command, terminalName, terminalId, startedAt } = entry.command;
			const place = `Terminal: ${terminalName} (terminalId: ${terminalId})`;
			if (entry.result) {
				const output = tail(entry.result.output, REPORT_OUTPUT_CHARS);
				reports.push(`## ${oneLine(command)} (${outcome(entry.result)})\n${place}\n${output ? `End of its output:\n${output}` : "It printed nothing."}`);
				this.entries.delete(entry);
			} else {
				reports.push(`## ${oneLine(command)} (still running after ${formatDuration(this.now() - startedAt)})\n${place}\nThe answer no longer waits for it. Look at it with read_terminal; its end comes with a later tool result.`);
				entry.overdue = false;
			}
		}
		return reports;
	}

	/** Commands that ended between two requests, for the next one; call `delivered` once it was sent. */
	pending(owner: string): { text: string; delivered(): void } | undefined {
		const ended = [...this.entries].filter(entry => entry.owner === owner && entry.result);
		if (ended.length === 0) {
			return undefined;
		}
		const text = ended.map(entry => {
			const output = tail(entry.result!.output, NOTE_OUTPUT_CHARS);
			return `${oneLine(entry.command.command)} (${outcome(entry.result!)}; terminalId: ${entry.command.terminalId})${output ? `\nEnd of its output:\n${output}` : ""}`;
		}).join("\n\n");
		return {
			text: `<background_commands>\nCommands you started earlier ended since your last tool result:\n\n${text}\n</background_commands>`,
			delivered: () => {
				for (const entry of ended) {
					this.entries.delete(entry);
				}
			},
		};
	}

	private held(owner: string): TrackedEntry[] {
		return [...this.entries].filter(entry => entry.owner === owner && entry.hold && !entry.result);
	}
}
