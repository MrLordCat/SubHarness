import * as assert from "node:assert";
import type { RemoteMachine, RemoteProject } from "../remote/client-session";
import type { RemoteConnectionState } from "../remote/connection";
import {
	chatHandle, ExternalListBridge, findChat, findNewChatProject, listSnapshot, projectHandle,
} from "../remote-web/external-list";

const online: RemoteConnectionState = { kind: "online", endpointId: "private-endpoint", deviceState: "trusted", relayProtocol: 1, serverTime: 1 };

function project(ref: string, extra: Partial<RemoteProject> = {}): RemoteProject {
	return {
		ref, deviceId: "device", projectKey: "private-project-key", project: ref, machine: "box", app: "vscode/2",
		protocol: 1, online: true, compatible: true, endpointId: "private-endpoint", chats: [],
		acceptTasks: "allow", taskModels: [], taskTargets: [], features: [], plugins: [], updatedAt: 1, ...extra,
	};
}

function sample(): RemoteMachine[] {
	return [{
		deviceId: "device", name: "Box", online: true, projects: [
			project("a/b", { project: "Live", about: "private-about", features: ["chat.manage"], chats: [
				{ id: "c", title: "Older", state: "running", updatedAt: 1 },
				{ id: "new", title: "⇄ Newer", state: "approval", updatedAt: 3, preview: { role: "user", text: "Preview" }, task: { from: "Other project" } },
			] }),
			project("a", { project: "Offline", online: false, features: ["chat.manage"], chats: [
				{ id: "b/c", title: "Archived", state: "question", updatedAt: 2 },
			] }),
			project("incompatible", { compatible: false, features: ["chat.manage"], chats: [{ id: "blocked", title: "", state: "idle", updatedAt: 0 }] }),
			project("old", { project: "Old" }),
		],
	}];
}

function snapshot(extra: Partial<Parameters<typeof listSnapshot>[0]> = {}) {
	return listSnapshot({ connection: online, selfState: "trusted", catalogStatus: "ready", machines: sample(), linking: false, ...extra });
}

