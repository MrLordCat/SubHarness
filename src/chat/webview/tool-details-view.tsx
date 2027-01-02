import { Fragment, type ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useState } from "preact/hooks";
import type { ChatLiveCommand } from "../shared/protocol";
import { postMessage } from "./api";
import { copyLabel, useCopyFeedback } from "./clipboard";
import { Chevron, Icon } from "./icons";
import type { LiveCommandViews } from "./live-command-views";
import {
	commandTokens, fileEdits, hasColumns, inputFields, isErrorLine, lineFile, parseTerminalResult, splitCommand,
	type DiffLine, type FileEdit, type InputField, type TerminalResult,
} from "./tool-details";

const TERMINAL_TOOLS: ReadonlySet<string> = new Set(["run_in_terminal", "read_terminal", "send_to_terminal", "kill_terminal"]);
/** Tools whose result lines start with a file. */
const FILE_LINE_TOOLS: ReadonlySet<string> = new Set(["grep_search", "file_search", "get_errors", "list_code_usages", "workspace_symbols"]);

/** Longer output starts folded to this many lines. */
const FOLD_LINES = 30;
/** Folding away a handful of lines is not worth a button. */
const FOLD_SLACK = 10;
const LIVE_LINES = 8;

function CopyAction({ text, label }: { text: string; label: string }) {
	const feedback = useCopyFeedback();
	const shown = copyLabel(feedback, "copy", "Copy");
	return (
		<button type="button" class="tool-action" title={label} aria-label={shown === "Copy" ? label : shown} onClick={() => feedback.copy({ plain: text }, "copy")}>
			{shown}
		</button>
	);
}

function FileButton({ target, label }: { target: string; label: string }) {
	return <button type="button" class="tool-file" title={`Open ${label}`} onClick={() => postMessage({ type: "openFileReference", target })}>{label}</button>;
}

function CommandBlock({ command, place }: { command: string; place?: string }) {
	const tokens = useMemo(() => commandTokens(splitCommand(command)), [command]);
	return (
		<div class="tool-block">
			<div class="tool-block-head">
				<span class="tool-block-title" title={place}>{place ?? "Command"}</span>
				<CopyAction text={command} label="Copy the command" />
			</div>
			<pre class="tool-code">{tokens.map((token, index) => token.kind === "text" ? token.text : <span key={index} class={`cmd-${token.kind}`}>{token.text}</span>)}</pre>
		</div>
	);
}

/** Lines that open a file or report an error get an element of their own; the rest stays plain text. */
function renderLines(lines: readonly string[], links: boolean, pathsOnly: boolean): ComponentChildren[] {
	const nodes: ComponentChildren[] = [];
	let plain = "";
	lines.forEach((line, index) => {
		const end = index < lines.length - 1 ? "\n" : "";
		const file = links ? lineFile(line, pathsOnly) : undefined;
		const error = isErrorLine(line);
		if (!file && !error) {
			plain += line + end;
			return;
		}
		nodes.push(plain);
		plain = "";
		const content = file ? <><FileButton target={file.target} label={file.label} />{file.rest}</> : line;
		nodes.push(<Fragment key={index}>{error ? <span class="tool-line-error">{content}</span> : content}{end}</Fragment>);
	});
	nodes.push(plain);
	return nodes;
}

interface OutputBlockProps {
	text: string;
	/** What stays of a long output: its end for a command, its start otherwise. */
	keep: "start" | "end";
	links?: boolean;
	pathsOnly?: boolean;
	error?: boolean;
	footer?: ComponentChildren;
}

