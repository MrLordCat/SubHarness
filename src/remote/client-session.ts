/**
 * The remote client's view of the account: machines → projects → chats, online from presence and offline from
 * the directory blobs, and the chat a viewer opens. Imports nothing from Node or VS Code, so the web client and
 * the extension tests share it.
 */
import type { HostMessage, WebviewMessage } from "../chat/shared/protocol";
import type { ChannelEndpoint } from "./channel";
import { RemoteChatClient } from "./chat-client";
import { RemoteRequestError, type RelayEvent, type RemoteConnection } from "./connection";
import { openSealed, type DeviceKeys } from "./crypto";
import type { DeviceDirectory, DeviceListFrame } from "./devices";
import { getBlobPatiently } from "./presence";
import {
	isObject, isSealedBlob, parsePluginOffers, parseRelayFrame, REMOTE_MIN_PROTOCOL_VERSION, REMOTE_PROTOCOL_VERSION, type RemotePluginOffer,
	remoteFeatures, type DeviceIdentity, type PresenceDescriptor, type PresenceEntry, type RemoteChatSummary, type RemoteFeature, type RemoteTaskModel,
	type RelayFrame, type RemoteTaskTarget, type SealedBlob,
} from "./protocol";
import type { RemoteFileAnswer, RemotePluginFile, RemoteTaskRequest } from "./chat-protocol";

type Listener<T> = (value: T) => void;

/** How long a window has to answer subscribe or newChat on a fresh channel. */
const ATTACH_TIMEOUT_MS = 20_000;
/** A file of up to 1 MiB comes back over the relay; a window that does not know file.read stays silent. */
const FILE_READ_TIMEOUT_MS = 20_000;
/** A plugin has up to 5 MiB, and the relay carries about that much in a second. */
const PLUGIN_TIMEOUT_MS = 60_000;
const NO_ANSWER = "The window did not answer. Try again.";
/** A task waits for the other window's user to accept it (that window gives up after 10 minutes). */
const TASK_DECISION_TIMEOUT_MS = 11 * 60_000;
/**
 * After a reconnect an open chat continues on its channel when the relay was heard this recently: the window keeps
 * the channel of a viewer that left for two minutes.
 */
const RESUME_WITHIN_MS = 100_000;
/** How long the window may take to answer on a resumed channel before the chat is opened anew. */
const RESUME_ANSWER_MS = 2_000;
/** Blobs asked for at once; the relay queues up to 16 downloads per connection. */
const PARALLEL_DOWNLOADS = 10;
/** A device storage that does not answer must not hold up the lists. */
const CACHE_READ_MS = 1_000;

export interface RemoteProject {
	/** `<deviceId>/<projectKey>`: the directory blob key, stable across restarts. */
	ref: string;
	deviceId: string;
	projectKey: string;
	project: string;
	machine: string;
	app: string;
	protocol: number;
	online: boolean;
	/** Only in the list kept on the device, until the relay lists the windows: it was online when the list was kept. */
	wasOnline?: true;
	/** The window's endpoint while it is online. */
	endpointId?: string;
	/** Both sides speak a common protocol version; otherwise the older side has to be updated. */
	compatible: boolean;
	chats: RemoteChatSummary[];
	acceptTasks: PresenceDescriptor["acceptTasks"];
	taskModels: RemoteTaskModel[];
	/** What the project says it is: its setting, package.json or README. */
	about?: string;
	/** Where its window takes tasks; without "chat" (before 2.2.3) only into new chats. */
	taskTargets: RemoteTaskTarget[];
	/** What its window can do, listed or known from its version: ask only for these. */
	features: RemoteFeature[];
	/** Chat plugins its user shares. */
	plugins: RemotePluginOffer[];
	/** When the window connected (online) or last wrote its directory (offline), epoch ms. */
	updatedAt: number;
}

export interface RemoteMachine {
	deviceId: string;
	/** The device name, else the host name the window reports. */
	name: string;
	online: boolean;
	projects: RemoteProject[];
}

