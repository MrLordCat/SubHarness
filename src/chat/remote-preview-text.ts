import { INTERRUPTED_NOTICE } from "./retry-digest";
import type { ChatMessage, ChatPart } from "./shared/protocol";

const MAX_PREVIEW_CHARACTERS = 140;
const INLINE_CODE_DELIMITER = String.fromCharCode(96);

interface Fence {
	marker: number;
	length: number;
}

interface ParsedLink {
	end: number;
	image: boolean;
	labelStart: number;
	labelEnd: number;
}

function withoutBlockQuotes(line: string): string {
	let index = 0;
	for (;;) {
		let spaces = 0;
		while (spaces < 3 && line.charCodeAt(index + spaces) === 32) {
			spaces++;
		}
		const quoteAt = index + spaces;
		if (line.charCodeAt(quoteAt) !== 62) {
			return line.slice(index);
		}
		index = quoteAt + 1;
		if (line.charCodeAt(index) === 32 || line.charCodeAt(index) === 9) {
			index++;
		}
	}
}

function readFence(line: string, closing: boolean): Fence | undefined {
	let index = 0;
	while (index < line.length && index < 3 && line.charCodeAt(index) === 32) {
		index++;
	}
	if (index < line.length && line.charCodeAt(index) === 32) {
		return undefined;
	}

	const marker = line.charCodeAt(index);
	if (marker !== 96 && marker !== 126) {
		return undefined;
	}
	let end = index;
	while (end < line.length && line.charCodeAt(end) === marker) {
		end++;
	}
	const length = end - index;
	if (length < 3) {
		return undefined;
	}

	const info = line.slice(end);
	if (closing) {
		return /^[ \t]*$/.test(info) ? { marker, length } : undefined;
	}
	if (marker === 96 && info.includes(INLINE_CODE_DELIMITER)) {
		return undefined;
	}
	return { marker, length };
}

function stripCodeBlocks(text: string): string {
	const output: string[] = [];
	let fenceMarker: number | undefined;
	let fenceLength = 0;

	for (const originalLine of text.split(/\r\n|\n|\r/)) {
		const line = withoutBlockQuotes(originalLine);
		if (fenceMarker !== undefined) {
			const fence = readFence(line, true);
			if (fence && fence.marker === fenceMarker && fence.length >= fenceLength) {
				fenceMarker = undefined;
				fenceLength = 0;
			}
			continue;
		}

		const fence = readFence(line, false);
		if (fence) {
			fenceMarker = fence.marker;
			fenceLength = fence.length;
			continue;
		}
		if (line.startsWith("\t") || line.startsWith("    ")) {
			continue;
		}
		output.push(originalLine);
	}

	return output.join("\n");
}

function stripBlockMarkup(text: string): string {
	return text.split("\n").map(line => {
		let value = withoutBlockQuotes(line);
		if (/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(value)) {
			return "";
		}
		const heading = /^ {0,3}#{1,6}(?:[ \t]+|$)/.exec(value);
		if (heading) {
			value = value.slice(heading[0].length).replace(/[ \t]+#+[ \t]*$/, "");
		}
		const list = /^ {0,3}(?:[-+*]|[0-9]{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/.exec(value);
		if (list) {
			value = value.slice(list[0].length);
		}
		if (/^ {0,3}\[[^\]]+\]:[ \t]*\S/.test(value)) {
			return "";
		}
		return value;
	}).join("\n");
}

/** Index pairs once; rescanning for each unmatched bracket makes long messages quadratic. */
function pairedDelimiters(text: string, openCode: number, closeCode: number): Map<number, number> {
	const stack: number[] = [];
	const pairs = new Map<number, number>();
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code === 92) {
			index++;
		} else if (code === openCode) {
			stack.push(index);
		} else if (code === closeCode) {
			const open = stack.pop();
			if (open !== undefined) {
				pairs.set(open, index);
			}
		}
	}
	return pairs;
}

