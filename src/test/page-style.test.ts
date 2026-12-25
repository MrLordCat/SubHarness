import * as assert from "node:assert";
import { Script } from "node:vm";
import * as vscode from "vscode";

import type { SharedMemoryService } from "../memory/shared-memory-service";
import type { SharedMemoryEntry } from "../memory/types";
import { renderApiProviderManagerHtml } from "../ui/api-provider-manager";
import { renderContextControl, resolveContextControlState } from "../ui/context-control";
import { MemoryManagerPanel, renderMemoryManagerHtml } from "../ui/memory-manager";
import { SessionQualityPanel } from "../ui/session-quality-panel";
import { renderSubagentManagerHtml } from "../ui/subagent-manager";

const entry: SharedMemoryEntry = {
	id: "entry-1",
	title: "Test memory",
	content: "Durable context.",
	tags: [],
	kind: "other",
	scope: "global",
	pinned: true,
	expiresAt: "2030-01-01T00:00:00.000Z",
	createdAt: "2026-08-08T10:00:00.000Z",
	updatedAt: "2026-08-08T11:00:00.000Z",
};

function pages(): Record<string, string> {
	const webview = { cspSource: "vscode-webview://test" } as vscode.Webview;
	const report = (SessionQualityPanel.prototype as unknown as { renderHtml: (data: unknown) => string }).renderHtml({ summary: {} });
	return {
		memory: renderMemoryManagerHtml({ entries: [entry], editingId: "entry-1" }),
		subagents: renderSubagentManagerHtml({ configured: false, rows: [], missing: [] }, webview.cspSource),
		providers: renderApiProviderManagerHtml({ profiles: [], providers: [], editingId: "new" }),
		context: renderContextControl(webview, resolveContextControlState(vscode.workspace.getConfiguration("llamacpp"), undefined, undefined)),
		report,
	};
}

suite("editor pages style", () => {
	test("every page has the chat's accent, a script that parses and no fixed text symbols", () => {
		for (const [name, html] of Object.entries(pages())) {
			assert.match(html, /<html lang="en" data-accent="(nodividin|theme)">/, name);
			assert.ok(html.includes("--aab-accent-text: #81bba4"), `${name} carries the shared style`);
			assert.ok(html.includes("'appearance'"), `${name} follows accent changes`);
			const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)?.[1];
			assert.ok(script, `${name} has a script`);
			assert.doesNotThrow(() => new Script(script), name);
			assert.doesNotMatch(html, /[✅❌⚠▶✓📌]/u, name);
		}
	});

	test("the memory form names the entry it edits", () => {
		assert.match(renderMemoryManagerHtml({ entries: [entry], editingId: "entry-1" }), /\bid: "entry-1",/);
		assert.match(renderMemoryManagerHtml({ entries: [], editingId: "new" }), /\bid: undefined,/);
	});

	test("the memory page keeps the form while typing and reports the result", async () => {
		const posted: { type: string }[] = [];
		const saved: { id?: string; expiresAt?: string }[] = [];
		let receive: ((message: unknown) => Promise<void>) | undefined;
		const disposers: (() => void)[] = [];
		const panel = {
			webview: {
				html: "",
				postMessage: (message: { type: string }) => { posted.push(message); return Promise.resolve(true); },
				onDidReceiveMessage: (handler: (message: unknown) => Promise<void>) => { receive = handler; return { dispose: () => undefined }; },
			},
			onDidDispose: (handler: () => void) => { disposers.push(handler); return { dispose: () => undefined }; },
			reveal: () => undefined,
			dispose: () => undefined,
		};
		const memory = {
			list: () => [entry],
			get: (id: string) => id === entry.id ? entry : undefined,
			upsert: (input: { id?: string; title: string }) => {
				if (!input.title) {
					return Promise.reject(new Error("Memory title and content must not be empty."));
				}
				saved.push(input);
				MemoryManagerPanel.refreshIfOpen();
				return Promise.resolve(entry);
			},
		};
		const window = vscode.window as unknown as { createWebviewPanel: unknown };
		const original = window.createWebviewPanel;
		window.createWebviewPanel = () => panel;
		try {
			MemoryManagerPanel.createOrShow(vscode.Uri.file("/"), memory as unknown as SharedMemoryService);
			assert.ok(receive);
			await receive({ type: "edit", id: "entry-1" });
			const form = panel.webview.html;
			assert.ok(form.includes('id="fm-title"'));

			MemoryManagerPanel.refreshIfOpen();
			assert.strictEqual(panel.webview.html, form, "an agent's store must not rebuild the open form");

			await receive({ type: "save", entry: { id: "entry-1", title: "", content: "x", scope: "global" } });
			assert.strictEqual(panel.webview.html, form, "a refused save keeps the typed text");
			assert.deepStrictEqual(posted.map(message => message.type), ["error"]);

			await receive({ type: "save", entry: { id: "entry-1", title: "New title", content: "x", scope: "global" } });
			assert.strictEqual(saved.length, 1);
			assert.strictEqual(saved[0].id, "entry-1");
			assert.strictEqual(saved[0].expiresAt, "", "an emptied date is cleared, not kept");
			assert.ok(!panel.webview.html.includes('id="fm-title"'), "the form closes");
			assert.match(panel.webview.html, /role="status">Saved\.</);
		} finally {
			window.createWebviewPanel = original;
			for (const dispose of disposers) {
				dispose();
			}
		}
	});
});
