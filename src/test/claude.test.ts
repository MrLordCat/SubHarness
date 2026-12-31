import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { z } from "zod";
import { createCoreTools } from "../chat/tools/core-tools";
import { createChatToolSource } from "../chat/tool-executor";

import {
	CLAUDE_SUBSCRIPTION_MODELS,
	decodeClaudeModelId,
	encodeClaudeModelId,
	estimateClaudeTokens,
} from "../claude/message-adapter";
import {
	buildClaudeUsageLimits,
	buildClaudeInitialConversationText,
	canonicalizeClaudeTools,
	classifyClaudeResumeFailure,
	clearPersistedClaudeSessionState,
	CLAUDE_LATEST_USER_FOCUSED_MAX_CHARS,
	createClaudeKeepAliveMessage,
	createClaudeReasoningConfigurationSchema,
	createInitialUserMessage,
	createLatestUserMessage,
	estimateClaudeRecoveryTokens,
	formatClaudeRecoveryWarning,
	truncateLatestUserContent,
	findPersistedClaudeConversation,
	extractFollowUpUserText,
	hasClaudeRateLimits,
	resolveClaudeResumeFallbackDecision,
	resolveClaudeSafetySettings,
	resolveClaudeColdReplayChars,
	resolveClaudeInitialInputChars,
	resolveClaudeContextLength,
	resolveClaudeCacheKeepAliveDecision,
	resolveClaudeRuntimeModel,
	ClaudeChatModelProvider,
} from "../claude/claude-provider";
import { buildClaudeModelAvailability, claudeReportedLimit } from "../claude/availability";
import { encodeClaudeAccountModelId, readClaudeAccountEmail, readClaudeLoginEvidence, resolveClaudeAccounts, type ClaudeAccountIdentity, type ClaudeLoginEvidence } from "../claude/accounts";
import { resolveClaudeKeepAliveSettings } from "../claude/keepalive-settings";
import {
	buildClaudeCatalog,
	CLAUDE_FALLBACK_MODELS,
	claudeModelDisplayName,
	claudeModelLine,
	type ClaudeSupportedModel,
} from "../claude/model-catalog";
import { availableSubagentModelProfiles, getSubagentModelProfiles, setSubagentModelProfiles, unavailableSubagentModelProfiles } from "../subagent-guidance";
import { WHOLE_RESULT_MAX_CHARS } from "../tools/tool-result-limits";
import {
	CLAUDE_ACTIVE_TURN_TIMEOUT_MS,
	ClaudeAgentSession,
	ClaudeAssistantCheckpointTracker,
	classifyClaudeResumeBoundary,
	validatePersistedClaudeSession,
	createClaudeNativeContextUsage,
	createClaudeNativeUsage,
	createClaudeMcpTool,
	hasClaudeAccountEvidence,
	isClaudeVsCodeToolName,
	mergeClaudeStreamUsage,
	parseClaudeAssistantUsage,
	resolveClaudeCodeBinary,
	type ClaudeAgentSessionOptions,
} from "../claude/app-server-client";

type UsageSnapshot = Parameters<typeof buildClaudeUsageLimits>[0];
const AVAILABILITY_NOW = Date.parse("2026-07-19T09:00:00Z");

function availabilityFor(modelId: string, snapshot: UsageSnapshot, now = AVAILABILITY_NOW) {
	return buildClaudeModelAvailability(modelId, snapshot, AVAILABILITY_NOW, undefined, undefined, now);
}

function usageSnapshot(rateLimits: Record<string, unknown>): UsageSnapshot {
	return {
		subscription_type: "pro",
		rate_limits_available: true,
		rate_limits: rateLimits,
	} as unknown as UsageSnapshot;
}

const LIVE_CLAUDE_MODEL_ROWS: ClaudeSupportedModel[] = [
	{ value: "default", resolvedModel: "claude-opus-5-6", displayName: "Default (recommended)", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
	{ value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus", description: "Most capable for complex work", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
	// The runtime marks a credit-billed model in its own description; verified live on Claude Code 2.1.355.
	{ value: "claude-fable-5[1m]", resolvedModel: "claude-fable-5", displayName: "Fable", description: "Fable 5 · Most capable for your hardest and longest-running tasks · Requires usage credits", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
	{ value: "sonnet", resolvedModel: "claude-sonnet-5-6", displayName: "Sonnet", description: "Fast for routine work", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
	{ value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
];

class FakeClaudeCatalogSession {
	readonly options: ClaudeAgentSessionOptions;
	readonly done: Promise<void>;
	isDisposed = false;
	private resolveDone!: () => void;

	constructor(options: ClaudeAgentSessionOptions, private readonly result: readonly ClaudeSupportedModel[] | Error) {
		this.options = options;
		this.done = new Promise(resolve => { this.resolveDone = resolve; });
	}

	async listSupportedModels(): Promise<ClaudeSupportedModel[]> {
		if (this.result instanceof Error) {
			throw this.result;
		}
		return [...this.result];
	}

	dispose(): void {
		this.isDisposed = true;
		this.resolveDone();
	}
}

suite("Claude account evidence", () => {
	test("uses the official Claude Code runtime before the older SDK runtime", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-runtime-"));
		try {
			const executable = path.join(dir, "resources", "native-binary", process.platform === "win32" ? "claude.exe" : "claude");
			fs.mkdirSync(path.dirname(executable), { recursive: true });
			fs.writeFileSync(executable, "fixture");
			assert.strictEqual(resolveClaudeCodeBinary({ extensionPath: dir }), executable);
			fs.unlinkSync(executable);
			const fallback = resolveClaudeCodeBinary({ extensionPath: dir });
			assert.notStrictEqual(fallback, executable);
			assert.ok(fallback === undefined || fs.existsSync(fallback));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("preserves the API explanation when the SDK reports an unknown error category", () => {
		const session = new ClaudeAgentSession({ model: "claude-opus-5-6", cwd: process.cwd(), executable: "claude",
			extensionVersion: "test", tools: [], callbacks: { onUsage: () => undefined, onRateLimit: () => undefined } });
		const internals = session as unknown as { handleMessage(message: unknown): void; failActiveTurn(error: Error): void };
		let failure: Error | undefined;
		internals.failActiveTurn = error => { failure = error; };
		try {
			internals.handleMessage({ type: "assistant", error: "unknown", message: { content: [{ type: "text",
				text: "API Error: 400 Claude Code 2.1.240 does not support this model; version 2.1.280 or newer is required." }] } });
			assert.match(failure?.message ?? "", /version 2\.1\.280 or newer is required/);
			internals.handleMessage({ type: "assistant", error: "rate_limit", message: { content: [] } });
			assert.strictEqual(failure?.message, "Claude API error: rate_limit");
		} finally { session.dispose(); }
	});

	test("distinguishes full replay size from the latest message and usage guards", () => {
		const warning = formatClaudeRecoveryWarning(655806, 45800, 500000,
			{ allowed: false, reason: "input_limit", detail: "Input exceeds the cap." });
		assert.match(warning, /full history: ~655806/);
		assert.match(warning, /latest message: ~45800/);
		assert.match(warning, /above 655806/);
		const usageWarning = formatClaudeRecoveryWarning(45800, 1000, 500000,
			{ allowed: false, reason: "usage_unknown", detail: "Fresh usage is unavailable." });
		assert.match(usageWarning, /Fresh usage is unavailable/);
		assert.ok(!usageWarning.includes("raise"));
	});

        test("detects Claude Code login evidence in a temp home", () => {
                const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-auth-"));
                try {
                        // No files: no evidence.
                        assert.strictEqual(hasClaudeAccountEvidence(dir), false);

                        // ~/.claude/.credentials.json with a token: signed in.
                        fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
                        fs.writeFileSync(path.join(dir, ".claude", ".credentials.json"), '{"token":"x"}');
                        assert.strictEqual(hasClaudeAccountEvidence(dir), true);

                        // Empty credentials file: not evidence.
                        fs.writeFileSync(path.join(dir, ".claude", ".credentials.json"), '{}');
                        assert.strictEqual(hasClaudeAccountEvidence(dir), false);

                        // ~/.claude.json with oauthAccount.accountUuid: signed in.
                        fs.writeFileSync(
                                path.join(dir, ".claude.json"),
                                JSON.stringify({ oauthAccount: { accountUuid: "uuid-1" }, machineID: "m" })
                        );
                        assert.strictEqual(hasClaudeAccountEvidence(dir), true);

                        // ~/.claude.json without oauthAccount: not evidence.
                        fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ machineID: "m" }));
                        assert.strictEqual(hasClaudeAccountEvidence(dir), false);

                        // Invalid JSON: not evidence (no throw).
                        fs.writeFileSync(path.join(dir, ".claude.json"), "{broken");
                        assert.strictEqual(hasClaudeAccountEvidence(dir), false);
                } finally {
                        fs.rmSync(dir, { recursive: true, force: true });
                }
        });

	test("says why an account shows no login", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-evidence-"));
		try {
			const account = { configDir: path.join(dir, "second") };
			assert.deepStrictEqual(readClaudeLoginEvidence(account, dir), { signedIn: false, reason: "credentials:missing,state:missing" });
			fs.mkdirSync(account.configDir, { recursive: true });
			fs.writeFileSync(path.join(account.configDir, ".credentials.json"), "");
			fs.writeFileSync(path.join(account.configDir, ".claude.json"), "{\"oauthAcc");
			assert.deepStrictEqual(readClaudeLoginEvidence(account, dir), { signedIn: false, reason: "credentials:empty,state:unparsable" });
			fs.writeFileSync(path.join(account.configDir, ".claude.json"), JSON.stringify({ machineID: "m" }));
			assert.deepStrictEqual(readClaudeLoginEvidence(account, dir), { signedIn: false, reason: "credentials:empty,state:no_account" });
			fs.writeFileSync(path.join(account.configDir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u" } }));
			assert.deepStrictEqual(readClaudeLoginEvidence(account, dir), { signedIn: true, source: "state" });
			fs.writeFileSync(path.join(account.configDir, ".credentials.json"), "{\"t\":1}");
			assert.deepStrictEqual(readClaudeLoginEvidence(account, dir), { signedIn: true, source: "credentials" });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("reads the account email only from .claude.json, never from credentials", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-email-"));
		try {
			assert.strictEqual(readClaudeAccountEmail({}, dir), undefined, "missing state file");
			fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u", emailAddress: "person@example.test" } }));
			fs.writeFileSync(path.join(dir, ".credentials.json"), JSON.stringify({ oauthAccount: { emailAddress: "secret@example.test" } }));
			assert.strictEqual(readClaudeAccountEmail({}, dir), "person@example.test", "built-in account reads <home>/.claude.json");

			fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u" } }));
			assert.strictEqual(readClaudeAccountEmail({}, dir), undefined, "no email in the state file");
			fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: 42 } }));
			assert.strictEqual(readClaudeAccountEmail({}, dir), undefined, "non-string email");
			fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "" } }));
			assert.strictEqual(readClaudeAccountEmail({}, dir), undefined, "empty email");

			const second = path.join(dir, "second");
			fs.mkdirSync(second);
			fs.writeFileSync(path.join(second, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "work@example.test" } }));
			assert.strictEqual(readClaudeAccountEmail({ configDir: second }, dir), "work@example.test", "extra account reads its config directory");
			fs.writeFileSync(path.join(second, ".claude.json"), "{broken");
			assert.strictEqual(readClaudeAccountEmail({ configDir: second }, dir), undefined, "broken state file");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the provider shows the login email only while not signed out or off, and caches it", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-provider-email-"));
		try {
			const configDir = path.join(dir, "config");
			fs.mkdirSync(configDir);
			const statePath = path.join(configDir, ".claude.json");
			fs.writeFileSync(statePath, JSON.stringify({ oauthAccount: { emailAddress: "work@example.test" } }));
			const fixture = claudeChatFixture({ id: "work", label: "Work", configDir });
			const internals = fixture.provider as unknown as { toStatus(status: string): void };
			try {
				assert.strictEqual(fixture.provider.accountEmail, undefined, "signed out");
				internals.toStatus("connected");
				assert.strictEqual(fixture.provider.accountEmail, "work@example.test");
				fs.writeFileSync(statePath, JSON.stringify({ oauthAccount: { emailAddress: "other@example.test" } }));
				assert.strictEqual(fixture.provider.accountEmail, "work@example.test", "the 30-second cache holds the first read");
				internals.toStatus("unavailable");
				assert.strictEqual(fixture.provider.accountEmail, "work@example.test", "a temporarily unavailable account still shows its email");
				internals.toStatus("disabled");
				assert.strictEqual(fixture.provider.accountEmail, undefined, "off");
				internals.toStatus("signedOut");
				assert.strictEqual(fixture.provider.accountEmail, undefined, "signed out");
			} finally {
				setSubagentModelProfiles("claude", []);
				fixture.provider.dispose();
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a login read caught mid-rewrite does not sign the account out; a real loss does, after three checks", async () => {
		const reads: ClaudeLoginEvidence[] = [];
		const events: { event: string; data?: Record<string, unknown> }[] = [];
		const provider = new ClaudeChatModelProvider("test", {
			log: (event: string, data?: Record<string, unknown>) => { events.push({ event, data }); },
			logError: () => undefined,
			shouldLogStreamChunks: () => false,
		}, undefined, {
			resolveExecutable: () => "claude-test",
			loginEvidence: () => reads.shift() ?? { signedIn: false, reason: "credentials:missing,state:missing" },
			loginRecheckDelayMs: 1,
			createSessionClient: options => new FakeClaudeCatalogSession(options, []) as unknown as ClaudeAgentSession,
		}, { id: "second", label: "second", configDir: "unused" });
		const source = new vscode.CancellationTokenSource();
		const models = () => provider.provideLanguageModelChatInformation({ silent: true }, source.token);
		try {
			const missing: ClaudeLoginEvidence = { signedIn: false, reason: "credentials:missing,state:missing" };
			const found: ClaudeLoginEvidence = { signedIn: true, source: "credentials" };
			// Never seen signed in: no waiting, no log.
			reads.push(missing);
			assert.strictEqual((await models()).length, 0);
			assert.strictEqual(events.filter(entry => entry.event.startsWith("claude.login")).length, 0);
			reads.push(found);
			const listed = (await models()).length;
			assert.ok(listed > 0);
			// One bad read, then the file is back.
			reads.push({ signedIn: false, reason: "credentials:empty,state:unparsable" }, found);
			assert.strictEqual((await models()).length, listed);
			assert.deepStrictEqual(events.find(entry => entry.event === "claude.login.flicker")?.data, { account: "second", reason: "credentials:empty,state:unparsable", attempt: 1 });
			// Gone for real: four reads say so.
			reads.push(missing, missing, missing, missing);
			assert.strictEqual((await models()).length, 0);
			assert.deepStrictEqual(events.find(entry => entry.event === "claude.login.lost")?.data, { account: "second", reason: "credentials:missing,state:missing" });
			assert.strictEqual(reads.length, 0);
		} finally {
			source.dispose();
			provider.dispose();
		}
	});
});