/** Checks a decrypted descriptor; bounded strings, known enums. */
export function parsePresenceDescriptor(text: string): PresenceDescriptor | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	const isText = (field: unknown, max = 200): field is string => typeof field === "string" && field.length <= max;
	if (!isObject(value) || !isText(value.projectKey, 64) || !isText(value.project) || !isText(value.machine) || !isText(value.app, 64)
		|| typeof value.protocol !== "number" || !Array.isArray(value.chats) || !Array.isArray(value.taskModels)
		|| (value.acceptTasks !== "off" && value.acceptTasks !== "ask" && value.acceptTasks !== "allow")) {
		return undefined;
	}
	const states = new Set(["idle", "running", "approval", "question"]);
	const chats = (value.chats as unknown[]).filter((chat): chat is RemoteChatSummary => isObject(chat) && isText(chat.id, 64) && isText(chat.title, 500)
		&& typeof chat.state === "string" && states.has(chat.state) && typeof chat.updatedAt === "number").slice(0, 500).map(chat => {
		const preview: unknown = chat.preview;
		const task: unknown = chat.task;
		const validTask = isObject(task) && typeof task.from === "string" && task.from.length >= 1 && task.from.length <= 200;
		const validPreview = isObject(preview) && (preview.role === "user" || preview.role === "assistant")
			&& typeof preview.text === "string" && preview.text.length <= 280 && Array.from(preview.text).length <= 140 && !/[\r\n]/.test(preview.text);
		return {
			id: chat.id, title: chat.title, state: chat.state, updatedAt: chat.updatedAt,
			...(validPreview ? { preview: { role: preview.role as "user" | "assistant", text: preview.text as string } } : {}),
			...(validTask ? { task: { from: task.from as string } } : {}),
		};
	});
	const taskModels = (value.taskModels as unknown[]).filter((model): model is RemoteTaskModel => isObject(model) && isText(model.id) && isText(model.label)).slice(0, 100);
	const about = isText(value.about, 300) && value.about.trim() ? value.about.trim() : undefined;
	const taskTargets = Array.isArray(value.taskTargets)
		? [...new Set((value.taskTargets as unknown[]).filter((target): target is RemoteTaskTarget => target === "new" || target === "chat"))]
		: [];
	// A newer window may list features this build does not know yet; they are kept and ignored.
	const features = Array.isArray(value.features)
		? (value.features as unknown[]).filter((feature): feature is string => isText(feature, 40)).slice(0, 64)
		: undefined;
	const plugins = parsePluginOffers(value.plugins);
	return {
		projectKey: value.projectKey, project: value.project, machine: value.machine, app: value.app, protocol: value.protocol,
		chats, acceptTasks: value.acceptTasks, taskModels, ...(about ? { about } : {}), ...(taskTargets.length > 0 ? { taskTargets } : {}),
		...(features ? { features } : {}), ...(plugins.length > 0 ? { plugins } : {}),
	};
}

/** The relay refused this request; a relay without blobs answers every blob.* like this. */
function isForbidden(error: unknown): boolean {
	return error instanceof RemoteRequestError && error.code === "forbidden";
}

function errorCode(error: unknown): string {
	return error instanceof RemoteRequestError ? error.code : "unknown";
}

/**
 * Where a client keeps its last lists on the device, to show them before it is connected: one text per account.
 * It holds what the relay stores too, signed records and ciphertext, which only this device's keys open.
 */
export interface RemoteListCache {
	read(): Promise<string | undefined>;
	write(text: string | undefined): Promise<void>;
}

export interface RemoteAccountOptions {
	connection: RemoteConnection;
	directory: DeviceDirectory;
	endpoint: ChannelEndpoint;
	keys: DeviceKeys;
	/** A VS Code window lists the other projects: its own project (this device, this key) stays out. */
	ownProjectKey?: string;
	/** False when the owner bootstraps the device directory itself after each connect (the VS Code window does). */
	bootstrapDirectory?: boolean;
	cache?: RemoteListCache;
	log?: (event: string, data: Record<string, unknown>) => void;
}

interface OnlineEntry {
	entry: PresenceEntry;
	descriptor?: PresenceDescriptor;
}

/** A directory blob as the relay or the device's storage holds it. */
interface StoredCopy {
	key: string;
	writer: string;
	updatedAt: number;
	sealed: string;
}

/** The cached lists; undefined when the text is from another version or damaged. */
function parseStoredLists(text: string): { devices: DeviceListFrame; copies: StoredCopy[]; online: string[] } | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isObject(value) || value.v !== 1 || typeof value.devices !== "string" || !Array.isArray(value.copies)) {
		return undefined;
	}
	const devices = parseRelayFrame(value.devices);
	if (devices?.t !== "devices") {
		return undefined;
	}
	const copies = (value.copies as unknown[]).filter((copy): copy is StoredCopy => isObject(copy) && typeof copy.key === "string"
		&& typeof copy.writer === "string" && typeof copy.updatedAt === "number" && typeof copy.sealed === "string");
	const online = Array.isArray(value.online) ? (value.online as unknown[]).filter((ref): ref is string => typeof ref === "string") : [];
	return { devices, copies, online };
}

async function inParallel<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			await run(items[next++]);
		}
	}));
}

/** Machines, projects and chats of the account; follows presence while the connection is up. */
export class RemoteAccountView {
	private online = new Map<string, OnlineEntry>();
	/** ref → descriptor and blob time from the directory blobs; the blob itself only for the cache. */
	private readonly offline = new Map<string, { descriptor: PresenceDescriptor; updatedAt: number; stored?: StoredCopy }>();
	private readonly listeners = new Set<Listener<RemoteMachine[]>>();
	private readonly subscriptions: Array<{ dispose(): void }> = [];
	private queue: Promise<void> = Promise.resolve();
	/** A load that waits for its turn, and the newest one that runs or waits. */
	private waiting: Promise<void> | undefined;
	private loading: Promise<void> | undefined;
	/** The load after a connect waits for the devices itself: their change needs no other one. */
	private awaitingDevices = false;
	/** The connection (this side's endpoint id) whose windows, and whose offline copies, are listed; or whose load failed. */
	private windowsOn: string | undefined;
	private copiesOn: string | undefined;
	private failedOn: string | undefined;
	private saved: string | undefined;
	/** Projects that were online when the kept list was written; empty once the relay has listed the windows. */
	private wasOnline: ReadonlySet<string> = new Set();
	private current: RemoteMachine[] = [];

