/**
 * Finds the memory entries that belong to a request: BM25 over stemmed words of the title, tags, keywords and
 * text, with fuzzy matching for words no entry contains. Requests are often Russian and entries English, so
 * the entries' keywords (both languages) carry most cross-language matches.
 */
import { byUpdatedAt } from "./memory-entry";
import type { SharedMemoryEntry } from "./types";

const TITLE_WEIGHT = 6;
const TAG_WEIGHT = 4;
const KEYWORD_WEIGHT = 4;
const MAX_RANKING_CONTENT_CHARS = 12_000;
/** A pasted log has thousands of words; its first ones and last ones say what the request is about. */
const MAX_QUERY_CHARS = 6_000;
const FUZZY_MATCH_THRESHOLD = 0.72;
const FUZZY_WEIGHT = 0.6;
const MIN_FUZZY_LENGTH = 5;
const MAX_FUZZY_TERMS = 8;
/** What a request gets by itself: few entries, each about its subject, rather than a full budget of weak matches. */
const MAX_RELEVANT = 4;
const RELATIVE_SCORE = 0.55;
/** One title, tag or keyword match of a word that few entries have. */
const DISTINCTIVE_SHARE = 0.1;
const DISTINCTIVE_FACTOR = 1.6;
const MIN_ENTRIES_FOR_FLOOR = 10;

export interface RankedMemoryEntry {
	entry: SharedMemoryEntry;
	score: number;
	/** A word of the query stands in the title, tags or keywords, or several times in the text. */
	strong?: boolean;
}

const STOP_WORDS = new Set((
	"a an and are as at be been but by can could did do does for from had has have how i if in into is it its just let me my not now of on or our " +
	"please should so some than that the their them then there these they this to us was we were what when where which who why will with would you your " +
	"а без более бы был была были было быть в вам вас ведь весь во вот все всё всего всех вы где да даже для до его ее её если есть ещё еще же за здесь и из или им их к как какой " +
	"когда который которые ли либо меня мне мной может можешь можно мой моя мы на над надо наш не него нее неё нет ни них но ну о об однако он она они оно от очень по под после потом почему " +
	"при просто про раз с сам свой сейчас себя со так также такой там тебе тебя тем то тогда того тоже только том тот ты у уже хочу чем что чтобы чтоб это этого этой этом этот эту я " +
	"давай пожалуйста спасибо привет ок окей"
).split(" ").map(word => word.replace(/ё/g, "е")));

const RU_VOWEL = /[аеиоуыэюя]/;
const RU_GERUND = /(?:ившись|ывшись|ивши|ывши|ив|ыв|(?<=[ая])(?:вшись|вши|в))$/;
const RU_REFLEXIVE = /(?:ся|сь)$/;
const RU_ADJECTIVE = /(?:ими|ыми|его|ого|ему|ому|ее|ие|ые|ое|ей|ий|ый|ой|ем|им|ым|ом|их|ых|ую|юю|ая|яя|ою|ею)$/;
const RU_PARTICIPLE = /(?:ивш|ывш|ующ|(?<=[ая])(?:ем|нн|вш|ющ|щ))$/;
const RU_VERB = /(?:ейте|уйте|ила|ыла|ена|ите|или|ыли|ило|ыло|ено|ует|уют|ены|ить|ыть|ишь|ей|уй|ил|ыл|им|ым|ен|ят|ит|ыт|ую|ю|(?<=[ая])(?:ете|йте|ешь|нно|ла|на|ли|ем|ло|но|ет|ют|ны|ть|й|л|н))$/;
const RU_NOUN = /(?:иями|ями|ами|ией|иям|ием|иях|ев|ов|ие|ье|еи|ии|ей|ой|ий|ям|ем|ам|ом|ах|ях|ию|ью|ия|ья|а|е|и|й|о|у|ы|ь|ю|я)$/;

/** Snowball's Russian stemmer without its rarest steps: «памятью», «памяти» and «память» become one word. */
function stemRussian(word: string): string {
	const vowel = word.search(RU_VOWEL);
	if (vowel < 0) {
		return word;
	}
	const head = word.slice(0, vowel + 1);
	let rest = word.slice(vowel + 1);
	const gerund = rest.replace(RU_GERUND, "");
	if (gerund !== rest) {
		rest = gerund;
	} else {
		rest = rest.replace(RU_REFLEXIVE, "");
		const adjective = rest.replace(RU_ADJECTIVE, "");
		if (adjective !== rest) {
			rest = adjective.replace(RU_PARTICIPLE, "");
		} else {
			const verb = rest.replace(RU_VERB, "");
			rest = verb !== rest ? verb : rest.replace(RU_NOUN, "");
		}
	}
	rest = rest.replace(/и$/, "").replace(/ость?$/, "").replace(/ейше?$/, "").replace(/нн$/, "н").replace(/ь$/, "");
	return head + rest;
}

