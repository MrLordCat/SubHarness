/**
 * What goes wrong in a shell for reasons a model does not see at once. PowerShell waits without a word for the rest of
 * a command with an open quote, and its errors about `*`, `head` or `&&` do not say what to write instead.
 */
import * as path from "node:path";

export type ShellKind = "powershell" | "pwsh" | "other";

/** "powershell" is Windows PowerShell 5.1, "pwsh" is PowerShell 6 and later. */
export function shellKind(shell: string | undefined): ShellKind {
	const name = path.win32.basename(shell ?? "").replace(/\.exe$/i, "").toLowerCase();
	return name === "powershell" || name === "pwsh" ? name : "other";
}

/**
 * How to hand a program an argument with double quotes. Windows PowerShell 5.1 removes them on the way, without an
 * error: rg '"name"' searches for name. A backslash in front keeps them; PowerShell 7 passes them as they are.
 */
function quoteAdvice(kind: ShellKind): string {
	return kind === "powershell"
		? "put the text in single quotes, with \\\" for a double quote a program should get, for example rg '\\\"name\\\"' src"
		: "put the text in single quotes, for example rg '\"name\"' src";
}

/** For the system prompt: the traps of the user's shell, in one line. */
export function shellNotes(shell: string | undefined): string | undefined {
	const kind = shellKind(shell);
	if (kind === "other") {
		return undefined;
	}
	return [
		`PowerShell notes: a backslash does not escape a quote for the shell, so ${quoteAdvice(kind)};`,
		"programs get * as it is, so search with rg -g '*.ts' <folder> instead of a path with *;",
		"there is no head, tail, wc or sed: use Select-Object -First or -Last, Measure-Object and the edit tools",
		...(kind === "powershell" ? ["; && and || do not exist: use ; or if ($?) { … }"] : []),
	].join(" ").replace(" ;", ";") + ".";
}

interface OpenMark {
	char: string;
	at: number;
}