function parseLinkAt(text: string, start: number, brackets: Map<number, number>, parentheses: Map<number, number>): ParsedLink | undefined {
	const image = text.charCodeAt(start) === 33 && text.charCodeAt(start + 1) === 91;
	const bracketStart = image ? start + 1 : start;
	if (text.charCodeAt(bracketStart) !== 91) {
		return undefined;
	}
	const labelEnd = brackets.get(bracketStart);
	if (labelEnd === undefined) {
		return undefined;
	}

	const afterLabel = labelEnd + 1;
	if (text.charCodeAt(afterLabel) === 40) {
		const linkEnd = parentheses.get(afterLabel);
		return linkEnd === undefined ? undefined : { end: linkEnd + 1, image, labelStart: bracketStart + 1, labelEnd };
	}
	if (text.charCodeAt(afterLabel) === 91) {
		const referenceEnd = brackets.get(afterLabel);
		if (referenceEnd !== undefined) {
			return { end: referenceEnd + 1, image, labelStart: bracketStart + 1, labelEnd };
		}
	}
	if (image) {
		return { end: afterLabel, image: true, labelStart: bracketStart + 1, labelEnd };
	}
	return undefined;
}

function countRun(text: string, start: number, code: number): number {
	let end = start;
	while (end < text.length && text.charCodeAt(end) === code) {
		end++;
	}
	return end - start;
}

interface CodeSpan {
	end: number;
	length: number;
}

/** Pairs equal-length backtick runs in one pass, so unmatched markup cannot trigger rescans. */
function pairedCodeSpans(text: string): Map<number, CodeSpan> {
	const pending = new Map<number, number>();
	const spans = new Map<number, CodeSpan>();
	for (let index = 0; index < text.length;) {
		if (text.charCodeAt(index) === 92) {
			index += 2;
			continue;
		}
		if (text.charCodeAt(index) !== 96) {
			index++;
			continue;
		}
		const length = countRun(text, index, 96);
		const opening = pending.get(length);
		if (opening === undefined) {
			pending.set(length, index);
		} else {
			spans.set(opening, { end: index, length });
			pending.delete(length);
		}
		index += length;
	}
	return spans;
}

function stripEmphasis(text: string): string {
	return text
		.replace(/(^|[\s([{])(\*{1,3}|_{1,3})(?=\S)/g, "$1")
		.replace(/(\S)(\*{1,3}|_{1,3})(?=$|[\s.,!?;:)\]}])/g, "$1")
		.replace(/(^|[\s([{])~~(?=\S)/g, "$1")
		.replace(/(\S)~~(?=$|[\s.,!?;:)\]}])/g, "$1");
}

function isAutolink(value: string): boolean {
	return /^(?:https?:\/\/|mailto:|www\.)/i.test(value)
		|| /^[^ <>@]+@[^ <>@]+\.[^ <>@]+$/.test(value);
}

