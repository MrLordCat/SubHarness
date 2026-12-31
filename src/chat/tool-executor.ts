import type * as vscode from "vscode";
import type { HookedToolCall, HookedToolOutcome, HookedToolResult } from "../plugins/manager";
import type { ChatToolGroup, ChatToolImage } from "./shared/protocol";
import { PARALLEL_BUILTIN_TOOLS, TOOL_INPUT_NOT_OBJECT, type ChatTool, type ChatToolConfirmation, type ChatToolInvokeContext, type ParallelToolDefinition } from "./tools/types";
import { describeSchemaFields, ignoredArgumentsNote, splitUnknownArguments, strictToolSchema } from "./tools/unknown-arguments";

export interface ChatToolCallContext extends ChatToolInvokeContext {
	/** Resolves true when the user allows the call; a cancelled turn resolves false. */
	approve(confirmation: ChatToolConfirmation): Promise<boolean>;
	/** A plugin gave the call another input. */
	inputChanged?(input: unknown): void;
}

/** Plugins that change calls and results; see PluginManager. */
export interface ChatToolHooks {
	beforeTool(call: HookedToolCall, signal?: AbortSignal): Promise<HookedToolOutcome>;
	afterTool(call: HookedToolCall, result: HookedToolResult, signal?: AbortSignal): Promise<HookedToolResult | undefined>;
}

/** What the chat controller needs from the tool layer; groups and setEnabled feed the tool picker. */
export interface ChatToolSource {
	readonly tools: readonly vscode.LanguageModelChatTool[];
	invoke(name: string, input: unknown, token: vscode.CancellationToken, context?: ChatToolCallContext): Promise<{ text: string; isError: boolean; images?: ChatToolImage[] }>;
	groups?(): ChatToolGroup[];
	setEnabled?(names: readonly string[], enabled: boolean): Promise<void>;
	/** True when the tool never changes files; unknown tools count as writing. */
	isReadOnly?(name: string): boolean;
	/** Absolute paths the call may write; empty when the tool does not report them. */
	writtenPaths?(name: string, input: unknown): string[];
}

export interface ChatToolCatalogLike {
	enabledTools(): ChatTool[];
	groups(): ChatToolGroup[];
	setEnabled(names: readonly string[], enabled: boolean): Promise<void>;
}

export const DENIED_TOOL_RESULT = "The user denied this tool call. Do not retry it; ask the user how to proceed if it is needed.";

