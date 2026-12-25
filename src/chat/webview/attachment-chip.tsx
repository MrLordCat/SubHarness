import { attachmentLabel, attachmentTitle, imageMimeType } from "../shared/attachment-label";
import { imageSourceKey, type ChatAttachment, type ChatImageSource } from "../shared/protocol";
import { showImage, useImage } from "./chat-image";
import { Icon } from "./icons";
import { images } from "./image-cache";

interface AttachmentChipProps {
	attachment: ChatAttachment;
	onOpen: (attachment: ChatAttachment) => void;
	/** Only in a composer. */
	onRemove?: (id: string) => void;
}

/** An attached file: a picture shows itself and opens the viewer, anything else is a named chip that opens the file. */
export function AttachmentChip(props: AttachmentChipProps) {
	const { attachment } = props;
	return attachment.kind === "file" && !attachment.error && imageMimeType(attachment.path)
		? <ImageChip {...props} />
		: <FileChip {...props} />;
}

function ImageChip(props: AttachmentChipProps) {
	const { attachment } = props;
	const source: ChatImageSource = { kind: "attachment", uri: attachment.uri };
	const entry = useImage(source);
	const label = attachmentLabel(attachment);
	if (entry.state === "failed") {
		return <FileChip {...props} />;
	}
	return (
		<span class="attachment-thumb">
			<button
				type="button"
				class="attachment-thumb-open"
				aria-label={`View image: ${label}`}
				title={attachmentTitle(attachment)}
				onClick={event => {
					event.stopPropagation();
					showImage(source, label);
				}}
			>
				{entry.url
					? <img src={entry.url} alt="" onError={() => images.broken(imageSourceKey(source))} />
					: <Icon name="image" size={16} />}
			</button>
			<RemoveButton {...props} />
		</span>
	);
}

function FileChip(props: AttachmentChipProps) {
	const { attachment, onOpen } = props;
	const title = attachmentTitle(attachment);
	return (
		<span class={`attachment-chip${attachment.error ? " attachment-chip-error" : ""}`}>
			<button
				type="button"
				class="attachment-chip-open"
				title={attachment.error ? `Not included: ${attachment.error}\n${title}` : title}
				onClick={event => {
					event.stopPropagation();
					onOpen(attachment);
				}}
			>
				<Icon name={attachment.error ? "warning" : attachment.kind === "selection" ? "code" : imageMimeType(attachment.path) ? "image" : "file"} size={12} />
				<span class="attachment-chip-label">{attachmentLabel(attachment)}</span>
			</button>
			<RemoveButton {...props} />
		</span>
	);
}

function RemoveButton({ attachment, onRemove }: AttachmentChipProps) {
	return onRemove ? (
		<button type="button" class="attachment-chip-remove" aria-label={`Remove ${attachmentLabel(attachment)}`} title="Remove" onClick={() => onRemove(attachment.id)}>
			<Icon name="cross" size={11} />
		</button>
	) : null;
}