suite("Claude sign-in expiry", () => {
	function fixture(answers: ({ loggedIn: boolean; loginExpiresAt?: number } | undefined)[]) {
		const events: string[] = [];
		let asked = 0;
		let last = answers[0];
		const provider = new ClaudeChatModelProvider("test", {
			log: (event: string) => { events.push(event); },
			logError: () => undefined,
			shouldLogStreamChunks: () => false,
		}, undefined, {
			resolveExecutable: () => "claude-test",
			loginEvidence: () => ({ signedIn: true, source: "credentials" }),
			loginRecheckDelayMs: 1,
			readAuthStatus: async () => {
				asked++;
				if (answers.length > 0) {
					last = answers.shift();
				}
				return last;
			},
			createSessionClient: options => new FakeClaudeCatalogSession(options, []) as unknown as ClaudeAgentSession,
		}, { id: "second", label: "second", configDir: "unused" });
		const source = new vscode.CancellationTokenSource();
		return {
			provider, events,
			asked: () => asked,
			models: async () => (await provider.provideLanguageModelChatInformation({ silent: true }, source.token)).length,
			/** The next listing asks the CLI again. */
			forget: () => { (provider as unknown as { authCheckedAt: number }).authCheckedAt = 0; },
			dispose: () => { source.dispose(); provider.dispose(); },
		};
	}

	test("a login that ended is signed out although its files are still there, and comes back after a new sign-in", async () => {
		const f = fixture([{ loggedIn: false }, { loggedIn: false }, { loggedIn: true }]);
		try {
			assert.strictEqual(await f.models(), 0);
			assert.strictEqual(f.provider.needsSignIn, true);
			assert.strictEqual(f.provider.signInExpired, true);
			assert.strictEqual(f.provider.accountSummary, "Sign-in expired");
			assert.strictEqual(f.asked(), 2, "one no is asked again");
			f.forget();
			assert.ok(await f.models() > 0);
			assert.strictEqual(f.provider.signInExpired, false);
			assert.deepStrictEqual(f.events.filter(event => event.startsWith("claude.login")), ["claude.login.expired", "claude.login.renewed"]);
		} finally {
			f.dispose();
		}
	});

	test("one negative answer while the CLI renews the login, or no answer at all, keeps the account", async () => {
		const f = fixture([{ loggedIn: false }, { loggedIn: true }, undefined]);
		try {
			assert.ok(await f.models() > 0);
			f.forget();
			assert.ok(await f.models() > 0);
			assert.strictEqual(f.provider.needsSignIn, false);
			assert.deepStrictEqual(f.events.filter(event => event.startsWith("claude.login")), []);
		} finally {
			f.dispose();
		}
	});

	test("the answer is reused until the login's end passes", async () => {
		const f = fixture([{ loggedIn: true, loginExpiresAt: Date.now() + 40 }, { loggedIn: false }]);
		try {
			assert.ok(await f.models() > 0);
			assert.ok(await f.models() > 0);
			assert.strictEqual(f.asked(), 1);
			assert.ok(f.provider.signInEndsAt !== undefined);
			await new Promise(resolve => setTimeout(resolve, 60));
			assert.strictEqual(await f.models(), 0);
			assert.strictEqual(f.provider.signInExpired, true);
			assert.strictEqual(f.provider.signInEndsAt, undefined);
		} finally {
			f.dispose();
		}
	});
});

