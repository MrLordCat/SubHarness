/** The client's screens: connection state, linking, machines → projects → chats, and the chat itself. */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";

import type { ChatAttachmentTarget, ChatDraft } from "../chat/shared/protocol";
import { App } from "../chat/webview/app";
import { TASKS_SECTION_LABEL, TASK_TITLE_PREFIX, taskDisplayTitle } from "../chat/webview/history-groups";
import { readPastedFiles } from "../chat/webview/pasted-files";
import { applyPluginTheme } from "../chat/webview/plugin-theme";
import { ChatStore } from "../chat/webview/store";
import { REMOTE_VIEWER_COMMANDS } from "../remote/chat-protocol";
import type { RemoteChatView, RemoteChatViewState, RemoteMachine, RemoteProject } from "../remote/client-session";
import { isAccountReset, type RemoteConnectionState } from "../remote/connection";
import { formatFingerprint } from "../remote/crypto";
import { LinkError } from "../remote/linking";
import { appLabel, REMOTE_PROTOCOL_VERSION, type DeviceIdentity, type RemoteChatSummary } from "../remote/protocol";
import { checkBarColors } from "./bar-colors";
import { ChatManagerContext, managementKey, useChatActions, type ChatManager } from "./chat-actions";
import type { RemoteClient } from "./client";
import { chatHandle, findChat, findNewChatProject, listSnapshot, type ExternalCatalogStatus, type ExternalListBridge, type ExternalMachine } from "./external-list";
import { pickFiles } from "./file-picker";
import { FileViewer, type OpenedFile } from "./file-viewer";
import { attachChatGestures, attachListRefresh } from "./gestures";
import { forgetKeys } from "./keys";
import { filterRemoteList, groupRemoteList, isRemoteChatSelected, remotePaneVisibility, resolveOfflineOpen, splitRemoteTasks, type RemoteChatTarget } from "../remote/list-groups";
import { setChatSink } from "./vscode-shim";

/** Re-renders whenever the client reports a change. */
function useClient(client: RemoteClient): number {
	const [version, setVersion] = useState(0);
	useEffect(() => client.onDidChange(() => setVersion(value => value + 1)), [client]);
	return version;
}

function useNow(intervalMs: number): number {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), intervalMs);
		return () => clearInterval(timer);
	}, [intervalMs]);
	return now;
}

function kindLabel(kind: DeviceIdentity["kind"]): string {
	return kind === "vscode" ? "VS Code" : kind === "mobile" ? "phone" : "browser";
}

