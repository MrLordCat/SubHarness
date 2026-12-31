/**
 * Remote access in a VS Code window: while `llamacpp.remote.enabled` is on, the window connects to the relay,
 * serves its chats marked Remote to linked devices, and shows its state in the status bar and Quick Access.
 * While it is off nothing here touches the network.
 */
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { RemoteChatConnection, RemoteChatNotice, RemoteChatViewer } from "../chat/chat-controller";
import type { HostMessage } from "../chat/shared/protocol";
import { onSubagentModelProfilesChanged } from "../subagent-guidance";
import type { RemoteChatSummary, RemotePluginOffer, RemoteTaskModel } from "./protocol";
import { RemoteAccountView } from "./client-session";
import type { RemoteTaskDecision } from "./chat-host";
import type { RemoteTaskChat, RemoteTaskRequest } from "./chat-protocol";
import { PushSender } from "./push";
import type { RemoteEventTail } from "./diagnostics";
import { RemoteTaskRunner } from "./tasks";
import { readOutbox, readTaskFiles, saveTaskFiles } from "./task-files";
import { readWorkspaceFile } from "./workspace-files";
import { nodividinIssuerOverride, REMOTE_CALLBACK_PATH, registerNodividinAuth, type NodividinAuthProvider } from "./auth";
import { ChannelEndpoint } from "./channel";
import { ChatChannelHost } from "./chat-host";
import { isAccountReset, RemoteConnection, type RemoteConnectionState } from "./connection";
import { formatFingerprint, formatLinkCode, newLinkCode, parseLinkSecret, type DeviceKeys } from "./crypto";
import { blockedOnServer, DeviceDirectory, forgetDeviceKeys, loadDeviceKeys, type DeviceDirectorySnapshot, type KeyStore, type RemoteDevice } from "./devices";
import { LinkError, runLink } from "./linking";
import { PresencePublisher } from "./presence";
import { REMOTE_CLOSE_REASON, REMOTE_FEATURES, REMOTE_PROTOCOL_VERSION, type DeviceIdentity } from "./protocol";
import { cleanAbout, readProjectAbout } from "./project-about";
import {
	isRemoteEnabled, remoteAcceptTasks, remoteProjectDescription, remotePushEnabled, remoteServerUrl, REMOTE_ACCEPT_TASKS_SETTING, REMOTE_ENABLED_SETTING,
	REMOTE_PROJECT_DESCRIPTION_SETTING, REMOTE_SERVER_URL_SETTING,
} from "./settings";

const PROJECT_KEY = "llamacpp.remote.projectKey";
/** relay URL → the account this profile's device keys joined under there. */
const DEVICE_ACCOUNTS_KEY = "llamacpp.remote.deviceAccounts";
/** Devices blocked on nodividin.ee whose revocation this profile already offered, so every window asks once. */
const BLOCKED_OFFERED_KEY = "llamacpp.remote.blockedOffered";
/** This window's remote subagents: open ones and tasks whose report it has not collected (workspace state). */
const REMOTE_SUBAGENTS_KEY = "llamacpp.remote.subagents";
/** How long a task request waits for the user's answer; the sender waits a little longer. */
const TASK_DECISION_MS = 10 * 60_000;
/** Development only: with a loopback relay, connect as this account without signing in. */
const DEV_ACCOUNT_ENV = "SUBHARNESS_REMOTE_DEV_ACCOUNT";

export interface RemoteChatSource {
	connectRemote(viewer: RemoteChatViewer): RemoteChatConnection;
	remoteChats(): Promise<RemoteChatSummary[]>;
	remoteSnapshot(sessionId: string): Promise<HostMessage | undefined>;
	readonly onDidChangeRemoteChats: vscode.Event<void>;
	/** Turn ends, approvals, questions and limits in Remote chats: they become pushes. */
	readonly onRemoteNotice: vscode.Event<RemoteChatNotice>;
	/** The newest chats, shared or not, for another window's task into one of them. */
	taskChats(limit: number): Promise<RemoteTaskChat[]>;
	taskChat(chatId: string): Promise<RemoteTaskChat | undefined>;
	/** Shows a chat in this window's chat view. */
	openSession(sessionId: string): Promise<void>;
}

export interface RemoteServiceDeps {
	context: vscode.ExtensionContext;
	chats: RemoteChatSource;
	version: string;
	/** Models this window runs tasks from other projects with (its subagent models), limited ones marked. */
	taskModels(): RemoteTaskModel[];
	log?: (event: string, data: Record<string, unknown>) => void;
	/** This window's recent Remote events, which another window of the account may read; none without it. */
	events?: RemoteEventTail;
	/** Chat plugins the user of this computer shares with the linked windows. */
	plugins?: {
		shared(): readonly RemotePluginOffer[];
		onDidChangeShared(listener: () => void): { dispose(): void };
		/** Files of a shared one; undefined when it is not shared. */
		pack(id: string): Promise<Array<{ path: string; data: Buffer }> | undefined>;
	};
}

/** A plugin another computer shares, with the way to its files. */
export interface SharedPluginOffer extends RemotePluginOffer {
	from: string;
	fetch(): Promise<Array<{ path: string; data: Buffer }>>;
}

/** What Quick Access shows. */
export interface RemoteStatus {
	enabled: boolean;
	summary: string;
	state: "off" | "connecting" | "signedOut" | "offline" | "refused" | "update" | "pending" | "online";
	account?: string;
	viewers: number;
	devices: number;
	sharedChats: number;
}

interface Live {
	keys: DeviceKeys;
	connection: RemoteConnection;
	directory: DeviceDirectory;
	endpoint: ChannelEndpoint;
	host: ChatChannelHost;
	presence: PresencePublisher;
	push: PushSender;
	projectKey: string;
	/** Other projects' windows, created on the first task or list. */
	account?: RemoteAccountView;
	disposables: Array<{ dispose(): void }>;
	readers: string;
	sharedChats: number;
	/** The user was told once in this session that offline copies are not saved. */
	storageWarned?: boolean;
}

