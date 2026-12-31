/** Messages between a window and the process a plugin runs in. Types only: the runner loads nothing of the extension. */

/** A terminal command of the chat or of one of its subagents. */
export interface PluginCommand {
	id: string;
	command: string;
	terminalName: string;
	startedAt: number;
	cwd?: string;
}

/** One call of a tool, as a plugin sees it. */
export interface PluginToolCall {
	/** "before" the tool runs, "after" it with its result, or a call of the plugin's own "tool". */
	kind: "before" | "after" | "tool";
	tool: string;
	input: unknown;
	chatId?: string;
	subagent?: boolean;
	result?: { text: string; isError: boolean };
}

export type ToPlugin =
	/** `main` is an absolute path; `expects` is what plugin.json promises and main has to set up. */
	| { t: "init"; id: string; version: string; main: string; hasView: boolean; expects?: { before?: boolean; after?: boolean; tools?: string[] }; project?: { name: string; folder: string } }
	| { t: "call"; n: number; call: PluginToolCall }
	/** Nobody waits for the answer any more. */
	| { t: "cancel"; n: number }
	| { t: "command"; command: PluginCommand }
	/** Output of a command the plugin listens to; the first one carries what was printed before. */
	| { t: "output"; command: string; text: string }
	| { t: "end"; command: string; exitCode?: number; durationMs: number }
	| { t: "action"; view: string; name: string }
	| { t: "ping"; n: number }
	| { t: "stop" };

export type FromPlugin =
	/** Loaded, activated and its own check passed. */
	| { t: "ready" }
	| { t: "failed"; message: string }
	| { t: "view"; view: string; command?: string }
	| { t: "data"; view: string; data: Record<string, unknown> }
	| { t: "close"; view: string; summary?: string }
	| { t: "listen"; command: string }
	| { t: "interrupt"; command: string }
	/** `error` is for the agent: its own tool could not do what was asked. */
	| { t: "answer"; n: number; value?: unknown; error?: string }
	| { t: "log"; text: string }
	| { t: "pong"; n: number; rss: number };
