/** The client's screens: connection state, linking, machines → projects → chats, and the chat itself. */
import { useEffect, useMemo, useRef, useState } from "preact/hooks";

import { App } from "../chat/webview/app";
import { ChatStore } from "../chat/webview/store";
import { REMOTE_VIEWER_COMMANDS } from "../remote/chat-protocol";
import type { RemoteChatView, RemoteChatViewState, RemoteMachine, RemoteProject } from "../remote/client-session";
import { isAccountReset, type RemoteConnectionState } from "../remote/connection";
import { LinkError } from "../remote/linking";
import { REMOTE_PROTOCOL_VERSION, type DeviceIdentity, type RemoteChatSummary } from "../remote/protocol";
import type { RemoteClient } from "./client";
import { forgetKeys } from "./keys";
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

type Target = { ref: string; chatId: string; title: string } | { ref: string; create: true; title: string };

export function Shell({ client }: { client: RemoteClient }) {
	useClient(client);
	const [target, setTarget] = useState<Target | undefined>(undefined);
	const state = client.connection.state;
	const selfState = client.directory.current?.selfState;
	// A tapped push opens its chat; a task request without a chat opens the list.
	useEffect(() => client.onPush(payload => {
		setTarget(payload.chatId ? { ref: payload.ref, chatId: payload.chatId, title: payload.title } : undefined);
	}), [client]);

	if (target && (state.kind === "online" || state.kind === "waiting" || state.kind === "connecting") && selfState !== "revoked") {
		return <ChatScreen client={client} target={target} onBack={() => setTarget(undefined)} />;
	}
	return (
		<div class="remote-root">
			<header class="remote-header">
				<span class="remote-title">SubHarness Remote</span>
				<ConnectionBadge state={state} />
			</header>
			<main class="remote-main">
				<Body client={client} state={state} onOpen={setTarget} />
			</main>
		</div>
	);
}

function ConnectionBadge({ state }: { state: RemoteConnectionState }) {
	const label = state.kind === "online" ? "online" : state.kind === "waiting" || state.kind === "connecting" ? "connecting…" : state.kind === "signedOut" ? "signed out" : state.kind === "stopped" ? "stopped" : "";
	return <span class={`remote-badge remote-badge-${state.kind}`}>{label}</span>;
}

