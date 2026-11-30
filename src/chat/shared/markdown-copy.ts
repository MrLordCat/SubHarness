import type { Token, Tokens } from "marked" with { "resolution-mode": "import" };

/**
 * The forms an answer, a table or a selection is copied in. The chat shows Markdown; Slack, mail and
 * documents take HTML, spreadsheets take tab-separated rows, and plain text drops the markup.
 * The functions take lexer tokens: the webview lexes (marked is an ES module the extension host cannot load).
 */

export function safeHref(href: string | undefined): string | undefined {
	return href && /^https?:\/\//i.test(href) ? href : undefined;
}

export function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);
}

const CHECKED = "\u2611";
const UNCHECKED = "\u2610";

// ---- HTML: what Slack, mail and documents paste as formatted text. Raw HTML in the answer stays text.

export function tokensToHtml(tokens: readonly Token[]): string {
	return blocksHtml(tokens);
}

function blocksHtml(tokens: readonly Token[]): string {
	return tokens.map(blockHtml).join("");
}

function blockHtml(token: Token): string {
	switch (token.type) {
		case "space":
		case "def":
			return "";
		case "heading": {
			const heading = token as Tokens.Heading;
			const depth = Math.min(6, Math.max(1, heading.depth));
			return `<h${depth}>${inlineHtml(heading.tokens)}</h${depth}>`;
		}
		case "paragraph":
			return `<p>${inlineHtml((token as Tokens.Paragraph).tokens)}</p>`;
		case "text": {
			const text = token as Tokens.Text;
			return text.tokens ? inlineHtml(text.tokens) : escapeHtml(text.text);
		}
		case "code":
			return `<pre><code>${escapeHtml((token as Tokens.Code).text)}</code></pre>`;
		case "blockquote":
			return `<blockquote>${blocksHtml((token as Tokens.Blockquote).tokens)}</blockquote>`;
		case "list": {
			const list = token as Tokens.List;
			const tag = list.ordered ? "ol" : "ul";
			const start = list.ordered && typeof list.start === "number" && list.start !== 1 ? ` start="${list.start}"` : "";
			return `<${tag}${start}>${list.items.map(item => `<li>${blocksHtml(item.tokens)}</li>`).join("")}</${tag}>`;
		}
		case "table":
			return tableToHtml(token as Tokens.Table);
		case "hr":
			return "<hr>";
		case "html":
			return `<p>${escapeHtml((token as Tokens.HTML).raw)}</p>`;
		case "checkbox":
			return `${(token as Tokens.Checkbox).checked ? CHECKED : UNCHECKED} `;
		default: {
			const generic = token as Tokens.Generic;
			if (Array.isArray(generic.tokens)) {
				return blocksHtml(generic.tokens);
			}
			return typeof generic.text === "string" ? `<p>${escapeHtml(generic.text)}</p>` : "";
		}
	}
}

function inlineHtml(tokens: readonly Token[] | undefined): string {
	return tokens ? tokens.map(inlineTokenHtml).join("") : "";
}

function inlineTokenHtml(token: Token): string {
	switch (token.type) {
		case "text": {
			const text = token as Tokens.Text;
			return text.tokens ? inlineHtml(text.tokens) : escapeHtml(text.text);
		}
		case "escape":
			return escapeHtml((token as Tokens.Escape).text);
		case "strong":
			return `<strong>${inlineHtml((token as Tokens.Strong).tokens)}</strong>`;
		case "em":
			return `<em>${inlineHtml((token as Tokens.Em).tokens)}</em>`;
		case "del":
			return `<del>${inlineHtml((token as Tokens.Del).tokens)}</del>`;
		case "codespan":
			return `<code>${escapeHtml((token as Tokens.Codespan).text)}</code>`;
		case "br":
			return "<br>";
		case "link": {
			const link = token as Tokens.Link;
			const href = safeHref(link.href);
			return href ? `<a href="${escapeHtml(href)}">${inlineHtml(link.tokens)}</a>` : inlineHtml(link.tokens);
		}
		case "image": {
			const image = token as Tokens.Image;
			const href = safeHref(image.href);
			const label = escapeHtml(image.text || image.href);
			return href ? `<a href="${escapeHtml(href)}">${label}</a>` : label;
		}
		case "html":
			return escapeHtml((token as Tokens.HTML).raw);
		case "checkbox":
			return `${(token as Tokens.Checkbox).checked ? CHECKED : UNCHECKED} `;
		default: {
			const generic = token as Tokens.Generic;
			if (Array.isArray(generic.tokens)) {
				return inlineHtml(generic.tokens);
			}
			return escapeHtml(typeof generic.text === "string" ? generic.text : generic.raw ?? "");
		}
	}
}

