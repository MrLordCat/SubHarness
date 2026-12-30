import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ChatSessionActivity, ChatSessionActivityState, ChatSessionMeta } from "../shared/protocol";
import { formatAge } from "./format";
import {
	activeHighlightIndex,
	filterHistory,
	isTaskChat,
	layoutHistory,
	nextHighlightIndex,
	taskFromLabel,
	taskFromTitle,
	taskSearchOpens,
	taskSectionStatus,
	type HistoryEntry,
	type TaskEntry,
} from "./history-groups";
import { Chevron, Icon, type IconName } from "./icons";
import { useDismiss, useKeepInView } from "./popup";

interface ChatHistoryProps {
	title: string;
	sessions: ChatSessionMeta[] | undefined;
	activeId: string | undefined;
	activity: ChatSessionActivity[];
	activeRunning: boolean;
	openRequest: number;
	onList: () => void;
	onOpen: (sessionId: string) => void;
	onDelete: (sessionId: string) => void;
	onRename: (sessionId: string, title: string) => void;
	onExport: (sessionId: string) => void;
	onNewChat: () => void;
	/** Remote access is on, so chats can be shared; a shared chat can be unshared either way. */
	remoteEnabled?: boolean;
	onSetRemote?: (sessionId: string, remote: boolean) => void;
}

const STATUS_LABELS: Record<ChatSessionActivityState, string> = {
	running: "Running",
	approval: "Waiting for you",
	finished: "Finished",
};

const STATUS_ICONS: Record<ChatSessionActivityState, IconName> = {
	running: "dot",
	approval: "exclamation",
	finished: "check",
};

