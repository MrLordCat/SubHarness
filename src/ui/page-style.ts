import * as vscode from "vscode";

import { ACCENT_SETTING, readChatAccent } from "../chat/chat-view";

/** Outline icons of the chat's set (src/chat/webview/icons.tsx) that the editor pages use. */
const ICON_PATHS = {
	check: "M3.5 8.5l3 3 6-6.75",
	chevron: "M6 4l4 4-4 4",
	cross: "M4.5 4.5l7 7M11.5 4.5l-7 7",
	exclamation: "M8 3.5v5.5M8 12v.1",
	file: "M4 2h5l3.5 3.5V14H4ZM9 2v3.5h3.5",
	info: "M8 7v4.5M8 4.25v.1",
	pencil: "M3 13l.6-2.6 7-7a1.4 1.4 0 0 1 2 2l-7 7ZM9.5 4.5l2 2",
	pin: "M6 2.5h4l-.5 4 2 2.5h-7l2-2.5ZM8 9v4.5",
	plus: "M8 3.5v9M3.5 8h9",
	retry: "M13 8a5 5 0 1 1-1.5-3.55M13 2.5v3h-3",
	trash: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5",
} as const;

/** Decorative: the control around it carries the accessible name. */
export function pageIcon(name: keyof typeof ICON_PATHS): string {
	return `<svg class="icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="${ICON_PATHS[name]}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

/** Attributes of the page's <html>: the accent choice of the chat applies to the pages as well. */
export function pageHtmlAttributes(): string {
	return `lang="en" data-accent="${readChatAccent()}"`;
}

/** Page script: applies an accent change without a reload, so unsaved input stays. */
export const PAGE_SCRIPT = `
		window.addEventListener('message', event => {
			if (event.data && event.data.type === 'appearance') document.documentElement.dataset.accent = event.data.accent;
		});`;

/** Sends accent changes to an open page until its panel closes. */
export function followPageAccent(panel: vscode.WebviewPanel): void {
	const subscription = vscode.workspace.onDidChangeConfiguration(event => {
		if (event.affectsConfiguration(ACCENT_SETTING)) {
			void panel.webview.postMessage({ type: "appearance", accent: readChatAccent() });
		}
	});
	panel.onDidDispose(() => subscription.dispose());
}

/**
 * The look the editor pages share with the chat (src/chat/webview/chat.css): the theme's
 * background and text, the nodividin accent, thin lines and quiet controls. A page adds only
 * its own layout after this. Element rules use :where(), so any class of a page overrides them.
 */
export const PAGE_STYLE = `
		body {
			--aab-error-text: var(--vscode-errorForeground);
			--aab-warning-text: var(--vscode-editorWarning-foreground, #cca700);
			--aab-success-text: var(--vscode-testing-iconPassed, #73c991);
			--aab-accent-text: var(--vscode-textLink-foreground);
			--aab-radius-s: 4px;
			--aab-radius-m: 6px;
			--aab-radius-l: 10px;
			--aab-line: var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, .35)));
			--aab-hover: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, .2));
			--aab-track: rgba(128, 128, 128, .18);
			--aab-fast: 140ms;
			--aab-normal: 220ms;
			--aab-ease: cubic-bezier(.22, 1, .36, 1);
			box-sizing: border-box;
			margin: 0 auto;
			padding: 28px 24px 48px;
			color: var(--vscode-foreground);
			background: var(--vscode-editor-background);
			font-family: var(--vscode-font-family);
			font-size: var(--vscode-font-size);
			line-height: 1.5;
		}
		body.vscode-light {
			--aab-error-text: color-mix(in srgb, var(--vscode-errorForeground) 72%, black);
			--aab-warning-text: color-mix(in srgb, var(--vscode-editorWarning-foreground, #bf8803) 72%, black);
			--aab-success-text: color-mix(in srgb, var(--vscode-testing-iconPassed, #388a34) 72%, black);
		}
		html[data-accent="nodividin"] body:not(.vscode-high-contrast, .vscode-high-contrast-light) {
			--aab-accent-text: #81bba4;
			--vscode-textLink-foreground: #81bba4;
			--vscode-textLink-activeForeground: #9accb8;
			--vscode-button-background: #507d68;
			--vscode-button-foreground: #ffffff;
			--vscode-button-hoverBackground: #456d5a;
			--vscode-focusBorder: #6aa088;
			--vscode-list-activeSelectionBackground: rgba(80, 125, 104, .34);
			--vscode-list-activeSelectionForeground: var(--vscode-foreground);
			--vscode-progressBar-background: #6aa088;
		}
		html[data-accent="nodividin"] body.vscode-light:not(.vscode-high-contrast, .vscode-high-contrast-light) {
			--aab-accent-text: #3f6654;
			--vscode-textLink-foreground: #3f6654;
			--vscode-textLink-activeForeground: #2f4f40;
			--vscode-focusBorder: #507d68;
			--vscode-list-activeSelectionBackground: rgba(80, 125, 104, .18);
			--vscode-progressBar-background: #507d68;
		}
		*, *::before, *::after { box-sizing: border-box; }
		[hidden], .hidden { display: none !important; }
		h1 { margin: 0 0 4px; font-size: 20px; font-weight: 600; line-height: 1.3; }
		h2 { margin: 0; font-size: 13px; font-weight: 600; }
		.lead, .note { margin: 0 0 18px; color: var(--vscode-descriptionForeground); }
		.icon { flex: 0 0 auto; vertical-align: -2px; }
		code { font-family: var(--vscode-editor-font-family); }
		a { color: var(--vscode-textLink-foreground); }
		:where(button) {
			display: inline-flex; align-items: center; justify-content: center; gap: 6px;
			min-height: 28px; padding: 3px 11px;
			border: 1px solid var(--aab-line); border-radius: var(--aab-radius-m);
			color: var(--vscode-foreground); background: transparent;
			font: inherit; font-size: 12px; cursor: pointer;
			transition: background-color var(--aab-fast) var(--aab-ease), border-color var(--aab-fast) var(--aab-ease), color var(--aab-fast) var(--aab-ease);
		}
		:where(button:hover) { background: var(--aab-hover); }
		:where(button:disabled) { opacity: .5; cursor: default; }
		button.primary { border-color: var(--vscode-contrastBorder, transparent); color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
		button.primary:hover { background: var(--vscode-button-hoverBackground); }
		button.danger:hover { border-color: currentColor; color: var(--aab-error-text); }
		button.quiet { border-color: transparent; color: var(--vscode-descriptionForeground); }
		button.quiet:hover { color: var(--vscode-foreground); }
		button.quiet.danger:hover { color: var(--aab-error-text); }
		button.icon-button { width: 28px; padding: 0; }
		:where(input:not([type=checkbox], [type=range]), textarea, select) {
			width: 100%; min-height: 28px; padding: 4px 8px;
			border: 1px solid var(--vscode-input-border, var(--aab-line)); border-radius: var(--aab-radius-m);
			color: var(--vscode-input-foreground); background: var(--vscode-input-background);
			font: inherit; font-size: 12px;
			transition: border-color var(--aab-fast) var(--aab-ease);
		}
		:where(textarea) { min-height: 64px; line-height: 1.45; resize: vertical; }
		::placeholder { color: var(--vscode-input-placeholderForeground); }
		input[type=checkbox], input[type=range] { accent-color: var(--vscode-progressBar-background, var(--vscode-focusBorder)); }
		input[type=checkbox] { margin: 0; }
		input[type=range] { width: 100%; }
		:where(button, input, select, textarea, a, summary, [tabindex]):focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
		.switch {
			appearance: none; position: relative; flex: 0 0 auto; width: 30px; height: 18px;
			border: 1px solid var(--vscode-descriptionForeground); border-radius: 9px; background: transparent; cursor: pointer;
			transition: background-color var(--aab-normal) var(--aab-ease), border-color var(--aab-normal) var(--aab-ease);
		}
		.switch::before {
			content: ""; position: absolute; top: 3px; left: 3px; width: 10px; height: 10px;
			border-radius: 50%; background: var(--vscode-descriptionForeground);
			transition: translate var(--aab-normal) var(--aab-ease), background-color var(--aab-normal) var(--aab-ease);
		}
		.switch:checked { border-color: var(--vscode-contrastBorder, transparent); background: var(--vscode-button-background); }
		.switch:checked::before { translate: 12px 0; background: var(--vscode-button-foreground); }
		.card { padding: 16px 18px; border: 1px solid var(--aab-line); border-radius: var(--aab-radius-l); }
		.badge {
			display: inline-flex; align-items: center; gap: 4px; padding: 0 8px; border: 1px solid var(--aab-line);
			border-radius: 999px; color: var(--vscode-descriptionForeground); font-size: 11px; line-height: 18px;
		}
		.badge.accent { color: var(--aab-accent-text); }
		.badge.warning { color: var(--aab-warning-text); }
		.empty { padding: 28px 20px; border: 1px dashed var(--aab-line); border-radius: var(--aab-radius-l); color: var(--vscode-descriptionForeground); text-align: center; }
		.chevron { display: inline-flex; color: var(--vscode-descriptionForeground); transition: rotate var(--aab-fast) var(--aab-ease); }
		.open > .chevron, .chevron.open { rotate: 90deg; }
		@media (prefers-reduced-motion: reduce) {
			*, *::before, *::after { animation: none !important; transition: none !important; }
		}
`;
