/** A workspace file a link in the chat names, read from the chat's window: Markdown rendered, other text as is. */
import { Markdown } from "../chat/webview/markdown";
import type { RemoteFileAnswer } from "../remote/chat-protocol";

export interface OpenedFile {
	target: string;
	/** The workspace path of the file whose link opened this one. */
	base?: string;
	answer?: RemoteFileAnswer;
	/** Why there is no answer at all. */
	failed?: string;
}

export function FileViewer({ file, depth, onBack, onClose, onPick }: {
	file: OpenedFile;
	/** Files opened before this one; Back returns to the last. */
	depth: number;
	onBack(): void;
	onClose(): void;
	onPick(path: string): void;
}) {
	const answer = file.answer;
	const shown = answer?.file;
	const title = shown?.path ?? file.target;
	return (
		<div class="remote-file" role="dialog" aria-label={title}>
			<header class="remote-header">
				<button class="remote-back" onClick={onBack} aria-label={depth > 0 ? "Back to the previous file" : "Back to the chat"}>‹</button>
				<span class="remote-title" title={title}>{title}{shown?.line ? ` · line ${shown.line}` : ""}</span>
				{depth > 0 && <button class="remote-back" onClick={onClose} aria-label="Back to the chat">×</button>}
			</header>
			<div class="remote-file-body">
				{!answer && !file.failed && <p class="remote-muted">Opening {file.target}…</p>}
				{file.failed && <p class="remote-error">{file.failed}</p>}
				{answer?.reason && <p class="remote-error">{answer.reason}</p>}
				{answer?.candidates && (
					<>
						<p>Several files match {file.target}:</p>
						<ul class="remote-chats remote-file-candidates">
							{answer.candidates.map(path => (
								<li key={path}>
									<button class="remote-chat" onClick={() => onPick(path)}><span class="remote-chat-title">{path}</span></button>
								</li>
							))}
						</ul>
					</>
				)}
				{shown && (shown.markdown
					? <div class="remote-file-markdown"><Markdown text={shown.text} /></div>
					: <pre class="remote-file-text">{shown.text}</pre>)}
				{shown?.truncated && <p class="remote-muted">Only the first 1 MiB is shown; open the file in VS Code for the rest.</p>}
			</div>
		</div>
	);
}
