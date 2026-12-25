import { randomBytes } from "node:crypto";
import * as vscode from "vscode";

import { thinkingOptions, subagentThinking, type ModelInfoLike } from "../chat/shared/model-groups";
import { CONFIG_SECTION } from "../constants";
import {
	applySubagentModelChange,
	getSubagentCandidates,
	resolveSubagentModelSettings,
	setSubagentModelSettings,
	subagentListConfigured,
	subagentModelSettings,
	type SubagentCandidate,
	type SubagentModelChange,
	type SubagentModelSettings,
	type SubagentProvider,
} from "../subagent-guidance";
import { followPageAccent, PAGE_SCRIPT, PAGE_STYLE, pageHtmlAttributes, pageIcon } from "./page-style";

/** The setting that keeps the Subagents page choices; see llamacpp.subagents. */
const SUBAGENT_SETTINGS_KEY = "subagents";
const MAX_LABEL_CHARS = 200;

const PROVIDER_LABELS: Record<SubagentProvider, string> = {
	local: "Local",
	deepseek: "DeepSeek",
	codex: "Codex",
	claude: "Claude",
	api: "API",
};

export interface SubagentManagerRow {
	label: string;
	id: string;
	provider: SubagentProvider;
	providerLabel: string;
	enabled: boolean;
	defaultEnabled: boolean;
	isNew: boolean;
	useWhen: string;
	defaultUseWhen: string;
	/** The user replaced the provider description; the page then offers the reset button. */
	customUseWhen: boolean;
	reasoning?: string;
	/** Reasoning levels the matching chat model offers; empty when no catalog lists it. */
	levels: { value: string; label: string }[];
	/** The level a subagent runs with when the user leaves the choice on Auto. */
	autoLevel?: string;
	availability: "available" | "unavailable" | "unknown";
	availabilityReason?: string;
	unavailableUntil?: string;
}

export interface SubagentManagerState {
	/** The user has set the on/off state of at least one model, so the list is explicit. */
	configured: boolean;
	/** Candidate order kept: already grouped by provider (local, deepseek, codex, claude, api). */
	rows: SubagentManagerRow[];
	/** Labels with saved choices that no catalog lists any more. */
	missing: { label: string; enabled: boolean }[];
}

/**
 * Joins the subagent candidates with the chat model catalog: the catalog supplies the reasoning
 * levels the model accepts, which the subagent profiles do not carry.
 */
export function buildSubagentManagerState(
	candidates: readonly SubagentCandidate[],
	settings: SubagentModelSettings,
	models: readonly ModelInfoLike[]
): SubagentManagerState {
	const modelById = new Map(models.map(model => [model.id, model]));
	// An entry of a renamed model counts for it under its new name and is not listed as missing.
	const resolved = resolveSubagentModelSettings(settings, candidates.map(candidate => candidate.profile));
	const rows = candidates.map((candidate): SubagentManagerRow => {
		const profile = candidate.profile;
		const setting = resolved[profile.label];
		const info = modelById.get(profile.id);
		const thinking = info ? thinkingOptions(info) : undefined;
		const autoLevel = info ? subagentThinking(info) ?? thinking?.default : undefined;
		return {
			label: profile.label,
			id: profile.id,
			provider: profile.provider,
			providerLabel: PROVIDER_LABELS[profile.provider],
			enabled: candidate.enabled,
			defaultEnabled: candidate.defaultEnabled,
			isNew: candidate.isNew,
			useWhen: profile.useWhen,
			defaultUseWhen: candidate.defaultUseWhen,
			customUseWhen: setting?.useWhen !== undefined,
			...(setting?.reasoning !== undefined ? { reasoning: setting.reasoning } : {}),
			levels: thinking?.levels.map(level => ({ value: level.value, label: level.label })) ?? [],
			...(autoLevel !== undefined ? { autoLevel } : {}),
			availability: profile.availability ?? "unknown",
			...(profile.availabilityReason !== undefined ? { availabilityReason: profile.availabilityReason } : {}),
			...(profile.unavailableUntil !== undefined ? { unavailableUntil: profile.unavailableUntil } : {}),
		};
	});
	const labels = new Set(candidates.map(candidate => candidate.profile.label));
	const missing = Object.entries(resolved)
		.filter(([label]) => !labels.has(label))
		.map(([label, setting]) => ({ label, enabled: setting.enabled === true }));
	return {
		configured: subagentListConfigured(settings),
		rows,
		missing,
	};
}

