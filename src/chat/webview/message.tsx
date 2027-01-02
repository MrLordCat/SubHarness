import { Component, type ComponentChildren } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { ChatLimitInfo, ChatLiveCommand, ChatMessage, ChatPart, ChatSessionMeta, ChatSubagentRun, ChatSubagentStep } from "../shared/protocol";
import { postMessage } from "./api";
import { AttachmentChip } from "./attachment-chip";
import { ChatImage } from "./chat-image";
import { EditComposer } from "./edit-composer";
import { OPEN_MODEL_PICKER_EVENT } from "./events";
import { answerStart, describeToolCall, formatBytes, formatReset, formatTokens, summarizeInput, toolCommand, type OtherSubscriptionModel } from "./format";
import { Chevron, Icon, type IconName } from "./icons";
import { Markdown } from "./markdown";
import { useCopyFeedback } from "./clipboard";
import { markdownToHtml, markdownToPlain } from "./markdown-lex";
import { PluginFrames } from "./plugin-frames";
import type { ChatStore } from "./store";
import { LiveCommand, ToolDetails, useLiveCommand } from "./tool-details-view";
import { parseTerminalResult, terminalRowDetail } from "./tool-details";
import { chainSummary, foldedItems, groupParts, type ChainItem } from "./tool-chain";

type ToolResultPart = Extract<ChatPart, { kind: "toolResult" }>;
type ThinkingPart = Extract<ChatPart, { kind: "thinking" }>;
type CompactionPart = Extract<ChatPart, { kind: "compaction" }>;
type ToolRowState = "ok" | "error" | "pending";
type SubagentStatus = ChatSubagentRun["status"] | "pending";

export interface MessageItemProps {
	message: ChatMessage;
	version: number;
	running: boolean;
	/** The run's status text; given to the newest message only. */
	runDetail?: string;
	/** The model that wrote the answer, with its provider. */
	modelLabel?: string;
	editing: boolean;
	/** The latest compaction keeps this message, so the summarized divider sits above it. */
	compactionBoundary: boolean;
	/** Retry and other end-of-answer actions only belong to the newest message. */
	isLast: boolean;
	/** The chat's pending continuation after a limit; given to the newest message only, so a change re-renders it. */
	autoContinue?: ChatSessionMeta["autoContinue"];
	/** The same model on other subscriptions with room; given to the newest message only. */
	subscriptionAlternatives?: OtherSubscriptionModel[];
	/** Files the agent changed at or after this message's turn; used when editing. */
	changedFilesSinceTurn: number;
	/** The same context indicator the main composer shows. */
	context: string | undefined;
	store: ChatStore;
	onEdit: (messageId: string) => void;
	/** Live state of a running subagent; the finished run is a "subagent" part of the message. */
	liveSubagentRun: (callId: string) => ChatSubagentRun | undefined;
}

/** Only a changed version reaches the render below; the list around it stays put. */
class MessageItemMemo extends Component<MessageItemProps> {
	shouldComponentUpdate(next: MessageItemProps): boolean {
		return next.version !== this.props.version
			|| next.message !== this.props.message
			|| next.running !== this.props.running
			|| next.runDetail !== this.props.runDetail
			|| next.modelLabel !== this.props.modelLabel
			|| next.editing !== this.props.editing
			|| next.compactionBoundary !== this.props.compactionBoundary
			|| next.isLast !== this.props.isLast
			|| next.autoContinue !== this.props.autoContinue
			|| next.subscriptionAlternatives !== this.props.subscriptionAlternatives
			|| next.store !== this.props.store
			|| (next.editing && (next.changedFilesSinceTurn !== this.props.changedFilesSinceTurn || next.context !== this.props.context));
	}

	render(props: MessageItemProps) {
		return <MessageView {...props} />;
	}
}

export const MessageItem = MessageItemMemo;

