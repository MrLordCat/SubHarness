/**
 * The chat as Remote shows it on a phone or in a browser, on the harness's fake host: artifacts/chat-harness/remote.html.
 * The header stands in for the Remote client's own; the chat below it is the real one.
 */
import { render } from "preact";
import { App } from "./app";
import { postMessage } from "./api";
import { applyPluginTheme } from "./plugin-theme";
import { ChatStore } from "./store";
import "./chat.css";
import "../../remote-web/remote.css";

const store = new ChatStore();
store.remote = true;
window.addEventListener("message", store.receive);
store.subscribe(() => applyPluginTheme(store.pluginTheme));

const root = document.getElementById("root");
if (root) {
	render(
		<div class="remote-root">
			<div class="remote-split remote-split-chat-open">
				<div class="remote-split-chat">
					<div class="remote-root">
						<header class="remote-header">
							<button class="remote-back" aria-label="Back to chats">‹</button>
							<span class="remote-title">api-server · Workstation</span>
						</header>
						<div class="remote-chat-host"><App store={store} /></div>
					</div>
				</div>
			</div>
		</div>,
		root,
	);
}

postMessage({ type: "ready" });
