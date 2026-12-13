import * as assert from "node:assert";
import type * as vscode from "vscode";

import {
	compareLooseVersions,
	engineAllows,
	pickMarketplaceVersion,
	ProviderUpdater,
	type ProviderUpdate,
	type ProviderUpdaterOptions,
} from "../update/provider-updates";

const PRE_RELEASE_PROPERTY = "Microsoft.VisualStudio.Code.PreRelease";
const ENGINE_PROPERTY = "Microsoft.VisualStudio.Code.Engine";
const VSCODE_VERSION = "1.143.1";
const TARGET = "win32-x64";

function memento(): Pick<vscode.Memento, "get" | "update"> {
	const values = new Map<string, unknown>();
	return {
		get: ((key: string, fallback?: unknown) => values.has(key) ? values.get(key) : fallback) as vscode.Memento["get"],
		update: async (key, value) => { values.set(key, value); },
	};
}

interface UiCall {
	message: string;
	buttons: string[];
}

function ui(calls: UiCall[], answers: string[] = []): NonNullable<ProviderUpdaterOptions["ui"]> {
	const show = async (message: string, ...buttons: string[]) => {
		calls.push({ message, buttons });
		return answers.shift();
	};
	return { showInformationMessage: show, showWarningMessage: show, showErrorMessage: show } as unknown as NonNullable<ProviderUpdaterOptions["ui"]>;
}

function version(value: string, options: { preRelease?: boolean; targetPlatform?: string; engine?: string } = {}) {
	const properties: { key: string; value: string }[] = [];
	if (options.preRelease) {
		properties.push({ key: PRE_RELEASE_PROPERTY, value: "true" });
	}
	if (options.engine) {
		properties.push({ key: ENGINE_PROPERTY, value: options.engine });
	}
	return { version: value, ...(options.targetPlatform ? { targetPlatform: options.targetPlatform } : {}), properties };
}

function extensionEntry(id: string, latest: string, extra: unknown[] = []) {
	const [publisherName, extensionName] = id.split(".");
	return { publisher: { publisherName }, extensionName, versions: [version(latest), ...extra] };
}

function marketplaceBody(entries: unknown[]): unknown {
	return { results: [{ extensions: entries }] };
}

