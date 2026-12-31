import type { ChatPluginTheme } from "../shared/protocol";

/** High-contrast themes are chosen to be readable, so plugins leave them alone. */
const NORMAL = ":not(.vscode-high-contrast, .vscode-high-contrast-light)";
const SELECTORS = { all: `body${NORMAL}`, dark: `body${NORMAL}:not(.vscode-light)`, light: `body.vscode-light${NORMAL}` } as const;
const KINDS = ["all", "dark", "light"] as const;

let applied: { sheet: CSSStyleSheet; source: string } | undefined;

/** Sets the colours of plugins over those of the editor's theme; undefined takes them away. */
export function applyPluginTheme(theme: ChatPluginTheme | undefined): void {
	const source = theme ? JSON.stringify(theme) : "";
	if ((applied?.source ?? "") === source) {
		return;
	}
	if (applied) {
		const { sheet } = applied;
		document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet);
		applied = undefined;
	}
	if (!theme) {
		return;
	}
	const sheet = new CSSStyleSheet();
	for (const kind of KINDS) {
		const rule = sheet.cssRules[sheet.insertRule(`${SELECTORS[kind]} {}`, sheet.cssRules.length)] as CSSStyleRule;
		for (const [name, value] of Object.entries(theme[kind] ?? {})) {
			// setProperty takes one value: nothing in it can start another rule.
			if (/^--(?:vscode|aab)-[\w-]+$/.test(name)) {
				rule.style.setProperty(name, value, "important");
			}
		}
	}
	document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
	applied = { sheet, source };
}
