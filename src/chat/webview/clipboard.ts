import { useEffect, useRef, useState } from "preact/hooks";

export interface ClipboardContent {
	/** What editors, terminals and plain text fields paste. */
	plain: string;
	/** What Slack, mail, documents and spreadsheets paste as formatted text. */
	html?: string;
}

/** Writes both forms in one item so the target picks the one it takes; without ClipboardItem only the text. */
export async function writeClipboard(content: ClipboardContent): Promise<void> {
	const clipboard = navigator.clipboard;
	if (!clipboard) {
		throw new Error("Clipboard is not available");
	}
	if (content.html && typeof ClipboardItem !== "undefined" && typeof clipboard.write === "function") {
		try {
			await clipboard.write([new ClipboardItem({
				"text/plain": new Blob([content.plain], { type: "text/plain" }),
				"text/html": new Blob([content.html], { type: "text/html" }),
			})]);
			return;
		} catch {
			// Some hosts refuse HTML; the text still goes through.
		}
	}
	await clipboard.writeText(content.plain);
}

export type CopyState = "idle" | "copied" | "failed";

/** The "Copied" / "Copy failed" feedback of a copy button; `key` tells which of several buttons was pressed. */
export function useCopyFeedback(): { state: CopyState; key: string | undefined; copy: (content: ClipboardContent, key?: string) => void } {
	const [feedback, setFeedback] = useState<{ state: CopyState; key: string | undefined }>({ state: "idle", key: undefined });
	const timer = useRef<number | undefined>(undefined);
	useEffect(() => () => {
		if (timer.current !== undefined) {
			clearTimeout(timer.current);
		}
	}, []);
	const copy = (content: ClipboardContent, key?: string) => {
		const show = (state: CopyState) => {
			setFeedback({ state, key });
			if (timer.current !== undefined) {
				clearTimeout(timer.current);
			}
			timer.current = window.setTimeout(() => setFeedback({ state: "idle", key: undefined }), 1500);
		};
		writeClipboard(content).then(() => show("copied"), () => show("failed"));
	};
	return { ...feedback, copy };
}

/** The label of a copy button: its own label, or the feedback when that button was the one pressed. */
export function copyLabel(feedback: { state: CopyState; key: string | undefined }, key: string, label: string): string {
	if (feedback.key !== key || feedback.state === "idle") {
		return label;
	}
	return feedback.state === "copied" ? "Copied" : "Copy failed";
}
