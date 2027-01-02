// The shim has to exist before the chat UI modules load: they claim acquireVsCodeApi() on import.
import "./vscode-shim";

import { render } from "preact";

import "../chat/webview/chat.css";
import { watchBarColors } from "./bar-colors";
import { RemoteClient } from "./client";
import { ExternalListBridge } from "./external-list";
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
	// This explicit opt-in is decided before any asynchronous startup or first render.
	let external: ExternalListBridge | undefined;
	if (typeof host.externalChatList?.onReady === "function") {
		const bridge = new ExternalListBridge();
		try {
			host.externalChatList.onReady(bridge);
			external = bridge;
		} catch {
			// A failed opt-in leaves the standalone client usable.
		}
	}
	if (!globalThis.crypto?.subtle) {
		external?.failStartup();
		root.innerHTML = "<p class=\"remote-note\">This browser has no WebCrypto; SubHarness Remote needs a secure (https) page.</p>";
		return;
	}
	try {
		const client = await RemoteClient.start(host);
		render(<Shell client={client} external={external} />, root);
		watchBarColors(host);
	} catch (error) {
		external?.failStartup();
		// Asked only now: a browser that has this device's keys supports them, and the start does not wait for the answer.
		if (!await supportsKeys()) {
			root.innerHTML = "<p class=\"remote-note\">This browser lacks the encryption SubHarness Remote needs (X25519 and Ed25519 in WebCrypto). Update the browser or the system WebView.</p>";
			return;
		}
		const note = document.createElement("p");
		note.className = "remote-note";
		note.textContent = `SubHarness Remote could not start: ${error instanceof Error ? error.message : String(error)}`;
		root.replaceChildren(note);
	}
}

void main();
