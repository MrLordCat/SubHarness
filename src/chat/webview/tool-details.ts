/** What the details of a tool call show to people, read from the texts the model gets. Nothing here changes those texts. */

export interface TerminalResult {
	terminalName: string;
	terminalId: string;
	/** "completed", "running", "waiting for input", "closed" or "ready". */
	state: string;
	exitCode?: number;
	/** Local time as the host wrote it, "2026-12-31 20:51:53". */
	startedAt?: string;
	duration?: string;
	/** Notes worth reading; instructions for the model are left out. */
	notes: string[];
	output: string;
	/** Only the end of the output is there. */
	cut: boolean;
	/** The exit code stands for a search without matches (NO_MATCH_HINT), not for a failure. */
	nothingFound?: boolean;
}

const TERMINAL_HEAD = /^Terminal: (.*) \(terminalId: ([^)]+)\)$/;
const PLUGIN_NOTE = /\n\n\[((?:The plugin "|Changed by the plugin ).*)\]$/;

/** Takes apart the result of a terminal tool (formatTerminalSnapshot); undefined for any other text. */
export function parseTerminalResult(text: string): TerminalResult | undefined {
	let source = text.replaceAll("\r\n", "\n");
	const pluginNotes: string[] = [];
	for (let match = PLUGIN_NOTE.exec(source); match; match = PLUGIN_NOTE.exec(source)) {
		pluginNotes.unshift(match[1]);
		source = source.slice(0, match.index);
	}
	const lines = source.split("\n");
	const head = TERMINAL_HEAD.exec(lines[0] ?? "");
	const state = /^State: (.*?)(?:, exit code (-?\d+))?$/.exec(lines[1] ?? "");
	if (!head || !state) {
		return undefined;
	}
	const result: TerminalResult = {
		terminalName: head[1], terminalId: head[2], state: state[1], notes: [], output: "", cut: false,
		...(state[2] === undefined ? {} : { exitCode: Number(state[2]) }),
	};
	for (let index = 2; index < lines.length; index++) {
		const line = lines[index];
		const time = /^Time: started (.+?), (?:took|running for) (.+)$/.exec(line);
		if (time) {
			result.startedAt = time[1];
			result.duration = time[2];
		} else if (line.startsWith("Note: The last rg found no match")) {
			result.nothingFound = true;
		} else if (line.startsWith("Note: ")) {
			result.notes.push(line.slice("Note: ".length));
		} else if (line.startsWith("The shell has not started the command.")) {
			result.notes.push("The shell has not started the command; it probably waits for the rest of it.");
		} else if (line === "Output:" || line.startsWith("Output (")) {
			result.cut = line !== "Output:";
			result.output = lines.slice(index + 1).join("\n").trimEnd();
			break;
		} else if (line === "Output: (none)") {
			break;
		}
	}
	result.notes.push(...pluginNotes);
	return result;
}

/** What a closed row says about a finished command: a failing exit code and the time it took. */
export function terminalRowDetail(result: TerminalResult, ended?: { exitCode?: number; durationMs: number }): string {
	const code = ended ? ended.exitCode : result.exitCode;
	const time = ended ? `${(ended.durationMs / 1_000).toFixed(ended.durationMs < 10_000 ? 1 : 0)} s` : result.duration;
	const state = ended || result.state === "completed" ? undefined : result.state;
	return [...(result.nothingFound ? ["nothing found"] : code ? [`exit code ${code}`] : []), ...(state ? [state] : []), ...(time ? [time] : [])].join(" · ");
}

/** A shorter command reads well on its one line. */
const SPLIT_FROM_CHARS = 80;
const CLOSING: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };

/**
 * Starts a new line after every `;`, `&&` and `||` of a long one-line command, and after `|` in parts that stay long.
 * Only between statements: quotes and brackets are left whole, and a command whose quotes do not add up is left alone.
 */
export function splitCommand(command: string): string {
	if (command.length < SPLIT_FROM_CHARS || command.includes("\n")) {
		return command;
	}
	const parts: string[] = [];
	const pipes: number[][] = [[]];
	const open: string[] = [];
	let quote = "";
	let start = 0;
	for (let index = 0; index < command.length; index++) {
		const char = command[index];
		if (quote) {
			if (char === "`" && quote === "\"") {
				index++;
			} else if (char === quote) {
				quote = "";
			}
			continue;
		}
		if (char === "'" || char === "\"") {
			quote = char;
		} else if (char === "`") {
			index++;
		} else if (CLOSING[char]) {
			open.push(CLOSING[char]);
		} else if (char === ")" || char === "]" || char === "}") {
			if (open.pop() !== char) {
				return command;
			}
		} else if (open.length === 0) {
			const pair = command.slice(index, index + 2);
			if (pair === ";;") {
				return command;
			}
			const length = char === ";" ? 1 : pair === "&&" || pair === "||" ? 2 : 0;
			if (length > 0) {
				parts.push(command.slice(start, index + length));
				pipes.push([]);
				start = index + length;
				index += length - 1;
			} else if (char === "|") {
				pipes[pipes.length - 1].push(index + 1 - start);
			}
		}
	}
	if (quote || open.length > 0) {
		return command;
	}
	parts.push(command.slice(start));
	return parts.flatMap((part, index) => {
		if (part.trim().length < SPLIT_FROM_CHARS) {
			return part.trim();
		}
		const cuts = [0, ...pipes[index], part.length];
		return cuts.slice(1).map((end, piece) => `${piece > 0 ? "  " : ""}${part.slice(cuts[piece], end).trim()}`);
	}).filter(line => line.trim().length > 0).join("\n");
}

export interface CommandToken {
	kind: "text" | "string" | "variable" | "option" | "operator" | "comment";
	text: string;
}

const COMMAND_TOKENS = /(?<string>"(?:`[\s\S]|[^"`])*"|'[^']*')|(?<variable>\$(?:\{[^}]*\}|[\w:?]+))|(?<comment>(?<=^|\s)#.*$)|(?<option>(?<=\s)--?[A-Za-z][\w-]*)|(?<operator>&&|\|\||2>&1|[;|]|>>?)/gm;

/** Colours for a command in any shell: close enough to read by, never a judgement on its syntax. */
export function commandTokens(command: string): CommandToken[] {
	const tokens: CommandToken[] = [];
	let last = 0;
	for (const match of command.matchAll(COMMAND_TOKENS)) {
		if (match.index > last) {
			tokens.push({ kind: "text", text: command.slice(last, match.index) });
		}
		const kind = (["string", "variable", "comment", "option", "operator"] as const).find(name => match.groups?.[name] !== undefined) ?? "text";
		tokens.push({ kind, text: match[0] });
		last = match.index + match[0].length;
	}
	if (last < command.length) {
		tokens.push({ kind: "text", text: command.slice(last) });
	}
	return tokens;
}

/** Columns lose their sense when lines wrap: a rule of several dashes groups, or a drawn table. */
export function hasColumns(text: string): boolean {
	return /^\s*(?:[-─━=]{2,}\s+)+[-─━=]{2,}\s*$/m.test(text) || /^\s*[│┃├└┌╔║]/m.test(text) || /^\s*\+[-=+]{3,}\+\s*$/m.test(text);
}

const ERROR_LINE = /^\s*(?:(?:\w*Error|error|fatal|ERROR|FATAL|FAILED|panic)\b(?:\[\w+\])?\s*:|npm (?:ERR!|error)\b|not ok\b|[✖✗✘]\s)|(?:\(\d+,\d+\)|:\d+(?::\d+)?):\s+(?:fatal )?error\b/;

/** Lines tools themselves mark as an error; a line that only mentions one is none. */
export function isErrorLine(line: string): boolean {
	return ERROR_LINE.test(line);
}

export interface FileLink {
	/** What the file opener takes: the path, with `#L12` when the line is known. */
	target: string;
	label: string;
	rest: string;
}

/** The file a line of a search result or problem list starts with; `pathsOnly` when every line is a path. */
export function lineFile(line: string, pathsOnly = false): FileLink | undefined {
	const match = /^((?:[A-Za-z]:)?[^:*?"<>|\r\n]*[^:*?"<>|\s]):(\d+)(?=:)/.exec(line);
	if (match && /[./\\]/.test(match[1])) {
		return { target: `${match[1]}#L${match[2]}`, label: match[0], rest: line.slice(match[0].length) };
	}
	// TypeScript and MSBuild: src/a.ts(3,7): error
	const compiler = /^((?:[A-Za-z]:)?[^:*?"<>|()\r\n]*\.\w+)\((\d+),\d+\)(?=:)/.exec(line);
	if (compiler) {
		return { target: `${compiler[1]}#L${compiler[2]}`, label: compiler[0], rest: line.slice(compiler[0].length) };
	}
	return pathsOnly && /^(?:[A-Za-z]:)?[^:*?"<>|\r\n]*[./\\][^:*?"<>|\r\n]*$/.test(line) && !/^\s|^…|\s\s|[.!]$/.test(line)
		? { target: line, label: line, rest: "" } : undefined;
}

export interface DiffLine {
	kind: "same" | "removed" | "added";
	text: string;
}

const DIFF_CONTEXT = 2;

/** The changed middle of a replacement, with two lines around it. */
export function replacementDiff(before: string, after: string): DiffLine[] {
	const old = before === "" ? [] : before.replaceAll("\r\n", "\n").split("\n");
	const next = after === "" ? [] : after.replaceAll("\r\n", "\n").split("\n");
	let top = 0;
	while (top < old.length && top < next.length && old[top] === next[top]) {
		top++;
	}
	let bottom = 0;
	while (bottom < old.length - top && bottom < next.length - top && old[old.length - 1 - bottom] === next[next.length - 1 - bottom]) {
		bottom++;
	}
	const line = (kind: DiffLine["kind"]) => (text: string): DiffLine => ({ kind, text });
	return [
		...old.slice(Math.max(0, top - DIFF_CONTEXT), top).map(line("same")),
		...old.slice(top, old.length - bottom).map(line("removed")),
		...next.slice(top, next.length - bottom).map(line("added")),
		...old.slice(old.length - bottom, old.length - bottom + DIFF_CONTEXT).map(line("same")),
	];
}

export interface FileEdit {
	file: string;
	lines: DiffLine[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The edits a file tool was asked for; undefined for other tools and for input that does not say. */
export function fileEdits(name: string, input: unknown): FileEdit[] | undefined {
	if (!isRecord(input)) {
		return undefined;
	}
	const edit = (value: unknown): FileEdit[] => isRecord(value) && typeof value.filePath === "string" && typeof value.oldString === "string" && typeof value.newString === "string"
		? [{ file: value.filePath, lines: replacementDiff(value.oldString, value.newString) }] : [];
	const edits = name === "replace_string_in_file" ? edit(input)
		: name === "multi_replace_string_in_file" && Array.isArray(input.replacements) ? input.replacements.flatMap(edit)
			: name === "create_file" && typeof input.filePath === "string" && typeof input.content === "string"
				? [{ file: input.filePath, lines: replacementDiff("", input.content.replace(/\r?\n$/, "")) }] : [];
	return edits.length > 0 ? edits : undefined;
}

export interface InputField {
	name: string;
	value: string;
	/** Files the value names, each opened by a click. */
	files?: Array<{ target: string; label: string }>;
	/** Shown as a block of its own. */
	block?: boolean;
}

const FILE_FIELDS: ReadonlySet<string> = new Set(["filePath", "path", "folder", "cwd"]);

function fileOf(value: Record<string, unknown>): { target: string; label: string } | undefined {
	if (typeof value.filePath !== "string" || !value.filePath) {
		return undefined;
	}
	const start = typeof value.startLine === "number" ? value.startLine : undefined;
	const end = typeof value.endLine === "number" ? value.endLine : undefined;
	const range = start === undefined && end === undefined ? "" : `:${start ?? 1}–${end ?? ""}`;
	return { target: start === undefined ? value.filePath : `${value.filePath}#L${start}`, label: `${value.filePath}${range}` };
}

/** A call's input as named values instead of JSON. */
export function inputFields(input: unknown): InputField[] {
	if (!isRecord(input)) {
		return input === undefined || input === null || input === "" ? [] : [{ name: "input", value: String(input), block: true }];
	}
	const main = fileOf(input);
	return Object.entries(input).flatMap(([name, value]): InputField[] => {
		if (value === undefined || value === null || (main && (name === "startLine" || name === "endLine"))) {
			return [];
		}
		if (name === "filePath" && main) {
			return [{ name: "file", value: main.label, files: [main] }];
		}
		if (Array.isArray(value)) {
			if (value.length === 0) {
				return [];
			}
			const files = name === "filePaths" ? value.flatMap(item => typeof item === "string" ? [{ target: item, label: item }] : [])
				: value.flatMap(item => isRecord(item) ? fileOf(item) ?? [] : []);
			if (files.length === value.length) {
				return [{ name, value: files.map(file => file.label).join("\n"), files }];
			}
			if (value.every(item => typeof item === "string" || typeof item === "number")) {
				return [{ name, value: value.join(", ") }];
			}
		}
		if (typeof value === "string") {
			const block = value.includes("\n") || value.length > 160;
			return [{ name, value, ...(FILE_FIELDS.has(name) && !block ? { files: [{ target: value, label: value }] } : {}), ...(block ? { block } : {}) }];
		}
		return [typeof value === "object" ? { name, value: JSON.stringify(value, null, 2), block: true } : { name, value: String(value) }];
	});
}