function MessageView({ message, running, runDetail, modelLabel, editing, compactionBoundary, isLast, autoContinue, subscriptionAlternatives, changedFilesSinceTurn, context, store, onEdit, liveSubagentRun }: Omit<MessageItemProps, "version">) {
	const [expanded, setExpanded] = useState(false);
	const feedback = useCopyFeedback();
	const text = message.parts.flatMap(part => part.kind === "text" ? [part.text] : []).join("\n\n");
	const time = message.createdAt == null ? undefined : new Date(message.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
	const copy = () => feedback.copy({ plain: text }, "user");
	const copyState = feedback.key === "user" ? feedback.state : "idle";
	const divider = compactionBoundary
		? <div class="compaction-divider">Earlier messages are summarized for the model</div>
		: null;
	if (message.role === "user" && message.continuation) {
		// Retry sent the model a continuation request; the chat shows only that the answer goes on.
		return (
			<>
				{divider}
				<div class="msg msg-continuation" title={message.continuation.error ? `Stopped by: ${message.continuation.error}` : undefined}>
					<Icon name="retry" size={12} /> Retry: the answer continues where it stopped
				</div>
			</>
		);
	}
	if (message.role === "user") {
		if (editing) {
			return (
				<>
					{divider}
					<div class="msg msg-user msg-editing">
						<EditComposer
							store={store}
							message={message}
							changedFilesSinceTurn={changedFilesSinceTurn}
							context={context}
						/>
					</div>
				</>
			);
		}
		const long = text.length > 800 || text.split("\n").length > 12;
		const editable = !running;
		const preview = text.length > 60 ? `${text.slice(0, 60)}…` : text;
		const startEdit = () => {
			if (!editable || window.getSelection()?.toString()) {
				return;
			}
			onEdit(message.id);
		};
		const onBubbleKeyDown = (event: KeyboardEvent) => {
			if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) {
				return;
			}
			event.preventDefault();
			startEdit();
		};
		return (
			<>
				{divider}
				<div class="msg msg-user">
					<div class="user-body">
						<div
							class="user-bubble"
							role={editable ? "button" : undefined}
							tabIndex={editable ? 0 : undefined}
							title={[editable ? "Click to edit" : undefined, time].filter(Boolean).join(" · ") || undefined}
							aria-label={editable ? `Edit message: ${preview}` : undefined}
							onClick={startEdit}
							onKeyDown={onBubbleKeyDown}
						>
							{editable ? <span class="user-edit-glyph" aria-hidden="true"><Icon name="pencil" size={12} /></span> : null}
							<div class={`user-message-text${long && !expanded ? " user-message-text-collapsed" : ""}`}>{text}</div>
							{text ? (
								<button
									type="button"
									class="user-copy"
									aria-label="Copy message"
									title={copyState === "idle" ? "Copy message" : copyState === "copied" ? "Copied" : "Copy failed"}
									onClick={event => {
										event.stopPropagation();
										copy();
									}}
								>
									<Icon name={copyState === "idle" ? "copy" : copyState === "copied" ? "check" : "exclamation"} size={13} />
								</button>
							) : null}
						</div>
						{long ? (
							<button
								type="button"
								class="user-expand"
								aria-expanded={expanded}
								onClick={event => {
									event.stopPropagation();
									setExpanded(value => !value);
								}}
							>
								{expanded ? "Show less" : "Show more"}
							</button>
						) : null}
						{message.attachments && message.attachments.length > 0 ? (
							<div class="message-attachments">
								{message.attachments.map(attachment => (
									<AttachmentChip key={attachment.id} attachment={attachment} onOpen={item => postMessage({ type: "openAttachment", attachment: item })} />
								))}
							</div>
						) : null}
					</div>
				</div>
				{isLast ? <PluginFrames views={store.pluginViews} place="answer" /> : null}
				{running && isLast ? <WorkingRow detail={runDetail} since={message.createdAt} /> : null}
			</>
		);
	}

	const calls = new Set<string>();
	const results = new Map<string, ToolResultPart>();
	const subagentRuns = new Map<string, ChatSubagentRun>();
	for (const part of message.parts) {
		if (part.kind === "toolCall") {
			calls.add(part.callId);
		} else if (part.kind === "toolResult") {
			results.set(part.callId, part);
		} else if (part.kind === "subagent") {
			subagentRuns.set(part.callId, part);
		}
	}
	// A streaming answer may still call tools, so its text becomes the answer only once it ends.
	const answerFrom = running && isLast ? undefined : answerStart(message.parts);
	const answerTexts = answerFrom === undefined
		? []
		: message.parts.flatMap((part, index) => index >= answerFrom && part.kind === "text" ? [{ index, text: part.text }] : []);
	// Copy takes the answer, not the notes written between tool calls before it.
	const answerMarkdown = answerTexts.length > 0 ? answerTexts.map(entry => entry.text).join("\n\n") : text;

	const written = [modelLabel, time].filter(Boolean).join(" · ");
	const units = groupParts(message.parts);

	return (
		<>
			{divider}
			<div class={`msg msg-assistant${isLast ? " msg-last" : ""}`}>
				{units.map((unit, position) => {
					if (unit.kind === "chain") {
						return (
							<ToolChain
								key={`chain-${unit.index}`}
								items={unit.items}
								active={running && isLast && position === units.length - 1}
								running={running && isLast}
								results={results}
								messageId={message.id}
								store={store}
							/>
						);
					}
					const part = unit.part;
					const index = unit.index;
					switch (part.kind) {
						case "text":
							if (answerFrom !== undefined && index >= answerFrom) {
								return index === answerFrom ? (
									<section key={index} class="msg-answer" aria-label="Answer">
										{answerTexts.map(entry => <Markdown key={entry.index} text={entry.text} />)}
									</section>
								) : null;
							}
							return <Markdown key={index} text={part.text} />;
						case "toolCall":
							return (
								<SubagentCard
									key={part.callId}
									input={part.input}
									result={results.get(part.callId)}
									part={subagentRuns.get(part.callId)}
									liveRun={liveSubagentRun(part.callId)}
									running={running}
									messageId={message.id}
									store={store}
								/>
							);
						case "toolResult":
							return calls.has(part.callId)
								? null
								: <ToolResultCard key={index} part={part} messageId={message.id} store={store} />;
						case "notice":
							if (part.limit) {
								return (
									<LimitCard
										key={index}
										level={part.level}
										text={part.text}
										limit={part.limit}
										messageId={message.id}
										sessionId={store.session?.id}
										autoContinue={isLast && !running && autoContinue?.messageId === message.id ? autoContinue : undefined}
										alternatives={isLast && !running && part.limit.kind === "limit" ? subscriptionAlternatives ?? [] : []}
									/>
								);
							}
							return (
								<div key={index} class={`msg-notice notice-${part.level}`}>
									<Icon name={part.level === "info" ? "info" : part.level === "warning" ? "warning" : "cross"} size={13} />
									{part.text}
									{part.retryable && isLast && !running ? (
										<button
											type="button"
											class="msg-notice-retry"
											onClick={() => postMessage({ type: "retryTurn", messageId: message.id })}
										>
											{part.level === "warning" ? "Continue" : "Retry"}
										</button>
									) : null}
								</div>
							);
						case "compaction":
							return <CompactionCard key={index} part={part} />;
						default:
							return null;
					}
				})}
				{isLast ? <PluginFrames views={store.pluginViews} place="answer" /> : null}
				{running && isLast ? <WorkingRow detail={runDetail} since={message.createdAt} /> : null}
				{!(running && isLast) && message.parts.some(part => part.kind === "text") ? (
					<div class="message-actions">
						<CopyButton
							icon="copy"
							label="Copy"
							title="Copy with formatting: Slack, mail and documents keep it, editors get Markdown"
							state={feedback.key === "rich" ? feedback.state : "idle"}
							onCopy={() => feedback.copy({ plain: answerMarkdown, html: markdownToHtml(answerMarkdown) }, "rich")}
						/>
						<CopyButton
							icon="markdown"
							label="Copy as Markdown"
							title="Copy the answer as Markdown"
							state={feedback.key === "markdown" ? feedback.state : "idle"}
							onCopy={() => feedback.copy({ plain: answerMarkdown }, "markdown")}
						/>
						<CopyButton
							icon="text"
							label="Copy as plain text"
							title="Copy the answer as plain text without formatting"
							state={feedback.key === "plain" ? feedback.state : "idle"}
							onCopy={() => feedback.copy({ plain: markdownToPlain(answerMarkdown) }, "plain")}
						/>
						{written ? (
							<span class="message-time" title={written}>
								{modelLabel ? <span class="message-model">{modelLabel}</span> : null}
								{time ? <span>{time}</span> : null}
							</span>
						) : null}
					</div>
				) : null}
			</div>
		</>
	);
}

