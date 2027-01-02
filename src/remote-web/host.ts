/**
 * The Host Bridge: what the page or app that hosts the remote client provides (docs/REMOTE.md, «Host Bridge»).
 * Without `window.SubHarnessHost` the client runs as a development page against a relay on this machine:
 * `index.html?relay=http://127.0.0.1:8098&account=alice` signs in as `alice` on the dev relay.
 */

import type { ExternalListApi } from "./external-list";

export interface SubHarnessHost {
	platform: "web" | "ios" | "android";
	getCredential(): Promise<{ kind: "oidc" | "ticket"; value: string }>;
	/** Relay base URL; https://remote.nodividin.ee when absent. */
	relayUrl?: string;
	/** Secure storage; absent in a browser, where the client keeps non-extractable keys in IndexedDB. */
	keyStore?: {
		get(name: string): Promise<string | undefined>;
		set(name: string, value: string): Promise<void>;
		delete(name: string): Promise<void>;
	};
	scanQr?(): Promise<string | undefined>;
	pushToken?(): Promise<{ provider: "expo"; token: string } | { provider: "webpush"; subscription: unknown } | undefined>;
	openExternal(url: string): void;
	locale: string;
	colorScheme: "light" | "dark";
	/**
	 * CSS colour overrides the host lays over the client's theme: keys are VS Code theme variable names without
	 * the `--vscode-` prefix (e.g. "editor-background", "button-background"), or with it; values are CSS values.
	 * Invalid keys and values are skipped.
	 */
	theme?: Record<string, string>;
	onEvent?(listener: (event: { type: "resume" | "pause" | "push"; data?: string }) => void): void;
	/** Opt in before app.js starts. The client calls onReady before starting any asynchronous work. */
	externalChatList?: { onReady(api: ExternalListApi): void };
	/**
	 * Names the signed-in account, opaque and stable. With it a browser keeps the account's last lists (signed records
	 * and ciphertext) in IndexedDB and shows them before it is connected; without it nothing is kept.
	 */
	cacheScope?: string;
	/** Called with the colours (`rgb(…)`) of the client's top and bottom edge whenever they change, for the system bars. */
	setBarColors?(colors: { top: string; bottom: string }): void;
}

declare global {
	interface Window {
		SubHarnessHost?: SubHarnessHost;
	}
}

export const DEFAULT_RELAY_URL = "https://remote.nodividin.ee";

function isLoopback(url: string): boolean {
	try {
		const host = new URL(url).hostname;
		return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
	} catch {
		return false;
	}
}

/** The host the page was given, or the development host; undefined when neither applies. */
export function resolveHost(): SubHarnessHost | undefined {
	if (window.SubHarnessHost) {
		return window.SubHarnessHost;
	}
	const params = new URLSearchParams(location.search);
	const relay = params.get("relay") ?? "";
	const account = params.get("account") ?? "";
	if (!isLoopback(relay) || !/^[A-Za-z0-9_.-]{1,64}$/.test(account)) {
		return undefined;
	}
	const dark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
	return {
		platform: "web",
		relayUrl: relay,
		// The dev relay signs in `oidc.<name>` as account <name>.
		getCredential: async () => ({ kind: "oidc", value: account }),
		openExternal: url => { window.open(url, "_blank", "noopener"); },
		locale: navigator.language,
		colorScheme: dark ? "dark" : "light",
	};
}
