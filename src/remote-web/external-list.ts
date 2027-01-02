/**
 * The optional embedding API. Its IDs are stable, opaque handles, not credentials.
 * Only the fields mapped below cross the bridge; device identities and connection details do not.
 */
import type { RemoteMachine } from "../remote/client-session";
import type { RemoteConnectionState } from "../remote/connection";
import { groupRemoteList, type RemoteChatTarget } from "../remote/list-groups";

export interface ExternalChat {
	id: string;
	title: string;
	state: "idle" | "running" | "approval" | "question";
	updatedAt: number;
	preview?: { role: "user" | "assistant"; text: string };
	task?: { from: string };
}

export interface ExternalProject {
	id: string;
	name: string;
	online: boolean;
	/** In a list kept from an earlier visit: it was online then. Show it where online projects stand, until the list is current. */
	wasOnline?: true;
	compatible: boolean;
	canManageChats: boolean;
	updatedAt: number;
	chats: ExternalChat[];
}

export interface ExternalMachine {
	id: string;
	name: string;
	online: boolean;
	projects: ExternalProject[];
}

export type ExternalCatalogStatus = "unavailable" | "loading" | "ready" | "stale" | "error";
export type ExternalScreen = "starting" | "loading" | "status" | "link-this-device" | "link-device" | "error" | "empty" | "chat";

export interface ExternalListSnapshot {
	/** Incremented only for incompatible changes to this API. */
	version: 1;
	connection: "starting" | "idle" | "connecting" | "online" | "waiting" | "signedOut" | "stopped" | "error";
	screen: ExternalScreen;
	/** "stale": the last known list, also one kept from an earlier visit, until the connection is up; its chats open already. */
	catalogStatus: ExternalCatalogStatus;
	machines: ExternalMachine[];
	/** Retained during reconnect; chatId is absent while a new chat is being created. */
	selection?: { projectId: string; chatId?: string; creating: boolean };
}

export interface ExternalActionResult {
	ok: boolean;
	reason?: string;
}

export interface ExternalListApi {
	getSnapshot(): ExternalListSnapshot;
	/** Calls the listener immediately, then after changes. Returns an unsubscribe function. */
	subscribe(listener: (snapshot: ExternalListSnapshot) => void): () => void;
	/** Synchronous actions return false if the ID or current state does not allow the operation. */
	openChat(chatId: string): boolean;
	createChat(projectId: string): boolean;
	renameChat(chatId: string, title: string): Promise<ExternalActionResult>;
	deleteChat(chatId: string): Promise<ExternalActionResult>;
	closeChat(): boolean;
	refresh(): Promise<boolean>;
	linkDevice(): boolean;
}

interface Actions {
	openChat(chatId: string): boolean;
	createChat(projectId: string): boolean;
	renameChat(chatId: string, title: string): Promise<ExternalActionResult>;
	deleteChat(chatId: string): Promise<ExternalActionResult>;
	closeChat(): boolean;
	refresh(): Promise<boolean>;
	linkDevice(): boolean;
}

