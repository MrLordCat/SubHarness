export type SharedMemoryScope = "global" | "workspace" | "model";
export type SharedMemoryKind = "preference" | "decision" | "environment" | "workflow" | "externalFact" | "other";

export interface SharedMemoryEntry {
	id: string;
	title: string;
	content: string;
	tags: string[];
	/** Words people may search with, in English and their own language; used for ranking, never shown to the model. */
	keywords?: string[];
	pinned: boolean;
	scope: SharedMemoryScope;
	scopeId?: string;
	kind: SharedMemoryKind;
	sourceUrl?: string;
	verifiedAt?: string;
	expiresAt?: string;
	createdAt: string;
	updatedAt: string;
}

export interface SharedMemoryUpsertInput {
	id?: string;
	title: string;
	content: string;
	tags?: string[];
	keywords?: string[];
	pinned?: boolean;
	scope?: SharedMemoryScope;
	scopeId?: string;
	kind?: SharedMemoryKind;
	sourceUrl?: string;
	verifiedAt?: string;
	expiresAt?: string;
}

export interface SharedMemoryRetrievalContext {
	workspaceId?: string;
	modelId?: string;
	includeExpired?: boolean;
	scope?: SharedMemoryScope;
}

export interface SharedMemoryPromptContext {
	text: string;
	entryCount: number;
	entryIds: string[];
	scopeCounts?: Partial<Record<SharedMemoryScope, number>>;
	/** Individually rendered entries used to build append-only prompt deltas. */
	entries?: Array<{ id: string; text: string }>;
	estimatedTokens: number;
	expiredEntryCount: number;
}

export interface SharedMemoryContextProvider {
	buildPromptContext(
		query: string,
		maxTokens: number,
		context?: SharedMemoryRetrievalContext
	): Promise<SharedMemoryPromptContext | undefined>;
}

export interface SharedMemorySimilarEntry {
	id: string;
	title: string;
	similarity: number;
}

/** An entry of a backup that is gone or has another text now. */
export interface SharedMemoryRestoreCandidate {
	entry: SharedMemoryEntry;
	backedUpAt: number;
	/** The entry as it is now; absent when it is gone. */
	replaces?: SharedMemoryEntry;
}

export interface SharedMemoryHealthIssue {
	id: string;
	title: string;
	chars: number;
}

export interface SharedMemoryDuplicatePair {
	a: string;
	aTitle: string;
	b: string;
	bTitle: string;
	similarity: number;
}

export interface SharedMemoryHealthReport {
	total: number;
	pinned: number;
	expired: number;
	totalChars: number;
	totalTokens: number;
	averageChars: number;
	longest: SharedMemoryHealthIssue[];
	duplicates: SharedMemoryDuplicatePair[];
}