suite("Claude model catalog", () => {
	test("builds the discovered catalog from the live runtime rows", () => {
		const catalog = buildClaudeCatalog(LIVE_CLAUDE_MODEL_ROWS);
		assert.deepStrictEqual(
			catalog.map(model => model.id),
			["claude-opus-5-6", "claude-fable-5", "claude-sonnet-5-6", "claude-haiku-5-5"]
		);
		assert.deepStrictEqual(
			catalog.map(model => model.name),
			["Opus 5.6 (Claude)", "Fable 5 (Claude)", "Sonnet 5.6 (Claude)", "Haiku 5.5 (Claude)"]
		);
		assert.strictEqual(catalog[0].description, "Most capable for complex work", "a later duplicate fills an empty description");
		assert.deepStrictEqual(catalog[0].effortLevels, ["low", "medium", "high", "xhigh", "max"]);
		assert.ok(catalog.every(model => model.imageInput));
		assert.deepStrictEqual(
			catalog.filter(model => model.requiresCredits).map(model => model.id),
			["claude-fable-5"],
			"only the credit-billed model is marked"
		);
	});

	test("drops bare aliases, strips 1m tags and falls back to safe effort levels", () => {
		assert.deepStrictEqual(buildClaudeCatalog([]), []);
		assert.deepStrictEqual(buildClaudeCatalog([
			{ value: "default", displayName: "Default (recommended)" },
			{ value: "best" },
			{ value: "opus" },
			{ value: "sonnet[1m]" },
			{ value: "haiku" },
			{ value: "fable" },
			{ value: "opusplan" },
		]), []);

		const catalog = buildClaudeCatalog([
			{ value: "opus[1m]", resolvedModel: "claude-opus-5[1m]", displayName: "Opus" },
			{ value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", description: "  Fast model  " },
			{ value: "haiku", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku" },
		]);
		assert.deepStrictEqual(
			catalog.map(model => model.id),
			["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5-20251001"]
		);
		assert.strictEqual(catalog[1].description, "Fast model");
		assert.strictEqual(catalog[2].description, "Haiku 4.5 Claude subscription model");
		assert.deepStrictEqual(catalog[2].effortLevels, ["low", "medium", "high"]);
	});

	test("orders newer versions first within a line and filters effort levels", () => {
		const catalog = buildClaudeCatalog([
			{ value: "opus", resolvedModel: "claude-opus-5-5", supportedEffortLevels: ["max", "bogus", "high"] },
			{ value: "opus", resolvedModel: "claude-opus-5-6", supportedEffortLevels: ["bogus"] },
		]);
		assert.deepStrictEqual(catalog.map(model => model.id), ["claude-opus-5-6", "claude-opus-5-5"]);
		assert.deepStrictEqual(catalog[0].effortLevels, ["low", "medium", "high"]);
		assert.deepStrictEqual(catalog[1].effortLevels, ["high", "max"]);
	});

	test("formats model display names and identifies model lines", () => {
		assert.strictEqual(claudeModelDisplayName("claude-opus-5-6"), "Opus 5.6");
		assert.strictEqual(claudeModelDisplayName("claude-sonnet-5"), "Sonnet 5");
		assert.strictEqual(claudeModelDisplayName("claude-haiku-4-5-20251001"), "Haiku 4.5");
		assert.strictEqual(claudeModelDisplayName("claude-fable-5"), "Fable 5");
		assert.strictEqual(claudeModelDisplayName("claude-sonnet-5-6[1m]"), "Sonnet 5.6");
		assert.strictEqual(claudeModelDisplayName("claude-fable"), "Fable");
		assert.strictEqual(claudeModelDisplayName("2026-10-01"), "2026-10-01");
		assert.strictEqual(claudeModelLine("claude-opus-5-6"), "opus");
		assert.strictEqual(claudeModelLine("claude-fable-5"), "fable");
		assert.strictEqual(claudeModelLine("claude-sonnet-5-6"), "sonnet");
		assert.strictEqual(claudeModelLine("claude-haiku-5-5"), "haiku");
		assert.strictEqual(claudeModelLine("gpt-6"), undefined);
	});
});

suite("Claude subscription provider", () => {
	test("fails safe and explains why Claude cache keep-alive is paused", () => {
		const now = Date.parse("2026-08-02T10:00:00Z");
		const common = { enabled: true, now, intervalMs: 45 * 60_000, sessions: [] };
		assert.strictEqual(resolveClaudeCacheKeepAliveDecision(common).state, "paused_usage_unknown");
		assert.strictEqual(resolveClaudeCacheKeepAliveDecision({
			...common, usagePercent: 20, usageSnapshotAgeMs: 700_000,
		}).state, "paused_usage_stale");
		assert.strictEqual(resolveClaudeCacheKeepAliveDecision({
			...common, usagePercent: 90, usageSnapshotAgeMs: 1_000,
		}).state, "paused_usage_limit");
		const noSession = resolveClaudeCacheKeepAliveDecision({
			...common, usagePercent: 20, usageSnapshotAgeMs: 1_000,
		});
		assert.strictEqual(noSession.state, "no_eligible_session");
		assert.ok(noSession.reason.includes("Run one Claude turn after reload"));
	});

	test("schedules keep-alive and selects the largest eligible Claude prefix", () => {
		const now = Date.parse("2026-08-02T10:00:00Z");
		const intervalMs = 45 * 60_000;
		const sessions = [{
			healthy: true, busy: false, prefixTokens: 120_000, lastUsedAt: now - intervalMs,
		}, {
			healthy: true, busy: false, prefixTokens: 280_000, lastUsedAt: now - intervalMs,
		}];
		const ready = resolveClaudeCacheKeepAliveDecision({
			enabled: true, now, intervalMs, usagePercent: 42, usageSnapshotAgeMs: 1_000, sessions,
		});
		assert.strictEqual(ready.state, "ready");
		assert.strictEqual(ready.candidateIndex, 1);
		assert.strictEqual(ready.eligibleSessionCount, 2);

		const waiting = resolveClaudeCacheKeepAliveDecision({
			enabled: true,
			now,
			intervalMs,
			usagePercent: 42,
			usageSnapshotAgeMs: 1_000,
			sessions: [{ ...sessions[1], lastUsedAt: now - 60_000 }],
		});
		assert.strictEqual(waiting.state, "waiting");
		assert.ok((waiting.nextAttemptAt ?? 0) > now);

		const throttled = resolveClaudeCacheKeepAliveDecision({
			enabled: true,
			now,
			intervalMs,
			usagePercent: 42,
			usageSnapshotAgeMs: 1_000,
			sessions: [{ ...sessions[1], lastAttemptAt: now - 60_000 }],
		});
		assert.strictEqual(throttled.state, "waiting");
	});

	test("keep-alive stops after the idle limit and a stale usage snapshot only matters once it is due", () => {
		const now = Date.parse("2026-08-02T10:00:00Z");
		const intervalMs = 45 * 60_000, maxIdleMs = 2 * 60 * 60_000;
		const session = { healthy: true, busy: false, prefixTokens: 280_000, lastUsedAt: now - 10 * 60_000 };
		// Idle for 10 minutes with a 30-minute-old usage snapshot: waiting, not paused.
		const notDue = resolveClaudeCacheKeepAliveDecision({
			enabled: true, now, intervalMs, maxIdleMs, usagePercent: 20, usageSnapshotAgeMs: 30 * 60_000, sessions: [session],
		});
		assert.strictEqual(notDue.state, "waiting");
		// Due with the same stale snapshot: paused, but the candidate is named so the provider can refresh usage from it.
		const dueStale = resolveClaudeCacheKeepAliveDecision({
			enabled: true, now, intervalMs, maxIdleMs, usagePercent: 20, usageSnapshotAgeMs: 30 * 60_000,
			sessions: [{ ...session, lastUsedAt: now - 40 * 60_000 }],
		});
		assert.strictEqual(dueStale.state, "paused_usage_stale");
		assert.strictEqual(dueStale.candidateIndex, 0);
		// Keep-alives do not move lastUsedAt, so the idle limit ends them.
		const kept = { ...session, lastUsedAt: now - 100 * 60_000, lastKeepAliveAt: now - 46 * 60_000 };
		assert.strictEqual(resolveClaudeCacheKeepAliveDecision({
			enabled: true, now, intervalMs, maxIdleMs, usagePercent: 20, usageSnapshotAgeMs: 1_000, sessions: [kept],
		}).state, "ready");
		const expired = resolveClaudeCacheKeepAliveDecision({
			enabled: true, now, intervalMs, maxIdleMs, usagePercent: 20, usageSnapshotAgeMs: 1_000,
			sessions: [{ ...kept, lastUsedAt: now - maxIdleMs - 60_000 }],
		});
		assert.strictEqual(expired.state, "idle_limit");
		assert.strictEqual(expired.candidateIndex, undefined);
	});

	test("clamps the keep-alive interval inside the cache TTL and bounds the idle limit", () => {
		const read = (values: Record<string, unknown>) => resolveClaudeKeepAliveSettings({
			get: <T>(key: string, fallback: T) => (key in values ? values[key] : fallback) as T,
		});
		assert.deepStrictEqual(read({}), { enabled: true, intervalMs: 45 * 60_000, maxIdleMs: 2 * 60 * 60_000 });
		assert.strictEqual(read({ claudeCacheKeepAliveMs: 3_600_000 }).intervalMs, 55 * 60_000);
		assert.strictEqual(read({ claudeCacheKeepAliveEnabled: false }).enabled, false);
		assert.strictEqual(read({ claudeCacheKeepAliveMaxIdleMs: 60_000 }).maxIdleMs, 45 * 60_000, "never shorter than one interval");
		assert.strictEqual(read({ claudeCacheKeepAliveMaxIdleMs: 1e12 }).maxIdleMs, 24 * 60 * 60_000);
	});

	test("uses conservative Claude safety defaults and clamps invalid values", () => {
		assert.deepStrictEqual(resolveClaudeSafetySettings({}), {
			maxAgentTurns: 0,
			maxCumulativeInputTokens: 10_000_000,
			resumeFallbackPolicy: "safe",
			resumeFallbackMaxInputTokens: 256_000,
			resumeFallbackMaxUsagePercent: 95,
		});
		assert.deepStrictEqual(resolveClaudeSafetySettings({
			maxAgentTurns: 0,
			maxCumulativeInputTokens: 1,
			resumeFallbackPolicy: "invalid",
			resumeFallbackMaxInputTokens: -1,
			resumeFallbackMaxUsagePercent: 101,
		}), {
			maxAgentTurns: 0,
			maxCumulativeInputTokens: 100_000,
			resumeFallbackPolicy: "safe",
			resumeFallbackMaxInputTokens: 0,
			resumeFallbackMaxUsagePercent: 100,
		});
	});

	test("blocks unsafe Claude cold replay and allows only fresh low-cost fallback", () => {
		assert.strictEqual(resolveClaudeResumeFallbackDecision({
			policy: "safe", estimatedInputTokens: 71_666, maxInputTokens: 64_000,
			usagePercent: 20, usageSnapshotAgeMs: 1_000, maxUsagePercent: 80,
		}).reason, "input_limit");
		assert.strictEqual(resolveClaudeResumeFallbackDecision({
			policy: "safe", estimatedInputTokens: 32_000, maxInputTokens: 64_000,
			maxUsagePercent: 80,
		}).reason, "usage_unknown");
		assert.strictEqual(resolveClaudeResumeFallbackDecision({
			policy: "safe", estimatedInputTokens: 32_000, maxInputTokens: 64_000,
			usagePercent: 20, usageSnapshotAgeMs: 700_000, maxUsagePercent: 80,
		}).reason, "usage_stale");
		assert.strictEqual(resolveClaudeResumeFallbackDecision({
			policy: "safe", estimatedInputTokens: 32_000, maxInputTokens: 64_000,
			usagePercent: 80, usageSnapshotAgeMs: 1_000, maxUsagePercent: 80,
		}).reason, "usage_limit");
		// The default guard lets a chat keep going on its remaining quota and stops replay at 95%.
		assert.strictEqual(resolveClaudeResumeFallbackDecision({
			policy: "safe", estimatedInputTokens: 32_000, maxInputTokens: 64_000,
			usagePercent: 94, usageSnapshotAgeMs: 1_000, maxUsagePercent: 95,
		}).allowed, true);
		assert.strictEqual(resolveClaudeResumeFallbackDecision({
			policy: "safe", estimatedInputTokens: 32_000, maxInputTokens: 64_000,
			usagePercent: 95, usageSnapshotAgeMs: 1_000, maxUsagePercent: 95,
		}).reason, "usage_limit");
		assert.deepStrictEqual(resolveClaudeResumeFallbackDecision({
			policy: "safe", estimatedInputTokens: 32_000, maxInputTokens: 64_000,
			usagePercent: 50, usageSnapshotAgeMs: 1_000, maxUsagePercent: 80,
		}).allowed, true);
		assert.strictEqual(resolveClaudeResumeFallbackDecision({
			policy: "never", estimatedInputTokens: 1, maxInputTokens: 64_000,
			usagePercent: 1, usageSnapshotAgeMs: 1, maxUsagePercent: 80,
		}).reason, "policy_never");
		assert.deepStrictEqual(resolveClaudeResumeFallbackDecision({
			policy: "always", estimatedInputTokens: 500_000, maxInputTokens: 64_000,
			maxUsagePercent: 80,
		}).allowed, true);
		assert.deepStrictEqual(resolveClaudeResumeFallbackDecision({
			policy: "safe", estimatedInputTokens: 250_000, maxInputTokens: 256_000,
			usagePercent: 0, usageSnapshotAgeMs: 1_000, maxUsagePercent: 80,
		}).allowed, true);

		// Bounded latest-message recovery is one user message: without a fresh
		// usage snapshot (Claude API can return rate_limits:null) it must not
		// be blocked — the cold-replay guard already limits its size.
		assert.deepStrictEqual(resolveClaudeResumeFallbackDecision({
			policy: "safe", estimatedInputTokens: 36_000, maxInputTokens: 256_000,
			maxUsagePercent: 80, bounded: true,
		}).allowed, true);
		// ...but a known exhausted limit still blocks it.
		assert.strictEqual(resolveClaudeResumeFallbackDecision({
			policy: "safe", estimatedInputTokens: 36_000, maxInputTokens: 256_000,
			usagePercent: 99, usageSnapshotAgeMs: 1_000, maxUsagePercent: 80, bounded: true,
		}).reason, "usage_limit");
	});

	test("classifies the original durable resume failure for live diagnostics", () => {
		assert.deepStrictEqual(
			classifyClaudeResumeFailure(new Error("Claude Agent SDK stream closed unexpectedly")),
			{
				reason: "stream_closed",
				stage: "sdk_resume",
				detail: "Claude Agent SDK stream closed unexpectedly",
			}
		);
		assert.strictEqual(
			classifyClaudeResumeFailure(new Error("Invalid resumeSessionAt message UUID")).reason,
			"invalid_resume_boundary"
		);
		assert.strictEqual(
			classifyClaudeResumeFailure(new Error("Claude API error: rate_limit (429)")).reason,
			"rate_limit"
		);
		assert.strictEqual(
			classifyClaudeResumeFailure(new Error("Claude produced no activity for 90 seconds")).reason,
			"timeout"
		);
	});

	test("extracts a brand-new user message from a tool continuation", () => {
	const toolResult = new vscode.LanguageModelToolResultPart(
		"call-1",
		[{ content: [new vscode.LanguageModelTextPart("tool output")] }]
	);
	const toolMessage = {
		role: vscode.LanguageModelChatMessageRole.User,
		name: "tool-result",
		content: [toolResult],
	};
	const freshMessage = {
		role: vscode.LanguageModelChatMessageRole.User,
		name: "user",
		content: [new vscode.LanguageModelTextPart("Stop and switch to the tower 3D task")],
	};
	assert.strictEqual(
		extractFollowUpUserText([toolMessage, freshMessage]),
		"Stop and switch to the tower 3D task"
	);
	// Pure tool continuation: no follow-up text.
	assert.strictEqual(extractFollowUpUserText([toolMessage]), undefined);
	// Older user text must not be mistaken for a follow-up.
	const oldUser = {
		role: vscode.LanguageModelChatMessageRole.User,
		name: "user",
		content: [new vscode.LanguageModelTextPart("old task")],
	};
	assert.strictEqual(extractFollowUpUserText([oldUser, toolMessage]), undefined);
});

test("advances Claude resume checkpoints only after a logical turn completes", () => {
		const tracker = new ClaudeAssistantCheckpointTracker();
		tracker.recordFragment("thinking-fragment");
		tracker.recordFragment("tool-use-fragment");
		assert.strictEqual(tracker.stableFragmentId, undefined);

		assert.strictEqual(tracker.completeLogicalTurn(), "tool-use-fragment");
		tracker.recordFragment("next-turn-thinking");
		assert.strictEqual(tracker.stableFragmentId, "tool-use-fragment");
	});

	test("rejects an incomplete tool-use fragment as a Claude resume boundary", () => {
		assert.strictEqual(classifyClaudeResumeBoundary({
			type: "assistant",
			message: {
				role: "assistant",
				stop_reason: "tool_use",
				content: [{ type: "thinking", thinking: "" }],
			},
		}), "boundary_incomplete");
		assert.strictEqual(classifyClaudeResumeBoundary({
			type: "assistant",
			message: {
				role: "assistant",
				stop_reason: "end_turn",
				content: [{ type: "text", text: "done" }],
			},
		}), "ok");
	});

	test("uses a conservative Claude recovery estimate", () => {
		assert.strictEqual(estimateClaudeRecoveryTokens(4_000, 12_000), 48_000);
		assert.strictEqual(estimateClaudeRecoveryTokens(0, 0), 16_000);
	});

	test("allows only tools hosted by the native VS Code MCP server", () => {
		assert.strictEqual(isClaudeVsCodeToolName("mcp__vscode__read_file"), true);
		assert.strictEqual(isClaudeVsCodeToolName("Read"), false);
		assert.strictEqual(isClaudeVsCodeToolName("Bash"), false);
		assert.strictEqual(isClaudeVsCodeToolName("mcp__other__write_file"), false);
	});

	test("Claude SDK definitions mark safe tools and accept both read_file forms", async () => {
		const sdk = await import("@anthropic-ai/claude-agent-sdk");
		const source = createChatToolSource({ enabledTools: () => createCoreTools({ diagnostics: false }), groups: () => [], setEnabled: async () => undefined });
		const read = source.tools.find(tool => tool.name === "read_file")!;
		const write = source.tools.find(tool => tool.name === "create_file")!;
		const handler = async () => ({ content: [] });
		const marked = createClaudeMcpTool(sdk, read, "read_file", handler);
		const held = createClaudeMcpTool(sdk, write, "create_file", handler);
		assert.deepStrictEqual(marked.annotations, { readOnlyHint: true });
		assert.strictEqual(held.annotations, undefined);
		// Without it Claude Code swaps a result over 50,000 characters for a file the model cannot read.
		for (const definition of [marked, held]) {
			assert.ok(Number(definition._meta?.["anthropic/maxResultSizeChars"]) > WHOLE_RESULT_MAX_CHARS);
		}
		assert.strictEqual(marked._meta?.["anthropic/alwaysLoad"], true, "the SDK's own marks stay");
		const shape = z.object(marked.inputSchema);
		assert.strictEqual(shape.safeParse({ filePath: "a.ts", startLine: 3 }).success, true);
		assert.strictEqual(shape.safeParse({ files: [{ filePath: "a.ts", startLine: 2 }, { filePath: "b.ts" }] }).success, true);
		assert.strictEqual(shape.safeParse({ files: [{ startLine: 2 }] }).success, false);
	});

	test("concurrent Claude calls keep separate rows, approvals and results", async () => {
		const session = new ClaudeAgentSession({ model: "test", cwd: ".", executable: "claude", extensionVersion: "test", tools: [], callbacks: { onUsage: () => undefined, onRateLimit: () => undefined } });
		const internals = session as unknown as {
			delegateTool(name: string, input: Record<string, unknown>): Promise<{ content: unknown[] }>;
			logicalTurn: unknown;
			activeTurn: unknown;
			ensureStarted(): Promise<void>;
			attachTurn(): Promise<void>;
			touchActiveTurn(): void;
			scheduleToolTurnCompletion(): void;
		};
		const reported: vscode.LanguageModelToolCallPart[] = [];
		const steps = new Map<string, { status: string }>();
		internals.logicalTurn = { terminal: false, steps };
		internals.activeTurn = { progress: { report: (part: vscode.LanguageModelToolCallPart) => reported.push(part) } };
		internals.touchActiveTurn = () => undefined;
		internals.scheduleToolTurnCompletion = () => undefined;
		const a = internals.delegateTool("read_file", { filePath: "a" });
		const b = internals.delegateTool("run_in_terminal", { command: "held" });
		const [first, second] = reported;
		assert.notStrictEqual(first.callId, second.callId);
		assert.deepStrictEqual([first.input, second.input], [{ filePath: "a" }, { command: "held" }]);
		assert.strictEqual(steps.get(`tool-${first.callId}`)?.status, "running");
		assert.strictEqual(steps.get(`tool-${second.callId}`)?.status, "running");
		internals.ensureStarted = async () => undefined;
		internals.attachTurn = async () => undefined;
		const source = new vscode.CancellationTokenSource();
		await session.resumeToolResults([
			new vscode.LanguageModelToolResultPart(second.callId, [new vscode.LanguageModelTextPart("approval denied")]),
			new vscode.LanguageModelToolResultPart(first.callId, [new vscode.LanguageModelTextPart("first result")]),
		], { report: () => undefined }, source.token);
		assert.deepStrictEqual((await a).content, [{ type: "text", text: "first result" }]);
		assert.deepStrictEqual((await b).content, [{ type: "text", text: "approval denied" }]);
		assert.strictEqual(steps.get(`tool-${first.callId}`)?.status, "completed");
		assert.strictEqual(steps.get(`tool-${second.callId}`)?.status, "completed");
		assert.strictEqual(session.pendingCallIds.size, 0);
		internals.logicalTurn = undefined;
		internals.activeTurn = undefined;
		session.dispose(); source.dispose();
	});

	test("keeps the Claude activity watchdog tolerant of slow xhigh turns and long tools", () => {
	// The observed live failure: an Opus xhigh chain resumed warm, called four
	// tools (4.2 min of tool execution), and still died with "no activity for
	// 90 seconds" between model segments. The watchdog must outlast both a
	// slow first token (measured up to ~110s) and in-flight VS Code tools.
	assert.ok(
		CLAUDE_ACTIVE_TURN_TIMEOUT_MS >= 300_000,
		"watchdog must tolerate multi-minute xhigh reasoning and tool execution"
	);
});

test("marks the session stream as closed after an interrupt", async () => {
		const session = new ClaudeAgentSession({
			model: "claude-opus-5[1m]",
			cwd: ".",
			executable: "claude",
			extensionVersion: "test",
			tools: [],
			callbacks: {
				onUsage: () => undefined,
				onRateLimit: () => undefined,
			},
		});
		assert.strictEqual(session.isStreamHealthy, true);
		assert.strictEqual(session.hasActiveTurn, false);
		await session.interrupt();
		// Per the Agent SDK the query stream ends after an interrupt, so the
		// session must never be warm-reused afterwards (follow-up bug).
		assert.strictEqual(session.isStreamHealthy, false);
		session.dispose();
		assert.strictEqual(session.isStreamHealthy, false);
	});

	test("builds a minimal keep-alive message that forbids tool use", () => {
		const message = createClaudeKeepAliveMessage();
		const content = message.message.content as Array<{ type: string; text?: string }>;
		assert.ok(Array.isArray(content));
		const text = content
			.filter(part => part.type === "text")
			.map(part => part.text ?? "")
			.join(" ");
		assert.ok(/keep-alive/i.test(text));
		assert.ok(/exactly: ok/.test(text));
	});

	test("parses exact Claude cache read, creation, and thinking usage", () => {
		const segment = parseClaudeAssistantUsage({
			id: "message-1",
			usage: {
				input_tokens: 312,
				cache_read_input_tokens: 4096,
				cache_creation_input_tokens: 512,
				output_tokens: 120,
				output_tokens_details: { thinking_tokens: 80 },
			},
		}, "fallback", 2, "2026-07-29T08:00:00.000Z");

		assert.deepStrictEqual(segment, {
			id: "message-1",
			index: 2,
			recordedAt: "2026-07-29T08:00:00.000Z",
			freshInputTokens: 312,
			cacheReadInputTokens: 4096,
			cacheCreationInputTokens: 512,
			inputTokens: 4920,
			outputTokens: 120,
			thinkingTokens: 80,
			totalTokens: 5040,
			cacheHitPercent: 83.3,
		});
	});

	test("emits Claude usage in the native Copilot context contract", () => {
		assert.deepStrictEqual(createClaudeNativeUsage({
			inputTokens: 312,
			cacheReadInputTokens: 4096,
			cacheCreationInputTokens: 512,
			outputTokens: 120,
			durationMs: 1000,
			numTurns: 1,
		}), {
			prompt_tokens: 4920,
			completion_tokens: 120,
			total_tokens: 5040,
			prompt_tokens_details: { cached_tokens: 4096 },
		});
	});

	test("uses the final Claude model segment for native context occupancy", () => {
		assert.deepStrictEqual(createClaudeNativeContextUsage({
			inputTokens: 10_000,
			cacheReadInputTokens: 15_000,
			cacheCreationInputTokens: 2_000,
			outputTokens: 500,
			durationMs: 2_000,
			numTurns: 2,
		}, [
			{
				id: "segment-1",
				index: 1,
				recordedAt: "2026-07-29T08:00:00.000Z",
				freshInputTokens: 10_000,
				cacheReadInputTokens: 7_000,
				cacheCreationInputTokens: 1_700,
				inputTokens: 18_700,
				outputTokens: 400,
				thinkingTokens: 200,
				totalTokens: 19_100,
			},
			{
				id: "segment-2",
				index: 2,
				recordedAt: "2026-07-29T08:00:01.000Z",
				freshInputTokens: 200,
				cacheReadInputTokens: 8_000,
				cacheCreationInputTokens: 300,
				inputTokens: 8_500,
				outputTokens: 100,
				thinkingTokens: 50,
				totalTokens: 8_600,
			},
		]), {
			prompt_tokens: 8_500,
			completion_tokens: 100,
			total_tokens: 8_600,
			prompt_tokens_details: { cached_tokens: 8_000 },
		});
	});

	test("emits native Claude usage on every completed response boundary", () => {
		const parts: vscode.LanguageModelResponsePart[] = [
			new vscode.LanguageModelToolCallPart("call-1", "read_file", { path: "README.md" }),
		];
		let resolved = false;
		const session = new ClaudeAgentSession({
			model: "claude-opus-5",
			cwd: process.cwd(),
			executable: "claude",
			extensionVersion: "1.9.1",
			tools: [],
			callbacks: {
				onUsage: () => undefined,
				onRateLimit: () => undefined,
			},
		});
		const timeout = { cancel: (): void => undefined };
		const internals = session as unknown as {
			logicalTurn: unknown;
			activeTurn: unknown;
			completeActiveTurn(): void;
		};
		internals.logicalTurn = {
			requestId: "request-1",
			startedAt: Date.now() - 100,
			context: {
				sessionMode: "warm",
				inputMode: "user-turn",
				messageCount: 2,
				toolCount: 1,
				toolSchemaTokens: 10,
			},
			outputChars: 0,
			thinkingChars: 0,
			usageSegments: new Map([[
				"segment-1",
				{
					id: "segment-1",
					index: 1,
					recordedAt: "2026-07-29T16:38:39.649Z",
					freshInputTokens: 2,
					cacheReadInputTokens: 65_987,
					cacheCreationInputTokens: 5_804,
					inputTokens: 71_793,
					outputTokens: 4,
					thinkingTokens: 0,
					totalTokens: 71_797,
					cacheHitPercent: 91.9,
				},
			]]),
			steps: new Map(),
			terminal: false,
		};
		internals.activeTurn = {
			progress: { report: (part: vscode.LanguageModelResponsePart) => parts.push(part) },
			resolve: () => { resolved = true; },
			reject: () => undefined,
			cancellation: new vscode.Disposable(() => undefined),
			timeout,
			settled: false,
			partialTextSeen: false,
			partialThinkingSeen: false,
			reportedTextChars: 0,
		};

		internals.completeActiveTurn();

		assert.strictEqual(resolved, true);
		assert.ok(parts[0] instanceof vscode.LanguageModelToolCallPart);
		assert.ok(parts[1] instanceof vscode.LanguageModelDataPart);
		const usagePart = parts[1] as vscode.LanguageModelDataPart;
		assert.strictEqual(usagePart.mimeType, "usage");
		assert.deepStrictEqual(JSON.parse(new TextDecoder().decode(usagePart.data)), {
			prompt_tokens: 71_793,
			completion_tokens: 4,
			total_tokens: 71_797,
			prompt_tokens_details: { cached_tokens: 65_987 },
		});
		session.dispose();
	});

	test("reports Claude stream usage once per model segment at tool boundaries", () => {
		const session = new ClaudeAgentSession({
			model: "claude-opus-5",
			cwd: process.cwd(),
			executable: "claude",
			extensionVersion: "test",
			tools: [],
			callbacks: {
				onUsage: () => undefined,
				onRateLimit: () => undefined,
			},
		});
		const internals = session as unknown as {
			logicalTurn: { usageSegments: Map<string, { outputTokens: number; index: number }> } & Record<string, unknown>;
			activeTurn: unknown;
			completeActiveTurn(): void;
			recordModelEvent(event?: unknown): void;
		};
		internals.logicalTurn = {
			requestId: "request-usage",
			startedAt: Date.now() - 100,
			context: { sessionMode: "warm", inputMode: "user-turn", messageCount: 2, toolCount: 1, toolSchemaTokens: 10 },
			outputChars: 0,
			thinkingChars: 0,
			usageSegments: new Map(),
			steps: new Map(),
			terminal: false,
		};
		const timeouts: Array<{ cancel(): void }> = [];
		const boundary = (): unknown[] => {
			const parts: vscode.LanguageModelResponsePart[] = [];
			const timeout = { cancel: (): void => undefined };
			timeouts.push(timeout);
			internals.activeTurn = {
				progress: { report: (part: vscode.LanguageModelResponsePart) => parts.push(part) },
				resolve: () => undefined,
				reject: () => undefined,
				cancellation: new vscode.Disposable(() => undefined),
				timeout,
				settled: false,
				partialTextSeen: false,
				partialThinkingSeen: false,
				reportedTextChars: 0,
			};
			internals.completeActiveTurn();
			return parts
				.filter((part): part is vscode.LanguageModelDataPart => part instanceof vscode.LanguageModelDataPart && part.mimeType === "usage")
				.map(part => JSON.parse(new TextDecoder().decode(part.data)));
		};
		try {
			// The tool call of this step is dispatched before the full assistant message arrives.
			internals.recordModelEvent({
				type: "message_start",
				message: { id: "msg-1", usage: { input_tokens: 5, cache_read_input_tokens: 900, cache_creation_input_tokens: 10, output_tokens: 1 } },
			});
			assert.deepStrictEqual(boundary(), [{
				prompt_tokens: 915,
				completion_tokens: 1,
				total_tokens: 916,
				prompt_tokens_details: { cached_tokens: 900 },
			}]);

			// A queued call of the same step ends another round: nothing new to count.
			internals.recordModelEvent({ type: "message_delta", usage: { output_tokens: 42 } });
			assert.strictEqual(internals.logicalTurn.usageSegments.get("msg-1")?.outputTokens, 42);
			assert.deepStrictEqual(boundary(), []);

			internals.recordModelEvent({
				type: "message_start",
				message: { id: "msg-2", usage: { input_tokens: 3, cache_read_input_tokens: 950, cache_creation_input_tokens: 0, output_tokens: 2 } },
			});
			assert.strictEqual(internals.logicalTurn.usageSegments.get("msg-2")?.index, 2);
			assert.deepStrictEqual(boundary(), [{
				prompt_tokens: 953,
				completion_tokens: 2,
				total_tokens: 955,
				prompt_tokens_details: { cached_tokens: 950 },
			}]);
			// The terminal boundary after the last step repeats nothing.
			assert.deepStrictEqual(boundary(), []);
		} finally {
			for (const timeout of timeouts) {
				timeout.cancel();
			}
			session.dispose();
		}
	});

	test("merges Claude message_delta usage over a recorded segment", () => {
		assert.deepStrictEqual(mergeClaudeStreamUsage({
			id: "msg-1",
			index: 1,
			recordedAt: "2026-11-20T08:00:00.000Z",
			freshInputTokens: 5,
			cacheReadInputTokens: 900,
			cacheCreationInputTokens: 10,
			inputTokens: 915,
			outputTokens: 1,
			thinkingTokens: 0,
			totalTokens: 916,
		}, { output_tokens: 42 }), {
			input_tokens: 5,
			cache_read_input_tokens: 900,
			cache_creation_input_tokens: 10,
			output_tokens: 42,
			output_tokens_details: { thinking_tokens: 0 },
		});
	});

	test("canonicalizes Claude tool and schema order across Copilot reloads", () => {
		const left = canonicalizeClaudeTools([
			{ name: "zeta", description: "Z", inputSchema: { type: "object", properties: { b: { type: "string" }, a: { type: "number" } } } },
			{ name: "alpha", description: "A", inputSchema: { required: ["value"], properties: { value: { type: "string" } }, type: "object" } },
		]);
		const right = canonicalizeClaudeTools([
			{ name: "alpha", description: "A", inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } },
			{ name: "zeta", description: "Z", inputSchema: { properties: { a: { type: "number" }, b: { type: "string" } }, type: "object" } },
		]);
		assert.deepStrictEqual(left, right);
		assert.deepStrictEqual(left.map(tool => tool.name), ["alpha", "zeta"]);
	});

	test("restores an advanced Claude conversation across runtime drift", () => {
		const entry = {
			conversationId: "conversation-1",
			sdkSessionId: "11111111-1111-4111-8111-111111111111",
			modelId: "claude-opus-5",
			runtimeKey: "runtime-a",
			copilotTurnIndex: 10,
			userSignatures: ["user-a"],
			lastUsedAt: AVAILABILITY_NOW - 60_000,
		};
		assert.strictEqual(findPersistedClaudeConversation([entry], {
			conversationId: "conversation-1",
			modelId: "claude-opus-5",
			runtimeKey: "runtime-a",
			copilotTurnIndex: 11,
			userSignatures: ["user-a", "user-b"],
			now: AVAILABILITY_NOW,
		})?.sdkSessionId, entry.sdkSessionId);
		assert.strictEqual(findPersistedClaudeConversation([entry], {
			conversationId: "conversation-1",
			modelId: "claude-opus-5",
			runtimeKey: "runtime-b",
			copilotTurnIndex: 11,
			userSignatures: ["user-a", "user-b"],
			now: AVAILABILITY_NOW,
		})?.sdkSessionId, entry.sdkSessionId);
		assert.strictEqual(findPersistedClaudeConversation([entry], {
			conversationId: "conversation-1",
			modelId: "claude-opus-5",
			runtimeKey: "runtime-a",
			copilotTurnIndex: 10,
			userSignatures: ["user-a", "user-b"],
			now: AVAILABILITY_NOW,
		})?.sdkSessionId, entry.sdkSessionId);
		assert.strictEqual(findPersistedClaudeConversation([{ ...entry, lastUsedAt: AVAILABILITY_NOW - 8 * 24 * 60 * 60_000 }], {
			conversationId: "conversation-1",
			modelId: "claude-opus-5",
			runtimeKey: "runtime-a",
			copilotTurnIndex: 11,
			userSignatures: ["user-a", "user-b"],
			now: AVAILABILITY_NOW,
		}), undefined);
		assert.strictEqual(findPersistedClaudeConversation([{
			...entry,
			quarantinedAt: AVAILABILITY_NOW - 1_000,
			quarantineReason: "timeout:no activity",
		}], {
			conversationId: "conversation-1",
			modelId: "claude-opus-5",
			runtimeKey: "runtime-a",
			copilotTurnIndex: 11,
			userSignatures: ["user-a", "user-b"],
			now: AVAILABILITY_NOW,
		}), undefined);
		assert.strictEqual(findPersistedClaudeConversation([{ ...entry, copilotTurnIndex: undefined }], {
			conversationId: "conversation-1",
			modelId: "claude-opus-5",
			runtimeKey: "runtime-b",
			userSignatures: ["rewritten-a", "user-b"],
			now: AVAILABILITY_NOW,
		})?.sdkSessionId, entry.sdkSessionId);
		assert.strictEqual(findPersistedClaudeConversation([{
			...entry,
			copilotTurnIndex: undefined,
			userSignatures: ["old-a", "old-b", "old-c"],
		}], {
			conversationId: "conversation-1",
			modelId: "claude-opus-5",
			runtimeKey: "runtime-b",
			copilotTurnIndex: 20,
			userSignatures: ["rewritten-a"],
			now: AVAILABILITY_NOW,
		})?.sdkSessionId, entry.sdkSessionId);
		// A mid-turn notification or retry resends the same copilotTurnIndex
		// with a truncated/rewritten transcript (fewer signatures). It must
		// still restore the persisted session instead of cold-replaying the
		// whole chat — the exact conversationId pins the record to this chat.
		assert.strictEqual(findPersistedClaudeConversation([{
			...entry,
			copilotTurnIndex: 29,
			userSignatures: ["sig-1", "sig-2", "sig-3", "sig-4"],
		}], {
			conversationId: "conversation-1",
			modelId: "claude-opus-5",
			runtimeKey: "runtime-a",
			copilotTurnIndex: 29,
			userSignatures: ["sig-1"],
			now: AVAILABILITY_NOW,
		})?.sdkSessionId, entry.sdkSessionId);
		assert.strictEqual(findPersistedClaudeConversation([{ ...entry, copilotTurnIndex: 30 }], {
			conversationId: "conversation-1",
			modelId: "claude-opus-5",
			runtimeKey: "runtime-a",
			copilotTurnIndex: 29,
			userSignatures: ["user-a", "user-b"],
			now: AVAILABILITY_NOW,
		})?.sdkSessionId, entry.sdkSessionId);
		assert.strictEqual(findPersistedClaudeConversation([{
			...entry,
			copilotTurnIndex: undefined,
		}], {
			conversationId: "conversation-1",
			modelId: "claude-opus-5",
			runtimeKey: "runtime-b",
			copilotTurnIndex: 20,
			userSignatures: ["user-a"],
			now: AVAILABILITY_NOW,
		})?.sdkSessionId, entry.sdkSessionId);
	});

	test("round-trips provider model ids and advertises the fallback models", () => {
		assert.strictEqual(
			decodeClaudeModelId(encodeClaudeModelId("claude-opus-5")),
			"claude-opus-5"
		);
		assert.strictEqual(decodeClaudeModelId("other::claude-opus-5"), undefined);
		assert.strictEqual(CLAUDE_SUBSCRIPTION_MODELS, CLAUDE_FALLBACK_MODELS);
		assert.deepStrictEqual(
			CLAUDE_SUBSCRIPTION_MODELS.map(model => model.id),
			["claude-opus-5-6", "claude-sonnet-5-6"]
		);
		// The CLI spells the 1M variant per model id, so both must resolve.
		assert.strictEqual(resolveClaudeRuntimeModel("claude-opus-5-6"), "claude-opus-5-6[1m]");
	});

	test("estimates text, native tool calls, and native tool results", () => {
		const textTokens = estimateClaudeTokens("x".repeat(400));
		assert.strictEqual(textTokens, 100);

		const toolMessage = vscode.LanguageModelChatMessage.Assistant([
			new vscode.LanguageModelToolCallPart("call-1", "read_file", {
				filePath: "README.md",
				startLine: 1,
				endLine: 100,
			}),
		]);
		assert.ok(estimateClaudeTokens(toolMessage) > 10);

		const resultMessage = vscode.LanguageModelChatMessage.User([
			new vscode.LanguageModelToolResultPart("call-1", [
				new vscode.LanguageModelTextPart("result ".repeat(100)),
			]),
		]);
		assert.ok(estimateClaudeTokens(resultMessage) > 100);
	});

	test("bounds a multi-thousand-message cold start before joining the transcript", () => {
		const messages = Array.from({ length: 5_109 }, (_, index) =>
			index % 2 === 0
				? vscode.LanguageModelChatMessage.User(`user-${index}-${"u".repeat(512)}`)
				: vscode.LanguageModelChatMessage.Assistant(`assistant-${index}-${"a".repeat(512)}`)
		);
		const prepared = buildClaudeInitialConversationText(messages, 300_000);

		assert.strictEqual(prepared.truncated, true);
		assert.ok(prepared.includedMessages > 400, "the tail fills the character budget");
		assert.ok(prepared.includedMessages < messages.length);
		assert.ok(prepared.text.length <= 300_000);
		assert.ok(prepared.text.includes("older messages omitted to fit Claude context"));
		assert.ok(prepared.text.includes("user-5108-"));
		assert.ok(prepared.text.includes("user-0-"), "the first message stays");
	});

	test("a truncated cold start keeps the chat's conversation summary after the instructions", () => {
		const messages = [
			vscode.LanguageModelChatMessage.User("INSTRUCTIONS"),
			vscode.LanguageModelChatMessage.User("<conversation_summary>\nSUMMARY_OF_EARLIER_WORK\n</conversation_summary>"),
			...Array.from({ length: 400 }, (_, index) => index % 2 === 0
				? vscode.LanguageModelChatMessage.User(`<userRequest>request-${index}</userRequest> ${"u".repeat(1_000)}`)
				: vscode.LanguageModelChatMessage.Assistant(`answer-${index}-${"a".repeat(1_000)}`)),
			vscode.LanguageModelChatMessage.User("<userRequest>latest</userRequest>"),
		];
		const prepared = buildClaudeInitialConversationText(messages, 80_000);
		assert.strictEqual(prepared.truncated, true);
		assert.ok(prepared.text.length <= 80_000);
		const summary = prepared.text.indexOf("SUMMARY_OF_EARLIER_WORK");
		assert.ok(prepared.text.indexOf("INSTRUCTIONS") < summary && summary >= 0, "the summary follows the instructions");
		assert.ok(summary < prepared.text.indexOf("older messages omitted"), "the summary precedes the omission marker");
		assert.ok(!prepared.text.includes("answer-1-"), "old turns are dropped");
		assert.ok(prepared.text.trimEnd().endsWith("latest</userRequest>\"}]}]"));
	});

	test("a cold start after a provider switch keeps the recent user requests and only the current images", () => {
		const screenshot = new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), "image/png");
		const toolRound = (index: number) => [
			vscode.LanguageModelChatMessage.Assistant([new vscode.LanguageModelToolCallPart(`call-${index}`, "read_file", { index })]),
			vscode.LanguageModelChatMessage.User([new vscode.LanguageModelToolResultPart(`call-${index}`,
				[new vscode.LanguageModelTextPart(`tool output ${index} ${"x".repeat(4_000)}`)])]),
		];
		const messages = [
			vscode.LanguageModelChatMessage.User("<userRequest>start the project</userRequest>"),
			vscode.LanguageModelChatMessage.User([new vscode.LanguageModelTextPart("<userRequest>what is the book icon?</userRequest>"), screenshot]),
			...Array.from({ length: 40 }, (_, index) => toolRound(index)).flat(),
			vscode.LanguageModelChatMessage.User("<userRequest>fix the audio crash on exit</userRequest>"),
			...Array.from({ length: 60 }, (_, index) => toolRound(100 + index)).flat(),
			vscode.LanguageModelChatMessage.User("<userRequest>continue</userRequest>"),
		];
		const prepared = buildClaudeInitialConversationText(messages, 120_000);
		assert.strictEqual(prepared.truncated, true);
		assert.ok(prepared.text.length <= 120_000);
		assert.match(prepared.text, /Earlier user requests[^\]]*what is the book icon\?[^\]]*fix the audio crash on exit/);
		assert.ok(prepared.text.trimEnd().endsWith("continue</userRequest>\"}]}]"), "the latest request closes the transcript");

		const input = createInitialUserMessage(messages, 120_000) as unknown as { message: { content: { type: string }[] } };
		assert.deepStrictEqual(input.message.content.map(part => part.type), ["text"], "historical screenshots are not re-attached");
		const withImage = createInitialUserMessage([...messages.slice(0, -1),
			vscode.LanguageModelChatMessage.User([new vscode.LanguageModelTextPart("<userRequest>look</userRequest>"), screenshot])], 120_000) as unknown as { message: { content: { type: string }[] } };
		assert.deepStrictEqual(withImage.message.content.map(part => part.type), ["text", "image"]);
	});

	test("a session restarted between tool rounds gets the results the model has not read whole", () => {
		const body = (name: string, chars: number) => `${name}-HEAD ${"x".repeat(chars / 2)} ${name}-MIDDLE ${"x".repeat(chars / 2)} ${name}-TAIL`;
		const call = (callId: string, name: string) => vscode.LanguageModelChatMessage.Assistant([new vscode.LanguageModelToolCallPart(callId, name, {})]);
		const result = (callId: string, text: string) => vscode.LanguageModelChatMessage.User([new vscode.LanguageModelToolResultPart(callId, [new vscode.LanguageModelTextPart(text)])]);
		const messages = [
			vscode.LanguageModelChatMessage.User("<userRequest>review it</userRequest>"),
			call("old", "read_file"), result("old", body("old", 30_000)),
			call("new", "read_file"), call("agent", "subagent"), call("huge", "read_file"),
			result("new", body("new", 38_000)), result("agent", body("agent", 55_000)), result("huge", body("huge", 90_000)),
		];
		const input = createInitialUserMessage(messages, 4_000_000) as unknown as { message: { content: { text: string }[] } };
		const text = input.message.content[0].text;
		assert.ok(text.includes("old-HEAD") && text.includes("old-TAIL") && !text.includes("old-MIDDLE"), "a result the model already used is shortened");
		assert.ok(text.includes("new-MIDDLE"), "the newest results are whole");
		assert.ok(text.includes("agent-MIDDLE"), "a subagent's report keeps its higher limit");
		assert.ok(text.includes("huge-TAIL") && !text.includes("huge-MIDDLE"), "the limit of a running session still holds");

		const small = (createInitialUserMessage(messages, 120_000) as unknown as { message: { content: { text: string }[] } }).message.content[0].text;
		assert.ok(small.length <= 120_000 && !small.includes("conversation truncated"));
		for (const name of ["new", "agent", "huge"]) {
			assert.ok(small.includes(`${name}-HEAD`) && small.includes(`${name}-TAIL`), `with little room every new result keeps its start and end (${name})`);
		}
	});

	test("the cold-start transcript stays within the replay cap", () => {
		const safety = { resumeFallbackPolicy: "safe" as const, resumeFallbackMaxInputTokens: 256_000 };
		const chars = resolveClaudeColdReplayChars(1_644_000, safety, 36_000);
		assert.ok(chars < 1_644_000);
		assert.ok(estimateClaudeRecoveryTokens(Math.ceil(chars / 4), 36_000) <= 256_000);
		assert.strictEqual(resolveClaudeColdReplayChars(1_644_000, { ...safety, resumeFallbackPolicy: "always" }, 36_000), 1_644_000);
		assert.strictEqual(resolveClaudeColdReplayChars(1_644_000, { ...safety, resumeFallbackMaxInputTokens: 0 }, 36_000), 32_768);
	});

	test("keeps a small Claude cold-start transcript intact", () => {
		const messages = [
			vscode.LanguageModelChatMessage.User("first"),
			vscode.LanguageModelChatMessage.Assistant("second"),
			vscode.LanguageModelChatMessage.User("latest"),
		];
		const prepared = buildClaudeInitialConversationText(messages, 32_768);

		assert.strictEqual(prepared.truncated, false);
		assert.strictEqual(prepared.includedMessages, messages.length);
		assert.ok(prepared.text.includes("first"));
		assert.ok(prepared.text.includes("second"));
		assert.ok(prepared.text.includes("latest"));
	});

	test("a takeover keeps the newest turns inside the 250K switch budget", () => {
		const rounds = Array.from({ length: 80 }, (_, index) => [
			vscode.LanguageModelChatMessage.Assistant([new vscode.LanguageModelToolCallPart(`call-${index}`, "read_file", { index })]),
			vscode.LanguageModelChatMessage.User([new vscode.LanguageModelToolResultPart(`call-${index}`,
				[new vscode.LanguageModelTextPart(`output ${index} ${"x".repeat(20_000)}`)])]),
		]).flat();
		const messages = [
			vscode.LanguageModelChatMessage.User("<userRequest>FIRST_REQUEST</userRequest>"),
			...rounds,
			vscode.LanguageModelChatMessage.User("<userRequest>LATEST_REQUEST</userRequest>"),
		];
		const toolSchemaTokens = 31_000;
		const chars = resolveClaudeColdReplayChars(1_644_000,
			{ resumeFallbackPolicy: "safe", resumeFallbackMaxInputTokens: Math.min(500_000, 250_000) }, toolSchemaTokens);
		const prepared = buildClaudeInitialConversationText(messages, chars);
		assert.ok(estimateClaudeRecoveryTokens(Math.ceil(prepared.text.length / 4), toolSchemaTokens) <= 250_000,
			"the takeover request stays inside the 250K budget");
		assert.ok(prepared.text.length < 1_644_000, "the whole transcript is not replayed");
		assert.ok(prepared.text.includes("LATEST_REQUEST"));
		assert.ok(prepared.text.includes('"call-79"'), "the newest tool round is kept verbatim");
		assert.ok(!prepared.text.includes('"call-0"'), "the oldest rounds are not transferred");
	});

	test("skips orphan tool-result tails when building the latest user message", () => {
		// VS Code can deliver an already-executed tool result after the user
		// stopped the turn; the provider then restores the session and must
		// append the user's real task, not a JSON blob of the tool result.
		const messages = [
			vscode.LanguageModelChatMessage.User("old task"),
			vscode.LanguageModelChatMessage.Assistant("done"),
			vscode.LanguageModelChatMessage.User("new task: move the tower"),
			vscode.LanguageModelChatMessage.Assistant("ok"),
			vscode.LanguageModelChatMessage.User([
				new vscode.LanguageModelToolResultPart("call-1", [
					new vscode.LanguageModelTextPart("file content"),
				]),
			]),
		];
		const built = createLatestUserMessage(messages);
		const content = built.message.content as Array<{ type: string; text?: string }>;

		assert.strictEqual(content.length, 1);
		assert.strictEqual(content[0].type, "text");
		assert.ok(content[0].text?.includes("new task: move the tower"));
		assert.ok(!content[0].text?.includes("file content"));
	});

	test("prefers the latest focused user message over a trailing transcript-sized one", () => {
		// Regression for the 2026-08-15 Agents Window failure: the trailing user
		// message can be a whole-transcript blob (~45K tokens) with no question in
		// it. The recovery must pick the user's actual short follow-up instead.
		const messages = [
			vscode.LanguageModelChatMessage.User("old task"),
			vscode.LanguageModelChatMessage.Assistant("done"),
			vscode.LanguageModelChatMessage.User("fix the failing test please"),
			vscode.LanguageModelChatMessage.Assistant("ok"),
			vscode.LanguageModelChatMessage.User("TRANSCRIPT-FILLER".repeat(1_000)),
		];
		const built = createLatestUserMessage(messages);
		const content = built.message.content as Array<{ type: string; text?: string }>;

		assert.strictEqual(content.length, 1);
		assert.strictEqual(content[0].text, "fix the failing test please");
	});

	test("sends the new chat request even when Copilot's context makes it longer than the earlier one", () => {
		// Regression: Copilot adds ~16K characters of <customizationsUpdate> context to follow-up
		// requests, so the size limit skipped them and Claude received the first request every turn.
		const turn = (request: string, context = "") => vscode.LanguageModelChatMessage.User(
			`<context>${context}</context>\n<userRequest>\n${request}\n</userRequest>`);
		const customizations = `<customizationsUpdate>${"<skill>description</skill>".repeat(700)}</customizationsUpdate>`;
		const messages = [
			turn("FIRST_REQUEST"),
			vscode.LanguageModelChatMessage.Assistant("done"),
			turn("SECOND_REQUEST", customizations),
			vscode.LanguageModelChatMessage.Assistant("ok"),
			turn("THIRD_REQUEST", customizations),
		];
		assert.ok(customizations.length > CLAUDE_LATEST_USER_FOCUSED_MAX_CHARS);
		const content = createLatestUserMessage(messages).message.content as Array<{ type: string; text?: string }>;
		assert.strictEqual(content.length, 1);
		assert.ok(content[0].text?.includes("THIRD_REQUEST"));
		assert.ok(!content[0].text?.includes("FIRST_REQUEST"));
	});

	test("falls back to Continue when the tail has no real user content", () => {
		const built = createLatestUserMessage([
			vscode.LanguageModelChatMessage.User([
				new vscode.LanguageModelToolResultPart("call-1", [
					new vscode.LanguageModelTextPart("result"),
				]),
			]),
		]);
		const content = built.message.content as Array<{ type: string; text?: string }>;

		assert.strictEqual(content.length, 1);
		assert.strictEqual(content[0].type, "text");
		assert.strictEqual(content[0].text, "Continue.");
	});

	test("truncates an oversized latest user message to fit the token budget, keeping the tail", () => {
		// Regression for the 2026-08-15 production failure: the last user message
		// in an Agents Window transcript can carry the whole conversation
		// (~178K tokens), so the latest-only recovery was blocked instead of
		// sending a bounded tail.
		const tailMarker = "ANSWER-THIS-FRESH-QUESTION";
		const oversized = [
			{ type: "text", text: "history-filler".repeat(60_000) + tailMarker },
		];
		const before = estimateClaudeTokens(JSON.stringify(oversized));
		assert.ok(before > 64_000, `expected an oversized message, got ${before} tokens`);
		const result = truncateLatestUserContent(oversized, 64_000);
		const after = estimateClaudeTokens(JSON.stringify(result.content));
		assert.ok(after <= 64_000, `truncated content must fit the budget: ${after}`);
		assert.ok(result.truncatedChars > 0);
		const text = (result.content.find(part => part.type === "text") as { text: string }).text;
		assert.ok(text.endsWith(tailMarker), "the fresh tail of the message must be preserved");
		assert.ok(text.length < (oversized[0] as { text: string }).text.length, "the message must actually be shortened");
	});

	test("keeps an undersized latest user message unchanged", () => {
		const content = [{ type: "text", text: "small question" }];
		const result = truncateLatestUserContent(content, 64_000);
		assert.deepStrictEqual(result.content, content);
		assert.strictEqual(result.truncatedChars, 0);
	});

	test("builds separate 5h, weekly, and model-scoped usage limits", () => {
		const snapshot = {
			subscription_type: "max",
			rate_limits_available: true,
			rate_limits: {
				five_hour: { utilization: 42.4, resets_at: "2026-07-19T18:00:00Z" },
				seven_day: { utilization: 87, resets_at: "2026-07-25T09:47:00Z" },
				seven_day_opus: { utilization: 12, resets_at: "2026-07-25T09:47:00Z" },
				model_scoped: [
					{ display_name: "Fable", utilization: 100, resets_at: "2026-07-25T09:47:00Z" },
				],
			},
		} as unknown as UsageSnapshot;

		const limits = buildClaudeUsageLimits(snapshot);
		assert.deepStrictEqual(
			limits.map(limit => limit.label),
			["Session Limit (5h)", "Weekly Limit", "Weekly Opus Limit"]
		);
		assert.ok(limits[0].description.startsWith("42% used / resets "));
		assert.ok(limits[1].description.startsWith("87% used / resets "));
		assert.ok(limits[2].description.startsWith("12% used / resets "));
	});

	test("returns no usage limits when the plan does not expose them", () => {
		assert.deepStrictEqual(buildClaudeUsageLimits(undefined), []);
		const apiKeySnapshot = {
			subscription_type: null,
			rate_limits_available: false,
			rate_limits: null,
		} as unknown as UsageSnapshot;
		assert.deepStrictEqual(buildClaudeUsageLimits(apiKeySnapshot), []);
	});

	test("distinguishes probe snapshots without rate limits from real ones", () => {
		const real = {
			subscription_type: "pro",
			rate_limits_available: true,
			rate_limits: { five_hour: { utilization: 84, resets_at: "2026-08-26T10:40:00Z" } },
		} as unknown as UsageSnapshot;

		// A fresh probe session (no real API call yet) reports null limits —
		// it must not count as a valid snapshot.
		const probe = {
			subscription_type: "pro",
			rate_limits_available: true,
			rate_limits: null,
		} as unknown as UsageSnapshot;
		assert.strictEqual(hasClaudeRateLimits(probe), false);
		assert.strictEqual(hasClaudeRateLimits(real), true);
	});

	test("advertises native thinking effort choices for Claude models", () => {
		const opus = createClaudeReasoningConfigurationSchema("claude-opus-5", "max") as {
			properties: { reasoningEffort: { enum: string[]; default: string } };
		};
		assert.deepStrictEqual(opus.properties.reasoningEffort.enum, ["low", "medium", "high", "xhigh", "max"]);
		assert.strictEqual(opus.properties.reasoningEffort.default, "max");
		const sonnet = createClaudeReasoningConfigurationSchema("claude-sonnet-5-6", "high") as {
			properties: { reasoningEffort: { enum: string[]; default: string } };
		};
		assert.deepStrictEqual(sonnet.properties.reasoningEffort.enum, ["low", "medium", "high"]);
		const discovered = createClaudeReasoningConfigurationSchema("claude-sonnet-5-6", "high", ["max", "medium", "xhigh", "unknown"]) as {
			properties: { reasoningEffort: { enum: string[]; default: string } };
		};
		assert.deepStrictEqual(discovered.properties.reasoningEffort.enum, ["medium", "xhigh", "max"]);
		const unknownLevels = createClaudeReasoningConfigurationSchema("claude-sonnet-5-6", "high", ["unknown"]) as {
			properties: { reasoningEffort: { enum: string[]; default: string } };
		};
		assert.deepStrictEqual(unknownLevels.properties.reasoningEffort.enum, ["low", "medium", "high"]);
	});

	test("caps observed Claude context at the configured maximum", () => {
		assert.strictEqual(resolveClaudeContextLength(258_400, 1_000_000), 258_400);
		assert.strictEqual(resolveClaudeContextLength(524_288, 200_000), 200_000);
		assert.strictEqual(resolveClaudeContextLength(131_072), 258_400);
		assert.strictEqual(resolveClaudeContextLength(1_048_576), 967_000);
	});

	test("selects the real Claude 1M runtime and scales cold-start history", () => {
		assert.strictEqual(resolveClaudeRuntimeModel("claude-opus-5"), "claude-opus-5[1m]");
		assert.strictEqual(resolveClaudeRuntimeModel("claude-opus-5[1m]"), "claude-opus-5[1m]");
		assert.strictEqual(resolveClaudeInitialInputChars(4_000_000, 258_400), 777_600);
		assert.strictEqual(resolveClaudeInitialInputChars(4_000_000, 967_000), 3_558_560);
		assert.strictEqual(resolveClaudeInitialInputChars(300_000, 967_000), 300_000);
	});

	test("marks every Claude profile unavailable when the common 5-hour window is exhausted", () => {
		const snapshot = usageSnapshot({
			five_hour: { utilization: 100, resets_at: "2026-07-19T10:50:00Z" },
			seven_day: { utilization: 19, resets_at: "2026-07-21T23:00:00Z" },
		});
		for (const model of CLAUDE_SUBSCRIPTION_MODELS) {
			const availability = availabilityFor(model.id, snapshot);
			assert.strictEqual(availability.state, "unavailable", model.id);
			assert.ok(availability.reason.includes("5-hour limit 100%"));
			assert.strictEqual(availability.unavailableUntil, "2026-07-19T10:50:00.000Z");
		}
	});

	test("keeps allowed_warning advisory and blocks only a rejected runtime status", () => {
		const snapshot = usageSnapshot({
			five_hour: { utilization: 93, resets_at: "2026-07-19T10:50:00Z" },
			seven_day: { utilization: 19, resets_at: "2026-07-21T23:00:00Z" },
		});
		const resetsAt = Date.parse("2026-07-19T10:50:00Z") / 1000;
		const warning = buildClaudeModelAvailability(
			"claude-opus-5",
			snapshot,
			AVAILABILITY_NOW,
			{ status: "allowed_warning", resetsAt, utilization: 0.93 },
			AVAILABILITY_NOW,
			AVAILABILITY_NOW
		);
		assert.strictEqual(warning.state, "available");
		assert.ok(warning.reason.includes("5-hour 93%"));

		const rejected = buildClaudeModelAvailability(
			"claude-opus-5",
			snapshot,
			AVAILABILITY_NOW,
			{ status: "rejected", resetsAt, utilization: 1 },
			AVAILABILITY_NOW,
			AVAILABILITY_NOW
		);
		assert.strictEqual(rejected.state, "unavailable");
		assert.strictEqual(rejected.reason, "Claude runtime reports rejected");
		assert.strictEqual(rejected.unavailableUntil, "2026-07-19T10:50:00.000Z");
	});

	test("names the window that refused a request from Claude's own report", () => {
		const now = AVAILABILITY_NOW;
		// A rejected event of this turn wins: it says which window and when.
		const weeklyReset = Date.parse("2026-07-22T13:00:00Z") / 1000;
		assert.deepStrictEqual(
			claudeReportedLimit("claude-opus-5", { status: "rejected", resetsAt: weeklyReset, rateLimitType: "seven_day" }, now - 1_000, undefined, undefined, now),
			{ window: "weekly", resetAt: new Date(weeklyReset * 1000) }
		);
		assert.deepStrictEqual(
			claudeReportedLimit("claude-opus-5", { status: "rejected", rateLimitType: "five_hour" }, now - 1_000, undefined, undefined, now),
			{ window: "5-hour" }
		);
		// An old event or an allowed one says nothing about this request.
		assert.strictEqual(claudeReportedLimit("claude-opus-5", { status: "rejected", resetsAt: weeklyReset, rateLimitType: "seven_day" }, now - 10 * 60_000, undefined, undefined, now), undefined);
		assert.strictEqual(claudeReportedLimit("claude-opus-5", { status: "allowed_warning", resetsAt: weeklyReset }, now, undefined, undefined, now), undefined);

		// Otherwise a fresh usage report: of the used-up windows, the one that resets last.
		const both = usageSnapshot({
			five_hour: { utilization: 100, resets_at: "2026-07-19T10:50:00Z" },
			seven_day: { utilization: 100, resets_at: "2026-07-21T23:00:00Z" },
		});
		assert.deepStrictEqual(claudeReportedLimit("claude-opus-5", undefined, undefined, both, now - 60_000, now), { window: "weekly", resetAt: new Date("2026-07-21T23:00:00Z") });
		assert.strictEqual(claudeReportedLimit("claude-opus-5", undefined, undefined, both, now - 60 * 60_000, now), undefined, "a stale report is not used");
		// Another family's scoped window did not refuse an Opus request.
		const sonnetOnly = usageSnapshot({
			five_hour: { utilization: 100, resets_at: "2026-07-19T10:50:00Z" },
			seven_day: { utilization: 40, resets_at: "2026-07-21T23:00:00Z" },
			model_scoped: [{ display_name: "Sonnet 5", utilization: 100, resets_at: "2026-07-23T23:00:00Z" }],
		});
		assert.deepStrictEqual(claudeReportedLimit("claude-opus-5", undefined, undefined, sonnetOnly, now, now), { window: "5-hour", resetAt: new Date("2026-07-19T10:50:00Z") });
		const opusWeekly = usageSnapshot({
			five_hour: { utilization: 30, resets_at: "2026-07-19T10:50:00Z" },
			seven_day_opus: { utilization: 100, resets_at: "2026-07-22T23:00:00Z" },
		});
		assert.deepStrictEqual(claudeReportedLimit("claude-opus-5", undefined, undefined, opusWeekly, now, now), { window: "weekly", resetAt: new Date("2026-07-22T23:00:00Z") });
	});

	test("applies Opus-specific windows and ignores removed model families", () => {
		const base = {
			five_hour: { utilization: 20, resets_at: "2026-07-19T10:50:00Z" },
			seven_day: { utilization: 19, resets_at: "2026-07-21T23:00:00Z" },
		};
		const weeklyOpus = usageSnapshot({
			...base,
			seven_day_opus: { utilization: 100, resets_at: "2026-07-22T23:00:00Z" },
		});
		assert.strictEqual(availabilityFor("claude-opus-5", weeklyOpus).state, "unavailable");

		const scopedOpus = usageSnapshot({
			...base,
			model_scoped: [{ display_name: "Opus 5", utilization: 100, resets_at: "2026-07-22T23:00:00Z" }],
		});
		assert.strictEqual(availabilityFor("claude-opus-5", scopedOpus).state, "unavailable");

		const removedFamily = usageSnapshot({
			...base,
			model_scoped: [{ display_name: "Fable", utilization: 100, resets_at: "2026-07-22T23:00:00Z" }],
		});
		assert.strictEqual(availabilityFor("claude-opus-5", removedFamily).state, "available");
	});

	test("applies the weekly Sonnet window and names it for Sonnet models", () => {
		const weeklySonnet = usageSnapshot({
			five_hour: { utilization: 20, resets_at: "2026-07-19T10:50:00Z" },
			seven_day: { utilization: 19, resets_at: "2026-07-21T23:00:00Z" },
			seven_day_sonnet: { utilization: 100, resets_at: "2026-07-22T23:00:00Z" },
		});
		const availability = availabilityFor("claude-sonnet-5-6", weeklySonnet);
		assert.strictEqual(availability.state, "unavailable");
		assert.ok(availability.reason.includes("weekly Sonnet limit 100%"));
		assert.deepStrictEqual(
			claudeReportedLimit("claude-sonnet-5-6", undefined, undefined, weeklySonnet, AVAILABILITY_NOW, AVAILABILITY_NOW),
			{ window: "weekly", resetAt: new Date("2026-07-22T23:00:00Z") }
		);
		assert.strictEqual(availabilityFor("claude-fable-5", weeklySonnet).state, "available");
	});

	test("does not block on ambiguous scoped labels, stale snapshots, or an expired full window", () => {
		const ambiguous = usageSnapshot({
			five_hour: { utilization: 20, resets_at: "2026-07-19T10:50:00Z" },
			seven_day: { utilization: 19, resets_at: "2026-07-21T23:00:00Z" },
			model_scoped: [{ display_name: "Premium Fable models", utilization: 100, resets_at: "2026-07-22T23:00:00Z" }],
		});
		assert.strictEqual(availabilityFor("claude-opus-5", ambiguous).state, "available");

		const stale = buildClaudeModelAvailability(
			"claude-opus-5",
			ambiguous,
			AVAILABILITY_NOW - 180_000,
			undefined,
			undefined,
			AVAILABILITY_NOW
		);
		assert.strictEqual(stale.state, "unknown");

		const expired = usageSnapshot({
			five_hour: { utilization: 100, resets_at: "2026-07-19T08:59:00Z" },
			seven_day: { utilization: 19, resets_at: "2026-07-21T23:00:00Z" },
		});
		assert.strictEqual(availabilityFor("claude-opus-5", expired).state, "unknown");
	});

	test("keeps Claude available after subscription exhaustion when paid extra usage has capacity", () => {
		const snapshot = usageSnapshot({
			five_hour: { utilization: 100, resets_at: "2026-07-19T10:50:00Z" },
			seven_day: { utilization: 19, resets_at: "2026-07-21T23:00:00Z" },
			extra_usage: { is_enabled: true, utilization: 25 },
		});
		const availability = availabilityFor("claude-opus-5", snapshot);
		assert.strictEqual(availability.state, "available");
		assert.ok(availability.reason.includes("paid extra usage is enabled"));
	});
});
suite("Claude durable session state", () => {
        test("clears durable sessions and pending rollover on sign out", async () => {
                const store = new Map<string, unknown>();
                const workspaceState = {
                        get(key: string): unknown {
                                return store.get(key);
                        },
                        update(key: string, value: unknown): Thenable<void> {
                                store.set(key, value);
                                return Promise.resolve();
                        },
                };
                store.set("llamacpp.claudeDurableSessions.v1", [{ conversationId: "c1" }]);
                store.set("llamacpp.claudePendingRollover.v1", { sourceConversationId: "c1" });

                await clearPersistedClaudeSessionState(workspaceState);

                assert.strictEqual(store.get("llamacpp.claudeDurableSessions.v1"), undefined);
                assert.strictEqual(store.get("llamacpp.claudePendingRollover.v1"), undefined);
        });

        test("does not throw when workspace state is unavailable", async () => {
                await clearPersistedClaudeSessionState(undefined);
        });
});

