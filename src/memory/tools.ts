import { resultBudget } from "../chat/tools/result-budget";
import { CHAT_TOOL_GROUPS, type ChatTool, type ChatToolInvokeContext } from "../chat/tools/types";
import { MAX_TITLE_CHARS, normalizeText } from "./memory-entry";
import { renderMemoryReview } from "./memory-review";
import { filterEntriesVisibleInWorkspace, getCurrentWorkspaceScopeId } from "./scope";
import type { SharedMemoryService } from "./shared-memory-service";
import type { SharedMemoryKind } from "./types";

type AgentMemoryScope = "global" | "workspace";

interface StoreMemoryInput {
	id?: string;
	title: string;
	content: string;
	tags?: string[];
	keywords?: string[];
	pinned?: boolean;
	scope: AgentMemoryScope;
	kind?: SharedMemoryKind;
	sourceUrl?: string;
	verifiedAt?: string;
	expiresAt?: string;
}

interface SearchMemoryInput {
	query?: string;
	limit?: number;
	includeExpired?: boolean;
	scope?: AgentMemoryScope;
	/** Return every character of matching entries (default clips long content). */
	full?: boolean;
	review?: boolean;
	offset?: number;
}

interface DeleteMemoryInput {
	id?: string;
	ids?: unknown;
	scope: AgentMemoryScope;
}

/** Names of the chat's memory tools; saved on/off choices in the tool picker are keyed by them. */
export const MEMORY_TOOL_NAMES = {
	store: "llamacpp_store_memory",
	search: "llamacpp_search_memory",
	delete: "llamacpp_delete_memory",
} as const;

const SCOPE_ENUM = ["global", "workspace"];
const MAX_DELETE_IDS = 100;

const STORE_SCHEMA = {
	type: "object",
	properties: {
		id: { type: "string", description: "Existing memory entry id to update. Omit to create a new entry." },
		title: { type: "string", description: `Short descriptive title for the durable fact or decision, at most ${MAX_TITLE_CHARS} characters.` },
		content: { type: "string", description: "Self-contained memory content that remains understandable in a future chat." },
		tags: { type: "array", items: { type: "string" }, description: "Optional lowercase search tags." },
		keywords: {
			type: "array",
			items: { type: "string" },
			description: "8 to 16 words or short phrases a future request about this may use: in English and in the user's language, with synonyms, names of features and symptoms. Search relies on them; they are not shown with the entry. Give them for every new entry.",
		},
		pinned: { type: "boolean", description: "Prioritize this entry after it passes scope, expiry, and relevance checks." },
		scope: {
			type: "string",
			enum: SCOPE_ENUM,
			description: "Required destination. Use global only when useful in every project; use workspace for the current project. The workspace identity is filled securely by the extension.",
		},
		kind: {
			type: "string",
			enum: ["preference", "decision", "environment", "workflow", "externalFact", "other"],
			description: "Semantic type. externalFact requires sourceUrl and verifiedAt.",
		},
		sourceUrl: { type: "string", description: "Primary source URL for an externally verified fact." },
		verifiedAt: { type: "string", description: "ISO date/time when the external fact was verified." },
		expiresAt: { type: "string", description: "Optional ISO date/time after which the entry is excluded from automatic retrieval." },
	},
	required: ["title", "content", "scope"],
	additionalProperties: false,
};

const SEARCH_SCHEMA = {
	type: "object",
	properties: {
		query: { type: "string", description: "Keywords describing the memory to retrieve." },
		limit: { type: "number", minimum: 1, maximum: 50, description: "Maximum number of entries to return." },
		includeExpired: { type: "boolean", description: "Include expired entries for maintenance and review." },
		scope: { type: "string", enum: SCOPE_ENUM, description: "Optionally restrict results to global memory or memory owned by the current project." },
		full: { type: "boolean", description: "Return the complete text of every entry instead of clipping long ones (default false)." },
		review: { type: "boolean", description: "For cleaning the memory: a report of likely duplicates, expired, oldest and longest entries, then all entries in full, page by page. query, limit and full are ignored." },
		offset: { type: "number", minimum: 0, description: "With review: the entry to continue from, as the last page says." },
	},
	additionalProperties: false,
};

const DELETE_SCHEMA = {
	type: "object",
	properties: {
		id: { type: "string", description: "Exact id of the memory entry to delete. Give exactly one of id and ids." },
		ids: {
			type: "array",
			items: { type: "string", description: "Exact id of a memory entry." },
			minItems: 1,
			maxItems: MAX_DELETE_IDS,
			description: `Exact ids of several entries of the same scope to delete at once, 1 to ${MAX_DELETE_IDS}. Give exactly one of id and ids.`,
		},
		scope: { type: "string", enum: SCOPE_ENUM, description: "Required scope of the entries. Workspace deletion is restricted to the current project." },
	},
	required: ["scope"],
	additionalProperties: false,
};

