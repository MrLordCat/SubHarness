import * as assert from "node:assert";
import type { ChatSessionActivity, ChatSessionMeta } from "../chat/shared/protocol";
import {
	activeHighlightIndex,
	filterHistory,
	isTaskChat,
	layoutHistory,
	nextHighlightIndex,
	sessionMatchesQuery,
	TASKS_SECTION_LABEL,
	taskDisplayTitle,
	taskFromLabel,
	taskFromTitle,
	taskInfo,
	taskSearchOpens,
	taskSectionStatus,
} from "../chat/webview/history-groups";

const NOW = new Date(2026, 11, 30, 12, 0, 0).getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function chat(id: string, title: string, updatedAt: number, extra: Partial<ChatSessionMeta> = {}): ChatSessionMeta {
	return { id, title, createdAt: updatedAt, updatedAt, messageCount: 1, ...extra };
}

function task(id: string, title: string, updatedAt: number, project: string, machine = "ChrisMain"): ChatSessionMeta {
	return chat(id, `⇄ ${title}`, updatedAt, { delegatedFrom: { project, machine } });
}

function activity(id: string, state: ChatSessionActivity["state"]): ChatSessionActivity {
	return { id, title: id, state };
}

function viewFor(
	sessions: readonly ChatSessionMeta[] | undefined,
	query: string,
	tasksOpen: boolean,
	activityList: readonly ChatSessionActivity[] = []
) {
	const filter = filterHistory(sessions, query, NOW);
	const status = taskSectionStatus(filter.tasks.map(task => task.session), activityList);
	return layoutHistory(filter, tasksOpen, status);
}