class FakeClaudeMemento implements vscode.Memento {
	private readonly values = new Map<string, unknown>();

	get<T>(key: string): T | undefined;
	get<T>(key: string, defaultValue: T): T;
	get<T>(key: string, defaultValue?: T): T | undefined {
		return (this.values.has(key) ? this.values.get(key) : defaultValue) as T | undefined;
	}

	update(key: string, value: unknown): Thenable<void> {
		this.values.set(key, value);
		return Promise.resolve();
	}

	keys(): readonly string[] {
		return [...this.values.keys()];
	}
}

class FakeClaudeToolSession {
	readonly options: ClaudeAgentSessionOptions;
	readonly pendingCallIds = new Map<string, unknown>();
	readonly isStreamHealthy = true;
	readonly hasActiveTurn = false;
	isKeepAliveTurnActive = false;
	canRetryLastTurn = false;
	stableAssistantMessageId: string | undefined;
	sdkSessionId: string | undefined;
	disposed = false;

	constructor(options: ClaudeAgentSessionOptions) {
		this.options = options;
	}

	input: unknown;

	async runUserTurn(input: unknown, progress: vscode.Progress<vscode.LanguageModelResponsePart>): Promise<void> {
		this.input = input;
		this.sdkSessionId = `${this.options.resumeSessionId ?? "claude-new"}-${this.options.tools.length}`;
		this.options.callbacks.onSessionId?.(this.sdkSessionId);
		this.stableAssistantMessageId = `${this.sdkSessionId}-answer`;
		progress.report(new vscode.LanguageModelTextPart("ok"));
	}