	constructor(private readonly options: RemoteAccountOptions) {
		this.subscriptions.push(
			options.connection.onEvent(event => this.onEvent(event)),
			options.connection.onState(state => {
				if (state.kind === "online") {
					this.bootstrap();
				} else {
					this.online.clear();
					if (state.kind === "stopped" || state.kind === "signedOut") {
						this.save(undefined);
					}
				}
				// Open chats follow the connection too.
				this.publish();
			}),
			// Every list of devices (after each connect, link or revocation) can change what this device may read.
			options.directory.onDidChange(() => {
				if (!this.awaitingDevices) {
					this.reload();
				}
			}),
		);
		if (options.connection.online) {
			this.bootstrap();
		}
	}

	/** After every connect: the device list (and, on an empty account, this device as the first), then the lists. */
	private bootstrap(): void {
		if (this.options.bootstrapDirectory === false) {
			this.reload();
			return;
		}
		const state = this.options.connection.state;
		const trusted = state.kind === "online" && state.deviceState === "trusted";
		this.awaitingDevices = trusted;
		const devices = this.options.directory.bootstrap();
		devices.catch(error => this.log("remote.client.bootstrap_failed", { message: error instanceof Error ? error.message : String(error) }));
		if (trusted) {
			this.reload(devices.finally(() => { this.awaitingDevices = false; }));
		}
	}

	private reload(devices?: Promise<unknown>): void {
		this.refresh(devices).catch(error => this.log("remote.client.refresh_failed", { message: error instanceof Error ? error.message : String(error) }));
	}

	get machines(): RemoteMachine[] {
		return this.current;
	}

	get endpoint(): ChannelEndpoint {
		return this.options.endpoint;
	}

	onDidChange(listener: Listener<RemoteMachine[]>): { dispose(): void } {
		this.listeners.add(listener);
		return { dispose: () => { this.listeners.delete(listener); } };
	}

	project(ref: string): RemoteProject | undefined {
		for (const machine of this.current) {
			const found = machine.projects.find(project => project.ref === ref);
			if (found) {
				return found;
			}
		}
		return undefined;
	}

	/** This side's endpoint id while the relay connection is up. */
	get relayEndpoint(): string | undefined {
		const state = this.options.connection.state;
		return state.kind === "online" ? state.endpointId : undefined;
	}

	/** Connected, and the windows that are online now are known. */
	get connected(): boolean {
		return this.relayEndpoint !== undefined && this.windowsOn === this.relayEndpoint;
	}

	/** When the relay was last heard before the current connection, or before it was lost. */
	get lastHeardBefore(): number {
		return this.options.connection.lastHeardBefore;
	}

	/** Whether the lists of this connection can be shown. Without any project it waits for the offline copies as well. */
	get ready(): boolean {
		return this.connected && (this.copiesOn === this.windowsOn || this.current.length > 0);
	}

	/** Resolves once the lists of this connection can be shown; loads them again only when that failed before. */
	settle(): Promise<void> {
		if (this.ready) {
			return Promise.resolve();
		}
		const load = this.loading && this.failedOn !== this.relayEndpoint ? this.loading : this.refresh();
		return new Promise<void>((resolve, reject) => {
			const listener = this.onDidChange(() => {
				if (this.ready) {
					listener.dispose();
					resolve();
				}
			});
			load.then(() => {
				listener.dispose();
				resolve();
			}, error => {
				listener.dispose();
				reject(error);
			});
		});
	}

	/** Shows the lists kept on this device until the relay sends the current ones. Call it before the connection starts. */
	restore(): Promise<void> {
		const task = this.queue.then(() => this.readCache());
		this.queue = task.catch(error => this.log("remote.client.restore_failed", { message: error instanceof Error ? error.message : String(error) }));
		return this.queue;
	}

	/** Lists presence and the directory blobs again, after `devices`; calls before its turn share one load. */
	refresh(devices?: Promise<unknown>): Promise<void> {
		if (this.waiting && !devices) {
			return this.waiting;
		}
		const task: Promise<void> = this.queue.then(() => {
			if (this.waiting === task) {
				this.waiting = undefined;
			}
			return this.load(devices);
		});
		this.waiting = task;
		this.loading = task;
		this.queue = task.catch(() => undefined).then(() => {
			if (this.loading === task) {
				this.loading = undefined;
			}
		});
		return task;
	}

	/** Opens a chat: live while its window is online, else its last snapshot, read-only. */
	openChat(ref: string, chatId: string): RemoteChatView {
		return new RemoteChatView(this, ref, { chatId });
	}

