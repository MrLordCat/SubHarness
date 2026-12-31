import { safeHref, tidy } from "../shared/markdown-copy";

/** The selected part of the chat in the three forms it can be copied in. */
export interface SelectionContent {
	plain: string;
	markdown: string;
	html: string;
}

type Mode = "plain" | "markdown";

/** Chat chrome that is not part of the answer: copy buttons, code block labels, the edit glyph. */
const SKIP_SELECTOR = "[data-copy-skip], button, .user-edit-glyph, .msg-answer-label";

/**
 * Formatting a range keeps although the range lies inside it: a few words of a code block are still code, two
 * cells of one row are still a table row. Other ancestors (paragraphs, list items) would add markup nobody selected.
 */
const KEPT_ANCESTORS = new Set(["PRE", "CODE", "TABLE", "THEAD", "TBODY", "TR", "STRONG", "EM", "DEL", "A"]);

/** What is selected inside `scope`, or undefined when the selection is empty or reaches outside it. */
export function selectionContent(scope: Element): SelectionContent | undefined {
	const selection = window.getSelection();
	if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
		return undefined;
	}
	const root = document.createElement("div");
	for (let index = 0; index < selection.rangeCount; index += 1) {
		const range = selection.getRangeAt(index);
		if (!scope.contains(range.commonAncestorContainer)) {
			return undefined;
		}
		root.append(rewrap(range));
	}
	for (const element of [...root.querySelectorAll(SKIP_SELECTOR)]) {
		element.remove();
	}
	unwrapSingleCells(root);
	if (!root.textContent?.trim()) {
		return undefined;
	}
	return {
		plain: tidy(convert(root, "plain", "")),
		markdown: tidy(convert(root, "markdown", "")),
		html: cleanHtml(root),
	};
}

function rewrap(range: Range): Node {
	let node: Node = range.cloneContents();
	const common = range.commonAncestorContainer;
	let ancestor: Element | null = common instanceof Element ? common : common.parentElement;
	// Inside one cell the selection is text: the row around it without the cell itself would be a table with no cells.
	while (ancestor && !isCell(ancestor) && !ancestor.classList.contains("md") && !ancestor.classList.contains("chat-message")) {
		if (KEPT_ANCESTORS.has(ancestor.tagName)) {
			const shell = ancestor.cloneNode(false);
			shell.appendChild(node);
			node = shell;
		}
		ancestor = ancestor.parentElement;
	}
	return node;
}

function isCell(element: Element): boolean {
	return element.tagName === "TD" || element.tagName === "TH";
}

/** A selection that only touches the next cell, or ends in the first one, is that one cell's text and not a table. */
function unwrapSingleCells(root: Element): void {
	for (const table of [...root.querySelectorAll("table")]) {
		const filled = [...table.querySelectorAll("td, th")].filter(cell => cell.textContent?.trim() || cell.querySelector("img"));
		if (filled.length === 1) {
			table.replaceWith(...filled[0].childNodes);
		}
	}
}

function childrenText(node: Node, mode: Mode, indent: string): string {
	let text = "";
	for (const child of node.childNodes) {
		text += convert(child, mode, indent);
	}
	return text;
}

