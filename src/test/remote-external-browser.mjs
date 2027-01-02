// Optional real-browser smoke test: node src/test/remote-external-browser.mjs
// Bundles the actual Shell with an in-memory client; it never contacts a relay.
import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import console from "node:console";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { URL } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";

// Node 20.10–21 expose WebSocket behind this flag; the test adds no browser-driver dependency.
if (!globalThis.WebSocket) {
	const flag = "--experimental-websocket";
	if (!process.allowedNodeEnvironmentFlags.has(flag) || process.execArgv.includes(flag)) {
		throw new Error("The touch browser test needs Node 20.10 or later with WebSocket support.");
	}
	const args = [...process.execArgv.filter(arg => arg !== "--no-experimental-websocket"), flag, ...process.argv.slice(1)];
	const child = spawnSync(process.execPath, args, { stdio: "inherit" });
	if (child.error) { throw child.error; }
	process.exit(child.status ?? 1);
}

const fixture = String.raw`
import "./src/remote-web/vscode-shim";
import "./src/chat/webview/chat.css";
import "./src/remote-web/remote.css";
import { render } from "preact";
import { Shell } from "./src/remote-web/shell";
import { ExternalListBridge, chatHandle, projectHandle } from "./src/remote-web/external-list";
import { watchBarColors } from "./src/remote-web/bar-colors";
import { applyTheme } from "./src/remote-web/theme";

applyTheme("dark");
const external = !location.search.includes("legacy");
const bridge = external ? new ExternalListBridge() : undefined;
const listeners = new Set();
// The narrow window stands for a phone: no mouse, an on-screen keyboard.
if (innerWidth <= 600) {
  const matchMedia = window.matchMedia.bind(window);
  window.matchMedia = query => query.includes("hover: none") ? { matches: true, addEventListener() {}, removeEventListener() {} } : matchMedia(query);
}
const commands = [];
const project = {
  ref: "device/project", deviceId: "device", projectKey: "project", project: "Project",
  machine: "Machine", app: "vscode/2.3.3", protocol: 1, online: true, compatible: true,
  endpointId: "window", updatedAt: 123, features: ["chat.manage"], acceptTasks: "allow", taskModels: [], taskTargets: [],
  chats: [
    { id: "a", title: "A long chat title that should fit on one line", state: "running", updatedAt: 12, preview: { role: "user", text: "Hello" } },
    { id: "b", title: "Second", state: "idle", updatedAt: 11 },
    ...(!external ? [{ id: "task", title: "⇄ Task from elsewhere", state: "idle", updatedAt: 10, task: { from: "Other" } }] : []),
  ],
};
const machine = { deviceId: "device", name: "Machine", online: true, projects: [project] };
let hold = external;
let failNext = false;
let failRename = false;
let deleteCalls = 0;
let createdCount = 0;
let directoryRefreshes = 0;
let accountRefreshes = 0;
let reconnects = 0;
let held = [];
const connection = { state: { kind: "online", endpointId: "relay-1", deviceState: "trusted", relayProtocol: 1, serverTime: 0 }, reconnectNow() { reconnects++; } };
const directory = {
  current: { selfState: "trusted", devices: [] }, pendingOnRefresh: false,
  async refresh() {
    directoryRefreshes++;
    if (this.pendingOnRefresh) { this.pendingOnRefresh = false; this.current = { selfState: "pending", devices: [] }; emit(); }
    return this.current;
  },
};
const emit = () => { for (const listener of listeners) listener(); };
const init = id => ({
  type: "init", session: { id, title: id === "a" ? "A long chat title that should fit on one line" : id, createdAt: 1, updatedAt: 1, remote: true },
  messages: [
    { id: "user", role: "user", turn: 1, createdAt: 1, parts: [{ kind: "text", text: "Can you make this chat work better on a phone?" }] },
    { id: "assistant", role: "assistant", turn: 1, createdAt: 2, modelId: "model", usage: { promptTokens: 347000, cachedTokens: 343530 },
      parts: [{ kind: "text", text: "The messages and composer now use the available width while keeping their controls accessible." }] },
  ],
  models: [{ provider: "Claude 1", models: [{ id: "model", name: "Opus 5.5", maxInputTokens: 475000,
    thinking: { levels: [{ value: "low", label: "Low" }, { value: "high", label: "High" }], default: "low" } }] }],
  selectedModelId: "model", selectedThinking: "low",
  tools: [{ id: "tools", label: "Tools", tools: Array.from({ length: 77 }, (_, i) => ({ name: "tool" + i, description: "Tool", enabled: i < 44 })) }],
  approvals: [], changes: { files: [{ id: "change", path: "src/phone.css", status: "modified", additions: 12, deletions: 3 }], sinceTurn: [{ turn: 1, files: 1 }] }, quota: [{ provider: "Claude 1", windows: [{ label: "5h", percent: 0 }] }],
  activity: [{ id: "other", title: "Other chat", state: "running" }], run: { running: false }, favoriteModels: ["model"],
  contextSettings: { shared: 258400, sharedMin: 131072, sharedMax: 1048576, followCodex: false, switchTokens: 250000, switchMin: 32768, switchMax: 1048576,
    cleaningTarget: 60, cleaningTargetMin: 20, cleaningTargetMax: 80, cleaningBudget: 1048576, compactionModel: "" },
});
function view(ref, id) {
  return {
    ref, chatId: id, state: "online",
    onHost(listener) { const timer = setTimeout(() => listener(init(id)), 10); return { dispose() { clearTimeout(timer); } }; },
    onState() { return { dispose() {} }; },
    close() {}, command: async message => { commands.push(message); return true; }, readFile: async () => undefined,
  };
}
const account = {
  machines: [machine],
  project(ref) { return this.machines.flatMap(item => item.projects).find(item => item.ref === ref); },
  refresh() {
    accountRefreshes++;
    if (failNext) { failNext = false; return Promise.reject(new Error("private-error")); }
    return hold ? new Promise(resolve => held.push(resolve)) : Promise.resolve();
  },
  settle() { return this.refresh(); },
  openChat(ref, id) { return view(ref, id); },
  newChat(ref) { createdCount++; return view(ref, "created"); },
	async renameChat(ref, id, title) {
		assert(ref === project.ref && project.chats.some(chat => chat.id === id), "rename target");
		if (failRename) { failRename = false; return { ok: false, reason: "Rename was rejected by the window." }; }
		project.chats = project.chats.map(chat => chat.id === id ? { ...chat, title } : chat);
		publishProject();
		return { ok: true, title };
	},
	async deleteChat(ref, id) {
		assert(ref === project.ref && project.chats.some(chat => chat.id === id), "delete target");
		deleteCalls++;
		project.chats = project.chats.filter(chat => chat.id !== id);
		publishProject();
		return { ok: true };
	},
};
function publishProject() {
	account.machines = [{ ...machine, projects: [project] }];
	emit();
}
const client = {
  connection, directory, account, host: { platform: "web" }, keys: { identity: { kind: "web" } },
  onDidChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  onPush() { return () => {}; },
};
const release = () => { hold = false; for (const resolve of held.splice(0)) resolve(); };
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const wait = async (predicate, message) => {
  for (let i = 0; i < 250; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error("Timeout: " + message);
};
const visible = selector => {
  const element = document.querySelector(selector);
  return !!element && getComputedStyle(element).display !== "none" && element.getBoundingClientRect().width > 0;
};
const screen = () => bridge.getSnapshot().screen;
let stockSeen = false;
const observer = new MutationObserver(() => {
  if (external && document.querySelector(".remote-split-list .remote-search, .remote-split-list .remote-chat, .remote-skeleton")) stockSeen = true;
});
observer.observe(document.getElementById("root"), { subtree: true, childList: true });
render(<Shell client={client} external={bridge} />, document.getElementById("root"));
const bars = [];
watchBarColors({ setBarColors: colors => bars.push(colors) });

/** The header and the input reach under the system bars, their contents do not, and the host learns both colours. */
async function checkSystemBars() {
  const set = (top, bottom) => {
    document.documentElement.style.setProperty("--remote-safe-top", top + "px");
    document.documentElement.style.setProperty("--remote-safe-bottom", bottom + "px");
  };
  const header = document.querySelector(".remote-split-chat > .remote-root > .remote-header");
  const box = document.querySelector(".chat-dock > .composer .composer-box");
  const before = { header: header.getBoundingClientRect().height, box: box.getBoundingClientRect().bottom };
  set(32, 24);
  const now = header.getBoundingClientRect();
  assert(now.top === 0 && Math.abs(now.height - before.header - 32) < 1, "header does not fill the status bar");
  assert(header.querySelector(".remote-header-info").getBoundingClientRect().top >= 32, "title is under the status bar");
  assert(Math.abs(before.box - box.getBoundingClientRect().bottom - 24) < 1, "input does not stay above the navigation bar");
  if (innerWidth <= 600) {
    const dock = document.querySelector(".chat-dock").getBoundingClientRect();
    assert(Math.abs(dock.bottom - innerHeight) < 1, "input sheet does not reach the bottom edge");
    document.querySelector(".model-picker .picker-trigger").click();
    await wait(() => document.querySelector(".model-popup"), "model sheet");
    await new Promise(resolve => setTimeout(resolve, 250));
    const sheet = document.querySelector(".model-popup");
    assert(Math.abs(sheet.getBoundingClientRect().bottom - innerHeight) < 1 && parseFloat(getComputedStyle(sheet).paddingBottom) >= 24, "sheet does not fill the navigation bar");
    document.querySelector(".model-picker .picker-trigger").click();
    await wait(() => !document.querySelector(".model-popup"), "model sheet closed");
  }
  await wait(() => bars.at(-1)?.top === getComputedStyle(header).backgroundColor, "top colour");
  if (innerWidth <= 600) {
    await wait(() => bars.at(-1).bottom === getComputedStyle(document.querySelector(".chat-dock")).backgroundColor, "bottom colour");
  }
  applyTheme("light");
  await wait(() => bars.at(-1).top === getComputedStyle(header).backgroundColor && bars.at(-1).top !== bars[0].top, "colours after a theme change");
  applyTheme("dark");
  set(0, 0);
}

async function checkPhoneChatLayout() {
  if (innerWidth > 600) return;
  const header = document.querySelector(".remote-split-chat > .remote-root > .remote-header");
  const back = header.querySelector(".remote-back").getBoundingClientRect();
  const headerBox = header.getBoundingClientRect();
	const title = header.querySelector(".remote-header-chat-title").getBoundingClientRect();
	const contextLine = header.querySelector(".remote-header-project").getBoundingClientRect();
	const actions = header.querySelector(".remote-actions-trigger").getBoundingClientRect();
	assert(headerBox.height <= 56, "phone header is taller than 56px");
	assert(back.width >= 40 && back.height >= 40, "Back target is smaller than 40px");
	assert(actions.width >= 40 && actions.height >= 40 && visible(".remote-split-chat > .remote-root > .remote-header > .remote-actions-trigger"),
		"actions are hidden or the target is smaller than 40px");
	assert(header.querySelector(".remote-actions-trigger").contains(document.elementFromPoint((actions.left + actions.right) / 2, (actions.top + actions.bottom) / 2)),
		"actions are covered");
	assert(document.activeElement === header.querySelector(".remote-back"), "Back did not receive focus on open");
	assert(title.left >= back.right && title.top >= headerBox.top && title.bottom <= contextLine.top + 1,
		"chat title is not above the project line beside Back");
	assert(contextLine.bottom <= headerBox.bottom && contextLine.left >= back.right, "project line is outside the header");
	assert(title.right <= actions.left && contextLine.right <= actions.left, "actions overlap the header text");
	assert(!visible(".chat-header .history-trigger"), "the unavailable history control is visible");
  const pane = document.querySelector(".remote-split-chat").getBoundingClientRect();
  const composer = document.querySelector(".chat-dock > .composer").getBoundingClientRect();
  const box = document.querySelector(".chat-dock > .composer .composer-box");
  assert(Math.abs(composer.left - pane.left) < 1 && Math.abs(composer.right - pane.right) < 1,
    "composer does not reach the edges");
  assert(parseFloat(getComputedStyle(box).borderLeftWidth) === 0, "composer has an outer frame");
  const panel = document.querySelector(".chat-dock > .changes-panel");
  const panelBox = panel.getBoundingClientRect();
  assert(panelBox.left === composer.left && panelBox.right === composer.right && Math.abs(panelBox.bottom - composer.top) < 1 &&
    parseFloat(getComputedStyle(panel).borderLeftWidth) === 0, "the changed files are not a row of the input's sheet");
  assert(panel.querySelector(".changes-keep").getBoundingClientRect().height >= 32, "Keep is too small for a finger");
  const message = document.querySelector(".chat-message:has(.msg-assistant)");
  const messageStyle = getComputedStyle(message);
  assert(message.getBoundingClientRect().width === pane.width && parseFloat(messageStyle.paddingLeft) === 8 &&
    parseFloat(messageStyle.paddingRight) === 8, "assistant message is not edge to edge with 8px text padding");
  assert(getComputedStyle(message.querySelector(".md")).fontSize === getComputedStyle(document.querySelector(".chat-root")).fontSize,
    "message font size changed");
  assert(parseFloat(getComputedStyle(document.querySelector(".user-bubble")).borderLeftWidth) === 0, "user message has an outer frame");
  const row = document.querySelector(".chat-dock > .composer .composer-row").getBoundingClientRect();
  assert(row.height <= 36, "composer controls take more than one row");
  for (const selector of [".model-picker", ".thinking-picker", ".quota-chip .composer-wide", ".quota-picker", ".context-indicator", ".composer-buttons", ".user-copy"]) {
    const element = document.querySelector(selector);
    assert(element && visible(selector), selector + " is missing");
    const rect = element.getBoundingClientRect();
    assert(rect.left >= 0 && rect.right <= innerWidth, selector + " is outside the viewport");
  }
  for (const [trigger, popup] of [
    [".model-picker .picker-trigger", ".model-popup"],
    [".thinking-picker .picker-trigger", ".thinking-popup"],
    [".quota-chip", ".quota-popup"], [".context-trigger", ".context-popup"],
  ]) {
    document.querySelector(trigger).click();
    await wait(() => document.querySelector(popup), popup + " did not open");
    await new Promise(resolve => setTimeout(resolve, 30));
    const element = document.querySelector(popup);
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
    assert(rect.left >= 0 && rect.right <= innerWidth && rect.height > 0 && element.contains(hit),
      popup + " is clipped or covered");
    assert(rect.left === 0 && rect.right === innerWidth, popup + " is not as wide as the screen");
    assert(!document.activeElement.matches("input, textarea"), popup + " raised the keyboard");
    document.querySelector(trigger).click();
    await wait(() => !document.querySelector(popup), popup + " did not close");
  }
  assert(!document.querySelector(".tool-picker"), "Tools shows, though the window takes no tool choices from here");
  document.querySelector(".context-trigger").click();
  await wait(() => document.querySelector(".context-popup .context-slider"), "context settings");
  const slider = document.querySelector(".context-popup .context-slider");
  slider.value = "40";
  slider.dispatchEvent(new Event("change", { bubbles: true }));
  assert(JSON.stringify(commands.at(-1)) === JSON.stringify({ type: "saveContextSettings", change: { cleaningTarget: 40 } }), "the cleaning target was not sent");
  document.querySelector(".context-popup .popup-head-close").click();
  await wait(() => !document.querySelector(".context-popup"), "Close of the context sheet");
  const input = document.querySelector(".composer textarea");
  input.value = "one line";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await wait(() => !document.querySelector(".send-button").disabled, "Send enabled");
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  input.dispatchEvent(enter);
  assert(!enter.defaultPrevented && !commands.some(message => message.type === "send"), "Enter on a touch keyboard sent the message");
  document.querySelector(".send-button").click();
  assert(commands.at(-1).type === "send" && commands.at(-1).text === "one line", "the Send button did not send");
}

async function checkEmbeddedHeader() {
	const remoteHeader = document.querySelector(".remote-split-chat > .remote-root > .remote-header");
	const embedded = document.querySelector(".chat-header");
	await wait(() => embedded.querySelector(".chat-remote-chip") && embedded.querySelector(".activity-badge"), "embedded badges");
	const children = [...embedded.children].filter(element => !element.classList.contains("history"));
	assert(!visible(".chat-header .history-trigger"), "the unavailable history control is visible");
	assert(children.some(element => element.getBoundingClientRect().width > 0), "embedded controls fixture is empty");
	if (innerWidth <= 600) {
		await wait(() => {
			const title = remoteHeader.querySelector(".remote-header-chat-title").getBoundingClientRect();
			const controls = embedded.getBoundingClientRect();
			return title.right <= controls.left + 1;
		}, "space for embedded controls");
		const controls = embedded.getBoundingClientRect();
		const action = remoteHeader.querySelector(".remote-actions-trigger").getBoundingClientRect();
		assert(controls.right <= action.left + 1, "embedded controls overlap actions");
		assert(controls.top >= remoteHeader.getBoundingClientRect().top && controls.bottom <= remoteHeader.getBoundingClientRect().bottom,
			"embedded controls are outside the phone header");
		const memory = embedded.querySelector(".memory-trigger").getBoundingClientRect();
		assert(embedded.contains(document.elementFromPoint((memory.left + memory.right) / 2, (memory.top + memory.bottom) / 2)),
			"embedded control is covered");
	} else {
		assert(embedded.getBoundingClientRect().height > 0 && embedded.getBoundingClientRect().top >= remoteHeader.getBoundingClientRect().bottom - 1,
			"embedded controls are not in their own wide-screen row");
	}
	const displays = children.map(element => element.style.display);
	children.forEach(element => { element.style.display = "none"; });
	await wait(() => embedded.getBoundingClientRect().height === 0, "empty embedded header collapsed");
	children.forEach((element, index) => { element.style.display = displays[index]; });
	await wait(() => embedded.getBoundingClientRect().height > 0, "embedded controls restored");
}

async function checkChatActions() {
	const header = () => document.querySelector(".remote-split-chat > .remote-root > .remote-header");
	const trigger = () => header().querySelector(".remote-actions-trigger");
	const menu = async action => {
		trigger().click();
		await wait(() => document.querySelector('.remote-split-chat [role="menu"]'), "chat action menu");
		const button = [...document.querySelectorAll('.remote-split-chat [role="menuitem"]')].find(item => item.textContent === action);
		assert(button, "missing action " + action);
		button.click();
	};
	const rename = async title => {
		await menu("Rename");
		await wait(() => header().querySelector(".remote-rename-input"), "rename input");
		const input = header().querySelector(".remote-rename-input");
		input.value = title;
		input.dispatchEvent(new Event("input", { bubbles: true }));
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
	};
	const title = "Renamed <b>as text</b>";
	await rename(title);
	await wait(() => header().querySelector(".remote-header-chat-title")?.textContent === title, "renamed header");
	assert(!header().querySelector(".remote-header-chat-title b"), "title was interpreted as HTML");
	if (external) {
		await wait(() => bridge.getSnapshot().machines[0].projects[0].chats.some(chat => chat.title === title), "renamed external snapshot");
	} else {
		await wait(() => [...document.querySelectorAll(".remote-split-list .remote-chat-title")].some(item => item.textContent === title), "renamed list row");
	}
	failRename = true;
	await rename("Rejected title");
	await wait(() => document.querySelector('.remote-split-chat [role="alert"]')?.textContent.includes("Rename was rejected by the window."), "rename failure reason");
	assert(header().querySelector(".remote-header-chat-title").textContent === title, "failed rename changed the title");
	project.features = [];
	publishProject();
	await wait(() => !trigger(), "actions hidden without feature");
	if (innerWidth <= 600) {
		await wait(() => header().querySelector(".remote-header-chat-title").getBoundingClientRect().right <=
			document.querySelector(".chat-header").getBoundingClientRect().left + 1, "space for controls without actions");
	}
	if (!external) { assert(!document.querySelector(".remote-split-list .remote-actions-trigger"), "list actions visible without feature"); }
	project.features = ["chat.manage"];
	publishProject();
	await wait(() => trigger(), "actions restored");
	await menu("Delete");
	await wait(() => document.querySelector(".remote-delete-panel"), "delete confirmation");
	assert(deleteCalls === 0 && project.chats.some(chat => chat.id === "a"), "delete ran before confirmation");
	document.querySelector(".remote-delete-panel .remote-button-secondary").click();
	await wait(() => !document.querySelector(".remote-delete-panel"), "delete canceled");
	assert(deleteCalls === 0 && project.chats.some(chat => chat.id === "a"), "cancel deleted the chat");
	const deletedChat = project.chats.find(chat => chat.id === "a");
	await menu("Delete");
	await wait(() => document.querySelector(".remote-delete-panel"), "delete confirmation reopened");
	document.querySelector(".remote-delete-panel .remote-button:not(.remote-button-secondary)").click();
	await wait(() => deleteCalls === 1 && !document.querySelector(".remote-split-chat .remote-header"), "delete closed the chat");
	assert(!project.chats.some(chat => chat.id === "a"), "deleted chat remains in the project");
	project.chats = [deletedChat, ...project.chats];
	publishProject();
}

async function run() {
  if (!external) {
    await wait(() => visible(".remote-split-list .remote-chat"), "standalone list");
    assert(visible(".remote-split-list .remote-search"), "standalone search missing");
    assert(visible(".remote-toolbar"), "standalone toolbar missing");
		const taskToggle = document.querySelector(".remote-tasks-toggle");
		assert(taskToggle?.textContent.includes("Tasks from other projects") && taskToggle.getAttribute("aria-expanded") === "false", "task group not folded");
		const taskGroup = document.getElementById(taskToggle.getAttribute("aria-controls"));
		assert(taskGroup.getAttribute("aria-hidden") === "true" && taskGroup.inert && taskGroup.getBoundingClientRect().height === 0, "folded task is visible");
		taskToggle.click();
		await wait(() => taskToggle.getAttribute("aria-expanded") === "true", "task group opened");
		assert(taskGroup.querySelector(".remote-chat-title").textContent === "Task from elsewhere", "task title still has its prefix");
		await wait(() => taskGroup.getBoundingClientRect().height > 0, "task is shown");
		taskToggle.click();
		await wait(() => taskToggle.getAttribute("aria-expanded") === "false", "task group closed");
		document.querySelector(".remote-split-list .remote-chat").click();
		await wait(() => visible(".remote-split-chat > .remote-root > .remote-header > .remote-back"), "standalone open");
		await checkEmbeddedHeader();
		await checkChatActions();
		await wait(() => visible(".remote-split-list .remote-chat"), "standalone list after delete");
		document.querySelector(".remote-split-list .remote-chat").click();
		await wait(() => visible(".remote-split-chat > .remote-root > .remote-header > .remote-back"), "standalone reopened");
    document.querySelector(".remote-split-chat > .remote-root > .remote-header > .remote-back").click();
    await wait(() => visible(".remote-split-list .remote-chat"), "standalone Back");
    document.querySelector(".remote-project-head .remote-button-small").click();
    await wait(() => visible(".remote-split-chat") && createdCount === 1, "standalone create");
    return "standalone list, toolbar, open, Back and create";
  }
  await wait(() => bridge.getSnapshot().catalogStatus === "loading", "initial catalog loading");
  assert(screen() === "loading" && !stockSeen, "stock list flashed during load");
  release();
  await wait(() => screen() === "empty" && bridge.getSnapshot().catalogStatus === "ready", "catalog ready");
  assert(bridge.getSnapshot().machines[0].projects[0].chats.length === 2, "catalog content");
  const a = chatHandle(project.ref, "a");
  const b = chatHandle(project.ref, "b");
  assert(bridge.openChat(a), "open first");
  await wait(() => screen() === "chat" && document.querySelector(".composer textarea"), "chat");
  await new Promise(resolve => setTimeout(resolve, 30));
  await checkPhoneChatLayout();
  await checkSystemBars();
  await checkEmbeddedHeader();
  await checkChatActions();
  assert(bridge.openChat(a), "reopen after delete fixture");
  await wait(() => screen() === "chat" && document.querySelector(".msg-assistant"), "chat restored after delete fixture");
  const field = document.querySelector(".composer textarea");
  field.value = "unsent draft";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  assert(visible(".remote-split-chat"), "chat pane is hidden");
  assert(document.querySelector(".remote-split-chat").getBoundingClientRect().width > innerWidth * .95, "chat pane is not full width");
  assert(bridge.linkDevice(), "link action");
  await wait(() => screen() === "link-device", "link screen");
  assert(visible(".remote-split-list") && !visible(".remote-split-chat"), "link screen hidden");
  document.querySelector(".remote-card button[type=button]").click();
  await wait(() => screen() === "chat", "return from link");
  assert(document.querySelector(".composer textarea").value === "unsent draft", "draft lost on link screen");

  connection.state = { kind: "waiting", retryAt: Date.now() + 1000, reason: "secret", attempt: 1 };
  emit();
  await wait(() => bridge.getSnapshot().connection === "waiting", "reconnect");
  assert(screen() === "chat" && visible(".remote-split-chat") && !visible(".remote-split-list"), "the open chat was hidden during a reconnect");
  assert(bridge.openChat(b) && bridge.getSnapshot().selection.chatId === a, "a chat of the last known list does not open");
  await wait(() => bridge.getSnapshot().selection.chatId === b, "opened while reconnecting");
  assert(!bridge.createChat(projectHandle(project.ref)), "a new chat started without a connection");
  assert(bridge.openChat(a), "back to the first");
  await wait(() => bridge.getSnapshot().selection.chatId === a && document.querySelector(".composer textarea")?.value === "unsent draft", "first again");
  assert(bridge.getSnapshot().selection.chatId === a, "selection lost on reconnect");
  assert(bridge.getSnapshot().catalogStatus === "stale" && bridge.getSnapshot().machines.length === 1, "stale catalog lost");
  assert(document.querySelector(".composer textarea").value === "unsent draft", "draft lost on reconnect");
  connection.state = { kind: "online", endpointId: "relay-2", deviceState: "trusted", relayProtocol: 1, serverTime: 0 };
  emit();
  await wait(() => screen() === "chat" && bridge.getSnapshot().catalogStatus === "ready", "reconnected");
  assert(document.querySelector(".composer textarea").value === "unsent draft", "draft lost after reconnect");

  assert(bridge.openChat(b), "open second");
  await wait(() => bridge.getSnapshot().selection.chatId === b, "second selected");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert(bridge.openChat(a), "reopen first");
  await wait(() => bridge.getSnapshot().selection.chatId === a, "first reselected");
  await wait(() => document.querySelector(".composer textarea")?.value === "unsent draft", "draft restored");
  const back = innerWidth >= 1024 ? ".remote-split-chat > .remote-root > .remote-header > .remote-close"
    : ".remote-split-chat > .remote-root > .remote-header > .remote-back";
  assert(visible(back), "Back/Close control hidden");
  document.querySelector(back).click();
  await wait(() => screen() === "empty" && !bridge.getSnapshot().selection, "Back selection");
  assert(bridge.openChat(a), "reopen after Back");
  await wait(() => document.querySelector(".composer textarea")?.value === "unsent draft", "draft after Back");

  hold = true;
  const firstRefresh = bridge.refresh();
  const secondRefresh = bridge.refresh();
  await wait(() => bridge.getSnapshot().catalogStatus === "loading" && held.length === 2, "parallel refresh loading");
  held.shift()();
  assert(await firstRefresh, "first refresh");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert(bridge.getSnapshot().catalogStatus === "loading", "older refresh hid the newer pending refresh");
  held.shift()();
  hold = false;
  assert(await secondRefresh, "second refresh");
  await wait(() => screen() === "chat", "chat after parallel refresh");

  failNext = true;
  assert(!await bridge.refresh(), "refresh error result");
  await wait(() => screen() === "error", "catalog error");
  assert(visible(".remote-split-list") && document.body.textContent.includes("Could not load the chat list"), "catalog error hidden");
  assert(await bridge.refresh(), "retry refresh");
  await wait(() => screen() === "chat", "chat after retry");
  assert(bridge.closeChat(), "close before create");
  await wait(() => screen() === "empty", "closed before create");
  assert(bridge.createChat(projectHandle(project.ref)), "create chat");
  await wait(() => bridge.getSnapshot().selection?.chatId === chatHandle(project.ref, "created"), "created chat ID");
  assert(createdCount === 1, "created chat reopened twice");
  assert(bridge.closeChat(), "close created");
  await wait(() => screen() === "empty", "close created chat");
  account.machines = [];
  emit();
  await wait(() => bridge.getSnapshot().machines.length === 0, "confirmed empty catalog");
  assert(bridge.getSnapshot().catalogStatus === "ready" && screen() === "empty", "empty catalog state");
  account.machines = [machine];
  emit();
  await wait(() => bridge.getSnapshot().machines.length === 1, "catalog restored");
  assert(bridge.openChat(a), "open before trust transition");
  await wait(() => screen() === "chat", "chat before trust transition");

  directory.pendingOnRefresh = true;
  assert(!await bridge.refresh(), "refresh accepted a device that is no longer trusted");
  await wait(() => screen() === "link-this-device", "pending device");
  assert(bridge.getSnapshot().machines.length === 0, "catalog exposed before trust was restored");
  assert(bridge.getSnapshot().selection.chatId === a, "trust transition lost selected chat");
  assert(visible(".remote-split-list") && document.body.textContent.includes("Show a link code"), "link-this-device hidden");
  connection.state = { kind: "stopped", reason: "forbidden", message: "private-message" };
  emit();
  await wait(() => screen() === "status", "stopped");
  assert(visible(".remote-split-list") && document.body.textContent.includes("Forget this device"), "recovery screen hidden");
  assert(!JSON.stringify(bridge.getSnapshot()).includes("private-message"), "raw error escaped");
  assert(!stockSeen, "stock list flashed");
  return "loading, full-width chat, link, reconnect, drafts, Back, refresh races/errors, create, empty, recovery";
}
async function runTouch() {
  await wait(() => typeof window.dispatchTouch === "function", "CDP touch bridge");
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const touch = async (selector, dx, dy, duration = 350, options = {}) => {
    const element = document.querySelector(selector);
    assert(element, "missing touch target " + selector);
    const rect = element.getBoundingClientRect();
    const x = Math.round(rect.left + Math.min(35, rect.width / 2));
    const y = Math.round(rect.top + (options.offsetY ?? Math.min(20, rect.height / 2)));
    await new Promise((resolve, reject) => {
      window.touchFinished = error => error ? reject(new Error(error)) : resolve();
      window.dispatchTouch(JSON.stringify({ x, y, dx, dy, duration, mode: options.mode }));
    });
    await pause(240);
  };
  if (external) {
    await wait(() => bridge.getSnapshot().catalogStatus === "loading", "touch catalog");
    release();
    await wait(() => bridge.getSnapshot().catalogStatus === "ready", "touch catalog ready");
  } else {
    await wait(() => visible(".remote-split-list .remote-chat"), "touch standalone list");
    await touch(".remote-machine-name", 0, 40);
    assert(directoryRefreshes === 0 && accountRefreshes === 0, "short pull refreshed");
    hold = true;
    const pendingPull = touch(".remote-machine-name", 0, 150);
    await wait(() => held.length === 1, "pending list refresh");
    assert(document.querySelector(".remote-pull-refresh").getBoundingClientRect().height > 0, "refresh spinner hidden while loading");
    release();
    await pendingPull;
    await wait(() => directoryRefreshes === 1 && accountRefreshes === 1, "list refresh");
    connection.state = { kind: "waiting", retryAt: Date.now() + 10000, reason: "offline", attempt: 1 };
    emit();
    await wait(() => document.querySelector(".remote-card p"), "offline list");
    await touch(".remote-card p", 0, 150);
    assert(reconnects === 1, "offline pull did not reconnect");
    assert(document.querySelector(".remote-pull-refresh").getBoundingClientRect().height > 0, "reconnect spinner hidden while waiting");
    connection.state = { kind: "online", endpointId: "relay-1", deviceState: "trusted", relayProtocol: 1, serverTime: 0 };
    emit();
    await wait(() => visible(".remote-split-list .remote-chat"), "list restored");
    await pause(450);
  }
  const open = async () => {
    if (external) assert(bridge.openChat(chatHandle(project.ref, "a")), "touch open");
    else document.querySelector(".remote-split-list .remote-chat").click();
    await wait(() => document.querySelector(".composer textarea"), "touch chat");
    await pause(240);
  };
  const chatClosed = () => external ? screen() === "empty" : visible(".remote-split-list .remote-chat");
  await open();
  const flickEvents = [];
  const recordFlick = event => flickEvents.push({ type: event.type, time: Math.round(event.timeStamp),
    x: event.changedTouches[0]?.clientX, prevented: event.defaultPrevented });
  for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) { document.addEventListener(type, recordFlick, { passive: true }); }
  await touch(".msg-assistant", 105, 0, 35, { mode: "flick" });
  for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) { document.removeEventListener(type, recordFlick); }
  assert(chatClosed(), "fast flick did not go back: " + JSON.stringify(flickEvents));
  if (!external) assert(getComputedStyle(document.querySelector(".remote-split-list")).animationName === "none", "list replayed its entry animation after swipe");
  await open();
  window.closeDuringTouch = () => {
    if (external) bridge.closeChat();
    else document.querySelector(".remote-split-chat > .remote-root > .remote-header > .remote-back").click();
  };
  await touch(".msg-assistant", 100, 0, 350, { mode: "close-during" });
  window.closeDuringTouch = undefined;
  await wait(chatClosed, "close during touch");
  await open();
  assert(!document.querySelector(".remote-split-chat").style.transform, "closing mid-drag left a transform");
  await touch(".msg-assistant", 0, 170);
  assert(visible(".remote-split-chat"), "vertical drag closed chat");

  const code = document.createElement("pre");
  code.className = "touch-code";
  code.style.cssText = "position:absolute;z-index:10;left:30px;top:200px;width:220px;height:60px;overflow-x:auto;background:white";
  const codeLine = document.createElement("span");
  codeLine.style.cssText = "display:block;width:900px";
  codeLine.textContent = "Wide code block";
  code.append(codeLine);
  document.querySelector(".remote-split-chat > .remote-root").append(code);
  code.scrollLeft = 300;
  await touch(".touch-code", 170, 0);
  assert(visible(".remote-split-chat"), "horizontal code scroll closed chat");
  assert(code.scrollLeft < 300, "horizontal code scrolling did not stay native");
  code.remove();

  const selected = document.getSelection();
  selected.selectAllChildren(document.querySelector(".msg-assistant"));
  assert(!selected.isCollapsed, "selection fixture");
  await touch(".msg-assistant", 190, 0);
  assert(visible(".remote-split-chat"), "swipe with a text selection closed chat");
  selected.removeAllRanges();
  await touch(".msg-assistant", 190, 0, 350, { mode: "cancel" });
  assert(visible(".remote-split-chat") && !document.querySelector(".remote-split-chat").style.transform, "touchcancel did not restore chat");
  await touch(".msg-assistant", 190, 0, 350, { mode: "pinch" });
  assert(visible(".remote-split-chat") && !document.querySelector(".remote-split-chat").style.transform, "pinch claimed the chat swipe");

  const button = document.createElement("button");
  button.className = "touch-drag-button";
  button.textContent = "Gesture target";
  button.style.cssText = "position:absolute;z-index:10;left:30px;top:200px;width:120px;height:50px";
  let clicks = 0;
  button.addEventListener("click", () => clicks++);
  document.querySelector(".remote-split-chat > .remote-root").append(button);
  window.touchDuring = () => { window.touchFollowed = !!document.querySelector(".remote-split-chat").style.transform; };
  await touch(".touch-drag-button", 45, 0, 550);
  window.touchDuring = undefined;
  assert(window.touchFollowed === !matchMedia("(prefers-reduced-motion: reduce)").matches, "reduced-motion follow behavior");
  assert(visible(".remote-split-chat") && clicks === 0, "short swipe closed chat or clicked");
  assert(!document.querySelector(".remote-split-chat").style.transform, "short swipe left a transform");
  const buttonRect = button.getBoundingClientRect();
  await new Promise((resolve, reject) => {
    window.touchFinished = error => error ? reject(new Error(error)) : resolve();
    window.dispatchTouch(JSON.stringify({ mode: "mouse", x: Math.round(buttonRect.left + 80), y: Math.round(buttonRect.top + 20) }));
  });
  assert(clicks === 1, "touch click guard swallowed a mouse click");
  await touch(".touch-drag-button", 0, 0, 100);
  assert(clicks === 2, "touch click guard swallowed the next tap");
  button.remove();

  document.querySelector(".model-picker .picker-trigger").click();
  await wait(() => document.querySelector(".model-popup .popup-head"), "model sheet");
  await pause(240);
  assert(getComputedStyle(document.querySelector(".model-popup .popup-head"), "::before").content !== "none", "sheet drag handle missing");
  const modelList = document.querySelector(".model-popup .picker-list");
  const longContent = document.createElement("div");
  longContent.style.cssText = "flex:none;height:900px";
  modelList.append(longContent);
  modelList.scrollTop = 120;
  const listBefore = modelList.scrollTop;
  assert(listBefore > 0, "model list fixture did not scroll");
  const rect = modelList.getBoundingClientRect();
  assert(modelList.contains(document.elementFromPoint(rect.left + 35, rect.top + 30)), "sheet scroll target is covered");
  const moves = [];
  const observeMove = event => moves.push(event.defaultPrevented);
  document.addEventListener("touchmove", observeMove, { passive: true });
  await touch(".model-popup .picker-list", 0, 90, 350, { offsetY: 30 });
  document.removeEventListener("touchmove", observeMove);
  assert(document.querySelector(".model-popup") && moves.length > 0 && moves.every(prevented => !prevented), "scrolled sheet content lost native scrolling");
  modelList.scrollTop = 0;
  await touch(".model-popup .picker-list", 0, 180, 350, { offsetY: 30 });
  await wait(() => !document.querySelector(".model-popup"), "sheet content swipe close");
  document.querySelector(".model-picker .picker-trigger").click();
  await wait(() => document.querySelector(".model-popup .popup-head"), "model sheet reopened");
  await pause(240);
  await touch(".model-popup .popup-head-title", 190, 0);
  assert(document.querySelector(".model-popup") && visible(".remote-split-chat"), "horizontal sheet drag navigated back");
  await touch(".model-popup .popup-head-title", 0, 160);
  await wait(() => !document.querySelector(".model-popup"), "sheet head swipe close");
  assert(document.activeElement === document.querySelector(".model-picker .picker-trigger"), "sheet did not restore focus");
  assert(visible(".remote-split-chat"), "sheet swipe closed chat");

  document.querySelector(".context-trigger").click();
  await wait(() => document.querySelector(".context-popup .context-slider"), "context slider");
  const slider = document.querySelector(".context-popup .context-slider");
  slider.value = slider.min;
  slider.dispatchEvent(new Event("input", { bubbles: true }));
  const beforeSlider = slider.value;
  await touch(".context-popup .context-slider", 100, 0);
  assert(slider.value !== beforeSlider, "range slider lost its native drag");
  await touch(".context-popup .context-slider", 0, 150);
  assert(document.querySelector(".context-popup"), "slider drag dismissed sheet");
  document.querySelector(".context-popup .popup-head-close").click();
  await wait(() => !document.querySelector(".context-popup"), "context sheet close");

  const field = document.querySelector(".composer textarea");
  field.focus();
  await touch(".composer textarea", 190, 0);
  assert(visible(".remote-split-chat"), "editing field allowed swipe back");
  field.focus();
  field.value = Array(40).fill("a long line").join("\n");
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.style.height = "36px";
  field.style.overflowY = "auto";
  field.scrollTop = 100;
  assert(field.scrollTop > 0, "textarea fixture did not scroll");
  await touch(".composer textarea", 0, 65);
  assert(document.activeElement === field, "scrolling textarea hid the keyboard");
  field.scrollTop = 0;
  field.setSelectionRange(0, 0);
  await touch(".composer textarea", 0, 65);
  assert(document.activeElement !== field, "composer swipe did not blur");
  field.style.removeProperty("height");
  field.style.removeProperty("overflow-y");

  window.dispatchEvent(new CustomEvent("aab-show-image", { detail: { source: { kind: "file", target: "image.png" }, label: "fixture" } }));
  await wait(() => document.querySelector("dialog.image-viewer[open]"), "image dialog");
  const stage = document.querySelector(".image-viewer-stage");
  stage.classList.add("image-viewer-actual");
  await touch(".image-viewer-title", 0, 180);
  assert(document.querySelector("dialog.image-viewer[open]"), "zoomed image closed");
  stage.classList.remove("image-viewer-actual");
  await touch(".image-viewer-title", 0, 240);
  await wait(() => !document.querySelector("dialog.image-viewer[open]"), "image swipe close");

  const returnControl = document.querySelector(".model-picker .picker-trigger");
  returnControl.focus();
  window.acquireVsCodeApi().postMessage({ type: "openFileReference", target: "first.txt" });
  await wait(() => document.querySelector(".remote-file"), "first file");
  window.acquireVsCodeApi().postMessage({ type: "openFileReference", target: "second.txt" });
  await wait(() => document.querySelector(".remote-file .remote-title")?.textContent.includes("second.txt"), "second file");
  await touch(".remote-file .remote-title", 190, 0);
  await wait(() => document.querySelector(".remote-file .remote-title")?.textContent.includes("first.txt"), "back one file");
  await touch(".remote-file .remote-title", 190, 0);
  await wait(() => !document.querySelector(".remote-file"), "back to chat");
  assert(visible(".remote-split-chat"), "file swipe left chat");
  assert(document.activeElement === returnControl, "file swipe did not restore focus");

  await touch(".msg-assistant", 190, 0);
  await wait(chatClosed, "swipe back");
  return external ? "touch: native scroll, code scroll, short swipe, sheet, keyboard, image, files, back"
    : "touch: short pull, refresh, reconnect, native scroll, code scroll, sheet, keyboard, image, files, back";
}

async function runShots() {
	await wait(() => typeof window.captureShot === "function", "CDP screenshot bridge");
	const shot = async name => {
		await new Promise(resolve => setTimeout(resolve, 300));
		await new Promise((resolve, reject) => {
			window.shotFinished = error => error ? reject(new Error(error)) : resolve();
			window.captureShot(name);
		});
	};
	if (!external) {
		await wait(() => visible(".remote-tasks-toggle"), "screenshot task list");
		await shot("400-tasks-folded");
		document.querySelector(".remote-tasks-toggle").click();
		await wait(() => document.querySelector('.remote-tasks-toggle[aria-expanded="true"]'), "screenshot expanded tasks");
		await shot("400-tasks-open");
		return "task screenshots";
	}
	await wait(() => bridge.getSnapshot().catalogStatus === "loading", "screenshot catalog");
	release();
	await wait(() => bridge.getSnapshot().catalogStatus === "ready", "screenshot catalog ready");
	assert(bridge.openChat(chatHandle(project.ref, "a")), "screenshot open chat");
	await wait(() => document.querySelector(".msg-assistant") && visible(".remote-actions-trigger"), "screenshot chat");
	if (innerWidth > 600) {
		await shot("1400-chat");
		return "wide chat screenshot";
	}
	await shot("400-chat");
	document.querySelector(".remote-split-chat .remote-actions-trigger").click();
	await wait(() => document.querySelector('.remote-split-chat [role="menu"]'), "screenshot menu");
	await shot("400-menu");
	[...document.querySelectorAll('.remote-split-chat [role="menuitem"]')].find(item => item.textContent === "Delete").click();
	await wait(() => document.querySelector(".remote-delete-panel"), "screenshot delete confirmation");
	await shot("400-delete");
	return "phone chat screenshots";
}

(location.search.includes("shots") ? runShots() : location.search.includes("touch") ? runTouch() : run()).then(result => { document.body.dataset.testResult = "pass"; document.getElementById("result").textContent = result; },
  error => { document.body.dataset.testResult = "fail"; document.getElementById("result").textContent = error.stack || String(error); });
`;

