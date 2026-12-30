import type { ComponentChildren, TargetedDragEvent } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
	type ChatApprovalKind,
	type ChatAttachment,
	type ChatContextSettings,
	type ChatFileMatch,
	type ChatModelGroup,
	type ChatPastedFile,
	type ChatProviderQuota,
	type ChatRunState,
	type ChatSignInOffer,
	type ChatToolGroup,
	type ChatUnavailableFavorite,
} from "../shared/protocol";
import { AttachmentChip } from "./attachment-chip";
import { useComposerMenu } from "./composer-menu";
import type { SlashCommand, SlashCommandName } from "./composer-tokens";
import { ContextIndicator } from "./context-popup";
import { formatQuotaExhausted, parseUriList, type CacheHitLabel } from "./format";
import { Icon } from "./icons";
import { ModelPicker } from "./model-picker";
import { touchScreen } from "./popup";
import { readPastedFiles } from "./pasted-files";
import { QuotaIndicator } from "./quota-indicator";
import { ThinkingPicker } from "./thinking-picker";
import { ToolPicker } from "./tool-picker";

interface ComposerProps {
	run: ChatRunState;
	models: ChatModelGroup[];
	tools: ChatToolGroup[];
	/** Kinds of actions that run without an approval card; the Tools list shows and revokes them. */
	alwaysAllowed?: ChatApprovalKind[];
	selectedModelId: string | undefined;
	selectedThinking: string | undefined;
	quota: ChatProviderQuota[];
	context: string | undefined;
	contextTitle?: string;
	/** Share of the model window the last request took, for the ring beside the numbers. */
	contextFraction?: number;
	/** The sliders the context indicator opens; without them it is plain text. */
	contextSettings?: ChatContextSettings;
	cache?: CacheHitLabel;
	attachments: ChatAttachment[];
	/** Text the textarea starts with; later changes come from typing. */
	initialText?: string;
	/** Accessible name for the message textarea. */
	ariaLabel?: string;
	/** Focus the textarea on mount and put the caret at the end. */
	autoFocus?: boolean;
	/** Text the composer takes over when seq changes, e.g. what Stop took back from the queue. */
	draft?: { text: string; seq: number };
	/** Called with the text after every change, e.g. to keep it as the chat's draft. */
	onTextChange?: (text: string) => void;
	/** When given, Escape cancels, a Cancel button appears and Stop is never shown. */
	onCancel?: () => void;
	onEditLast?: () => void;
	/** Rendered below the input row, e.g. the edit hint. */
	footer?: ComponentChildren;
	placeholder?: string;
	/** Extra class on the root, e.g. "composer-edit". */
	class?: string;
	onSend: (text: string) => void;
	onStop: () => void;
	onSelectModel: (modelId: string) => void;
	/** Starred models; the picker opens on them. */
	favoriteModels?: string[];
	/** Starred models no provider lists right now. */
	unavailableFavorites?: ChatUnavailableFavorite[];
	onSetFavoriteModel?: (modelId: string, favorite: boolean) => void;
	onSelectThinking: (value: string) => void;
	onRefreshQuota: () => void;
	/** Absent on a phone or browser: the window takes tool choices only from its own view, so no Tools button shows. */
	onSetToolsEnabled?: (names: string[], enabled: boolean) => void;
	onPickAttachments: () => void;
	onAddAttachments: (uris: string[]) => void;
	/** What `/` at the start of the message offers; absent in the editor of a sent message. */
	commands?: SlashCommand[];
	onCommand?: (name: SlashCommandName) => void;
	/** Finds files for an `@` word; the answer arrives in fileMatches with the same seq. */
	onSearchFiles?: (query: string, seq: number) => void;
	fileMatches?: { seq: number; files: ChatFileMatch[] };
	/** Screenshots and files pasted or dropped from outside VS Code. */
	onPasteFiles?: (files: ChatPastedFile[]) => void;
	signIn?: ChatSignInOffer[];
	onSignIn?: (provider: string) => void;
	onOpenAttachment: (attachment: ChatAttachment) => void;
	onRemoveAttachment: (id: string) => void;
}

const STOP_GUARD_MS = 500;

function carriesAttachments(transfer: DataTransfer | null): boolean {
	if (!transfer) {
		return false;
	}
	const types = Array.from(transfer.types);
	return types.includes("application/vnd.code.uri-list") || types.includes("text/uri-list") || types.includes("Files");
}

