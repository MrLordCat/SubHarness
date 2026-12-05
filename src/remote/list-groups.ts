/** Pure display grouping for the Remote client's machine and project list; no DOM, so the tests load it in Node. */
import type { RemoteMachine, RemoteProject } from "./client-session";
import type { RemoteChatSummary } from "./protocol";

export interface RemoteListGroups {
	online: RemoteMachine[];
	offline: RemoteMachine[];
	offlineProjectCount: number;
	offlineLastSeen?: number;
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

function compareProjects(a: RemoteProject, b: RemoteProject): number {
	const aActivity = a.chats[0]?.updatedAt ?? Number.NEGATIVE_INFINITY;
	const bActivity = b.chats[0]?.updatedAt ?? Number.NEGATIVE_INFINITY;
	return newestFirst(aActivity, bActivity) || compareText(a.project, b.project) || compareText(a.ref, b.ref);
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
			if (project.online) {
				liveProjects.push(sorted);
			} else {
				offlineProjects.push(sorted);
				offlineProjectCount++;
				offlineLastSeen = offlineLastSeen === undefined ? project.updatedAt : Math.max(offlineLastSeen, project.updatedAt);
			}
		}
		if (liveProjects.length) {
			online.push({ ...machine, online: true, projects: liveProjects.sort(compareProjects) });
		}
		if (offlineProjects.length) {
			offline.push({ ...machine, online: false, projects: offlineProjects.sort(compareProjects) });
		}
	}
	online.sort(compareMachines);
	offline.sort(compareMachines);
	return { online, offline, offlineProjectCount, offlineLastSeen };
}

/** Open at the start of an all-offline period, then retain the user's choice until the next transition. */
export function resolveOfflineOpen(open: boolean | undefined, hasOnlineProjects: boolean, previouslyHadOnline?: boolean): boolean {
	if (!hasOnlineProjects && previouslyHadOnline !== false) {
		return true;
	}
	return open ?? false;
}