function resolveScope(scope: AgentMemoryScope): { scope: AgentMemoryScope; scopeId?: string } {
	if (scope === "global") {
		return { scope };
	}
	if (scope !== "workspace") {
		throw new Error('Memory scope must be either "global" or "workspace".');
	}
	const scopeId = getCurrentWorkspaceScopeId();
	if (!scopeId) {
		throw new Error("Project memory requires an open VS Code workspace.");
	}
	return { scope, scopeId };
}

function inputObject<T>(input: unknown): T {
	return (typeof input === "object" && input !== null ? input : {}) as T;
}

async function storeMemory(memory: SharedMemoryService, input: StoreMemoryInput): Promise<string> {
	const destination = resolveScope(input.scope);
	await memory.refresh();
	const existing = input.id ? memory.get(input.id) : undefined;
	if (existing?.scope === "workspace" && existing.scopeId !== getCurrentWorkspaceScopeId()) {
		throw new Error("Cannot update memory owned by another project.");
	}
	if (existing?.scope === "model") {
		throw new Error("Legacy model-scoped memory cannot be changed through the two-scope memory tool.");
	}
	const entry = await memory.upsert({ ...input, ...destination });
	const label = entry.scope === "global" ? "global" : "project";
	const estimatedTokens = Math.ceil(entry.content.length / 4);
	const lines = [
		`Saved ${label}/${entry.kind} memory ${entry.id}: ${entry.title}`,
		`Size: ${entry.content.length} chars (~${estimatedTokens} tokens).`,
	];
	if (entry.title !== normalizeText(input.title, Number.MAX_SAFE_INTEGER)) {
		lines.push(
			`Warning: the title is longer than ${MAX_TITLE_CHARS} characters and was cut to: "${entry.title}". ` +
			`Save the entry again by id ${entry.id} with a shorter title if the end matters.`
		);
	}
	if (input.id && !existing) {
		lines.push(`Note: no entry had the id ${input.id}, so a new one was created. If you meant to update an entry, search for its current id.`);
	}
	if (!entry.keywords) {
		lines.push("Note: the entry has no keywords, so requests in another language or with other words may not find it. Save it again by id with keywords.");
	}
	for (const candidate of memory.similarEntries(entry, 2, { workspaceId: getCurrentWorkspaceScopeId() })) {
		lines.push(
			`Warning: close to existing ${candidate.id} "${candidate.title}" (similarity ${candidate.similarity.toFixed(2)}). ` +
			`Update that id if this is the same fact; keep each entry one thought.`
		);
	}
	return lines.join("\n");
}

async function searchMemory(memory: SharedMemoryService, input: SearchMemoryInput, context?: ChatToolInvokeContext): Promise<string> {
	const selectedScope = input.scope ? resolveScope(input.scope) : undefined;
	await memory.refresh();
	if (input.review === true) {
		const workspaceId = selectedScope?.scopeId ?? getCurrentWorkspaceScopeId();
		const visible = filterEntriesVisibleInWorkspace(memory.list(), workspaceId)
			.filter(entry => !selectedScope || entry.scope === selectedScope.scope);
		return renderMemoryReview(visible, {
			offset: Number(input.offset) || 0,
			// The review lists entries in full; a bigger page means fewer pages for models that take more text.
			pageChars: resultBudget(40_000, context?.resultChars),
		});
	}
	const entries = memory.search(input.query ?? "", input.limit ?? 12, {
		workspaceId: selectedScope?.scopeId ?? getCurrentWorkspaceScopeId(),
		includeExpired: input.includeExpired === true,
		scope: selectedScope?.scope,
	});
	if (entries.length === 0) {
		return "No matching shared memory entries.";
	}
	return entries.map(entry => {
		const metadata = [
			`${entry.scope}/${entry.kind}`,
			entry.sourceUrl ? `source=${entry.sourceUrl}` : undefined,
			entry.verifiedAt ? `verified=${entry.verifiedAt}` : undefined,
			entry.expiresAt ? `expires=${entry.expiresAt}` : undefined,
			`chars=${entry.content.length}`,
		].filter(Boolean).join("; ");
		const body = input.full === true ? entry.content : clipMemoryContent(entry.content);
		return `- [${entry.id}] ${entry.title} (${metadata})\n${body}`;
	}).join("\n\n") + formatSearchMetrics(entries);
}