/** The model is at work: shown under the newest message until the answer ends. */
function WorkingRow({ detail, since }: { detail: string | undefined; since: number }) {
	const elapsed = useNow(true) - since;
	return (
		<div class="msg-working">
			<span class="working-dots" aria-hidden="true"><span /><span /><span /></span>
			<span class="working-detail" role="status">{detail}</span>
			{elapsed >= WORKING_TIME_FROM_MS ? <span class="working-time" aria-hidden="true">{formatDuration(elapsed)}</span> : null}
		</div>
	);
}

/** A quick answer needs no clock. */
const WORKING_TIME_FROM_MS = 5_000;

interface CopyButtonProps {
	icon: IconName;
	label: string;
	title: string;
	state: "idle" | "copied" | "failed";
	onCopy: () => void;
}

function CopyButton({ icon, label, title, state, onCopy }: CopyButtonProps) {
	const result = state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : undefined;
	return (
		<button type="button" class={`copy-${state}`} aria-label={result ?? label} title={result ?? title} onClick={onCopy}>
			<Icon key={state} name={state === "copied" ? "check" : state === "failed" ? "exclamation" : icon} />
		</button>
	);
}

interface ToolChainProps {
	items: ChainItem[];
	/** The agent is still adding to it. */
	active: boolean;
	running: boolean;
	results: ReadonlyMap<string, ToolResultPart>;
	messageId: string;
	store: ChatStore;
}

/**
 * The work between two texts of an answer. Finished, it is one line that opens on demand; while the agent works its
 * newest rows stay in view. Rows the user has opened are never folded away.
 */
