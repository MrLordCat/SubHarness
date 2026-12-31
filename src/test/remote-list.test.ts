import * as assert from "node:assert";
import type { RemoteMachine, RemoteProject } from "../remote/client-session";
import type { RemoteChatSummary } from "../remote/protocol";
import { filterRemoteList, groupRemoteList, isRemoteChatSelected, remotePaneVisibility, resolveOfflineOpen, splitRemoteTasks, type RemoteChatTarget } from "../remote/list-groups";

function chat(id: string, updatedAt: number, title = id, previewText?: string): RemoteChatSummary {
	const result: RemoteChatSummary = { id, title, state: "idle", updatedAt };
	if (previewText !== undefined) {
		result.preview = { role: "assistant", text: previewText };
	}
	return result;
}

function project(ref: string, extra: Partial<RemoteProject> = {}): RemoteProject {
	return {
		ref, deviceId: "device", projectKey: ref, project: ref, machine: "box", app: "vscode/2.2.3",
		protocol: 1, online: true, compatible: true, chats: [], acceptTasks: "allow", taskModels: [],
		taskTargets: [], features: [], plugins: [], updatedAt: 1, ...extra,
	};
}

function machine(deviceId: string, name: string, online: boolean, projects: RemoteProject[]): RemoteMachine {
	return { deviceId, name, online, projects };
}

function deepFreeze(value: unknown): void {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) {
			deepFreeze(child);
		}
	}
}