function Body({ client, state, onOpen }: { client: RemoteClient; state: RemoteConnectionState; onOpen(target: Target): void }) {
	const now = useNow(1_000);
	switch (state.kind) {
		case "idle":
		case "connecting":
			return <p class="remote-note">Connecting to the relay…</p>;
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
		return <p class="remote-note">Loading your devices…</p>;
	}
	if (directory.selfState !== "trusted") {
		return <LinkThisDevice client={client} />;
	}
	return <Lists client={client} machines={client.account.machines} now={now} onOpen={onOpen} />;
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
			<p class="remote-muted">If this device was removed from your account, forget it and link it again.</p>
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
			<p>Your chats are end-to-end encrypted. A device you already use has to let this one in.</p>
			{code ? (
				<>
					<p>In VS Code, run <b>SubHarness: Link Another Device to Remote</b> and enter:</p>
					<p class="remote-code">{code}</p>
					{comparison
						? <p>Check that VS Code shows <b class="remote-code-small">{comparison.slice(0, 3)} {comparison.slice(3)}</b>, then confirm there.</p>
						: <p class="remote-muted">The code works for 5 minutes.</p>}
					<button class="remote-button remote-button-secondary" onClick={() => { abort.current?.abort(); setCode(undefined); }}>Cancel</button>
				</>
			) : <button class="remote-button" onClick={start}>Show a link code</button>}
			{error && <p class="remote-error">{error}</p>}
			<p class="remote-muted">Device ID: {client.keys.identity.deviceId.slice(0, 8)}</p>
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
					<p>Link this {kindLabel(question.peer.kind)} only if it shows <b class="remote-code-small">{question.code.slice(0, 3)} {question.code.slice(3)}</b>.</p>
					<p class="remote-muted">A linked device reads your shared chats and acts in them, including approving commands.</p>
					<div class="remote-row">
						<button class="remote-button" onClick={() => answer(true)}>Link</button>
						<button class="remote-button remote-button-secondary" onClick={() => answer(false)}>Decline</button>
					</div>
				</>
			) : (
				<form onSubmit={submit}>
					<p>Enter the code the new device shows.</p>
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

function Lists({ client, machines, now, onOpen }: { client: RemoteClient; machines: RemoteMachine[]; now: number; onOpen(target: Target): void }) {
	const [linking, setLinking] = useState(false);
	return (
		<>
			{linking ? <LinkAnother client={client} onDone={() => setLinking(false)} /> : (
				<div class="remote-row remote-toolbar">
					<button class="remote-button remote-button-secondary" onClick={() => setLinking(true)}>Link a device</button>
					<button class="remote-button remote-button-secondary" onClick={() => void client.account.refresh()}>Refresh</button>
				</div>
			)}
			{machines.length === 0 && (
				<div class="remote-card">
					<p>No shared chats yet.</p>
					<p class="remote-muted">In VS Code, turn on Remote and mark a chat with ⇅ in the chat history.</p>
				</div>
			)}
			{machines.map(machine => (
				<section class="remote-machine" key={machine.deviceId}>
					<h2 class="remote-machine-name"><span class={`remote-dot ${machine.online ? "remote-dot-online" : ""}`} />{machine.name}</h2>
					{machine.projects.map(project => <Project key={project.ref} project={project} now={now} onOpen={onOpen} />)}
				</section>
			))}
		</>
	);
}

function Project({ project, now, onOpen }: { project: RemoteProject; now: number; onOpen(target: Target): void }) {
	const status = !project.compatible
		? project.protocol > REMOTE_PROTOCOL_VERSION ? "update this app" : "update SubHarness in VS Code"
		: project.online ? "online" : `offline · ${ago(project.updatedAt, now)}`;
	return (
		<div class="remote-project">
			<div class="remote-project-head">
				<span class="remote-project-name">{project.project}</span>
				<span class="remote-muted">{status}</span>
				{project.online && project.compatible && (
					<button class="remote-button remote-button-small" onClick={() => onOpen({ ref: project.ref, create: true, title: "New chat" })}>New chat</button>
				)}
			</div>
			<ul class="remote-chats">
				{project.chats.map(chat => (
					<li key={chat.id}>
						<button class="remote-chat" disabled={!project.compatible} onClick={() => onOpen({ ref: project.ref, chatId: chat.id, title: chat.title })}>
							<span class="remote-chat-title">{chat.title || "Untitled chat"}</span>
							<ChatState state={chat.state} />
							<span class="remote-muted remote-chat-time">{ago(chat.updatedAt, now)}</span>
						</button>
					</li>
				))}
			</ul>
		</div>
	);
}

function ChatState({ state }: { state: RemoteChatSummary["state"] }) {
	if (state === "idle") {
		return null;
	}
	const label = state === "running" ? "working" : state === "approval" ? "needs approval" : "has a question";
	return <span class={`remote-state remote-state-${state}`}>{label}</span>;
}

function ChatScreen({ client, target, onBack }: { client: RemoteClient; target: Target; onBack(): void }) {
	const store = useMemo(() => new ChatStore(), [target]);
	const view = useMemo<RemoteChatView>(() => "create" in target ? client.account.newChat(target.ref) : client.account.openChat(target.ref, target.chatId), [client, target]);
	const [state, setState] = useState<RemoteChatViewState>(view.state);
	useEffect(() => {
		setChatSink(message => {
			// Drafts and the rest of the desktop-only UI stay in this page; the window refuses them otherwise.
			if (REMOTE_VIEWER_COMMANDS.has(message.type)) {
				void view.command(message);
			}
		});
		const host = view.onHost(message => store.receive(new MessageEvent("message", { data: message })));
		const states = view.onState(setState);
		setState(view.state);
		return () => {
			store.flushDraft();
			setChatSink(undefined);
			host.dispose();
			states.dispose();
			view.close();
		};
	}, [view, store]);
	const project = client.account.project(target.ref);
	const banner = state === "online" ? undefined
		: state === "connecting" ? "Connecting to the window…"
			: state === "offline" ? "The window is closed. This is the last saved state, read-only."
				: view.reason ?? "The chat is closed.";
	return (
		<div class="remote-root">
			<header class="remote-header">
				<button class="remote-back" onClick={onBack} aria-label="Back to chats">‹</button>
				<span class="remote-title">{project ? `${project.project} · ${project.machine}` : target.title}</span>
			</header>
			{banner && <div class={`remote-banner remote-banner-${state}`}>{banner}</div>}
			<div class={`remote-chat-host ${state === "online" ? "" : "remote-chat-readonly"}`}>
				<App store={store} />
			</div>
		</div>
	);
}
