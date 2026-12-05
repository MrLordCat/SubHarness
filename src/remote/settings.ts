import * as vscode from "vscode";

export const REMOTE_ENABLED_SETTING = "llamacpp.remote.enabled";
export const REMOTE_SERVER_URL_SETTING = "llamacpp.remote.serverUrl";
export const REMOTE_ACCEPT_TASKS_SETTING = "llamacpp.remote.acceptTasks";
export const REMOTE_PUSH_SETTING = "llamacpp.remote.push";
export const REMOTE_PROJECT_DESCRIPTION_SETTING = "llamacpp.remote.projectDescription";
export const DEFAULT_REMOTE_SERVER_URL = "https://remote.nodividin.ee";

export type RemoteAcceptTasks = "off" | "ask" | "allow";

function acceptTasksValue(value: unknown): RemoteAcceptTasks | undefined {
	return value === "off" || value === "ask" || value === "allow" ? value : undefined;
}

/**
 * Tasks from the user's other windows start at once by default. A project may set the mode, but a cloned repository
 * must not open itself to tasks: a workspace "allow" counts only in a trusted workspace.
 */
export function remoteAcceptTasks(): RemoteAcceptTasks {
	const inspected = vscode.workspace.getConfiguration().inspect<string>(REMOTE_ACCEPT_TASKS_SETTING);
	const global = acceptTasksValue(inspected?.globalValue);
	const workspace = acceptTasksValue(inspected?.workspaceValue);
	if (workspace && (workspace !== "allow" || vscode.workspace.isTrusted)) {
		return workspace;
	}
	return global ?? "allow";
}

/** What this project is, in the user's words; empty when the project's own files should say it. */
export function remoteProjectDescription(): string {
	const value = vscode.workspace.getConfiguration().get<string>(REMOTE_PROJECT_DESCRIPTION_SETTING, "");
	return typeof value === "string" ? value.trim() : "";
}

/** Push notifications to linked phones and browsers; a user setting. */
export function remotePushEnabled(): boolean {
	return vscode.workspace.getConfiguration().inspect<boolean>(REMOTE_PUSH_SETTING)?.globalValue !== false;
}

/** Remote access on or off. Only the user setting counts, never a workspace value. */
export function isRemoteEnabled(): boolean {
	return vscode.workspace.getConfiguration().inspect<boolean>(REMOTE_ENABLED_SETTING)?.globalValue === true;
}

/** Relay base URL from the user setting, without a trailing slash; a workspace cannot redirect it. */
export function remoteServerUrl(): string {
	const value = vscode.workspace.getConfiguration().inspect<string>(REMOTE_SERVER_URL_SETTING)?.globalValue;
	const url = typeof value === "string" && value.trim() ? value.trim() : DEFAULT_REMOTE_SERVER_URL;
	return url.replace(/\/+$/, "");
}

/** The setting as the chat controller and the connection read it, with an event when it changes. */
export function createRemoteSetting(): { enabled(): boolean; onDidChange: vscode.Event<void> } & vscode.Disposable {
	const changed = new vscode.EventEmitter<void>();
	const subscription = vscode.workspace.onDidChangeConfiguration(event => {
		if (event.affectsConfiguration(REMOTE_ENABLED_SETTING)) {
			changed.fire();
		}
	});
	return {
		enabled: isRemoteEnabled,
		onDidChange: changed.event,
		dispose: () => {
			subscription.dispose();
			changed.dispose();
		},
	};
}
