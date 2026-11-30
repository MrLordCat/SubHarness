import { useEffect, useRef, useState } from "preact/hooks";
import type { RefObject } from "preact";
import { copyLabel, useCopyFeedback, type ClipboardContent } from "./clipboard";
import { selectionContent } from "./selection-copy";

const TOOLBAR_HEIGHT = 26;
const TOOLBAR_WIDTH = 190;

/** Focus in a text field means its own selection; the browser copies that one. */
function editingText(): boolean {
	const active = document.activeElement;
	return active instanceof HTMLTextAreaElement
		|| active instanceof HTMLInputElement
		|| (active instanceof HTMLElement && active.isContentEditable);
}

/**
 * Copying text selected in the chat. Ctrl+C copies it as formatted HTML and plain text, so Slack, mail and documents
 * keep the formatting and editors get plain text; the toolbar over the selection also copies it as Markdown.
 * VS Code blocks the browser's own Ctrl+C in a webview, so the shortcut runs the copy command itself.
 */
export function SelectionCopy({ scrollerRef }: { scrollerRef: RefObject<HTMLDivElement | null> }) {
	const [position, setPosition] = useState<{ top: number; left: number } | undefined>(undefined);
	const toolbarRef = useRef<HTMLDivElement>(null);
	const feedback = useCopyFeedback();

	useEffect(() => {
		const content = () => {
			const scroller = scrollerRef.current;
			return scroller && !editingText() ? selectionContent(scroller) : undefined;
		};
		const onCopy = (event: ClipboardEvent) => {
			const selected = content();
			if (!selected || !event.clipboardData) {
				return;
			}
			event.preventDefault();
			event.clipboardData.setData("text/plain", selected.plain);
			event.clipboardData.setData("text/html", selected.html);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			const copyKey = !event.shiftKey && (event.code === "KeyC" || event.key.toLowerCase() === "c" || event.key === "Insert");
			if (!copyKey || !(event.ctrlKey || event.metaKey) || event.altKey || !content()) {
				return;
			}
			document.execCommand("copy");
		};
		document.addEventListener("copy", onCopy);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("copy", onCopy);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, []);

	useEffect(() => {
		let pressed = false;
		let frame = 0;
		const place = () => {
			frame = 0;
			const scroller = scrollerRef.current;
			const selection = window.getSelection();
			if (!scroller || !selection || selection.isCollapsed || selection.rangeCount === 0 || editingText()) {
				setPosition(undefined);
				return;
			}
			const range = selection.getRangeAt(selection.rangeCount - 1);
			if (!scroller.contains(range.commonAncestorContainer) || !selection.toString().trim()) {
				setPosition(undefined);
				return;
			}
			const rect = range.getBoundingClientRect();
			const box = (scroller.parentElement ?? scroller).getBoundingClientRect();
			const above = rect.top - box.top - TOOLBAR_HEIGHT - 6;
			const below = rect.bottom - box.top + 6;
			const top = above >= 0 ? above : Math.min(below, box.height - TOOLBAR_HEIGHT - 4);
			const left = Math.max(4, Math.min(rect.left - box.left, box.width - TOOLBAR_WIDTH - 4));
			setPosition({ top, left });
		};
		const schedule = () => {
			if (!frame) {
				frame = requestAnimationFrame(place);
			}
		};
		const onPointerDown = (event: PointerEvent) => {
			if (toolbarRef.current?.contains(event.target as Node)) {
				return;
			}
			pressed = true;
			setPosition(undefined);
		};
		const onPointerUp = () => {
			if (pressed) {
				pressed = false;
				schedule();
			}
		};
		// A selection made with the keyboard shows the toolbar too; one being dragged waits for the release.
		const onSelectionChange = () => {
			if (!pressed) {
				schedule();
			}
		};
		const scroller = scrollerRef.current;
		document.addEventListener("pointerdown", onPointerDown, true);
		document.addEventListener("pointerup", onPointerUp, true);
		document.addEventListener("selectionchange", onSelectionChange);
		scroller?.addEventListener("scroll", schedule, { passive: true });
		return () => {
			if (frame) {
				cancelAnimationFrame(frame);
			}
			document.removeEventListener("pointerdown", onPointerDown, true);
			document.removeEventListener("pointerup", onPointerUp, true);
			document.removeEventListener("selectionchange", onSelectionChange);
			scroller?.removeEventListener("scroll", schedule);
		};
	}, []);

	if (!position) {
		return null;
	}
	const copy = (key: string, pick: (selected: NonNullable<ReturnType<typeof selectionContent>>) => ClipboardContent) => {
		const scroller = scrollerRef.current;
		const selected = scroller ? selectionContent(scroller) : undefined;
		if (selected) {
			feedback.copy(pick(selected), key);
		}
	};
	return (
		<div
			ref={toolbarRef}
			class="selection-copy"
			role="toolbar"
			aria-label="Copy the selection"
			style={{ top: `${position.top}px`, left: `${position.left}px` }}
			// Pressing a button must not clear the selection it copies.
			onMouseDown={event => event.preventDefault()}
		>
			<button type="button" title="Copy with formatting (Ctrl+C): Slack, mail and documents keep it, editors get plain text" onClick={() => copy("rich", selected => ({ plain: selected.plain, html: selected.html }))}>
				{copyLabel(feedback, "rich", "Copy")}
			</button>
			<button type="button" title="Copy as Markdown" onClick={() => copy("markdown", selected => ({ plain: selected.markdown }))}>
				{copyLabel(feedback, "markdown", "Markdown")}
			</button>
			<button type="button" title="Copy as plain text without formatting" onClick={() => copy("plain", selected => ({ plain: selected.plain }))}>
				{copyLabel(feedback, "plain", "Text")}
			</button>
		</div>
	);
}