function ToolChain({ items, active, running, results, messageId, store }: ToolChainProps) {
	const [open, setOpen] = useState(false);
	const [pinned, setPinned] = useState<number>();
	const names = items.flatMap(item => item.part.kind === "toolCall" ? [item.part.name] : []);
	const folded = foldedItems({ items: items.length, tools: names.length, active, open, pinned });
	const errors = items.filter(item => item.part.kind === "toolCall" && results.get(item.part.callId)?.isError).length;
	const summary = chainSummary(names);
	const expanded = folded === 0;
	const toggle = () => {
		setOpen(!expanded);
		setPinned(undefined);
	};
	return (
		<div class="tool-chain">
			{names.length > 1 && (!active || !expanded || open) ? (
				<button type="button" class="tool-row-toggle tool-chain-head" aria-expanded={expanded} onClick={toggle}>
					<span class="tool-row-glyph" aria-hidden="true"><Icon name="wrench" size={12} /></span>
					<span class="tool-chain-count">{`${names.length} actions`}</span>
					{errors > 0 ? <span class="tool-chain-errors">{`${errors} ${errors === 1 ? "error" : "errors"}`}</span> : null}
					{summary ? <span class="tool-row-detail">{summary}</span> : null}
					<Chevron open={expanded} class="tool-row-chevron" />
				</button>
			) : null}
			{folded < items.length ? (
				<div class={names.length > 1 ? "tool-group" : "tool-chain-plain"} onClickCapture={() => setPinned(value => value ?? folded)}>
					{items.slice(folded).map(({ index, part }) => part.kind === "thinking"
						? <ThinkingBlock key={index} part={part} index={index} messageId={messageId} store={store} />
						: (
							<ToolCallCard
								key={part.callId}
								callId={part.callId}
								name={part.name}
								input={part.input}
								result={results.get(part.callId)}
								running={running}
								messageId={messageId}
								store={store}
							/>
						))}
				</div>
			) : null}
			<PluginFrames views={store.pluginViews} place="command" callIds={items.flatMap(item => item.part.kind === "toolCall" ? [item.part.callId] : [])} />
		</div>
	);
}

function firstTextLine(text: string): string {
	const lines = text.split(/\r\n|\r|\n/);
	return lines.length > 0 ? lines[0].trim() : "";
}

function lastTextLine(text: string): string {
	const lines = text.split(/\r\n|\r|\n/).map(line => line.trim()).filter(line => line.length > 0);
	return lines.length > 0 ? lines[lines.length - 1] : "";
}

function ThinkingBlock({ part, index, messageId, store }: { part: ThinkingPart; index: number; messageId: string; store: ChatStore }) {
	const [open, setOpen] = useState(false);
	const [loading, setLoading] = useState(() => part.preview === true && store.partTextPending(messageId, index));
	useEffect(() => {
		if (!open || !part.preview) {
			setLoading(false);
			return;
		}
		store.loadPartText(messageId, index);
		setLoading(true);
	}, [open, part.preview, messageId, index, store]);
	const progress = lastTextLine(part.text);
	return (
		<details class="msg-thinking" open={open} onToggle={event => setOpen((event.currentTarget as HTMLDetailsElement).open)}>
			<summary>
				<Chevron />
				<span class="thinking-label">Thinking</span>
				{progress ? <span class="thinking-progress" title={progress}>{progress}</span> : null}
			</summary>
			<pre>{part.text}</pre>
			{loading && part.preview ? <div class="part-loading">Loading…</div> : null}
		</details>
	);
}