	hasPendingCall(callId: string): boolean {
		return this.pendingCallIds.has(callId);
	}

	resumed = 0;

	resumeToolResults(): Promise<void> {
		this.resumed++;
		return Promise.resolve();
	}

	annotateLastTurnContext(): void {
		// The provider records resume-fallback diagnostics here.
	}

	listSupportedModels(): Promise<ClaudeSupportedModel[]> {
		return Promise.resolve([]);
	}

	dispose(): void {
		this.disposed = true;
	}
}

function claudeUser(text: string): vscode.LanguageModelChatMessage {
	return new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [new vscode.LanguageModelTextPart(text)]);
}

function claudeAssistantText(text: string): vscode.LanguageModelChatMessage {
	return new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.Assistant, [new vscode.LanguageModelTextPart(text)]);
}

function claudeTool(name: string): vscode.LanguageModelChatTool {
	return { name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } };
}

function claudeChatFixture(account?: ClaudeAccountIdentity, memento = new FakeClaudeMemento()): {
	provider: ClaudeChatModelProvider;
	clients: FakeClaudeToolSession[];
	events: string[];
	send(messages: readonly vscode.LanguageModelChatRequestMessage[], tools: readonly vscode.LanguageModelChatTool[], strict?: boolean, modelOptions?: Record<string, unknown>): Promise<void>;
} {
	const clients: FakeClaudeToolSession[] = [];
	const events: string[] = [];
	const provider = new ClaudeChatModelProvider("test", {
		log: (event: string) => { events.push(event); },
		logError: () => undefined,
		shouldLogStreamChunks: () => false,
	}, memento, {
		resolveExecutable: () => "claude-test",
		createSessionClient: options => {
			const client = new FakeClaudeToolSession(options);
			clients.push(client);
			return client as unknown as ClaudeAgentSession;
		},
	}, account);
	const internals = provider as unknown as { lastSubscriptionUsage?: unknown; lastSubscriptionUsageAt: number };
	internals.lastSubscriptionUsage = { subscription_type: "pro", rate_limits_available: false };
	internals.lastSubscriptionUsageAt = Date.now();
	const tokenSource = new vscode.CancellationTokenSource();
	const model = {
		id: encodeClaudeAccountModelId(account?.id ?? "", CLAUDE_SUBSCRIPTION_MODELS[0].id),
		name: "Opus 5 (Claude)",
		family: "claude",
		version: "1",
		maxInputTokens: 200_000,
		maxOutputTokens: 8_000,
		capabilities: { toolCalling: true },
	} as unknown as vscode.LanguageModelChatInformation;
	return {
		provider,
		clients,
		events,
		send: async (messages, tools, strict = false, modelOptions) => {
			await provider.provideLanguageModelChatResponse(model, messages, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				tools,
				modelOptions: modelOptions ?? {
					_conversationId: "claude-tools-chat",
					...(strict ? { _aabStrictTools: true } : {}),
				},
			}, { report: () => undefined }, tokenSource.token);
		},
	};
}