function isLoopback(hostname: string): boolean {
	return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

/** The development account, only for a relay on this machine. */
function devAccount(): string | undefined {
	const name = process.env[DEV_ACCOUNT_ENV]?.trim();
	if (!name || !/^[A-Za-z0-9_.-]{1,64}$/.test(name)) {
		return undefined;
	}
	try {
		return isLoopback(new URL(remoteServerUrl()).hostname) ? name : undefined;
	} catch {
		return undefined;
	}
}

function kindLabel(kind: DeviceIdentity["kind"]): string {
	return kind === "vscode" ? "VS Code" : kind === "mobile" ? "phone" : "browser";
}

function deviceLabel(device: RemoteDevice): string {
	return device.name ?? `Unnamed ${kindLabel(device.identity.kind)}`;
}

/** A window without a folder has no project to work in: it shares its chats, but takes no tasks. */
function taskMode(): ReturnType<typeof remoteAcceptTasks> {
	return (vscode.workspace.workspaceFolders?.length ?? 0) > 0 ? remoteAcceptTasks() : "off";
}

function declinedBy(project: string, answer: "decline" | "timeout"): RemoteTaskDecision {
	return answer === "timeout"
		? { accept: false, reason: `The user in project "${project}" did not answer within 10 minutes.`, code: "timeout" }
		: { accept: false, reason: `The user in project "${project}" declined the task.`, code: "declined" };
}

/** Task files live under the first folder, where the agents' relative paths point. */
function workspaceRoot(): string | undefined {
	const folder = vscode.workspace.workspaceFolders?.[0];
	return folder?.uri.scheme === "file" ? folder.uri.fsPath : undefined;
}

export class RemoteService implements vscode.Disposable {
	private live: Live | undefined;
	/** What this project says it is, as presence carries it. */
	private projectAbout: string | undefined;
	private starting: Promise<void> | undefined;
	private readonly auth: NodividinAuthProvider;
	private readonly statusBar: vscode.StatusBarItem;
	private readonly changed = new vscode.EventEmitter<void>();
	/** Quick Access and the status bar follow this. */
	readonly onDidChange = this.changed.event;
	private readonly offersChanged = new vscode.EventEmitter<void>();
	/** Other computers share other plugins now, or went away. */
	readonly onDidChangePluginOffers = this.offersChanged.event;
	private lastOffers = "[]";
	private readonly disposables: vscode.Disposable[] = [];
	private account: string | undefined;
	private disposed = false;
	/** A revocation offer for blocked devices is on screen. */
	private offeringRevoke = false;
	/** The user was told once in this session that this device waits to be linked. */
	private pendingNotified = false;
	/** Runs subagent tasks in other projects' windows; the chat controller and remote_projects use it. */
	readonly tasks: RemoteTaskRunner;

	/** The nodividin sign-in; the nodividin model provider uses it without turning Remote on. */
	get nodividinAuth(): NodividinAuthProvider {
		return this.auth;
	}

	constructor(private readonly deps: RemoteServiceDeps) {
		const { context } = deps;
		this.tasks = new RemoteTaskRunner({
			account: () => this.accountView(),
			self: () => ({ project: vscode.workspace.name ?? "No folder", machine: os.hostname(), projectKey: this.projectKey() }),
			// Open and unfinished remote subagents survive a reload of this window.
			store: {
				load: () => context.workspaceState.get<unknown>(REMOTE_SUBAGENTS_KEY),
				save: entries => void context.workspaceState.update(REMOTE_SUBAGENTS_KEY, entries),
			},
			readFiles: paths => {
				const root = workspaceRoot();
				return root ? readTaskFiles(root, paths) : Promise.reject(new Error("This window has no local folder open, so it cannot send files with a task."));
			},
			saveReceived: async (taskId, files) => {
				const root = workspaceRoot();
				return root ? saveTaskFiles(root, taskId, "received", files) : [];
			},
			log: (event, data) => this.log(event, data),
		});
		const registered = registerNodividinAuth({
			secrets: context.secrets,
			relayUrl: remoteServerUrl,
			issuer: nodividinIssuerOverride,
			openExternal: uri => vscode.env.openExternal(vscode.Uri.parse(uri)),
			uriScheme: () => vscode.env.uriScheme,
			log: (event, data) => this.log(event, data),
			// Shared by every window of the profile: only one of them may spend the rotating refresh token.
			lockDir: path.join(context.globalStorageUri.fsPath, "nodividin-auth"),
		});
		this.auth = registered.provider;
		this.statusBar = vscode.window.createStatusBarItem("llamacpp.remote", vscode.StatusBarAlignment.Right, 90);
		this.statusBar.name = "SubHarness Remote";
		this.statusBar.command = "llamacpp.remote.menu";
		this.disposables.push(
			registered.registration,
			this.statusBar,
			this.changed,
			this.offersChanged,
			this.auth.onDidChangeSessions(() => {
				void this.refreshAccount();
				void this.sessionChanged();
			}),
			vscode.workspace.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration(REMOTE_SERVER_URL_SETTING)) {
					// Sessions are kept per relay.
					void this.auth.relayChanged().then(() => this.refreshAccount());
				}
				if (event.affectsConfiguration(REMOTE_ENABLED_SETTING) || event.affectsConfiguration(REMOTE_SERVER_URL_SETTING)) {
					void this.apply(true);
				} else if (event.affectsConfiguration(REMOTE_ACCEPT_TASKS_SETTING)) {
					this.live?.presence.changed();
				}
				if (event.affectsConfiguration(REMOTE_PROJECT_DESCRIPTION_SETTING)) {
					void this.refreshAbout();
				}
			}),
			vscode.workspace.onDidGrantWorkspaceTrust(() => this.live?.presence.changed()),
			// The project's name, description and whether it takes tasks follow its folders.
			vscode.workspace.onDidChangeWorkspaceFolders(() => {
				this.live?.presence.changed();
				void this.refreshAbout();
			}),
			vscode.workspace.onDidSaveTextDocument(document => {
				const root = workspaceRoot();
				if (this.live && root && /^(package\.json|readme\.md)$/i.test(path.relative(root, document.uri.fsPath))) {
					void this.refreshAbout();
				}
			}),
			this.tasks,
			vscode.commands.registerCommand("llamacpp.remote.menu", () => this.menu()),
			vscode.commands.registerCommand("llamacpp.remote.toggle", () => this.toggle()),
			vscode.commands.registerCommand("llamacpp.remote.signIn", () => this.signIn()),
			vscode.commands.registerCommand("llamacpp.remote.signOut", () => this.signOut()),
			vscode.commands.registerCommand("llamacpp.remote.linkThisDevice", () => this.linkThisDevice()),
			vscode.commands.registerCommand("llamacpp.remote.linkDevice", () => this.linkDevice()),
			vscode.commands.registerCommand("llamacpp.remote.devices", () => this.devices()),
			vscode.commands.registerCommand("llamacpp.remote.disconnectAll", () => this.disconnectAll()),
			vscode.commands.registerCommand("llamacpp.remote.reconnect", () => this.live?.connection.reconnectNow()),
		);
		void this.refreshAccount();
		void this.apply(false);
	}

	/** Handles `vscode://…/remote/callback`; false for other URIs. */
	handleUri(uri: vscode.Uri): Promise<boolean> {
		return uri.path === REMOTE_CALLBACK_PATH ? this.auth.handleUri(uri) : Promise.resolve(false);
	}

	status(): RemoteStatus {
		const live = this.live;
		const enabled = isRemoteEnabled();
		const state = this.state();
		const summaries: Record<RemoteStatus["state"], string> = {
			off: "Off",
			connecting: "Connecting…",
			signedOut: "Sign in to nodividin",
			offline: "Offline, retrying",
			refused: live && isAccountReset(live.connection.state) ? "Reset on nodividin.ee, reconnect to start again" : "Refused by the relay",
			update: "Update needed",
			pending: "Not linked: click for Link This Device…",
			online: live && live.host.count > 0 ? `Online · ${live.host.count} viewer${live.host.count === 1 ? "" : "s"}` : "Online",
		};
		return {
			enabled, state, summary: summaries[state], ...(this.account ? { account: this.account } : {}),
			viewers: live?.host.count ?? 0,
			devices: live?.directory.current?.devices.filter(device => device.trusted).length ?? 0,
			sharedChats: live?.sharedChats ?? 0,
		};
	}

	/** Text for the remote_projects tool; `project` lists one project in full, `check` pings the windows, `diagnose` reads one's events. */
	describeProjects(project?: string, options?: { check?: boolean; diagnose?: boolean }): Promise<string> {
		return this.tasks.describeProjects(project, options);
	}

	dispose(): void {
		this.disposed = true;
		this.stopLive();
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
	}

	/** Plugins other computers of the account share, from windows that are online now. */
	pluginOffers(): SharedPluginOffer[] {
		const live = this.live;
		const account = live?.account;
		if (!live || !account || !live.connection.online) {
			return [];
		}
		const offers = new Map<string, SharedPluginOffer>();
		for (const machine of account.machines) {
			if (machine.deviceId === live.keys.identity.deviceId) {
				continue;
			}
			for (const project of machine.projects.filter(item => item.online && item.compatible)) {
				for (const plugin of project.plugins) {
					// Every window of a computer names the same plugins; one of them is enough.
					const key = `${machine.deviceId}/${plugin.id}/${plugin.version}`;
					if (!offers.has(key)) {
						offers.set(key, {
							...plugin, from: machine.name,
							fetch: async () => (await account.fetchPlugin(project.ref, plugin.id)).map(file => ({ path: file.path, data: Buffer.from(file.data, "base64") })),
						});
					}
				}
			}
		}
		return [...offers.values()];
	}

	private checkOffers(): void {
		const offers = JSON.stringify(this.pluginOffers());
		if (offers !== this.lastOffers && !this.disposed) {
			this.lastOffers = offers;
			this.offersChanged.fire();
		}
	}

	private state(): RemoteStatus["state"] {
		if (!isRemoteEnabled()) {
			return "off";
		}
		const live = this.live;
		const connection = live?.connection.state;
		if (!live || !connection) {
			return "connecting";
		}
		switch (connection.kind) {
			case "online": return live.directory.current?.selfState === "trusted" ? "online" : live.directory.current ? "pending" : "connecting";
			case "signedOut": return "signedOut";
			case "waiting": return "offline";
			case "stopped": return connection.reason === "update" ? "update" : "refused";
			default: return "connecting";
		}
	}

	/** Starts or stops to match the settings; `restart` reconnects a running session (another relay URL). */
	private async apply(restart: boolean): Promise<void> {
		if (this.disposed) {
			return;
		}
		await this.starting;
		if (!isRemoteEnabled()) {
			if (this.live) {
				this.log("remote.service.stopped", {});
			}
			this.stopLive();
			this.update();
			return;
		}
		if (this.live && !restart) {
			return;
		}
		this.stopLive();
		this.starting = this.startLive().catch(error => {
			this.log("remote.service.start_failed", { message: error instanceof Error ? error.message : String(error) });
			void vscode.window.showErrorMessage(`SubHarness Remote could not start: ${error instanceof Error ? error.message : String(error)}`);
		}).finally(() => { this.starting = undefined; });
		await this.starting;
	}

	private keyStore(): KeyStore {
		const secrets = this.deps.context.secrets;
		return { get: name => Promise.resolve(secrets.get(name)), set: (name, value) => Promise.resolve(secrets.store(name, value)), delete: name => Promise.resolve(secrets.delete(name)) };
	}

	private projectKey(): string {
		const state = this.deps.context.workspaceState;
		let key = state.get<string>(PROJECT_KEY);
		if (!key || !/^[A-Za-z0-9_-]{1,64}$/.test(key)) {
			key = randomUUID();
			void state.update(PROJECT_KEY, key);
		}
		return key;
	}

	/** The account the connection signs in as on the current relay; undefined while signed out. */
	private async currentAccount(): Promise<string | undefined> {
		const dev = devAccount();
		if (dev) {
			return `dev:${dev}`;
		}
		const sessions = await this.auth.getSessions().catch(() => []);
		return sessions[0] ? `nodividin:${sessions[0].account.id}` : undefined;
	}

	private deviceAccounts(): Record<string, string> {
		const stored = this.deps.context.globalState.get<unknown>(DEVICE_ACCOUNTS_KEY);
		return typeof stored === "object" && stored !== null && !Array.isArray(stored)
			? Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
			: {};
	}

	/**
	 * A device id is unique on the relay: keys that joined under one nodividin account are refused (conflict,
	 * 4403) under another. After a switch of accounts this profile gets new keys and is linked in the new account.
	 */
	private async ensureDeviceAccount(): Promise<void> {
		const account = await this.currentAccount();
		const bound = this.deviceAccounts()[remoteServerUrl()];
		if (!account || bound === undefined || bound === account) {
			return;
		}
		this.log("remote.devices.account_changed", {});
		await this.resetDeviceKeys();
		void vscode.window.showInformationMessage("SubHarness Remote: you are signed in to another nodividin account, so this VS Code gets new device keys. Link it from a device of that account.");
	}

	/** New keys on the next start; no relay knows them yet. */
	private async resetDeviceKeys(): Promise<void> {
		await forgetDeviceKeys(this.keyStore());
		await this.deps.context.globalState.update(DEVICE_ACCOUNTS_KEY, undefined);
	}

	/** The relay accepted the keys under the current account. */
	private async bindDeviceAccount(): Promise<void> {
		const account = await this.currentAccount();
		const relay = remoteServerUrl();
		const accounts = this.deviceAccounts();
		if (account && accounts[relay] !== account) {
			await this.deps.context.globalState.update(DEVICE_ACCOUNTS_KEY, { ...accounts, [relay]: account });
		}
	}

	/** A sign-in, sign-out or token refresh: another account needs other keys, a signed-out connection may go on. */
	private async sessionChanged(): Promise<void> {
		const live = this.live;
		if (!live) {
			return;
		}
		const account = await this.currentAccount();
		const bound = this.deviceAccounts()[remoteServerUrl()];
		if (account && bound !== undefined && account !== bound) {
			await this.apply(true);
			return;
		}
		if (this.live?.connection.state.kind === "signedOut") {
			this.live.connection.reconnectNow();
		}
	}

	private async startLive(): Promise<void> {
		const log = (event: string, data: Record<string, unknown>): void => this.log(event, data);
		await this.ensureDeviceAccount();
		const keys = await loadDeviceKeys(this.keyStore(), "vscode", { log });
		if (this.disposed || !isRemoteEnabled()) {
			return;
		}
		const app = `vscode/${this.deps.version}`;
		const connection = new RemoteConnection({
			url: remoteServerUrl(), keys, app, log,
			credentials: {
				credential: async () => {
					const dev = devAccount();
					if (dev) {
						return `oidc.${dev}`;
					}
					const token = await this.auth.accessToken();
					return token ? `oidc.${token}` : undefined;
				},
				refresh: async () => {
					const dev = devAccount();
					if (dev) {
						return `oidc.${dev}`;
					}
					const token = await this.auth.refresh();
					return token ? `oidc.${token}` : undefined;
				},
			},
		});
		const directory = new DeviceDirectory(connection, keys, { log });
		const endpoint = new ChannelEndpoint({ connection, keys, meta: { protocol: REMOTE_PROTOCOL_VERSION, app }, trusts: identity => directory.trusts(identity), log });
		const host = new ChatChannelHost({
			endpoint, controller: this.deps.chats, log, tasks: (task, peer) => this.decideTask(task, peer),
			// A connection check from another window: what this one is and does now, no model involved.
			status: async () => {
				const mode = taskMode();
				const chats = await this.deps.chats.remoteChats().catch(() => []);
				return {
					app, acceptTasks: mode, models: mode === "off" ? 0 : this.deps.taskModels().length,
					running: chats.filter(chat => chat.state !== "idle").length,
				};
			},
			saveTaskFiles: async (taskId, files) => {
				const root = workspaceRoot();
				if (!root) {
					throw new Error("no local folder");
				}
				return saveTaskFiles(root, taskId, "in", files);
			},
			outbox: async taskId => {
				const root = workspaceRoot();
				return root ? readOutbox(root, taskId) : [];
			},
			diagnostics: limit => this.deps.events?.tail(limit) ?? [],
			chats: async limit => taskMode() === "off" ? undefined : this.deps.chats.taskChats(limit),
			openAnyChat: () => taskMode() !== "off",
			plugin: async id => (await this.deps.plugins?.pack(id))?.map(file => ({ path: file.path, data: file.data.toString("base64") })),
			readFile: (target, base) => readWorkspaceFile(target, base, {
				folders: () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === "file").map(folder => folder.uri.fsPath),
				find: async (relative, limit) => (await vscode.workspace.findFiles(`**/${relative}`, "**/{node_modules,.git}/**", limit))
					.filter(uri => uri.scheme === "file").map(uri => uri.fsPath),
			}),
		});
		await this.refreshAbout();
		const projectKey = this.projectKey();
		const push = new PushSender({
			connection, keys, directory, log,
			ref: () => `${keys.identity.deviceId}/${projectKey}`,
			watching: () => host.deviceIds,
			enabled: () => remotePushEnabled() && directory.current?.selfState === "trusted",
		});
		const chats = this.deps.chats;
		const presence = new PresencePublisher({
			connection, directory, keys, log,
			onStorage: problem => this.storageChanged(problem),
			source: {
				projectKey,
				project: () => vscode.workspace.name ?? "No folder",
				machine: () => os.hostname(),
				app,
				chats: async () => {
					const list = await chats.remoteChats();
					if (this.live) {
						this.live.sharedChats = list.length;
					}
					return list;
				},
				acceptTasks: () => taskMode(),
				taskModels: () => taskMode() === "off" ? [] : this.deps.taskModels(),
				taskTargets: () => taskMode() === "off" ? undefined : ["new", "chat"],
				features: () => REMOTE_FEATURES,
				about: () => this.projectAbout,
				plugins: () => this.deps.plugins?.shared() ?? [],
				snapshot: chatId => chats.remoteSnapshot(chatId),
			},
		});
		const live: Live = { keys, connection, directory, endpoint, host, presence, push, projectKey, disposables: [], readers: "", sharedChats: 0 };
		live.disposables.push(
			connection.onState(state => this.onConnectionState(live, state)),
			directory.onDidChange(snapshot => this.onDirectory(live, snapshot)),
			host.onDidChange(() => this.update()),
			chats.onDidChangeRemoteChats(() => presence.changed()),
			onSubagentModelProfilesChanged(() => presence.modelsChanged()),
			...(this.deps.plugins ? [this.deps.plugins.onDidChangeShared(() => presence.modelsChanged())] : []),
			chats.onRemoteNotice(notice => {
				void push.send({ category: notice.category, chatId: notice.sessionId, title: notice.title, text: notice.text });
			}),
		);
		this.live = live;
		this.log("remote.service.started", { dev: devAccount() !== undefined });
		connection.start();
		this.update();
	}

	private stopLive(): void {
		const live = this.live;
		if (!live) {
			return;
		}
		this.live = undefined;
		for (const disposable of live.disposables) {
			disposable.dispose();
		}
		live.account?.dispose();
		live.presence.stop();
		live.host.dispose();
		live.endpoint.dispose();
		live.directory.dispose();
		live.connection.dispose();
		this.checkOffers();
	}

	/** The other projects' windows while this one is online and linked; undefined otherwise. */
	private accountView(): RemoteAccountView | undefined {
		const live = this.live;
		if (!live || !live.connection.online || live.directory.current?.selfState !== "trusted") {
			return undefined;
		}
		if (!live.account) {
			live.account = new RemoteAccountView({
				connection: live.connection, directory: live.directory, endpoint: live.endpoint, keys: live.keys,
				ownProjectKey: live.projectKey, bootstrapDirectory: false, log: (event, data) => this.log(event, data),
			});
			live.account.onDidChange(() => this.checkOffers());
		}
		return live.account;
	}

	/** A task from another project's window: the acceptTasks setting, and in "ask" mode the user, decide. */
	private async decideTask(task: RemoteTaskRequest, peer: DeviceIdentity): Promise<RemoteTaskDecision> {
		const mode = remoteAcceptTasks();
		const project = vscode.workspace.name ?? "this window";
		if (taskMode() === "off" && mode !== "off") {
			return { accept: false, reason: "That VS Code window has no folder open, so it takes no tasks.", code: "tasks_off" };
		}
		if (mode === "off") {
			return { accept: false, reason: `Project "${project}" does not take tasks from other projects (its llamacpp.remote.acceptTasks setting is off).`, code: "tasks_off" };
		}
		if (peer.kind !== "vscode") {
			return { accept: false, reason: "Tasks come only from VS Code windows; a phone or browser opens a chat instead." };
		}
		if (task.chatId) {
			return this.decideChatTask(task, task.chatId, mode, project);
		}
		const model = this.deps.taskModels().find(candidate => candidate.id === task.model);
		if (!model) {
			return { accept: false, reason: `Project "${project}" does not offer the model ${task.model} for tasks.` };
		}
		if (model.limitedUntil && model.limitedUntil > Date.now()) {
			return { accept: false, reason: `${model.label} is at its subscription limit in project "${project}" until ${new Date(model.limitedUntil).toLocaleTimeString()}.` };
		}
		if (mode === "allow") {
			this.log("remote.task.allowed", {});
			return { accept: true, modelId: model.id };
		}
		void this.live?.push.send({ category: "task_request", title: `Task for ${project}`, text: `From ${task.from.project}: ${task.description}`, taskId: task.taskId });
		const answer = await this.askTask(task, `Project "${task.from.project}" on ${task.from.machine} asks this window to run a task with ${model.label}: ${task.description}`);
		this.log("remote.task.asked", { answer });
		return answer === "accept" ? { accept: true, modelId: model.id } : declinedBy(project, answer);
	}

	/** A task into an existing chat: that chat's model, the same setting, and a notice that names the chat. */
	private async decideChatTask(task: RemoteTaskRequest, chatId: string, mode: "ask" | "allow", project: string): Promise<RemoteTaskDecision> {
		const chat = await this.deps.chats.taskChat(chatId);
		if (!chat) {
			return { accept: false, reason: `Project "${project}" has no such chat any more.`, code: "chat_not_found" };
		}
		if (chat.delegated) {
			return { accept: false, reason: `Chat "${chat.title}" in project "${project}" runs a task from another project, so it takes no tasks.`, code: "chat_delegated" };
		}
		if (mode === "allow") {
			this.log("remote.task.allowed", { chat: true });
			void vscode.window.showInformationMessage(`Project "${task.from.project}" added a task to chat "${chat.title}": ${task.description}`, "Open").then(choice => {
				if (choice === "Open") {
					void Promise.resolve(vscode.commands.executeCommand("llamacpp.chat.focus")).catch(() => undefined).then(() => this.deps.chats.openSession(chat.id));
				}
			});
			return { accept: true, modelId: "" };
		}
		void this.live?.push.send({ category: "task_request", title: `Task for ${project}`, text: `From ${task.from.project} into "${chat.title}": ${task.description}`, taskId: task.taskId });
		const answer = await this.askTask(task, `Project "${task.from.project}" wants to add a task to chat "${chat.title}": ${task.description}`);
		this.log("remote.task.asked", { answer, chat: true });
		return answer === "accept" ? { accept: true, modelId: "" } : declinedBy(project, answer);
	}

	/** Accept, Decline or Show Task, until the user answers or 10 minutes pass. */
	private async askTask(task: RemoteTaskRequest, message: string): Promise<"accept" | "decline" | "timeout"> {
		const deadline = Date.now() + TASK_DECISION_MS;
		for (;;) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const choice = await Promise.race([
				vscode.window.showInformationMessage(message, "Accept", "Show Task", "Decline"),
				new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), Math.max(0, deadline - Date.now())); }),
			]).finally(() => clearTimeout(timer));
			if (choice !== "Show Task") {
				return choice === "Accept" ? "accept" : choice === "timeout" ? "timeout" : "decline";
			}
			const document = await vscode.workspace.openTextDocument({ language: "markdown", content: `# ${task.description}\n\nFrom project "${task.from.project}" on ${task.from.machine}\n\n${task.prompt}\n` });
			await vscode.window.showTextDocument(document, { preview: true });
		}
	}

	private onConnectionState(live: Live, state: RemoteConnectionState): void {
		if (this.live !== live) {
			return;
		}
		if (state.kind === "online") {
			void this.bindDeviceAccount().catch(() => undefined);
			void live.directory.bootstrap().then(() => {
				live.presence.reset();
			}, error => this.log("remote.devices.bootstrap_failed", { message: error instanceof Error ? error.message : String(error) }));
		}
		if (state.kind === "stopped" && state.reason === "update") {
			const side = state.need === "update-server" ? "The relay is older than this version of SubHarness." : "Update SubHarness to keep using Remote.";
			void vscode.window.showWarningMessage(`SubHarness Remote: ${side}`);
		}
		if (state.kind === "stopped" && state.reason === "forbidden" && state.code === "conflict") {
			void this.keysOfAnotherAccount();
		}
		if (isAccountReset(state)) {
			void this.accountReset(live);
		} else if (state.kind === "stopped" && state.reason === "forbidden" && state.closeReason === REMOTE_CLOSE_REASON.deviceRevoked) {
			// Revoked by another device or blocked on nodividin.ee while connected, or refused at hello since then.
			void this.revokedHere();
			return;
		}
		this.update();
	}

	/**
	 * The owner reset Remote on nodividin.ee: the relay deleted the account's devices, records and blobs. What this
	 * window knew about them goes too, and it reconnects only when the user says so; the same keys then come back
	 * as a new device of an empty account (the first one links itself).
	 */
	private async accountReset(live: Live): Promise<void> {
		this.log("remote.service.account_reset", {});
		live.account?.dispose();
		live.account = undefined;
		live.directory.forget();
		live.endpoint.dropUntrusted();
		live.readers = "";
		live.presence.reset();
		await this.deps.context.globalState.update(BLOCKED_OFFERED_KEY, undefined);
		this.update();
		const choice = await vscode.window.showWarningMessage(
			"SubHarness Remote was reset on nodividin.ee: its devices, links and offline chats were deleted there. Reconnect to start again; your other devices then have to be linked again.",
			"Reconnect", "Turn Off Remote",
		);
		if (choice === "Reconnect" && this.live === live) {
			live.connection.reconnectNow();
		} else if (choice === "Turn Off Remote") {
			await vscode.workspace.getConfiguration().update(REMOTE_ENABLED_SETTING, false, vscode.ConfigurationTarget.Global);
		}
	}

	/** Offline copies stopped being saved (or work again): the status bar says so, and the first time a message too. */
	private storageChanged(problem: string | undefined): void {
		const live = this.live;
		this.update();
		if (!problem || !live || live.storageWarned) {
			return;
		}
		live.storageWarned = true;
		void vscode.window.showWarningMessage(`SubHarness Remote: offline copies of your shared chats are not saved. ${problem} Your devices still open the chats while this window is online.`);
	}

	/** Devices blocked on nodividin.ee are still trusted by their keys: offer to revoke them, once per device. */
	private async offerRevokeBlocked(live: Live, snapshot: DeviceDirectorySnapshot): Promise<void> {
		if (this.offeringRevoke) {
			return;
		}
		const state = this.deps.context.globalState;
		const offered = state.get<unknown>(BLOCKED_OFFERED_KEY);
		const known = new Set(Array.isArray(offered) ? offered.filter((id): id is string => typeof id === "string") : []);
		const blocked = blockedOnServer(snapshot).filter(device => !known.has(device.identity.deviceId));
		if (blocked.length === 0) {
			return;
		}
		this.offeringRevoke = true;
		try {
			// Claimed before asking, so the profile's other windows do not ask as well.
			await state.update(BLOCKED_OFFERED_KEY, [...known, ...blocked.map(device => device.identity.deviceId)].slice(-200));
			for (const device of blocked) {
				const choice = await vscode.window.showWarningMessage(
					`SubHarness Remote: ${deviceLabel(device)} (${kindLabel(device.identity.kind)}) is blocked on nodividin.ee. The relay no longer lets it in, but your devices still trust its keys. Revoke them?`,
					"Revoke Keys", "Not Now",
				);
				if (choice !== "Revoke Keys" || this.live !== live) {
					continue;
				}
				try {
					await live.directory.revoke(device.identity.deviceId);
					live.endpoint.dropUntrusted();
				} catch (error) {
					void vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error));
				}
			}
		} finally {
			this.offeringRevoke = false;
		}
	}

	/** The relay knows these keys under another account (signed in elsewhere with the same profile, or before this check existed). */
	private async keysOfAnotherAccount(): Promise<void> {
		this.log("remote.devices.conflict", {});
		const choice = await vscode.window.showWarningMessage(
			"SubHarness Remote: this VS Code's device keys belong to another nodividin account. Create new device keys for the account you are signed in to?",
			"Use New Keys",
		);
		if (choice === "Use New Keys") {
			await this.resetDeviceKeys();
			await this.apply(true);
		}
	}

	private onDirectory(live: Live, snapshot: DeviceDirectorySnapshot): void {
		if (this.live !== live) {
			return;
		}
		live.endpoint.dropUntrusted();
		// The relay reports a device the account blocked as revoked, without a signed revocation.
		if (snapshot.trust.selfRevoked || snapshot.selfState === "revoked") {
			void this.revokedHere();
			return;
		}
		const readers = [...snapshot.trust.trusted.keys()].sort().join(",");
		if (readers !== live.readers) {
			live.readers = readers;
			live.presence.reset();
		}
		const self = snapshot.devices.find(device => device.self);
		if (snapshot.selfState === "trusted" && self && !self.name) {
			void live.directory.setName(os.hostname()).catch(error => this.log("remote.devices.name_failed", { message: error instanceof Error ? error.message : String(error) }));
		}
		if (snapshot.selfState === "trusted") {
			// Follows the other windows from now on, so the plugins they share show in the list.
			this.accountView();
			void this.offerRevokeBlocked(live, snapshot).catch(error => this.log("remote.devices.blocked_offer_failed", { message: error instanceof Error ? error.message : String(error) }));
		}
		this.update();
	}

	private async revokedHere(): Promise<void> {
		this.log("remote.service.revoked", {});
		this.stopLive();
		this.update();
		const choice = await vscode.window.showWarningMessage("This VS Code was removed or blocked in your Remote devices. Link it again to use Remote here.", "Link Again", "Turn Off Remote");
		if (choice === "Link Again") {
			await this.resetDeviceKeys();
			await this.apply(true);
			await this.linkThisDevice();
		} else if (choice === "Turn Off Remote") {
			await vscode.workspace.getConfiguration().update(REMOTE_ENABLED_SETTING, false, vscode.ConfigurationTarget.Global);
		}
	}

	private update(): void {
		if (this.disposed) {
			return;
		}
		const status = this.status();
		if (status.state === "online") {
			this.pendingNotified = false;
		}
		if (status.state === "pending" && !this.pendingNotified) {
			this.pendingNotified = true;
			void vscode.window.showInformationMessage(
				"SubHarness Remote: this VS Code is not linked yet. Link it from a device that already works.",
				"Link This Device…",
			).then(choice => {
				if (choice === "Link This Device…") {
					void this.linkThisDevice();
				}
			});
		}
		const icons: Record<RemoteStatus["state"], string> = {
			off: "", connecting: "$(sync~spin)", signedOut: "$(account)", offline: "$(debug-disconnect)", refused: "$(error)",
			update: "$(warning)", pending: "$(link)", online: "$(broadcast)",
		};
		if (status.state === "off") {
			this.statusBar.hide();
		} else {
			this.statusBar.text = status.state === "online" ? `${icons.online} Remote${status.viewers ? ` ${status.viewers}` : ""}` : `${icons[status.state]} Remote`;
			this.statusBar.tooltip = new vscode.MarkdownString([
				`**SubHarness Remote:** ${status.summary}`,
				status.account ? `Account: ${status.account}` : undefined,
				status.state === "online" ? `${status.sharedChats} shared chat${status.sharedChats === 1 ? "" : "s"} · ${status.devices} linked device${status.devices === 1 ? "" : "s"}` : undefined,
				status.state === "online" && status.sharedChats === 0 ? "No chats shared yet: click ⇅ on a chat in the chat history to share it." : undefined,
				this.live?.presence.storageProblem ? `$(warning) Offline copies of shared chats are not saved: ${this.live.presence.storageProblem}` : undefined,
				"Click for Remote actions.",
			].filter(Boolean).join("\n\n"));
			this.statusBar.backgroundColor = status.state === "refused" || status.state === "update" ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
			this.statusBar.show();
		}
		this.changed.fire();
	}

	private async refreshAccount(): Promise<void> {
		const sessions = await this.auth.getSessions().catch(() => []);
		const label = devAccount() ? `${devAccount()} (development)` : sessions[0]?.account.label;
		if (label !== this.account) {
			this.account = label;
			this.update();
		}
	}

	private async toggle(): Promise<void> {
		await vscode.workspace.getConfiguration().update(REMOTE_ENABLED_SETTING, !isRemoteEnabled(), vscode.ConfigurationTarget.Global);
	}

	private async signIn(): Promise<void> {
		try {
			await this.auth.createSession([]);
			if (!isRemoteEnabled()) {
				await vscode.workspace.getConfiguration().update(REMOTE_ENABLED_SETTING, true, vscode.ConfigurationTarget.Global);
			}
			this.live?.connection.reconnectNow();
		} catch (error) {
			if (!(error instanceof vscode.CancellationError)) {
				void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
			}
		}
	}

	private async signOut(): Promise<void> {
		const sessions = await this.auth.getSessions();
		for (const session of sessions) {
			await this.auth.removeSession(session.id);
		}
		this.live?.connection.reconnectNow();
	}

	private disconnectAll(): void {
		const count = this.live?.host.count ?? 0;
		this.live?.host.disconnectAll();
		this.log("remote.service.disconnect_all", { viewers: count });
	}

	private async menu(): Promise<void> {
		const status = this.status();
		type Item = vscode.QuickPickItem & { run(): unknown };
		const items: Item[] = [];
		const add = (label: string, run: () => unknown, detail?: string): void => { items.push({ label, run, ...(detail ? { detail } : {}) }); };
		if (status.state === "off") {
			add("$(broadcast) Turn On Remote", () => this.toggle(), "Connect this VS Code to the relay so linked devices can open chats marked Remote.");
		}
		if (status.state === "signedOut") {
			add("$(account) Sign In to nodividin", () => this.signIn());
		}
		if (status.state === "pending") {
			add("$(link) Link This Device…", () => this.linkThisDevice(), "Show a code to enter on a device that is already linked.");
		}
		if (status.state === "online") {
			add("$(link) Link Another Device…", () => this.linkDevice(), "Enter the code a new phone, browser or VS Code shows.");
		}
		if (status.state === "online" || status.state === "pending") {
			add("$(device-mobile) Devices…", () => this.devices());
		}
		if (status.viewers > 0) {
			add(`$(debug-disconnect) Disconnect All Viewers (${status.viewers})`, () => this.disconnectAll());
		}
		if (status.state === "offline" || status.state === "refused" || status.state === "update") {
			add("$(refresh) Reconnect", () => this.live?.connection.reconnectNow());
		}
		if (status.account && !devAccount()) {
			add("$(sign-out) Sign Out", () => this.signOut(), status.account);
		}
		if (status.state !== "off") {
			add("$(circle-slash) Turn Off Remote", () => this.toggle());
		}
		add("$(settings-gear) Remote Settings", () => vscode.commands.executeCommand("workbench.action.openSettings", "llamacpp.remote"));
		const picked = await vscode.window.showQuickPick(items, { title: `SubHarness Remote: ${status.summary}`, placeHolder: status.account ?? "Remote actions" });
		await picked?.run();
	}

	/** This device is new: it shows a code, a trusted device enters it and confirms. */
	private async linkThisDevice(): Promise<void> {
		const live = this.live;
		if (!live || !live.connection.online) {
			void vscode.window.showWarningMessage("Remote is not connected yet.");
			return;
		}
		const secret = newLinkCode();
		const code = formatLinkCode(secret.secret);
		const abort = new AbortController();
		await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Link this VS Code", cancellable: true }, async (progress, token) => {
			token.onCancellationRequested(() => abort.abort());
			progress.report({ message: `Enter ${code} on a device that already works: nodividin.ee/remote → Link a device, or another VS Code → Remote → Link Another Device…. The code works for 5 minutes.` });
			try {
				const result = await runLink({
					connection: live.connection, directory: live.directory, keys: live.keys, secret, mode: "open", role: "new", signal: abort.signal,
					log: (event, data) => this.log(event, data),
					onJoined: () => progress.report({ message: "The other device joined." }),
					compare: async comparison => {
						progress.report({ message: `Check that the other device shows ${comparison.slice(0, 3)} ${comparison.slice(3)} and confirm there.` });
						return true;
					},
				});
				void vscode.window.showInformationMessage(`This VS Code is linked through your ${kindLabel(result.peer.kind)}.`);
			} catch (error) {
				this.linkFailed(error);
			}
		});
		this.update();
	}

	/** This device is trusted: the user enters the code a new device shows and confirms the comparison code. */
	private async linkDevice(): Promise<void> {
		const live = this.live;
		if (!live || live.directory.current?.selfState !== "trusted") {
			void vscode.window.showWarningMessage("Link this VS Code first, or wait until Remote is online.");
			return;
		}
		const typed = await vscode.window.showInputBox({
			title: "Link a Device",
			prompt: "Enter the 10-character link code the new device shows (e.g. ABCDE-12345).",
			ignoreFocusOut: true,
			validateInput: value => !value.trim() || parseLinkSecret(value) ? undefined : "Ten letters and digits, as the new device shows them.",
		});
		const secret = typed ? parseLinkSecret(typed) : undefined;
		if (!secret) {
			return;
		}
		const abort = new AbortController();
		await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Linking a device", cancellable: true }, async (_progress, token) => {
			token.onCancellationRequested(() => abort.abort());
			try {
				const result = await runLink({
					connection: live.connection, directory: live.directory, keys: live.keys, secret, mode: "join", role: "trusted", signal: abort.signal,
					log: (event, data) => this.log(event, data),
					compare: async (comparison, peer) => {
						const choice = await vscode.window.showWarningMessage(
							`Link this ${kindLabel(peer.kind)} to your Remote devices?`,
							{
								modal: true,
								detail: `Link only if the new device shows ${comparison.slice(0, 3)} ${comparison.slice(3)}.\n\nA linked device reads your shared chats and acts in them, including approving commands.`,
							},
							"Link",
						);
						return choice === "Link";
					},
				});
				void vscode.window.showInformationMessage(`Linked: ${kindLabel(result.peer.kind)}.`);
			} catch (error) {
				this.linkFailed(error);
			}
		});
		this.update();
	}

	private linkFailed(error: unknown): void {
		if (error instanceof LinkError && error.reason === "cancelled") {
			return;
		}
		this.log("remote.link.failed", { reason: error instanceof LinkError ? error.reason : "error" });
		void vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error));
	}

	private async devices(): Promise<void> {
		const live = this.live;
		if (!live) {
			return;
		}
		const snapshot = await live.directory.refresh().catch(() => live.directory.current);
		if (!snapshot) {
			void vscode.window.showWarningMessage("The device list is not available while Remote is offline.");
			return;
		}
		type Item = vscode.QuickPickItem & { device: RemoteDevice };
		const items: Item[] = snapshot.devices.filter(device => !device.revoked).map(device => ({
			label: `$(${device.identity.kind === "mobile" ? "device-mobile" : device.identity.kind === "web" ? "globe" : "vm"}) ${deviceLabel(device)}`,
			description: [
				kindLabel(device.identity.kind), device.self ? "this device" : undefined, device.trusted ? undefined : "not linked",
				!device.self && device.relayState === "revoked" ? "blocked on nodividin.ee" : undefined,
			].filter(Boolean).join(" · "),
			detail: `Fingerprint ${formatFingerprint(device.fingerprint)} · added ${new Date(device.identity.createdAt).toLocaleDateString()}`,
			device,
		}));
		const picked = await vscode.window.showQuickPick(items, { title: "Remote Devices", placeHolder: "Pick a device to rename or remove it" });
		if (!picked) {
			return;
		}
		const device = picked.device;
		if (device.self) {
			const name = await vscode.window.showInputBox({ title: "Rename This Device", value: device.name ?? os.hostname(), prompt: "Only your linked devices see the name." });
			if (name?.trim()) {
				await live.directory.setName(name).catch(error => vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error)));
				await live.directory.refresh().catch(() => undefined);
			}
			return;
		}
		const choice = await vscode.window.showWarningMessage(
			`Remove ${deviceLabel(device)} from your Remote devices?`,
			{ modal: true, detail: "It is disconnected at once and can no longer read or act on your chats. To use it again, link it anew." },
			"Remove",
		);
		if (choice === "Remove") {
			await live.directory.revoke(device.identity.deviceId).catch(error => vscode.window.showWarningMessage(error instanceof Error ? error.message : String(error)));
			live.endpoint.dropUntrusted();
		}
	}

	/** Reads what the project says it is (the setting, else its package.json or README); presence follows a change. */
	private async refreshAbout(): Promise<void> {
		const setting = remoteProjectDescription();
		const root = workspaceRoot();
		const about = setting ? cleanAbout(setting) : root ? await readProjectAbout(root).catch(() => undefined) : undefined;
		if (about !== this.projectAbout) {
			this.projectAbout = about;
			this.log("remote.presence.about", { chars: about?.length ?? 0, source: setting ? "setting" : "files" });
			this.live?.presence.changed();
		}
	}

	private log(event: string, data: Record<string, unknown>): void {
		this.deps.log?.(event, data);
	}
}
