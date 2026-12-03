/** The chat UI reads VS Code's theme variables; the client sets them from the dark and light themes of the harness. */
import { HARNESS_FONTS, HARNESS_THEMES } from "../chat/webview/harness-themes";

/** A theme variable name, with or without its `--vscode-` prefix. */
const THEME_KEY = /^(?:--vscode-)?([A-Za-z0-9.-]{1,80})$/;
const THEME_VALUE_MAX = 200;

export function applyTheme(scheme: "light" | "dark", overrides?: Record<string, string>): void {
	const theme = HARNESS_THEMES[scheme === "light" ? "light" : "dark"];
	const root = document.documentElement;
	for (const [key, value] of Object.entries({ ...HARNESS_FONTS, ...theme.colors })) {
		root.style.setProperty(`--vscode-${key}`, value);
	}
	// The host's colours come last so they win over the built-in ones; a hostile value cannot add CSS.
	for (const [key, value] of Object.entries(overrides ?? {})) {
		const name = THEME_KEY.exec(key)?.[1];
		if (!name || typeof value !== "string" || value.length > THEME_VALUE_MAX || /[;{}<]/.test(value)) {
			continue;
		}
		root.style.setProperty(`--vscode-${name}`, value);
	}
	document.body.classList.remove("vscode-dark", "vscode-light");
	document.body.classList.add(theme.kind);
	root.style.colorScheme = scheme;
}