suite("Claude tool catalog growth", () => {
	test("registers subagents under their chat model ids", () => {
		const fixture = claudeChatFixture();
		try {
			(fixture.provider as unknown as { refreshSubagentProfiles(): void }).refreshSubagentProfiles();
			const ids = getSubagentModelProfiles().filter(profile => profile.provider === "claude").map(profile => profile.id);
			// The bridge chat starts a subagent by looking its id up among the chat models.
			assert.deepStrictEqual(ids, CLAUDE_SUBSCRIPTION_MODELS.map(model => encodeClaudeModelId(model.id)).sort((left, right) => {
				const label = (id: string) => CLAUDE_SUBSCRIPTION_MODELS.find(model => encodeClaudeModelId(model.id) === id)!.name;
				return label(left).localeCompare(label(right));
			}));
		} finally {
			setSubagentModelProfiles("claude", []);
			fixture.provider.dispose();
		}
	});

	test("Claude accounts offer one subagent per model: the account with the most limit left first, a used-up one steps aside", () => {
		const [, secondAccount] = resolveClaudeAccounts([{ id: "work" }], "C:/home");
		const firstFixture = claudeChatFixture();
		const secondFixture = claudeChatFixture(secondAccount);
		interface Internals {
			lastSubscriptionUsage: unknown;
			lastSubscriptionUsageAt: number;
			refreshSubagentProfiles(): void;
		}
		const first = firstFixture.provider as unknown as Internals;
		const second = secondFixture.provider as unknown as Internals;
		const setUsage = (provider: Internals, fiveHour: number, sevenDay: number) => {
			provider.lastSubscriptionUsage = {
				subscription_type: "pro",
				rate_limits_available: true,
				rate_limits: {
					five_hour: { utilization: fiveHour, resets_at: null },
					seven_day: { utilization: sevenDay, resets_at: null },
				},
			};
			provider.lastSubscriptionUsageAt = Date.now();
			provider.refreshSubagentProfiles();
		};
		const offeredAccounts = () => [...new Set(availableSubagentModelProfiles()
			.filter(profile => profile.provider === "claude")
			.map(profile => profile.id.startsWith("claude::work::") ? "work" : "default"))];
		try {
			setSubagentModelProfiles("claude", []);
			first.refreshSubagentProfiles();
			second.refreshSubagentProfiles();
			assert.deepStrictEqual(offeredAccounts(), ["default"], "equal unknown usage keeps list order");
			assert.strictEqual(availableSubagentModelProfiles().filter(profile => profile.provider === "claude").length, CLAUDE_SUBSCRIPTION_MODELS.length);

			// The account with the most limit left is tried first.
			setUsage(first, 40, 40);
			setUsage(second, 10, 10);
			assert.deepStrictEqual(offeredAccounts(), ["work"]);
			assert.strictEqual(availableSubagentModelProfiles().filter(profile => profile.provider === "claude").length, CLAUDE_SUBSCRIPTION_MODELS.length);

			// Both windows count: the weekly window decides when it is more used than the 5-hour one.
			setUsage(first, 20, 20);
			setUsage(second, 5, 60);
			assert.deepStrictEqual(offeredAccounts(), ["default"], "the most used window decides");

			// Equal usage again follows list order.
			setUsage(second, 20, 20);
			assert.deepStrictEqual(offeredAccounts(), ["default"], "equal usage keeps list order");
			setUsage(first, 30, 30);
			setUsage(second, 10, 10);
			assert.deepStrictEqual(offeredAccounts(), ["work"]);

			// A used-up account steps aside; when both are used up nothing is available.
			setUsage(second, 100, 10);
			assert.deepStrictEqual(offeredAccounts(), ["default"], "a used-up account steps aside");
			setUsage(first, 100, 10);
			assert.deepStrictEqual(offeredAccounts(), [], "no Claude subagent while both are used up");
		} finally {
			setSubagentModelProfiles("claude", []);
			firstFixture.provider.dispose();
			secondFixture.provider.dispose();
		}
	});

	test("a second account runs its CLI with its own config directory and keeps its own sessions", async () => {
		const [, second] = resolveClaudeAccounts([{ id: "work" }], "C:/home");
		assert.strictEqual(second.providerLabel, "Claude 2");
		const memento = new FakeClaudeMemento();
		const fixture = claudeChatFixture(second, memento);
		try {
			await fixture.send([claudeUser("FIRST")], [claudeTool("read_file")]);
			assert.strictEqual(fixture.clients[0].options.env?.CLAUDE_CONFIG_DIR, second.configDir);
			const internals = fixture.provider as unknown as { persistDurableSessions(): Promise<void>; durableSessions: Map<string, unknown> };
			internals.durableSessions.set("k", { conversationId: "c", sdkSessionId: "s", modelId: "m", runtimeKey: "r", userSignatures: [], lastUsedAt: Date.now() });
			await internals.persistDurableSessions();
			assert.ok(memento.get("llamacpp.claudeDurableSessions.v1.account.work"), "the second account's sessions have their own key");
			assert.strictEqual(memento.get("llamacpp.claudeDurableSessions.v1"), undefined, "the built-in account's key is untouched");

			// The built-in account's model id is not this provider's.
			await assert.rejects(fixture.provider.provideLanguageModelChatResponse({ id: encodeClaudeModelId(CLAUDE_SUBSCRIPTION_MODELS[0].id) } as vscode.LanguageModelChatInformation, [claudeUser("X")], {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				tools: [],
				modelOptions: {},
			}, { report: () => undefined }, new vscode.CancellationTokenSource().token), /Invalid Claude model id/);

			(fixture.provider as unknown as { refreshSubagentProfiles(): void }).refreshSubagentProfiles();
			const profiles = getSubagentModelProfiles().filter(profile => profile.provider === "claude");
			assert.ok(profiles.every(profile => profile.id.startsWith("claude::work::")), "subagents run on this account");
			assert.ok(profiles.every(profile => profile.label.endsWith("(Claude)")), "the label is shared between accounts");
			const names = (fixture.provider as unknown as { mapKnownModels(): vscode.LanguageModelChatInformation[] }).mapKnownModels().map(model => model.name);
			assert.ok(names.every(name => name.endsWith("(Claude 2)")), names.join(", "));
		} finally {
			setSubagentModelProfiles("claude", []);
			fixture.provider.dispose();
		}
	});

	test("a subagent run's SDK session is never written to disk, while the chat's own session is", async () => {
		const fixture = claudeChatFixture();
		try {
			await fixture.send([claudeUser("FIRST")], [claudeTool("read_file")]);
			assert.strictEqual(fixture.clients[0].options.persistSession, true);
			// The composite drops the parent's conversation id from a subagent's requests.
			await fixture.send([claudeUser("SUBTASK")], [claudeTool("read_file")], true, { _subagentInvocationId: "chat-subagent-call-1", _aabStrictTools: true });
			assert.strictEqual(fixture.clients.length, 2);
			assert.strictEqual(fixture.clients[1].options.persistSession, false);
		} finally {
			fixture.provider.dispose();
		}
	});

	test("a strict new turn with an added tool restarts the live session from its SDK id", async () => {
		const fixture = claudeChatFixture();
		try {
			await fixture.send([claudeUser("FIRST")], [claudeTool("read_file")]);
			assert.strictEqual(fixture.clients.length, 1);
			const first = fixture.clients[0];

			await fixture.send([claudeUser("FIRST"), claudeAssistantText("ok"), claudeUser("SECOND")],
				[claudeTool("read_file"), claudeTool("search_repo")], true);

			assert.strictEqual(fixture.clients.length, 2, "a widened catalog starts a new SDK query");
			const second = fixture.clients[1];
			assert.strictEqual(second.options.resumeSessionId, first.sdkSessionId);
			assert.strictEqual(second.options.resumeSessionAt, first.stableAssistantMessageId);
			assert.deepStrictEqual(second.options.tools.map(tool => tool.name), ["read_file", "search_repo"]);
			assert.strictEqual(first.disposed, true, "the replaced live session is disposed");
			assert.ok(fixture.events.includes("claude.chat.tool_catalog_changed"));
		} finally {
			fixture.provider.dispose();
		}
	});

	test("a history cleaned between tool rounds starts a new session with all of it", async () => {
		const fixture = claudeChatFixture();
		try {
			const call = new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.Assistant, [new vscode.LanguageModelToolCallPart("call-1", "read_file", {})]);
			const result = new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [new vscode.LanguageModelToolResultPart("call-1", [
				new vscode.LanguageModelTextPart("LAST RESULT"), new vscode.LanguageModelDataPart(new Uint8Array([1]), "image/png")])]);
			// More than a takeover may replay (about 440,000 characters).
			const history = [claudeUser("FIRST"), ...Array.from({ length: 60 }, (_, index) => claudeAssistantText(`KEPT-${index} ${"x".repeat(10_000)}`)), call, result];
			const base = { _conversationId: "claude-tools-chat", _aabStrictTools: true };
			await fixture.send([claudeUser("FIRST")], [claudeTool("read_file")], true);
			const first = fixture.clients[0];
			first.pendingCallIds.set("call-1", {});
			await fixture.send(history, [claudeTool("read_file")], true, base);
			assert.strictEqual(first.resumed, 1, "a normal tool round stays in the session");

			await fixture.send(history, [claudeTool("read_file")], true, { ...base, _aabHistoryReset: true });
			assert.strictEqual(first.resumed, 1);
			assert.strictEqual(first.disposed, true, "the session with the old history is closed");
			assert.strictEqual(fixture.clients.length, 2);
			assert.strictEqual(fixture.clients[1].options.resumeSessionId, undefined);
			const input = JSON.stringify(fixture.clients[1].input);
			assert.ok(input.includes("KEPT-0 ") && input.includes("KEPT-59 ") && input.includes("LAST RESULT"));
			assert.ok(!input.includes("omitted to fit"), "nothing is cut a second time");
			assert.ok(input.includes("already under way") && input.includes("image/png"));

			// Another model served the chat last: the takeover limit still applies.
			await fixture.send(history, [claudeTool("read_file")], true, { ...base, _aabHistoryReset: true, _aabProviderSwitched: "codex::x" });
			assert.ok(JSON.stringify(fixture.clients[2].input).includes("omitted to fit"));
		} finally {
			fixture.provider.dispose();
		}
	});

	test("finds a saved session of an added account in its own config folder", async () => {
		const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-account-"));
		try {
			const project = path.join(configDir, "projects", "some-project");
			fs.mkdirSync(project, { recursive: true });
			fs.writeFileSync(path.join(project, "session-1.jsonl"), [
				JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "hi" } }),
				JSON.stringify({ type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn" } }),
				"{broken",
			].join("\n"));
			assert.deepStrictEqual(await validatePersistedClaudeSession("session-1", "/work", "a1", configDir), { exists: true, resumeBoundaryValid: true, reason: "ok" });
			assert.strictEqual((await validatePersistedClaudeSession("session-1", "/work", "gone", configDir)).reason, "boundary_not_found");
			assert.strictEqual((await validatePersistedClaudeSession("session-2", "/work", "a1", configDir)).reason, "session_missing");
		} finally {
			fs.rmSync(configDir, { recursive: true, force: true });
		}
	});

	test("a strict new turn refreshes an existing subagent schema", async () => {
		const fixture = claudeChatFixture();
		try {
			const before = { ...claudeTool("subagent"), inputSchema: { type: "object", required: ["model", "prompt"] } };
			const after = { ...before, inputSchema: { type: "object", required: ["prompt"], properties: { subagentId: { type: "string" } } } };
			await fixture.send([claudeUser("FIRST")], [before]);
			await fixture.send([claudeUser("FIRST"), claudeAssistantText("ok"), claudeUser("SECOND")], [after], true);

			assert.strictEqual(fixture.clients.length, 2);
			assert.strictEqual(fixture.clients[1].options.resumeSessionId, fixture.clients[0].sdkSessionId);
			assert.deepStrictEqual(fixture.clients[1].options.tools[0].inputSchema, after.inputSchema);
		} finally {
			fixture.provider.dispose();
		}
	});

	test("without the marker the live session keeps its original catalog", async () => {
		const fixture = claudeChatFixture();
		try {
			await fixture.send([claudeUser("FIRST")], [claudeTool("read_file")]);
			await fixture.send([claudeUser("FIRST"), claudeAssistantText("ok"), claudeUser("SECOND")],
				[claudeTool("read_file"), claudeTool("search_repo")]);

			assert.strictEqual(fixture.clients.length, 1);
			assert.strictEqual(fixture.clients[0].disposed, false);
		} finally {
			fixture.provider.dispose();
		}
	});

	test("the marker alone does not restart a session whose catalog covers the turn", async () => {
		const fixture = claudeChatFixture();
		try {
			await fixture.send([claudeUser("FIRST")], [claudeTool("read_file"), claudeTool("search_repo")]);
			await fixture.send([claudeUser("FIRST"), claudeAssistantText("ok"), claudeUser("SECOND")],
				[claudeTool("read_file")], true);
			assert.strictEqual(fixture.clients.length, 1, "a removed tool does not trigger a restart");

			await fixture.send([claudeUser("FIRST"), claudeAssistantText("ok"), claudeUser("SECOND"), claudeAssistantText("ok"), claudeUser("THIRD")],
				[claudeTool("read_file"), claudeTool("search_repo")], true);
			assert.strictEqual(fixture.clients.length, 1, "a tool the session already registered needs no restart");
			assert.strictEqual(fixture.clients[0].disposed, false);
		} finally {
			fixture.provider.dispose();
		}
	});
});

