import type { ChatPart } from "../shared/protocol";
import { SUBAGENT_TOOL_NAME } from "../tools/subagent-tool";

type ToolCallPart = Extract<ChatPart, { kind: "toolCall" }>;
type ThinkingPart = Extract<ChatPart, { kind: "thinking" }>;

export interface ChainItem {
	/** Position in the message's parts. */
	index: number;
	part: ToolCallPart | ThinkingPart;
}

export type PartUnit =
	| { kind: "part"; index: number; part: ChatPart }
	| { kind: "chain"; index: number; items: ChainItem[] };

/**
 * Splits an answer into what it says and the work between: tool calls and thinking with nothing said in between
 * are one chain. A subagent call stays a card of its own; a result belongs to its call and is no unit.
 */
export function groupParts(parts: readonly ChatPart[]): PartUnit[] {
	const calls = new Set(parts.flatMap(part => part.kind === "toolCall" ? [part.callId] : []));
	const units: PartUnit[] = [];
	let chain: ChainItem[] | undefined;
	parts.forEach((part, index) => {
		if (part.kind === "thinking" || (part.kind === "toolCall" && part.name !== SUBAGENT_TOOL_NAME)) {
			if (!chain) {
				chain = [];
				units.push({ kind: "chain", index, items: chain });
			}
			chain.push({ index, part });
			return;
		}
		if (part.kind === "subagent" || (part.kind === "toolResult" && calls.has(part.callId)) || (part.kind === "text" && !part.text.trim())) {
			return;
		}
		chain = undefined;
		units.push({ kind: "part", index, part });
	});
	return units;
}

/** Rows of a working chain that stay in view; earlier ones fold into its header. */
export const CHAIN_TAIL = 4;

/** How many items at the start of a chain are folded. pinned: rows from there on stay, because the user opened one. */
export function foldedItems(chain: { items: number; tools: number; active: boolean; open: boolean; pinned: number | undefined }): number {
	if (chain.open || chain.tools < 2) {
		return 0;
	}
	const folded = chain.active ? Math.max(0, chain.items - CHAIN_TAIL) : chain.items;
	return Math.min(chain.pinned ?? folded, folded);
}

const CATEGORIES: ReadonlyArray<readonly [label: string, tools: ReadonlySet<string>]> = [
	["edited", new Set(["create_file", "replace_string_in_file", "multi_replace_string_in_file", "rename_symbol", "delete_file"])],
	["ran", new Set(["run_in_terminal", "run_checks", "runTests"])],
	["read", new Set(["read_file", "list_dir", "view_image", "fetch_webpage"])],
	["searched", new Set(["file_search", "grep_search", "list_code_usages", "workspace_symbols"])],
];

/** "edited 2 · ran 1 · read 5 · other 1"; undefined when the chat knows none of the tools. */
export function chainSummary(names: readonly string[]): string | undefined {
	const counts = CATEGORIES.map(([label, tools]) => [label, names.filter(name => tools.has(name)).length] as const).filter(([, count]) => count > 0);
	if (counts.length === 0) {
		return undefined;
	}
	const other = names.length - counts.reduce((sum, [, count]) => sum + count, 0);
	return [...counts, ...(other > 0 ? [["other", other] as const] : [])].map(([label, count]) => `${label} ${count}`).join(" · ");
}