const boot = String.raw`
const fallback = location.search.includes("throw");
// The real entry point uses this only for its browser capability probe; no keys or relay are needed here.
Object.defineProperty(crypto.subtle, "generateKey", { value: async () => ({}) });
window.starting = undefined;
window.remoteApi = undefined;
window.stockSeen = false;
new MutationObserver(() => {
  if (document.querySelector(".remote-split-list .remote-search, .remote-split-list .remote-chat, .remote-skeleton")) window.stockSeen = true;
}).observe(document.getElementById("root"), { subtree: true, childList: true });
window.SubHarnessHost = {
  platform: "web", colorScheme: "dark", locale: "en", relayUrl: "http://127.0.0.1:1",
  getCredential: async () => ({ kind: "oidc", value: "smoke" }), openExternal() {},
  externalChatList: { onReady(api) {
    window.starting = api.getSnapshot();
    if (fallback) throw new Error("failed opt-in");
    window.remoteApi = api;
  } },
};
`;
const realCheck = String.raw`
(async () => {
  const fail = message => { throw new Error(message); };
  try {
    if (window.starting?.screen !== "starting") fail("onReady was not synchronous");
    for (let i = 0; i < 500 && !document.querySelector(".remote-split"); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const split = document.querySelector(".remote-split");
    if (!split) fail("real client did not start: " + document.getElementById("root").textContent);
    if (location.search.includes("throw")) {
      if (split.classList.contains("remote-split-external")) fail("failed opt-in did not fall back");
    } else {
      if (!split.classList.contains("remote-split-external") || !window.remoteApi) fail("external mode not enabled");
      if (window.stockSeen) fail("stock list flashed during real startup");
    }
    document.body.dataset.testResult = "pass";
    document.getElementById("result").textContent = "synchronous host startup and " + (location.search.includes("throw") ? "safe fallback" : "first-frame external mode");
  } catch (error) {
    document.body.dataset.testResult = "fail";
    document.getElementById("result").textContent = error.stack || String(error);
  }
})();
`;