/** The quote or bracket PowerShell would wait for, or undefined when the command is complete or hard to judge. */
function openMark(command: string): OpenMark | undefined {
	// Here-strings, stop-parsing and typographic quotes, which PowerShell takes as quotes, have rules of their own.
	if (/@["']\s*$|@["']\r?\n|--%|[\u2018-\u201f]/m.test(command)) {
		return undefined;
	}
	const closing: Readonly<Record<string, string>> = { "(": ")", "{": "}", "[": "]" };
	/** Open brackets; a `$(` inside a double-quoted string carries on with that string once it is closed. */
	const stack: Array<OpenMark & { string?: OpenMark }> = [];
	let string: OpenMark | undefined;
	for (let index = 0; index < command.length; index++) {
		const char = command[index];
		if (string) {
			if (string.char === "'") {
				if (char === "'") {
					if (command[index + 1] === "'") { index++; } else { string = undefined; }
				}
			} else if (char === "`") {
				index++;
			} else if (char === "\"") {
				if (command[index + 1] === "\"") { index++; } else { string = undefined; }
			} else if (char === "$" && command[index + 1] === "(") {
				index++;
				stack.push({ char: "(", at: index, string });
				string = undefined;
			}
			continue;
		}
		if (char === "`") {
			index++;
		} else if (char === "<" && command[index + 1] === "#") {
			const end = command.indexOf("#>", index + 2);
			if (end < 0) { return undefined; }
			index = end + 1;
		} else if (char === "#" && (index === 0 || /[\s;({|]/.test(command[index - 1]))) {
			const end = command.indexOf("\n", index);
			index = end < 0 ? command.length : end;
		} else if (char === "#") {
			// A comment after a value or a bracket, part of the word after text: not told apart here, so the command runs.
			return undefined;
		} else if (char === "$" && command[index + 1] === "{" && command.includes("}", index)) {
			index = command.indexOf("}", index);
		} else if (char === "'" || char === "\"") {
			string = { char, at: index };
		} else if (closing[char]) {
			stack.push({ char, at: index });
		} else if (char === ")" || char === "}" || char === "]") {
			const open = stack.at(-1);
			if (open && closing[open.char] === char) {
				stack.pop();
				string = open.string;
			} else if (char !== "]") {
				// PowerShell reports this one itself, at once.
				return undefined;
			}
		}
	}
	return string ?? stack.findLast(open => open.char !== "[");
}

/** Why PowerShell would wait for more input instead of running this command; undefined when it would run. */
export function unfinishedCommand(command: string, shell: string | undefined): string | undefined {
	const kind = shellKind(shell);
	if (kind === "other") {
		return undefined;
	}
	const open = openMark(command);
	if (!open) {
		return undefined;
	}
	const around = command.slice(Math.max(0, open.at - 25), open.at + 25).replace(/\s+/g, " ").trim();
	const quote = open.char === "'" || open.char === "\"";
	return `The command was not started: PowerShell would wait for the rest of it, because the ${open.char} near \`${around}\` is never closed.`
		+ (quote && command.includes("\\\"") ? ` A backslash does not escape a quote for PowerShell: ${quoteAdvice(kind)}.` : "")
		+ (quote && !command.includes("\\\"") ? " Write '' for a quote inside single quotes and `\" inside double quotes." : "");
}

const MISSING_COMMANDS: Readonly<Record<string, string>> = {
	head: "Select-Object -First N, or Get-Content file -TotalCount N",
	tail: "Select-Object -Last N, or Get-Content file -Tail N",
	grep: "rg, or the grep_search tool",
	sed: "the edit tools to change a file, Select-Object -Skip N -First M to print lines",
	awk: "ForEach-Object with -split",
	wc: "Measure-Object -Line",
	touch: "New-Item file",
	which: "Get-Command name",
	export: "$env:NAME = 'value'",
	xargs: "ForEach-Object { … $_ … }",
	rg: "the grep_search tool; rg is not installed for this shell",
};

/** Programs agents call with patterns and code; a cmdlet gets its quotes as they are. */
const PROGRAM_CALL = /(?:^|[;|({\n]|&&)\s*(rg|git|node|python|py|npx|gh|docker|curl\.exe|jq|findstr)(?:\.exe)?\s((?:'(?:[^']|'')*'|"(?:`[\s\S]|[^"`])*"|[^'";|\n])*)/g;

/** The program whose argument loses its double quotes in Windows PowerShell. */
function losesQuotes(command: string): string | undefined {
	for (const [, program, rest] of command.matchAll(PROGRAM_CALL)) {
		for (const [text] of rest.matchAll(/'(?:[^']|'')*'|"(?:`[\s\S]|[^"`])*"/g)) {
			if (text.startsWith("'") ? /(?<!\\)"/.test(text) : /(?<!\\)`"/.test(text)) {
				return program;
			}
		}
	}
	return undefined;
}

/** Starts the note on a search without matches; the chat then shows no failing exit code. */
export const NO_MATCH_HINT = "The last rg found no match";

/** Explains what the shell's rules did to a command, for its result. A command that worked as written gets nothing. */
export function commandHints(command: string, result: { output: string; exitCode?: number }, shell: string | undefined): string[] {
	const { output, exitCode } = result;
	const hints: string[] = [];
	const last = command.split(/[;\n]|&&|\|\|/).at(-1)?.trim() ?? "";
	// PowerShell reports every failure as 1, so an error of rg itself is told apart by its output.
	if (exitCode === 1 && /^rg\s/.test(last) && !last.includes("|") && !/^rg: |^error: |not recognized/m.test(output)) {
		hints.push(`${NO_MATCH_HINT}; exit code 1 means that, not a failure.`);
	}
	const kind = shellKind(shell);
	if (kind === "other") {
		return hints;
	}
	const stripped = kind === "powershell" ? losesQuotes(command) : undefined;
	if (stripped) {
		// The search ran for another text, so "no match" proves nothing.
		hints.length = 0;
		hints.push(`Windows PowerShell removed the double quotes inside an argument of ${stripped}, so it got another text than you wrote. Write \\" for them inside the single quotes: '\\"name\\"'.`);
	}
	if (/^rg: .*[*?].*(?:os error 123|IO error|No such file|cannot find)/m.test(output)) {
		hints.push("PowerShell passes * to rg as it is. Name the folder and filter with -g, for example rg -n 'text' src -g '*.ts'.");
	}
	const missing = new Set([...output.matchAll(/The term '([^']+)' is not recognized/g)].map(match => match[1].toLowerCase()));
	for (const name of missing) {
		if (Object.hasOwn(MISSING_COMMANDS, name)) {
			hints.push(`PowerShell has no ${name}. Use ${MISSING_COMMANDS[name]}.`);
		}
	}
	if (/The token '(?:&&|\|\|)' is not a valid statement separator/.test(output)) {
		hints.push("This PowerShell has no && and ||. Use ; to run both, or first; if ($?) { second }.");
	} else if (/ParserError|Unexpected token|missing the terminator/.test(output) && command.includes("\\\"")) {
		hints.push(`A backslash does not escape a quote for PowerShell: ${quoteAdvice(kind)}.`);
	}
	return hints;
}