/** file: and untitled: entries of a uri list; a copied web link stays text. */
function fileUris(transfer: DataTransfer): string[] {
	const payload = transfer.getData("application/vnd.code.uri-list") || transfer.getData("text/uri-list");
	return parseUriList(payload).filter(uri => /^(file|untitled):/i.test(uri));
}

export function Composer({
	run,
	models,
	tools,
	alwaysAllowed,
	selectedModelId,
	selectedThinking,
	quota,
	cache,
	context,
	contextTitle,
	contextFraction,
	contextSettings,
	attachments,
	initialText,
	ariaLabel,
	autoFocus,
	draft,
	onTextChange,
	onCancel,
	onEditLast,
	footer,
	placeholder,
	class: extraClass,
	onSend,
	onStop,
	onSelectModel,
	favoriteModels,
	unavailableFavorites,
	onSetFavoriteModel,
	onSelectThinking,
	onRefreshQuota,
	onSetToolsEnabled,
	onPickAttachments,
	onAddAttachments,
	commands,
	onCommand,
	onSearchFiles,
	fileMatches,
	onPasteFiles,
	signIn,
	onSignIn,
	onOpenAttachment,
	onRemoveAttachment,
}: ComposerProps) {
	const [text, setText] = useState(initialText ?? "");
	const [dragOver, setDragOver] = useState(false);
	const [pasteNote, setPasteNote] = useState<string | undefined>(undefined);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const focusDraft = useRef(false);
	const sentAt = useRef(0);
	const nextCaret = useRef<number | undefined>(undefined);
	const draftSeq = draft?.seq;
	// A draft that arrived before this composer mounted was already taken over by another one.
	const appliedDraftSeq = useRef(draftSeq);

	useEffect(() => {
		if (!autoFocus) {
			return;
		}
		const textarea = textareaRef.current;
		if (!textarea) {
			return;
		}
		textarea.focus();
		textarea.setSelectionRange(textarea.value.length, textarea.value.length);
	}, [autoFocus]);

	useEffect(() => {
		if (draftSeq === undefined || draftSeq === appliedDraftSeq.current) {
			return;
		}
		appliedDraftSeq.current = draftSeq;
		const next = [draft?.text ?? "", text].filter(part => part.trim()).join("\n\n");
		if (next === text) {
			const textarea = textareaRef.current;
			if (textarea) {
				textarea.focus();
				textarea.setSelectionRange(textarea.value.length, textarea.value.length);
			}
			return;
		}
		focusDraft.current = true;
		setText(next);
	}, [draftSeq]);

	useEffect(() => {
		if (!focusDraft.current) {
			return;
		}
		focusDraft.current = false;
		const textarea = textareaRef.current;
		if (!textarea) {
			return;
		}
		textarea.focus();
		textarea.setSelectionRange(textarea.value.length, textarea.value.length);
	}, [text]);

	useEffect(() => {
		onTextChange?.(text);
	}, [text]);

	useEffect(() => {
		if (!pasteNote) {
			return;
		}
		const timer = setTimeout(() => setPasteNote(undefined), 6_000);
		return () => clearTimeout(timer);
	}, [pasteNote]);

	const attachFiles = (files: File[]) => {
		if (!onPasteFiles) {
			return;
		}
		void readPastedFiles(files).then(({ read, skipped }) => {
			if (read.length > 0) {
				onPasteFiles(read);
			}
			if (skipped.length > 0) {
				setPasteNote(`Not attached: ${skipped.join(", ")} (empty, a folder or over 20 MB).`);
			}
		});
	};

	const onPaste = (event: ClipboardEvent) => {
		const transfer = event.clipboardData;
		if (!transfer) {
			return;
		}
		const uris = fileUris(transfer);
		if (uris.length > 0) {
			event.preventDefault();
			onAddAttachments(uris);
			return;
		}
		const files = Array.from(transfer.files);
		// Text that comes with a picture of itself (a spreadsheet range, a web page) pastes as text.
		if (files.length === 0 || !onPasteFiles || transfer.getData("text/plain")) {
			return;
		}
		event.preventDefault();
		attachFiles(files);
	};

	useEffect(() => {
		const textarea = textareaRef.current;
		if (!textarea) {
			return;
		}
		textarea.style.height = "auto";
		const limit = Math.max(80, Math.round(document.documentElement.clientHeight * 0.4));
		// border-box height also covers the borders, which scrollHeight leaves out.
		textarea.style.height = `${Math.min(textarea.scrollHeight + textarea.offsetHeight - textarea.clientHeight, limit)}px`;
	}, [text]);

	const runCommand = (command: SlashCommand) => {
		// Saved at once: /new leaves this chat, and its draft must not be the command.
		setText("");
		onTextChange?.("");
		onCommand?.(command.name);
	};
	const menu = useComposerMenu({
		text,
		textarea: textareaRef,
		commands,
		onCommand: runCommand,
		onSearchFiles,
		fileMatches,
		onReplace: (next, caret) => {
			nextCaret.current = caret;
			setText(next);
		},
		onAttach: onAddAttachments,
	});
	useLayoutEffect(() => {
		if (nextCaret.current !== undefined) {
			textareaRef.current?.setSelectionRange(nextCaret.current, nextCaret.current);
			nextCaret.current = undefined;
		}
	}, [text]);

	const canSend = text.trim().length > 0 && (!run.running || !onCancel);
	const selectedGroup = models.find(group => group.models.some(model => model.id === selectedModelId));
	const selectedModel = selectedGroup?.models.find(model => model.id === selectedModelId);
	const selectedQuota = selectedGroup === undefined ? undefined : quota.find(entry => entry.provider === selectedGroup.provider);
	const quotaWarning = onCancel === undefined && selectedQuota ? formatQuotaExhausted(selectedQuota, Date.now()) : undefined;
	const compactCommand = commands?.find(command => command.name === "compact");
	const submit = () => {
		if (!canSend) {
			return;
		}
		// A command typed in full runs from the Send button too, and never reaches the model as text.
		const command = commands?.find(item => `/${item.name}` === text.trim().toLowerCase());
		if (command) {
			if (!command.unavailable) {
				runCommand(command);
			}
			return;
		}
		onSend(text);
		setText("");
		sentAt.current = Date.now();
		// Send gives its place to Stop, so the focus goes on in the text; on a phone that would raise the keyboard.
		if (!touchScreen()) {
			textareaRef.current?.focus();
		}
	};
	const canStop = run.running && !run.stopping && !onCancel;
	// While the agent works, an empty composer offers Stop; typed text brings Send back and Stop steps aside.
	const stopOnly = canStop && !canSend;
	const stop = () => {
		// The second click of a double click on Send lands on the Stop that took its place.
		if (Date.now() - sentAt.current > STOP_GUARD_MS) {
			onStop();
		}
	};
	const sendButton = (
		<button
			type="button"
			class="send-button"
			aria-label="Send"
			title={run.running ? "Send (Enter); the agent reads it after the current tool call" : "Send (Enter)"}
			disabled={!canSend}
			onClick={submit}
		>
			<Icon name="arrow-up" />
		</button>
	);

	const onKeyDown = (event: KeyboardEvent) => {
		if (menu.onKeyDown(event)) {
			return;
		}
		if (event.key === "Escape" && onCancel) {
			event.preventDefault();
			onCancel();
			return;
		}
		if (event.key === "ArrowUp" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !text.trim() && attachments.length === 0 && !run.running && !onCancel) {
			event.preventDefault();
			onEditLast?.();
			return;
		}
		if (event.key !== "Enter" || event.shiftKey || event.isComposing) {
			return;
		}
		// An on-screen keyboard has no Shift+Enter: there Enter starts a new line and the button sends.
		if (touchScreen() && !event.ctrlKey && !event.metaKey) {
			return;
		}
		if (run.running && onCancel) {
			return;
		}
		event.preventDefault();
		submit();
	};

	const onDragEnter = (event: TargetedDragEvent<HTMLDivElement>) => {
		if (!carriesAttachments(event.dataTransfer)) {
			return;
		}
		event.preventDefault();
		setDragOver(true);
	};

	const onDragOver = (event: TargetedDragEvent<HTMLDivElement>) => {
		if (!carriesAttachments(event.dataTransfer)) {
			return;
		}
		event.preventDefault();
		if (event.dataTransfer) {
			event.dataTransfer.dropEffect = "copy";
		}
		setDragOver(true);
	};

	const onDragLeave = (event: TargetedDragEvent<HTMLDivElement>) => {
		if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
			setDragOver(false);
		}
	};

	const onDrop = (event: TargetedDragEvent<HTMLDivElement>) => {
		event.preventDefault();
		setDragOver(false);
		const transfer = event.dataTransfer;
		if (!transfer) {
			return;
		}
		const uris = fileUris(transfer);
		if (uris.length > 0) {
			onAddAttachments(uris);
			return;
		}
		// Files dragged from the system file manager carry no VS Code uri list.
		const files = Array.from(transfer.files);
		if (files.length > 0) {
			attachFiles(files);
		}
	};

	return (
		<div
			class={`composer${extraClass ? ` ${extraClass}` : ""}${dragOver ? " composer-dragover" : ""}`}
			onDragEnter={onDragEnter}
			onDragOver={onDragOver}
			onDragLeave={onDragLeave}
			onDrop={onDrop}
		>
			{quotaWarning ? <div class="quota-warning-line" role="status">{quotaWarning} Pick another model or wait.</div> : null}
			{pasteNote ? <div class="quota-warning-line" role="status">{pasteNote}</div> : null}
			<div class="composer-box">
				{menu.element}
				{attachments.length > 0 ? (
					<div class="attachment-chips">
						{attachments.map(attachment => (
							<AttachmentChip key={attachment.id} attachment={attachment} onOpen={onOpenAttachment} onRemove={onRemoveAttachment} />
						))}
					</div>
				) : null}
				<textarea
					ref={textareaRef}
					class="composer-input"
					aria-label={ariaLabel ?? "Message"}
					rows={1}
					placeholder={placeholder ?? (run.running && !onCancel ? "Add a message for the running agent…" : "Ask anything…")}
					value={text}
					enterkeyhint={touchScreen() ? "enter" : "send"}
					{...menu.inputProps}
					onInput={event => {
						setText(event.currentTarget.value);
						menu.readCaret();
					}}
					onKeyDown={onKeyDown}
					onPaste={onPaste}
				/>
				<div class="composer-row">
					<div class="composer-tools">
						<button
							type="button"
							class="attach-button"
							aria-label="Add context"
							title="Attach files or the editor selection; Shift+drag files here to attach them"
							onClick={onPickAttachments}
						>
							<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
								<path d="M8 3v10M3 8h10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
							</svg>
						</button>
						<ModelPicker
							models={models}
							selectedModelId={selectedModelId}
							quota={quota}
							onRefreshQuota={onRefreshQuota}
							onSelectModel={onSelectModel}
							favorites={favoriteModels}
							unavailableFavorites={unavailableFavorites}
							onSetFavorite={onSetFavoriteModel}
							signIn={signIn}
							onSignIn={onSignIn}
						/>
						{selectedModel?.thinking
							? <ThinkingPicker thinking={selectedModel.thinking} selected={selectedThinking} onSelect={onSelectThinking} />
							: null}
						{onSetToolsEnabled ? <ToolPicker tools={tools} alwaysAllowed={alwaysAllowed ?? []} onSetToolsEnabled={onSetToolsEnabled} /> : null}
					</div>
					{/* Status and buttons wrap together: on a second line the status starts left and the buttons stay right. */}
					<div class="composer-actions">
						<div class="composer-status">
							<QuotaIndicator quota={quota} provider={selectedGroup?.provider} onRefresh={onRefreshQuota} signIn={signIn} onSignIn={onSignIn} />
							{/* The cache matters only when it misses; otherwise its number is in the context popup. */}
							{cache?.level === "low" ? (
								<span class="cache-indicator cache-low" role="img" aria-label={cache.title} title={cache.title}><Icon name="bolt" size={13} /><span class="composer-wide">{cache.text}</span></span>
							) : null}
							<ContextIndicator context={context} cache={cache} fraction={contextFraction} title={contextTitle} settings={contextSettings} models={models}
								windowTokens={selectedModel && selectedModel.maxInputTokens > 0 ? selectedModel.maxInputTokens + (selectedModel.maxOutputTokens ?? 0) : undefined}
								compact={compactCommand}
								onCompact={() => onCommand?.("compact")}
							/>
						</div>
						<div class="composer-buttons">
							{canStop ? (
								<button type="button" class={`send-button send-button-stop${stopOnly ? "" : " send-button-small"}`} aria-label="Stop" title="Stop" onClick={stop}>
									<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
										<rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" />
									</svg>
								</button>
							) : null}
							{onCancel ? <button type="button" class="composer-cancel" onClick={onCancel}>Cancel</button> : null}
							{stopOnly ? null : sendButton}
						</div>
					</div>
				</div>
			</div>
			{footer}
		</div>
	);
}
