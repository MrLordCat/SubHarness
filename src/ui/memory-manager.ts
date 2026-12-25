import { randomBytes } from "node:crypto";
import * as vscode from "vscode";

import { getCurrentWorkspaceScopeId } from "../memory/scope";
import type { SharedMemoryEntry, SharedMemoryKind, SharedMemoryScope } from "../memory/types";
import type { SharedMemoryService } from "../memory/shared-memory-service";
import { followPageAccent, PAGE_SCRIPT, PAGE_STYLE, pageHtmlAttributes, pageIcon } from "./page-style";

/**
 * Estimates the context tokens a memory entry contributes to a request.
 * Matches the extension-wide heuristic of ~4 characters per token.
 */
export function estimateMemoryTokens(entries: readonly SharedMemoryEntry[]): number {
	let total = 0;
	for (const entry of entries) {
		const expired = entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= Date.now();
		if (expired) {
			continue;
		}
		total += Math.ceil((entry.title.length + entry.content.length) / 4);
	}
	return total;
}

function esc(value: unknown): string {
	return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escAttr(value: unknown): string {
	return esc(value).replace(/"/g, "&quot;");
}

function formatTokens(value: number): string {
	return value >= 1_000_000
		? `${(value / 1_000_000).toFixed(2).replace(/\.00$/, "")}M`
		: value >= 1_000
			? `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`
			: String(value);
}

function formatDate(value: string | undefined): string {
	if (!value) {
		return "—";
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : value;
}

/** Human-readable project label from a workspace scopeId, e.g. "d:/GitHub/llama.cpp-with-GUI". */
export function humanScopeLabel(scope: SharedMemoryScope, scopeId: string | undefined): string {
	if (scope === "global") {
		return "global";
	}
	if (!scopeId) {
		return "workspace";
	}
	const decoded = decodeURIComponent(scopeId).replace(/^file:\/\//, "");
	return decoded.replace(/^\//, "") || scopeId;
}

export interface MemoryManagerRenderState {
	entries: SharedMemoryEntry[];
	editingId?: string;
	currentWorkspaceScopeId?: string;
	/** Result of the last action; the page is rebuilt after it, so a message alone would be lost. */
	status?: string;
}

export function renderMemoryManagerHtml(state: MemoryManagerRenderState): string {
	const nonce = randomBytes(16).toString("base64");
	const editing = state.editingId
		? state.entries.find(entry => entry.id === state.editingId)
		: undefined;
	const editingIsNew = state.editingId === "new";
	const totalTokens = estimateMemoryTokens(state.entries);

	let cards = "";
	if (state.entries.length === 0) {
		cards = '<div class="empty">No shared memory entries yet. Use <code>llamacpp_store_memory</code> or create one below.</div>';
	}
	for (const entry of state.entries) {
		const expired = entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= Date.now();
		const entryTokens = Math.ceil((entry.title.length + entry.content.length) / 4);
		const otherProject = entry.scope === "workspace"
			&& Boolean(state.currentWorkspaceScopeId)
			&& entry.scopeId !== state.currentWorkspaceScopeId;
		const filterBucket = entry.scope === "global" ? "global" : otherProject ? "other" : "current";
		cards += '<article class="entry' + (expired ? " expired" : "") + '" data-scope="' + filterBucket + '">';
		cards += '<div class="entry-head"><div class="entry-title">' + (entry.pinned ? '<span class="pin" title="Pinned">' + pageIcon("pin") + '</span>' : '') + esc(entry.title) + '</div><div class="entry-actions">';
		cards += '<button class="btn quiet icon-button edit-btn" data-id="' + escAttr(entry.id) + '" type="button" title="Edit" aria-label="Edit">' + pageIcon("pencil") + '</button>';
		cards += '<button class="btn danger quiet icon-button delete-btn" data-id="' + escAttr(entry.id) + '" type="button" title="Delete" aria-label="Delete">' + pageIcon("trash") + '</button>';
		cards += '</div></div>';
		cards += '<div class="badges"><span class="badge accent">' + esc(entry.kind) + '</span>'
			+ '<span class="badge">' + esc(entry.scope + (entry.scopeId ? ":" + humanScopeLabel(entry.scope, entry.scopeId) : "")) + '</span>'
			+ (otherProject ? '<span class="badge warning">other project</span>' : '')
			+ (expired ? '<span class="badge warning">expired</span>' : '')
			+ entry.tags.map(tag => '<span class="tag">' + esc(tag) + '</span>').join("")
			+ '</div>';
		cards += '<div class="content">' + esc(entry.content) + '</div>';
		cards += '<div class="meta">~' + formatTokens(entryTokens) + ' tokens · updated ' + formatDate(entry.updatedAt)
			+ (entry.sourceUrl ? ' · <a href="' + escAttr(entry.sourceUrl) + '">source</a>' : '')
			+ (entry.expiresAt ? ' · expires ' + formatDate(entry.expiresAt) : '')
			+ '</div>';
		cards += '</article>';
	}

	const formOpen = Boolean(editing || editingIsNew);
	let form = "";
	if (formOpen) {
		const value = editing ?? {
			id: "",
			title: "",
			content: "",
			tags: [] as string[],
			pinned: false,
			scope: "workspace" as SharedMemoryScope,
			kind: "other",
			createdAt: "",
			updatedAt: "",
		};
		form = '<section class="card form-card">';
		form += '<h2>' + (editingIsNew ? "New memory entry" : "Edit memory entry") + '</h2>';
		if (editing && editing.scope === "workspace" && state.currentWorkspaceScopeId && editing.scopeId !== state.currentWorkspaceScopeId) {
			form += '<p class="warn">This entry belongs to another project (' + esc(humanScopeLabel(editing.scope, editing.scopeId)) + '). Saving without changing Scope keeps its project; switching Scope moves it.</p>';
		}
		form += '<label>Title<input id="fm-title" type="text" value="' + escAttr(value.title) + '" maxlength="160"></label>';
		form += '<label>Content<textarea id="fm-content" rows="6" maxlength="24000">' + esc(value.content) + '</textarea></label>';
		form += '<div class="form-row"><label>Kind<select id="fm-kind">'
			+ ["preference", "decision", "environment", "workflow", "externalFact", "other"]
				.map(kind => '<option value="' + kind + '"' + (value.kind === kind ? " selected" : "") + '>' + kind + '</option>').join("")
			+ '</select></label>';
		form += '<label>Scope<select id="fm-scope">'
			+ ["global", "workspace"].map(scope => '<option value="' + scope + '"' + (value.scope === scope ? " selected" : "") + '>' + scope + '</option>').join("")
			+ '</select></label></div>';
		form += '<label>Tags (comma separated)<input id="fm-tags" type="text" value="' + escAttr(value.tags.join(", ")) + '"></label>';
		form += '<div class="form-row"><label class="checkbox-label"><input id="fm-pinned" type="checkbox"' + (value.pinned ? " checked" : "") + '> Pinned</label>';
		form += '<label>Expires at (ISO date, optional)<input id="fm-expires" type="text" value="' + escAttr(value.expiresAt ?? "") + '" placeholder="2026-09-01T00:00:00.000Z"></label></div>';
		form += '<div class="form-actions"><button class="btn primary" id="fm-save" type="button">' + (editingIsNew ? "Create" : "Save") + '</button>'
			+ '<button class="btn" id="fm-cancel" type="button">Cancel</button></div>';
		form += '</section>';
	}

	return `<!DOCTYPE html>
<html ${pageHtmlAttributes()}>
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${'vscode-webview:'} 'unsafe-inline'; script-src 'nonce-${nonce}';">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>Shared Memory</title>
	<style>${PAGE_STYLE}
		body { max-width: 860px; }
		.toolbar { display: flex; align-items: center; gap: 8px; margin-bottom: 18px; flex-wrap: wrap; }
		.chips { display: inline-flex; gap: 2px; margin-left: auto; flex-wrap: wrap; }
		.chip { border-color: transparent; color: var(--vscode-descriptionForeground); }
		.chip:hover { color: var(--vscode-foreground); }
		.chip.active { border-color: var(--vscode-contrastActiveBorder, transparent); color: var(--vscode-list-activeSelectionForeground, var(--vscode-foreground)); background: var(--vscode-list-activeSelectionBackground); }
		#status { flex-basis: 100%; color: var(--aab-success-text); font-size: 12px; }
		#status:empty { display: none; }
		#status.error { color: var(--aab-error-text); }
		.form-card { margin-bottom: 18px; }
		.form-card h2 { margin-bottom: 10px; }
		label { display: block; margin: 10px 0; color: var(--vscode-descriptionForeground); font-size: 12px; }
		label > input:not([type=checkbox]), label > textarea, label > select { display: block; margin-top: 4px; }
		.form-row { display: flex; gap: 12px; }
		.form-row > label { flex: 1; min-width: 0; }
		.checkbox-label { display: flex; align-items: center; gap: 8px; color: var(--vscode-foreground); }
		.form-actions { display: flex; gap: 8px; margin-top: 14px; }
		.warn { margin: 8px 0; color: var(--aab-warning-text); font-size: 12px; }
		.entry { padding: 14px 8px 14px 12px; border-top: 1px solid var(--aab-line); transition: background-color var(--aab-fast) var(--aab-ease); }
		.entry:hover { background: color-mix(in srgb, var(--vscode-foreground) 3%, transparent); }
		.entry.expired .entry-title, .entry.expired .content { opacity: .6; }
		.entry-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
		.entry-title { min-width: 0; font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
		.pin { margin-right: 6px; color: var(--aab-accent-text); }
		.entry-actions { display: flex; gap: 2px; opacity: .55; transition: opacity var(--aab-fast) var(--aab-ease); }
		.entry:hover .entry-actions, .entry:focus-within .entry-actions { opacity: 1; }
		.badges { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 6px; margin: 4px 0 8px; }
		.badge { max-width: 100%; overflow-wrap: anywhere; }
		.tag { color: var(--vscode-descriptionForeground); font-size: 11px; }
		.tag::before { content: "#"; opacity: .6; }
		.content { margin: 0 0 8px; white-space: pre-wrap; overflow-wrap: anywhere; }
		.meta { color: var(--vscode-descriptionForeground); font-size: 11px; }
		@media (max-width: 620px) {
			.chips { margin-left: 0; }
			.form-row { flex-direction: column; gap: 0; }
		}
	</style>
</head>
<body>
	<h1>Shared Memory</h1>
	<p class="lead">Durable reference context injected into requests. ${esc(state.entries.length)} entries · ~${esc(formatTokens(totalTokens))} tokens of context.</p>
	<div class="toolbar">
		<button class="btn primary" id="new-btn" type="button">${pageIcon("plus")}New entry</button>
		<button class="btn" id="refresh-btn" type="button">${pageIcon("retry")}Refresh</button>
		<button class="btn" id="open-file-btn" type="button">${pageIcon("file")}Open JSON file</button>
		<span class="chips" id="filter-chips">
			<button class="chip active" data-filter="all" type="button">All</button>
			<button class="chip" data-filter="global" type="button">Global</button>
			<button class="chip" data-filter="current" type="button">This project</button>
			<button class="chip" data-filter="other" type="button">Other projects</button>
		</span>
		<span id="status" role="status">${esc(state.status ?? "")}</span>
	</div>
	${form}
	<div id="entries">${cards}</div>
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		${PAGE_SCRIPT.trim()}
		document.getElementById('new-btn').addEventListener('click', () => vscode.postMessage({ type: 'new' }));
		document.getElementById('refresh-btn').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
		document.getElementById('open-file-btn').addEventListener('click', () => vscode.postMessage({ type: 'openFile' }));
		document.querySelectorAll('.edit-btn').forEach(btn => btn.addEventListener('click', () => vscode.postMessage({ type: 'edit', id: btn.getAttribute('data-id') })));
		document.querySelectorAll('.delete-btn').forEach(btn => btn.addEventListener('click', () => vscode.postMessage({ type: 'delete', id: btn.getAttribute('data-id') })));
		const applyFilter = (filter) => {
			document.querySelectorAll('#filter-chips .chip').forEach(chip => chip.classList.toggle('active', chip.getAttribute('data-filter') === filter));
			document.querySelectorAll('#entries .entry').forEach(card => {
				const bucket = card.getAttribute('data-scope');
				card.classList.toggle('hidden', filter !== 'all' && bucket !== filter);
			});
		};
		document.querySelectorAll('#filter-chips .chip').forEach(chip => chip.addEventListener('click', () => applyFilter(chip.getAttribute('data-filter'))));
		const cancel = document.getElementById('fm-cancel');
		if (cancel) cancel.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
		const save = document.getElementById('fm-save');
		if (save) save.addEventListener('click', () => {
			const tags = (document.getElementById('fm-tags').value || '').split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
			vscode.postMessage({
				type: 'save',
				entry: {
					id: ${editing ? JSON.stringify(editing.id).replace(/</g, "\\u003c") : "undefined"},
					title: document.getElementById('fm-title').value,
					content: document.getElementById('fm-content').value,
					tags: tags,
					kind: document.getElementById('fm-kind').value,
					scope: document.getElementById('fm-scope').value,
					pinned: document.getElementById('fm-pinned').checked,
					expiresAt: document.getElementById('fm-expires').value || undefined,
				},
			});
		});
		window.addEventListener('message', event => {
			if (event.data?.type !== 'error') return;
			const status = document.getElementById('status');
			status.className = 'error';
			status.textContent = 'Error: ' + event.data.message;
			status.scrollIntoView({ block: 'nearest' });
		});
	</script>
</body>
</html>`;
}

export class MemoryManagerPanel {
	public static readonly viewType = "llamacpp.sharedMemory";
	private static current: MemoryManagerPanel | undefined;

	private readonly _panel: vscode.WebviewPanel;
	private readonly _memory: SharedMemoryService;
	private _editingId: string | undefined;
	private _status: string | undefined;

	private constructor(panel: vscode.WebviewPanel, memory: SharedMemoryService) {
		this._panel = panel;
		this._memory = memory;
		followPageAccent(panel);
		this._panel.onDidDispose(() => {
			MemoryManagerPanel.current = undefined;
		});
		this._panel.webview.onDidReceiveMessage(async (message: unknown) => {
			if (!message || typeof message !== "object") {
				return;
			}
			const data = message as { type?: string; id?: string; entry?: Record<string, unknown> };
			this._status = undefined;
			try {
				if (data.type === "new") {
					this._editingId = "new";
				} else if (data.type === "edit") {
					this._editingId = String(data.id ?? "");
				} else if (data.type === "cancel") {
					this._editingId = undefined;
				} else if (data.type === "refresh") {
					// no-op: render below uses the latest entries
				} else if (data.type === "openFile") {
					const document = await vscode.workspace.openTextDocument(vscode.Uri.file(this._memory.filePath));
					await vscode.window.showTextDocument(document, { preview: false });
					return;
				} else if (data.type === "delete") {
					const id = String(data.id ?? "");
					const entry = this._memory.get(id);
					if (entry) {
						await this._memory.remove(id, {
							scope: entry.scope,
							...(entry.scope === "workspace" ? { workspaceId: getCurrentWorkspaceScopeId() } : {}),
						});
						if (this._editingId === id) {
							this._editingId = undefined;
						}
						this._status = "Deleted.";
					}
				} else if (data.type === "save") {
					const entry = data.entry ?? {};
					const scope = String(entry.scope ?? "workspace") as SharedMemoryScope;
					const existingId = typeof entry.id === "string" && entry.id ? entry.id : undefined;
					const existing = existingId ? this._memory.get(existingId) : undefined;
					// Keep the original project when the scope did not change (editing an
					// entry that belongs to another workspace must not rebind it here).
					const keepScopeId = existing && existing.scope === scope ? existing.scopeId : undefined;
					const scopeId = scope === "workspace"
						? (keepScopeId ?? getCurrentWorkspaceScopeId())
						: undefined;
					if (scope === "workspace" && !scopeId) {
						void this._panel.webview.postMessage({ type: "error", message: "Project memory requires an open workspace." });
						return;
					}
					const expiresAt = typeof entry.expiresAt === "string" && entry.expiresAt.trim()
						? entry.expiresAt.trim()
						: undefined;
					await this._memory.upsert({
						id: existingId,
						title: String(entry.title ?? ""),
						content: String(entry.content ?? ""),
						tags: Array.isArray(entry.tags) ? entry.tags.map(String) : [],
						kind: String(entry.kind ?? "other") as SharedMemoryKind,
						scope,
						...(scopeId ? { scopeId } : {}),
						pinned: entry.pinned === true,
						// An empty date clears the stored one; leaving it out would keep it.
						expiresAt: expiresAt ?? "",
					});
					this._editingId = undefined;
					this._status = "Saved.";
				}
			} catch (error) {
				void this._panel.webview.postMessage({
					type: "error",
					message: error instanceof Error ? error.message : String(error),
				});
				// Rebuilding the page would drop the typed text and this message.
				return;
			}
			this.render();
		}, undefined);
		this.render();
	}

	public static createOrShow(extensionUri: vscode.Uri, memory: SharedMemoryService): void {
		if (MemoryManagerPanel.current) {
			MemoryManagerPanel.current._panel.reveal(vscode.ViewColumn.Active);
			MemoryManagerPanel.refreshIfOpen();
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			MemoryManagerPanel.viewType,
			"Shared Memory",
			vscode.ViewColumn.Active,
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [extensionUri],
			},
		);
		try {
			MemoryManagerPanel.current = new MemoryManagerPanel(panel, memory);
		} catch (error: unknown) {
			panel.dispose();
			throw new Error(`Failed to initialize shared memory panel: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		}
	}

	public static refreshIfOpen(): void {
		const current = MemoryManagerPanel.current;
		// Agents store memory at any time; a rebuild would drop what the user types in the form.
		if (current && current._editingId === undefined) {
			current.render();
		}
	}

	public render(): void {
		const entries = this._memory.list();
		this._panel.webview.html = renderMemoryManagerHtml({
			entries,
			editingId: this._editingId,
			currentWorkspaceScopeId: getCurrentWorkspaceScopeId(),
			status: this._status,
		});
	}
}