	/** Starts a chat in an online project's window; the view learns the chat id once the window answers. */
	newChat(ref: string): RemoteChatView {
		return new RemoteChatView(this, ref, { create: true });
	}

	/** Renames a shared chat through a short-lived channel. */
	renameChat(ref: string, chatId: string, title: string): Promise<{ ok: true; title?: string } | { ok: false; reason: string }> {
		return this.manageChat(ref, chatId, { action: "rename", title });
	}

	/** Deletes a shared chat through a short-lived channel. */
	deleteChat(ref: string, chatId: string): Promise<{ ok: true; title?: string } | { ok: false; reason: string }> {
		return this.manageChat(ref, chatId, { action: "delete" });
	}

	private async manageChat(ref: string, chatId: string, request: { action: "rename"; title: string } | { action: "delete" }): Promise<{ ok: true; title?: string } | { ok: false; reason: string }> {
		const answer = await this.askWindow(ref, { feature: "chat.manage", since: "2.4.1", timeoutMs: ATTACH_TIMEOUT_MS }, client => request.action === "rename"
			? client.renameChat(chatId, request.title, ATTACH_TIMEOUT_MS)
			: client.deleteChat(chatId, ATTACH_TIMEOUT_MS));
		if (typeof answer === "string") {
			return { ok: false, reason: answer };
		}
		return answer.ok ? { ok: true, ...(answer.title !== undefined ? { title: answer.title } : {}) } : { ok: false, reason: answer.reason || NO_ANSWER };
	}

	/** Brings the files of a plugin shared in an online window; throws with the reason when there are none. */
	async fetchPlugin(ref: string, id: string): Promise<RemotePluginFile[]> {
		const answer = await this.askWindow(ref, { feature: "plugins.share", since: "2.4.5", timeoutMs: PLUGIN_TIMEOUT_MS }, client => client.plugin(id, PLUGIN_TIMEOUT_MS));
		if (typeof answer === "string" || !answer.files) {
			throw new Error(typeof answer === "string" ? answer : answer.reason ?? NO_ANSWER);
		}
		return answer.files;
	}