function ago(at: number, now: number): string {
	const minutes = Math.max(0, Math.round((now - at) / 60_000));
	if (minutes < 1) {
		return "just now";
	}
	if (minutes < 60) {
		return `${minutes} min ago`;
	}
	const hours = Math.round(minutes / 60);
	return hours < 48 ? `${hours} h ago` : new Date(at).toLocaleDateString();
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type Target = RemoteChatTarget;
interface ChatSession { target: Target; key: number; chatId?: string }

/** A reconnect must refresh trust before exposing its new catalog to the embedding host. */
async function refreshExternalCatalog(client: RemoteClient, endpoint: string): Promise<boolean> {
	const directory = await client.directory.refresh();
	const connected = (): boolean => client.connection.state.kind === "online"
		&& client.connection.state.endpointId === endpoint && client.directory.current?.selfState === "trusted";
	if (directory.selfState !== "trusted" || !connected()) { return false; }
	await client.account.refresh();
	return connected();
}

/** Every connect loads the devices and lists itself; this waits for that load. */
async function settleExternalCatalog(client: RemoteClient, endpoint: string): Promise<boolean> {
	await client.account.settle();
	return client.connection.state.kind === "online" && client.connection.state.endpointId === endpoint && client.directory.current?.selfState === "trusted";
}

export function Shell({ client, external }: { client: RemoteClient; external?: ExternalListBridge }) {
	useClient(client);
	const [session, setSession] = useState<ChatSession | undefined>(undefined);
	const [skipListEntry, setSkipListEntry] = useState(false);
	const operations = useRef(new Set<string>());
	const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
	const [titles, setTitles] = useState<Record<string, { ref: string; chatId: string; before?: string; title: string }>>({});
	const [deleted, setDeleted] = useState<Record<string, { ref: string; chatId: string }>>({});
	const sourceMachines = client.account.machines;
	const currentTitle = (ref: string, chatId: string): string | undefined =>
		client.account.project(ref)?.chats.find(chat => chat.id === chatId)?.title;
	const displayedTitle = (ref: string, chatId: string, fallback: string): string => {
		const saved = titles[managementKey(ref, chatId)];
		return saved && saved.before === currentTitle(ref, chatId) ? saved.title : fallback;
	};
	const machines = useMemo(() => Object.keys(titles).length === 0 && Object.keys(deleted).length === 0 ? sourceMachines : sourceMachines.map(machine => ({
		...machine, projects: machine.projects.map(project => ({
			...project, chats: project.chats.filter(chat => !deleted[managementKey(project.ref, chat.id)])
				.map(chat => ({ ...chat, title: displayedTitle(project.ref, chat.id, chat.title) })),
		})),
	})), [sourceMachines, titles, deleted]);
	useEffect(() => {
		setTitles(previous => {
			const entries = Object.entries(previous).filter(([, entry]) => currentTitle(entry.ref, entry.chatId) === entry.before);
			return entries.length === Object.keys(previous).length ? previous : Object.fromEntries(entries);
		});
		setDeleted(previous => {
			const entries = Object.entries(previous).filter(([, entry]) => currentTitle(entry.ref, entry.chatId) !== undefined);
			return entries.length === Object.keys(previous).length ? previous : Object.fromEntries(entries);
		});
	}, [sourceMachines]);
	const currentSession = useRef(session);
	currentSession.current = session;
	const sequence = useRef(0);
	const drafts = useRef(new Map<string, ChatDraft>());
	const lastCatalog = useRef<ExternalMachine[]>([]);
	const hadCatalog = useRef(false);
	const refreshGeneration = useRef(0);
	const [linking, setLinking] = useState(false);
	const [catalogLoad, setCatalogLoad] = useState<{ endpoint: string; status: "loading" | "ready" | "error" } | undefined>(undefined);
	const listPane = useRef<HTMLDivElement>(null);
	const listMain = useRef<HTMLElement>(null);
	const chatPane = useRef<HTMLDivElement>(null);
	const focusChatOnCommit = useRef(false);
	// undefined means no restoration is pending; null means use the list itself.
	const restoreFocus = useRef<HTMLElement | null | undefined>(undefined);
	const previousChat = useRef<number | undefined>(undefined);
	const [wide, setWide] = useState(() => window.matchMedia("(min-width: 1024px)").matches);
	useEffect(() => {
		const media = window.matchMedia("(min-width: 1024px)");
		const changed = (): void => {
			const focused = document.activeElement;
			if (focused instanceof HTMLElement && chatPane.current?.firstElementChild
				&& ((!media.matches && !chatPane.current.contains(focused))
					|| (media.matches && (focused === document.body
						|| (focused.classList.contains("remote-back") && chatPane.current.contains(focused)))))) {
				focused.blur();
				focusChatOnCommit.current = true;
			}
			setWide(media.matches);
		};
		media.addEventListener("change", changed);
		changed();
		return () => media.removeEventListener("change", changed);
	}, []);
	const state = client.connection.state;
	const selfState = client.directory.current?.selfState;
	const available = state.kind === "online" || state.kind === "waiting" || state.kind === "connecting";
	const active = available && selfState !== "revoked" ? session : undefined;
	const selected: Target | undefined = active?.chatId
		? { ref: active.target.ref, chatId: active.chatId, title: active.target.title } : undefined;
	const endpoint = state.kind === "online" && selfState === "trusted" ? state.endpointId : undefined;
	useEffect(() => {
		if (!external || !endpoint) {
			return;
		}
		const generation = ++refreshGeneration.current;
		setCatalogLoad({ endpoint, status: "loading" });
		void settleExternalCatalog(client, endpoint).then(ready => {
			if (ready && refreshGeneration.current === generation) { setCatalogLoad({ endpoint, status: "ready" }); }
		}, () => {
			if (refreshGeneration.current === generation) { setCatalogLoad({ endpoint, status: "error" }); }
		});
		return () => {
			if (refreshGeneration.current === generation) { refreshGeneration.current++; }
		};
	}, [client, external, endpoint]);
	const catalogStatus: ExternalCatalogStatus = endpoint
		? catalogLoad?.endpoint === endpoint ? catalogLoad.status : "loading"
		: selfState === "trusted" && (hadCatalog.current || machines.length > 0) && (state.kind === "waiting" || state.kind === "connecting")
			? "stale" : "unavailable";
	const snapshot = external ? listSnapshot({ connection: state, selfState, catalogStatus, machines,
		selection: session, linking }) : undefined;
	if (snapshot) {
		if (catalogStatus === "ready") {
			hadCatalog.current = true;
			lastCatalog.current = snapshot.machines;
		} else if (selfState === "trusted" && (catalogStatus === "loading" || catalogStatus === "stale" || catalogStatus === "error")) {
			// Before the first one this is the list kept on the device.
			if (hadCatalog.current) { snapshot.machines = lastCatalog.current; }
		} else if (state.kind === "signedOut" || state.kind === "stopped" || (selfState !== undefined && selfState !== "trusted")) {
			hadCatalog.current = false;
			lastCatalog.current = [];
		}
	}
	const showService = !!snapshot && snapshot.screen !== "chat" && snapshot.screen !== "empty";
	const visibility = external ? { list: showService, chat: snapshot?.screen === "chat" } : remotePaneVisibility(wide, !!active);
	useEffect(() => {
		if (external || !visibility.list || !listMain.current) { return; }
		let cancelReconnect = (): void => {};
		const detach = attachListRefresh(listMain.current, async () => {
			const connection = client.connection.state;
			if (connection.kind !== "online") {
				// A successful connection bootstraps the directory and catalog itself.
				await new Promise<void>(resolve => {
					let unsubscribe = (): void => {};
					const finish = (): void => {
						clearTimeout(timeout);
						unsubscribe();
						cancelReconnect = () => {};
						resolve();
					};
					const timeout = setTimeout(finish, 15_000);
					unsubscribe = client.onDidChange(() => {
						const kind = client.connection.state.kind;
						if (kind === "online" || kind === "waiting" || kind === "signedOut" || kind === "stopped") { finish(); }
					});
					cancelReconnect = finish;
					client.connection.reconnectNow();
					if (client.connection.state.kind === "online") { finish(); }
				});
			} else {
				await refreshExternalCatalog(client, connection.endpointId);
			}
		});
		return () => { detach(); cancelReconnect(); };
	}, [client, external, visibility.list]);
	const [rowsEntering, setRowsEntering] = useState(false);
	const rowsAnimated = useRef(false);
	const rowsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const hasRows = state.kind === "online" && selfState === "trusted"
		&& client.account.machines.some(machine => machine.projects.some(project => project.chats.length > 0));
	useEffect(() => {
		if (hasRows && !rowsAnimated.current) {
			rowsAnimated.current = true;
			setRowsEntering(true);
			rowsTimer.current = setTimeout(() => setRowsEntering(false), 220);
		}
	}, [hasRows]);
	useEffect(() => () => clearTimeout(rowsTimer.current), []);
	const open = (target: Target): void => {
		const current = currentSession.current;
		if ("chatId" in target && current?.target.ref === target.ref && current.chatId === target.chatId) {
			return;
		}
		const focused = document.activeElement;
		const isWide = window.matchMedia("(min-width: 1024px)").matches;
		if (focused instanceof HTMLElement) {
			if (!isWide && listPane.current?.contains(focused)) {
				// Remove focus before the mobile list becomes inert and aria-hidden.
				focused.blur();
			} else if (isWide && chatPane.current?.contains(focused)) {
				// A push can replace the desktop chat while its controls have focus.
				focused.blur();
				focusChatOnCommit.current = true;
			}
		}
		setSkipListEntry(false);
		const next = { target, key: ++sequence.current, chatId: "chatId" in target ? target.chatId : undefined };
		currentSession.current = next;
		setSession(next);
	};
	const close = (): void => {
		if (chatPane.current?.firstElementChild) {
			restoreFocus.current = listPane.current?.querySelector<HTMLElement>(".remote-chat-selected:not(:disabled)") ?? null;
			const focused = document.activeElement;
			if (focused instanceof HTMLElement && chatPane.current.contains(focused)) {
				focused.blur();
			}
		}
		currentSession.current = undefined;
		setSession(undefined);
	};
	const manage = async (action: "rename" | "delete", ref: string, chatId: string, title = ""): Promise<{ ok: true; title?: string } | { ok: false; reason: string }> => {
		const key = managementKey(ref, chatId);
		if (operations.current.has(key)) { return { ok: false, reason: "A chat action is already running." }; }
		operations.current.add(key);
		setPending(new Set(operations.current));
		const project = client.account.project(ref);
		const before = project?.chats.find(chat => chat.id === chatId);
		try {
			const result = action === "rename" ? await client.account.renameChat(ref, chatId, title) : await client.account.deleteChat(ref, chatId);
			if (result.ok && action === "rename" && result.title !== undefined && currentTitle(ref, chatId) === before?.title) {
				const renamed = before && (before.task || before.title.startsWith(TASK_TITLE_PREFIX)) && !result.title.startsWith(TASK_TITLE_PREFIX)
					? `${TASK_TITLE_PREFIX}${result.title}` : result.title;
				setTitles(previous => ({ ...previous, [key]: { ref, chatId, before: before?.title, title: renamed } }));
			}
			if (result.ok && action === "delete") {
				if (currentTitle(ref, chatId) !== undefined) { setDeleted(previous => ({ ...previous, [key]: { ref, chatId } })); }
				if (currentSession.current?.target.ref === ref && currentSession.current.chatId === chatId) { close(); restoreFocus.current = null; }
			}
			return result;
		} catch {
			return { ok: false, reason: "The window did not answer. Try again." };
		} finally {
			operations.current.delete(key);
			setPending(new Set(operations.current));
		}
	};
	const manager: ChatManager = {
		pending, rename: (ref, chatId, title) => manage("rename", ref, chatId, title),
		delete: (ref, chatId) => manage("delete", ref, chatId),
	};
	useLayoutEffect(() => {
		if (!external || !snapshot) {
			return;
		}
		const canUseCatalog = (): boolean => client.connection.state.kind === "online"
			&& client.directory.current?.selfState === "trusted" && catalogStatus === "ready"
			&& catalogLoad?.endpoint === client.connection.state.endpointId && !linking;
		// A chat opens from the last known list as well and connects when the window can be reached.
		const canOpen = (): boolean => canUseCatalog() || (!linking && client.directory.current?.selfState === "trusted"
			&& (client.connection.state.kind === "connecting" || client.connection.state.kind === "waiting" || client.connection.state.kind === "online"));
		external.setActions({
			openChat: id => {
				const target = canOpen() ? findChat(client.account.machines, id) : undefined;
				if (!target) { return false; }
				open(target);
				return true;
			},
			createChat: id => {
				const target = canUseCatalog() ? findNewChatProject(client.account.machines, id) : undefined;
				if (!target) { return false; }
				open(target);
				return true;
			},
			renameChat: async (id, title) => {
				if (!canUseCatalog()) { return { ok: false, reason: "The chat list is not ready." }; }
				const target = findChat(client.account.machines, id, true);
				if (!target || !("chatId" in target)) { return { ok: false, reason: "This chat is not in the list any more." }; }
				return manage("rename", target.ref, target.chatId, title);
			},
			deleteChat: async id => {
				if (!canUseCatalog()) { return { ok: false, reason: "The chat list is not ready." }; }
				const target = findChat(client.account.machines, id, true);
				if (!target || !("chatId" in target)) { return { ok: false, reason: "This chat is not in the list any more." }; }
				return manage("delete", target.ref, target.chatId);
			},
			closeChat: () => {
				if (!currentSession.current) { return false; }
				close();
				return true;
			},
			refresh: async () => {
				const connection = client.connection.state;
				if (connection.kind !== "online" || client.directory.current?.selfState !== "trusted") { return false; }
				const currentEndpoint = connection.endpointId;
				const generation = ++refreshGeneration.current;
				setCatalogLoad({ endpoint: currentEndpoint, status: "loading" });
				try {
					if (!await refreshExternalCatalog(client, currentEndpoint)) { return false; }
					if (refreshGeneration.current === generation) { setCatalogLoad({ endpoint: currentEndpoint, status: "ready" }); }
					return true;
				} catch {
					if (refreshGeneration.current === generation && client.connection.state.kind === "online" && client.connection.state.endpointId === currentEndpoint) {
						setCatalogLoad({ endpoint: currentEndpoint, status: "error" });
					}
					return false;
				}
			},
			linkDevice: () => {
				if (!canUseCatalog()) { return false; }
				setLinking(true);
				return true;
			},
		});
		external.update(snapshot);
		return () => external.setActions(undefined);
	});
	// A tapped push opens its chat; a task request without a chat opens the list.
	useEffect(() => client.onPush(payload => {
		if (payload.chatId) {
			open({ ref: payload.ref, chatId: payload.chatId, title: payload.title });
		} else {
			close();
		}
	}), [client]);
	useLayoutEffect(() => {
		const focused = document.activeElement;
		if (external && !visibility.chat && focused instanceof HTMLElement && chatPane.current?.contains(focused)) {
			focused.blur();
			focusChatOnCommit.current = true;
			if (visibility.list) { listPane.current?.focus(); }
		}
		if (active && visibility.chat && ((!wide && previousChat.current !== active.key) || focusChatOnCommit.current)) {
			chatPane.current?.querySelector<HTMLButtonElement>(wide ? ".remote-close" : ".remote-header > .remote-back")?.focus();
		} else if (!active && !external && (restoreFocus.current !== undefined || previousChat.current !== undefined)) {
			const row = restoreFocus.current;
			if (row?.isConnected && !row.closest("[inert]") && !row.matches(":disabled") && row.getClientRects().length > 0) {
				row.focus();
			} else {
				listPane.current?.focus();
			}
		}
		if (visibility.chat || !external) { focusChatOnCommit.current = false; }
		restoreFocus.current = undefined;
		previousChat.current = active?.key;
	}, [active?.key, wide, visibility.chat, visibility.list, external]);

	useEffect(checkBarColors);

	const mounted = external ? session : active;
	return (
		<ChatManagerContext.Provider value={manager}>
		<div class="remote-root">
			<div class={`remote-split${active ? " remote-split-chat-open" : wide ? " remote-split-overview" : ""}${external ? " remote-split-external" : ""}${showService ? " remote-split-service" : ""}${skipListEntry ? " remote-gesture-returned" : ""}`}>
				<div ref={listPane} class="remote-split-list" tabIndex={-1} aria-hidden={!visibility.list} inert={!visibility.list}>
					<header class="remote-header">
						<span class="remote-title">SubHarness Remote</span>
						<ConnectionBadge state={state} />
					</header>
					<main ref={listMain} class={`remote-main${rowsEntering ? " remote-rows-enter" : ""}`}>
						{!external && <div class="remote-pull-refresh" role="status" aria-hidden="true"><span class="remote-pull-spinner" /> Refreshing chats…</div>}
						<Body client={client} machines={machines} state={state} onOpen={open} selected={selected} external={external}
							linking={linking} onLinkDone={() => setLinking(false)} catalogStatus={catalogStatus} />
					</main>
				</div>
				<div ref={chatPane} class="remote-split-chat" aria-hidden={!visibility.chat} inert={!visibility.chat}>
					{mounted ? (
						<ChatScreen key={mounted.key} client={client} machines={machines} displayedTitle={displayedTitle} wide={wide} visible={visibility.chat} drafts={external ? drafts.current : undefined}
							target={"create" in mounted.target && mounted.chatId
								? { ref: mounted.target.ref, chatId: mounted.chatId, title: mounted.target.title } : mounted.target}
							onBack={close}
							onSwipeBack={() => { setSkipListEntry(true); close(); }}
							onChatId={chatId => {
								const current = currentSession.current;
								if (current?.target === mounted.target && current.chatId !== chatId) {
									const next = { ...current, chatId };
									currentSession.current = next;
									setSession(next);
								}
							}} />
					) : null}
				</div>
			</div>
		</div>
		</ChatManagerContext.Provider>
	);
}

function ConnectionBadge({ state }: { state: RemoteConnectionState }) {
	const label = state.kind === "online" ? "online" : state.kind === "waiting" || state.kind === "connecting" ? "connecting…" : state.kind === "signedOut" ? "signed out" : state.kind === "stopped" ? "stopped" : "";
	return <span class={`remote-badge remote-badge-${state.kind}`}>{label}</span>;
}

function LoadingRows({ label }: { label: string }) {
	return (
		<div role="status" aria-label={label}>
			<div class="remote-skeleton" aria-hidden="true" />
			<div class="remote-skeleton" aria-hidden="true" />
			<div class="remote-skeleton" aria-hidden="true" />
		</div>
	);
}

function Body({ client, machines, state, onOpen, selected, external, linking, onLinkDone, catalogStatus }: {
	client: RemoteClient; machines: RemoteMachine[]; state: RemoteConnectionState; onOpen(target: Target): void; selected?: Target;
	external?: ExternalListBridge; linking: boolean; onLinkDone(): void; catalogStatus: ExternalCatalogStatus;
}) {
	const now = useNow(1_000);
	switch (state.kind) {
		case "idle":
		case "connecting":
			return client.directory.current || external
				? <p class="remote-note" role="status">Connecting to the relay…</p>
				: <LoadingRows label="Connecting to the relay…" />;
		case "waiting":
			return (
				<div class="remote-card">
					<p>The relay is not reachable. Next try in {Math.max(0, Math.ceil((state.retryAt - now) / 1000))} s.</p>
					<button class="remote-button" onClick={() => client.connection.reconnectNow()}>Try now</button>
				</div>
			);
		case "signedOut":
			return (
				<div class="remote-card">
					<p>Sign in to your nodividin account to see your chats.</p>
					{client.credentialError && <p class="remote-muted">{client.credentialError}</p>}
					<button class="remote-button" onClick={() => client.connection.reconnectNow()}>I have signed in</button>
				</div>
			);
		case "stopped":
			return <Stopped client={client} state={state} />;
		case "online":
			break;
	}
	const directory = client.directory.current;
	if (!directory) {
		return external ? <p class="remote-note" role="status">Loading your devices…</p> : <LoadingRows label="Loading your devices…" />;
	}
	if (directory.selfState !== "trusted") {
		return <LinkThisDevice client={client} />;
	}
	if (external) {
		if (linking) { return <LinkAnother client={client} onDone={onLinkDone} />; }
		if (catalogStatus === "error") {
			return <div class="remote-card"><p>Could not load the chat list.</p>
				<button class="remote-button" onClick={() => void external.refresh()}>Try again</button></div>;
		}
		return catalogStatus === "ready" ? null : <p class="remote-note" role="status">Loading chats…</p>;
	}
	return <Lists client={client} machines={machines} now={now} onOpen={onOpen} selected={selected} />;
}

function Stopped({ client, state }: { client: RemoteClient; state: Extract<RemoteConnectionState, { kind: "stopped" }> }) {
	if (state.reason === "update") {
		const text = state.need === "update-server" ? "The relay is older than this client. Try again after the server is updated."
			: "This client is too old for the relay. Reload the page or update the app.";
		return <div class="remote-card"><p>{text}</p><button class="remote-button" onClick={() => location.reload()}>Reload</button></div>;
	}
	if (isAccountReset(state)) {
		return (
			<div class="remote-card">
				<p>Remote was reset on nodividin.ee. Your devices, links and offline chats were deleted there.</p>
				<p class="remote-muted">Reconnect to start again; this device then has to be linked again, unless it is the first device of the account.</p>
				<button class="remote-button" onClick={() => client.connection.reconnectNow()}>Reconnect</button>
			</div>
		);
	}
	return (
		<div class="remote-card">
			<p>The relay refused this device: {state.message}</p>
			<p class="remote-muted">If it was removed by one of your devices or blocked on nodividin.ee, forget this device, then link it again from a device that already works.</p>
			<button class="remote-button" onClick={() => void forgetKeys(client.host).then(() => location.reload())}>Forget this device</button>
		</div>
	);
}

function LinkThisDevice({ client }: { client: RemoteClient }) {
	const [code, setCode] = useState<string | undefined>(undefined);
	const [comparison, setComparison] = useState<string | undefined>(undefined);
	const [error, setError] = useState<string | undefined>(undefined);
	const abort = useRef<AbortController | undefined>(undefined);
	useEffect(() => () => abort.current?.abort(), []);
	const fingerprint = client.directory.current?.devices.find(device => device.self)?.fingerprint;
	const start = (): void => {
		abort.current?.abort();
		const controller = new AbortController();
		abort.current = controller;
		setError(undefined);
		setComparison(undefined);
		client.linkThisDevice({ code: setCode, comparison: setComparison, signal: controller.signal }).catch(failure => {
			if (!(failure instanceof LinkError && failure.reason === "cancelled")) {
				setError(messageOf(failure));
			}
			setCode(undefined);
		});
	};
	return (
		<div class="remote-card">
			<h2>Link this {kindLabel(client.keys.identity.kind)}</h2>
			<p>Your chats are end-to-end encrypted. The first device of an account trusts itself; every later device is let in by a device that already works.</p>
			{code ? (
				<>
					<p><b>1.</b> This is the link code. It works for 5 minutes.</p>
					<p class="remote-code">{code}</p>
					<p><b>2.</b> Enter it on a device that already works: in VS Code <b>Remote → Link Another Device…</b> (or <b>SubHarness: Link Another Device to Remote</b>), in a linked browser <b>Link a device</b>.</p>
					{comparison
						? <p><b>3.</b> Both screens show the same 6 digits: <b class="remote-code-small">{comparison.slice(0, 3)} {comparison.slice(3)}</b>. Compare them and confirm on the other device; here they are not entered.</p>
						: <p><b>3.</b> Both screens will show the same 6 digits. Compare them and confirm on the other device; here they are not entered.</p>}
					<button class="remote-button remote-button-secondary" onClick={() => { abort.current?.abort(); setCode(undefined); }}>Cancel</button>
				</>
			) : <button class="remote-button" onClick={start}>Show a link code</button>}
			{error && <p class="remote-error">{error}</p>}
			{fingerprint ? <p class="remote-muted">Fingerprint: {formatFingerprint(fingerprint)}</p> : null}
		</div>
	);
}

function LinkAnother({ client, onDone }: { client: RemoteClient; onDone(): void }) {
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [question, setQuestion] = useState<{ code: string; peer: DeviceIdentity; answer(ok: boolean): void } | undefined>(undefined);
	const [result, setResult] = useState<string | undefined>(undefined);
	const abort = useRef<AbortController | undefined>(undefined);
	useEffect(() => () => abort.current?.abort(), []);
	const submit = (event: Event): void => {
		event.preventDefault();
		const controller = new AbortController();
		abort.current = controller;
		setBusy(true);
		setResult(undefined);
		client.linkAnother(typed, (code, peer) => new Promise<boolean>(resolve => setQuestion({ code, peer, answer: resolve })), controller.signal)
			.then(linked => setResult(`Linked: ${kindLabel(linked.peer.kind)}.`), failure => setResult(messageOf(failure)))
			.finally(() => { setBusy(false); setQuestion(undefined); });
	};
	const answer = (ok: boolean): void => {
		question?.answer(ok);
		setQuestion(undefined);
	};
	return (
		<div class="remote-card">
			<h2>Link a device</h2>
			{question ? (
				<>
					<p>The new {kindLabel(question.peer.kind)} must show <b class="remote-code-small">{question.code.slice(0, 3)} {question.code.slice(3)}</b>. Link only if both match.</p>
					<p class="remote-muted">A linked device reads your shared chats and acts in them, including approving commands.</p>
					<div class="remote-row">
						<button class="remote-button" onClick={() => answer(true)}>Link</button>
						<button class="remote-button remote-button-secondary" onClick={() => answer(false)}>Decline</button>
					</div>
				</>
			) : (
				<form onSubmit={submit}>
					<p>Enter the 10-character link code the new device shows.</p>
					<input class="remote-input" value={typed} placeholder="ABCDE-12345" autocapitalize="characters" autocomplete="off"
						onInput={event => setTyped((event.target as HTMLInputElement).value)} disabled={busy} />
					<div class="remote-row">
						<button class="remote-button" type="submit" disabled={busy || !typed.trim()}>{busy ? "Waiting…" : "Link"}</button>
						<button class="remote-button remote-button-secondary" type="button" onClick={() => { abort.current?.abort(); onDone(); }}>Close</button>
					</div>
				</form>
			)}
			{result && <p class="remote-muted">{result}</p>}
		</div>
	);
}

const OFFLINE_OPEN_KEY = "subharness-remote-offline-open";

function readOfflinePreference(): boolean | undefined {
	try {
		const saved = localStorage.getItem(OFFLINE_OPEN_KEY);
		return saved === "true" ? true : saved === "false" ? false : undefined;
	} catch {
		// Storage can be unavailable, for example in a private browser session.
		return undefined;
	}
}

function Lists({ client, machines, now, onOpen, selected }: {
	client: RemoteClient; machines: RemoteMachine[]; now: number; onOpen(target: Target): void; selected?: Target;
}) {
	const [linking, setLinking] = useState(false);
	const [search, setSearch] = useState("");
	const searching = search.trim().length > 0;
	const allGroups = useMemo(() => groupRemoteList(machines), [machines]);
	const groups = useMemo(() => searching ? groupRemoteList(filterRemoteList(machines, search)) : allGroups, [machines, search, searching, allGroups]);
	// Filtering must not change the user's offline disclosure preference.
	const hasOnlineProjects = allGroups.online.length > 0;
	const [offlineState, setOfflineState] = useState(() => ({
		hasOnlineProjects, open: resolveOfflineOpen(readOfflinePreference(), hasOnlineProjects),
	}));
	const preferredOfflineOpen = resolveOfflineOpen(offlineState.open, hasOnlineProjects, offlineState.hasOnlineProjects);
	const offlineOpen = searching || preferredOfflineOpen;
	// Commit the transition before paint so a later toggle stays effective during this offline period.
	useLayoutEffect(() => {
		if (offlineState.hasOnlineProjects !== hasOnlineProjects) {
			setOfflineState({ hasOnlineProjects, open: preferredOfflineOpen });
		}
	}, [hasOnlineProjects, offlineState.hasOnlineProjects, preferredOfflineOpen]);
	const selectedId = selected && "chatId" in selected ? selected.chatId : undefined;
	const selectedOffline = allGroups.offline.some(machine => machine.projects.some(project =>
		project.chats.some(chat => isRemoteChatSelected(selected, project.ref, chat.id))));
	useLayoutEffect(() => {
		if (selectedOffline) {
			setOfflineState(previous => previous.open ? previous : { hasOnlineProjects, open: true });
		}
	}, [selectedOffline, selected?.ref, selectedId, hasOnlineProjects]);
	const toggleOffline = (): void => {
		const next = !preferredOfflineOpen;
		setOfflineState({ hasOnlineProjects, open: next });
		try {
			localStorage.setItem(OFFLINE_OPEN_KEY, String(next));
		} catch {
			// The section still works for this visit if storage is unavailable.
		}
	};
	return (
		<>
			{linking ? <LinkAnother client={client} onDone={() => setLinking(false)} /> : (
				<div class="remote-row remote-toolbar">
					<button class="remote-button remote-button-secondary" onClick={() => setLinking(true)}>Link a device</button>
					<button class="remote-button remote-button-secondary" onClick={() => void client.account.refresh()}>Refresh</button>
				</div>
			)}
			<input type="search" class="remote-search" placeholder="Search chats" aria-label="Search chats" value={search}
				onInput={event => setSearch((event.target as HTMLInputElement).value)}
				onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); setSearch(""); } }} />
			{searching && groups.online.length === 0 && groups.offlineProjectCount === 0 && (
				<p class="remote-note">No chats match “{search.trim()}”.</p>
			)}
			{!searching && groups.online.length === 0 && groups.offlineProjectCount === 0 && (
				<div class="remote-card">
					<p>No shared chats yet. In VS Code, open the chat history and click ⇅ on a chat to share it.</p>
					<p class="remote-muted">Only shared chats appear here, and they are live while their VS Code window is open.</p>
				</div>
			)}
			{!searching && groups.online.length === 0 && groups.offlineProjectCount > 0 && (
				<div class="remote-card"><p>No VS Code window is online right now. Offline chats below are read-only copies.</p></div>
			)}
			{groups.online.map(machine => <Machine key={machine.deviceId} machine={machine} now={now} onOpen={onOpen} selected={selected} searching={searching} />)}
			{groups.offlineProjectCount > 0 && (
				<section class="remote-offline">
					<button class="remote-offline-toggle" aria-expanded={offlineOpen} aria-controls="remote-offline-body" disabled={searching} onClick={toggleOffline}>
						<span>Offline · {groups.offlineProjectCount} project{groups.offlineProjectCount === 1 ? "" : "s"}</span>
						{groups.offlineLastSeen !== undefined && <span class="remote-muted remote-offline-time">last seen {ago(groups.offlineLastSeen, now)}</span>}
					</button>
					<div id="remote-offline-body" class={`remote-offline-body remote-collapse${offlineOpen ? " remote-collapse-open" : ""}`}
						aria-hidden={!offlineOpen} inert={!offlineOpen}>
						<div class="remote-collapse-inner">
							{groups.offline.map(machine => <Machine key={machine.deviceId} machine={machine} now={now} onOpen={onOpen} selected={selected} searching={searching} offline />)}
						</div>
					</div>
				</section>
			)}
		</>
	);
}