suite("Chat history groups", () => {
	test("keeps task chats out of date groups and after them", () => {
		const sessions = [
			chat("today", "Fix the build", NOW - HOUR),
			task("task", "Check the tests", NOW - 2 * HOUR, "c2c-marketplace"),
			chat("yesterday", "Older topic", NOW - DAY),
			chat("old", "Ancient topic", NOW - 10 * DAY),
		];
		const view = viewFor(sessions, "", false);
		assert.deepStrictEqual(view.groups.map(group => group.label), ["Today", "Yesterday", "Older"]);
		assert.deepStrictEqual(view.groups[0].entries.map(entry => entry.session.id), ["today"]);
		assert.deepStrictEqual(view.groups[1].entries.map(entry => entry.session.id), ["yesterday"]);
		assert.deepStrictEqual(view.groups[2].entries.map(entry => entry.session.id), ["old"]);
		assert.strictEqual(view.tasks.label, TASKS_SECTION_LABEL);
		assert.strictEqual(view.tasks.count, 1);
		assert.strictEqual(view.tasks.entries.length, 0, "folded by default");
		assert.deepStrictEqual(view.flat.map(session => session.id), ["today", "yesterday", "old"]);
	});

	test("numbers folded and open rows over visible entries only", () => {
		const sessions = [
			chat("today", "Fix the build", NOW - HOUR),
			task("task-a", "Task A", NOW - 2 * HOUR, "project-a"),
			chat("yesterday", "Older topic", NOW - DAY),
			task("task-b", "Task B", NOW - 3 * HOUR, "project-b"),
		];
		const filter = filterHistory(sessions, "", NOW);
		const folded = layoutHistory(filter, false);
		assert.deepStrictEqual(folded.groups.map(group => group.entries.map(entry => [entry.session.id, entry.index])), [[["today", 0]], [["yesterday", 1]]]);
		assert.deepStrictEqual(folded.flat.map(session => session.id), ["today", "yesterday"]);
		assert.deepStrictEqual(folded.tasks.entries, []);
		assert.strictEqual(folded.tasks.count, 2);
		assert.strictEqual(folded.tasks.open, false);

		const open = layoutHistory(filter, true);
		assert.deepStrictEqual(open.groups.map(group => group.entries.map(entry => [entry.session.id, entry.index])), [[["today", 0]], [["yesterday", 1]]]);
		assert.deepStrictEqual(open.tasks.entries.map(entry => [entry.session.id, entry.index]), [["task-a", 2], ["task-b", 3]]);
		assert.deepStrictEqual(open.flat.map(session => session.id), ["today", "yesterday", "task-a", "task-b"]);
		assert.strictEqual(open.tasks.open, true);
	});

	test("strips the task prefix and names the source project", () => {
		const session = task("task", "Review pull request", NOW, "c2c-marketplace", "ChrisMain");
		assert.strictEqual(isTaskChat(session), true);
		assert.strictEqual(isTaskChat(chat("own", "Own chat", NOW)), false);
		assert.strictEqual(taskDisplayTitle(session.title), "Review pull request");
		assert.strictEqual(taskDisplayTitle("Plain title"), "Plain title");
		const info = taskInfo(session);
		assert.ok(info);
		assert.strictEqual(taskFromLabel(info), "from c2c-marketplace");
		assert.strictEqual(taskFromTitle(info), "Task from c2c-marketplace on ChrisMain");
	});

	test("search matches the project name of a task chat", () => {
		const sessions = [
			chat("own", "Fix styling", NOW),
			task("remote-task", "Check the tests", NOW, "c2c-marketplace"),
			task("other-task", "Check the tests", NOW, "palworld-ops"),
		];
		assert.strictEqual(sessionMatchesQuery(sessions[1], "c2c"), true);
		assert.strictEqual(sessionMatchesQuery(sessions[1], "marketplace"), true);
		assert.strictEqual(sessionMatchesQuery(sessions[1], "tests"), true);
		assert.strictEqual(sessionMatchesQuery(sessions[0], "palworld"), false);
		const view = viewFor(sessions, "palworld", false);
		assert.deepStrictEqual(view.tasks.entries, [], "folded view still lists the matching task count");
		assert.strictEqual(view.tasks.count, 1);
		assert.deepStrictEqual(view.groups, []);
		assert.deepStrictEqual(view.flat, []);
		const open = viewFor(sessions, "palworld", true);
		assert.deepStrictEqual(open.tasks.entries.map(entry => [entry.session.id, entry.index]), [["other-task", 0]]);
		assert.deepStrictEqual(open.flat.map(session => session.id), ["other-task"]);
		const byTitle = viewFor(sessions, "styling", true);
		assert.deepStrictEqual(byTitle.groups.map(group => group.entries.map(entry => entry.session.id)), [["own"]]);
		assert.strictEqual(byTitle.tasks.count, 0);
		assert.strictEqual(byTitle.tasks.open, false);
		const none = viewFor(sessions, "no-such-chat", true);
		assert.strictEqual(none.tasks.count, 0);
		assert.strictEqual(none.tasks.open, false);
		assert.deepStrictEqual(none.flat, []);
		assert.deepStrictEqual(none.groups, []);
	});

	test("shows approval over running and ignores finished tasks", () => {
		const sessions = [
			task("running-task", "Running", NOW, "a"),
			task("waiting-task", "Waiting", NOW, "b"),
			chat("own-running", "Own running", NOW),
		];
		const tasks = sessions.filter(isTaskChat);
		assert.strictEqual(taskSectionStatus(tasks, [activity("running-task", "running")]), "running");
		assert.strictEqual(
			taskSectionStatus(tasks, [activity("running-task", "running"), activity("waiting-task", "approval")]),
			"approval",
			"approval wins over running"
		);
		assert.strictEqual(
			taskSectionStatus(tasks, [activity("running-task", "finished"), activity("waiting-task", "finished")]),
			undefined
		);
		assert.strictEqual(taskSectionStatus(tasks, [activity("own-running", "approval")]), undefined, "other chats do not count");
		const view = viewFor(sessions, "", false, [activity("waiting-task", "approval"), activity("running-task", "running")]);
		assert.strictEqual(view.tasks.status, "approval");
	});

	test("keeps the highlight on the same chat and clamps it when that chat is gone", () => {
		const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
		assert.strictEqual(nextHighlightIndex(rows, 0, "b"), 1, "same id moves with its row");
		assert.strictEqual(nextHighlightIndex(rows, 2, "a"), 0, "same id moves up");
		assert.strictEqual(nextHighlightIndex(rows, 2, "gone"), 2, "clamped to the last row when shorter");
		assert.strictEqual(nextHighlightIndex([{ id: "a" }, { id: "b" }], 4, "gone"), 1, "clamp after a delete at the bottom");
		assert.strictEqual(nextHighlightIndex(rows, 0, undefined), 0);
		assert.strictEqual(nextHighlightIndex([], 3, "gone"), 0, "empty list");
		assert.strictEqual(nextHighlightIndex([], 3, undefined), 0, "empty list without an id");
	});

	test("picks the active chat or the first row when opening or searching", () => {
		const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
		assert.strictEqual(activeHighlightIndex(rows, "c"), 2);
		assert.strictEqual(activeHighlightIndex(rows, "gone"), 0);
		assert.strictEqual(activeHighlightIndex(rows, undefined), 0);
		assert.strictEqual(activeHighlightIndex([], "a"), 0);
	});

	test("opens tasks for a typed search matching a task chat", () => {
		assert.strictEqual(taskSearchOpens("", 3), false);
		assert.strictEqual(taskSearchOpens("   ", 3), false);
		assert.strictEqual(taskSearchOpens("tests", 0), false);
		assert.strictEqual(taskSearchOpens("tests", 1), true);
	});

	test("shows no task section when there are no task chats", () => {
		const sessions = [chat("today", "Fix the build", NOW - HOUR), chat("yesterday", "Older topic", NOW - DAY)];
		const view = viewFor(sessions, "", true);
		assert.strictEqual(view.tasks.count, 0);
		assert.strictEqual(view.tasks.open, false);
		assert.deepStrictEqual(view.tasks.entries, []);
		assert.deepStrictEqual(view.flat.map(session => session.id), ["today", "yesterday"]);
		assert.deepStrictEqual(view.groups.map(group => group.label), ["Today", "Yesterday"]);
	});
});