function convert(node: Node, mode: Mode, indent: string): string {
	if (node.nodeType === Node.TEXT_NODE) {
		return node.textContent ?? "";
	}
	if (!(node instanceof Element)) {
		return childrenText(node, mode, indent);
	}
	const markdown = mode === "markdown";
	const inner = () => childrenText(node, mode, indent);
	const tag = node.tagName;
	switch (tag) {
		case "H1": case "H2": case "H3": case "H4": case "H5": case "H6":
			return `${markdown ? `${"#".repeat(Number(tag[1]))} ` : ""}${inner().trim()}\n\n`;
		case "P":
		case "DIV":
		case "SECTION":
			return `${inner()}\n\n`;
		case "STRONG":
		case "B":
			return wrapInline(inner(), markdown ? "**" : "");
		case "EM":
		case "I":
			return wrapInline(inner(), markdown ? "*" : "");
		case "DEL":
		case "S":
			return wrapInline(inner(), markdown ? "~~" : "");
		case "CODE": {
			const text = node.textContent ?? "";
			if (!markdown || node.closest("pre")) {
				return text;
			}
			const fence = text.includes("`") ? "``" : "`";
			return `${fence}${text}${fence}`;
		}
		case "PRE": {
			const text = (node.textContent ?? "").replace(/\n$/, "");
			if (!markdown) {
				return `${text}\n\n`;
			}
			const fence = text.includes("```") ? "````" : "```";
			return `${fence}${node.getAttribute("data-lang") ?? ""}\n${text}\n${fence}\n\n`;
		}
		case "A": {
			const label = inner();
			const href = safeHref(node.getAttribute("href") ?? undefined);
			if (!href) {
				return label;
			}
			return markdown ? `[${label}](${href})` : href === label ? label : `${label} (${href})`;
		}
		case "BR":
			return "\n";
		case "HR":
			return markdown ? "---\n\n" : "\n";
		case "UL":
		case "OL":
			return `${listText(node, mode, indent)}\n\n`;
		case "LI":
			// An item without its list: the selection started inside the list.
			return `${markdown ? "- " : ""}${tidy(inner())}\n`;
		case "BLOCKQUOTE": {
			const text = tidy(inner());
			return `${markdown ? text.split("\n").map(line => `> ${line}`).join("\n") : text}\n\n`;
		}
		case "TABLE":
			return `${tableText(node, mode)}\n\n`;
		case "INPUT":
			return node instanceof HTMLInputElement && node.type === "checkbox"
				? markdown ? (node.checked ? "[x] " : "[ ] ") : (node.checked ? "\u2611 " : "\u2610 ")
				: "";
		case "IMG":
			return node.getAttribute("alt") ?? "";
		default:
			return inner();
	}
}

/** Markup around a part of a word would break it, so spaces stay outside the markers. */
function wrapInline(text: string, marker: string): string {
	if (!marker || !text.trim()) {
		return text;
	}
	const lead = text.match(/^\s*/)?.[0] ?? "";
	const tail = text.match(/\s*$/)?.[0] ?? "";
	return `${lead}${marker}${text.trim()}${marker}${tail}`;
}

function listText(list: Element, mode: Mode, indent: string): string {
	const ordered = list.tagName === "OL";
	let number = Number(list.getAttribute("start") ?? "1") || 1;
	const lines: string[] = [];
	for (const item of list.children) {
		if (item.tagName !== "LI") {
			continue;
		}
		const marker = ordered ? `${number}. ` : "- ";
		number += 1;
		const body = tidy(childrenText(item, mode, `${indent}${" ".repeat(marker.length)}`));
		lines.push(`${indent}${marker}${body}`);
	}
	return lines.join("\n");
}

function tableText(table: Element, mode: Mode): string {
	const rows = [...table.querySelectorAll("tr")].map(row => [...row.children]
		.filter(isCell)
		.map(cell => tidy(childrenText(cell, mode, "")).replace(/\s*\n\s*/g, " ")));
	if (rows.length === 0) {
		return "";
	}
	if (mode === "plain") {
		return rows.map(row => row.join("\t")).join("\n");
	}
	const width = Math.max(...rows.map(row => row.length));
	const line = (row: string[]) => `| ${Array.from({ length: width }, (_, index) => (row[index] ?? "").replace(/\|/g, "\\|")).join(" | ")} |`;
	return [line(rows[0]), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n");
}

/** The selection as clean HTML: the tags without the chat's classes, handlers and controls. */
function cleanHtml(root: Element): string {
	for (const element of [...root.querySelectorAll("*")]) {
		if (element instanceof HTMLInputElement) {
			element.replaceWith(document.createTextNode(element.checked ? "\u2611 " : "\u2610 "));
			continue;
		}
		for (const attribute of [...element.attributes]) {
			const keep = (attribute.name === "href" && safeHref(attribute.value) !== undefined)
				|| (attribute.name === "start" && element.tagName === "OL")
				|| attribute.name === "colspan" || attribute.name === "rowspan";
			if (!keep) {
				element.removeAttribute(attribute.name);
			}
		}
	}
	return root.innerHTML;
}
