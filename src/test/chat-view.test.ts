import * as assert from "node:assert";
import * as vscode from "vscode";
import { ChatViewHost, renderChatHtml, type ChatWebviewBridge } from "../chat/chat-view";

const root = vscode.Uri.file("/extension");

function fakeWebview(posted: unknown[]): vscode.Webview {
	return {
		html: "",
		options: {},
		cspSource: "csp",
		asWebviewUri: (uri: vscode.Uri) => uri,
		postMessage: async (message: unknown) => { posted.push(message); return true; },
		onDidReceiveMessage: () => new vscode.Disposable(() => undefined),
	};
}

suite("Chat view accent colors", () => {
	const configuration = () => vscode.workspace.getConfiguration();
	const reset = () => configuration().update("llamacpp.chatAccent", undefined, vscode.ConfigurationTarget.Global);
	teardown(reset);

	test("the page names its accent and defaults to nodividin", () => {
		assert.match(renderChatHtml(fakeWebview([]), root, "n"), /<html lang="en" data-accent="nodividin">/);
		assert.match(renderChatHtml(fakeWebview([]), root, "n", "theme"), /data-accent="theme"/);
	});

	test("an open chat follows a changed setting until the host is disposed", async () => {
		const posted: unknown[] = [];
		const webview = fakeWebview(posted);
		const bridge: ChatWebviewBridge = { attach: () => new vscode.Disposable(() => undefined) };
		const host = new ChatViewHost(root, bridge);
		try {
			host.resolveWebviewView({ webview, onDidDispose: () => new vscode.Disposable(() => undefined) } as unknown as vscode.WebviewView);
			assert.match(webview.html, /data-accent="nodividin"/);
			await configuration().update("llamacpp.chatAccent", "theme", vscode.ConfigurationTarget.Global);
			assert.deepStrictEqual(posted, [{ type: "appearance", accent: "theme" }]);
		} finally {
			host.dispose();
		}
		await reset();
		assert.strictEqual(posted.length, 1);
	});
});