export function tableToHtml(table: Tokens.Table): string {
	const cell = (tag: "th" | "td", value: Tokens.TableCell): string => {
		const align = value.align ? ` style="text-align:${value.align}"` : "";
		return `<${tag}${align}>${inlineHtml(value.tokens)}</${tag}>`;
	};
	const head = `<thead><tr>${table.header.map(value => cell("th", value)).join("")}</tr></thead>`;
	const body = table.rows.length > 0
		? `<tbody>${table.rows.map(row => `<tr>${row.map(value => cell("td", value)).join("")}</tr>`).join("")}</tbody>`
		: "";
	return `<table>${head}${body}</table>`;
}

// ---- Plain text: the answer without markup, as a person would retype it.

export function tokensToPlain(tokens: readonly Token[]): string {
	return tidy(blocksPlain(tokens, ""));
}

function blocksPlain(tokens: readonly Token[], indent: string): string {
	return tokens.map(token => blockPlain(token, indent)).join("");
}

function blockPlain(token: Token, indent: string): string {
	switch (token.type) {
		case "space":
		case "def":
			return "";
		case "heading":
			return `${indent}${inlinePlain((token as Tokens.Heading).tokens)}\n\n`;
		case "paragraph":
			return `${indentLines(inlinePlain((token as Tokens.Paragraph).tokens), indent)}\n\n`;
		case "text": {
			// The text of a tight list item; a nested list follows on its own line.
			const text = token as Tokens.Text;
			return `${text.tokens ? inlinePlain(text.tokens) : text.text}\n`;
		}
		case "code":
			return `${indentLines((token as Tokens.Code).text, indent)}\n\n`;
		case "blockquote":
			return blocksPlain((token as Tokens.Blockquote).tokens, indent);
		case "list": {
			const list = token as Tokens.List;
			const first = typeof list.start === "number" ? list.start : 1;
			const lines = list.items.map((item, index) => {
				const marker = list.ordered ? `${first + index}. ` : "- ";
				const body = blocksPlain(item.tokens, `${indent}${" ".repeat(marker.length)}`).replace(/\n+$/, "");
				return `${indent}${marker}${body.trimStart()}`;
			});
			return `${lines.join("\n")}\n\n`;
		}
		case "table":
			return `${tableToTsv(token as Tokens.Table)}\n\n`;
		case "hr":
			return "\n";
		case "html":
			return `${(token as Tokens.HTML).raw.trim()}\n\n`;
		case "checkbox":
			return `${(token as Tokens.Checkbox).checked ? CHECKED : UNCHECKED} `;
		default: {
			const generic = token as Tokens.Generic;
			if (Array.isArray(generic.tokens)) {
				return blocksPlain(generic.tokens, indent);
			}
			return typeof generic.text === "string" ? `${generic.text}\n\n` : "";
		}
	}
}

function inlinePlain(tokens: readonly Token[] | undefined): string {
	return tokens ? tokens.map(inlineTokenPlain).join("") : "";
}

function inlineTokenPlain(token: Token): string {
	switch (token.type) {
		case "text": {
			const text = token as Tokens.Text;
			return text.tokens ? inlinePlain(text.tokens) : text.text;
		}
		case "escape":
			return (token as Tokens.Escape).text;
		case "codespan":
			return (token as Tokens.Codespan).text;
		case "br":
			return "\n";
		case "link": {
			const link = token as Tokens.Link;
			const label = inlinePlain(link.tokens);
			const href = safeHref(link.href);
			return href && href !== label ? `${label} (${href})` : label;
		}
		case "image":
			return (token as Tokens.Image).text || (token as Tokens.Image).href;
		case "html":
			return (token as Tokens.HTML).raw;
		case "checkbox":
			return `${(token as Tokens.Checkbox).checked ? CHECKED : UNCHECKED} `;
		default: {
			const generic = token as Tokens.Generic;
			if (Array.isArray(generic.tokens)) {
				return inlinePlain(generic.tokens);
			}
			return typeof generic.text === "string" ? generic.text : generic.raw ?? "";
		}
	}
}

/** Tab-separated rows: a spreadsheet pastes them into cells. */
export function tableToTsv(table: Tokens.Table): string {
	const cell = (value: Tokens.TableCell): string => inlinePlain(value.tokens).replace(/[\t\r\n]+/g, " ").trim();
	return [table.header.map(cell), ...table.rows.map(row => row.map(cell))].map(row => row.join("\t")).join("\n");
}

function indentLines(text: string, indent: string): string {
	return indent ? text.split("\n").map(line => line ? `${indent}${line}` : line).join("\n") : text;
}

/** One blank line at most between blocks, none around the text. */
export function tidy(text: string): string {
	return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