function markdownFirstLine(text: string | undefined): string {
	if (!text) {
		return "";
	}
	return firstTextLine(text).replace(/^[#*\-`>\s]+/, "").replace(/[*`#\s]+$/, "").trim();
}

function compactionMethod(part: CompactionPart): string {
	return part.method === "deepseek" ? "DeepSeek summary"
		: part.method === "model" ? `summary by ${part.summaryModel ?? "the chat model"}`
		: "extractive summary";
}

function summarizedText(summarizedMessages: number, trimmedTurn: CompactionPart["trimmedTurn"]): string {
	return [
		...(summarizedMessages > 0 || !trimmedTurn ? [`${summarizedMessages} earlier ${summarizedMessages === 1 ? "message" : "messages"}`] : []),
		...(trimmedTurn ? [`${trimmedTurn.rounds} tool ${trimmedTurn.rounds === 1 ? "round" : "rounds"} of the next answer`] : []),
	].join(" and ");
}

/** What a self-cleaning removed; the messages themselves stay in the chat. */
function CleaningCard({ part, cleaning }: { part: CompactionPart; cleaning: NonNullable<CompactionPart["cleaning"]> }) {
	const removed = [
		...(cleaning.staleResults > 0 ? [`${cleaning.staleResults} stale tool ${cleaning.staleResults === 1 ? "result" : "results"} replaced with a stub`] : []),
		...(cleaning.staleArguments ? [`arguments of ${cleaning.staleArguments} earlier ${cleaning.staleArguments === 1 ? "edit or subagent task" : "edits and subagent tasks"} shortened`] : []),
		...(cleaning.summary ? [`${summarizedText(cleaning.summarizedMessages, part.trimmedTurn)} summarized`] : []),
	].join(" · ");
	return (
		<CompactionDetails label="Context cleaned" part={part} fallback={cleaning.summary ? part.fallbackReason : undefined}>
			<div class="compaction-text">
				{`${removed || "older context shortened"} · budget ${formatTokens(cleaning.budgetTokens)}`}
				{cleaning.summary ? <span class="compaction-method">{` (${compactionMethod(part)})`}</span> : null}
			</div>
			<div class="compaction-note">The full history stays in this chat; the model starts a new session from the cleaned one.</div>
			{cleaning.summary ? <CompactionSummary part={part} /> : null}
		</CompactionDetails>
	);
}

interface CompactionDetailsProps {
	label: string;
	part: CompactionPart;
	/** Why the preferred summary writer was not used; it also marks the closed line. */
	fallback: string | undefined;
	children: ComponentChildren;
}

/** One quiet line with the token change; what was removed and the summary open on demand. */
function CompactionDetails({ label, part, fallback, children }: CompactionDetailsProps) {
	return (
		<details class="compaction-card">
			<summary class="compaction-line">
				<Chevron />
				<span class="compaction-label">{label}</span>
				<span class="compaction-tokens">{`${formatTokens(part.tokensBefore)} → ${formatTokens(part.tokensAfter)} tokens`}</span>
				{fallback ? <span class="compaction-warning" role="img" aria-label="A fallback was used" title={`Fallback: ${fallback}`}><Icon name="warning" size={13} /></span> : null}
			</summary>
			<div class="compaction-body">
				{children}
				{fallback ? <div class="compaction-fallback">{`Fallback: ${fallback}`}</div> : null}
			</div>
		</details>
	);
}

function CompactionSummary({ part }: { part: CompactionPart }) {
	return (
		<details class="compaction-summary">
			<summary><Chevron />Summary</summary>
			<Markdown text={part.summary} />
			{part.workState ? (
				<div class="compaction-requests">
					<div class="compaction-requests-title">Facts collected by code</div>
					<pre class="compaction-work-state">{part.workState}</pre>
				</div>
			) : null}
			{part.requests?.length ? (
				<div class="compaction-requests">
					<div class="compaction-requests-title">Your requests, kept verbatim</div>
					{part.requests.map((request, index) => <div class="compaction-request" key={index}>{request}</div>)}
				</div>
			) : null}
		</details>
	);
}

function CompactionCard({ part }: { part: CompactionPart }) {
	if (part.cleaning) {
		return <CleaningCard part={part} cleaning={part.cleaning} />;
	}
	return (
		<CompactionDetails label="Context compacted" part={part} fallback={part.fallbackReason}>
			<div class="compaction-text">
				{`${summarizedText(part.summarizedMessages, part.trimmedTurn)} summarized`}
				<span class="compaction-method">{` (${compactionMethod(part)})`}</span>
			</div>
			<CompactionSummary part={part} />
		</CompactionDetails>
	);
}

interface LimitCardProps {
	level: "info" | "warning" | "error";
	text: string;
	limit: ChatLimitInfo;
	messageId: string;
	sessionId: string | undefined;
	/** Present while the chat will continue this answer after the reset, or the user switched that off. */
	autoContinue: ChatSessionMeta["autoContinue"];
	/** The same model on the provider's other subscriptions with room: one "Continue on …" button each. */
	alternatives: OtherSubscriptionModel[];
}

/** Matches the host: auto-continue gives up after this many continuations that hit the limit again. */
const AUTO_CONTINUE_MAX_ATTEMPTS = 3;

function LimitCard({ level, text, limit, messageId, sessionId, autoContinue, alternatives }: LimitCardProps) {
	const heading = limit.kind === "balance"
		? `${limit.provider} balance is empty`
		: `${limit.provider} usage limit reached`;
	const toggle = (event: Event) => {
		if (sessionId) {
			postMessage({ type: "setAutoContinue", sessionId, messageId, enabled: (event.currentTarget as HTMLInputElement).checked });
		}
	};
	return (
		<div class={`limit-card notice-${level}`}>
			<div class="limit-heading">{heading}</div>
			<div class="limit-text">{text}</div>
			{limit.resetAt !== undefined ? (
				<div class="limit-reset">{`Resets at ${formatReset(limit.resetAt, Date.now())}`}</div>
			) : null}
			{autoContinue && sessionId ? (
				<>
					{!autoContinue.enabled && autoContinue.attempts >= AUTO_CONTINUE_MAX_ATTEMPTS ? (
						<div class="limit-auto-time">{`Auto-continue stopped after ${AUTO_CONTINUE_MAX_ATTEMPTS} tries.`}</div>
					) : null}
					<label class="limit-auto">
						<input type="checkbox" checked={autoContinue.enabled} onChange={toggle} />
						Continue automatically after the reset
					</label>
					{autoContinue.enabled ? (
						<div class="limit-auto-time">{`Continues at ${formatReset(autoContinue.at, Date.now())}`}</div>
					) : null}
				</>
			) : null}
			{alternatives.map(alternative => (
				<button
					type="button"
					class="limit-model-button limit-continue-button"
					key={alternative.modelId}
					title="Switches this chat to the same model of that subscription and continues the answer, like Retry"
					onClick={() => postMessage({ type: "continueOnModel", messageId, modelId: alternative.modelId })}
				>
					{`Continue on ${alternative.provider}`}
				</button>
			))}
			<button
				type="button"
				class="limit-model-button"
				onClick={() => window.dispatchEvent(new CustomEvent(OPEN_MODEL_PICKER_EVENT))}
			>
				Choose another model
			</button>
		</div>
	);
}

interface ToolCallProps {
	callId: string;
	name: string;
	input: unknown;
	result: ToolResultPart | undefined;
	running: boolean;
	messageId: string;
	store: ChatStore;
}

interface ToolResultProps {
	part: ToolResultPart;
	messageId: string;
	store: ChatStore;
}

interface ToolRowProps {
	state: ToolRowState;
	running: boolean;
	title: ComponentChildren;
	detail?: string;
	summary: string;
	/** Stays in view under a closed row too. */
	live?: ComponentChildren;
	children: ComponentChildren;
}

function ToolRow({ state, running, title, detail, summary, live, children }: ToolRowProps) {
	const [open, setOpen] = useState(false);
	return (
		<div class={`tool-row tool-row-${state}`}>
			<button
				type="button"
				class="tool-row-toggle"
				aria-expanded={open}
				title={summary}
				onClick={() => setOpen(value => !value)}
			>
				<span class="tool-row-glyph" aria-hidden="true">{toolGlyph(state, running)}</span>
				<span class="tool-row-title">{title}</span>
				{detail ? <span class="tool-row-detail">{detail}</span> : null}
				<Chevron open={open} class="tool-row-chevron" />
			</button>
			{open ? <div class="tool-row-body">{children}</div> : null}
			{live ? <div class="tool-row-body">{live}</div> : null}
		</div>
	);
}

function toolGlyph(state: ToolRowState, running: boolean): ComponentChildren {
	if (state === "ok") {
		return <Icon name="check" size={12} />;
	}
	if (state === "error") {
		return <Icon name="cross" size={12} />;
	}
	return running ? <span class="tool-spinner" /> : <Icon name="minus" size={12} />;
}

/** Asks for the whole text once its row is open; true while only the preview is there. */
function useFullResult(part: ToolResultPart | undefined, messageId: string, store: ChatStore): boolean {
	const callId = part?.callId;
	const preview = part?.preview === true;
	useEffect(() => {
		if (preview && callId !== undefined) {
			store.loadToolResult(messageId, callId);
		}
	}, [preview, callId, messageId, store]);
	return preview;
}

function ToolCallBody({ name, input, result, live, messageId, store }: Omit<ToolCallProps, "running" | "callId"> & { live: ChatLiveCommand | undefined }) {
	const loading = useFullResult(result, messageId, store);
	return (
		<>
			<ToolDetails name={name} input={input} output={result?.text} isError={result?.isError} live={live} />
			{result ? <ToolResultImages part={result} messageId={messageId} /> : null}
			{loading ? <div class="part-loading">Loading full output…</div> : null}
		</>
	);
}

function ToolCallCard({ callId, name, input, result, running, messageId, store }: ToolCallProps) {
	const described = describeToolCall(name, input);
	const live = useLiveCommand(store.liveCommands, callId);
	const working = live !== undefined && !live.ended;
	const state: ToolRowState = result && !working ? (result.isError ? "error" : "ok") : "pending";
	const command = name === "run_in_terminal" ? toolCommand(input) : undefined;
	const text = command === undefined ? undefined : result?.text;
	const terminal = useMemo(() => text === undefined ? undefined : parseTerminalResult(text), [text]);
	const detail = state === "error" ? firstTextLine(result?.text ?? "")
		: terminal && !working ? terminalRowDetail(terminal, live?.ended) : described.detail;
	const title = command === undefined
		? described.title
		: <span>{working ? "Running" : "Ran"} <span class="tool-row-command">{command}</span></span>;
	return (
		<ToolRow
			state={state}
			running={running || working}
			title={title}
			detail={detail || undefined}
			summary={summarizeInput(input)}
			live={working ? <LiveCommand command={live} /> : undefined}
		>
			<ToolCallBody name={name} input={input} result={result} live={live} messageId={messageId} store={store} />
		</ToolRow>
	);
}

function ToolResultCard({ part, messageId, store }: ToolResultProps) {
	const first = firstTextLine(part.text);
	return (
		<ToolRow
			state={part.isError ? "error" : "ok"}
			running={false}
			title="Tool output"
			detail={part.isError ? first : undefined}
			summary={first || "Tool output"}
		>
			<ToolResultDetails part={part} messageId={messageId} store={store} openByDefault />
		</ToolRow>
	);
}

function ToolResultImages({ part, messageId }: { part: ToolResultPart; messageId: string }) {
	return (
		<>
			{part.images?.map((image, index) => (
				<ChatImage
					key={`${index}-${image.name ?? image.mimeType}`}
					source={{ kind: "tool", messageId, callId: part.callId, index }}
					label={image.name ?? "Image from the tool"}
					title={`${image.name ?? image.mimeType} · ${formatBytes(image.byteLength)}`}
				/>
			))}
		</>
	);
}

function toolResultLabel(part: ToolResultPart, markdown: boolean): string {
	const label = part.isError ? "Error output" : markdown ? "Report" : "Output";
	if (!part.preview) {
		return label;
	}
	const shown = part.text.length.toLocaleString("en-US");
	return part.fullLength === undefined
		? `${label} (preview, ${shown} characters)`
		: `${label} (preview, ${shown} of ${part.fullLength.toLocaleString("en-US")} characters)`;
}

function ToolResultDetails({ part, messageId, store, report, openByDefault }: ToolResultProps & { report?: boolean; openByDefault?: boolean }) {
	const markdown = report === true && !part.isError;
	const [open, setOpen] = useState(markdown || openByDefault === true);
	const [loading, setLoading] = useState(() => part.preview === true && store.toolResultPending(part.callId));
	useEffect(() => {
		if (!open || !part.preview) {
			setLoading(false);
			return;
		}
		store.loadToolResult(messageId, part.callId);
		setLoading(true);
	}, [open, part.preview, messageId, part.callId, store]);
	return (
		<details
			class={`tool-result${part.isError ? " tool-result-error" : ""}`}
			open={open}
			onToggle={event => setOpen((event.currentTarget as HTMLDetailsElement).open)}
		>
			<summary><Chevron />{toolResultLabel(part, markdown)}</summary>
			{markdown ? <div class="tool-report"><Markdown text={part.text} /></div> : <pre class="tool-output">{part.text}</pre>}
			{open ? <ToolResultImages part={part} messageId={messageId} /> : null}
			{loading && part.preview ? <div class="part-loading">Loading full output…</div> : null}
		</details>
	);
}

interface SubagentInput {
	description: string;
	model: string;
	prompt: string;
}

function readSubagentInput(input: unknown): SubagentInput {
	const record = typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
	return {
		description: typeof record.description === "string" ? record.description : "",
		model: typeof record.model === "string" ? record.model : "",
		prompt: typeof record.prompt === "string" ? record.prompt : "",
	};
}

function formatDuration(ms: number): string {
	if (ms < 1_000) {
		return `${Math.max(0, Math.round(ms))} ms`;
	}
	const totalSeconds = Math.round(ms / 1_000);
	if (totalSeconds < 60) {
		return `${totalSeconds} s`;
	}
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return seconds > 0 ? `${minutes} min ${seconds} s` : `${minutes} min`;
}

/** Repaints the running duration once a second while the card is active. */
function useNow(active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) {
			return undefined;
		}
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1_000);
		return () => window.clearInterval(timer);
	}, [active]);
	return now;
}

