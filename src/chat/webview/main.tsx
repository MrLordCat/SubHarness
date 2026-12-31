import { render } from "preact";

import { App } from "./app";
import { postMessage } from "./api";
import { applyPluginTheme } from "./plugin-theme";
import { ChatStore } from "./store";
import "./chat.css";

const store = new ChatStore();
window.addEventListener("message", store.receive);
store.subscribe(() => applyPluginTheme(store.pluginTheme));
// The llamacpp.chatAccent setting changed while the chat is open; the page starts with its current value.
window.addEventListener("message", event => {
	const message = event.data as { type?: unknown; accent?: unknown } | undefined;
	if (message?.type === "appearance") {
		document.documentElement.dataset.accent = message.accent === "theme" ? "theme" : "nodividin";
	}
});
// A reload or a closed view must not lose the last keystrokes of a draft.
window.addEventListener("pagehide", store.flushDraft);
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState === "hidden") {
		store.flushDraft();
	}
});

const root = document.getElementById("root");
if (root) {
	render(<App store={store} />, root);
}

postMessage({ type: "ready" });
