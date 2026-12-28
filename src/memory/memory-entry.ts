import type {
	SharedMemoryEntry,
	SharedMemoryKind,
	SharedMemoryRetrievalContext,
	SharedMemoryScope,
} from "./types";

export const MAX_TITLE_CHARS = 160;
export const MAX_CONTENT_CHARS = 24_000;
export const MAX_ID_CHARS = 80;
export const MAX_SCOPE_ID_CHARS = 1_024;
const MAX_TAGS = 16;
const MAX_KEYWORDS = 24;
const MAX_TERM_CHARS = 48;

export interface MemoryDocument {
	entries: SharedMemoryEntry[];
	/** Counts the writes of the file; absent in a file written by SubHarness 2.3.14 or older. */
	revision?: number;
}

export function normalizeText(value: unknown, maxChars: number): string {
	return String(value ?? "").replace(/\r\n/g, "\n").trim().slice(0, maxChars);
}

function normalizeTerms(values: unknown, limit: number): string[] {
	if (!Array.isArray(values)) {
		return [];
	}
	return Array.from(new Set(
		values.map(value => normalizeText(value, MAX_TERM_CHARS).toLocaleLowerCase()).filter(Boolean)
	)).slice(0, limit);
}

export function normalizeTags(tags: unknown): string[] {
	return normalizeTerms(tags, MAX_TAGS);
}

export function normalizeKeywords(keywords: unknown): string[] {
	return normalizeTerms(keywords, MAX_KEYWORDS);
}

export function isValidDate(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function normalizeScope(value: unknown): SharedMemoryScope {
	return value === "workspace" || value === "model" ? value : "global";
}

export function normalizeKind(value: unknown): SharedMemoryKind {
	return value === "preference" || value === "decision" || value === "environment" ||
		value === "workflow" || value === "externalFact"
		? value
		: "other";
}

export function normalizeSourceUrl(value: unknown): string | undefined {
	const text = normalizeText(value, 2_048);
	if (!text) {
		return undefined;
	}
	try {
		const url = new URL(text);
		return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
	} catch {
		return undefined;
	}
}

function parseEntry(value: unknown): SharedMemoryEntry | undefined {
	if (!value || typeof value !== "object") {
		return undefined;
	}
	const candidate = value as Partial<SharedMemoryEntry>;
	const id = normalizeText(candidate.id, MAX_ID_CHARS);
	const title = normalizeText(candidate.title, MAX_TITLE_CHARS);
	const content = normalizeText(candidate.content, MAX_CONTENT_CHARS);
	if (!id || !title || !content) {
		return undefined;
	}
	const now = new Date().toISOString();
	const scope = normalizeScope(candidate.scope);
	const scopeId = scope === "global" ? undefined : normalizeText(candidate.scopeId, MAX_SCOPE_ID_CHARS) || undefined;
	const sourceUrl = normalizeSourceUrl(candidate.sourceUrl);
	const keywords = normalizeKeywords(candidate.keywords);
	return {
		id,
		title,
		content,
		tags: normalizeTags(candidate.tags),
		...(keywords.length > 0 ? { keywords } : {}),
		pinned: candidate.pinned === true,
		scope,
		...(scopeId ? { scopeId } : {}),
		kind: normalizeKind(candidate.kind),
		...(sourceUrl ? { sourceUrl } : {}),
		...(isValidDate(candidate.verifiedAt) ? { verifiedAt: candidate.verifiedAt } : {}),
		...(isValidDate(candidate.expiresAt) ? { expiresAt: candidate.expiresAt } : {}),
		createdAt: isValidDate(candidate.createdAt) ? candidate.createdAt : now,
		updatedAt: isValidDate(candidate.updatedAt) ? candidate.updatedAt : now,
	};
}

/** Throws when the text is not a memory document; single malformed entries are skipped. */
export function parseMemoryDocument(raw: string): MemoryDocument {
	const document = JSON.parse(raw.replace(/^\uFEFF/, "")) as { entries?: unknown; revision?: unknown } | null;
	if (!document || !Array.isArray(document.entries)) {
		throw new Error("Shared memory file must contain an entries array.");
	}
	return {
		entries: document.entries.map(parseEntry).filter((entry): entry is SharedMemoryEntry => entry !== undefined),
		...(typeof document.revision === "number" && Number.isFinite(document.revision) ? { revision: document.revision } : {}),
	};
}

export function cloneEntry(entry: SharedMemoryEntry): SharedMemoryEntry {
	return { ...entry, tags: [...entry.tags], ...(entry.keywords ? { keywords: [...entry.keywords] } : {}) };
}

export function isExpired(entry: SharedMemoryEntry, now = Date.now()): boolean {
	return entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= now;
}

export function matchesScope(entry: SharedMemoryEntry, context: SharedMemoryRetrievalContext): boolean {
	if (context.scope && entry.scope !== context.scope) {
		return false;
	}
	if (entry.scope === "global") {
		return true;
	}
	if (entry.scope === "workspace") {
		return Boolean(context.workspaceId && entry.scopeId === context.workspaceId);
	}
	return Boolean(
		context.modelId &&
		entry.scopeId &&
		entry.scopeId.toLocaleLowerCase() === context.modelId.toLocaleLowerCase()
	);
}

/** Newest first; the order entries are listed and stored in. */
export function byUpdatedAt(left: SharedMemoryEntry, right: SharedMemoryEntry): number {
	return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
}