function confirmationFor(tool: ChatTool, input: unknown): ChatToolConfirmation | undefined {
	try {
		return tool.needsConfirmation?.(input);
	} catch (error) {
		// A check that fails must not let the call through unseen.
		return { title: `Run ${tool.name}`, detail: JSON.stringify(input, undefined, 2) ?? "", reason: `The safety check failed: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/**
 * A call of a tool the chat cannot offer. The main agent can look the tool up and ask for it; a subagent has no
 * list_tools or request_tools, so it can only pick among the tools it was given.
 */
function missingToolText(name: string, context?: ChatToolCallContext): string {
	const guidance = context?.listTools && context?.requestTools
		? "Call list_tools to see available tools, then request_tools with the exact name."
		: "Use one of the tools you were given.";
	return `Tool "${name}" is not enabled. ${guidance}`;
}

/** Names the tool and its fields when the call's arguments are not an object, a message only they can explain. */
function describeInvokeError(error: unknown, tool: ChatTool): unknown {
	if (!(error instanceof Error) || error.message !== TOOL_INPUT_NOT_OBJECT) {
		return error;
	}
	const fields = describeSchemaFields(tool.inputSchema);
	return new Error(`Tool input for ${tool.name} must be a JSON object${fields.length > 0 ? ` with these fields: ${fields.join(", ")}` : ""}.`);
}

/** Offers the enabled catalog tools to the agent loop and holds calls that need the user's approval. */
export function createChatToolSource(catalog: ChatToolCatalogLike, hooks?: ChatToolHooks): ChatToolSource {
	const source = createToolSource(catalog);
	return hooks ? withHooks(source, hooks) : source;
}

/** Plugins change a call before it is checked, so the user approves what really runs. */
function withHooks(source: ChatToolSource, hooks: ChatToolHooks): ChatToolSource {
	return {
		get tools() { return source.tools; },
		groups: source.groups,
		setEnabled: source.setEnabled,
		isReadOnly: source.isReadOnly,
		writtenPaths: source.writtenPaths,
		async invoke(name, input, token, context) {
			const abort = new AbortController();
			const cancelled = token.onCancellationRequested(() => abort.abort());
			try {
				const call: HookedToolCall = { tool: name, input, subagent: context !== undefined && !context.runSubagent, ...(context?.chatId ? { chatId: context.chatId } : {}) };
				const before = await hooks.beforeTool(call, abort.signal);
				if (before.answer) {
					return before.answer;
				}
				if (before.changed) {
					context?.inputChanged?.(before.input);
				}
				let result: Awaited<ReturnType<ChatToolSource["invoke"]>>;
				try {
					result = await source.invoke(name, before.input, token, context);
				} catch (error) {
					if (token.isCancellationRequested) {
						throw error;
					}
					result = { text: error instanceof Error ? error.message : String(error), isError: true };
				}
				// The user's no says nothing about the plugin.
				if (result.text !== DENIED_TOOL_RESULT) {
					before.settled(result.isError);
				}
				const after = await hooks.afterTool({ ...call, input: before.input }, { text: result.text, isError: result.isError }, abort.signal);
				return { ...result, ...after, text: [after?.text ?? result.text, ...(before.notes.length > 0 ? [before.notes.join("\n")] : [])].join("\n\n") };
			} finally {
				cancelled.dispose();
			}
		},
	};
}

function createToolSource(catalog: ChatToolCatalogLike): ChatToolSource {
	return {
		get tools(): readonly vscode.LanguageModelChatTool[] {
			return catalog.enabledTools().map((tool): ParallelToolDefinition => ({
				name: tool.name, description: tool.description, inputSchema: strictToolSchema(tool.inputSchema),
				...(!tool.needsConfirmation && (tool.parallel === true || PARALLEL_BUILTIN_TOOLS.get(tool.name) === tool.group) ? { parallel: true } : {}),
			}));
		},
		async invoke(name, rawInput, token, context) {
			const tool = catalog.enabledTools().find(candidate => candidate.name === name);
			if (!tool) {
				return { text: missingToolText(name, context), isError: true };
			}
			// An argument the tool does not take is left out, and the result says so.
			const { input, ignored } = splitUnknownArguments(tool.inputSchema, rawInput);
			const confirmation = confirmationFor(tool, input);
			if (confirmation && !(context && await context.approve(confirmation))) {
				return { text: DENIED_TOOL_RESULT, isError: true };
			}
			const output = await tool.invoke(input, token, {
				terminalOwner: context?.terminalOwner,
				chatId: context?.chatId,
				callId: context?.callId,
				resultChars: context?.resultChars,
				runSubagent: context?.runSubagent,
				closeSubagent: context?.closeSubagent,
				waitSubagents: context?.waitSubagents,
				askQuestions: context?.askQuestions,
				listTools: context?.listTools,
				requestTools: context?.requestTools,
				changesDiff: context?.changesDiff,
				trackCommand: context?.trackCommand,
				commandReported: context?.commandReported,
			}).catch(error => {
				const described = describeInvokeError(error, tool);
				if (ignored.length > 0 && described instanceof Error) {
					described.message = `${described.message}\n\n${ignoredArgumentsNote(tool.name, ignored, tool.inputSchema)}`;
				}
				throw described;
			});
			const result = typeof output === "string" ? { text: output } : output;
			const text = ignored.length > 0 ? `${result.text}\n\n${ignoredArgumentsNote(tool.name, ignored, tool.inputSchema)}` : result.text;
			return { text, isError: false, ...(result.images && result.images.length > 0 ? { images: result.images } : {}) };
		},
		groups: () => catalog.groups(),
		setEnabled: (names, enabled) => catalog.setEnabled(names, enabled),
		isReadOnly: name => catalog.enabledTools().find(tool => tool.name === name)?.readOnly === true,
		writtenPaths(name, input) {
			try {
				return catalog.enabledTools().find(tool => tool.name === name)?.writes?.(input) ?? [];
			} catch {
				return [];
			}
		},
	};
}
