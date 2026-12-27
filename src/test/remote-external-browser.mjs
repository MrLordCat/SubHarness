// Optional real-browser smoke test: node src/test/remote-external-browser.mjs
// Bundles the actual Shell with an in-memory client; it never contacts a relay.
import { spawn } from "node:child_process";
import console from "node:console";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { URL } from "node:url";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";

const fixture = String.raw`
import "./src/remote-web/vscode-shim";
import "./src/chat/webview/chat.css";
import "./src/remote-web/remote.css";
import { render } from "preact";
import { Shell } from "./src/remote-web/shell";
import { ExternalListBridge, chatHandle, projectHandle } from "./src/remote-web/external-list";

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
  endpointId: "window", updatedAt: 123, features: [], acceptTasks: "allow", taskModels: [], taskTargets: [],
  chats: [
    { id: "a", title: "First", state: "running", updatedAt: 12, preview: { role: "user", text: "Hello" } },
    { id: "b", title: "Second", state: "idle", updatedAt: 11 },
  ],
};
const machine = { deviceId: "device", name: "Machine", online: true, projects: [project] };
let hold = external;
let failNext = false;
let createdCount = 0;
let held = [];
const connection = { state: { kind: "online", endpointId: "relay-1", deviceState: "trusted", relayProtocol: 1, serverTime: 0 }, reconnectNow() {} };
const directory = {
  current: { selfState: "trusted", devices: [] }, pendingOnRefresh: false,
  async refresh() {
    if (this.pendingOnRefresh) { this.pendingOnRefresh = false; this.current = { selfState: "pending", devices: [] }; emit(); }
    return this.current;
  },
};
const emit = () => { for (const listener of listeners) listener(); };
const init = id => ({
  type: "init", session: { id, title: id === "a" ? "A long chat title that should fit on one line" : id, createdAt: 1, updatedAt: 1 },
  messages: [
    { id: "user", role: "user", turn: 1, createdAt: 1, parts: [{ kind: "text", text: "Can you make this chat work better on a phone?" }] },
    { id: "assistant", role: "assistant", turn: 1, createdAt: 2, modelId: "model", usage: { promptTokens: 347000, cachedTokens: 343530 },
      parts: [{ kind: "text", text: "The messages and composer now use the available width while keeping their controls accessible." }] },
  ],
  models: [{ provider: "Claude 1", models: [{ id: "model", name: "Opus 5.5", maxInputTokens: 475000,
    thinking: { levels: [{ value: "low", label: "Low" }, { value: "high", label: "High" }], default: "low" } }] }],
  selectedModelId: "model", selectedThinking: "low",
  tools: [{ id: "tools", label: "Tools", tools: Array.from({ length: 77 }, (_, i) => ({ name: "tool" + i, description: "Tool", enabled: i < 44 })) }],
  approvals: [], changes: { files: [], sinceTurn: [] }, quota: [{ provider: "Claude 1", windows: [{ label: "5h", percent: 0 }] }],
  activity: [], run: { running: false }, favoriteModels: ["model"],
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
    if (failNext) { failNext = false; return Promise.reject(new Error("private-error")); }
    return hold ? new Promise(resolve => held.push(resolve)) : Promise.resolve();
  },
  openChat(ref, id) { return view(ref, id); },
  newChat(ref) { createdCount++; return view(ref, "created"); },
};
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

async function checkPhoneChatLayout() {
  if (innerWidth > 600) return;
  const header = document.querySelector(".remote-split-chat > .remote-root > .remote-header");
  const back = header.querySelector(".remote-back").getBoundingClientRect();
  const headerBox = header.getBoundingClientRect();
  const title = document.querySelector(".chat-header .history-trigger").getBoundingClientRect();
  const contextLine = header.querySelector(".remote-title").getBoundingClientRect();
  assert(back.width >= 40 && back.height >= 40, "Back target is smaller than 40px");
  assert(document.activeElement === header.querySelector(".remote-back"), "Back did not receive focus on open");
  assert(title.left >= back.right && title.top >= headerBox.top && title.bottom <= contextLine.top + 1,
    "chat title is not above the project line beside Back");
  assert(contextLine.bottom <= headerBox.bottom, "project line is outside the header");
  const pane = document.querySelector(".remote-split-chat").getBoundingClientRect();
  const composer = document.querySelector(".chat-root > .composer").getBoundingClientRect();
  const box = document.querySelector(".chat-root > .composer .composer-box");
  assert(Math.abs(composer.left - pane.left) < 1 && Math.abs(composer.right - pane.right) < 1,
    "composer does not reach the edges");
  assert(parseFloat(getComputedStyle(box).borderLeftWidth) === 0, "composer has an outer frame");
  const message = document.querySelector(".chat-message:has(.msg-assistant)");
  const messageStyle = getComputedStyle(message);
  assert(message.getBoundingClientRect().width === pane.width && parseFloat(messageStyle.paddingLeft) === 8 &&
    parseFloat(messageStyle.paddingRight) === 8, "assistant message is not edge to edge with 8px text padding");
  assert(getComputedStyle(message.querySelector(".md")).fontSize === getComputedStyle(document.querySelector(".chat-root")).fontSize,
    "message font size changed");
  assert(parseFloat(getComputedStyle(document.querySelector(".user-bubble")).borderLeftWidth) === 0, "user message has an outer frame");
  const row = document.querySelector(".chat-root > .composer .composer-row").getBoundingClientRect();
  assert(row.height <= 36, "composer controls take more than one row");
  for (const selector of [".model-picker", ".thinking-picker", ".quota-chip .composer-wide", ".quota-picker", ".context-indicator", ".composer-buttons", ".user-copy"]) {
    const element = document.querySelector(selector);
    assert(element && visible(selector), selector + " is missing");
    const rect = element.getBoundingClientRect();
    assert(rect.left >= 0 && rect.right <= innerWidth, selector + " is outside the viewport");
  }
  for (const [trigger, popup] of [
    [".history-trigger", ".history-popup"], [".model-picker .picker-trigger", ".model-popup"],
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
    if (popup !== ".history-popup") {
      assert(rect.left === 0 && rect.right === innerWidth, popup + " is not as wide as the screen");
      assert(!document.activeElement.matches("input, textarea"), popup + " raised the keyboard");
    }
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

async function run() {
  if (!external) {
    await wait(() => visible(".remote-split-list .remote-chat"), "standalone list");
    assert(visible(".remote-split-list .remote-search"), "standalone search missing");
    assert(visible(".remote-toolbar"), "standalone toolbar missing");
    document.querySelector(".remote-split-list .remote-chat").click();
    await wait(() => visible(".remote-split-chat > .remote-root > .remote-header > .remote-back"), "standalone open");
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
  await wait(() => screen() === "status", "reconnect");
  assert(visible(".remote-split-list") && !visible(".remote-split-chat"), "reconnect screen hidden");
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
run().then(result => { document.body.dataset.testResult = "pass"; document.getElementById("result").textContent = result; },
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
	const scenarios = [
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
} finally {
	if (server) { await new Promise(resolve => server.close(resolve)); }
	rmSync(dir, { recursive: true, force: true });
}