function Machine({ machine, now, onOpen, selected, searching, offline = false }: {
	machine: RemoteMachine; now: number; onOpen(target: Target): void; selected?: Target; searching: boolean; offline?: boolean;
}) {
	return (
		<section class={`remote-machine${offline ? " remote-machine-offline" : ""}`}>
			<h2 class="remote-machine-name"><span class={`remote-dot${machine.online ? " remote-dot-online" : ""}`} aria-hidden="true" />{machine.name}</h2>
			{machine.projects.map(project => <Project key={project.ref} project={project} now={now} onOpen={onOpen} selected={selected} searching={searching} />)}
		</section>
	);
}

function Project({ project, now, onOpen, selected, searching }: {
	project: RemoteProject; now: number; onOpen(target: Target): void; selected?: Target; searching: boolean;
}) {
	const [showAll, setShowAll] = useState(false);
	const status = !project.compatible
		? project.protocol > REMOTE_PROTOCOL_VERSION ? "update this app" : "update SubHarness in VS Code"
		: project.online ? "online" : `offline · ${ago(project.updatedAt, now)}`;
	const { chats, tasks, status: taskStatus } = splitRemoteTasks(project.chats);
	const [tasksOpen, setTasksOpen] = useState(false);
	const tasksId = `remote-tasks-${useId()}`;
	const selectedId = selected && "chatId" in selected ? selected.chatId : undefined;
	const selectedTask = tasks.some(chat => isRemoteChatSelected(selected, project.ref, chat.id));
	const autoOpen = tasks.filter(chat => chat.state === "approval" || chat.state === "question")
		.map(chat => `${chat.id}:${chat.state}`).join("|");
	useLayoutEffect(() => {
		if (autoOpen || selectedTask || searching) { setTasksOpen(true); }
	}, [autoOpen, selectedTask, selected?.ref, selectedId, searching]);
	const hasMore = !searching && !project.online && chats.length > 3;
	const selectedBeyondFirst = hasMore && chats.slice(3).some(chat => isRemoteChatSelected(selected, project.ref, chat.id));
	useLayoutEffect(() => {
		if (selectedBeyondFirst) {
			setShowAll(true);
		}
	}, [selectedBeyondFirst, selected?.ref, selectedId]);
	const firstChats = hasMore ? chats.slice(0, 3) : chats;
	const moreId = `remote-offline-chats-${useId()}`;
	const projectClass = project.online ? project.compatible ? " remote-project-live" : "" : " remote-project-offline";
	return (
		<div class={`remote-project${projectClass}`}>
			<div class="remote-project-head">
				<span class="remote-project-name">{project.project}</span>
				<span class="remote-muted">{status}</span>
				{project.online && project.compatible && (
					<button class="remote-button remote-button-small" onClick={() => onOpen({ ref: project.ref, create: true, title: "New chat" })}>New chat</button>
				)}
			</div>
			{project.chats.length === 0 && <p class="remote-muted">No shared chats yet: click ⇅ on a chat in VS Code.{project.online && project.compatible ? " New chat creates a shared chat." : ""}</p>}
			<ul class="remote-chats">
				{firstChats.map(chat => <ChatRow key={chat.id} chat={chat} project={project} now={now} onOpen={onOpen} selected={selected} />)}
			</ul>
			{hasMore && (
				<>
					<div id={moreId} class={`remote-collapse${showAll ? " remote-collapse-open" : ""}`} aria-hidden={!showAll} inert={!showAll}>
						<div class="remote-collapse-inner">
							<ul class="remote-chats">
								{chats.slice(3).map(chat => <ChatRow key={chat.id} chat={chat} project={project} now={now} onOpen={onOpen} selected={selected} />)}
							</ul>
						</div>
					</div>
					<button class="remote-chat-more" aria-expanded={showAll} aria-controls={moreId} onClick={() => setShowAll(!showAll)}>
						{showAll ? "Show fewer" : `Show all ${chats.length}`}
					</button>
				</>
			)}
			{tasks.length > 0 && <>
				<button type="button" class="remote-tasks-toggle" aria-expanded={tasksOpen} aria-controls={tasksId} onClick={() => setTasksOpen(!tasksOpen)}>
					<span><span aria-hidden="true">{tasksOpen ? "▾" : "▸"}</span> {TASKS_SECTION_LABEL} · {tasks.length}</span>
					{taskStatus && <ChatState state={taskStatus} />}
				</button>
				<div id={tasksId} class={`remote-collapse${tasksOpen ? " remote-collapse-open" : ""}`} aria-hidden={!tasksOpen} inert={!tasksOpen}>
					<div class="remote-collapse-inner"><ul class="remote-chats">
						{tasks.map(chat => <ChatRow key={chat.id} chat={chat} project={project} now={now} onOpen={onOpen} selected={selected} task />)}
					</ul></div>
				</div>
			</>}
		</div>
	);
}

