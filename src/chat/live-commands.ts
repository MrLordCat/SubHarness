/**
 * Commands of this window's chats while they run: the chat shows the end of their output under the row of the call and
 * can stop them. A command that ends at once is never announced, so a quick answer does not flicker.
 */
import type { TerminalCommand, TerminalCommandListener } from "../coco/terminal-manager";
import type { ChatLiveCommand } from "./shared/protocol";

export interface LiveCommandChange {
	chatId: string;
	command: ChatLiveCommand;
}

export interface LiveCommandOptions {
	/** How long a command runs before it shows (default 1.5 s). */
	delayMs?: number;
	/** Least time between two updates of one command (default 400 ms). */
	everyMs?: number;
}

const DELAY_MS = 1_500;
const EVERY_MS = 400;
const OUTPUT_CHARS = 6_000;
/** Ended commands kept, so a chat that is opened again still shows how a background command ended. */
const KEEP_ENDED = 30;

interface Entry {
	chatId: string;
	callId: string;
	command: TerminalCommand;
	shown: boolean;
	timer?: ReturnType<typeof setTimeout>;
	ended?: { exitCode?: number; durationMs: number };
}

export class LiveCommands implements TerminalCommandListener {
	private readonly entries = new Map<string, Entry>();
	private readonly listeners = new Set<(change: LiveCommandChange) => void>();

	constructor(private readonly options: LiveCommandOptions = {}) {}

	readonly onChange = (listener: (change: LiveCommandChange) => void): { dispose(): void } => {
		this.listeners.add(listener);
		return { dispose: () => { this.listeners.delete(listener); } };
	};

	started(command: TerminalCommand): void {
		const { origin } = command;
		// A subagent's command has no row of its own in the chat.
		if (!origin?.callId) {
			return;
		}
		const entry: Entry = { chatId: origin.chatId, callId: origin.callId, command, shown: false };
		this.entries.set(command.id, entry);
		entry.timer = setTimeout(() => this.tell(entry), this.options.delayMs ?? DELAY_MS);
	}

	output(id: string): void {
		const entry = this.entries.get(id);
		if (entry?.shown) {
			entry.timer ??= setTimeout(() => this.tell(entry), this.options.everyMs ?? EVERY_MS);
		}
	}

	ended(id: string, end: { exitCode?: number; durationMs: number }): void {
		const entry = this.entries.get(id);
		if (!entry) {
			return;
		}
		if (!entry.shown) {
			clearTimeout(entry.timer);
			this.entries.delete(id);
			return;
		}
		entry.ended = end;
		this.tell(entry);
		const over = [...this.entries].filter(([, item]) => item.ended);
		for (const [old, item] of over.slice(0, Math.max(0, over.length - KEEP_ENDED))) {
			clearTimeout(item.timer);
			this.entries.delete(old);
		}
	}

	list(chatId: string): ChatLiveCommand[] {
		return [...this.entries.values()].filter(entry => entry.shown && entry.chatId === chatId).map(view);
	}

	/** Ctrl+C for the command of this call; false when none of this chat runs under it. */
	stop(chatId: string, callId: string): boolean {
		const entry = [...this.entries.values()].find(item => item.chatId === chatId && item.callId === callId && !item.ended);
		entry?.command.interrupt();
		return entry !== undefined;
	}

	dispose(): void {
		for (const entry of this.entries.values()) {
			clearTimeout(entry.timer);
		}
		this.entries.clear();
		this.listeners.clear();
	}

	private tell(entry: Entry): void {
		clearTimeout(entry.timer);
		entry.timer = undefined;
		entry.shown = true;
		const change = { chatId: entry.chatId, command: view(entry) };
		for (const listener of [...this.listeners]) {
			listener(change);
		}
	}
}

function view(entry: Entry): ChatLiveCommand {
	return {
		callId: entry.callId, startedAt: entry.command.startedAt, output: entry.command.output(OUTPUT_CHARS),
		...(entry.ended ? { ended: { ...entry.ended } } : {}),
	};
}
