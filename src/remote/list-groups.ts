/** Pure display grouping for the Remote client's machine and project list; no DOM, so the tests load it in Node. */
import { TASK_TITLE_PREFIX } from "../chat/webview/history-groups";
import type { RemoteMachine, RemoteProject } from "./client-session";
import type { RemoteChatSummary } from "./protocol";

export interface RemoteListGroups {
	online: RemoteMachine[];
	offline: RemoteMachine[];
	offlineProjectCount: number;
	offlineLastSeen?: number;
}

export interface RemoteTaskGroups {
	chats: RemoteChatSummary[];
	tasks: RemoteChatSummary[];
	status?: "approval" | "question" | "running";
}

/** Separate task chats without changing either group's order. */
export function splitRemoteTasks(chats: readonly RemoteChatSummary[]): RemoteTaskGroups {
	const normal: RemoteChatSummary[] = [];
	const tasks: RemoteChatSummary[] = [];
	let status: RemoteTaskGroups["status"];
	for (const chat of chats) {
		if (!chat.task && !chat.title.startsWith(TASK_TITLE_PREFIX)) {
			normal.push(chat);
			continue;
		}
		tasks.push(chat);
		if (chat.state === "approval" || (chat.state === "question" && status !== "approval")
			|| (chat.state === "running" && status === undefined)) {
			status = chat.state;
		}
	}
	return { chats: normal, tasks, ...(status ? { status } : {}) };
}

// Code-point comparisons make ties independent of the current browser locale and input order.
function compareText(a: string, b: string): number {
	const left = a.toLowerCase();
	const right = b.toLowerCase();
	return left < right ? -1 : left > right ? 1 : a < b ? -1 : a > b ? 1 : 0;
}

function newestFirst(a: number, b: number): number {
	return a > b ? -1 : a < b ? 1 : 0;
}

function compareChats(a: RemoteChatSummary, b: RemoteChatSummary): number {
	return newestFirst(a.updatedAt, b.updatedAt) || compareText(a.title, b.title) || compareText(a.id, b.id);
}

// By name, not by activity: a project must not jump around the list each time one of its chats answers.
function compareProjects(a: RemoteProject, b: RemoteProject): number {
	return compareText(a.project, b.project) || compareText(a.ref, b.ref);
}

function compareMachines(a: RemoteMachine, b: RemoteMachine): number {
	return Number(b.online) - Number(a.online) || compareText(a.name, b.name) || compareText(a.deviceId, b.deviceId);
}

/** Split mixed machines without changing the account view or any of its arrays. */
export function groupRemoteList(machines: readonly RemoteMachine[]): RemoteListGroups {
	const online: RemoteMachine[] = [];
	const offline: RemoteMachine[] = [];
	let offlineProjectCount = 0;
	let offlineLastSeen: number | undefined;

	for (const machine of machines) {
		const liveProjects: RemoteProject[] = [];
		const offlineProjects: RemoteProject[] = [];
		for (const project of machine.projects) {
			const sorted = { ...project, chats: [...project.chats].sort(compareChats) };
			// A kept list stands as it was, so that it does not move when the connection is up a moment later.
			if (project.online || project.wasOnline) {
				liveProjects.push(sorted);
			} else {
				offlineProjects.push(sorted);
				offlineProjectCount++;
				offlineLastSeen = offlineLastSeen === undefined ? project.updatedAt : Math.max(offlineLastSeen, project.updatedAt);
			}
		}
		if (liveProjects.length) {
			online.push({ ...machine, online: liveProjects.some(project => project.online), projects: liveProjects.sort(compareProjects) });
		}
		if (offlineProjects.length) {
			offline.push({ ...machine, online: false, projects: offlineProjects.sort(compareProjects) });
		}
	}
	online.sort(compareMachines);
	offline.sort(compareMachines);
	return { online, offline, offlineProjectCount, offlineLastSeen };
}

/** Filter projects by name or their chats by title and preview, leaving grouping to groupRemoteList. */
export function filterRemoteList(machines: readonly RemoteMachine[], query: string): RemoteMachine[] {
	const wanted = query.trim().toLowerCase();
	if (!wanted) {
		return [...machines];
	}

	return machines.flatMap(machine => {
		const projects = machine.projects.flatMap(project => {
			const projectMatches = project.project.toLowerCase().includes(wanted);
			const chats = projectMatches
				? [...project.chats]
				: project.chats.filter(chat => (chat.title || "Untitled chat").toLowerCase().includes(wanted) || chat.preview?.text.toLowerCase().includes(wanted));
			return chats.length ? [{ ...project, chats }] : [];
		});
		return projects.length ? [{ ...machine, projects }] : [];
	});
}

export type RemoteChatTarget = { ref: string; chatId: string; title: string } | { ref: string; create: true; title: string };

/** A selected chat is identified by its project ref and chat id; create targets are not chats. */
export function isRemoteChatSelected(target: RemoteChatTarget | undefined, ref: string, chatId: string): boolean {
	return target !== undefined && !("create" in target) && target.ref === ref && target.chatId === chatId;
}

/** Show the list in overview, both panes in a wide chat, and only the chat on mobile. */
export function remotePaneVisibility(wide: boolean, chatOpen: boolean): { list: boolean; chat: boolean } {
	return { list: wide || !chatOpen, chat: chatOpen };
}

/** Open at the start of an all-offline period, then retain the user's choice until the next transition. */
export function resolveOfflineOpen(open: boolean | undefined, hasOnlineProjects: boolean, previouslyHadOnline?: boolean): boolean {
	if (!hasOnlineProjects && previouslyHadOnline !== false) {
		return true;
	}
	return open ?? false;
}