suite("Claude model catalog discovery", () => {
	function createCatalogProvider(
		result: readonly ClaudeSupportedModel[] | Error,
		events: { event: string; data?: Record<string, unknown> }[],
		errors: { event: string; error: unknown }[]
	) {
		const sessions: FakeClaudeCatalogSession[] = [];
		const provider = new ClaudeChatModelProvider("test", {
			log: (event: string, data?: Record<string, unknown>) => { events.push({ event, data }); },
			logError: (event: string, error?: unknown) => { errors.push({ event, error }); },
			shouldLogStreamChunks: () => false,
		}, new FakeClaudeMemento(), {
			resolveExecutable: () => "claude-test",
			loginEvidence: () => ({ signedIn: true, source: "credentials" }),
			createSessionClient: options => {
				const session = new FakeClaudeCatalogSession(options, result);
				sessions.push(session);
				return session as unknown as ClaudeAgentSession;
			},
		});
		return { provider, sessions };
	}

	test("discovers the runtime Claude catalog and republishes the model list", async () => {
		const events: { event: string; data?: Record<string, unknown> }[] = [];
		const errors: { event: string; error: unknown }[] = [];
		const { provider, sessions } = createCatalogProvider(LIVE_CLAUDE_MODEL_ROWS, events, errors);
		const tokenSource = new vscode.CancellationTokenSource();
		let modelChanges = 0;
		let statusChanges = 0;
		const modelSubscription = provider.onDidChangeLanguageModelChatInformation(() => { modelChanges++; });
		const statusSubscription = provider.onDidChangeStatus(() => { statusChanges++; });
		try {
			const initial = await provider.provideLanguageModelChatInformation({ silent: true }, tokenSource.token);
			assert.deepStrictEqual(
				initial.map(model => model.version),
				["claude-opus-5-6", "claude-sonnet-5-6"],
				"the first answer uses the fallback until discovery lands"
			);
			assert.strictEqual(sessions.length, 1);
			assert.strictEqual(sessions[0].options.model, "claude-opus-5-6[1m]");
			await sessions[0].done;
			assert.strictEqual(modelChanges, 1, "a changed catalog notifies the picker");
			assert.strictEqual(statusChanges, 1, "discovery leaves the connected status alone");

			const discovered = await provider.provideLanguageModelChatInformation({ silent: true }, tokenSource.token);
			assert.deepStrictEqual(
				discovered.map(model => model.version).sort(),
				["claude-fable-5", "claude-haiku-5-5", "claude-opus-5-6", "claude-sonnet-5-6"]
			);
			assert.deepStrictEqual(
				discovered.map(model => model.name).sort(),
				["Fable 5 (Claude)", "Haiku 5.5 (Claude)", "Opus 5.6 (Claude)", "Sonnet 5.6 (Claude)"]
			);
			assert.ok(discovered.every(model => model.capabilities.imageInput));
			assert.deepStrictEqual(
				events.filter(entry => entry.event === "claude.models.refreshed").map(entry => entry.data),
				[{ count: 4, source: "runtime" }]
			);
			assert.strictEqual(errors.length, 0);

			assert.ok(
				!availableSubagentModelProfiles().some(profile => profile.id.endsWith("claude-fable-5")),
				"a credit-billed model must not stand in for the subscription"
			);
			const fable = unavailableSubagentModelProfiles().find(profile => profile.id.endsWith("claude-fable-5"));
			assert.ok(fable, "the discovered credit-billed model is listed as unavailable");
			assert.match(String(fable!.availabilityReason), /usage credits/i);
		} finally {
			modelSubscription.dispose();
			statusSubscription.dispose();
			tokenSource.dispose();
			setSubagentModelProfiles("claude", []);
			provider.dispose();
		}
	});

	test("keeps the fallback catalog and status when the runtime probe fails", async () => {
		const events: { event: string; data?: Record<string, unknown> }[] = [];
		const errors: { event: string; error: unknown }[] = [];
		const { provider, sessions } = createCatalogProvider(new Error("catalog unavailable"), events, errors);
		const tokenSource = new vscode.CancellationTokenSource();
		let modelChanges = 0;
		const modelSubscription = provider.onDidChangeLanguageModelChatInformation(() => { modelChanges++; });
		const statuses: string[] = [];
		const statusSubscription = provider.onDidChangeStatus(status => { statuses.push(status.state); });
		try {
			const initial = await provider.provideLanguageModelChatInformation({ silent: true }, tokenSource.token);
			assert.deepStrictEqual(initial.map(model => model.version), ["claude-opus-5-6", "claude-sonnet-5-6"]);
			assert.strictEqual(sessions.length, 1);
			await sessions[0].done;

			const after = await provider.provideLanguageModelChatInformation({ silent: true }, tokenSource.token);
			assert.strictEqual(sessions.length, 1, "a failed probe backs off instead of spawning one per model listing");
			assert.deepStrictEqual(after.map(model => model.version), ["claude-opus-5-6", "claude-sonnet-5-6"]);
			assert.strictEqual(modelChanges, 0);
			assert.deepStrictEqual(statuses, ["connected"], "a failed refresh does not change the provider status");
			assert.strictEqual(provider.statusSummary, "Connected");
			assert.ok(errors.some(entry => entry.event === "claude.models.refresh_failed"));
		} finally {
			modelSubscription.dispose();
			statusSubscription.dispose();
			tokenSource.dispose();
			setSubagentModelProfiles("claude", []);
			provider.dispose();
		}
	});
});