function jsonResponse(body: unknown): Response {
	return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

suite("provider updates", () => {
	test("compares loose versions with any number of numeric parts and suffixes", () => {
		assert.ok(compareLooseVersions("2.1.346", "2.1.327") > 0);
		assert.ok(compareLooseVersions("26.51209.41427", "26.51209.41426") > 0);
		assert.ok(compareLooseVersions("0.177.4", "0.171.0") > 0);
		assert.ok(compareLooseVersions("1.2.0", "1.10.0") < 0);
		assert.strictEqual(compareLooseVersions("1.2.3", "1.2.3-beta.1"), 0);
		assert.strictEqual(compareLooseVersions("1.2", "1.2.0"), 0);
	});

	test("accepts the marketplace engine syntax", () => {
		assert.strictEqual(engineAllows(undefined, VSCODE_VERSION), true);
		assert.strictEqual(engineAllows("*", VSCODE_VERSION), true);
		assert.strictEqual(engineAllows("^1.94.0", VSCODE_VERSION), true);
		assert.strictEqual(engineAllows("^1.94.0", "0.143.1"), false);
		assert.strictEqual(engineAllows("^1.94.0", "2.0.0"), false, "a caret keeps the major version");
		assert.strictEqual(engineAllows(">=1.90.0", VSCODE_VERSION), true);
		assert.strictEqual(engineAllows(">=1.190.0", VSCODE_VERSION), false);
		assert.strictEqual(engineAllows(">=1.90.0", "2.0.0"), true);
	});

	test("picks the newest stable version for this platform and VS Code version", () => {
		const entry = {
			versions: [
				version("2.1.999", { preRelease: true }),
				version("2.1.998", { targetPlatform: "linux-x64" }),
				version("2.1.997", { engine: "^1.200.0" }),
				version("2.1.996", { targetPlatform: "universal", engine: "^1.94.0" }),
				version("2.1.995"),
			],
		};
		assert.strictEqual(pickMarketplaceVersion(entry, TARGET, VSCODE_VERSION), "2.1.996");
		assert.strictEqual(pickMarketplaceVersion({ versions: [] }, TARGET, VSCODE_VERSION), undefined);
		assert.strictEqual(pickMarketplaceVersion(undefined, TARGET, VSCODE_VERSION), undefined);
	});

	test("checks automatically at most once a day and records the check before the request", async () => {
		let now = 1_000_000;
		let seenLastCheckAt: number | undefined;
		let requests = 0;
		const state = memento();
		const subject = new ProviderUpdater({
			state,
			installedExtensions: () => [{ id: "anthropic.claude-code", name: "Claude Code", version: "2.1.346" }],
			codexCli: () => undefined,
			latestCodexCli: async () => { throw new Error("not used"); },
			installExtension: async () => undefined,
			updateCodexCli: async () => undefined,
			reload: async () => undefined,
			fetch: async () => {
				requests++;
				const stored = state.get("llamacpp.providerUpdates.state") as { lastCheckAt?: number } | undefined;
				seenLastCheckAt = stored?.lastCheckAt;
				return jsonResponse(marketplaceBody([extensionEntry("anthropic.claude-code", "2.1.346")]));
			},
			ui: ui([]),
			now: () => now,
			mode: () => "notify",
			vscodeVersion: VSCODE_VERSION,
			target: TARGET,
		});
		assert.strictEqual(subject.automaticCheckDue(), true, "never checked");
		await subject.check(false);
		assert.strictEqual(requests, 1);
		assert.strictEqual(seenLastCheckAt, 1_000_000, "other windows see the new check time before the request");
		assert.strictEqual(subject.status.lastCheckAt, 1_000_000);
		now += 23 * 3_600_000;
		assert.strictEqual(subject.automaticCheckDue(), false);
		assert.strictEqual(requests, 1, "a tick before 24 hours does not check");
		now += 3_600_000;
		assert.strictEqual(subject.automaticCheckDue(), true);
		subject.dispose();
	});

	test("retries an hour after a check that reached no source", async () => {
		let now = 5_000_000;
		let online = false;
		const subject = new ProviderUpdater({
			state: memento(),
			installedExtensions: () => [{ id: "anthropic.claude-code", name: "Claude Code", version: "2.1.327" }],
			codexCli: () => undefined,
			latestCodexCli: async () => { throw new Error("not used"); },
			installExtension: async () => undefined,
			updateCodexCli: async () => undefined,
			reload: async () => undefined,
			fetch: async () => {
				if (!online) { throw new TypeError("fetch failed"); }
				return jsonResponse(marketplaceBody([extensionEntry("anthropic.claude-code", "2.1.327")]));
			},
			ui: ui([]),
			now: () => now,
			mode: () => "notify",
			vscodeVersion: VSCODE_VERSION,
			target: TARGET,
		});
		await subject.check(false);
		assert.match(subject.status.error ?? "", /marketplace/);
		now += 59 * 60_000;
		assert.strictEqual(subject.automaticCheckDue(), false);
		now += 60_000;
		assert.strictEqual(subject.automaticCheckDue(), true, "offline: the next check follows after an hour");
		online = true;
		await subject.check(false);
		assert.strictEqual(subject.status.error, undefined);
		now += 2 * 3_600_000;
		assert.strictEqual(subject.automaticCheckDue(), false, "back online: once a day again");
		subject.dispose();
	});

	test("offers updates, installs them and hides extensions that wait for a reload", async () => {
		const state = memento();
		const calls: UiCall[] = [];
		const installs: string[] = [];
		let installedVersion = "2.1.327";
		let codexInstalled = "0.171.0";
		let codexUpdates = 0;
		let reloads = 0;
		const subject = new ProviderUpdater({
			state,
			installedExtensions: () => [{ id: "anthropic.claude-code", name: "Claude Code", version: installedVersion }],
			codexCli: () => ({ installed: codexInstalled }),
			latestCodexCli: async () => "0.177.4",
			installExtension: async id => { installs.push(id); },
			updateCodexCli: async () => { codexUpdates++; codexInstalled = "0.177.4"; return true; },
			reload: async () => { reloads++; },
			fetch: async () => jsonResponse(marketplaceBody([extensionEntry("anthropic.claude-code", "2.1.346")])),
			ui: ui(calls, ["Update", "Reload Window"]),
			mode: () => "notify",
			vscodeVersion: VSCODE_VERSION,
			target: TARGET,
		});
		await subject.check(false);
		assert.strictEqual(calls[0].message, "Provider updates: Claude Code 2.1.327 → 2.1.346, Codex CLI 0.171.0 → 0.177.4.");
		assert.deepStrictEqual(calls[0].buttons, ["Update", "Later", "Skip These Versions"]);
		assert.deepStrictEqual(installs, ["anthropic.claude-code"]);
		assert.strictEqual(codexUpdates, 1);
		assert.deepStrictEqual(subject.status.updates, []);
		assert.strictEqual(subject.status.reloadNeeded, true);
		assert.ok(calls.some(call => call.message === "Updated Claude Code 2.1.346. Reload the window to use it."));
		assert.strictEqual(reloads, 1);
		// The installed extension still reports the old version until the reload, so the marketplace version stays hidden.
		await subject.check(false);
		assert.deepStrictEqual(subject.status.updates, []);
		assert.strictEqual(calls.filter(call => call.message.startsWith("Provider updates:")).length, 1);
		installedVersion = "2.1.346";
		await subject.check(false);
		assert.strictEqual(subject.status.reloadNeeded, false, "reaching the pending version clears the reload");
		subject.dispose();
	});

	test("skips selected versions until a newer one appears", async () => {
		const calls: UiCall[] = [];
		let claudeLatest = "2.1.346";
		const subject = new ProviderUpdater({
			state: memento(),
			installedExtensions: () => [{ id: "anthropic.claude-code", name: "Claude Code", version: "2.1.327" }],
			codexCli: () => undefined,
			latestCodexCli: async () => { throw new Error("not used"); },
			installExtension: async () => undefined,
			updateCodexCli: async () => undefined,
			reload: async () => undefined,
			fetch: async () => jsonResponse(marketplaceBody([extensionEntry("anthropic.claude-code", claudeLatest)])),
			ui: ui(calls, ["Skip These Versions", "Later"]),
			mode: () => "notify",
			vscodeVersion: VSCODE_VERSION,
			target: TARGET,
		});
		await subject.check(false);
		assert.strictEqual(calls.length, 1);
		assert.deepStrictEqual(subject.status.updates, []);
		await subject.check(false);
		assert.strictEqual(calls.length, 1, "the same version stays skipped");
		await subject.check(true);
		assert.strictEqual(calls.at(-1)?.message, "All provider runtimes are up to date; 1 skipped version(s).");
		claudeLatest = "2.1.347";
		await subject.check(false);
		assert.strictEqual(calls.at(-1)?.message, "Provider updates: Claude Code 2.1.327 → 2.1.347.");
		const pending: readonly ProviderUpdate[] = subject.status.updates;
		assert.deepStrictEqual(pending.map(update => update.latest), ["2.1.347"], "Later leaves the newer version pending");
		subject.dispose();
	});

	test("a failing source does not hide the other update", async () => {
		const calls: UiCall[] = [];
		const fetchFailure = new TypeError("fetch failed", {
			cause: Object.assign(new Error("getaddrinfo ENOTFOUND marketplace.visualstudio.com"), { code: "ENOTFOUND" }),
		});
		const subject = new ProviderUpdater({
			state: memento(),
			installedExtensions: () => [{ id: "anthropic.claude-code", name: "Claude Code", version: "2.1.327" }],
			codexCli: () => ({ installed: "0.171.0" }),
			latestCodexCli: async () => "0.177.4",
			installExtension: async () => undefined,
			updateCodexCli: async () => undefined,
			reload: async () => undefined,
			fetch: async () => { throw fetchFailure; },
			ui: ui(calls),
			mode: () => "notify",
			vscodeVersion: VSCODE_VERSION,
			target: TARGET,
		});
		await subject.check(false);
		assert.deepStrictEqual(subject.status.updates.map(update => update.id), ["codex-cli"]);
		assert.match(subject.status.error ?? "", /marketplace/i);
		assert.match(calls[0].message, /Codex CLI 0\.171\.0 → 0\.177\.4/);
		subject.dispose();

		const secondCalls: UiCall[] = [];
		const second = new ProviderUpdater({
			state: memento(),
			installedExtensions: () => [{ id: "anthropic.claude-code", name: "Claude Code", version: "2.1.327" }],
			codexCli: () => ({ installed: "0.171.0" }),
			latestCodexCli: async () => { throw new Error("The npm registry answered 503."); },
			installExtension: async () => undefined,
			updateCodexCli: async () => undefined,
			reload: async () => undefined,
			fetch: async () => jsonResponse(marketplaceBody([extensionEntry("anthropic.claude-code", "2.1.346")])),
			ui: ui(secondCalls),
			mode: () => "notify",
			vscodeVersion: VSCODE_VERSION,
			target: TARGET,
		});
		await second.check(false);
		assert.deepStrictEqual(second.status.updates.map(update => update.id), ["anthropic.claude-code"]);
		assert.match(second.status.error ?? "", /npm registry/);
		assert.match(secondCalls[0].message, /Claude Code 2\.1\.327 → 2\.1\.346/);
		second.dispose();
	});

	test("a manual check reports that everything is up to date, also when notifications are off", async () => {
		const calls: UiCall[] = [];
		const make = (mode: "notify" | "off") => new ProviderUpdater({
			state: memento(),
			installedExtensions: () => [{ id: "anthropic.claude-code", name: "Claude Code", version: "2.1.346" }],
			codexCli: () => undefined,
			latestCodexCli: async () => { throw new Error("not used"); },
			installExtension: async () => undefined,
			updateCodexCli: async () => undefined,
			reload: async () => undefined,
			fetch: async () => jsonResponse(marketplaceBody([extensionEntry("anthropic.claude-code", "2.1.346")])),
			ui: ui(calls),
			mode: () => mode,
			vscodeVersion: VSCODE_VERSION,
			target: TARGET,
		});
		const notifying = make("notify");
		await notifying.check(true);
		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0].message, "All provider runtimes are up to date.");
		assert.deepStrictEqual(calls[0].buttons, []);
		notifying.dispose();

		const off = make("off");
		assert.strictEqual(off.automaticCheckDue(), false);
		await off.check(true);
		assert.strictEqual(calls.at(-1)?.message, "All provider runtimes are up to date.");
		off.dispose();
	});
});