/** Plurals, -ing, -ed and -ation only: enough for «compile», «compiled» and «compilation» to meet. */
function stemEnglish(word: string): string {
	let stem = word;
	if (stem.length > 4 && stem.endsWith("ies")) {
		stem = `${stem.slice(0, -3)}y`;
	} else if (stem.length > 3 && /[^sui]s$/.test(stem)) {
		stem = stem.slice(0, -1);
	}
	const suffix = /(?:ations?|ing|ed)$/.exec(stem);
	if (suffix && suffix.index >= 3 && /[aeiouy]/.test(stem.slice(0, suffix.index))) {
		stem = stem.slice(0, suffix.index).replace(/([bdfgmnprt])\1$/, "$1");
	}
	if (stem.length > 4 && stem.endsWith("e")) {
		stem = stem.slice(0, -1);
	}
	return stem.length > 3 && stem.endsWith("y") ? `${stem.slice(0, -1)}i` : stem;
}

function stem(word: string): string {
	if (/^[а-я]{4,}$/.test(word)) {
		// Doubled letters are the usual slip: «комит», «ресурсы».
		return stemRussian(word.replace(/(.)\1/g, "$1"));
	}
	return /^[a-z]{4,}$/.test(word) ? stemEnglish(word) : word;
}

/** The searchable words of a text. A compound such as `shared-memory` or `memoryMaxTokens` also gives its parts. */
export function memoryTerms(text: string): string[] {
	const terms: string[] = [];
	const add = (word: string): void => {
		if (word.length >= 2 && !STOP_WORDS.has(word)) {
			terms.push(stem(word));
		}
	};
	for (const token of text.split(/[^\p{L}\p{N}_-]+/u)) {
		const word = token.toLocaleLowerCase().replace(/ё/g, "е").replace(/^[-_]+|[-_]+$/g, "");
		if (!word) {
			continue;
		}
		add(word);
		const parts = token.replace(/(\p{Ll})(\p{Lu})/gu, "$1-$2").toLocaleLowerCase().replace(/ё/g, "е").split(/[-_]+/).filter(Boolean);
		if (parts.length > 1 && parts.length <= 8) {
			parts.forEach(add);
		}
	}
	return terms;
}

interface IndexedEntry {
	/** Weighted number of times each word occurs anywhere, and in the title, tags and keywords alone. */
	frequency: Map<string, number>;
	head: Map<string, number>;
	/** Words of the text. */
	length: number;
}

/** Entries are replaced, never changed in place, so an entry's index stays valid as long as the entry. */
const indexCache = new WeakMap<SharedMemoryEntry, IndexedEntry>();

function indexEntry(entry: SharedMemoryEntry): IndexedEntry {
	const cached = indexCache.get(entry);
	if (cached) {
		return cached;
	}
	const head = new Map<string, number>();
	const add = (target: Map<string, number>, terms: Iterable<string>, weight: number): void => {
		for (const term of terms) {
			target.set(term, (target.get(term) ?? 0) + weight);
		}
	};
	add(head, memoryTerms(entry.title), TITLE_WEIGHT);
	add(head, memoryTerms(entry.tags.join(" ")), TAG_WEIGHT);
	add(head, new Set((entry.keywords ?? []).flatMap(memoryTerms)), KEYWORD_WEIGHT);
	const frequency = new Map(head);
	const text = memoryTerms(entry.content.slice(0, MAX_RANKING_CONTENT_CHARS));
	add(frequency, text, 1);
	const indexed = { frequency, head, length: Math.max(1, text.length) };
	indexCache.set(entry, indexed);
	return indexed;
}

export function trigrams(value: string): Set<string> {
	const padded = `  ${value.toLocaleLowerCase()}  `;
	const result = new Set<string>();
	for (let index = 0; index <= padded.length - 3; index += 1) {
		result.add(padded.slice(index, index + 3));
	}
	return result;
}

export function overlap(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
	const [small, large] = left.size <= right.size ? [left, right] : [right, left];
	let shared = 0;
	for (const item of small) {
		if (large.has(item)) {
			shared += 1;
		}
	}
	return left.size + right.size === 0 ? 0 : (2 * shared) / (left.size + right.size);
}

/** The entries' word closest to a word none of them contains, for example a typo. */
function closestTerm(term: string, vocabulary: Iterable<string>): { term: string; similarity: number } | undefined {
	const grams = trigrams(term);
	let best: { term: string; similarity: number } | undefined;
	for (const candidate of vocabulary) {
		if (candidate[0] !== term[0] || Math.abs(candidate.length - term.length) > Math.max(2, Math.ceil(term.length * 0.3))) {
			continue;
		}
		const similarity = overlap(grams, trigrams(candidate));
		if (similarity >= FUZZY_MATCH_THRESHOLD && similarity > (best?.similarity ?? 0)) {
			best = { term: candidate, similarity };
		}
	}
	return best;
}

function clipQuery(query: string): string {
	return query.length <= MAX_QUERY_CHARS
		? query
		: `${query.slice(0, MAX_QUERY_CHARS / 2)} ${query.slice(-MAX_QUERY_CHARS / 2)}`;
}