suite("Remote web list", () => {
	test("separates tasks in order, including older windows, and ranks waiting states", () => {
		const normal = chat("normal", 4);
		const tagged = { ...chat("tagged", 3, "Task"), task: { from: "Origin" }, state: "running" as const };
		const fallback = { ...chat("fallback", 2, "⇄ Older task"), state: "question" as const };
		const approval = { ...chat("approval", 1, "Task"), task: { from: "Other" }, state: "approval" as const };
		const input = [tagged, normal, fallback, approval];
		deepFreeze(input);
		assert.deepStrictEqual(splitRemoteTasks(input), { chats: [normal], tasks: [tagged, fallback, approval], status: "approval" });
		assert.strictEqual(splitRemoteTasks([approval, tagged, fallback]).status, "approval");
		assert.strictEqual(splitRemoteTasks([tagged, fallback]).status, "question");
		assert.strictEqual(splitRemoteTasks([fallback, tagged]).status, "question");
		assert.strictEqual(splitRemoteTasks([tagged]).status, "running");
		assert.deepStrictEqual(splitRemoteTasks([normal]), { chats: [normal], tasks: [] });
		assert.deepStrictEqual(splitRemoteTasks([]), { chats: [], tasks: [] });
	});

	test("splits mixed machines, retains incompatible live projects, orders projects by name and chats by activity", () => {
		const input = [
			machine("mixed", "Zulu", true, [
				project("empty", { updatedAt: 10_000 }),
				project("old", { online: false, updatedAt: 400, chats: [chat("offline-older", 40), chat("offline-newer", 80)] }),
				project("incompatible", { compatible: false, chats: [chat("incompatible-chat", 120)] }),
				project("hot", { chats: [chat("late-z", 300, "Same"), chat("older", 100), chat("late-a", 300, "Same")] }),
				project("old-empty", { online: false, updatedAt: 700 }),
			]),
			machine("other", "Alpha", false, [project("alpha", { chats: [chat("alpha-chat", 10)] })]),
			machine("closed", "Beta", false, [project("closed", { online: false, updatedAt: 600, chats: [chat("closed-chat", 900)] })]),
			machine("unused", "Empty", false, []),
		];
		const before = structuredClone(input);
		deepFreeze(input);

		const groups = groupRemoteList(input);
		assert.deepStrictEqual(groups.online.map(item => item.deviceId), ["other", "mixed"]);
		assert.deepStrictEqual(groups.online.map(item => item.online), [true, true], "live copies reflect their projects");
		assert.deepStrictEqual(groups.online[1].projects.map(item => item.ref), ["empty", "hot", "incompatible"]);
		assert.strictEqual(groups.online[1].projects[2].compatible, false);
		assert.deepStrictEqual(groups.online[1].projects[1].chats.map(item => item.id), ["late-a", "late-z", "older"]);
		assert.deepStrictEqual(groups.offline.map(item => item.deviceId), ["closed", "mixed"]);
		assert.deepStrictEqual(groups.offline.map(item => item.online), [false, false], "even a mixed machine has an offline copy");
		assert.deepStrictEqual(groups.offline[1].projects.map(item => item.ref), ["old", "old-empty"]);
		assert.deepStrictEqual(groups.offline[1].projects[0].chats.map(item => item.id), ["offline-newer", "offline-older"]);
		assert.strictEqual(groups.offlineProjectCount, 3);
		assert.strictEqual(groups.offlineLastSeen, 700, "last seen is based on the directory time, not chat activity");
		assert.deepStrictEqual(input, before);
		assert.notStrictEqual(groups.online[1], input[0]);
		assert.notStrictEqual(groups.online[1].projects[1].chats, input[0].projects[3].chats);

		// A chat that answers moves up inside its project; the project keeps its place.
		const answered = groupRemoteList([machine("mixed", "Zulu", true, [
			project("empty"), project("hot", { chats: [chat("older", 100)] }), project("incompatible", { chats: [chat("fresh", 5_000), chat("stale", 1)] }),
		])]);
		assert.deepStrictEqual(answered.online[0].projects.map(item => item.ref), ["empty", "hot", "incompatible"]);
		assert.deepStrictEqual(answered.online[0].projects[2].chats.map(item => item.id), ["fresh", "stale"]);
	});

	test("ties are deterministic regardless of input order", () => {
		const a = project("a", { project: "Same", chats: [chat("b", 50, "Same"), chat("a", 50, "Same")] });
		const b = project("b", { project: "Same", chats: [chat("other", 50)] });
		const first = machine("b", "Box", true, [b, a]);
		const second = machine("a", "Box", true, [project("only")]);
		const forward = groupRemoteList([first, second]);
		const reversed = groupRemoteList([
			{ ...second, projects: [...second.projects].reverse() },
			{ ...first, projects: [...first.projects].reverse().map(item => ({ ...item, chats: [...item.chats].reverse() })) },
		]);
		assert.deepStrictEqual(forward, reversed);
		assert.deepStrictEqual(forward.online.map(item => item.deviceId), ["a", "b"]);
		assert.deepStrictEqual(forward.online[1].projects.map(item => item.ref), ["a", "b"]);
		assert.deepStrictEqual(forward.online[1].projects[0].chats.map(item => item.id), ["a", "b"]);
	});

	test("filters by project, chat title, and preview without changing the input", () => {
		const input = [
			machine("one", "One", true, [
				project("web", { project: "Web Client", chats: [
					chat("deploy", 30, "Deploy workflow"),
					chat("preview", 20, "Small update", "Searchable preview text"),
					chat("other", 10, "Routine work"),
				] }),
				project("api", { project: "API", chats: [chat("parser", 5, "Refactor parser")] }),
				project("empty", { project: "Old Web Client" }),
			]),
			machine("unused", "Unused", false, []),
		];
		const before = structuredClone(input);
		deepFreeze(input);

		const byTitle = filterRemoteList(input, "  DEPLOY workflow ");
		assert.deepStrictEqual(byTitle[0].projects.map(item => item.chats.map(item => item.id)), [["deploy"]]);
		const byPreview = filterRemoteList(input, "SEARCHABLE PREVIEW");
		assert.deepStrictEqual(byPreview[0].projects.map(item => item.chats.map(item => item.id)), [["preview"]]);
		const byProject = filterRemoteList(input, "  WEB cLiEnT ");
		assert.deepStrictEqual(byProject[0].projects.map(item => item.chats.map(item => item.id)), [["deploy", "preview", "other"]]);
		assert.deepStrictEqual(filterRemoteList(input, "no match"), []);
		assert.deepStrictEqual(input, before);
	});

	test("finds the displayed fallback title of an untitled chat", () => {
		const input = [machine("one", "One", true, [project("p", { chats: [chat("untitled", 1, "")] })])];
		assert.deepStrictEqual(filterRemoteList(input, "untitled chat")[0].projects[0].chats.map(item => item.id), ["untitled"]);
	});

	test("keeps every machine and project for empty or whitespace-only searches", () => {
		const input = [
			machine("one", "One", true, [project("empty-project")]),
			machine("none", "No projects", false, []),
		];
		const before = structuredClone(input);
		deepFreeze(input);

		assert.deepStrictEqual(filterRemoteList(input, ""), input);
		assert.deepStrictEqual(filterRemoteList(input, " \t\n "), input);
		assert.deepStrictEqual(input, before);
	});

	test("filters mixed online and offline projects before grouping and counting", () => {
		const input = [
			machine("mixed", "Mixed", true, [
				project("live", { project: "Live", chats: [chat("live-hit", 3, "Needle live"), chat("live-miss", 2, "Other")] }),
				project("offline-shared", { project: "Shared archive", online: false, updatedAt: 120, chats: [chat("shared-hit", 4, "Needle shared"), chat("shared-miss", 1, "Other")] }),
			]),
			machine("archive", "Archive", false, [
				project("offline", { online: false, updatedAt: 200, chats: [chat("archive-hit", 5, "Needle archived")] }),
			]),
			machine("excluded", "Excluded", true, [project("excluded", { chats: [chat("miss", 1, "No match")] })]),
		];
		const before = structuredClone(input);
		deepFreeze(input);

		const groups = groupRemoteList(filterRemoteList(input, "needle"));
		assert.deepStrictEqual(groups.online.map(item => item.deviceId), ["mixed"]);
		assert.deepStrictEqual(groups.online[0].projects.map(item => item.ref), ["live"]);
		assert.deepStrictEqual(groups.online[0].projects[0].chats.map(item => item.id), ["live-hit"]);
		assert.deepStrictEqual(groups.offline.map(item => item.deviceId), ["archive", "mixed"]);
		assert.deepStrictEqual(groups.offline[0].projects.map(item => item.ref), ["offline"]);
		assert.deepStrictEqual(groups.offline[1].projects.map(item => item.ref), ["offline-shared"]);
		assert.strictEqual(groups.offlineProjectCount, 2);
		assert.strictEqual(groups.offlineLastSeen, 200);
		assert.deepStrictEqual(input, before);
	});

	test("selects a chat by both project ref and chat id, excluding new-chat targets", () => {
		const target: RemoteChatTarget = { ref: "project-a", chatId: "chat-a", title: "Chat" };
		assert.strictEqual(isRemoteChatSelected(target, "project-a", "chat-a"), true);
		assert.strictEqual(isRemoteChatSelected(target, "project-b", "chat-a"), false, "the same chat id in another project is not selected");
		assert.strictEqual(isRemoteChatSelected(target, "project-a", "chat-b"), false, "another chat in the same project is not selected");
		assert.strictEqual(isRemoteChatSelected(undefined, "project-a", "chat-a"), false);

		const createTarget: RemoteChatTarget = { ref: "project-a", create: true, title: "New chat" };
		assert.strictEqual(isRemoteChatSelected(createTarget, "project-a", "chat-a"), false);
	});

	test("shows the overview until a chat opens and switches panes on mobile", () => {
		assert.deepStrictEqual(remotePaneVisibility(true, false), { list: true, chat: false });
		assert.deepStrictEqual(remotePaneVisibility(true, true), { list: true, chat: true });
		assert.deepStrictEqual(remotePaneVisibility(false, false), { list: true, chat: false });
		assert.deepStrictEqual(remotePaneVisibility(false, true), { list: false, chat: true });
	});

	test("handles no projects and all-offline projects, including a zero last-seen time", () => {
		assert.deepStrictEqual(groupRemoteList([]), { online: [], offline: [], offlineProjectCount: 0, offlineLastSeen: undefined });
		const groups = groupRemoteList([machine("one", "One", false, [project("archived", { online: false, updatedAt: 0 })])]);
		assert.strictEqual(groups.online.length, 0);
		assert.strictEqual(groups.offlineProjectCount, 1);
		assert.strictEqual(groups.offlineLastSeen, 0);
	});

	test("opens on initial all-offline state regardless of the remembered choice", () => {
		for (const preference of [undefined, false, true]) {
			assert.strictEqual(resolveOfflineOpen(preference, false), true);
		}
		assert.strictEqual(resolveOfflineOpen(undefined, true), false);
		assert.strictEqual(resolveOfflineOpen(false, true), false);
		assert.strictEqual(resolveOfflineOpen(true, true), true);
	});

	test("reopens once on each online-to-offline transition and respects later toggles", () => {
		let open = resolveOfflineOpen(false, true);
		open = resolveOfflineOpen(open, false, true);
		assert.strictEqual(open, true, "the last live project went offline");
		open = false; // The user collapses the section during the offline period.
		open = resolveOfflineOpen(open, false, false);
		assert.strictEqual(open, false, "ordinary offline updates keep the user's choice");
		open = resolveOfflineOpen(open, true, false);
		assert.strictEqual(open, false, "coming online does not change the choice");
		open = resolveOfflineOpen(open, false, true);
		assert.strictEqual(open, true, "a later offline period opens it again");
		assert.strictEqual(resolveOfflineOpen(true, false, false), true, "an explicit expansion also remains open");
	});
});
