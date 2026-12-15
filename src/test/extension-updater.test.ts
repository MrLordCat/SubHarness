import * as assert from "node:assert";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { compareVersions, describeNetworkError, ExtensionUpdater, MANUAL_CHECK_COOLDOWN_MS, parseLatestRelease, parseStableVersion, UPDATE_CHECK_INTERVAL_MS, UPDATE_OFFLINE_RETRY_MS, type ExtensionUpdaterOptions } from "../update/extension-updater";
import { buildUpdateItem } from "../ui/quick-access";

const REPO = "https://github.com/MrLordCat/SubHarness";
const LEGACY_REPO = "https://github.com/MrLordCat/ai-agent-bridge";
function release(version: string, bytes: Uint8Array, digest = createHash("sha256").update(bytes).digest("hex"), repo = REPO) {
	return { tag_name: `v${version}`, html_url: `${repo}/releases/tag/v${version}`, draft: false, prerelease: false, assets: ["win32-x64", "linux-x64"].map(target => ({
		name: `llama-vscode-chat-v${version}-${target}.vsix`, size: bytes.length, digest: `sha256:${digest}`,
		browser_download_url: `${repo}/releases/download/v${version}/llama-vscode-chat-v${version}-${target}.vsix`,
	})) };
}
function memento(): Pick<vscode.Memento, "get" | "update"> {
	const values = new Map<string, unknown>();
	return { get: ((key: string, fallback?: unknown) => values.has(key) ? values.get(key) : fallback) as vscode.Memento["get"], update: async (key, value) => { values.set(key, value); } };
}
function ui(messages: string[], answer?: string): ExtensionUpdaterOptions["ui"] {
	const show = async (message: string) => { messages.push(message); return answer; };
	return { showInformationMessage: show, showWarningMessage: show, showErrorMessage: show } as unknown as ExtensionUpdaterOptions["ui"];
}