function ChatRow({ chat, project, now, onOpen, selected, task = false }: {
	chat: RemoteChatSummary; project: RemoteProject; now: number; onOpen(target: Target): void; selected?: Target; task?: boolean;
}) {
	const preview = chat.preview;
	const isSelected = isRemoteChatSelected(selected, project.ref, chat.id);
	const actions = useChatActions({ ref: project.ref, chatId: chat.id, title: task ? taskDisplayTitle(chat.title) : chat.title,
		project: project.project, allowed: project.online && project.compatible && project.features.includes("chat.manage"), titleClass: "remote-chat-title" });
	const contents = <>
		{actions.titleNode}
		<span class="remote-muted remote-chat-time">{ago(chat.updatedAt, now)}</span>
		{(chat.task?.from || preview?.text) && <span class="remote-chat-detail">
			{chat.task?.from && <span class="remote-muted">from {chat.task.from}{preview?.text ? " · " : ""}</span>}
			{preview?.text && <span class="remote-chat-preview">{preview.role === "user" ? "You: " : ""}{preview.text}</span>}
		</span>}
		<ChatState state={chat.state} />
	</>;
	return (
		<li>
			<div class="remote-chat-row">
				{actions.editing ? <div class="remote-chat remote-chat-editing">{contents}</div> :
					<button class={`remote-chat${isSelected ? " remote-chat-selected" : ""}`} aria-current={isSelected ? "true" : undefined}
						disabled={!project.compatible} onClick={() => onOpen({ ref: project.ref, chatId: chat.id, title: chat.title })}>{contents}</button>}
				{actions.triggerNode}
			</div>
			{actions.panelNode}
		</li>
	);
}

