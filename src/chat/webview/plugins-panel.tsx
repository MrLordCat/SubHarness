import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ChatPluginChange, ChatPluginInfo } from "../shared/protocol";
import { postMessage } from "./api";
import { OPEN_PLUGINS_EVENT } from "./events";
import { Icon } from "./icons";
import { useDismiss, useKeepInView } from "./popup";

interface PluginsPanelProps {
	plugins: ChatPluginInfo[] | undefined;
	/** On a phone or in a browser: the log opens only in VS Code. */
	remote?: boolean;
	/** Remote is on, so plugins can go to the other computers. */
	canShare?: boolean;
	/** Why the last change did not work. */
	error?: string;
}

const STATE_TEXT: Record<ChatPluginInfo["state"], string> = {
	running: "running",
	ready: "on",
	off: "off",
	failed: "turned off after an error",
	available: "not installed",
};

export function PluginsPanel({ plugins, remote, canShare, error }: PluginsPanelProps) {
	const instanceId = useId();
	const [open, setOpen] = useState(false);
	const [expandedId, setExpandedId] = useState<string>();
	const [confirmId, setConfirmId] = useState<string>();
	const [pending, setPending] = useState<Set<string>>(() => new Set());
	const pendingRef = useRef(new Set<string>());
	const timersRef = useRef(new Map<string, number>());
	const wrapperRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const popupRef = useRef<HTMLDivElement>(null);
	const offered = plugins !== undefined;
	const close = useCallback(() => setOpen(false), []);
	const closeAndFocus = useCallback(() => {
		setOpen(false);
		triggerRef.current?.focus();
	}, []);

	useDismiss(wrapperRef, open && offered, close);
	useKeepInView(popupRef, open && offered);

	const openPopup = useCallback(() => {
		if (!offered) {
			return;
		}
		setExpandedId(undefined);
		setConfirmId(undefined);
		postMessage({ type: "listPlugins" });
		setOpen(true);
	}, [offered]);

	useEffect(() => {
		window.addEventListener(OPEN_PLUGINS_EVENT, openPopup);
		return () => window.removeEventListener(OPEN_PLUGINS_EVENT, openPopup);
	}, [openPopup]);

	useLayoutEffect(() => {
		if (!offered) {
			setOpen(false);
		} else if (open) {
			popupRef.current?.focus();
		}
	}, [open, offered]);

	useLayoutEffect(() => {
		for (const timer of timersRef.current.values()) {
			window.clearTimeout(timer);
		}
		timersRef.current.clear();
		pendingRef.current.clear();
		setPending(current => current.size === 0 ? current : new Set());
	}, [plugins]);

	useEffect(() => () => {
		for (const timer of timersRef.current.values()) {
			window.clearTimeout(timer);
		}
	}, []);

	const manage = (id: string, change: ChatPluginChange) => {
		if (pendingRef.current.has(id)) {
			return;
		}
		if (document.activeElement instanceof HTMLElement && wrapperRef.current?.contains(document.activeElement)) {
			popupRef.current?.focus({ preventScroll: true });
		}
		pendingRef.current.add(id);
		setPending(new Set(pendingRef.current));
		const timer = window.setTimeout(() => {
			pendingRef.current.delete(id);
			timersRef.current.delete(id);
			setPending(new Set(pendingRef.current));
		}, 5_000);
		timersRef.current.set(id, timer);
		postMessage({ type: "managePlugin", id, change });
	};

	if (!plugins) {
		return null;
	}

	const groups = [
		{ label: "Active", entries: plugins.filter(plugin => plugin.state === "running" || plugin.state === "ready") },
		{ label: "Inactive", entries: [...plugins.filter(plugin => plugin.state === "failed"), ...plugins.filter(plugin => plugin.state === "off")] },
		{ label: "In this project, not installed", entries: plugins.filter(plugin => plugin.state === "available" && !plugin.from) },
		{ label: "Shared, not installed here", entries: plugins.filter(plugin => plugin.state === "available" && plugin.from) },
	];

	const renderPlugin = (plugin: ChatPluginInfo) => {
		const expanded = expandedId === plugin.id;
		const busy = pending.has(plugin.id);
		const installed = plugin.state !== "available";
		const enabled = plugin.state === "running" || plugin.state === "ready";
		const bodyId = `${instanceId}-plugin-${encodeURIComponent(plugin.id)}`;
		return (
			<li class="plugins-entry" data-state={plugin.state} key={plugin.id}>
				<div class="plugins-row">
					<button
						type="button"
						class="plugins-row-button"
						aria-expanded={expanded}
						aria-controls={expanded ? bodyId : undefined}
						disabled={busy}
						onClick={() => {
							setConfirmId(undefined);
							setExpandedId(current => current === plugin.id ? undefined : plugin.id);
						}}
					>
						<span class="plugins-heading-line">
							<span class="plugins-name" title={plugin.name}>{plugin.name}</span>
							<span class="plugins-version">{plugin.version}</span>
						</span>
						<span class={`plugins-meta${plugin.state === "failed" ? " plugins-meta-failed" : ""}`}>
							{plugin.state === "available" && plugin.from ? `from ${plugin.from}` : STATE_TEXT[plugin.state]} · {plugin.scope === "project" ? "project" : "all projects"}{plugin.shared ? " · shared" : ""}
						</span>
					</button>
					{installed ? (
						<button
							type="button"
							class="plugins-switch"
							role="switch"
							aria-checked={enabled}
							aria-label={`${enabled ? "Turn off" : "Turn on"} ${plugin.name}`}
							disabled={busy}
							onClick={() => manage(plugin.id, enabled ? "disable" : "enable")}
						><span /></button>
					) : null}
				</div>
				{expanded ? (
					<div class="plugins-body" id={bodyId}>
						{plugin.description ? <p class="plugins-description">{plugin.description}</p> : null}
						{plugin.effects && plugin.effects.length > 0 ? <p class="plugins-description plugins-effects">{`It ${plugin.effects.join("; ")}.`}</p> : null}
						{plugin.problem ? <pre class="plugins-problem" tabIndex={0} aria-label="Problem details">{plugin.problem}</pre> : null}
						<div class="plugins-actions">
							{installed ? (
								<>
									{plugin.state === "failed" ? <button type="button" class="plugins-primary" disabled={busy} onClick={() => manage(plugin.id, "fix")}>Fix with the agent</button> : null}
									{remote ? null : <button type="button" class="memory-action" disabled={busy} onClick={() => manage(plugin.id, "log")}>Show log</button>}
									{plugin.update ? <button type="button" class="memory-action" disabled={busy} onClick={() => manage(plugin.id, "install")}>Update to {plugin.update}{plugin.from ? ` from ${plugin.from}` : ""}</button> : null}
									{plugin.previous ? <button type="button" class="memory-action" disabled={busy} onClick={() => manage(plugin.id, "rollback")}>Back to {plugin.previous}</button> : null}
									{plugin.shared || canShare ? (
										<button type="button" class="memory-action" disabled={busy}
											title={plugin.shared ? "Other windows can no longer install it; installed copies stay" : "Your other VS Code windows with Remote can install it"}
											onClick={() => manage(plugin.id, plugin.shared ? "unshare" : "share")}>{plugin.shared ? "Stop sharing" : "Share"}</button>
									) : null}
									{confirmId === plugin.id ? (
										<>
											<span class="memory-confirm">Remove?</span>
											<button type="button" class="memory-action memory-danger" aria-label={`Yes, remove ${plugin.name}`} disabled={busy} onClick={() => { setConfirmId(undefined); manage(plugin.id, "remove"); }}>Yes</button>
											<button type="button" class="memory-action" aria-label={`No, keep ${plugin.name}`} disabled={busy} onClick={() => setConfirmId(undefined)}>No</button>
										</>
									) : <button type="button" class="memory-action memory-danger" disabled={busy} onClick={() => setConfirmId(plugin.id)}>Remove</button>}
								</>
							) : <button type="button" class="plugins-primary" disabled={busy || Boolean(plugin.problem)} onClick={() => manage(plugin.id, "install")}>Install</button>}
						</div>
					</div>
				) : null}
			</li>
		);
	};

	return (
		<div class="plugins" ref={wrapperRef} onKeyDown={event => {
			if (open && event.key === "Escape") {
				event.preventDefault();
				closeAndFocus();
			}
		}}>
			<button
				type="button"
				ref={triggerRef}
				class="plugins-trigger"
				aria-label="Plugins"
				title="Plugins"
				aria-haspopup="dialog"
				aria-expanded={open}
				onClick={() => open ? close() : openPopup()}
			>
				<Icon name="plug" size={16} />
				{plugins.some(plugin => plugin.state === "failed") ? <span class="plugins-error-dot" title="A plugin was turned off after an error" /> : null}
			</button>
			{open ? (
				<div
					ref={popupRef}
					class="picker-popup plugins-popup"
					role="dialog"
					aria-label="Plugins"
					tabIndex={-1}
				>
					{error ? <pre class="plugins-problem" role="alert">{error}</pre> : null}
					{plugins.length === 0 ? (
						<div class="memory-empty">No plugins yet. Ask the agent to make one, for example: “show the metrics of my llama.cpp server in the chat”.</div>
					) : groups.filter(group => group.entries.length > 0).map(group => (
						<section class="plugins-group" key={group.label}>
							<h2 class="plugins-group-title">{group.label}</h2>
							<ul class="plugins-list">{group.entries.map(renderPlugin)}</ul>
						</section>
					))}
				</div>
			) : null}
		</div>
	);
}