	/** One request over a channel of its own; a text when there is no answer: the reason. */
	private async askWindow<T extends object>(ref: string, need: { feature: RemoteFeature; since: string; timeoutMs: number }, ask: (client: RemoteChatClient) => Promise<T | undefined>): Promise<T | string> {
		let client: RemoteChatClient | undefined;
		let finished = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const project = this.project(ref);
			if (!project?.online || !project.endpointId) {
				return "Its VS Code window is closed. Open the project there first.";
			}
			if (!project.compatible || !project.features.includes(need.feature)) {
				return `Update SubHarness in that window to ${need.since} or later.`;
			}
			const operation = (async () => {
				const opened = await RemoteChatClient.connect(this.options.endpoint, project.endpointId!);
				if (finished) {
					opened.close();
					return undefined;
				}
				client = opened;
				return ask(opened);
			})();
			const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), need.timeoutMs); });
			return await Promise.race([operation, timeout]) ?? NO_ANSWER;
		} catch {
			return NO_ANSWER;
		} finally {
			finished = true;
			if (timer) { clearTimeout(timer); }
			try { client?.close(); } catch { /* The channel is already gone. */ }
		}
	}

	/** Hands a task to an online project's window; the view follows the chat it starts, or closes with its reason. */
	startTask(ref: string, task: RemoteTaskRequest): RemoteChatView {
		return new RemoteChatView(this, ref, { task });
	}

	dispose(): void {
		for (const subscription of this.subscriptions) {
			subscription.dispose();
		}
		this.listeners.clear();
	}

	/** @internal The sealed snapshot of a chat, for the offline view. */
	async snapshot(ref: string, chatId: string): Promise<HostMessage | undefined> {
		const project = this.project(ref);
		const writer = project && this.writer(project.deviceId);
		if (!writer) {
			return undefined;
		}
		const key = `${ref}/${chatId}`;
		try {
			const sealed = JSON.parse(await getBlobPatiently(this.options.connection, "chat", key)) as SealedBlob;
			const { text } = await openSealed(this.options.keys, sealed, writer, { kind: "chat", key });
			const message: unknown = JSON.parse(text);
			return isObject(message) && message.type === "init" ? message as unknown as HostMessage : undefined;
		} catch (error) {
			this.log("remote.client.snapshot_failed", { message: error instanceof Error ? error.message : String(error) });
			return undefined;
		}
	}

	/** @internal */
	log(event: string, data: Record<string, unknown>): void {
		this.options.log?.(event, data);
	}

	private writer(deviceId: string): DeviceIdentity | undefined {
		return this.options.directory.trustedIdentities().find(identity => identity.deviceId === deviceId);
	}

	/** Everything is asked for at once: on a phone's connection each round trip is most of the wait. */
	private async load(devices?: Promise<unknown>): Promise<void> {
		const connection = this.options.connection;
		const endpoint = this.relayEndpoint;
		this.failedOn = undefined;
		try {
			const windows = connection.request({ t: "presence.list" });
			const copies = connection.request({ t: "blob.list", kind: "directory", prefix: "" });
			// Each is awaited below; until then a lost connection is no unhandled rejection.
			windows.catch(() => undefined);
			copies.catch(() => undefined);
			await devices;
			const listed = await windows;
			const online = listed.t === "presence" ? await Promise.all(listed.endpoints.map(entry => this.readWindow(entry))) : undefined;
			this.assertOn(endpoint);
			if (online) {
				this.online = new Map(online.filter(entry => entry !== undefined).map(entry => [entry.entry.endpointId, entry]));
			}
			this.windowsOn = endpoint;
			this.wasOnline = new Set();
			this.publish();
			await this.loadCopies(copies);
			this.assertOn(endpoint);
			this.copiesOn = endpoint;
			this.publish();
		} catch (error) {
			this.failedOn = endpoint;
			if (error instanceof RemoteRequestError && error.code === "timeout" && this.relayEndpoint === endpoint) {
				// An open chat waits for these lists as well.
				this.reload();
			}
			throw error;
		}
		this.save(this.listsToStore());
	}

	/** Answers of a connection that is gone must not be shown as the state of the current one. */
	private assertOn(endpoint: string | undefined): void {
		if (endpoint === undefined || this.relayEndpoint !== endpoint) {
			throw new RemoteRequestError("closed", "The relay connection closed.");
		}
	}

	/** Directory blobs are best effort: a relay without them still lists the online projects. */
	private async loadCopies(answer: Promise<RelayFrame>): Promise<void> {
		try {
			const blobs = await answer;
			if (blobs.t !== "blobs") {
				return;
			}
			const changed = blobs.items.filter(item => !((this.offline.get(item.key)?.updatedAt ?? -1) >= item.updatedAt));
			await inParallel(changed, PARALLEL_DOWNLOADS, async item => {
				if (!this.writer(item.writer) || !item.key.startsWith(`${item.writer}/`)) {
					return;
				}
				try {
					const sealed = await getBlobPatiently(this.options.connection, "directory", item.key);
					await this.readCopy({ key: item.key, writer: item.writer, updatedAt: item.updatedAt, sealed });
				} catch (error) {
					if (isForbidden(error)) {
						throw error;
					}
					// Written before this device was linked; the window shares it again when it next connects.
					this.log("remote.client.directory_unreadable", { message: error instanceof Error ? error.message : String(error) });
				}
			});
			const listed = new Set(blobs.items.map(item => item.key));
			for (const key of [...this.offline.keys()]) {
				if (!listed.has(key)) {
					this.offline.delete(key);
				}
			}
		} catch (error) {
			// Once per load, and only the code: this repeats on every presence change.
			this.log("remote.client.directory_unavailable", { code: errorCode(error) });
		}
	}

	/** Decrypts a directory blob from the relay or the cache; throws when it does not open. */
	private async readCopy(copy: StoredCopy): Promise<void> {
		const writer = this.writer(copy.writer);
		const sealed: unknown = JSON.parse(copy.sealed);
		if (!writer || !isSealedBlob(sealed)) {
			return;
		}
		const descriptor = parsePresenceDescriptor((await openSealed(this.options.keys, sealed, writer, { kind: "directory", key: copy.key })).text);
		if (descriptor && `${copy.writer}/${descriptor.projectKey}` === copy.key) {
			this.offline.set(copy.key, { descriptor, updatedAt: copy.updatedAt, ...(this.options.cache ? { stored: copy } : {}) });
		}
	}

	private async readCache(): Promise<void> {
		const cache = this.options.cache;
		if (!cache) {
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), CACHE_READ_MS); });
		const text = await Promise.race([cache.read(), late]).finally(() => clearTimeout(timer));
		const stored = text ? parseStoredLists(text) : undefined;
		if (!stored) {
			return;
		}
		await this.options.directory.restore(stored.devices);
		if (this.options.directory.current?.selfState !== "trusted") {
			return;
		}
		this.saved = text;
		if (this.windowsOn === undefined) {
			this.wasOnline = new Set(stored.online);
		}
		await Promise.all(stored.copies.map(copy => this.readCopy(copy).catch(() => undefined)));
		this.publish();
	}

	private listsToStore(): string | undefined {
		const devices = this.options.directory.lastList;
		if (!this.options.cache || !devices || this.options.directory.current?.selfState !== "trusted") {
			return undefined;
		}
		const copies = [...this.offline.values()].flatMap(copy => copy.stored ? [copy.stored] : []);
		const online = this.current.flatMap(machine => machine.projects.filter(project => project.online).map(project => project.ref)).sort();
		return JSON.stringify({ v: 1, devices: JSON.stringify({ ...devices, rid: undefined }), copies, online });
	}

	/** Keeps the lists on this device, or removes them (undefined). */
	private save(text: string | undefined): void {
		if (!this.options.cache || (text === this.saved && text !== undefined)) {
			return;
		}
		this.saved = text;
		this.options.cache.write(text).catch(error => this.log("remote.client.cache_failed", { message: error instanceof Error ? error.message : String(error) }));
	}

	/** An online window with its descriptor when this device can read it; undefined for this connection and for viewers. */
	private async readWindow(entry: PresenceEntry): Promise<OnlineEntry | undefined> {
		// Windows of one VS Code profile share the device keys: only this connection itself stays out.
		if (entry.kind !== "vscode" || entry.endpointId === this.relayEndpoint) {
			return undefined;
		}
		let descriptor: PresenceDescriptor | undefined;
		const writer = this.writer(entry.deviceId);
		if (entry.descriptor && writer) {
			try {
				descriptor = parsePresenceDescriptor((await openSealed(this.options.keys, entry.descriptor, writer, { kind: "presence", key: "" })).text);
			} catch {
				// Sealed before this device was linked: the window seals again for the new reader set.
			}
		}
		return { entry, ...(descriptor ? { descriptor } : {}) };
	}

	private onEvent(event: RelayEvent): void {
		if (event.t === "presence.changed") {
			const endpoint = this.relayEndpoint;
			this.queue = this.queue.then(async () => {
				const entry = await this.readWindow(event.endpoint);
				const opened = entry !== undefined && !this.online.has(entry.entry.endpointId);
				if (entry && this.relayEndpoint === endpoint) {
					this.online.set(entry.entry.endpointId, entry);
				}
				this.publish();
				if (opened && this.copiesOn === this.relayEndpoint && this.relayEndpoint !== undefined) {
					this.save(this.listsToStore());
				}
			}).catch(() => undefined);
		} else if (event.t === "presence.left") {
			this.queue = this.queue.then(() => {
				if (this.online.delete(event.endpointId)) {
					this.publish();
				}
			});
			// The window wrote its directory blob while it ran: list the blobs so that it shows as offline.
			this.reload();
		}
	}

	private build(): RemoteMachine[] {
		const projects = new Map<string, RemoteProject>();
		const ownRef = this.options.ownProjectKey ? `${this.options.keys.identity.deviceId}/${this.options.ownProjectKey}` : undefined;
		for (const { entry, descriptor } of this.online.values()) {
			if (!descriptor) {
				continue;
			}
			const ref = `${entry.deviceId}/${descriptor.projectKey}`;
			if (ref === ownRef) {
				continue;
			}
			const known = projects.get(ref);
			// Two windows of one project: the newer connection wins.
			if (known && known.updatedAt >= entry.since) {
				continue;
			}
			projects.set(ref, this.project0(ref, entry.deviceId, descriptor, true, entry.since, entry.endpointId));
		}
		for (const [ref, { descriptor, updatedAt }] of this.offline) {
			if (!projects.has(ref) && ref !== ownRef) {
				projects.set(ref, { ...this.project0(ref, ref.split("/")[0], descriptor, false, updatedAt), ...(this.wasOnline.has(ref) ? { wasOnline: true as const } : {}) });
			}
		}
		const names = new Map((this.options.directory.current?.devices ?? []).map(device => [device.identity.deviceId, device.name]));
		const machines = new Map<string, RemoteMachine>();
		for (const project of projects.values()) {
			const machine = machines.get(project.deviceId) ?? { deviceId: project.deviceId, name: names.get(project.deviceId) ?? project.machine, online: false, projects: [] };
			machine.projects.push(project);
			machine.online ||= project.online;
			machines.set(project.deviceId, machine);
		}
		const list = [...machines.values()];
		for (const machine of list) {
			machine.projects.sort((a, b) => Number(b.online) - Number(a.online) || a.project.localeCompare(b.project));
		}
		return list.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
	}

	private project0(ref: string, deviceId: string, descriptor: PresenceDescriptor, online: boolean, updatedAt: number, endpointId?: string): RemoteProject {
		return {
			ref, deviceId, projectKey: descriptor.projectKey, project: descriptor.project, machine: descriptor.machine, app: descriptor.app,
			protocol: descriptor.protocol, online, ...(endpointId ? { endpointId } : {}),
			compatible: descriptor.protocol >= REMOTE_MIN_PROTOCOL_VERSION && descriptor.protocol <= REMOTE_PROTOCOL_VERSION,
			chats: [...descriptor.chats].sort((a, b) => b.updatedAt - a.updatedAt), acceptTasks: descriptor.acceptTasks, taskModels: descriptor.taskModels,
			...(descriptor.about ? { about: descriptor.about } : {}),
			taskTargets: descriptor.taskTargets ?? ["new"],
			features: remoteFeatures(descriptor.app, descriptor.features),
			plugins: descriptor.plugins ?? [],
			updatedAt,
		};
	}

	private publish(): void {
		this.current = this.build();
		for (const listener of [...this.listeners]) {
			try {
				listener(this.current);
			} catch (error) {
				this.log("remote.client.listener_failed", { message: error instanceof Error ? error.message : String(error) });
			}
		}
	}
}