function handle(kind: string, parts: string[]): string {
	const bytes = new TextEncoder().encode(JSON.stringify(parts));
	const encoded = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""));
	return `${kind}:${encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

export const projectHandle = (ref: string): string => handle("p", [ref]);
export const chatHandle = (ref: string, chatId: string): string => handle("c", [ref, chatId]);

/** Management checks compatibility in the account view, so a known older window can return its update reason. */
export function findChat(machines: readonly RemoteMachine[], id: string, forManagement = false): RemoteChatTarget | undefined {
	for (const machine of machines) {
		for (const project of machine.projects) {
			const chat = project.chats.find(item => chatHandle(project.ref, item.id) === id);
			if (chat && (forManagement ? project.online : project.compatible)) {
				return { ref: project.ref, chatId: chat.id, title: chat.title };
			}
		}
	}
	return undefined;
}

export function findNewChatProject(machines: readonly RemoteMachine[], id: string): RemoteChatTarget | undefined {
	for (const machine of machines) {
		const project = machine.projects.find(item => projectHandle(item.ref) === id);
		if (project?.online && project.compatible) {
			return { ref: project.ref, create: true, title: "New chat" };
		}
	}
	return undefined;
}

/** Build an allowlisted copy, ordered like the built-in list. A mixed machine occurs once. */
function catalog(machines: readonly RemoteMachine[]): ExternalMachine[] {
	const groups = groupRemoteList(machines);
	const result = new Map<string, ExternalMachine>();
	for (const machine of [...groups.online, ...groups.offline]) {
		const id = handle("m", [machine.deviceId]);
		let item = result.get(id);
		if (!item) {
			item = { id, name: machine.name, online: machine.online, projects: [] };
			result.set(id, item);
		}
		item.online ||= machine.online;
		for (const project of machine.projects) {
			item.projects.push({
				id: projectHandle(project.ref), name: project.project, online: project.online, ...(project.wasOnline ? { wasOnline: true as const } : {}),
				compatible: project.compatible, canManageChats: project.online && project.compatible && project.features.includes("chat.manage"), updatedAt: project.updatedAt,
				chats: project.chats.map(chat => ({
					id: chatHandle(project.ref, chat.id), title: chat.title, state: chat.state, updatedAt: chat.updatedAt,
					...(chat.preview ? { preview: { role: chat.preview.role, text: chat.preview.text } } : {}),
					...(chat.task ? { task: { from: chat.task.from } } : {}),
				})),
			});
		}
	}
	return [...result.values()];
}

export function listSnapshot(input: {
	connection: RemoteConnectionState;
	selfState: string | undefined;
	catalogStatus: ExternalCatalogStatus;
	machines: readonly RemoteMachine[];
	selection?: { target: RemoteChatTarget; chatId?: string };
	linking: boolean;
}): ExternalListSnapshot {
	const { connection, selfState, catalogStatus, selection, linking } = input;
	const permitted = selfState === "trusted" && (connection.kind === "online" || connection.kind === "connecting" || connection.kind === "waiting");
	// An open chat stays on the screen while the connection comes back: it says so itself and takes no input.
	const screen: ExternalScreen = permitted && selection && !linking && catalogStatus !== "error" ? "chat"
		: connection.kind === "idle" || connection.kind === "connecting" ? "loading"
		: connection.kind !== "online" ? "status"
			: !selfState ? "loading"
				: selfState !== "trusted" ? "link-this-device"
					: linking ? "link-device"
						: catalogStatus === "error" ? "error"
							: catalogStatus !== "ready" ? "loading"
								: selection ? "chat" : "empty";
	return {
		version: 1, connection: connection.kind, screen, catalogStatus,
		machines: permitted ? catalog(input.machines) : [],
		...(selection ? { selection: {
			projectId: projectHandle(selection.target.ref),
			...(selection.chatId ? { chatId: chatHandle(selection.target.ref, selection.chatId) } : {}),
			creating: !selection.chatId,
		} } : {}),
	};
}

const initialSnapshot = (): ExternalListSnapshot => ({
	version: 1, connection: "starting", screen: "starting", catalogStatus: "unavailable", machines: [],
});

/** Keeps startup observable before the client and Preact tree exist. */
export class ExternalListBridge implements ExternalListApi {
	private snapshot = initialSnapshot();
	private readonly listeners = new Set<(snapshot: ExternalListSnapshot) => void>();
	private actions: Actions | undefined;

	getSnapshot(): ExternalListSnapshot {
		return structuredClone(this.snapshot);
	}

	subscribe(listener: (snapshot: ExternalListSnapshot) => void): () => void {
		this.listeners.add(listener);
		try { listener(this.getSnapshot()); } catch { /* A host callback cannot break the client. */ }
		return () => { this.listeners.delete(listener); };
	}

	update(snapshot: ExternalListSnapshot): void {
		if (JSON.stringify(this.snapshot) === JSON.stringify(snapshot)) {
			return;
		}
		this.snapshot = structuredClone(snapshot);
		for (const listener of [...this.listeners]) {
			try { listener(this.getSnapshot()); } catch { /* Other listeners and the client still run. */ }
		}
	}

	setActions(actions: Actions | undefined): void { this.actions = actions; }
	openChat(id: string): boolean { return this.actions?.openChat(id) ?? false; }
	createChat(id: string): boolean { return this.actions?.createChat(id) ?? false; }
	renameChat(id: string, title: string): Promise<ExternalActionResult> {
		return this.actions?.renameChat(id, title) ?? Promise.resolve({ ok: false, reason: "The chat list is not ready." });
	}
	deleteChat(id: string): Promise<ExternalActionResult> {
		return this.actions?.deleteChat(id) ?? Promise.resolve({ ok: false, reason: "The chat list is not ready." });
	}
	closeChat(): boolean { return this.actions?.closeChat() ?? false; }
	refresh(): Promise<boolean> { return this.actions?.refresh() ?? Promise.resolve(false); }
	linkDevice(): boolean { return this.actions?.linkDevice() ?? false; }

	failStartup(): void {
		this.update({ version: 1, connection: "error", screen: "error", catalogStatus: "unavailable", machines: [] });
	}
}
