/** The report an agent gets to clean up the shared memory: what overlaps, what is old and long, then every entry. */
import { isExpired } from "./memory-entry";
import { topicSimilarity } from "./memory-ranking";
import type { SharedMemoryEntry } from "./types";

/** Below the smallest tool result limit of the providers (Codex, 12,000 characters). */
const PAGE_CHARS = 11_000;
/** Largest page a provider can forward; a bigger page is not worth the risk of being cut. */
const MAX_PAGE_CHARS = 60_000;
/** Measured on 101 real entries: every pair above it was about one subject. */
const RELATED_THRESHOLD = 0.28;
const MAX_PAIRS = 12;
const MAX_LISTED = 8;
const LONG_ENTRY_CHARS = 1_800;

export interface MemoryReviewOptions {
	/** Number of entries already shown on earlier pages. */
	offset?: number;
	/** The size the memory should stay under, llamacpp.memoryReviewTokens. */
	limitTokens?: number;
	/** Characters one page may take; clamped to the default minimum and 60,000. */
	pageChars?: number;
}

/** The tokens an entry takes when a model reads it; the same estimate Quick Access and the memory page show. */
export function memoryEntryTokens(entry: SharedMemoryEntry): number {
	return Math.ceil((entry.title.length + entry.content.length) / 4);
}

/** Tokens of the entries that are still in use; expired ones reach no request. */
export function estimateMemoryTokens(entries: readonly SharedMemoryEntry[]): number {
	const now = Date.now();
	return entries.reduce((sum, entry) => isExpired(entry, now) ? sum : sum + memoryEntryTokens(entry), 0);
}

export interface RelatedPair {
	left: SharedMemoryEntry;
	right: SharedMemoryEntry;
	similarity: number;
}

/** Entries about the same thing, most alike first. */
export function relatedEntries(entries: readonly SharedMemoryEntry[], threshold = RELATED_THRESHOLD): RelatedPair[] {
	const similarity = topicSimilarity(entries);
	const pairs: RelatedPair[] = [];
	for (let left = 0; left < entries.length; left += 1) {
		for (let right = left + 1; right < entries.length; right += 1) {
			const value = similarity(left, right);
			if (value >= threshold) {
				pairs.push({ left: entries[left], right: entries[right], similarity: value });
			}
		}
	}
	return pairs.sort((a, b) => b.similarity - a.similarity);
}

/** Every entry once, each followed by the most similar one left, so that overlapping entries are read together. */
export function reviewOrder(entries: readonly SharedMemoryEntry[]): SharedMemoryEntry[] {
	// Oldest first, not by the last change: the order must hold while the agent edits entries between two pages.
	const sorted = [...entries].sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.id.localeCompare(right.id));
	const similarity = topicSimilarity(sorted);
	const left = new Set(sorted.keys());
	const order: SharedMemoryEntry[] = [];
	let current = 0;
	while (left.size > 0) {
		left.delete(current);
		order.push(sorted[current]);
		let next = -1;
		let best = -1;
		for (const index of left) {
			const value = similarity(current, index);
			if (value > best) {
				best = value;
				next = index;
			}
		}
		current = next;
	}
	return order;
}

function name(entry: SharedMemoryEntry): string {
	return `[${entry.id}] ${entry.title}`;
}

function day(value: string): string {
	return value.slice(0, 10);
}

function reportHead(entries: readonly SharedMemoryEntry[], limitTokens: number | undefined): string {
	const tokens = estimateMemoryTokens(entries);
	const lines = [
		`Shared memory visible here: ${entries.length} entries, ~${tokens} tokens${limitTokens ? ` (limit ${limitTokens})` : ""}.`,
	];
	const pairs = relatedEntries(entries);
	if (pairs.length > 0) {
		lines.push("", `Likely about the same thing (${pairs.length}); merge into one id where they overlap, delete the other:`);
		lines.push(...pairs.slice(0, MAX_PAIRS).map(pair => `- ${pair.similarity.toFixed(2)} ${name(pair.left)} | ${name(pair.right)}`));
	}
	const expired = entries.filter(entry => isExpired(entry));
	if (expired.length > 0) {
		lines.push("", "Expired:", ...expired.slice(0, MAX_LISTED).map(entry => `- ${name(entry)} (${day(entry.expiresAt!)})`));
	}
	const oldest = [...entries].sort((left, right) => Date.parse(left.updatedAt) - Date.parse(right.updatedAt)).slice(0, MAX_LISTED);
	lines.push("", "Longest without a change; check whether they still hold:", ...oldest.map(entry => `- ${name(entry)} (${day(entry.updatedAt)})`));
	const long = entries.filter(entry => entry.content.length > LONG_ENTRY_CHARS)
		.sort((left, right) => right.content.length - left.content.length);
	if (long.length > 0) {
		lines.push("", "Longest texts; keep the facts, drop the retelling:", ...long.slice(0, MAX_LISTED).map(entry => `- ${name(entry)} (${entry.content.length} chars)`));
	}
	const plain = entries.filter(entry => !entry.keywords).length;
	if (plain > 0) {
		lines.push("", `${plain} entries have no search keywords; add them when you update such an entry.`);
	}
	return lines.join("\n");
}

function fullEntry(entry: SharedMemoryEntry): string {
	const details = [`${entry.scope}/${entry.kind}`, entry.pinned ? "pinned" : "", `created ${day(entry.createdAt)}`, `updated ${day(entry.updatedAt)}`]
		.filter(Boolean).join("; ");
	return `- ${name(entry)} (${details})\n${entry.content}`;
}

function clampPageChars(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return PAGE_CHARS;
	}
	return Math.min(MAX_PAGE_CHARS, Math.max(PAGE_CHARS, Math.floor(value)));
}

/** One page of the review; the first one starts with the report. */
export function renderMemoryReview(entries: readonly SharedMemoryEntry[], options: MemoryReviewOptions = {}): string {
	if (entries.length === 0) {
		return "Shared memory has no entries here.";
	}
	const pageChars = clampPageChars(options.pageChars);
	const offset = Math.max(0, Math.floor(options.offset ?? 0));
	const blocks = offset === 0 ? [reportHead(entries, options.limitTokens), "All entries, similar ones next to each other:"] : [];
	const order = reviewOrder(entries);
	const footer = (end: number): string => end < order.length
		? `-- entries ${offset + 1}-${end} of ${order.length}. Read on with review: true, offset: ${end}. Read all pages before you delete or merge: changes move the pages.`
		: `-- entries ${Math.min(offset + 1, order.length)}-${order.length} of ${order.length}; this is the last page.`;
	let size = blocks.reduce((sum, block) => sum + block.length, 0) + Math.max(0, blocks.length - 1) * 2;
	let index = offset;
	for (; index < order.length; index += 1) {
		const text = fullEntry(order[index]);
		const nextSize = size + (blocks.length > 0 ? 2 : 0) + text.length;
		// The footer takes room on the same page; the first entry stays even when the head fills the page alone.
		if (index > offset && nextSize + 2 + footer(index + 1).length > pageChars) {
			break;
		}
		blocks.push(text);
		size = nextSize;
	}
	blocks.push(footer(index));
	return blocks.join("\n\n");
}