/** Escapes a value for a JS literal inside the page; `<` may not close the script element early. */
function embedJson(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, "\\u003c")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

export function renderSubagentManagerHtml(state: SubagentManagerState, cspSource: string): string {
	const nonce = randomBytes(16).toString("base64");
	const embeddedState = embedJson(state);
	return `<!DOCTYPE html>
<html ${pageHtmlAttributes()}>
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>Subagents</title>
	<style>${PAGE_STYLE}
		body { max-width: 900px; }
		.lead { margin: 0; color: var(--vscode-foreground); }
		.toolbar { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; flex-wrap: wrap; }
		#filter { flex: 1; width: auto; min-width: 200px; }
		.group h2 { margin: 22px 0 6px; color: var(--vscode-descriptionForeground); font-size: 12px; font-weight: normal; }
		.row { padding: 10px 8px 10px 12px; border-top: 1px solid var(--aab-line); transition: background-color var(--aab-fast) var(--aab-ease); }
		.row:hover { background: color-mix(in srgb, var(--vscode-foreground) 3%, transparent); }
		.row-head { display: grid; grid-template-columns: auto minmax(0, 1fr) 150px auto; align-items: center; gap: 12px; }
		.row-name { min-width: 0; }
		.row-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
		.model-label { font-weight: 600; overflow-wrap: anywhere; }
		.row.off .model-label { color: var(--vscode-descriptionForeground); }
		.availability { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; color: var(--vscode-descriptionForeground); }
		.availability::before { content: ""; flex: 0 0 auto; width: 7px; height: 7px; border: 1px solid currentColor; border-radius: 50%; }
		.availability.available::before { border-color: var(--aab-success-text); background: var(--aab-success-text); }
		.availability.unavailable { color: var(--aab-error-text); }
		.availability.unavailable::before { background: currentColor; }
		.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
		.use-when { overflow: hidden; color: var(--vscode-descriptionForeground); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
		.row-more .chevron { rotate: 0deg; }
		.row-more[aria-expanded=true] .chevron { rotate: 90deg; }
		.row-controls { display: flex; flex-direction: column; gap: 8px; padding: 10px 0 4px 42px; }
		.row-controls.reveal { animation: reveal var(--aab-normal) var(--aab-ease); }
		.model-id { color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family); font-size: 11px; overflow-wrap: anywhere; }
		.field { display: flex; flex-direction: column; gap: 4px; color: var(--vscode-descriptionForeground); font-size: 12px; }
		.actions { display: flex; align-items: center; gap: 8px; }
		.hint { color: var(--vscode-descriptionForeground); font-size: 11px; }
		#missing { margin: 28px 0 0; }
		#missing p { margin: 4px 0 8px; color: var(--vscode-descriptionForeground); font-size: 12px; }
		.missing-row { display: flex; align-items: center; gap: 10px; padding: 6px 0; border-top: 1px solid var(--aab-line); }
		.missing-state { color: var(--vscode-descriptionForeground); font-size: 12px; }
		.missing-row .btn { margin-left: auto; }
		@keyframes reveal { from { opacity: 0; translate: 0 -4px; } }
		@media (max-width: 620px) {
			body { padding: 18px 14px 32px; }
			.row-head { grid-template-columns: auto minmax(0, 1fr) auto; }
			.row-head > select { grid-column: 2 / -1; grid-row: 2; }
			.row-controls { padding-left: 0; }
		}
	</style>
</head>
<body>
	<h1>Subagents</h1>
	<p class="lead" id="summary"></p>
	<p class="note" id="note"></p>
	<div class="toolbar">
		<input id="filter" type="search" placeholder="Filter by name or id" aria-label="Filter models">
		<button class="btn" id="reset" type="button">${pageIcon("retry")}Reset to defaults</button>
	</div>
	<div id="rows"></div>
	<section class="card" id="missing" hidden>
		<h2>Not in any catalog now</h2>
		<p>These models have saved choices, but no provider lists them right now.</p>
		<div id="missing-rows"></div>
	</section>
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		${PAGE_SCRIPT.trim()}
		const initialState = ${embeddedState};
		let state = initialState;
		const drafts = new Map();
		const openRows = new Set();
		let focusedDraft = null;

		const summary = document.getElementById('summary');
		const note = document.getElementById('note');
		const rowsHost = document.getElementById('rows');
		const missingSection = document.getElementById('missing');
		const missingRows = document.getElementById('missing-rows');
		const filterInput = document.getElementById('filter');

		const makeButton = (text, className) => {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = className ? 'btn ' + className : 'btn';
			button.textContent = text;
			return button;
		};

		const rememberFocus = () => {
			const active = document.activeElement;
			if (active && active.tagName === 'TEXTAREA' && active.dataset && active.dataset.label !== undefined) {
				focusedDraft = { label: active.dataset.label, start: active.selectionStart, end: active.selectionEnd };
			}
		};

		const restoreFocus = () => {
			if (!focusedDraft) {
				return;
			}
			const target = focusedDraft;
			focusedDraft = null;
			const areas = Array.from(document.querySelectorAll('textarea[data-label]'));
			const area = areas.find(item => item.dataset.label === target.label);
			if (!area) {
				return;
			}
			area.focus();
			if (typeof target.start === 'number' && typeof target.end === 'number') {
				try {
					area.setSelectionRange(target.start, target.end);
				} catch (error) {
					// The textarea may already be detached by another update.
				}
			}
		};

		const formatUntil = value => {
			const time = Date.parse(value);
			return Number.isFinite(time) ? new Date(time).toLocaleString() : value;
		};

		const availabilityText = row => {
			if (row.availability === 'available') {
				return 'Available';
			}
			if (row.availability === 'unavailable') {
				return 'Unavailable'
					+ (row.availabilityReason ? ': ' + row.availabilityReason : '')
					+ (row.unavailableUntil ? ' until ' + formatUntil(row.unavailableUntil) : '');
			}
			return 'Availability unknown';
		};

		const renderSummary = () => {
			const on = state.rows.filter(row => row.enabled).length;
			summary.textContent = String(on) + ' on the list · ' + String(state.rows.length - on) + ' off';
			const parts = [state.configured
				? 'Models that appear later stay off until you add them.'
				: 'Default list: the newest Codex Luna and Terra, DeepSeek, Claude, OpenCode and local models; paid API models are off. Your first change fixes the list; models that appear later stay off until you add them.'];
			const fresh = state.rows.filter(row => row.isNew).length;
			if (state.configured && fresh > 0) {
				parts.push(fresh === 1 ? '1 new model is waiting below.' : String(fresh) + ' new models are waiting below.');
			}
			note.textContent = parts.join(' ');
		};

		const chevron = ${embedJson(pageIcon("chevron"))};

		/** The part under a row that edits when to choose the model; only open rows have it. */
		const renderDetails = row => {
			const controls = document.createElement('div');
			controls.className = 'row-controls';

			const field = document.createElement('label');
			field.className = 'field';
			const caption = document.createElement('span');
			caption.textContent = 'Use when';
			const textarea = document.createElement('textarea');
			textarea.maxLength = 300;
			textarea.rows = 3;
			textarea.dataset.label = row.label;
			textarea.value = drafts.has(row.label) ? drafts.get(row.label) : row.useWhen;
			field.appendChild(caption);
			field.appendChild(textarea);
			controls.appendChild(field);

			const actions = document.createElement('div');
			actions.className = 'actions';
			const save = makeButton('Save', 'primary');
			save.disabled = textarea.value === row.useWhen;
			textarea.addEventListener('input', () => {
				drafts.set(row.label, textarea.value);
				save.disabled = textarea.value === row.useWhen;
			});
			save.addEventListener('click', () => {
				drafts.delete(row.label);
				vscode.postMessage({ type: 'change', change: { label: row.label, useWhen: textarea.value } });
			});
			actions.appendChild(save);
			if (row.customUseWhen) {
				const reset = makeButton('Default', '');
				reset.title = 'Restore the provider description';
				reset.addEventListener('click', () => {
					drafts.delete(row.label);
					vscode.postMessage({ type: 'change', change: { label: row.label, useWhen: null } });
				});
				actions.appendChild(reset);
			}
			controls.appendChild(actions);

			if (row.customUseWhen) {
				const hint = document.createElement('div');
				hint.className = 'hint';
				hint.textContent = 'Default: ' + row.defaultUseWhen;
				controls.appendChild(hint);
			}
			const id = document.createElement('div');
			id.className = 'model-id';
			id.textContent = row.id;
			controls.appendChild(id);
			return controls;
		};

		const renderRow = row => {
			const article = document.createElement('article');
			article.className = row.enabled ? 'row' : 'row off';
			article.dataset.search = (row.label + ' ' + row.id).toLowerCase();

			const head = document.createElement('div');
			head.className = 'row-head';

			const checkbox = document.createElement('input');
			checkbox.type = 'checkbox';
			checkbox.className = 'switch';
			checkbox.checked = row.enabled;
			checkbox.title = 'On the list';
			checkbox.setAttribute('aria-label', row.label + ' on the list');
			checkbox.addEventListener('change', () => {
				vscode.postMessage({ type: 'change', change: { label: row.label, enabled: checkbox.checked } });
			});
			head.appendChild(checkbox);

			const name = document.createElement('div');
			name.className = 'row-name';
			const title = document.createElement('div');
			title.className = 'row-title';
			const label = document.createElement('span');
			label.className = 'model-label';
			label.textContent = row.label;
			label.title = row.id;
			title.appendChild(label);
			if (row.isNew) {
				const badge = document.createElement('span');
				badge.className = 'badge accent';
				badge.textContent = 'New';
				title.appendChild(badge);
			}
			// Only a problem gets words; the dot and its tooltip say the rest.
			const availability = document.createElement('span');
			availability.className = 'availability ' + row.availability;
			availability.title = availabilityText(row);
			const availabilityLabel = document.createElement('span');
			availabilityLabel.className = row.availability === 'unavailable' ? '' : 'sr-only';
			availabilityLabel.textContent = availabilityText(row);
			availability.appendChild(availabilityLabel);
			title.appendChild(availability);
			const useWhen = document.createElement('div');
			useWhen.className = 'use-when';
			useWhen.textContent = row.useWhen;
			useWhen.title = row.useWhen;
			useWhen.hidden = openRows.has(row.label);
			name.appendChild(title);
			name.appendChild(useWhen);
			head.appendChild(name);

			const select = document.createElement('select');
			select.setAttribute('aria-label', 'Reasoning of ' + row.label);
			select.title = 'Reasoning';
			const auto = document.createElement('option');
			auto.value = '';
			auto.textContent = row.autoLevel ? 'Auto (' + row.autoLevel + ')' : 'Auto';
			select.appendChild(auto);
			row.levels.forEach(level => {
				const option = document.createElement('option');
				option.value = level.value;
				option.textContent = level.label;
				select.appendChild(option);
			});
			select.value = row.reasoning || '';
			select.disabled = row.levels.length === 0;
			if (select.disabled) {
				select.title = 'This model has no reasoning levels';
			}
			select.addEventListener('change', () => {
				vscode.postMessage({ type: 'change', change: { label: row.label, reasoning: select.value || null } });
			});
			head.appendChild(select);

			const more = makeButton('', 'quiet icon-button row-more');
			more.innerHTML = '<span class="chevron">' + chevron + '</span>';
			more.title = 'When to use this model';
			more.setAttribute('aria-label', 'When to use ' + row.label);
			more.setAttribute('aria-expanded', String(openRows.has(row.label)));
			more.addEventListener('click', () => {
				const open = !openRows.has(row.label);
				more.setAttribute('aria-expanded', String(open));
				useWhen.hidden = open;
				if (open) {
					openRows.add(row.label);
					// Only a click animates: a state update rebuilds the open rows as they are.
					const details = renderDetails(row);
					details.classList.add('reveal');
					article.appendChild(details);
				} else {
					openRows.delete(row.label);
					article.querySelector('.row-controls').remove();
				}
			});
			head.appendChild(more);

			article.appendChild(head);
			if (openRows.has(row.label)) {
				article.appendChild(renderDetails(row));
			}
			return article;
		};

		const renderRows = () => {
			rowsHost.replaceChildren();
			if (state.rows.length === 0) {
				const empty = document.createElement('p');
				empty.className = 'empty';
				empty.textContent = 'No models are available yet.';
				rowsHost.appendChild(empty);
				return;
			}
			const groups = new Map();
			state.rows.forEach(row => {
				let group = groups.get(row.providerLabel);
				if (!group) {
					const section = document.createElement('section');
					section.className = 'group';
					const heading = document.createElement('h2');
					heading.textContent = row.providerLabel;
					const list = document.createElement('div');
					list.className = 'group-rows';
					section.appendChild(heading);
					section.appendChild(list);
					rowsHost.appendChild(section);
					group = { section: section, list: list };
					groups.set(row.providerLabel, group);
				}
				group.list.appendChild(renderRow(row));
			});
		};

		const applyFilter = () => {
			const query = filterInput.value.trim().toLowerCase();
			document.querySelectorAll('#rows .group').forEach(group => {
				let visible = 0;
				group.querySelectorAll('.row').forEach(row => {
					const match = !query || row.dataset.search.indexOf(query) !== -1;
					row.hidden = !match;
					if (match) {
						visible++;
					}
				});
				group.hidden = visible === 0;
			});
		};

		const renderMissing = () => {
			missingRows.replaceChildren();
			missingSection.hidden = state.missing.length === 0;
			state.missing.forEach(entry => {
				const row = document.createElement('div');
				row.className = 'missing-row';
				const label = document.createElement('span');
				label.className = 'model-label';
				label.textContent = entry.label;
				const status = document.createElement('span');
				status.className = 'missing-state';
				status.textContent = entry.enabled ? 'On the list' : 'Off the list';
				const forget = makeButton('Forget', 'danger');
				forget.addEventListener('click', () => {
					vscode.postMessage({ type: 'change', change: { label: entry.label, forget: true } });
				});
				row.appendChild(label);
				row.appendChild(status);
				row.appendChild(forget);
				missingRows.appendChild(row);
			});
		};

		const render = () => {
			const scrollX = window.scrollX;
			const scrollY = window.scrollY;
			rememberFocus();
			renderSummary();
			renderRows();
			applyFilter();
			renderMissing();
			restoreFocus();
			window.scrollTo(scrollX, scrollY);
		};

		filterInput.addEventListener('input', applyFilter);
		document.getElementById('reset').addEventListener('click', () => vscode.postMessage({ type: 'reset' }));
		window.addEventListener('message', event => {
			const message = event.data;
			if (!message || message.type !== 'state' || !message.state) {
				return;
			}
			state = message.state;
			render();
		});
		render();
	</script>
</body>
</html>`;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Shape of the change messages the page may post; anything else is ignored. */
function parseSubagentChange(value: unknown): SubagentModelChange | undefined {
	if (!value || typeof value !== "object") {
		return undefined;
	}
	const raw = value as Record<string, unknown>;
	if (typeof raw.label !== "string" || !raw.label.trim() || raw.label.length > MAX_LABEL_CHARS) {
		return undefined;
	}
	const change: SubagentModelChange = { label: raw.label };
	if (raw.enabled !== undefined) {
		if (typeof raw.enabled !== "boolean") {
			return undefined;
		}
		change.enabled = raw.enabled;
	}
	if (raw.useWhen !== undefined) {
		if (raw.useWhen !== null && typeof raw.useWhen !== "string") {
			return undefined;
		}
		change.useWhen = raw.useWhen;
	}
	if (raw.reasoning !== undefined) {
		if (raw.reasoning !== null && typeof raw.reasoning !== "string") {
			return undefined;
		}
		change.reasoning = raw.reasoning;
	}
	if (raw.forget !== undefined) {
		if (typeof raw.forget !== "boolean") {
			return undefined;
		}
		change.forget = raw.forget;
	}
	return change;
}

export interface SubagentManagerDependencies {
	/** Chat models with their reasoning schemas; the subagent profiles do not carry them. */
	listModels: () => Promise<readonly ModelInfoLike[]>;
}

export class SubagentManagerPanel {
	public static readonly viewType = "llamacpp.subagents";
	private static current: SubagentManagerPanel | undefined;

	private readonly _panel: vscode.WebviewPanel;
	private readonly _dependencies: SubagentManagerDependencies;
	private _models: readonly ModelInfoLike[] = [];

	private constructor(panel: vscode.WebviewPanel, dependencies: SubagentManagerDependencies) {
		this._panel = panel;
		this._dependencies = dependencies;
		followPageAccent(panel);
		// The page renders its list from this state and later state messages, so the HTML is
		// written once and a refresh keeps the scroll position and unsaved drafts.
		this._panel.webview.html = renderSubagentManagerHtml(this._state(), this._panel.webview.cspSource);
		this._panel.webview.onDidReceiveMessage(message => void this._handleMessage(message), undefined);
		this._panel.onDidDispose(() => {
			if (SubagentManagerPanel.current === this) {
				SubagentManagerPanel.current = undefined;
			}
		});
	}

	public static createOrShow(dependencies: SubagentManagerDependencies): void {
		if (SubagentManagerPanel.current) {
			SubagentManagerPanel.current._panel.reveal(vscode.ViewColumn.Active);
			void SubagentManagerPanel.current._refresh();
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			SubagentManagerPanel.viewType,
			"Subagents",
			vscode.ViewColumn.Active,
			{
				enableScripts: true,
				retainContextWhenHidden: true,
			}
		);
		SubagentManagerPanel.current = new SubagentManagerPanel(panel, dependencies);
		void SubagentManagerPanel.current._refresh();
	}

	/**
	 * Pushes the current list. The chat catalog is read again only when the page opens: reading it makes
	 * providers publish their subagent profiles, which calls this again and would loop while the page is open.
	 */
	public static refreshIfOpen(): void {
		SubagentManagerPanel.current?._postState();
	}

	private _state(): SubagentManagerState {
		return buildSubagentManagerState(getSubagentCandidates(), subagentModelSettings(), this._models);
	}

	/** Re-reads the chat catalog, then pushes the state; a failed catalog call keeps the last one. */
	private async _refresh(): Promise<void> {
		try {
			this._models = await this._dependencies.listModels();
		} catch {
			// The page still shows the known rows, only without reasoning levels.
		}
		this._postState();
	}

	private _postState(): void {
		void this._panel.webview.postMessage({ type: "state", state: this._state() });
	}

	private async _handleMessage(message: unknown): Promise<void> {
		if (!message || typeof message !== "object") {
			return;
		}
		const data = message as { type?: unknown; change?: unknown };
		try {
			if (data.type === "change") {
				const change = parseSubagentChange(data.change);
				if (!change) {
					return;
				}
				const next = applySubagentModelChange(subagentModelSettings(), getSubagentCandidates(), change);
				await this._save(next);
				return;
			}
			if (data.type === "reset") {
				const choice = await vscode.window.showWarningMessage(
					"Reset the subagent list to the defaults? Your added and removed models, descriptions and reasoning choices are cleared.",
					{ modal: true },
					"Reset"
				);
				if (choice !== "Reset") {
					return;
				}
				await this._save(undefined);
			}
		} catch (error) {
			void vscode.window.showErrorMessage(`Could not update the subagent list: ${errorText(error)}`);
		}
	}

	/** Writes the setting, then the in-memory copy that the candidates were built from. */
	private async _save(settings: Record<string, unknown> | undefined): Promise<void> {
		await vscode.workspace.getConfiguration(CONFIG_SECTION).update(
			SUBAGENT_SETTINGS_KEY,
			settings && Object.keys(settings).length > 0 ? settings : undefined,
			vscode.ConfigurationTarget.Global
		);
		setSubagentModelSettings(settings ?? {});
		this._postState();
	}
}
