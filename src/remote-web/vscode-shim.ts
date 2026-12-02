/**
 * The chat UI talks to `acquireVsCodeApi()`. In the remote client that object sends the chat's commands to the
 * open remote chat. This module must be imported before any chat UI module.
 */
import type { WebviewMessage } from "../chat/shared/protocol";

type Sink = (message: WebviewMessage) => void;

let sink: Sink = () => undefined;
let state: unknown;

/** Where the chat UI's messages go: the open chat, or nowhere while the lists show. */
export function setChatSink(next: Sink | undefined): void {
	sink = next ?? (() => undefined);
}

(window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
	postMessage: (message: WebviewMessage) => sink(message),
	getState: () => state,
	setState: (value: unknown) => { state = value; },
});
