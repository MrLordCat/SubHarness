import * as assert from "node:assert";
import type { RemoteMachine, RemoteProject } from "../remote/client-session";
import type { RemoteChatSummary } from "../remote/protocol";
import { groupRemoteList, resolveOfflineOpen } from "../remote/list-groups";

function chat(id: string, updatedAt: number, title = id): RemoteChatSummary {
	return { id, title, state: "idle", updatedAt };
}

function project(ref: string, extra: Partial<RemoteProject> = {}): RemoteProject {
	return {
		ref, deviceId: "device", projectKey: ref, project: ref, machine: "box", app: "vscode/2.2.3",
		protocol: 1, online: true, compatible: true, chats: [], acceptTasks: "allow", taskModels: [],
		taskTargets: [], updatedAt: 1, ...extra,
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
	test("splits mixed machines, retains incompatible live projects and orders projects and chats by activity", () => {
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
		assert.deepStrictEqual(groups.online[1].projects.map(item => item.ref), ["hot", "incompatible", "empty"]);
		assert.strictEqual(groups.online[1].projects[1].compatible, false);
		assert.deepStrictEqual(groups.online[1].projects[0].chats.map(item => item.id), ["late-a", "late-z", "older"]);
		assert.deepStrictEqual(groups.offline.map(item => item.deviceId), ["closed", "mixed"]);
		assert.deepStrictEqual(groups.offline.map(item => item.online), [false, false], "even a mixed machine has an offline copy");
		assert.deepStrictEqual(groups.offline[1].projects.map(item => item.ref), ["old", "old-empty"]);
		assert.deepStrictEqual(groups.offline[1].projects[0].chats.map(item => item.id), ["offline-newer", "offline-older"]);
		assert.strictEqual(groups.offlineProjectCount, 3);
		assert.strictEqual(groups.offlineLastSeen, 700, "last seen is based on the directory time, not chat activity");
		assert.deepStrictEqual(input, before);
		assert.notStrictEqual(groups.online[1], input[0]);
		assert.notStrictEqual(groups.online[1].projects[0].chats, input[0].projects[3].chats);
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