export type RemoteChatViewState =
	/** Opening the channel or waiting for the window's answer. */
	| "connecting"
	/** Live: commands reach the window. */
	| "online"
	/** The window is closed: the last snapshot, read-only. */
	| "offline"
	/** The window refused (chat no longer shared, Remote off) or the view was closed. */
	| "closed";

/**
 * One open chat. While its window is online the view holds a channel subscribed to the chat; when the window
 * or this device goes offline it falls back to the snapshot, and reattaches when both are back. Every attach
 * starts with the window's init message, so the chat UI resets to the current state.
 */
export class RemoteChatView {
	private readonly hostListeners = new Set<Listener<HostMessage>>();
	private readonly stateListeners = new Set<Listener<RemoteChatViewState>>();
	private readonly subscriptions: Array<{ dispose(): void }> = [];
	private client: RemoteChatClient | undefined;
	/** The endpoint the client is attached to. */
	private attachedTo: string | undefined;
	/** This device's own endpoint the channel is known to work on; another one after a reconnect. */
	private liveOn: string | undefined;
	private lostTimer: ReturnType<typeof setTimeout> | undefined;
	private attaching = false;
	private shownSnapshot = false;
	private current: RemoteChatViewState = "connecting";
	private id: string | undefined;
	private refusal: string | undefined;
	private disposed = false;
	/** Failed attaches in a row; the pause before the next one grows with it. */
	private failures = 0;
	private retryTimer: ReturnType<typeof setTimeout> | undefined;
	/** Why the window declined the task. */
	private declined: string | undefined;

