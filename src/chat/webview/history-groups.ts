import type { ChatSessionActivity, ChatSessionMeta } from "../shared/protocol";
import { sessionGroup, type SessionGroup } from "./format";

export const TASKS_SECTION_LABEL = "Tasks from other projects";
export const TASK_TITLE_PREFIX = "⇄ ";
export const HISTORY_GROUP_ORDER: readonly SessionGroup[] = ["Today", "Yesterday", "Last 7 days", "Older"];

export type TaskStatus = "approval" | "running";

export interface HistoryEntry {
	session: ChatSessionMeta;
	index: number;
}

export interface HistoryGroup {
	label: SessionGroup;
	entries: HistoryEntry[];
}

export interface TaskInfo {
	session: ChatSessionMeta;
	displayTitle: string;
	project: string;
	machine: string;
}

export interface TaskEntry extends TaskInfo {
	index: number;
}

export interface TasksSection {
	label: string;
	open: boolean;
	count: number;
	entries: TaskEntry[];
	status?: TaskStatus;
}

export interface HistoryFilter {
	groups: HistoryGroup[];
	flat: ChatSessionMeta[];
	tasks: TaskInfo[];
}

export interface HistoryView {
	groups: HistoryGroup[];
	flat: ChatSessionMeta[];
	tasks: TasksSection;
}

/** A task chat is one another project's agent started here; the title prefix is only its display convention. */
export function isTaskChat(session: ChatSessionMeta): boolean {
	return session.delegatedFrom !== undefined;
}

/** Stored titles of task chats start with "⇄ "; rows show the rest. */
export function taskDisplayTitle(title: string): string {
	return title.startsWith(TASK_TITLE_PREFIX) ? title.slice(TASK_TITLE_PREFIX.length) : title;
}

export function taskInfo(session: ChatSessionMeta): TaskInfo | undefined {
	const from = session.delegatedFrom;
	if (!from) {
		return undefined;
	}
	return { session, displayTitle: taskDisplayTitle(session.title), project: from.project, machine: from.machine };
}

export function taskFromLabel(task: TaskInfo): string {
	return `from ${task.project}`;
}

export function taskFromTitle(task: TaskInfo): string {
	return `Task from ${task.project} on ${task.machine}`;
}

function matchesFields(query: string, ...fields: string[]): boolean {
	const tokens = query.toLowerCase().split(/\s+/).filter(token => token.length > 0);
	if (tokens.length === 0) {
		return true;
	}
	const haystack = fields.join(" ").toLowerCase();
	return tokens.every(token => haystack.includes(token));
}

/** Task chats also match their project name. */
export function sessionMatchesQuery(session: ChatSessionMeta, query: string): boolean {
	const from = session.delegatedFrom;
	return from ? matchesFields(query, session.title, from.project) : matchesFields(query, session.title);
}

/** Date groups hold only the user's own chats; matching task chats are collected for their own section. */
export function filterHistory(sessions: readonly ChatSessionMeta[] | undefined, query: string, now: number): HistoryFilter {
	const buckets = new Map<SessionGroup, ChatSessionMeta[]>();
	const tasks: TaskInfo[] = [];
	for (const session of sessions ?? []) {
		if (!sessionMatchesQuery(session, query)) {
			continue;
		}
		const task = taskInfo(session);
		if (task) {
			tasks.push(task);
			continue;
		}
		const label = sessionGroup(session.updatedAt, now);
		const bucket = buckets.get(label);
		if (bucket) {
			bucket.push(session);
		} else {
			buckets.set(label, [session]);
		}
	}
	const groups: HistoryGroup[] = [];
	const flat: ChatSessionMeta[] = [];
	for (const label of HISTORY_GROUP_ORDER) {
		const bucket = buckets.get(label);
		if (!bucket) {
			continue;
		}
		groups.push({
			label,
			entries: bucket.map(session => {
				const entry = { session, index: flat.length };
				flat.push(session);
				return entry;
			}),
		});
	}
	return { groups, flat, tasks };
}

/** Row indexes cover only visible rows, so a folded task section's rows are not in `flat`. */
export function layoutHistory(filter: HistoryFilter, tasksOpen: boolean, status?: TaskStatus): HistoryView {
	const open = tasksOpen && filter.tasks.length > 0;
	const flat = filter.flat.slice();
	const entries: TaskEntry[] = [];
	if (open) {
		for (const task of filter.tasks) {
			entries.push({ ...task, index: flat.length });
			flat.push(task.session);
		}
	}
	return {
		groups: filter.groups,
		flat,
		tasks: {
			label: TASKS_SECTION_LABEL,
			open,
			count: filter.tasks.length,
			entries,
			...(status ? { status } : {}),
		},
	};
}

/** Approval wins over running for the section's single status icon. */
export function taskSectionStatus(tasks: readonly ChatSessionMeta[], activity: readonly ChatSessionActivity[]): TaskStatus | undefined {
	const ids = new Set(tasks.map(session => session.id));
	let running = false;
	for (const entry of activity) {
		if (!ids.has(entry.id)) {
			continue;
		}
		if (entry.state === "approval") {
			return "approval";
		}
		if (entry.state === "running") {
			running = true;
		}
	}
	return running ? "running" : undefined;
}

export function taskSearchOpens(query: string, taskCount: number): boolean {
	return query.trim().length > 0 && taskCount > 0;
}

/** Highlight for an opened or re-searched list: the active chat when visible, otherwise the first row. */
export function activeHighlightIndex(flat: readonly { id: string }[], activeId: string | undefined): number {
	const found = activeId === undefined ? -1 : flat.findIndex(session => session.id === activeId);
	return found >= 0 ? found : 0;
}

/** Keeps the highlight on the same chat after the rows change, clamping the index when that chat is gone or hidden. */
export function nextHighlightIndex(flat: readonly { id: string }[], currentIndex: number, currentId: string | undefined): number {
	const found = currentId === undefined ? -1 : flat.findIndex(session => session.id === currentId);
	if (found >= 0) {
		return found;
	}
	return Math.min(Math.max(currentIndex, 0), Math.max(flat.length - 1, 0));
}
