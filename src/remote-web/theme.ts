/** The chat UI reads VS Code's theme variables; the client sets them from the dark and light themes of the harness. */
import { HARNESS_FONTS, HARNESS_THEMES } from "../chat/webview/harness-themes";

export function applyTheme(scheme: "light" | "dark"): void {
	const theme = HARNESS_THEMES[scheme === "light" ? "light" : "dark"];
	const root = document.documentElement;
	for (const [key, value] of Object.entries({ ...HARNESS_FONTS, ...theme.colors })) {
		root.style.setProperty(`--vscode-${key}`, value);
	}
	document.body.classList.remove("vscode-dark", "vscode-light");
	document.body.classList.add(theme.kind);
	root.style.colorScheme = scheme;
}