	constructor(private readonly account: RemoteAccountView, readonly ref: string, private readonly target: { chatId: string } | { create: true } | { task: RemoteTaskRequest }) {
		this.id = "chatId" in target ? target.chatId : undefined;
		this.subscriptions.push(account.onDidChange(() => void this.sync()));
		void this.sync();
	}

	get chatId(): string | undefined {
		return this.id;
	}

	get state(): RemoteChatViewState {
		return this.current;
	}

	/** Why the window refused, when state is closed. */
	get reason(): string | undefined {
		return this.refusal;
	}

	onHost(listener: Listener<HostMessage>): { dispose(): void } {
		this.hostListeners.add(listener);
		return { dispose: () => { this.hostListeners.delete(listener); } };
	}

	onState(listener: Listener<RemoteChatViewState>): { dispose(): void } {
		this.stateListeners.add(listener);
		return { dispose: () => { this.stateListeners.delete(listener); } };
	}

	/**
	 * A text file of the window's workspace that a link in this chat names; undefined when the chat is not live or
	 * the window does not answer (SubHarness there is older than 2.2.3).
	 */
	async readFile(target: string, base?: string): Promise<RemoteFileAnswer | undefined> {
		if (this.current !== "online" || !this.client) {
			return undefined;
		}
		return this.client.readFile(target, base, FILE_READ_TIMEOUT_MS);
	}

	/** Sends a chat command; false when the chat is not live. */
	async command(message: WebviewMessage): Promise<boolean> {
		if (this.current !== "online" || !this.client) {
			return false;
		}
		await this.client.command(message);
		return true;
	}

	close(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		clearTimeout(this.retryTimer);
		clearTimeout(this.lostTimer);
		for (const subscription of this.subscriptions) {
			subscription.dispose();
		}
		this.detach();
		this.setState("closed");
		this.hostListeners.clear();
		this.stateListeners.clear();
	}

	/** Follows the project's state: attach when its window is online, else show the snapshot. */
	private async sync(): Promise<void> {
		if (this.disposed || this.attaching || this.current === "closed") {
			return;
		}
		const relay = this.account.relayEndpoint;
		if (this.client && !this.client.channel.closed && this.liveOn !== relay) {
			if (relay === undefined) {
				this.waitForRelay();
			} else {
				await this.resume(this.client, relay);
			}
			return;
		}
		if (!this.account.connected) {
			// Whether the window is there is not known yet; a chat opened before the first connect stays "connecting".
			return;
		}
		const project = this.account.project(this.ref);
		const endpointId = project?.online && project.compatible ? project.endpointId : undefined;
		if (endpointId && endpointId === this.attachedTo && this.client && !this.client.channel.closed) {
			return;
		}
		this.detach();
		if (endpointId) {
			await this.attach(endpointId);
			return;
		}
		if (this.current !== "offline") {
			this.setState("offline");
		}
		if (!this.shownSnapshot && this.id && project) {
			this.shownSnapshot = true;
			const snapshot = await this.account.snapshot(this.ref, this.id);
			if (snapshot && !this.disposed && this.current === "offline") {
				this.emit(snapshot);
			}
		}
	}

	/** This device lost the relay, not the window: the channel waits for the reconnect as long as the window keeps it. */
	private waitForRelay(): void {
		if (this.current === "online") {
			this.setState("connecting");
		}
		this.lostTimer ??= setTimeout(() => {
			this.lostTimer = undefined;
			if (!this.disposed && !this.attaching && this.current === "connecting" && this.account.relayEndpoint === undefined) {
				this.detach();
				this.setState("offline");
			}
		}, RESUME_WITHIN_MS);
	}

