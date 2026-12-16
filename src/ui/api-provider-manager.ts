import { randomBytes } from "node:crypto";
import * as vscode from "vscode";

import {
	DEFAULT_API_PROVIDER_CONTEXT,
	followsSharedContext,
	type ApiProviderDraft,
	type ApiProviderService,
	type ApiProviderSummary,
} from "../api-providers/api-provider-service";
import { API_PROVIDER_PRESETS } from "../api-providers/presets";
import { CONFIG_SECTION, DEFAULT_SERVER_URL } from "../constants";
import { resolveSharedContextLimit } from "../context/provider-handoff";
import {
	formatDeepSeekPeakEffectiveLocal,
	resolveDeepSeekPricingSnapshot,
} from "../deepseek-peak-hours";
import {
	type ProviderDirectory,
	type ProviderStatusEntry,
} from "../providers/provider-directory";
import { normalizeProviderBaseUrl } from "../transport/openai-http";

function esc(value: unknown): string {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function escAttr(value: unknown): string {
	return esc(value).replace(/"/g, "&quot;");
}

function selectOption(value: string, current: string, label: string): string {
	return `<option value="${escAttr(value)}"${value === current ? " selected" : ""}>${esc(label)}</option>`;
}

export interface ProviderManagerAccount {
	label: string;
	email?: string;
	summary: string;
	usage?: string;
}

export interface ProviderManagerLiveData {
	deepSeek?: { balance?: string };
	codex?: { summary?: string; usagePercent?: number; usageReset?: string; accounts?: ProviderManagerAccount[] };
	claude?: { summary?: string; limits?: Array<{ label: string; description: string }>; accounts?: ProviderManagerAccount[] };
}

export interface ProviderManagerExtras {
	local?: { enabled: boolean; endpoint: string };
	deepSeek?: {
		enabled: boolean;
		compactionSummary: boolean;
		balance?: string;
		peakHours: string;
	};
	codex?: {
		enabled: boolean;
		summary?: string;
		usagePercent?: number;
		usageReset?: string;
		accounts?: ProviderManagerAccount[];
	};
	claude?: {
		enabled: boolean;
		summary?: string;
		limits: Array<{ label: string; description: string }>;
		accounts?: ProviderManagerAccount[];
	};
}

export interface ApiProviderManagerRenderState {
	profiles: readonly ApiProviderSummary[];
	providers: readonly ProviderStatusEntry[];
	extras?: ProviderManagerExtras;
	editingId?: string;
	status?: string;
	error?: string;
}

function stateLabelOf(state: string | undefined): string {
	const labels: Record<string, string> = {
		checking: "Checking",
		off: "Off",
		unconfigured: "Not configured",
		online: "Online",
		offline: "Offline",
		unsupported: "Unsupported API",
		paused: "Paused",
	};
	return labels[state ?? "checking"] ?? "—";
}

function renderBuiltinProviders(state: ApiProviderManagerRenderState): string {
	const extras = state.extras ?? {};
	const statusOf = (key: string): ProviderStatusEntry | undefined =>
		state.providers.find(provider => provider.key === key);

	const card = (
		key: string,
		name: string,
		description: string,
		enabled: boolean,
		badges: Array<{ label: string; css?: string }>,
		buttons: Array<{ command: string; label: string; primary?: boolean }>
	): string => {
		const status = statusOf(key);
		return `
		<article class="provider-card${enabled ? "" : " disabled"}">
			<div class="provider-head">
				<div>
					<div class="provider-name">${esc(name)}</div>
					<div class="endpoint">${esc(description)}</div>
				</div>
				<span class="status ${esc(status?.state ?? "checking")}">${stateLabelOf(status?.state)}</span>
			</div>
			${status?.detail ? `<div class="detail ${esc(status.state)}">${esc(status.detail)}</div>` : ""}
			<div class="badges">
				${badges.map(badge => `<span class="${esc(badge.css ?? "")}">${esc(badge.label)}</span>`).join("")}
			</div>
			<div class="actions">
				${buttons.map(button => `<button class="ctrl-btn${button.primary ? " primary" : ""}" data-command="${escAttr(button.command)}" type="button">${esc(button.label)}</button>`).join("")}
			</div>
		</article>`;
	};

	const local = extras.local;
	const deepSeek = extras.deepSeek;
	const codex = extras.codex;
	const claude = extras.claude;
	const multiAccountBadges = (accounts: readonly ProviderManagerAccount[] | undefined): Array<{ label: string }> | undefined => {
		if (!accounts || accounts.length < 2) {
			return undefined;
		}
		return accounts.map(account => ({
			label: [account.label, account.email, account.summary, account.usage]
				.filter((part): part is string => Boolean(part))
				.join(" · "),
		}));
	};

	const cards: string[] = [];
	if (local) {
		cards.push(card("local", "Local LLM", `OpenAI-compatible server · ${local.endpoint}`, local.enabled,
			[{ label: `endpoint ${local.endpoint}` }],
			[
				{ command: "llamacpp.toggleLocalServer", label: local.enabled ? "Disable source" : "Enable source" },
				{ command: "llamacpp.setLocalServerUrl", label: "Set endpoint" },
				{ command: "llamacpp.refreshModels", label: "Refresh Models" },
			]));
	}
	if (deepSeek) {
		const badges = [
			{ label: deepSeek.balance ? `balance ${deepSeek.balance}` : "balance n/a" },
			{ label: deepSeek.peakHours, css: resolveDeepSeekPricingSnapshot().isPeak ? "peak" : "" },
			{ label: `AI summaries ${deepSeek.compactionSummary ? "on (paid)" : "off"}` },
		];
		cards.push(card("deepseek", "DeepSeek", deepSeek.balance ? `API account · ${deepSeek.balance}` : "API account · balance n/a", deepSeek.enabled,
			badges,
			[
				{ command: "llamacpp.toggleDeepSeek", label: deepSeek.enabled ? "Disable source" : "Enable source" },
				{ command: "llamacpp.configureDeepSeek", label: "API key", primary: true },
				{ command: "llamacpp.openContextControl", label: "Context sliders" },
				{ command: "llamacpp.toggleDeepSeekCompactionSummary", label: "Toggle AI summaries" },
			]));
	}
	if (codex) {
		const badges = multiAccountBadges(codex.accounts) ?? [
			{ label: codex.summary ?? "Checking..." },
			...(codex.usagePercent !== undefined
				? [{ label: `${codex.usagePercent}% used${codex.usageReset ? ` · resets ${codex.usageReset}` : ""}` }]
				: []),
		];
		cards.push(card("codex", "Codex", codex.summary ?? "ChatGPT subscription account", codex.enabled,
			badges,
			[
				{ command: "llamacpp.toggleCodexSubscription", label: codex.enabled ? "Disable source" : "Enable source" },
				{ command: "llamacpp.codexSignIn", label: "Sign in", primary: true },
				{ command: "llamacpp.codexShowStatus", label: "Account status" },
				{ command: "llamacpp.codexInstallCli", label: "Install or update CLI" },
			]));
	}

	if (claude) {
		const badges = multiAccountBadges(claude.accounts) ?? [
			{ label: claude.summary ?? "Checking..." },
			...claude.limits.map(limit => ({ label: limit.description.split(" / ")[0] ?? limit.label })),
		];
		cards.push(card("claude", "Claude", claude.summary ?? "Claude Agent SDK subscription", claude.enabled,
			badges,
			[
				{ command: "llamacpp.toggleClaudeSubscription", label: claude.enabled ? "Disable source" : "Enable source" },
				{ command: "llamacpp.claudeSignIn", label: "Sign in", primary: true },
				{ command: "llamacpp.claudeShowStatus", label: "Account status" },
			]));
	}

	return `
		<div class="status-section">
			<div class="section-title">Built-in providers</div>
			${cards.length === 0
				? '<div class="empty">Provider controls appear after the first activation.</div>'
				: cards.join("")}
		</div>
	`;
}

export function renderApiProviderManagerHtml(state: ApiProviderManagerRenderState): string {
	const nonce = randomBytes(16).toString("base64");
	const builtinCards = renderBuiltinProviders(state);
	const editing = state.editingId
		? state.profiles.find(profile => profile.id === state.editingId)
		: undefined;
	const editingIsNew = state.editingId === "new";
	const formVisible = editingIsNew || editing !== undefined;
	const form = formVisible
		? `
		<div class="modal-backdrop">
			<div class="modal" role="dialog" aria-modal="true" aria-label="${editing ? `Edit ${esc(editing.name)}` : "Add API provider"}">
				<div class="modal-head">
					<div class="modal-title">${editing ? `Edit ${esc(editing.name)}` : "Add API provider"}</div>
					<button class="modal-close" id="close-btn" type="button" aria-label="Close">&times;</button>
				</div>
				<div class="modal-body">
				<div class="grid">
				<label>
					<span>Preset</span>
					<select id="provider-preset">
						<option value="">Custom…</option>
						${API_PROVIDER_PRESETS.map(preset => `<option value="${escAttr(preset.id)}">${esc(preset.label)}</option>`).join("")}
					</select>
					<small id="provider-preset-notes">Start from a preset — it fills provider-specific base URL, API format, family and context defaults.</small>
				</label>
				<label>
					<span>Name</span>
					<input id="provider-name" maxlength="80" value="${escAttr(editing?.name ?? "")}" placeholder="OpenRouter, OpenAI, company gateway…" />
				</label>
				<label>
					<span>Base URL</span>
					<input id="provider-url" value="${escAttr(editing?.baseUrl ?? "")}" placeholder="https://openrouter.ai/api/v1" />
				</label>
				<label id="provider-account-wrap" class="hidden">
					<span>Cloudflare Account ID</span>
					<input id="provider-account" placeholder="60aede95d0bccb405ae11145f2da23ed" />
					<small>Replaces {account_id} in the base URL.</small>
				</label>
				<label>
					<span>API format</span>
					<select id="provider-protocol">
						${selectOption("openai", editing?.protocol ?? "openai", "OpenAI-compatible")}
						${selectOption("deepseek", editing?.protocol ?? "openai", "DeepSeek native")}
						${selectOption("llamacpp", editing?.protocol ?? "openai", "llama.cpp")}
											${selectOption("cursor", editing?.protocol ?? "openai", "Cursor SDK (VS Code tools)")}
					</select>
					<small>Controls request fields. Gateways such as OpenRouter normally use OpenAI-compatible.</small>
					<small>Even a llama.cpp endpoint reached through a gateway must keep OpenAI-compatible here; tick the llama.cpp option below to restore native thinking.</small>
				</label>
				<label>
					<span>Model family</span>
					<select id="provider-family">
						${selectOption("auto", editing?.family ?? "auto", "Auto-detect")}
						${selectOption("openai", editing?.family ?? "auto", "OpenAI / GPT")}
						${selectOption("deepseek", editing?.family ?? "auto", "DeepSeek")}
						${selectOption("qwen", editing?.family ?? "auto", "Qwen")}
						${selectOption("llama", editing?.family ?? "auto", "Llama")}
						${selectOption("mistral", editing?.family ?? "auto", "Mistral")}
						${selectOption("gemma", editing?.family ?? "auto", "Gemma")}
						${selectOption("phi", editing?.family ?? "auto", "Phi")}
					</select>
					<small>Controls context/output defaults independently from the API format.</small>
				</label>
				<p class="form-note">The maximum context is discovered from the provider. After saving, choose a smaller working context with the slider on its card.</p>
				<label>
					<span>API key</span>
					<input id="provider-key" type="password" autocomplete="new-password" placeholder="${editing?.hasApiKey ? "Saved — leave blank to keep" : "Optional for keyless endpoints"}" />
					<small>Stored only in VS Code SecretStorage and never displayed again.</small>
				</label>
			</div>
			<div class="form-options">
					<label class="check"><input id="provider-enabled" type="checkbox"${editing?.enabled !== false ? " checked" : ""} /> Enabled</label>
					<label class="check" title="Adds cache_prompt, chat_template_kwargs.enable_thinking and thinking_budget_tokens to every request."><input id="provider-llamacpp-compat" type="checkbox"${editing?.llamaCppCompat ? " checked" : ""} /> llama.cpp server behind this endpoint</label>
					${editing?.hasApiKey ? '<label class="check danger-text"><input id="provider-clear-key" type="checkbox" /> Delete saved API key</label>' : ""}
				</div>
				</div>
				<div class="modal-foot">
					<button id="cancel-btn" type="button">Cancel</button>
					<button id="save-btn" class="primary" type="button">Save provider</button>
				</div>
			</div>
		</div>`
		: "";

	const cards = state.profiles.length === 0
		? '<div class="empty">No custom API providers yet. Add an OpenAI-compatible endpoint to load its models into the VS Code model picker.</div>'
		: state.profiles.map(profile => {
			const maximum = profile.maximumContextLength ?? DEFAULT_API_PROVIDER_CONTEXT;
			const working = Math.min(profile.contextLength ?? maximum, maximum);
			const status = state.providers.find(provider => provider.key === `api-${profile.id}`);
			const statusClass = status ? status.state : (profile.enabled ? "on" : "off");
			const statusLabel = status ? stateLabelOf(status.state) : (profile.enabled ? "Enabled" : "Disabled");
			const detail = status?.detail ?? (profile.enabled ? "Waiting for availability check." : "Disabled in settings.");
			return `
		<article class="provider-card${profile.enabled ? "" : " disabled"}">
			<div class="provider-head">
				<div>
					<div class="provider-name">${esc(profile.name)}</div>
					<div class="endpoint" title="${escAttr(profile.baseUrl)}">${esc(profile.baseUrl)}</div>
				</div>
				<span class="status ${statusClass}">${statusLabel}</span>
			</div>
			<div class="detail ${status ? status.state : ""}">${esc(detail)}</div>
			<div class="badges">
				<span>${esc(profile.protocol)}</span>
				${profile.protocol === "cursor" ? '<span>Cursor SDK · tools run through VS Code Chat</span>' : ""}
				<span>family: ${esc(profile.family)}</span>
				<span>${profile.contextMaximumReported ? "Provider maximum" : "Fallback context"}: ${maximum.toLocaleString("en-US")}</span>
				${profile.llamaCppCompat ? '<span title="Sends cache_prompt, enable_thinking and thinking_budget_tokens.">llama.cpp fields</span>' : ""}
				<span class="${profile.hasApiKey ? "key-set" : ""}">${profile.hasApiKey ? "key saved" : "no key"}</span>
			</div>
			${followsSharedContext(profile) ? `<div class="context-control">
				<label>Working context: <output>Shared · ${Math.min(resolveSharedContextLimit(), maximum).toLocaleString("en-US")}</output></label>
				<small>${esc(profile.name)} follows the shared working context of Codex, Claude and Coco. Change it in Provider Context (Quick Access → Models & Context → Context → Shared Context).</small>
			</div>` : `<div class="context-control">
				<label>Working context: <output id="context-value-${escAttr(profile.id)}">${profile.contextLength === undefined ? "Auto · " : ""}${working.toLocaleString("en-US")}</output>
				<input class="working-context" data-id="${escAttr(profile.id)}" type="range" min="4096" max="${maximum}" step="1" value="${working}" style="width:100%" /></label>
				${profile.contextMaximumReported ? "" : '<small>The API has not reported its maximum; the slider uses a safe fallback.</small>'}
				<button class="context-auto" data-id="${escAttr(profile.id)}" type="button">Use automatic context</button>
			</div>`}
			<div class="actions">
				<button class="toggle-btn" data-id="${escAttr(profile.id)}" data-enabled="${profile.enabled}" type="button">${profile.enabled ? "Disable" : "Enable"}</button>
				<button class="edit-btn" data-id="${escAttr(profile.id)}" type="button">Edit</button>
				<button class="delete-btn danger" data-id="${escAttr(profile.id)}" type="button">Delete</button>
			</div>
		</article>`;
		}).join("");

	const onlineCount = state.providers.filter(provider => provider.state === "online").length;
	const sourceCount = state.providers.length;

	return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8" />
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
	<meta name="viewport" content="width=device-width, initial-scale=1.0" />
	<title>Providers Manager</title>
	<style>
		:root { color-scheme: light dark; }
		body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 20px; max-width: 1000px; margin: 0 auto; }
		h1 { font-size: 24px; margin: 0; }
		.subtitle { color: var(--vscode-descriptionForeground); margin: 7px 0 18px; line-height: 1.5; }
		.toolbar, .provider-head, .actions, .form-options { display: flex; align-items: center; gap: 8px; }
		.toolbar { justify-content: space-between; margin-bottom: 16px; flex-wrap: wrap; }
		button, input, select { font: inherit; }
		button { border: 1px solid var(--vscode-button-border, transparent); background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); padding: 6px 11px; border-radius: 3px; cursor: pointer; }
		button:hover { background: var(--vscode-button-secondaryHoverBackground); }
		button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
		button.primary:hover { background: var(--vscode-button-hoverBackground); }
		button.danger { color: var(--vscode-errorForeground); }
		.notice { border-left: 3px solid var(--vscode-textLink-foreground); background: var(--vscode-textBlockQuote-background); padding: 10px 12px; margin-bottom: 18px; line-height: 1.45; }
		.provider-card { border: 1px solid var(--vscode-panel-border); background: var(--vscode-sideBar-background); border-radius: 10px; padding: 16px; margin-bottom: 12px; transition: border-color .15s ease, box-shadow .15s ease; }
		.provider-card:hover { border-color: var(--vscode-textLink-foreground); box-shadow: 0 2px 12px rgba(0, 0, 0, 0.14); }
		.provider-card.disabled { opacity: .68; }
		.provider-head { justify-content: space-between; gap: 18px; }
		.hidden { display: none; }
		.invalid { border-color: #e51400 !important; outline: 1px solid #e51400; }
		.provider-name { font-weight: 600; font-size: 15px; }
		.endpoint { color: var(--vscode-descriptionForeground); margin-top: 4px; overflow-wrap: anywhere; }
		.detail { color: var(--vscode-descriptionForeground); margin-top: 4px; font-size: 12px; line-height: 1.4; overflow-wrap: anywhere; }
		.detail.offline, .detail.unsupported { color: var(--vscode-errorForeground); }
		.badges span { border: 1px solid var(--vscode-panel-border); border-radius: 999px; padding: 2px 9px; font-size: 12px; white-space: nowrap; background: var(--vscode-textBlockQuote-background, transparent); }
		.status { display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--vscode-panel-border); border-radius: 999px; padding: 3px 10px; font-size: 12px; font-weight: 500; white-space: nowrap; }
		.status::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
		.status.on, .key-set, .status.online { color: var(--vscode-testing-iconPassed); }
		.status.off, .status.unconfigured, .status.checking { color: var(--vscode-descriptionForeground); }
		.status.offline, .status.unsupported { color: var(--vscode-errorForeground); }
		.context-control { margin: 12px 0; padding: 10px; border: 1px solid var(--vscode-widget-border); border-radius: 4px; }
		.context-control label, .context-control small { display: block; margin-bottom: 8px; }
		.context-control small, .form-note { color: var(--vscode-descriptionForeground); }
		.status.paused { color: var(--vscode-charts-yellow, #e2c08d); }
		.status-section { margin-bottom: 20px; }
		.status-section .provider-card { margin-bottom: 8px; }
		.badges { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0; }
		.section-title { font-weight: 600; font-size: 13px; letter-spacing: .04em; text-transform: uppercase; color: var(--vscode-descriptionForeground); margin-bottom: 14px; display: flex; align-items: center; gap: 8px; }
		.section-title::before { content: ''; width: 4px; height: 14px; border-radius: 2px; background: var(--vscode-textLink-foreground); flex-shrink: 0; }
		.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 13px; }
		label > span { display: block; margin-bottom: 6px; font-size: 12px; font-weight: 600; }
		input, select { box-sizing: border-box; width: 100%; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border); padding: 8px 10px; border-radius: 6px; transition: border-color .12s ease, box-shadow .12s ease; }
		input:focus, select:focus { outline: none; border-color: var(--vscode-focusBorder); box-shadow: 0 0 0 1px var(--vscode-focusBorder); }
		small { display: block; color: var(--vscode-descriptionForeground); margin-top: 5px; line-height: 1.35; }
		.form-options { margin: 14px 0; flex-wrap: wrap; }
		.check { display: inline-flex; align-items: center; gap: 6px; }
		.check input { width: auto; }
		.danger-text, .error { color: var(--vscode-errorForeground); }
		.message { min-height: 20px; margin: 8px 0; }
		.success { color: var(--vscode-testing-iconPassed); }
		.empty { border: 1px dashed var(--vscode-panel-border); color: var(--vscode-descriptionForeground); padding: 24px; text-align: center; border-radius: 6px; }
		.modal-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45); display: flex; align-items: flex-start; justify-content: center; padding: 40px 16px; z-index: 100; overflow-y: auto; }
		.modal { background: var(--vscode-sideBar-background); border: 1px solid var(--vscode-panel-border); border-radius: 12px; width: 100%; max-width: 620px; box-shadow: 0 16px 48px rgba(0, 0, 0, 0.4); }
		.modal-head { display: flex; align-items: center; justify-content: space-between; padding: 16px 20px; border-bottom: 1px solid var(--vscode-panel-border); }
		.modal-title { font-size: 17px; font-weight: 600; }
		.modal-close { background: transparent; border: none; font-size: 24px; line-height: 1; color: var(--vscode-descriptionForeground); cursor: pointer; padding: 0 4px; }
		.modal-close:hover { color: var(--vscode-foreground); }
		.modal-body { padding: 20px; }
		.modal-foot { display: flex; justify-content: flex-end; gap: 10px; padding: 14px 20px; border-top: 1px solid var(--vscode-panel-border); }
		code { font-family: var(--vscode-editor-font-family); }
	</style>