suite("Remote external list bridge", () => {
	test("sends a bounded allowlisted catalog with stable unique handles and activity", () => {
		const input = sample();
		const before = structuredClone(input);
		const result = snapshot({ machines: input, selection: { target: { ref: "a/b", chatId: "c", title: "Older" }, chatId: "c" } });
		assert.deepStrictEqual(input, before);
		assert.strictEqual(result.screen, "chat");
		assert.strictEqual(result.catalogStatus, "ready");
		assert.strictEqual(result.machines.length, 1, "a mixed live/offline machine is not duplicated");
		const projects = result.machines[0].projects;
		const live = projects.find(item => item.name === "Live")!;
		assert.deepStrictEqual(live.chats.map(chat => chat.title), ["⇄ Newer", "Older"]);
		assert.strictEqual(live.canManageChats, true);
		assert.deepStrictEqual(live.chats[0].task, { from: "Other project" });
		assert.strictEqual(projects.find(item => item.name === "Offline")?.canManageChats, false);
		assert.strictEqual(projects.find(item => item.name === "incompatible")?.canManageChats, false);
		assert.strictEqual(projects.find(item => item.name === "Old")?.canManageChats, false);
		assert.deepStrictEqual(live.chats[0].preview, { role: "user", text: "Preview" });
		assert.strictEqual(live.chats[0].state, "approval");
		assert.strictEqual(live.chats[0].updatedAt, 3);
		assert.deepStrictEqual(result.selection, { projectId: live.id, chatId: chatHandle("a/b", "c"), creating: false });
		assert.notStrictEqual(chatHandle("a/b", "c"), chatHandle("a", "b/c"), "composite IDs cannot collide");
		assert.notStrictEqual(chatHandle("a", "雪"), chatHandle("a", "☃"), "Unicode IDs remain distinct");
		assert.ok(!result.machines[0].id.includes("device"));
		assert.strictEqual(projectHandle("a/b"), snapshot().machines[0].projects.find(item => item.name === "Live")!.id);
		const serialized = JSON.stringify(result);
		for (const secret of ["private-project-key", "private-endpoint", "private-about", "taskModels", "endpointId", "deviceId"]) {
			assert.ok(!serialized.includes(secret), secret);
		}
	});

	test("resolves only catalog IDs and enforces the same compatibility and online rules", () => {
		const machines = sample();
		assert.deepStrictEqual(findChat(machines, chatHandle("a", "b/c")), { ref: "a", chatId: "b/c", title: "Archived" });
		assert.strictEqual(findChat(machines, chatHandle("incompatible", "blocked")), undefined);
		assert.deepStrictEqual(findChat(machines, chatHandle("incompatible", "blocked"), true), { ref: "incompatible", chatId: "blocked", title: "" }, "management reports the version error for a known online project");
		assert.strictEqual(findChat(machines, "made-up"), undefined);
		assert.strictEqual(findChat(machines, "made-up", true), undefined);
		assert.strictEqual(findChat(machines, chatHandle("a", "b/c"), true), undefined, "management requires an online project");
		assert.deepStrictEqual(findChat(machines, chatHandle("a/b", "c"), true), { ref: "a/b", chatId: "c", title: "Older" });
		assert.deepStrictEqual(findNewChatProject(machines, projectHandle("a/b")), { ref: "a/b", create: true, title: "New chat" });
		assert.strictEqual(findNewChatProject(machines, projectHandle("a")), undefined);
		assert.strictEqual(findNewChatProject(machines, projectHandle("incompatible")), undefined);
	});

	test("distinguishes loading, empty, linking, errors and reconnect without losing selection", () => {
		assert.strictEqual(snapshot({ selfState: undefined, catalogStatus: "loading" }).screen, "loading");
		assert.strictEqual(snapshot({ selfState: "pending", catalogStatus: "unavailable" }).screen, "link-this-device");
		assert.strictEqual(snapshot({ linking: true }).screen, "link-device");
		assert.strictEqual(snapshot({ catalogStatus: "loading" }).screen, "loading");
		assert.strictEqual(snapshot({ catalogStatus: "error" }).screen, "error");
		assert.deepStrictEqual(snapshot({ machines: [] }).machines, []);
		assert.strictEqual(snapshot({ machines: [] }).screen, "empty");
		const selection = { target: { ref: "a/b", create: true as const, title: "New chat" } };
		const waiting = snapshot({ connection: { kind: "waiting", reason: "private-reason", retryAt: 10, attempt: 1 }, catalogStatus: "stale", selection });
		assert.strictEqual(waiting.screen, "chat", "an open chat stays visible while the connection comes back");
		assert.strictEqual(snapshot({ connection: { kind: "connecting", attempt: 1 }, catalogStatus: "stale" }).screen, "loading");
		assert.strictEqual(snapshot({ connection: { kind: "connecting", attempt: 1 }, catalogStatus: "stale" }).machines.length, 1, "the last known list shows before the connection");
		assert.strictEqual(snapshot({ catalogStatus: "loading", selection }).screen, "chat");
		assert.strictEqual(snapshot({ catalogStatus: "error", selection }).screen, "error");
		assert.strictEqual(snapshot({ linking: true, selection }).screen, "link-device");
		assert.strictEqual(waiting.catalogStatus, "stale");
		assert.deepStrictEqual(waiting.selection, { projectId: projectHandle("a/b"), creating: true });
		assert.ok(!JSON.stringify(waiting).includes("private-reason"));
		for (const connection of [
			{ kind: "signedOut" as const },
			{ kind: "stopped" as const, reason: "forbidden" as const, message: "private-message" },
		]) {
			const denied = snapshot({ connection, catalogStatus: "unavailable", selection });
			assert.strictEqual(denied.screen, "status");
			assert.deepStrictEqual(denied.machines, []);
			assert.ok(!JSON.stringify(denied).includes("private-message"));
			assert.ok(denied.selection, "selection remains available for recovery");
		}
		assert.deepStrictEqual(snapshot({ selfState: "revoked" }).machines, []);
	});

	test("a kept list stands in the order of the live one and claims nothing to be online", () => {
		const machine = (deviceId: string, projects: RemoteProject[]): RemoteMachine => ({ deviceId, name: deviceId, online: projects.some(item => item.online), projects });
		const live = [machine("a", [project("a/closed", { online: false })]), machine("b", [project("b/closed", { online: false }), project("b/open")])];
		const kept = live.map(item => ({ ...item, online: false, projects: item.projects.map(({ online: was, ...rest }) => ({ ...rest, online: false, ...(was ? { wasOnline: true as const } : {}) })) }));
		const shown = snapshot({ machines: kept, connection: { kind: "connecting", attempt: 1 }, catalogStatus: "stale" }).machines;
		const order = (machines: typeof shown): string[][] => machines.map(item => item.projects.map(entry => entry.name));
		assert.deepStrictEqual(order(shown), [["b/open", "b/closed"], ["a/closed"]]);
		assert.deepStrictEqual(order(shown), order(snapshot({ machines: live }).machines));
		assert.deepStrictEqual(shown.map(item => [item.online, item.projects.map(entry => [entry.online, entry.wasOnline, entry.canManageChats])]), [
			[false, [[false, true, false], [false, undefined, false]]], [false, [[false, undefined, false]]],
		]);
		assert.ok(!snapshot({ machines: live }).machines.some(item => item.projects.some(entry => "wasOnline" in entry)));
	});

	test("publishes startup immediately, isolates listeners and snapshots, and unsubscribes", async () => {
		const bridge = new ExternalListBridge();
		const seen: string[] = [];
		bridge.subscribe(() => { throw new Error("host callback"); });
		const unsubscribe = bridge.subscribe(value => { seen.push(value.screen); value.machines.push({ id: "bad", name: "", online: false, projects: [] }); });
		assert.deepStrictEqual(seen, ["starting"]);
		assert.strictEqual(bridge.openChat("x"), false);
		assert.strictEqual(await bridge.refresh(), false);
		assert.deepStrictEqual(await bridge.renameChat("x", "Title"), { ok: false, reason: "The chat list is not ready." });
		assert.deepStrictEqual(await bridge.deleteChat("x"), { ok: false, reason: "The chat list is not ready." });
		bridge.update(snapshot());
		assert.deepStrictEqual(seen, ["starting", "empty"]);
		assert.strictEqual(bridge.getSnapshot().machines.length, 1);
		bridge.update(snapshot());
		assert.strictEqual(seen.length, 2, "unchanged snapshots do not fire");
		unsubscribe();
		bridge.failStartup();
		assert.strictEqual(bridge.getSnapshot().screen, "error");
		assert.strictEqual(seen.length, 2);
	});

	test("forwards every action and allows detaching the view", async () => {
		const bridge = new ExternalListBridge();
		const calls: string[] = [];
		bridge.setActions({
			openChat: id => { calls.push(id); return true; },
			createChat: id => { calls.push(id); return true; },
			renameChat: async (id, title) => { calls.push(`${id}:${title}`); return { ok: true }; },
			deleteChat: async id => { calls.push(id); return { ok: false, reason: "This chat is not in the list any more." }; },
			closeChat: () => { calls.push("close"); return true; },
			refresh: async () => { calls.push("refresh"); return true; },
			linkDevice: () => { calls.push("link"); return true; },
		});
		assert.ok(bridge.openChat("chat"));
		assert.ok(bridge.createChat("project"));
		assert.deepStrictEqual(await bridge.renameChat("chat", "Name"), { ok: true });
		assert.deepStrictEqual(await bridge.deleteChat("missing"), { ok: false, reason: "This chat is not in the list any more." });
		assert.ok(bridge.closeChat());
		assert.ok(await bridge.refresh());
		assert.ok(bridge.linkDevice());
		assert.deepStrictEqual(calls, ["chat", "project", "chat:Name", "missing", "close", "refresh", "link"]);
		bridge.setActions(undefined);
		assert.strictEqual(bridge.closeChat(), false);
	});
});