function parseJsonObject(text: string): unknown {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null ? value : undefined;
	} catch {
		return undefined;
	}
}

function stepToolText(step: Extract<ChatSubagentStep, { kind: "tool" }>): string {
	const input = parseJsonObject(step.input ?? step.summary);
	if (input !== undefined) {
		const described = describeToolCall(step.name, input);
		return described.detail ? `${described.title} · ${described.detail}` : described.title;
	}
	return `${step.name}: ${step.summary}`;
}

function subagentFailureText(run: ChatSubagentRun, result: ToolResultPart | undefined): string {
	if (result?.isError) {
		return firstTextLine(result.text);
	}
	for (let index = run.steps.length - 1; index >= 0; index -= 1) {
		const step = run.steps[index];
		if (step.kind === "notice") {
			return firstTextLine(step.text);
		}
	}
	return result ? firstTextLine(result.text) : "";
}

/** The always-visible second line: what the subagent is doing or how it ended. */
function subagentProgress(run: ChatSubagentRun | undefined, result: ToolResultPart | undefined): string {
	if (!run) {
		return result?.isError ? firstTextLine(result.text) || "Failed" : "Starting…";
	}
	if (run.status === "running") {
		const step = run.steps[run.steps.length - 1];
		if (!step) {
			return "Starting…";
		}
		return step.kind === "tool" ? stepToolText(step) : firstTextLine(step.text) || "Working…";
	}
	if (run.status === "done") {
		return markdownFirstLine(result?.text) || "Done";
	}
	if (run.status === "failed") {
		return subagentFailureText(run, result) || "Failed";
	}
	return "Stopped";
}