export function ChatHistory({ title, sessions, activeId, activity, activeRunning, openRequest, onList, onOpen, onDelete, onRename, onExport, onNewChat, remoteEnabled, onSetRemote }: ChatHistoryProps) {
	const instanceId = useId();
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	// Only this popup remembers the fold: task chats stay folded by default on a fresh window.
	const [tasksUserOpen, setTasksUserOpen] = useState(false);
	const [renaming, setRenaming] = useState<string>();
	const renameRef = useRef<HTMLInputElement>(null);
	const editingRef = useRef<string | undefined>(undefined);
	useLayoutEffect(() => {
		if (renaming) {
			renameRef.current?.focus();
			renameRef.current?.select();
		}
	}, [renaming]);
	/** Enter and blur save, Escape cancels; the blur after either finds nothing left to save. */
	const finishRename = (save: boolean) => {
		const id = editingRef.current;
		if (!id) {
			return;
		}
		editingRef.current = undefined;
		if (save) {
			onRename(id, renameRef.current?.value ?? "");
		}
		setRenaming(undefined);
	};
	const [highlight, setHighlight] = useState(0);
	const [scrollRequest, setScrollRequest] = useState(0);
	const [now, setNow] = useState(() => Date.now());
	const wrapperRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const popupRef = useRef<HTMLDivElement>(null);
	const lastRequest = useRef(openRequest);
	/** The chat the highlight follows when a new session list changes the rows under it. */
	const highlightIdRef = useRef<string | undefined>(undefined);
	/** Sessions arrived only after the popup opened, so the first real list still needs its open selection. */
	const awaitingListRef = useRef(false);
	const close = useCallback(() => setOpen(false), []);
	const requestScroll = useCallback(() => setScrollRequest(value => value + 1), []);
	const closeAndFocus = useCallback(() => {
		setOpen(false);
		triggerRef.current?.focus();
	}, []);
	useDismiss(wrapperRef, open, close);
	useKeepInView(popupRef, open);

	const filter = useMemo(() => filterHistory(sessions, query, now), [sessions, query, now]);
	const taskStatus = useMemo(() => taskSectionStatus(filter.tasks.map(task => task.session), activity), [filter, activity]);
	const activeIsTask = useMemo(() => (sessions ?? []).some(session => session.id === activeId && isTaskChat(session)), [sessions, activeId]);
	const searchOpensTasks = taskSearchOpens(query, filter.tasks.length);
	useEffect(() => {
		// A task chat in view or waiting for approval brings the section up; a manual fold afterwards still wins.
		if (activeIsTask || taskStatus === "approval") {
			setTasksUserOpen(true);
		}
	}, [activeIsTask, taskStatus]);
	const tasksOpen = searchOpensTasks || tasksUserOpen;
	const view = useMemo(() => layoutHistory(filter, tasksOpen, taskStatus), [filter, tasksOpen, taskStatus]);
	const groups = view.groups;
	const flat = view.flat;
	const toggleTasks = () => setTasksUserOpen(!tasksOpen);
	const activityById = useMemo(() => {
		const states = new Map<string, ChatSessionActivityState>();
		for (const entry of activity) {
			states.set(entry.id, entry.state);
		}
		return states;
	}, [activity]);
	const listId = `${instanceId}-list`;
	const tasksListId = `${instanceId}-tasks`;
	const optionId = (index: number) => `${instanceId}-option-${index}`;
	const highlighted = flat[highlight];

	const openPopup = useCallback(() => {
		const stamp = Date.now();
		const nextFilter = filterHistory(sessions, "", stamp);
		const nextStatus = taskSectionStatus(nextFilter.tasks.map(task => task.session), activity);
		const nextView = layoutHistory(nextFilter, tasksUserOpen, nextStatus);
		const index = activeHighlightIndex(nextView.flat, activeId);
		highlightIdRef.current = nextView.flat[index]?.id;
		awaitingListRef.current = sessions === undefined;
		setQuery("");
		setNow(stamp);
		setHighlight(index);
		requestScroll();
		onList();
		setOpen(true);
	}, [onList, sessions, activity, tasksUserOpen, activeId, requestScroll]);

	useEffect(() => {
		if (openRequest === lastRequest.current) {
			return;
		}
		lastRequest.current = openRequest;
		if (openRequest > 0) {
			openPopup();
		}
	}, [openRequest, openPopup]);

	useEffect(() => {
		if (open) {
			searchRef.current?.focus();
		}
	}, [open]);

	// Scroll on explicit navigation only: new rows from a toggle, refresh, delete, rename or activity change must not pull the list back.
	useEffect(() => {
		if (!open || scrollRequest === 0) {
			return;
		}
		document.getElementById(optionId(highlight))?.scrollIntoView({ block: "nearest" });
	}, [scrollRequest]);

	// A new list replaces the session objects; keep the highlight on the same chat, clamping it if that chat is gone or hidden.
	useEffect(() => {
		if (!open) {
			return;
		}
		if (awaitingListRef.current && sessions !== undefined) {
			awaitingListRef.current = false;
			const next = activeHighlightIndex(flat, activeId);
			highlightIdRef.current = flat[next]?.id;
			if (next !== highlight) {
				setHighlight(next);
			}
			requestScroll();
			return;
		}
		const next = nextHighlightIndex(flat, highlight, highlightIdRef.current);
		highlightIdRef.current = flat[next]?.id;
		if (next !== highlight) {
			setHighlight(next);
		}
	}, [flat]);

	const choose = (session: ChatSessionMeta) => {
		if (session.id !== activeId) {
			onOpen(session.id);
		}
		setOpen(false);
		triggerRef.current?.focus();
	};

	const createChat = () => {
		onNewChat();
		setOpen(false);
	};

	const moveHighlight = (delta: number) => {
		if (flat.length === 0) {
			highlightIdRef.current = undefined;
			setHighlight(0);
			return;
		}
		const base = Math.min(Math.max(highlight, 0), flat.length - 1);
		const next = (base + delta + flat.length) % flat.length;
		highlightIdRef.current = flat[next]?.id;
		setHighlight(next);
		requestScroll();
	};

	/** Filters by a new search text: starts on the active chat when visible, otherwise the first row. */
	const updateQuery = (value: string) => {
		const nextFilter = filterHistory(sessions, value, now);
		const nextStatus = taskSectionStatus(nextFilter.tasks.map(task => task.session), activity);
		const nextView = layoutHistory(nextFilter, taskSearchOpens(value, nextFilter.tasks.length) || tasksUserOpen, nextStatus);
		const index = activeHighlightIndex(nextView.flat, activeId);
		highlightIdRef.current = nextView.flat[index]?.id;
		setQuery(value);
		setHighlight(index);
		requestScroll();
	};

	const onPopupKeyDown = (event: KeyboardEvent) => {
		// List keys act only from the search box or the popup itself, not from a focused row button.
		const target = event.target;
		if (event.key !== "Escape" && target !== searchRef.current && target !== popupRef.current) {
			return;
		}
		switch (event.key) {
			case "ArrowDown":
				event.preventDefault();
				moveHighlight(1);
				break;
			case "ArrowUp":
				event.preventDefault();
				moveHighlight(-1);
				break;
			case "Enter":
				event.preventDefault();
				if (highlighted) {
					choose(highlighted);
				}
				break;
			case "Escape":
				event.preventDefault();
				closeAndFocus();
				break;
			case "Delete":
				if (query === "" && highlighted) {
					event.preventDefault();
					onDelete(highlighted.id);
				}
				break;
			default:
				break;
		}
	};

	const renderRow = (entry: HistoryEntry, task?: TaskEntry) => {
		const session = entry.session;
		const active = session.id === activeId;
		const selected = entry.index === highlight;
		const state = activityById.get(session.id) ?? (active && activeRunning ? "running" : undefined);
		const shareTitle = session.remote ? "Stop sharing with Remote" : "Share with Remote (phone and browser)";
		const shareHint = remoteEnabled
			? shareTitle
			: `${shareTitle}. Remote is off: run "SubHarness: Turn Remote On or Off" to turn it on.`;
		return (
			<div
				key={session.id}
				id={optionId(entry.index)}
				class={`history-row${active ? " history-active" : ""}${selected ? " picker-option-active" : ""}`}
				role="option"
				aria-selected={selected}
				aria-current={active ? "true" : undefined}
			>
				{renaming === session.id ? (
					<input
						ref={renameRef}
						class="history-rename-input"
						defaultValue={session.title}
						aria-label="Chat title"
						onBlur={() => finishRename(true)}
						onKeyDown={event => {
							// Keys typed here belong to the title, not to the chat list.
							event.stopPropagation();
							if (event.key === "Enter" || event.key === "Escape") {
								event.preventDefault();
								finishRename(event.key === "Enter");
							}
						}}
					/>
				) : <button type="button" class="history-open" onClick={() => choose(session)}>
					{state ? (
						<span class={`history-status history-status-${state}`} title={STATUS_LABELS[state]} aria-label={STATUS_LABELS[state]}>
							<Icon name={STATUS_ICONS[state]} size={12} filled={state === "running"} />
						</span>
					) : (
						<span class="history-status" aria-hidden="true" />
					)}
					<span class="history-row-title">{task ? task.displayTitle : session.title}</span>
					{task ? (
						<span class="history-task-from" title={taskFromTitle(task)}>{taskFromLabel(task)}</span>
					) : null}
					{session.remote ? <span class="history-remote" title="Shared with your other devices">remote</span> : null}
					<span class="history-row-age">{formatAge(session.updatedAt, now)}</span>
				</button>}
				{onSetRemote && (remoteEnabled || session.remote) ? (
					<button
						type="button"
						class={`history-share${session.remote ? " history-share-on" : ""}`}
						aria-pressed={session.remote === true}
						aria-label={shareTitle}
						title={shareHint}
						onClick={() => onSetRemote(session.id, session.remote !== true)}
					>
						<Icon name="sync" />
					</button>
				) : null}
				<button
					type="button"
					class="history-rename"
					aria-label={`Rename chat "${session.title}"`}
					title="Rename"
					onClick={() => {
						editingRef.current = session.id;
						setRenaming(session.id);
					}}
				>
					<Icon name="pencil" />
				</button>
				<button
					type="button"
					class="history-export"
					aria-label={`Export chat "${session.title}" to Markdown`}
					title="Export to Markdown"
					onClick={() => onExport(session.id)}
				>
					<Icon name="download" />
				</button>
				<button
					type="button"
					class="history-delete"
					aria-label={`Delete chat ${session.title}`}
					title="Delete chat"
					onClick={() => onDelete(session.id)}
				>
					<Icon name="trash" />
				</button>
			</div>
		);
	};

	return (
		<div class="history" ref={wrapperRef}>
			<button
				type="button"
				ref={triggerRef}
				class="history-trigger"
				aria-haspopup="dialog"
				aria-expanded={open}
				title="Show chats"
				onClick={() => (open ? setOpen(false) : openPopup())}
			>
				<span class="history-title">{title}</span>
				<Chevron open class="history-chevron" />
			</button>
			{open ? (
				<div ref={popupRef} class="picker-popup history-popup picker-popup-below" role="dialog" aria-label="Chats" onKeyDown={onPopupKeyDown}>
					<div class="history-top">
						<input
							ref={searchRef}
							class="picker-search"
							type="text"
							placeholder="Search chats…"
							aria-label="Search chats"
							role="combobox"
							aria-expanded="true"
							aria-controls={listId}
							aria-autocomplete="list"
							aria-activedescendant={highlighted ? optionId(highlight) : undefined}
							value={query}
							onInput={event => updateQuery(event.currentTarget.value)}
						/>
						<button type="button" class="history-new" onClick={createChat}>New chat</button>
					</div>
					<div id={listId} class="history-list" role="listbox" aria-label="Chats">
						{sessions === undefined ? (
							<div class="picker-empty">Loading…</div>
						) : groups.length === 0 && view.tasks.count === 0 ? (
							<div class="picker-empty">No chats match</div>
						) : (
							<>
								{groups.map(group => (
									<div class="picker-group" role="group" aria-label={group.label} key={group.label}>
										<div class="picker-group-label">{group.label}</div>
										{group.entries.map(entry => renderRow(entry))}
									</div>
								))}
								{view.tasks.count > 0 ? (
									<div class="picker-group history-tasks" role="group" aria-label={view.tasks.label}>
										<button
											type="button"
											class="history-tasks-toggle"
											aria-expanded={view.tasks.open}
											aria-controls={tasksListId}
											onClick={toggleTasks}
										>
											<Chevron open={view.tasks.open} />
											<span class="history-tasks-label">{view.tasks.label}</span>
											<span class="history-tasks-count">{view.tasks.count}</span>
											{view.tasks.status ? (
												<span
													class={`history-status history-status-${view.tasks.status}`}
													title={STATUS_LABELS[view.tasks.status]}
													aria-label={STATUS_LABELS[view.tasks.status]}
												>
													<Icon name={STATUS_ICONS[view.tasks.status]} size={12} filled={view.tasks.status === "running"} />
												</span>
											) : null}
										</button>
										<div id={tasksListId} class="history-tasks-list" hidden={!view.tasks.open}>
											{view.tasks.entries.map(entry => renderRow(entry, entry))}
										</div>
									</div>
								) : null}
							</>
						)}
					</div>
				</div>
			) : null}
		</div>
	);
}
