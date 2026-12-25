import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { parseFileReference } from "../shared/file-reference";
import { imageSourceKey, type ChatImageSource } from "../shared/protocol";
import { postMessage } from "./api";
import { Icon } from "./icons";
import { images, type ImageEntry } from "./image-cache";

interface ShownImage {
	source: ChatImageSource;
	label: string;
}

const SHOW_IMAGE_EVENT = "aab-show-image";

/** Opens the image over the chat. */
export function showImage(source: ChatImageSource, label: string): void {
	window.dispatchEvent(new CustomEvent<ShownImage>(SHOW_IMAGE_EVENT, { detail: { source, label } }));
}

/** A link or path to a picture opens in the viewer; an SVG is as often read as code, so it opens as a file. */
export function isPictureTarget(target: string): boolean {
	return /\.(png|jpe?g|gif|webp|bmp)$/i.test(parseFileReference(target)?.path ?? "");
}

export function useImage(source: ChatImageSource): ImageEntry {
	const key = imageSourceKey(source);
	const [, setRevision] = useState(0);
	useEffect(() => images.use(source, () => setRevision(revision => revision + 1)), [key]);
	return images.get(key) ?? { state: "loading" };
}

/** An image in a message: a preview that opens the viewer, or why there is none. */
export function ChatImage({ source, label, title }: { source: ChatImageSource; label: string; title?: string }) {
	const entry = useImage(source);
	const name = label || "Image";
	if (entry.state === "loading") {
		return <span class="chat-image chat-image-loading" role="img" aria-label={`Loading: ${name}`}><Icon name="image" size={20} /></span>;
	}
	if (entry.state === "failed") {
		return (
			<button type="button" class="chat-image-failed" title="Try again" onClick={() => images.load(source)}>
				<Icon name="image" size={13} /> <span>{name}</span> <span class="chat-image-reason">{entry.reason}</span>
			</button>
		);
	}
	return (
		<button
			type="button"
			class="chat-image"
			aria-label={`View image: ${name}`}
			title={title ?? (label || "View image")}
			onClick={event => {
				// The image may sit inside a link.
				event.preventDefault();
				event.stopPropagation();
				showImage(source, name);
			}}
		>
			<img src={entry.url} alt={name} onError={() => images.broken(imageSourceKey(source))} />
		</button>
	);
}

/** Shows one image over the whole chat; mounted once per chat, so opening another chat closes it. */
export function ImageViewer() {
	const [shown, setShown] = useState<ShownImage>();
	useLayoutEffect(() => {
		const show = (event: Event) => setShown((event as CustomEvent<ShownImage>).detail);
		window.addEventListener(SHOW_IMAGE_EVENT, show);
		return () => window.removeEventListener(SHOW_IMAGE_EVENT, show);
	}, []);
	return shown ? <ViewerDialog shown={shown} onClose={() => setShown(undefined)} /> : null;
}

function ViewerDialog({ shown, onClose }: { shown: ShownImage; onClose: () => void }) {
	const { source, label } = shown;
	const entry = useImage(source);
	const [actualSize, setActualSize] = useState(false);
	const dialogRef = useRef<HTMLDialogElement>(null);
	// A modal dialog keeps the focus inside, closes on Escape and gives the focus back.
	useLayoutEffect(() => dialogRef.current?.showModal(), []);
	const close = () => dialogRef.current?.close();
	const openOriginal = () => {
		postMessage(source.kind === "file" ? { type: "openFileReference", target: source.target }
			: source.kind === "attachment" ? { type: "openAttachment", attachment: { id: source.uri, kind: "file", path: label, uri: source.uri } }
			: { type: "openToolImage", messageId: source.messageId, callId: source.callId, index: source.index });
		close();
	};
	const zoomLabel = actualSize ? "Fit to window" : "Actual size";
	return (
		<dialog ref={dialogRef} class="image-viewer" aria-label={`Image: ${label}`} onClose={onClose}>
			<div class="image-viewer-bar">
				<span class="image-viewer-title" title={label}>{label}</span>
				{entry.state === "ready" ? (
					<button type="button" aria-label={zoomLabel} title={zoomLabel} aria-pressed={actualSize} onClick={() => setActualSize(value => !value)}><Icon name="zoom" size={16} /></button>
				) : null}
				{entry.openable ? (
					<button type="button" aria-label="Open in the editor" title="Open in the editor" onClick={openOriginal}><Icon name="external" size={16} /></button>
				) : null}
				<button type="button" aria-label="Close" title="Close (Escape)" onClick={close}><Icon name="cross" size={16} /></button>
			</div>
			<div
				class={`image-viewer-stage${actualSize ? " image-viewer-actual" : ""}`}
				onClick={event => {
					if (event.target === event.currentTarget) {
						close();
					}
				}}
			>
				{entry.state === "ready" ? (
					<img src={entry.url} alt={label} onClick={() => setActualSize(value => !value)} onError={() => images.broken(imageSourceKey(source))} />
				) : (
					<div class="image-viewer-note" role="status">
						{entry.state === "loading" ? <span class="tool-spinner" aria-label="Loading" /> : entry.reason}
					</div>
				)}
			</div>
		</dialog>
	);
}