const browser = [
	process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
	process.env.ProgramFiles && path.join(process.env.ProgramFiles, "Microsoft/Edge/Application/msedge.exe"),
	process.env.ProgramFiles && path.join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
	"/usr/bin/microsoft-edge", "/usr/bin/google-chrome", "/usr/bin/chromium",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(candidate => candidate && existsSync(candidate));
if (!browser) { throw new Error("Edge or Chrome is required for this optional smoke test."); }
async function runTouchBrowser(browserPath, profile, url, name, width = 400, shotsDir) {
	const child = spawn(browserPath, ["--headless", "--disable-gpu", "--no-sandbox", "--disable-extensions",
		"--user-data-dir=" + profile, "--remote-debugging-port=0", "about:blank"], { windowsHide: true });
	child.stdout.resume();
	child.stderr.resume();
	let socket;
	try {
		const portFile = path.join(profile, "DevToolsActivePort");
		for (let i = 0; i < 200 && !existsSync(portFile); i++) { await new Promise(resolve => setTimeout(resolve, 50)); }
		if (!existsSync(portFile)) { throw new Error("Browser did not open a debugging port"); }
		const port = readFileSync(portFile, "utf8").split("\n")[0];
		const targets = await (await globalThis.fetch("http://127.0.0.1:" + port + "/json/list")).json();
		const target = targets.find(item => item.type === "page");
		if (!target) { throw new Error("Browser has no page target"); }
		socket = new globalThis.WebSocket(target.webSocketDebuggerUrl);
		await new Promise((resolve, reject) => {
			socket.addEventListener("open", resolve, { once: true });
			socket.addEventListener("error", reject, { once: true });
		});
		let sequence = 0;
		const pending = new Map();
		const call = (method, params = {}) => new Promise((resolve, reject) => {
			const id = ++sequence;
			pending.set(id, { resolve, reject });
			socket.send(JSON.stringify({ id, method, params }));
		});
		socket.addEventListener("message", event => {
			const message = JSON.parse(String(event.data));
			if (message.id) {
				const request = pending.get(message.id);
				pending.delete(message.id);
				if (message.error) { request?.reject(new Error(message.error.message)); }
				else { request?.resolve(message.result); }
			} else if (message.method === "Runtime.bindingCalled" && message.params.name === "captureShot") {
				void (async () => {
					let error = null;
					try {
						const name = message.params.payload;
						if (!shotsDir || !/^[a-z0-9-]+$/.test(name)) { throw new Error("Invalid screenshot name"); }
						const capture = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
						writeFileSync(path.join(shotsDir, name + ".png"), Buffer.from(capture.data, "base64"));
					} catch (failure) { error = String(failure); }
					await call("Runtime.evaluate", { expression: "window.shotFinished(" + JSON.stringify(error) + ")" });
				})();
			} else if (message.method === "Runtime.bindingCalled" && message.params.name === "dispatchTouch") {
				void (async () => {
					let error = null;
					try {
						const { x, y, dx, dy, duration, mode } = JSON.parse(message.params.payload);
						if (mode === "mouse") {
							await call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
							await call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
						} else {
							await call("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }] });
							const steps = mode === "flick" ? 2 : 5;
							for (let step = 1; step <= steps; step++) {
								await new Promise(resolve => setTimeout(resolve, duration / steps));
								const point = { x: x + dx * step / steps, y: y + dy * step / steps, id: 1 };
								await call("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point] });
								if (step === 2 && mode === "close-during") { await call("Runtime.evaluate", { expression: "window.closeDuringTouch()" }); }
								if (step === 3) { await call("Runtime.evaluate", { expression: "window.touchDuring?.()" }); }
								if (step === 1 && mode === "pinch") {
									await call("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point, { x: x + 20, y: y + 20, id: 2 }] });
									await call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
									break;
								}
							}
							if (mode !== "pinch") { await call("Input.dispatchTouchEvent", { type: mode === "cancel" ? "touchCancel" : "touchEnd", touchPoints: [] }); }
						}
					} catch (failure) { error = String(failure); }
					await call("Runtime.evaluate", { expression: "window.touchFinished(" + JSON.stringify(error) + ")" });
				})();
			}
		});
		await call("Runtime.enable");
		await call("Runtime.addBinding", { name: "dispatchTouch" });
		if (shotsDir) { await call("Runtime.addBinding", { name: "captureShot" }); }
		await call("Page.enable");
		await call("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: width <= 600 });
		await call("Emulation.setTouchEmulationEnabled", { enabled: width <= 600, maxTouchPoints: 5 });
		if (name.includes("reduced motion")) {
			await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
		}
		await call("Page.navigate", { url });
		for (let i = 0; i < 600; i++) {
			await new Promise(resolve => setTimeout(resolve, 100));
			const result = await call("Runtime.evaluate", {
				expression: "JSON.stringify({status:document.body?.dataset.testResult,result:document.getElementById('result')?.textContent})",
				returnByValue: true,
			});
			const value = result.result?.value && JSON.parse(result.result.value);
			if (value?.status === "fail") { throw new Error("Touch " + name + " failed: " + value.result); }
			if (value?.status === "pass") { console.log("Browser " + width + " " + name + ": " + value.result); return; }
		}
		throw new Error("Touch " + name + " timed out");
	} finally {
		socket?.close();
		child.kill();
		await new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve() : child.once("close", resolve));
	}
}

const dir = mkdtempSync(path.join(tmpdir(), "subharness-remote-test-"));
let server;
try {
	await build({ stdin: { contents: fixture, resolveDir: process.cwd(), loader: "tsx" }, bundle: true,
		outfile: path.join(dir, "app.js"), jsx: "automatic", jsxImportSource: "preact", logLevel: "silent" });
	await build({ entryPoints: ["src/remote-web/main.tsx"], bundle: true, outfile: path.join(dir, "real.js"),
		jsx: "automatic", jsxImportSource: "preact", define: { SUBHARNESS_REMOTE_VERSION: '"test"' }, logLevel: "silent",
		plugins: [{ name: "fake-relay-client", setup(builder) {
			builder.onResolve({ filter: /client$/ }, args => args.path === "./client" && args.importer.endsWith("main.tsx") ? { path: "client", namespace: "fake" } : undefined);
			builder.onLoad({ filter: /.*/, namespace: "fake" }, () => ({ loader: "js", contents: `
				export class RemoteClient { static async start(host) { return {
					host, keys: { identity: { kind: "web" } },
					connection: { state: { kind: "waiting", retryAt: Date.now() + 60000, reason: "offline", attempt: 1 }, reconnectNow() {} },
					directory: { current: undefined }, account: { machines: [] },
					onDidChange() { return () => {}; }, onPush() { return () => {}; },
				}; } }` }));
		} }],
	});
	writeFileSync(path.join(dir, "index.html"), '<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/app.css"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div><pre id="result"></pre><script src="/app.js"></script>');
	writeFileSync(path.join(dir, "real.html"), '<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/real.css"><style>html,body,#root{height:100%;margin:0}</style><div id="root"></div><pre id="result"></pre><script src="/boot.js"></script><script src="/real.js"></script><script src="/real-check.js"></script>');
	writeFileSync(path.join(dir, "boot.js"), boot);
	writeFileSync(path.join(dir, "real-check.js"), realCheck);
	server = createServer((request, response) => {
		const name = new URL(request.url ?? "/", "http://127.0.0.1").pathname.slice(1);
		const file = ["app.js", "app.css", "real.js", "real.css", "boot.js", "real-check.js"].includes(name)
			? name : name === "real" ? "real.html" : "index.html";
		response.setHeader("Content-Type", file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html");
		response.end(readFileSync(path.join(dir, file)));
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	const scenarios = process.argv.includes("--touch-only") ? [] : [
		{ width: 400, route: "/", name: "external" }, { width: 1400, route: "/", name: "external" },
		{ width: 400, route: "/?legacy", name: "legacy" }, { width: 400, route: "/real", name: "real startup" },
		{ width: 400, route: "/real?throw", name: "real fallback" },
	];
	for (const [index, scenario] of scenarios.entries()) {
		const profile = path.join(dir, "profile-" + index);
		const child = spawn(browser, ["--headless", "--disable-gpu", "--no-sandbox", "--disable-extensions",
			"--user-data-dir=" + profile, "--window-size=" + scenario.width + ",900", "--virtual-time-budget=8000",
			"--dump-dom", "http://127.0.0.1:" + port + scenario.route], { windowsHide: true });
		let output = "";
		child.stdout.on("data", data => { output += data; });
		child.stderr.resume();
		const code = await new Promise((resolve, reject) => {
			const timeout = setTimeout(() => { child.kill(); reject(new Error("Browser timed out")); }, 30000);
			child.on("error", reject);
			child.on("close", value => { clearTimeout(timeout); resolve(value); });
		});
		const result = /<pre id="result">([\s\S]*?)<\/pre>/.exec(output)?.[1] ?? "no result";
		if (code !== 0 || !output.includes('data-test-result="pass"')) {
			throw new Error("Browser " + scenario.width + " " + scenario.name + " failed: " + result.slice(0, 1000));
		}
		console.log("Browser " + scenario.width + " " + scenario.name + ": " + result);
	}
	await runTouchBrowser(browser, path.join(dir, "touch-external"), "http://127.0.0.1:" + port + "/?touch", "external touch");
	if (!process.argv.includes("--touch-only")) {
		await runTouchBrowser(browser, path.join(dir, "touch-legacy"), "http://127.0.0.1:" + port + "/?legacy&touch", "standalone touch");
		await runTouchBrowser(browser, path.join(dir, "touch-reduced"), "http://127.0.0.1:" + port + "/?touch", "reduced motion touch");
	}
	const shotsArg = process.argv.find(arg => arg.startsWith("--shots="));
	if (shotsArg) {
		const folder = shotsArg.slice("--shots=".length);
		if (!folder) { throw new Error("--shots requires a folder"); }
		const shotsDir = path.resolve(folder);
		mkdirSync(shotsDir, { recursive: true });
		await runTouchBrowser(browser, path.join(dir, "shots-phone"), "http://127.0.0.1:" + port + "/?shots", "phone screenshots", 400, shotsDir);
		await runTouchBrowser(browser, path.join(dir, "shots-list"), "http://127.0.0.1:" + port + "/?legacy&shots", "list screenshots", 400, shotsDir);
		await runTouchBrowser(browser, path.join(dir, "shots-wide"), "http://127.0.0.1:" + port + "/?shots", "wide screenshot", 1400, shotsDir);
	}
} finally {
	if (server) { await new Promise(resolve => server.close(resolve)); }
	rmSync(dir, { recursive: true, force: true });
}