function ChatState({ state }: { state: RemoteChatSummary["state"] }) {
	if (state === "idle") {
		return null;
	}
	const label = state === "running" ? "working" : state === "approval" ? "needs approval" : "has a question";
	return <span class={`remote-state remote-state-${state}`}>{label}</span>;
}

function ChatScreen({ client, machines, displayedTitle, target, wide, visible, drafts, onBack, onSwipeBack, onChatId }: {
	client: RemoteClient; machines: RemoteMachine[]; displayedTitle(ref: string, chatId: string, fallback: string): string;
	target: Target; wide: boolean; visible: boolean; drafts?: Map<string, ChatDraft>; onBack(): void; onSwipeBack(): void; onChatId(chatId: string): void;
}) {
	// A newly created chat gains an ID without replacing its live view. If the screen is later
	// unmounted by a connection state, the ID passed on remount reopens it instead of creating another.
	const [openedTarget] = useState(() => target);
	const store = useMemo(() => {
		const created = new ChatStore();
		created.remote = true;
		return created;
	}, [openedTarget]);
	const view = useMemo<RemoteChatView>(() => "create" in openedTarget
		? client.account.newChat(openedTarget.ref) : client.account.openChat(openedTarget.ref, openedTarget.chatId), [client, openedTarget]);
	const [state, setState] = useState<RemoteChatViewState>(view.state);
	const [liveTitle, setLiveTitle] = useState<string | undefined>();
	useEffect(() => {
		if (view.chatId) {
			onChatId(view.chatId);
		}
	}, [view, state, onChatId]);
	const [files, setFiles] = useState<OpenedFile[]>([]);
	const opened = useRef<OpenedFile[]>([]);
	const chatRoot = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const root = chatRoot.current;
		const header = root?.querySelector<HTMLElement>(".chat-header");
		if (!root || !header) { return; }
		// The embedded controls can appear or change size while the chat is open.
		const update = (): void => {
			const width = header.getBoundingClientRect().width;
			root.style.setProperty("--remote-chat-controls-width", width ? `${Math.ceil(width) + 4}px` : "0px");
		};
		const observer = new ResizeObserver(update);
		observer.observe(header);
		update();
		return () => observer.disconnect();
	}, []);
	const fileReturnFocus = useRef<HTMLElement | null>(null);
	const fileWasOpen = useRef(false);
	const [note, setNote] = useState<string | undefined>(undefined);
	useEffect(() => {
		if (!note) {
			return;
		}
		const timer = setTimeout(() => setNote(undefined), 6_000);
		return () => clearTimeout(timer);
	}, [note]);
	useLayoutEffect(() => {
		if (files.length > 0) {
			chatRoot.current?.querySelector<HTMLButtonElement>(".remote-file .remote-back")?.focus();
			fileWasOpen.current = true;
		} else if (fileWasOpen.current) {
			const previous = fileReturnFocus.current;
			if (previous?.isConnected && previous.getClientRects().length > 0) {
				previous.focus();
			} else {
				chatRoot.current?.querySelector<HTMLButtonElement>(wide ? ".remote-close" : ".remote-header > .remote-back")?.focus();
			}
			fileWasOpen.current = false;
		}
	}, [files.length, wide]);
	const showFiles = (next: OpenedFile[]): void => {
		if (next.length === 0 && opened.current.length > 0) {
			const focused = document.activeElement;
			if (focused instanceof HTMLElement && focused.closest(".remote-file")) {
				focused.blur();
			}
		}
		opened.current = next;
		setFiles(next);
	};
	useEffect(() => {
		if (!visible || !chatRoot.current) { return; }
		return attachChatGestures(chatRoot.current, onSwipeBack, () => showFiles(opened.current.slice(0, -1)));
	}, [visible]);
	const openFile = (target: string): void => {
		if (opened.current.length === 0) {
			const focused = document.activeElement;
			fileReturnFocus.current = focused instanceof HTMLElement && chatRoot.current?.contains(focused) ? focused : null;
			fileReturnFocus.current?.blur();
		}
		const base = opened.current.at(-1)?.answer?.file?.path;
		const entry: OpenedFile = { target, ...(base ? { base } : {}) };
		showFiles([...opened.current, entry]);
		const settle = (patch: Partial<OpenedFile>): void => showFiles(opened.current.map(item => item === entry ? { ...item, ...patch } : item));
		if (view.state !== "online") {
			settle({ failed: "Files open only while the chat's VS Code window is online." });
			return;
		}
		const windowApp = client.account.project(view.ref);
		if (windowApp && !windowApp.features.includes("file.read")) {
			settle({ failed: `That VS Code runs ${appLabel(windowApp.app)}, which does not open files for phones and browsers; update SubHarness there to 2.2.3 or later.` });
			return;
		}
		void view.readFile(target, base).then(answer => settle(answer
			? { answer }
			: { failed: "The window did not answer. SubHarness there may be older than 2.2.3, which opens files for phones and browsers." }));
	};
	// Runs inside the paperclip's click: a browser opens its file chooser only then.
	const attachFiles = (target: ChatAttachmentTarget | undefined): void => {
		if (view.state !== "online") {
			setNote("Files can be attached only while the chat's VS Code window is online.");
			return;
		}
		const windowApp = client.account.project(view.ref);
		if (windowApp && !windowApp.features.includes("viewer.files")) {
			setNote(`That VS Code runs ${appLabel(windowApp.app)}, which takes no files from phones and browsers; update SubHarness there to 2.2.3 or later.`);
			return;
		}
		void pickFiles().then(readPastedFiles).then(async ({ read, skipped }) => {
			if (read.length > 0 && !await view.command({ type: "pasteFiles", files: read, ...(target ? { target } : {}) })) {
				setNote("The window is not connected, so nothing was attached.");
			} else if (skipped.length > 0) {
				setNote(`Not attached: ${skipped.join(", ")} (empty, a folder or over 20 MB).`);
			}
		});
	};
	useLayoutEffect(() => {
		setChatSink(message => {
			if (message.type === "pickAttachments") {
				attachFiles(message.target);
				return;
			}
			if (message.type === "openFileReference") {
				openFile(message.target);
				return;
			}
			if (message.type === "loadImage") {
				const windowApp = client.account.project(view.ref);
				const reason = view.state !== "online" ? "Images load only while the chat's VS Code window is online."
					: windowApp && !windowApp.features.includes("chat.images") ? "Update SubHarness in that VS Code to 2.3.10 or later to see images here."
						: undefined;
				if (reason) {
					store.receive(new MessageEvent("message", { data: { type: "imageLoaded", source: message.source, openable: false, reason } }));
					return;
				}
			}
			if (message.type === "compactChat") {
				const windowApp = client.account.project(view.ref);
				if (windowApp && !windowApp.features.includes("chat.compact")) {
					setNote("Update SubHarness in that VS Code to 2.3.11 or later to use /compact here.");
					return;
				}
			}
			// Drafts and the rest of the desktop-only UI stay in this page; the window refuses them otherwise.
			if (REMOTE_VIEWER_COMMANDS.has(message.type)) {
				void view.command(message);
			}
		});
		// Colours of the window's plugins hold while its chat is open.
		let shownTheme = store.pluginTheme;
		const colours = store.subscribe(() => {
			applyPluginTheme(store.pluginTheme);
			if (shownTheme !== store.pluginTheme) {
				shownTheme = store.pluginTheme;
				checkBarColors();
			}
		});
		const host = view.onHost(message => {
			if (message.type === "init" || message.type === "session") { setLiveTitle(message.session.title); }
			// Remote never sends drafts to the window. Restore this page's draft when a chat is reopened.
			const draft = message.type === "init" ? drafts?.get(chatHandle(view.ref, message.session.id)) : undefined;
			store.receive(new MessageEvent("message", { data: draft && message.type === "init" ? { ...message, draft } : message }));
		});
		const states = view.onState(setState);
		setState(view.state);
		return () => {
			store.flushDraft();
			const chatId = view.chatId ?? store.session?.id;
			if (drafts && chatId) {
				drafts.set(chatHandle(view.ref, chatId), { text: store.draftText, attachments: [...store.pendingAttachments] });
			}
			setChatSink(undefined);
			colours();
			applyPluginTheme(undefined);
			checkBarColors();
			host.dispose();
			states.dispose();
			view.close();
		};
	}, [view, store]);
	useEffect(checkBarColors);
	const project = machines.flatMap(machine => machine.projects).find(item => item.ref === target.ref);
	const chatId = view.chatId ?? ("chatId" in target ? target.chatId : undefined);
	const listed = project?.chats.find(chat => chat.id === chatId);
	const title = chatId ? displayedTitle(target.ref, chatId, listed?.title ?? liveTitle ?? target.title) : liveTitle ?? target.title;
	const actions = useChatActions({ ref: target.ref, chatId, title: listed?.task || title.startsWith(TASK_TITLE_PREFIX) ? taskDisplayTitle(title) : title,
		project: project?.project ?? "this project", allowed: client.connection.state.kind === "online" && !!project?.online && project.compatible && project.features.includes("chat.manage"),
		titleClass: "remote-header-chat-title" });
	const banner = state === "online" ? undefined
		: state === "connecting" ? "Connecting…"
			: state === "offline" ? client.connection.state.kind === "online" ? "The window is closed. This is the last saved state, read-only."
				: "No connection. This is the last loaded state, read-only."
				: view.reason ?? "The chat is closed.";
	return (
		<div ref={chatRoot} class="remote-root">
			<header class="remote-header" aria-hidden={files.length > 0} inert={files.length > 0}>
				<button class="remote-back" onClick={onBack} aria-label="Back to chats">‹</button>
				<div class="remote-header-info">
					{actions.titleNode}
					{project && <span class="remote-header-project">{project.project} · {project.machine}</span>}
				</div>
				{actions.triggerNode}
				{wide && <button class="remote-close" onClick={onBack} aria-label="Close chat">×</button>}
			</header>
			<div aria-hidden={files.length > 0} inert={files.length > 0}>{actions.panelNode}</div>
			{banner && <div class={`remote-banner remote-banner-${state}`}>{banner}</div>}
			{note && <div class="remote-banner" role="status">{note}</div>}
			<div class={`remote-chat-host ${state === "online" ? "" : "remote-chat-readonly"}`} aria-hidden={files.length > 0} inert={files.length > 0}>
				<App store={store} />
			</div>
			{files.length > 0 && (
				<FileViewer
					file={files[files.length - 1]}
					depth={files.length - 1}
					onBack={() => showFiles(opened.current.slice(0, -1))}
					onClose={() => showFiles([])}
					onPick={openFile}
				/>
			)}
		</div>
	);
}