function inverseFrequency(documents: number, containing: number): number {
	return Math.log(1 + (documents - containing + 0.5) / (containing + 0.5));
}

/** The entries worth adding to a request nobody searched memory for. */
export function relevantMemoryEntries(entries: readonly SharedMemoryEntry[], query: string): SharedMemoryEntry[] {
	if (memoryTerms(clipQuery(query)).length === 0) {
		return [];
	}
	const ranked = rankMemoryEntries(entries, query);
	// Too few entries tell nothing about which words are rare.
	const few = entries.length < MIN_ENTRIES_FOR_FLOOR;
	const rare = Math.max(1, Math.round(entries.length * DISTINCTIVE_SHARE));
	const floor = Math.max(few ? 0 : DISTINCTIVE_FACTOR * inverseFrequency(entries.length, rare), (ranked[0]?.score ?? 0) * RELATIVE_SCORE);
	return ranked.filter(item => (few || item.strong) && item.score >= floor).slice(0, MAX_RELEVANT).map(item => item.entry);
}

/** Best first; entries that share nothing with the query are left out. A query without words lists all entries. */
export function rankMemoryEntries(entries: readonly SharedMemoryEntry[], query: string): RankedMemoryEntry[] {
	const text = clipQuery(query);
	const queryTerms = new Set(memoryTerms(text));
	if (queryTerms.size === 0) {
		return entries
			.map(entry => ({ entry, score: entry.pinned ? 2 : 1 }))
			.sort((left, right) => right.score - left.score || byUpdatedAt(left.entry, right.entry));
	}
	const documents = entries.map(entry => ({ entry, index: indexEntry(entry) }));
	const averageLength = documents.reduce((sum, document) => sum + document.index.length, 0) / Math.max(1, documents.length);
	const documentFrequency = new Map<string, number>();
	for (const document of documents) {
		for (const term of document.index.frequency.keys()) {
			documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
		}
	}

	const weights = new Map<string, number>();
	const unknown: string[] = [];
	for (const term of queryTerms) {
		if (documentFrequency.has(term)) {
			weights.set(term, 1);
		} else if (term.length >= MIN_FUZZY_LENGTH) {
			unknown.push(term);
		}
	}
	// A long request has enough known words; its unknown ones are names and data rather than typos.
	if (unknown.length <= MAX_FUZZY_TERMS) {
		for (const term of unknown) {
			const closest = closestTerm(term, documentFrequency.keys());
			if (closest && !weights.has(closest.term)) {
				weights.set(closest.term, closest.similarity * FUZZY_WEIGHT);
			}
		}
	}

	const phrase = text.trim().toLocaleLowerCase();
	const ranked: RankedMemoryEntry[] = [];
	for (const { entry, index } of documents) {
		let score = 0;
		let strong = false;
		for (const [term, weight] of weights) {
			const frequency = index.frequency.get(term);
			if (frequency === undefined) {
				continue;
			}
			strong ||= frequency >= KEYWORD_WEIGHT;
			const idf = inverseFrequency(documents.length, documentFrequency.get(term) ?? 0);
			// Only words of the text count for less in a long entry; its title and keywords say the same in any length.
			const head = index.head.get(term) ?? 0;
			const weighted = head + (frequency - head) / (0.25 + 0.75 * index.length / Math.max(1, averageLength));
			score += weight * idf * (weighted * 2.2) / (weighted + 1.2);
		}
		if (phrase.length >= 4 && entry.title.toLocaleLowerCase().includes(phrase)) {
			score += 2;
		}
		if (score > 0) {
			ranked.push({ entry, score: entry.pinned ? score + 0.75 : score, strong });
		}
	}
	return ranked.sort((left, right) => right.score - left.score || byUpdatedAt(left.entry, right.entry));
}

/** Cosine similarity of two entries (by index) over their rarer words: near 1 for a copy, near 0 for other topics. */
export function topicSimilarity(entries: readonly SharedMemoryEntry[]): (left: number, right: number) => number {
const indexed = entries.map(indexEntry);
const documentFrequency = new Map<string, number>();
for (const { frequency } of indexed) {
for (const term of frequency.keys()) {
documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
}
}
const vectors = indexed.map(({ frequency }) => {
const vector = new Map<string, number>();
let square = 0;
for (const [term, count] of frequency) {
const weight = (1 + Math.log(count)) * Math.log((entries.length + 1) / (documentFrequency.get(term) ?? 1));
vector.set(term, weight);
square += weight * weight;
}
return { vector, norm: Math.sqrt(square) || 1 };
});
return (left, right) => {
const [small, large] = vectors[left].vector.size <= vectors[right].vector.size ? [left, right] : [right, left];
let product = 0;
for (const [term, weight] of vectors[small].vector) {
product += weight * (vectors[large].vector.get(term) ?? 0);
}
return product / (vectors[left].norm * vectors[right].norm);
};
}
