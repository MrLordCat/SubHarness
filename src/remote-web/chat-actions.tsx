import { createContext } from "preact";
import { useContext, useId, useLayoutEffect, useRef, useState } from "preact/hooks";

type Result = { ok: true; title?: string } | { ok: false; reason: string };

export interface ChatManager {
	pending: ReadonlySet<string>;
	rename(ref: string, chatId: string, title: string): Promise<Result>;
	delete(ref: string, chatId: string): Promise<Result>;
}

export const ChatManagerContext = createContext<ChatManager | undefined>(undefined);
export const managementKey = (ref: string, chatId: string): string => JSON.stringify([ref, chatId]);

/** The title editor and actions are shared by the chat header and list rows. */
export function useChatActions({ ref, chatId, title, project, allowed, titleClass }: {
	ref: string; chatId?: string; title: string; project: string; allowed: boolean; titleClass: string;
}) {
	const manager = useContext(ChatManagerContext);
	const [mode, setMode] = useState<"closed" | "menu" | "rename" | "delete">("closed");
	const [error, setError] = useState<string | undefined>();
	const trigger = useRef<HTMLButtonElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const cancel = useRef<HTMLButtonElement>(null);
	const saving = useRef(false);
	const editing = useRef(false);
	const original = useRef(title);
	const id = useId();
	const busy = !!chatId && !!manager?.pending.has(managementKey(ref, chatId));
	const available = allowed && !!chatId && !!manager;

	useLayoutEffect(() => {
		if (!available && !busy && mode !== "closed") { editing.current = false; setMode("closed"); }
	}, [available, busy, mode]);

	useLayoutEffect(() => {
		if (mode === "rename") { input.current?.focus(); input.current?.select(); }
		if (mode === "menu") { panel.current?.querySelector<HTMLButtonElement>("button")?.focus(); }
	}, [mode]);

	useLayoutEffect(() => {
		if (mode === "delete" && !busy) { cancel.current?.focus(); }
	}, [mode, busy]);

	useLayoutEffect(() => {
		if (mode !== "menu") { return; }
		const escape = (event: KeyboardEvent): void => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setMode("closed");
				requestAnimationFrame(() => trigger.current?.focus());
			}
		};
		const outside = (event: PointerEvent): void => {
			if (event.target instanceof Node && !trigger.current?.contains(event.target) && !panel.current?.contains(event.target)) {
				setMode("closed");
			}
		};
		document.addEventListener("pointerdown", outside, true);
		document.addEventListener("keydown", escape, true);
		return () => {
			document.removeEventListener("pointerdown", outside, true);
			document.removeEventListener("keydown", escape, true);
		};
	}, [mode]);

	const focusTrigger = (): void => { requestAnimationFrame(() => trigger.current?.focus()); };
	const close = (focus: boolean): void => {
		editing.current = false;
		setMode("closed");
		if (focus) { focusTrigger(); }
	};
	const save = async (focus = false): Promise<void> => {
		if (!editing.current || saving.current || !manager || !chatId) { return; }
		const value = input.current?.value ?? original.current;
		editing.current = false;
		if (value === original.current) { setMode("closed"); if (focus) { focusTrigger(); } return; }
		saving.current = true;
		setError(undefined);
		try {
			const result = await manager.rename(ref, chatId, value);
			if (!result.ok) { setError(result.reason); }
		} catch {
			setError("The window did not answer. Try again.");
		} finally {
			saving.current = false;
			setMode("closed");
			if (focus) { focusTrigger(); }
		}
	};
	const remove = async (): Promise<void> => {
		if (saving.current || !manager || !chatId) { return; }
		saving.current = true;
		setError(undefined);
		try {
			const result = await manager.delete(ref, chatId);
			if (!result.ok) { setError(result.reason); }
			else { setMode("closed"); }
		} catch {
			setError("The window did not answer. Try again.");
		} finally {
			saving.current = false;
		}
	};
	const titleNode = mode === "rename" && available ? (
		<input ref={input} class={`${titleClass} remote-rename-input`} aria-label="Chat title" maxLength={120} defaultValue={original.current}
			disabled={busy} onBlur={() => void save()} onKeyDown={event => {
				if (event.key === "Enter") { event.preventDefault(); void save(true); }
				if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(true); }
			}} />
	) : <span class={titleClass}>{title || "Untitled chat"}</span>;
	const triggerNode = available ? (
		<button ref={trigger} type="button" class="remote-actions-trigger" aria-label="Chat actions" title="Chat actions"
			aria-haspopup="menu" aria-expanded={mode === "menu"} aria-controls={mode === "menu" ? id : undefined} disabled={busy || mode === "rename"}
			onClick={() => { setError(undefined); setMode(mode === "menu" ? "closed" : "menu"); }}>⋯</button>
	) : null;
	const panelNode = (
		<>
			{mode === "menu" && available && <div ref={panel} id={id} class="remote-actions-panel" role="menu" onKeyDown={event => {
				if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
					event.preventDefault();
					const buttons = [...(panel.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
					const current = buttons.findIndex(button => button === document.activeElement);
					const index = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
						: (current + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length;
					buttons[index]?.focus();
				}
			}}>
				<button type="button" role="menuitem" disabled={busy} onClick={() => { original.current = title; editing.current = true; setMode("rename"); }}>Rename</button>
				<button type="button" role="menuitem" disabled={busy} onClick={() => setMode("delete")}>Delete</button>
			</div>}
			{mode === "delete" && available && <div class="remote-actions-panel remote-delete-panel" role="group" aria-label="Confirm deletion" onKeyDown={event => {
				if (event.key === "Escape" && !busy) { event.preventDefault(); event.stopPropagation(); close(true); }
			}}>
				<span>Delete this chat from {project}? This cannot be undone.</span>
				<div class="remote-actions-buttons">
					<button type="button" class="remote-button" disabled={busy} onClick={() => void remove()}>Delete</button>
					<button ref={cancel} type="button" class="remote-button remote-button-secondary" disabled={busy} onClick={() => close(true)}>Cancel</button>
				</div>
			</div>}
			{error && <div class="remote-action-error remote-error" role="alert">{error}</div>}
		</>
	);
	return { editing: mode === "rename" && available, titleNode, triggerNode, panelNode };
}
