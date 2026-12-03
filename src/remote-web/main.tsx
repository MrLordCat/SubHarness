// The shim has to exist before the chat UI modules load: they claim acquireVsCodeApi() on import.
import "./vscode-shim";

import { render } from "preact";

import "../chat/webview/chat.css";
import { RemoteClient } from "./client";
import { resolveHost } from "./host";
import "./remote.css";
import { Shell } from "./shell";
import { applyTheme } from "./theme";

/** Chrome 137+, Safari 17+ and Firefox 130+ have both; older WebViews fail here rather than mid-handshake. */
async function supportsKeys(): Promise<boolean> {
	try {
		await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
		await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);
		return true;
	} catch {
		return false;
	}
}

async function main(): Promise<void> {
	const root = document.getElementById("root");
	if (!root) {
		return;
	}
	const host = resolveHost();
	applyTheme(host?.colorScheme ?? (window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark"), host?.theme);
	if (!host) {
		root.innerHTML = "<p class=\"remote-note\">Open SubHarness Remote from nodividin.ee or its app.</p>";
		return;
	}
	if (!globalThis.crypto?.subtle) {
		root.innerHTML = "<p class=\"remote-note\">This browser has no WebCrypto; SubHarness Remote needs a secure (https) page.</p>";
		return;
	}
	if (!await supportsKeys()) {
		root.innerHTML = "<p class=\"remote-note\">This browser lacks the encryption SubHarness Remote needs (X25519 and Ed25519 in WebCrypto). Update the browser or the system WebView.</p>";
		return;
	}
	try {
		const client = await RemoteClient.start(host);
		render(<Shell client={client} />, root);
	} catch (error) {
		const note = document.createElement("p");
		note.className = "remote-note";
		note.textContent = `SubHarness Remote could not start: ${error instanceof Error ? error.message : String(error)}`;
		root.replaceChildren(note);
	}
}

void main();