</head>
<body>
	<h1>Providers Manager</h1>
	<p class="subtitle">One place for every model source: Local LLM, DeepSeek, Codex, Claude, and custom API endpoints.</p>
	<div class="notice"><strong>Availability is checked automatically.</strong> HTTP sources are probed every 5 minutes; subscription states refresh on their own. Offline providers are hidden from Quick Access and their reason is shown here.</div>
	<div class="toolbar">
		<div>${sourceCount > 0 ? `<strong>${onlineCount}</strong> of ${sourceCount} sources online` : `${state.profiles.length} custom provider${state.profiles.length === 1 ? "" : "s"} configured`}</div>
		<div class="actions">
			<button id="refresh-models-btn" type="button">Refresh Models</button>
			<button id="recheck-btn" type="button">Recheck availability</button>
			<button id="add-btn" class="primary" type="button">Add provider</button>
		</div>
	</div>
	<div class="message ${state.error ? "error" : "success"}">${esc(state.error ?? state.status ?? "")}</div>
	${builtinCards}
	<div class="status-section">
		<div class="section-title">Custom API providers</div>
		<div id="providers">${cards}</div>
	</div>
	${form}
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		document.getElementById('add-btn').addEventListener('click', () => vscode.postMessage({ type: 'new' }));
		document.getElementById('refresh-models-btn').addEventListener('click', () => vscode.postMessage({ type: 'refreshModels' }));
		document.getElementById('recheck-btn').addEventListener('click', () => vscode.postMessage({ type: 'recheck' }));
		document.querySelectorAll('.edit-btn').forEach(button => button.addEventListener('click', () => vscode.postMessage({ type: 'edit', id: button.dataset.id })));
		document.querySelectorAll('.delete-btn').forEach(button => button.addEventListener('click', () => vscode.postMessage({ type: 'delete', id: button.dataset.id })));
		document.querySelectorAll('.toggle-btn').forEach(button => button.addEventListener('click', () => vscode.postMessage({
			type: 'toggle',
			id: button.dataset.id,
			enabled: button.dataset.enabled !== 'true',
		})));
		document.querySelectorAll('.ctrl-btn').forEach(button => button.addEventListener('click', () => vscode.postMessage({
			type: 'runCommand',
			command: button.dataset.command,
		})));
		const cancel = document.getElementById('cancel-btn');
		if (cancel) cancel.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
		const closeBtn = document.getElementById('close-btn');
		if (closeBtn) closeBtn.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
		const backdrop = document.querySelector('.modal-backdrop');
		if (backdrop) backdrop.addEventListener('click', (event) => {
			if (event.target === backdrop) {
				vscode.postMessage({ type: 'cancel' });
			}
		});
		const presets = ${JSON.stringify(API_PROVIDER_PRESETS)};
		const presetSelect = document.getElementById('provider-preset');
		if (presetSelect) {
			presetSelect.addEventListener('change', () => {
				const preset = presets.find(candidate => candidate.id === presetSelect.value);
				if (!preset) {
					return;
				}
				document.getElementById('provider-url').value = preset.baseUrl;
				document.getElementById('provider-protocol').value = preset.protocol;
				document.getElementById('provider-family').value = preset.family;
				const notes = document.getElementById('provider-preset-notes');
				if (notes) {
					notes.textContent = preset.notes;
				}
				syncAccountField();
			});
		}
		const urlInput = document.getElementById('provider-url');
		const accountWrap = document.getElementById('provider-account-wrap');
		const accountInput = document.getElementById('provider-account');
		const syncAccountField = () => {
			if (!accountWrap || !accountInput) {
				return;
			}
			accountWrap.classList.toggle('hidden', !urlInput.value.includes('{account_id}'));
		};
		const markInvalid = (element, valid) => {
			if (!element) {
				return;
			}
			element.classList.toggle('invalid', !valid);
		};
		document.querySelectorAll('.working-context').forEach(input => {
			input.addEventListener('input', () => {
				document.getElementById('context-value-' + input.dataset.id).textContent = Number(input.value).toLocaleString('en-US');
			});
			input.addEventListener('change', () => vscode.postMessage({ type: 'context', id: input.dataset.id, contextLength: Number(input.value) }));
		});
		document.querySelectorAll('.context-auto').forEach(button => {
			button.addEventListener('click', () => vscode.postMessage({ type: 'context', id: button.dataset.id, contextLength: null }));
		});
		if (urlInput) {
			urlInput.addEventListener('input', syncAccountField);
			syncAccountField();
			const save = document.getElementById('save-btn');
			if (save) save.addEventListener('click', () => {
				const nameValue = document.getElementById('provider-name').value.trim();
				const urlValue = urlInput.value.trim();
				let validUrl = true;
				try {
					new URL(urlValue);
				} catch {
					validUrl = false;
				}
				markInvalid(document.getElementById('provider-name'), nameValue.length > 0);
				markInvalid(urlInput, validUrl);
				let accountValue = accountInput ? accountInput.value.trim() : '';
				if (urlValue.includes('{account_id}')) {
					markInvalid(accountInput, accountValue.length > 0);
				}
				if (!nameValue || !validUrl || (urlValue.includes('{account_id}') && !accountValue)) {
					return;
				}
				vscode.postMessage({
					type: 'save',
					provider: {
						id: ${editing ? JSON.stringify(editing.id) : "undefined"},
						name: nameValue,
						baseUrl: accountValue ? urlValue.split('{account_id}').join(accountValue) : urlValue,
						protocol: document.getElementById('provider-protocol').value,
						family: document.getElementById('provider-family').value,
						llamaCppCompat: document.getElementById('provider-llamacpp-compat').checked,
						enabled: document.getElementById('provider-enabled').checked,
					},
					apiKey: document.getElementById('provider-key').value,
					clearApiKey: document.getElementById('provider-clear-key')?.checked === true,
				});
			});
		}
	</script>