	/**
	 * After this device's reconnect the chat continues where it was: the channel has asked the window for what it
	 * missed, and nothing is loaded again. When the window does not answer on it, the chat is opened anew.
	 */
	private async resume(client: RemoteChatClient, relay: string): Promise<void> {
		clearTimeout(this.lostTimer);
		this.lostTimer = undefined;
		this.attaching = true;
		this.setState("connecting");
		const alive = Date.now() - this.account.lastHeardBefore < RESUME_WITHIN_MS && await this.answers(client);
		this.attaching = false;
		if (this.disposed) {
			return;
		}
		if (this.client === client && this.account.relayEndpoint === relay) {
			if (alive) {
				this.liveOn = relay;
				this.failures = 0;
				this.setState("online");
			} else {
				this.account.log("remote.client.resume_failed", {});
				this.detach();
			}
		}
		await this.sync();
	}

	/** Whether the window still serves this channel: it answers, or what was missed arrives. */
	private async answers(client: RemoteChatClient): Promise<boolean> {
		const channel = client.channel;
		const heard = channel.lastHeard;
		let pong: boolean | undefined;
		void client.ping(RESUME_ANSWER_MS).then(answer => { pong = answer !== undefined; });
		// The relay says at once when the window's endpoint is gone.
		while (pong === undefined && !channel.closed && channel.awaySince === undefined) {
			await new Promise<void>(resolve => setTimeout(resolve, 20));
		}
		return !channel.closed && (pong === true || channel.lastHeard !== heard);
	}

	private async attach(endpointId: string): Promise<void> {
		this.attaching = true;
		const relay = this.account.relayEndpoint;
		this.setState("connecting");
		try {
			const client = await RemoteChatClient.connect(this.account.endpoint, endpointId);
			if (this.disposed) {
				client.close();
				return;
			}
			this.client = client;
			this.attachedTo = endpointId;
			this.liveOn = relay;
			client.onHost(message => this.emit(message));
			client.onEvent(event => {
				if (event.t === "closed" && event.chatId === this.id) {
					this.refuse(event.reason === "deleted" ? "The chat was deleted." : "The chat is no longer shared.");
				}
			});
			client.onClose(reason => {
				if (this.client === client) {
					this.client = undefined;
					this.attachedTo = undefined;
					if (reason === "resync" && !this.attaching) {
						// Too much was missed to send it again: the chat is opened anew at once.
						this.setState("connecting");
						void this.sync();
					} else if (!this.disposed && this.current !== "closed") {
						this.setState("offline");
						// The window may still be there under the same endpoint (it closed only this channel).
						this.retryLater();
					}
				}
			});
			const target = this.target;
			const answer = this.id ? client.subscribe(this.id).then(ok => ok ? this.id : undefined)
				: "task" in target ? client.startTask(target.task).then(result => {
					if ("chatId" in result) {
						return result.chatId;
					}
					this.declined = result.declined;
					return undefined;
				})
				: client.newChat();
			const opened = await Promise.race([answer, new Promise<never>((_, reject) => {
				const timer = setTimeout(() => reject(new Error("The window did not answer.")), !this.id && "task" in target ? TASK_DECISION_TIMEOUT_MS : ATTACH_TIMEOUT_MS);
				void answer.finally(() => clearTimeout(timer)).catch(() => undefined);
			})]);
			if (this.disposed) {
				return;
			}
			if (!opened) {
				this.refuse(this.id ? "The chat is not shared, or it was deleted." : this.declined ?? "Remote is off in that window.");
				return;
			}
			this.id = opened;
			this.shownSnapshot = true;
			this.failures = 0;
			this.setState("online");
		} catch (error) {
			this.account.log("remote.client.attach_failed", { message: error instanceof Error ? error.message : String(error) });
			this.detach();
			if (!this.disposed) {
				this.setState("offline");
				this.retryLater();
			}
		} finally {
			this.attaching = false;
		}
		// The project may have changed while the channel opened.
		if (!this.disposed && this.current !== "closed") {
			const project = this.account.project(this.ref);
			if (project?.endpointId !== this.attachedTo || (this.client && this.liveOn !== this.account.relayEndpoint)) {
				void this.sync();
			}
		}
	}

	private retryLater(): void {
		clearTimeout(this.retryTimer);
		const delay = Math.min(30_000, 1_000 * 2 ** this.failures);
		this.failures += 1;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			void this.sync();
		}, delay);
	}

	private refuse(reason: string): void {
		this.refusal = reason;
		this.detach();
		this.setState("closed");
	}

	private detach(): void {
		const client = this.client;
		this.client = undefined;
		this.attachedTo = undefined;
		client?.close();
	}

	private emit(message: HostMessage): void {
		for (const listener of [...this.hostListeners]) {
			listener(message);
		}
	}

	private setState(state: RemoteChatViewState): void {
		if (state === this.current) {
			return;
		}
		this.current = state;
		for (const listener of [...this.stateListeners]) {
			listener(state);
		}
	}
}
