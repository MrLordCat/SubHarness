import { lexer, type Token } from "marked";
import { tokensToHtml, tokensToPlain } from "../shared/markdown-copy";

const CACHE_LIMIT = 128;
const tokenCache = new Map<string, Token[]>();

/** Lexer output is cached, not VNodes: Preact VNodes are not reusable across positions. */
export function lexMarkdown(text: string): Token[] {
	const cached = tokenCache.get(text);
	if (cached) {
		tokenCache.delete(text);
		tokenCache.set(text, cached);
		return cached;
	}
	let tokens: Token[];
	try {
		tokens = lexer(text);
	} catch {
		tokens = [{ type: "paragraph", raw: text, text, tokens: [{ type: "text", raw: text, text }] }];
	}
	tokenCache.set(text, tokens);
	if (tokenCache.size > CACHE_LIMIT) {
		const oldest = tokenCache.keys().next().value;
		if (oldest !== undefined) {
			tokenCache.delete(oldest);
		}
	}
	return tokens;
}

/** The answer as formatted HTML for Slack, mail and documents. */
export function markdownToHtml(text: string): string {
	return tokensToHtml(lexMarkdown(text));
}

/** The answer without markup. */
export function markdownToPlain(text: string): string {
	return tokensToPlain(lexMarkdown(text));
}