suite("Extension updater", () => {
	let root: string;
	setup(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "aab-update-")); });
	teardown(async () => { await fs.rm(root, { recursive: true, force: true }); });

	test("accepts only stable versions and compares them numerically", () => {
		assert.deepStrictEqual(parseStableVersion("v1.19.10"), [1, 19, 10]);
		assert.strictEqual(parseStableVersion("1.20.0-beta.1"), undefined);
		assert.ok(compareVersions("1.19.10", "1.19.9") > 0);
		assert.ok(compareVersions("1.19.0", "1.19.3") < 0);
	});

	test("picks the package for this platform and rejects foreign or unverifiable assets", () => {
		const bytes = new Uint8Array([1, 2, 3]);
		assert.strictEqual(parseLatestRelease(release("1.20.0", bytes), "linux", "x64").asset.name, "llama-vscode-chat-v1.20.0-linux-x64.vsix");
		assert.throws(() => parseLatestRelease(release("1.20.0", bytes), "darwin", "arm64"), /no package for darwin-arm64/);
		const foreign = release("1.20.0", bytes); foreign.assets[0].browser_download_url = "https://example.com/evil.vsix";
		assert.throws(() => parseLatestRelease(foreign, "win32", "x64"), /not hosted by this repository/);
		const unsigned = release("1.20.0", bytes); unsigned.assets[0].digest = "";
		assert.throws(() => parseLatestRelease(unsigned, "win32", "x64"), /no SHA-256 digest/);
		assert.throws(() => parseLatestRelease({ ...release("1.20.0", bytes), prerelease: true }, "win32", "x64"), /not a stable version/);
	});

	test("accepts releases under the former repository name", () => {
		const bytes = new Uint8Array([1]);
		const legacy = parseLatestRelease(release("2.0.5", bytes, undefined, LEGACY_REPO), "win32", "x64");
		assert.strictEqual(legacy.asset.url, `${LEGACY_REPO}/releases/download/v2.0.5/llama-vscode-chat-v2.0.5-win32-x64.vsix`);
		assert.strictEqual(legacy.pageUrl, `${LEGACY_REPO}/releases/tag/v2.0.5`);
		const lower = parseLatestRelease(release("2.0.5", bytes, undefined, REPO.toLowerCase()), "win32", "x64");
		assert.strictEqual(lower.pageUrl, `${REPO.toLowerCase()}/releases/tag/v2.0.5`);
		const lookalike = release("2.0.5", bytes, undefined, `${REPO}-mirror`);
		assert.throws(() => parseLatestRelease(lookalike, "win32", "x64"), /not hosted by this repository/);
	});

	test("asks under the former name while the new repository answers 404", async () => {
		const requests: string[] = [];
		const updater = new ExtensionUpdater({ state: memento(), storageDir: root, currentVersion: "2.0.5", platform: "win32", arch: "x64", mode: () => "notify",
			fetch: async input => { requests.push(String(input)); return String(input).includes("/SubHarness/") ? new Response("{}", { status: 404 })
				: new Response(JSON.stringify(release("2.0.5", new Uint8Array([1]), undefined, LEGACY_REPO))); }, ui: ui([]) });
		const status = await updater.check(false);
		assert.deepStrictEqual(requests, ["https://api.github.com/repos/MrLordCat/SubHarness/releases/latest", "https://api.github.com/repos/MrLordCat/ai-agent-bridge/releases/latest"]);
		assert.strictEqual(status.error, undefined); assert.strictEqual(status.latest?.version, "2.0.5");
		updater.dispose();
	});

	test("a local development build newer than the release is reported up to date", async () => {
		const messages: string[] = [];
		const updater = new ExtensionUpdater({ state: memento(), storageDir: root, currentVersion: "1.19.3", platform: "win32", arch: "x64", mode: () => "notify",
			fetch: async () => new Response(JSON.stringify(release("1.19.0", new Uint8Array([1])))), ui: ui(messages), now: () => 1000 });
		const status = await updater.check(true);
		assert.strictEqual(status.available, false); assert.strictEqual(status.lastCheckAt, 1000); assert.strictEqual(status.latest?.version, "1.19.0");
		assert.match(messages[0], /1\.19\.3 is up to date \(latest release 1\.19\.0\)/);
		updater.dispose();
	});

	test("installs a verified newer release and asks for a reload", async () => {
		const bytes = new Uint8Array(70_000).map((_, index) => index % 256), installed: string[] = [], messages: string[] = [];
		const updater = new ExtensionUpdater({ state: memento(), storageDir: root, currentVersion: "1.19.3", platform: "win32", arch: "x64", mode: () => "notify",
			fetch: async input => String(input).includes("api.github.com") ? new Response(JSON.stringify(release("1.20.0", bytes))) : new Response(bytes),
			install: async uri => { installed.push(path.basename(uri.fsPath)); assert.deepStrictEqual(await fs.readFile(uri.fsPath), Buffer.from(bytes)); }, ui: ui(messages) });
		assert.strictEqual(await updater.install(true), true);
		assert.deepStrictEqual(installed, ["llama-vscode-chat-v1.20.0-win32-x64.vsix"]);
		const status = updater.status;
		assert.strictEqual(status.installedVersion, "1.20.0"); assert.strictEqual(status.available, false);
		assert.ok(messages.some(message => /1\.20\.0 is installed\. Reload/.test(message)));
		assert.deepStrictEqual((await fs.readdir(path.join(root, "updates"))).filter(name => !name.startsWith("notified-")), [], "downloads and the lock are removed");
		updater.dispose();
	});

	test("a digest mismatch never reaches the VS Code installer", async () => {
		const bytes = new Uint8Array([9, 9, 9]);
		let installs = 0; const messages: string[] = [];
		const updater = new ExtensionUpdater({ state: memento(), storageDir: root, currentVersion: "1.19.3", platform: "linux", arch: "x64", mode: () => "notify",
			fetch: async input => String(input).includes("api.github.com") ? new Response(JSON.stringify(release("1.20.0", bytes, "0".repeat(64)))) : new Response(bytes),
			install: async () => { installs++; }, ui: ui(messages) });
		assert.strictEqual(await updater.install(true), false);
		assert.strictEqual(installs, 0); assert.match(updater.status.error ?? "", /SHA-256 digest does not match/);
		assert.deepStrictEqual(await fs.readdir(path.join(root, "updates")), []);
		updater.dispose();
	});

	test("an automatic check notifies about a version once across windows", async () => {
		const state = memento(), messages: string[] = [];
		const make = () => new ExtensionUpdater({ state, storageDir: root, currentVersion: "1.19.3", platform: "win32", arch: "x64", mode: () => "notify",
			fetch: async () => new Response(JSON.stringify(release("1.20.0", new Uint8Array([1])))), ui: ui(messages) });
		const first = make(), second = make();
		await first.check(false); await second.check(false);
		await new Promise(resolve => setImmediate(resolve));
		assert.strictEqual(messages.filter(message => message.includes("1.20.0 is available")).length, 1);
		first.dispose(); second.dispose();
	});

	test("a manual check within 5 minutes repeats the last result without asking GitHub", async () => {
		const messages: string[] = [];
		let now = 1_000_000, requests = 0;
		const updater = new ExtensionUpdater({ state: memento(), storageDir: root, currentVersion: "1.20.2", platform: "win32", arch: "x64", mode: () => "notify",
			fetch: async () => { requests++; return new Response(JSON.stringify(release("1.20.0", new Uint8Array([1])))); }, ui: ui(messages), now: () => now });
		await updater.check(true);
		now += 2 * 60_000;
		await updater.check(true);
		assert.strictEqual(requests, 1);
		assert.match(messages[1], /checked 2 min ago: 1\.20\.2 is up to date \(latest release 1\.20\.0\)\. The next manual check is possible in 3 min/);
		assert.strictEqual(updater.status.manualCheckAt, 1_000_000 + MANUAL_CHECK_COOLDOWN_MS);
		now = 1_000_000 + MANUAL_CHECK_COOLDOWN_MS;
		await updater.check(true);
		assert.strictEqual(requests, 2);
		updater.dispose();
	});

	test("automatic checks wait 5 hours, but retry 30 minutes after GitHub was unreachable", async () => {
		let now = 100 * 3_600_000, offline = true;
		const cause = Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND" });
		const updater = new ExtensionUpdater({ state: memento(), storageDir: root, currentVersion: "1.20.2", platform: "win32", arch: "x64", mode: () => "notify",
			fetch: async () => { if (offline) { throw new TypeError("fetch failed", { cause }); } return new Response(JSON.stringify(release("1.20.0", new Uint8Array([1])))); },
			ui: ui([]), now: () => now });
		assert.strictEqual(updater.automaticCheckDue(), true, "never checked");
		await updater.check(false);
		assert.strictEqual(updater.status.error, "Cannot reach GitHub (getaddrinfo ENOTFOUND api.github.com).");
		assert.strictEqual(updater.status.offline, true);
		now += UPDATE_OFFLINE_RETRY_MS - 1;
		assert.strictEqual(updater.automaticCheckDue(), false);
		now += 1;
		assert.strictEqual(updater.automaticCheckDue(), true);
		offline = false;
		await updater.check(false);
		assert.strictEqual(updater.status.error, undefined);
		assert.strictEqual(updater.status.offline, undefined);
		now += UPDATE_CHECK_INTERVAL_MS - 1;
		assert.strictEqual(updater.automaticCheckDue(), false);
		now += 1;
		assert.strictEqual(updater.automaticCheckDue(), true);
		updater.dispose();
	});

	test("network errors name their cause", () => {
		assert.strictEqual(describeNetworkError(new TypeError("fetch failed", { cause: Object.assign(new Error(""), { code: "ECONNRESET" }) })), "Cannot reach GitHub (ECONNRESET).");
		assert.strictEqual(describeNetworkError(Object.assign(new Error("timed out"), { name: "TimeoutError" })), "GitHub did not answer within 15 s.");
		assert.strictEqual(describeNetworkError(new TypeError("fetch failed")), "Cannot reach GitHub (fetch failed).");
	});

	test("Quick Access shows the version, last check and update actions", () => {
		const latest = parseLatestRelease(release("1.20.0", new Uint8Array([1])), "win32", "x64");
		const base = { currentVersion: "1.19.3", mode: "notify" as const, checking: false, installing: false };
		const item = buildUpdateItem({ ...base, lastCheckAt: 0, latest, available: true }, 2 * 3_600_000);
		assert.strictEqual(item.label, "Updates");
		assert.strictEqual(item.description, "v1.19.3 · update 1.20.0 available");
		const children = new Map(item.children!.map(child => [child.id!.replace("llamacpp.quickAccess.", ""), child]));
		assert.ok(!children.has("update.current"), "the installed version stays on the root row");
		assert.strictEqual(children.get("update.lastCheck")?.description, "2 h ago · latest 1.20.0");
		assert.strictEqual(children.get("update.check")?.command?.command, "llamacpp.checkForUpdates");
		assert.strictEqual(children.get("update.install")?.command?.command, "llamacpp.installUpdate");
		assert.strictEqual(children.get("update.mode")?.label, "SubHarness Updates");
		assert.strictEqual(children.get("update.mode")?.description, "Notify");
		const never = buildUpdateItem({ ...base, available: false });
		assert.strictEqual(never.description, "v1.19.3 · not checked yet");
		assert.ok(!never.children!.some(child => child.id?.endsWith("update.install")));
		const pending = buildUpdateItem({ ...base, lastCheckAt: 0, latest, available: false, installedVersion: "1.20.0" }, 30_000);
		assert.strictEqual(pending.children!.find(child => child.id?.endsWith("update.reload"))?.command?.command, "workbench.action.reloadWindow");
		const cooling = buildUpdateItem({ ...base, lastCheckAt: 0, manualCheckAt: MANUAL_CHECK_COOLDOWN_MS, latest, available: false }, 60_000);
		assert.strictEqual(cooling.children!.find(child => child.id?.endsWith("update.check"))?.description, "again in 4 min");
	});

	test("a Marketplace build leaves updates to VS Code", async () => {
		const messages: string[] = [];
		let fetches = 0, pageOpens = 0;
		const updater = new ExtensionUpdater({
			state: memento(), storageDir: root, currentVersion: "2.3.0", platform: "win32", arch: "x64",
			mode: () => "install", distribution: "marketplace",
			fetch: async () => { fetches++; return new Response("{}"); },
			openExtensionPage: async () => { pageOpens++; },
			ui: ui(messages),
		});
		updater.start();
		const internals = updater as unknown as { timer?: unknown; startTimer?: unknown };
		assert.strictEqual(internals.timer, undefined, "start() schedules no automatic check");
		assert.strictEqual(internals.startTimer, undefined, "start() schedules no startup check");
		assert.strictEqual(updater.automaticCheckDue(), false);
		await updater.check(true);
		assert.strictEqual(pageOpens, 1);
		assert.strictEqual(fetches, 0);
		assert.match(messages[0], /VS Code Marketplace/);
		assert.strictEqual(await updater.install(true), false);
		assert.strictEqual(fetches, 0);
		assert.strictEqual(updater.status.distribution, "marketplace");
		updater.dispose();
	});
});
