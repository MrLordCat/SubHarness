import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { ChatFileMatch } from "../shared/protocol";
import { commandQuery, insertMention, mentionAt, type SlashCommand } from "./composer-tokens";
import { Icon } from "./icons";
import { popupPlacement } from "./popup";

interface ComposerMenuOptions {
	text: string;
	textarea: { current: HTMLTextAreaElement | null };
	/** Absent: `/` is ordinary text, as in the editor of a sent message. */
	commands?: SlashCommand[];
	onCommand: (command: SlashCommand) => void;
	/** Asks the host for files; absent where files cannot be chosen (Remote). */
	onSearchFiles?: (query: string, seq: number) => void;
	fileMatches?: { seq: number; files: ChatFileMatch[] };
	/** Replaces the text and puts the caret there. */
	onReplace: (text: string, caret: number) => void;
	onAttach: (uris: string[]) => void;
}

/** Shared by every composer: a late answer for one is never taken by another. */
let searchSeq = 0;

/** The list `/` and `@` open above the input. The text keeps the focus; its keys move through the list. */
export function useComposerMenu({ text, textarea, commands, onCommand, onSearchFiles, fileMatches, onReplace, onAttach }: ComposerMenuOptions) {
	const listId = useId();
	const [caret, setCaret] = useState(0);
	const [focused, setFocused] = useState(false);
	const [dismissed, setDismissed] = useState<string>();
	const [highlight, setHighlight] = useState(0);
	const [found, setFound] = useState<{ seq: number; files: ChatFileMatch[] }>({ seq: 0, files: [] });
	const wanted = useRef(0);
	const activeRef = useRef<HTMLDivElement>(null);

	const command = commands ? commandQuery(text, caret) : undefined;
	const mention = onSearchFiles && command === undefined ? mentionAt(text, caret) : undefined;
	const query = mention?.query;
	// One word of the text; Escape closes its list until the caret is in another.
	const token = command !== undefined ? "/" : mention ? `@${mention.start}` : undefined;

	useEffect(() => {
		if (token === undefined) {
			setDismissed(undefined);
		}
	}, [token]);
	useEffect(() => setHighlight(0), [token, command, query]);
	useEffect(() => {
		if (query === undefined) {
			setFound({ seq: 0, files: [] });
			return;
		}
		searchSeq += 1;
		wanted.current = searchSeq;
		onSearchFiles?.(query, searchSeq);
	}, [query]);
	useEffect(() => {
		if (fileMatches && query !== undefined && fileMatches.seq === wanted.current) {
			setFound(fileMatches);
		}
	}, [fileMatches]);

	const commandItems = command === undefined ? [] : (commands ?? []).filter(item => item.name.startsWith(command));
	const fileItems = mention ? found.files : [];
	const count = commandItems.length + fileItems.length;
	const open = focused && token !== undefined && token !== dismissed && count > 0;
	const active = Math.min(highlight, count - 1);

	useEffect(() => {
		if (open) {
			activeRef.current?.scrollIntoView({ block: "nearest" });
		}
	}, [open, active]);

	const choose = (index: number) => {
		const chosen = commandItems[index];
		if (chosen) {
			if (!chosen.unavailable) {
				onCommand(chosen);
			}
			return;
		}
		const file = fileItems[index];
		// While newer results are on their way the list still shows the old ones; Enter must not take one of those.
		if (!file || !mention || found.seq !== wanted.current) {
			return;
		}
		const next = insertMention(text, mention, file.path);
		onReplace(next.text, next.caret);
		setCaret(next.caret);
		onAttach([file.uri]);
	};

	/** True when the list used the key. */
	const onKeyDown = (event: KeyboardEvent): boolean => {
		if (!open || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
			return false;
		}
		switch (event.key) {
			case "ArrowDown": setHighlight((active + 1) % count); break;
			case "ArrowUp": setHighlight((active + count - 1) % count); break;
			case "Enter":
			case "Tab": choose(active); break;
			case "Escape": setDismissed(token); break;
			default: return false;
		}
		event.preventDefault();
		return true;
	};

	const readCaret = () => setCaret(textarea.current?.selectionStart ?? 0);
	const optionId = (index: number) => `${listId}-${index}`;
	const option = (index: number, extra: string) => ({
		id: optionId(index),
		role: "option" as const,
		"aria-selected": index === active,
		class: `picker-option composer-menu-option${index === active ? " picker-option-active" : ""}${extra}`,
		ref: index === active ? activeRef : undefined,
		onClick: () => choose(index),
	});
	return {
		onKeyDown,
		/** For the textarea. */
		inputProps: {
			onFocus: () => { setFocused(true); readCaret(); },
			onBlur: () => setFocused(false),
			onKeyUp: readCaret,
			onClick: readCaret,
			...(open ? { "aria-autocomplete": "list" as const, "aria-controls": listId, "aria-activedescendant": optionId(active) } : {}),
		},
		readCaret,
		element: open ? (
			<div
				class={`picker-popup composer-menu picker-popup-${popupPlacement(textarea.current)}`}
				// The text keeps the focus, on touch screens too.
				onMouseDown={event => event.preventDefault()}
			>
				<div id={listId} class="picker-list" role="listbox" aria-label={command !== undefined ? "Commands" : "Files"}>
					{commandItems.map((item, index) => (
						<div key={item.name} {...option(index, item.unavailable ? " picker-option-unavailable" : "")} aria-disabled={item.unavailable ? true : undefined}>
							<span class="composer-menu-name">/{item.name}</span>
							<span class="composer-menu-detail">{item.unavailable ?? item.description}</span>
						</div>
					))}
					{fileItems.map((file, index) => {
						const slash = file.path.lastIndexOf("/");
						return (
							<div key={file.uri} {...option(index, "")} title={file.path}>
								<Icon name="file" size={13} />
								<span class="composer-menu-name">{file.path.slice(slash + 1)}</span>
								<span class="composer-menu-detail composer-menu-path">{slash > 0 ? file.path.slice(0, slash) : ""}</span>
							</div>
						);
					})}
				</div>
			</div>
		) : null,
	};
}