</body>
</html>`;
}

interface ApiProviderManagerMessage {
	type?: string;
	contextLength?: number | null;
	id?: string;
	enabled?: boolean;
	command?: string;
	provider?: ApiProviderDraft;
	apiKey?: string;
	clearApiKey?: boolean;
}

export class ApiProviderManagerPanel {
	static readonly viewType = "llamacpp.apiProviders";
	private static current: ApiProviderManagerPanel | undefined;

	private editingId: string | undefined;
	private status: string | undefined;
	private error: string | undefined;
	private renderSequence = 0;
	private readonly disposables: vscode.Disposable[] = [];

	/** Re-renders the panel unless the user is editing a provider form. */
	private readonly renderUnlessEditing = (): void => {
		// A full DOM replacement would discard typed form values, so external
		// status/model events must not rebuild the panel while the form is open.
		// The form's own save/cancel handlers render.
		if (!this.editingId) {
			void this.render();
		}
	};

	private constructor(
		private readonly panel: vscode.WebviewPanel,
		private readonly service: ApiProviderService,
		private readonly directory: ProviderDirectory,
		private readonly refreshModels: () => void,
		private readonly getExtras?: () => ProviderManagerLiveData
	) {
		this.disposables.push(
			this.service.onDidChange(this.renderUnlessEditing),
			this.service.onDidChangeContext(this.renderUnlessEditing),
			this.directory.onDidChange(this.renderUnlessEditing),
			this.panel.webview.onDidReceiveMessage(message => void this.handleMessage(message)),
			this.panel.onDidDispose(() => {
				ApiProviderManagerPanel.current = undefined;
				for (const disposable of this.disposables) {
					disposable.dispose();
				}
			})
		);
		void this.render();
	}

	static createOrShow(
		service: ApiProviderService,
		directory: ProviderDirectory,
		refreshModels: () => void,
		getExtras?: () => ProviderManagerLiveData
	): void {
		if (ApiProviderManagerPanel.current) {
			ApiProviderManagerPanel.current.panel.reveal(vscode.ViewColumn.Active);
			ApiProviderManagerPanel.current.renderUnlessEditing();
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			ApiProviderManagerPanel.viewType,
			"SubHarness · Providers Manager",
			vscode.ViewColumn.Active,
			{
				enableScripts: true,
				enableFindWidget: true,
				retainContextWhenHidden: true,
			}
		);
		ApiProviderManagerPanel.current = new ApiProviderManagerPanel(panel, service, directory, refreshModels, getExtras);
	}

	static refreshIfOpen(): void {
		void ApiProviderManagerPanel.current?.renderUnlessEditing();
	}

	private async handleMessage(message: unknown): Promise<void> {
		if (!message || typeof message !== "object") {
			return;
		}
		const data = message as ApiProviderManagerMessage;
		this.error = undefined;
		this.status = undefined;
		try {
			switch (data.type) {
				case "new":
					this.editingId = "new";
					// The form must appear; the tail render below skips while editing.
					await this.render();
					break;
				case "edit":
					this.editingId = String(data.id ?? "");
					await this.render();
					break;
				case "cancel":
					this.editingId = undefined;
					break;
				case "toggle":
					await this.service.setEnabled(String(data.id ?? ""), data.enabled === true);
					this.status = data.enabled ? "Provider enabled." : "Provider disabled.";
					this.refreshModels();
					// Render even while a form is open: the tail render is skipped
					// while editing, and the list must not show stale cards.
					await this.render();
					break;
				case "context":
					if (data.contextLength === undefined) { throw new Error("Working context is missing."); }
					await this.service.setWorkingContextLength(String(data.id ?? ""), data.contextLength);
					this.status = data.contextLength === null ? "Working context is automatic." : "Working context updated.";
					this.refreshModels();
					break;
				case "delete": {
					const profile = this.service.get(String(data.id ?? ""));
					if (!profile) {
						throw new Error("The API provider no longer exists.");
					}
					const confirmation = await vscode.window.showWarningMessage(
						`Delete API provider "${profile.name}" and its saved key?`,
						{ modal: true },
						"Delete"
					);
					if (confirmation !== "Delete") {
						this.status = "Deletion cancelled.";
						break;
					}
					await this.service.remove(profile.id);
					if (this.editingId === profile.id) {
						this.editingId = undefined;
					}
					this.status = `Deleted ${profile.name}.`;
					this.refreshModels();
					// Render even while a form is open so a deleted card never
					// stays visible until the next external event.
					await this.render();
					break;
				}
				case "save": {
					if (!data.provider) {
						throw new Error("Provider data is missing.");
					}
					// Users often paste the full chat endpoint. Strip it so probing
					// appends /v1/models (and requests /chat/completions) to a clean base.
					data.provider = {
						...data.provider,
						baseUrl: normalizeProviderBaseUrl(data.provider.baseUrl ?? ""),
					};
					const profile = await this.service.upsert(data.provider, {
						apiKey: data.apiKey,
						clearApiKey: data.clearApiKey,
					});
					this.editingId = undefined;
					this.status = `Saved ${profile.name}.`;
					this.refreshModels();
					break;
				}
				case "refreshModels":
					this.refreshModels();
					this.status = "Model catalogs are refreshing.";
					break;
				case "recheck":
					// An explicit recheck probes the local server even while it is backing off.
					this.directory.resetLocalProbeBackoff();
					await this.directory.recheck();
					this.status = "Provider availability rechecked.";
					break;
				case "runCommand": {
					const command = String(data.command ?? "").trim();
					if (!command || !command.startsWith("llamacpp.")) {
						throw new Error("Unknown provider action.");
					}
					await vscode.commands.executeCommand(command);
					this.status = "Action executed.";
					break;
				}
				default:
					return;
			}
		} catch (error) {
			this.error = error instanceof Error ? error.message : String(error);
		}
		// A full rebuild would discard typed form values. refreshModels/recheck/
		// runCommand keep the form open, so only render when not editing.
		if (!this.editingId) {
			await this.render();
		}
	}

	private buildExtras(): ProviderManagerExtras {
		const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
		const localEnabled = config.get<boolean>("enableLocalServer", true) !== false;
		const localEndpoint = String(config.get("localServerUrl", DEFAULT_SERVER_URL) ?? DEFAULT_SERVER_URL);
		const deepSeekEnabled = config.get<boolean>("enableDeepSeek", true) !== false;
		const deepSeekCompactionSummary = config.get<boolean>("deepSeekCompactionSummary", false) === true;
		const codexEnabled = config.get<boolean>("enableCodexSubscription", true) !== false;
		const claudeEnabled = config.get<boolean>("enableClaudeSubscription", true) !== false;
		const live = this.getExtras?.() ?? {};
		const pricing = resolveDeepSeekPricingSnapshot();
		const peakHours = pricing.state === "flat"
			? `Peak billing starts ${formatDeepSeekPeakEffectiveLocal()} (local)`
			: pricing.isPeak
				? `Peak · 2× price · until ${pricing.nextTransitionLocal} (local)`
				: `Off-peak · ½ price · next peak ${pricing.nextTransitionLocal} (local)`;
		return {
			local: { enabled: localEnabled, endpoint: localEndpoint },
			deepSeek: {
				enabled: deepSeekEnabled,
				compactionSummary: deepSeekCompactionSummary,
				balance: live.deepSeek?.balance,
				peakHours,
			},
			codex: {
				enabled: codexEnabled,
				summary: live.codex?.summary,
				usagePercent: live.codex?.usagePercent,
				usageReset: live.codex?.usageReset,
				accounts: live.codex?.accounts,
			},
			claude: {
				enabled: claudeEnabled,
				summary: live.claude?.summary,
				limits: live.claude?.limits ?? [],
				accounts: live.claude?.accounts,
			},
		};
	}

	private async render(): Promise<void> {
		const sequence = ++this.renderSequence;
		const profiles = await this.service.listSummaries();
		if (sequence !== this.renderSequence) {
			return;
		}
		this.panel.webview.html = renderApiProviderManagerHtml({
			profiles,
			providers: this.directory.list(),
			extras: this.buildExtras(),
			editingId: this.editingId,
			status: this.status,
			error: this.error,
		});
	}
}