function stripInlineMarkdown(text: string): string {
	let markerPrefix = "\u0000\u0001rp:";
	while (text.includes(markerPrefix)) {
		markerPrefix += "\u0000";
	}
	const markerSuffix = "\u0002";
	const codeSpans: string[] = [];

	function inline(value: string, depth: number): string {
		if (depth > 16) {
			return value.replace(/\[|\]/g, "");
		}
		const brackets = pairedDelimiters(value, 91, 93);
		const parentheses = pairedDelimiters(value, 40, 41);
		const codeSpansByStart = pairedCodeSpans(value);
		let nextAngleEnd = value.indexOf(">");
		let output = "";
		for (let index = 0; index < value.length;) {
			const code = value.charCodeAt(index);
			if (code === 92 && index + 1 < value.length && "!\"#$%&'()*+,-./:;<=>?@[\\]^_{|}~".includes(value[index + 1]!)) {
				output += value[index + 1];
				index += 2;
				continue;
			}
			if (code === 96) {
				const span = codeSpansByStart.get(index);
				if (span) {
					const spanIndex = codeSpans.length;
					codeSpans.push(value.slice(index + span.length, span.end));
					output += markerPrefix + spanIndex + markerSuffix;
					index = span.end + span.length;
					continue;
				}
			}
			if (code === 33 || code === 91) {
				const link = parseLinkAt(value, index, brackets, parentheses);
				if (link) {
					if (!link.image) {
						output += inline(value.slice(link.labelStart, link.labelEnd), depth + 1);
					}
					index = link.end;
					continue;
				}
			}
			if (code === 60) {
				if (nextAngleEnd >= 0 && nextAngleEnd <= index) {
					nextAngleEnd = value.indexOf(">", index + 1);
				}
				if (nextAngleEnd >= 0 && isAutolink(value.slice(index + 1, nextAngleEnd))) {
					index = nextAngleEnd + 1;
					continue;
				}
			}

			const previous = index === 0 ? "" : value[index - 1]!;
			const urlBoundary = !previous || /\s/.test(previous) || previous === "(" || previous === "<" || previous === "[";
			const urlPrefix = value.slice(index, index + 8).toLowerCase();
			if (urlBoundary && (urlPrefix.startsWith("https://") || urlPrefix.startsWith("http://") || urlPrefix.startsWith("www."))) {
				let end = index;
				while (end < value.length && !/\s/.test(value[end]!) && value[end] !== "<" && value[end] !== ">") {
					end++;
				}
				let addressEnd = end;
				while (addressEnd > index && ".,!?;:)]}".includes(value[addressEnd - 1]!)) {
					addressEnd--;
				}
				output += value.slice(addressEnd, end);
				index = end;
				continue;
			}

			output += value[index];
			index++;
		}
		return output;
	}

	const result = stripEmphasis(inline(text, 0));
	const markers = new RegExp(markerPrefix + "(\\d+)" + markerSuffix, "g");
	return result.replace(markers, (match, index: string) => codeSpans[Number(index)] ?? match);
}

const TOOL_CALL_GUARD_LINE = /^[ \t]*\[tool call guard\]/;

/** The bridge notes a call guard for the model, not for people; previews drop those lines before cleaning. */
function withoutToolCallGuardLines(text: string): string {
	return text.split(/\r\n|\n|\r/).filter(line => !TOOL_CALL_GUARD_LINE.test(line)).join("\n");
}

function cleanPreviewText(text: string): string {
	return stripInlineMarkdown(stripBlockMarkup(stripCodeBlocks(text)))
		.replace(/\s+/gu, " ")
		.trim();
}

/** An assistant answer ends with the text after its last tool call; earlier blocks are narration around the calls. */
function assistantTextBlocks(parts: readonly ChatPart[]): string[] {
	const blocks: string[] = [];
	let texts: string[] = [];
	for (const part of parts) {
		if (part.kind === "toolCall") {
			blocks.push(texts.join("\n"));
			texts = [];
		} else if (part.kind === "text") {
			texts.push(part.text);
		}
	}
	blocks.push(texts.join("\n"));
	return blocks;
}

/** Builds a one-line preview from the newest completed message that is safe to show remotely. */
export function buildRemotePreview(
	messages: readonly ChatMessage[],
	unfinishedId?: string,
): { role: "user" | "assistant"; text: string } | undefined {
	let selected: ChatMessage | undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.id === unfinishedId || message.continuation !== undefined
			// The controller marks interrupted answers when it replays a chat; these were never finished.
			|| (message.role === "assistant" && message.parts.some(part => part.kind === "notice"
				&& part.text === INTERRUPTED_NOTICE))) {
			continue;
		}
		if (message.role === "user" || message.role === "assistant") {
			selected = message;
			break;
		}
	}
	if (!selected) {
		return undefined;
	}

	const blocks = selected.role === "assistant"
		? assistantTextBlocks(selected.parts).map(withoutToolCallGuardLines)
		: [selected.parts.filter(part => part.kind === "text").map(part => part.text).join("\n")];
	let cleaned = "";
	// The newest block is the answer; earlier ones are narration around tool calls, used when it has no text.
	for (let index = blocks.length - 1; index >= 0; index--) {
		cleaned = cleanPreviewText(blocks[index] ?? "");
		if (cleaned) {
			break;
		}
	}
	if (!cleaned) {
		return undefined;
	}

	const characters = Array.from(cleaned);
	return {
		role: selected.role,
		text: characters.length > MAX_PREVIEW_CHARACTERS
			? characters.slice(0, MAX_PREVIEW_CHARACTERS - 1).join("") + "…"
			: cleaned,
	};
}
