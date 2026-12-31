import type * as vscode from "vscode";
import type { ChatApprovalKind, ChatQuestion, ChatQuestionAnswer, ChatToolGroup, ChatToolImage } from "../shared/protocol";

export interface ChatToolOutput {
	text: string;
	images?: ChatToolImage[];
}

/** Largest image a tool result may carry; view_image and external tools share it. */
export const MAX_IMAGE_BYTES = 3_750_000;

/**
 * The message of the low-level guard that rejects non-object arguments. The tool source adds the tool's name and
 * expected fields to it, since only it knows both.
 */
export const TOOL_INPUT_NOT_OBJECT = "Tool input must be an object.";

/** Shown to the user before a call that the approval policy holds back. */
export interface ChatToolConfirmation {
	title: string;
	/** What will run: the command line, the target path. */
	detail: string;
	/** Why the call is held: the matched dangerous-command rule, a path outside the workspace. */
	reason: string;
	/**
	 * Kinds of action the call belongs to. It runs without asking once every kind is always allowed,
	 * so a command matching two rules needs both. Absent: the call asks every time.
	 */
	kinds?: ChatApprovalKind[];
}

export interface SubagentModelOption {
	id: string;
	/** Name as shown in the model picker; the tool's model enum uses it. */
	label: string;
	useWhen: string;
}

/** A subagent model that cannot start now: its subscription limit is used up on every account. */
export interface UnavailableSubagentModel {
	id: string;
	label: string;
	/** Why, e.g. "Codex 1: ChatGPT subscription limit reached (100%)". */
	reason: string;
	/** When the limit resets, epoch milliseconds, when the provider reports it. */
	until?: number;
}

export interface SubagentRequest {
	description: string;
	prompt: string;
	/** Absent when subagentId continues an open subagent, which keeps its model. */
	model?: SubagentModelOption;
	/** The subagent stays open after its report for follow-up tasks. */
	keepOpen?: boolean;
	background?: boolean;
	/** Continues this open subagent with prompt as its next task. */
	subagentId?: string;
	/** Runs the task in another project's window (a name or id from remote_projects); model is then that window's. */
	project?: string;
	/** The model name as written for a project task, matched against that project's task models. */
	remoteModel?: string;
	/** Workspace files sent with a project task; they land in that project's task folder. */
	files?: string[];
	/** An existing chat of that project (an id or a unique title) to add the task to; it runs on that chat's model. */
	chat?: string;
}

/** What the user did with a request_tools call. */
export interface ChatToolRequestResult {
	enabled: string[];
	declined: string[];
	alreadyEnabled: string[];
	unknown: string[];
	dismissed: boolean;
	/** When the enabled tools reach the model; absent means the next request. */
	availableFrom?: "nextRequest" | "nextMessage";
}

/** A terminal command that outlives its tool call. */
export interface ChatTrackedCommand {
	terminalId: string;
	terminalName: string;
	command: string;
	startedAt: number;
	/** True for background mode: the answer stays open until the command ends or holdMs passed. */
	hold: boolean;
	/** How long the answer waits for a held command. */
	holdMs: number;
	finished: Promise<{ state: string; exitCode?: number; durationMs?: number; output: string; truncated: boolean }>;
}

/** Host services for one call; only the chat controller can provide them. */
export interface ChatToolInvokeContext {
	/** Whose terminals the terminal tools use: the chat or one subagent run. */
	terminalOwner?: { id: string; label: string };
	/** The chat the call belongs to, also for a subagent's call. */
	chatId?: string;
	callId?: string;
	/**
	 * Characters of one result the model's provider forwards uncut (Claude 16k, Codex 12k, HTTP 24k by default).
	 * Tools that page their output fit it and say how to continue; undefined when the provider does not cut.
	 */
	resultChars?: number;
	/** Runs a nested agent turn and resolves with its final report; absent inside a subagent. */
	runSubagent?(request: SubagentRequest, token: vscode.CancellationToken): Promise<string>;
	/** Closes an open subagent of this chat and resolves with a short result; absent inside a subagent. */
	closeSubagent?(subagentId: string): Promise<string>;
	waitSubagents?(ids: string[] | undefined, timeoutMs: number, token: vscode.CancellationToken): Promise<string>;
	/** Asks the user in the chat and resolves with the answers; undefined when skipped; absent inside a subagent. */
	askQuestions?(questions: ChatQuestion[], token: vscode.CancellationToken): Promise<ChatQuestionAnswer[] | undefined>;
	/** Every tool the chat can offer, with its on/off state; absent inside a subagent. */
	listTools?(): ChatToolGroup[];
	/** Asks the user to enable tools; absent inside a subagent. */
	requestTools?(names: string[], reason: string, token: vscode.CancellationToken): Promise<ChatToolRequestResult>;
	/**
	 * Unified diff of the files the chat's agent changed: in the running turn, or everything waiting for Keep or
	 * Undo. A subagent sees its parent turn's changes, so a reviewer subagent can check them. Absent without
	 * change tracking.
	 */
	changesDiff?(options: ChatChangesDiffRequest): Promise<string>;
	/** Hands over a command that still ran when its call returned; the host tells the model when it ends. */
	trackCommand?(command: ChatTrackedCommand): void;
	/** The end of the terminal's command that started at this time reached the model in a tool result, so the host need not report it. */
	commandReported?(terminalId: string, startedAt: number | undefined): void;
}

/** What a changes_diff call asks for; see ChatChangeDiffOptions. */
export interface ChatChangesDiffRequest {
	scope: "turn" | "pending";
	paths?: string[];
	contextLines?: number;
	maxChars?: number;
}

/** A tool the chat can call; invoke throws on failure and the message becomes an error result. */
export interface ChatTool {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: object;
	/** Tool picker group id; see CHAT_TOOL_GROUPS. */
	readonly group: string;
	/** Never changes files, so the change tracker does not snapshot before it. */
	readonly readOnly?: boolean;
	/** Safe to run alongside other marked tools. Approval-requiring tools remain sequential. */
	readonly parallel?: boolean;
	/** Absolute paths this call may write; lets parallel chats tell their changes apart. */
	writes?(input: unknown): string[];
	/** Returns a confirmation when this exact call must be approved by the user; undefined runs it at once. */
	needsConfirmation?(input: unknown): ChatToolConfirmation | undefined;
	/** False hides the tool from the model and the picker, e.g. when no model can serve it. */
	available?(): boolean;
	invoke(input: unknown, token: vscode.CancellationToken, context?: ChatToolInvokeContext): Promise<string | ChatToolOutput>;
}

/** The extra marker stays on the VS Code tool definition through provider adapters. */
export type ParallelToolDefinition = vscode.LanguageModelChatTool & { readonly parallel?: boolean };

/** Built-ins whose implementations live outside the core tools module. */
export const PARALLEL_BUILTIN_TOOLS: ReadonlyMap<string, string> = new Map([
	["list_code_usages", "search"], ["workspace_symbols", "search"], ["fetch_webpage", "web"],
]);

export const CHAT_TOOL_GROUPS = {
	files: "files",
	search: "search",
	web: "web",
	terminal: "terminal",
	diagnostics: "diagnostics",
	planning: "planning",
	agents: "agents",
	bridge: "bridge",
	plugins: "plugins",
} as const;