function OutputBlock({ text, keep, links = false, pathsOnly = false, error = false, footer }: OutputBlockProps) {
	const [all, setAll] = useState(false);
	const lines = useMemo(() => text.replaceAll("\r\n", "\n").trimEnd().split("\n"), [text]);
	const folds = lines.length > FOLD_LINES + FOLD_SLACK;
	const shown = !folds || all ? lines : keep === "end" ? lines.slice(-FOLD_LINES) : lines.slice(0, FOLD_LINES);
	const body = useMemo(() => renderLines(shown, links, pathsOnly), [lines, all, links, pathsOnly]);
	const empty = lines.length === 1 && lines[0] === "";
	// One line like "Edited a.ts" needs no bar of its own; it can still be selected.
	const brief = !empty && lines.length === 1 && text.length < 200 && !footer;
	return (
		<div class="tool-block">
			{empty ? null : <pre class={`tool-output${error ? " tool-output-error" : ""}${hasColumns(text) ? " tool-output-columns" : ""}${all ? " tool-output-all" : ""}`}>{body}</pre>}
			{brief ? null : <div class="tool-block-foot">
				<span class="tool-block-title">{empty ? "No output" : null}{empty && footer ? " · " : null}{footer}</span>
				{folds ? (
					<button type="button" class="tool-action" onClick={() => setAll(value => !value)}>
						{all ? "Show less" : `Show all ${lines.length.toLocaleString("en-US")} lines`}
					</button>
				) : null}
				{empty ? null : <CopyAction text={text} label="Copy the output" />}
			</div>}
		</div>
	);
}

function DiffBlock({ edit }: { edit: FileEdit }) {
	const [all, setAll] = useState(false);
	const folds = edit.lines.length > FOLD_LINES + FOLD_SLACK;
	const shown = folds && !all ? edit.lines.slice(0, FOLD_LINES) : edit.lines;
	const count = (kind: DiffLine["kind"]): number => edit.lines.filter(line => line.kind === kind).length;
	return (
		<div class="tool-block">
			<div class="tool-block-head">
				<FileButton target={edit.file} label={edit.file} />
				<span class="tool-diff-count"><span class="diff-count-added">{`+${count("added")}`}</span> <span class="diff-count-removed">{`−${count("removed")}`}</span></span>
			</div>
			<pre class={`tool-diff${all ? " tool-output-all" : ""}`}>
				{shown.map((line, index) => <span key={index} class={`diff-line diff-${line.kind}`}>{`${line.kind === "added" ? "+" : line.kind === "removed" ? "−" : " "} ${line.text}\n`}</span>)}
			</pre>
			{folds ? (
				<div class="tool-block-foot">
					<span class="tool-block-title" />
					<button type="button" class="tool-action" onClick={() => setAll(value => !value)}>{all ? "Show less" : `Show all ${edit.lines.length.toLocaleString("en-US")} lines`}</button>
				</div>
			) : null}
		</div>
	);
}

function Fields({ fields }: { fields: InputField[] }) {
	return fields.length === 0 ? null : (
		<dl class="tool-fields">
			{fields.map(field => (
				<Fragment key={field.name}>
					<dt>{field.name}</dt>
					<dd class={field.block ? "tool-field-block" : undefined}>
						{field.files ? field.files.map((file, index) => <div key={index}><FileButton {...file} /></div>) : field.value}
					</dd>
				</Fragment>
			))}
		</dl>
	);
}

function RawCall({ input }: { input: unknown }) {
	let text: string;
	try {
		text = typeof input === "string" ? input : JSON.stringify(input, null, 2) ?? String(input);
	} catch {
		text = String(input);
	}
	return (
		<details class="tool-raw">
			<summary><Chevron />Raw input</summary>
			<pre class="tool-input">{text}</pre>
		</details>
	);
}

function terminalFooter(result: TerminalResult, live: ChatLiveCommand | undefined): ComponentChildren {
	const code = live?.ended ? live.ended.exitCode : result.exitCode;
	const ended = live?.ended !== undefined || result.state === "completed" || result.state === "closed";
	const rest = [
		...(result.nothingFound ? ["nothing found"] : []),
		...(code === undefined ? [ended ? result.state === "closed" ? "terminal closed" : "ended" : result.state] : []),
		...(result.startedAt ? [result.startedAt.split(" ").at(-1)] : []),
		result.terminalName,
		...(result.cut && !live?.ended ? ["earlier output was cut"] : []),
	].join(" · ");
	return (
		<span title={`${result.startedAt ?? ""} terminalId: ${result.terminalId}`.trim()}>
			{code === undefined ? null : <span class={code === 0 || result.nothingFound ? undefined : "tool-exit-failed"}>{`exit code ${code}`}</span>}
			{code === undefined ? rest : ` · ${rest}`}
		</span>
	);
}