function deleteIds(input: DeleteMemoryInput): string[] | undefined {
	// Some models fill every field of a tool, the unused one with an empty value.
	const single = typeof input.id === "string" && input.id.trim() !== "";
	if (single === (input.ids !== undefined && input.ids !== null)) {
		throw new Error('Give exactly one of "id" and "ids".');
	}
	if (single) {
		return undefined;
	}
	if (!Array.isArray(input.ids)) {
		throw new Error('"ids" must be an array of memory entry ids.');
	}
	if (input.ids.length === 0) {
		throw new Error('"ids" must contain at least one id.');
	}
	if (input.ids.length > MAX_DELETE_IDS) {
		throw new Error(`At most ${MAX_DELETE_IDS} ids can be deleted at once.`);
	}
	const ids: string[] = [];
	const seen = new Set<string>();
	for (const value of input.ids) {
		if (typeof value !== "string" || value.trim() === "") {
			throw new Error('Every entry in "ids" must be a non-empty string.');
		}
		const id = value.trim();
		if (!seen.has(id)) {
			seen.add(id);
			ids.push(id);
		}
	}
	return ids;
}

async function deleteMemory(memory: SharedMemoryService, input: DeleteMemoryInput): Promise<string> {
	const ids = deleteIds(input);
	const selected = resolveScope(input.scope);
	const context = {
		scope: selected.scope,
		...(selected.scopeId ? { workspaceId: selected.scopeId } : {}),
	};
	const label = selected.scope === "global" ? "global" : "project";
	if (ids === undefined) {
		const id = input.id ?? "";
		const removed = await memory.remove(id, context);
		return removed
			? `Deleted ${label} memory ${id}.`
			: `No ${label} memory ${id} is visible in the selected scope.`;
	}
	const removed = await memory.removeMany(ids, context);
	const removedIds = new Set(removed.map(entry => entry.id));
	const missing = ids.filter(id => !removedIds.has(id));
	const lines = [
		`Deleted ${removed.length} of ${ids.length} ${label} memory entries:`,
		...removed.map(entry => `- ${entry.id} ${entry.title}`),
	];
	if (missing.length > 0) {
		lines.push(`Not found in this scope: ${missing.join(", ")}. They may be in the other scope or already deleted.`);
	}
	return lines.join("\n");
}

/** Long entries dominate the model context; show head+tail and the omitted size. */
export function clipMemoryContent(content: string, headChars = 600, tailChars = 300): string {
	if (content.length <= headChars + tailChars) {
		return content;
	}
	const omitted = content.length - headChars - tailChars;
	return `${content.slice(0, headChars)}\n…[${omitted} chars omitted — pass full: true if the exact text is required]…\n${content.slice(-tailChars)}`;
}

function formatSearchMetrics(entries: readonly { content: string }[]): string {
	if (entries.length === 0) {
		return "";
	}
	const totalChars = entries.reduce((sum, entry) => sum + entry.content.length, 0);
	return `\n\n-- ${entries.length} entries, ${totalChars} chars (~${Math.ceil(totalChars / 4)} tokens)`;
}

/**
 * The chat's shared-memory tools. They touch no workspace files, so the change
 * tracker skips them, and they run without any VS Code confirmation dialog.
 */
export function createMemoryTools(memory: SharedMemoryService): ChatTool[] {
	return [
		{
			name: MEMORY_TOOL_NAMES.store,
			description: "Create or update a durable, user-approved memory entry. Choose scope explicitly: workspace for this project's paths, commands, architecture, decisions and environment; global only for what helps in every project, such as stable user preferences and reusable workflows. Do not store secrets, transient chat details or guesses.",
			inputSchema: STORE_SCHEMA,
			group: CHAT_TOOL_GROUPS.bridge,
			readOnly: true,
			invoke: async input => storeMemory(memory, inputObject<StoreMemoryInput>(input)),
		},
		{
			name: MEMORY_TOOL_NAMES.search,
			description: "Search durable memory visible to the current project. Without scope, results include global memory plus memory belonging to the current project. Set global or workspace to restrict the search. An empty query lists recent and pinned entries.",
			inputSchema: SEARCH_SCHEMA,
			group: CHAT_TOOL_GROUPS.bridge,
			readOnly: true,
			invoke: async (input, _token, context) => searchMemory(memory, inputObject<SearchMemoryInput>(input), context),
		},
		{
			name: MEMORY_TOOL_NAMES.delete,
			description: "Delete durable memory entries by exact id and explicit scope when they are obsolete or incorrect: one id, or several of the same scope at once in ids (up to 100). Choose global only for a global entry, or workspace for an entry belonging to the current project. Never use this tool speculatively.",
			inputSchema: DELETE_SCHEMA,
			group: CHAT_TOOL_GROUPS.bridge,
			readOnly: true,
			invoke: async input => deleteMemory(memory, inputObject<DeleteMemoryInput>(input)),
		},
	];
}