function SubagentToolStep({ step }: { step: Extract<ChatSubagentStep, { kind: "tool" }> }) {
	const [open, setOpen] = useState(false);
	const input = parseJsonObject(step.input ?? step.summary);
	const described = input === undefined ? undefined : describeToolCall(step.name, input);
	const title = described?.title ?? step.name;
	const detail = described ? described.detail ?? "" : step.summary;
	const expandable = step.input !== undefined || step.output !== undefined;
	return (
		<div class={`subagent-step subagent-step-tool${step.isError ? " tool-error" : ""}${expandable ? " subagent-step-expandable" : ""}`} title={step.summary}>
			{expandable ? (
				<button type="button" class="subagent-step-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
					<span class="subagent-step-name">{title}</span>
					<span class="subagent-step-summary">{detail}</span>
					<Chevron open={open} class="subagent-step-chevron" />
				</button>
			) : (
				<>
					<span class="subagent-step-name">{title}</span>
					<span class="subagent-step-summary">{detail}</span>
				</>
			)}
			{expandable && open ? (
				<div class="subagent-step-body">
					<ToolDetails name={step.name} input={input ?? step.input ?? step.summary} output={step.output} isError={step.isError} />
					{step.output !== undefined ? (
						<>
							{step.outputChars !== undefined && step.outputChars > step.output.length ? (
								<div class="subagent-step-note">
									First {step.output.length.toLocaleString("en-US")} of {step.outputChars.toLocaleString("en-US")} characters.
								</div>
							) : null}
						</>
					) : null}
				</div>
			) : null}
		</div>
	);
}