export interface ToolDetailsProps {
	name: string;
	input: unknown;
	/** The result's text; undefined while the call runs. */
	output: string | undefined;
	isError?: boolean;
	live?: ChatLiveCommand;
}

/** A call for people: the command, the edit or the named values, then what came back. The model's own text is not changed. */
export function ToolDetails({ name, input, output, isError = false, live }: ToolDetailsProps) {
	const terminal = TERMINAL_TOOLS.has(name);
	const result = useMemo(() => terminal && output !== undefined ? parseTerminalResult(output) : undefined, [terminal, output]);
	const edits = useMemo(() => isError ? undefined : fileEdits(name, input), [name, input, isError]);
	const fields = typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
	const command = name === "run_in_terminal" && typeof fields.command === "string" ? fields.command : undefined;
	const running = live !== undefined && !live.ended;
	return (
		<>
			{command !== undefined ? <CommandBlock command={command} place={typeof fields.cwd === "string" ? fields.cwd : undefined} />
				: edits ? edits.map((edit, index) => <DiffBlock key={index} edit={edit} />)
					: <Fields fields={inputFields(input)} />}
			{result?.notes.map((note, index) => <div key={index} class="tool-note">{note}</div>)}
			{output === undefined || running ? null
				: result ? <OutputBlock text={live?.ended ? live.output : result.output} keep="end" links footer={terminalFooter(result, live)} />
					: <OutputBlock text={output} keep={terminal ? "end" : "start"} links={FILE_LINE_TOOLS.has(name)} pathsOnly={name === "file_search"} error={isError} />}
			<RawCall input={input} />
		</>
	);
}

/** The running command of a call, redrawn by its own output only. */
export function useLiveCommand(views: LiveCommandViews, callId: string): ChatLiveCommand | undefined {
	const [, setRevision] = useState(0);
	useLayoutEffect(() => views.follow(callId, () => setRevision(revision => revision + 1)), [views, callId]);
	return views.get(callId);
}

function elapsedText(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1_000));
	return seconds < 60 ? `${seconds} s` : seconds < 3_600 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${Math.floor(seconds / 3_600)} h ${Math.floor(seconds / 60) % 60} min`;
}

/** The end of a running command's output, with Stop. */
export function LiveCommand({ command }: { command: ChatLiveCommand }) {
	const [now, setNow] = useState(() => Date.now());
	const [stopping, setStopping] = useState(false);
	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), 1_000);
		return () => window.clearInterval(timer);
	}, []);
	useEffect(() => {
		if (!stopping) {
			return undefined;
		}
		// A command may ignore Ctrl+C; the button comes back for another try.
		const timer = window.setTimeout(() => setStopping(false), 5_000);
		return () => window.clearTimeout(timer);
	}, [stopping]);
	const lines = command.output.replaceAll("\r\n", "\n").trimEnd().split("\n").slice(-LIVE_LINES);
	const empty = lines.length === 1 && lines[0] === "";
	return (
		<div class="tool-block tool-live">
			{empty ? null : <pre class="tool-output">{lines.join("\n")}</pre>}
			<div class="tool-block-foot">
				<span class="tool-block-title">{`${empty ? "No output yet · " : ""}running for ${elapsedText(now - command.startedAt)}`}</span>
				<button
					type="button"
					class="tool-action tool-stop"
					title="Stop this command (Ctrl+C); the agent goes on"
					disabled={stopping}
					onClick={() => { setStopping(true); postMessage({ type: "stopCommand", callId: command.callId }); }}
				>
					<Icon name="stop" size={11} filled />
					{stopping ? "Stopping…" : "Stop"}
				</button>
			</div>
		</div>
	);
}