function SubagentStepView({ step }: { step: ChatSubagentStep }) {
	switch (step.kind) {
		case "tool":
			return <SubagentToolStep step={step} />;
		case "text":
			return (
				<div class="subagent-step subagent-step-text">
					<Markdown text={step.text} />
				</div>
			);
		case "notice":
			return <div class={`subagent-step subagent-step-notice notice-${step.level}`}>{step.text}</div>;
	}
}

function subagentStatus(run: ChatSubagentRun | undefined, result: ToolResultPart | undefined): SubagentStatus {
	if (run) {
		return run.status;
	}
	if (result) {
		return result.isError ? "failed" : "done";
	}
	return "pending";
}

function subagentGlyph(status: SubagentStatus): ComponentChildren {
	switch (status) {
		case "running": return <span class="tool-spinner" />;
		case "done": return <Icon name="check" size={12} />;
		case "failed": return <Icon name="cross" size={12} />;
		case "stopped": return <Icon name="stop" size={12} filled />;
		default: return <Icon name="minus" size={12} />;
	}
}

interface SubagentCardProps {
	input: unknown;
	result: ToolResultPart | undefined;
	/** The finished run, from the message's "subagent" part. */
	part: ChatSubagentRun | undefined;
	liveRun: ChatSubagentRun | undefined;
	running: boolean;
	messageId: string;
	store: ChatStore;
}

function SubagentCard({ input, result, part, liveRun, running, messageId, store }: SubagentCardProps) {
	const [open, setOpen] = useState(false);
	const parsed = readSubagentInput(input);
	const run = part ?? liveRun;
	const status = subagentStatus(run, result);
	const now = useNow(status === "running");
	const description = run?.description || parsed.description;
	const model = run?.modelName || parsed.model;
	const elapsed = run ? run.durationMs ?? Math.max(0, now - run.startedAt) : 0;
	const totalSteps = run ? run.totalSteps ?? run.steps.length : 0;
	const steps = run
		? `${totalSteps} ${totalSteps === 1 ? "step" : "steps"}${totalSteps > run.steps.length ? ` (last ${run.steps.length} shown)` : ""}`
		: "0 steps";
	const meta = run ? `${steps} · ${formatDuration(elapsed)}` : running ? "Starting…" : "No run yet";
	const progress = subagentProgress(run, result);
	return (
		<div class={`subagent-card subagent-${status}`}>
			<div class="subagent-head">
				<button type="button" class="subagent-toggle" aria-expanded={open} onClick={() => setOpen(value => !value)}>
					<span class="subagent-glyph" aria-hidden="true">{subagentGlyph(status)}</span>
					<span class="subagent-label">Subagent</span>
					{run?.subagentId ? <span class="subagent-model" title="Open subagent: send it follow-ups with this id">{run.subagentId}</span> : null}
					{model ? <span class="subagent-model">{model}</span> : null}
					{description ? <span class="subagent-desc" title={description}>{description}</span> : null}
					<span class="subagent-meta">{meta}</span>
					<Chevron open={open} class="subagent-chevron" />
				</button>
				{status === "running" && run && !run.remote ? (
					<button
						type="button"
						class="subagent-stop"
						title="Stop this subagent; the main agent keeps working"
						aria-label={`Stop this subagent; the main agent keeps working: ${description || "Subagent"}`}
						onClick={() => {
							if (store.session) {
								postMessage({ type: "stopSubagent", sessionId: store.session.id, callId: run.callId });
							}
						}}
					>Stop</button>
				) : null}
			</div>
			<div class="subagent-sub" title={progress}>{progress}</div>
			{open ? (
				<div class="subagent-body">
					{parsed.prompt ? (
						<div class="subagent-section">
							<div class="subagent-section-title">Prompt</div>
							<div class="subagent-prompt"><Markdown text={parsed.prompt} /></div>
						</div>
					) : null}
					<div class="subagent-section">
						<div class="subagent-section-title">Steps</div>
						{run && run.steps.length > 0 ? (
							<div class="subagent-step-list">
								{run.steps.map((step, index) => <SubagentStepView key={index} step={step} />)}
							</div>
						) : <div class="subagent-empty">No steps yet</div>}
					</div>
					<div class="subagent-section">
						<div class="subagent-section-title">Report</div>
						{result
							? <ToolResultDetails part={result} messageId={messageId} store={store} report />
							: <div class="subagent-empty">No report yet</div>}
					</div>
				</div>
			) : null}
		</div>
	);
}

