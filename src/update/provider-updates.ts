import * as vscode from "vscode";

const STATE_KEY = "llamacpp.providerUpdates.state";
const MARKETPLACE_URL = "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery";
const MARKETPLACE_ACCEPT = "application/json;api-version=3.0-preview.1";
const REQUEST_TIMEOUT_MS = 20_000;
const DAILY_CHECK_MS = 24 * 60 * 60_000;
/** After a check that reached no source (offline, sleep, DNS) the next automatic one follows sooner. */
const FAILED_CHECK_RETRY_MS = 60 * 60_000;
const START_DELAY_MS = 2 * 60_000;
const POLL_MS = 60 * 60_000;
const PRE_RELEASE_PROPERTY = "Microsoft.VisualStudio.Code.PreRelease";
const ENGINE_PROPERTY = "Microsoft.VisualStudio.Code.Engine";

export type ProviderUpdateMode = "notify" | "off";

export interface ProviderUpdate {
	kind: "extension" | "codexCli";
	/** Extension id, or "codex-cli" for the downloaded CLI. */
	id: string;
	name: string;
	installed: string;
	latest: string;
}

export interface ProviderUpdateStatus {
	mode: ProviderUpdateMode;
	lastCheckAt?: number;
	/** Pending updates; skipped versions and extensions awaiting a reload are left out. */
	updates: ProviderUpdate[];
	checking: boolean;
	updating: boolean;
	error?: string;
	reloadNeeded: boolean;
}

/** Provider runtimes behind optional VS Code extensions, with the setting that enables each provider. */
export const PROVIDER_EXTENSIONS: readonly { id: string; name: string; setting: string }[] = [
	{ id: "anthropic.claude-code", name: "Claude Code", setting: "llamacpp.enableClaudeSubscription" },
	{ id: "snowflake.snowflake-vsc", name: "Snowflake", setting: "llamacpp.enableCoco" },
	{ id: "openai.chatgpt", name: "OpenAI Codex", setting: "llamacpp.enableCodexSubscription" },
];

interface StoredState {
	lastCheckAt?: number;
	updates?: ProviderUpdate[];
	error?: string;
	skipped?: Record<string, string>;
	pendingReload?: Record<string, string>;
	/** The last check reached no source; the automatic retry follows after FAILED_CHECK_RETRY_MS. */
	offline?: boolean;
}

type Ui = Pick<typeof vscode.window, "showInformationMessage" | "showWarningMessage" | "showErrorMessage">;

export function resolveProviderUpdateMode(
	config: Pick<vscode.WorkspaceConfiguration, "get"> = vscode.workspace.getConfiguration("llamacpp")
): ProviderUpdateMode {
	return config.get<string>("providerUpdates", "notify") === "off" ? "off" : "notify";
}

/** Dotted numeric parts; a "-suffix" is ignored, and missing parts count as zero. */
function looseParts(value: string): number[] {
	const numeric = String(value ?? "").trim().replace(/^v/i, "").split("-")[0];
	if (!numeric) {
		return [0];
	}
	return numeric.split(".").map(part => {
		const match = /^\d+/.exec(part);
		return match ? Number(match[0]) : 0;
	});
}

export function compareLooseVersions(left: string, right: string): number {
	const a = looseParts(left), b = looseParts(right);
	const length = Math.max(a.length, b.length);
	for (let index = 0; index < length; index++) {
		const difference = (a[index] ?? 0) - (b[index] ?? 0);
		if (difference !== 0) {
			return difference < 0 ? -1 : 1;
		}
	}
	return 0;
}

function majorOf(value: string): number {
	const major = Number(looseParts(value)[0]);
	return Number.isFinite(major) ? major : 0;
}

/**
 * Marketplace engines are simple "^x.y.z", ">=x.y.z", "*" or missing values.
 * Unknown syntax allows the version so a parsing gap never hides an update.
 */
export function engineAllows(engine: string | undefined, vscodeVersion: string): boolean {
	const text = engine?.trim();
	if (!text || text === "*") {
		return true;
	}
	for (const clause of text.split(/\s+/)) {
		const match = /^(\^|>=|>|<=|<)?\s*v?(\d+(?:\.\d+)*)$/.exec(clause);
		if (!match) {
			return true;
		}
		const comparison = compareLooseVersions(vscodeVersion, match[2]);
		switch (match[1] ?? ">=") {
			case "^":
				if (comparison < 0 || majorOf(vscodeVersion) !== majorOf(match[2])) {
					return false;
				}
				break;
			case ">=":
				if (comparison < 0) {
					return false;
				}
				break;
			case ">":
				if (comparison <= 0) {
					return false;
				}
				break;
			case "<=":
				if (comparison > 0) {
					return false;
				}
				break;
			case "<":
				if (comparison >= 0) {
					return false;
				}
				break;
		}
	}
	return true;
}

interface MarketplaceVersion {
	version?: unknown;
	targetPlatform?: unknown;
	properties?: unknown;
}

function versionProperty(properties: unknown, key: string): string | undefined {
	if (!Array.isArray(properties)) {
		return undefined;
	}
	for (const property of properties) {
		const item = property as { key?: unknown; value?: unknown };
		if (item?.key === key && typeof item.value === "string") {
			return item.value;
		}
	}
	return undefined;
}

/** The newest stable version that runs on this platform and VS Code version, or undefined. */
export function pickMarketplaceVersion(entry: unknown, target: string, vscodeVersion: string): string | undefined {
	const versions = (entry as { versions?: unknown } | undefined)?.versions;
	if (!Array.isArray(versions)) {
		return undefined;
	}
	for (const value of versions) {
		const candidate = value as MarketplaceVersion;
		if (typeof candidate?.version !== "string" || !candidate.version) {
			continue;
		}
		const platform = typeof candidate.targetPlatform === "string" ? candidate.targetPlatform : "";
		if (platform && platform !== "universal" && platform.toLowerCase() !== target.toLowerCase()) {
			continue;
		}
		if (versionProperty(candidate.properties, PRE_RELEASE_PROPERTY) === "true") {
			continue;
		}
		if (!engineAllows(versionProperty(candidate.properties, ENGINE_PROPERTY), vscodeVersion)) {
			continue;
		}
		return candidate.version;
	}
	return undefined;
}

function findMarketplaceEntry(json: unknown, id: string): unknown {
	const results = (json as { results?: unknown } | undefined)?.results;
	if (!Array.isArray(results)) {
		return undefined;
	}
	for (const result of results) {
		const extensions = (result as { extensions?: unknown } | undefined)?.extensions;
		if (!Array.isArray(extensions)) {
			continue;
		}
		for (const extension of extensions) {
			const item = extension as { publisher?: { publisherName?: unknown }; extensionName?: unknown };
			const publisher = typeof item?.publisher?.publisherName === "string" ? item.publisher.publisherName : "";
			const name = typeof item?.extensionName === "string" ? item.extensionName : "";
			if (`${publisher}.${name}`.toLowerCase() === id.toLowerCase()) {
				return extension;
			}
		}
	}
	return undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function marketplaceError(error: unknown): string {
	if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
		return `The marketplace did not answer within ${Math.round(REQUEST_TIMEOUT_MS / 1000)} s.`;
	}
	const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
	const detail = cause instanceof Error ? cause.message || (cause as NodeJS.ErrnoException).code : undefined;
	return `Cannot reach the marketplace (${detail || errorMessage(error)}).`;
}

export interface ProviderUpdaterOptions {
	/** context.globalState; the state is shared by every window. */
	state: Pick<vscode.Memento, "get" | "update">;
	/** Installed provider extensions whose provider setting is enabled. */
	installedExtensions: () => readonly { id: string; name: string; version: string }[];
	/** The downloaded Codex CLI when Codex is enabled and that copy is in use. */
	codexCli: () => { installed: string } | undefined;
	latestCodexCli: (signal: AbortSignal) => Promise<string>;
	installExtension: (id: string) => Thenable<unknown>;
	updateCodexCli: () => Thenable<unknown>;
	reload: () => Thenable<unknown>;
	fetch?: typeof fetch;
	ui?: Pick<typeof vscode.window, "showInformationMessage" | "showWarningMessage" | "showErrorMessage">;
	log?: (event: string, data?: Record<string, unknown>) => void;
	now?: () => number;
	mode?: () => ProviderUpdateMode;
	vscodeVersion?: string;
	target?: string;
}

export class ProviderUpdater implements vscode.Disposable {
	private readonly changes = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changes.event;
	private checking?: Promise<ProviderUpdateStatus>;
	private updating?: Promise<void>;
	private manualRequested = false;
	private timer?: ReturnType<typeof setInterval>;
	private startTimer?: ReturnType<typeof setTimeout>;
	private readonly fetch: typeof fetch;
	private readonly ui: Ui;
	private readonly now: () => number;

	constructor(private readonly options: ProviderUpdaterOptions) {
		this.fetch = options.fetch ?? fetch;
		this.ui = options.ui ?? vscode.window;
		this.now = options.now ?? Date.now;
	}

	private get stored(): StoredState {
		return this.options.state.get<StoredState>(STATE_KEY) ?? {};
	}

	private async store(next: StoredState): Promise<void> {
		await this.options.state.update(STATE_KEY, next);
		this.changes.fire();
	}

	private get mode(): ProviderUpdateMode {
		return (this.options.mode ?? resolveProviderUpdateMode)();
	}

	private get target(): string {
		return this.options.target ?? `${process.platform}-${process.arch}`;
	}

	private get vscodeVersion(): string {
		return this.options.vscodeVersion ?? vscode.version;
	}

	private installedVersions(): Map<string, string> {
		const versions = new Map<string, string>();
		for (const extension of this.options.installedExtensions()) {
			versions.set(extension.id.toLowerCase(), extension.version);
		}
		return versions;
	}

	get status(): ProviderUpdateStatus {
		const stored = this.stored;
		const installed = this.installedVersions();
		const skipped = stored.skipped ?? {};
		const pendingReload = stored.pendingReload ?? {};
		const updates = (stored.updates ?? []).filter(update => {
			const skippedVersion = skipped[update.id];
			if (skippedVersion && compareLooseVersions(skippedVersion, update.latest) >= 0) {
				return false;
			}
			if (update.kind === "extension") {
				const pendingVersion = pendingReload[update.id];
				if (pendingVersion && compareLooseVersions(pendingVersion, update.latest) >= 0) {
					return false;
				}
			}
			return true;
		});
		const reloadNeeded = Object.entries(pendingReload).some(([id, version]) => {
			const current = installed.get(id.toLowerCase());
			return current !== undefined && compareLooseVersions(current, version) < 0;
		});
		return {
			mode: this.mode,
			lastCheckAt: stored.lastCheckAt,
			updates,
			checking: !!this.checking,
			updating: !!this.updating,
			error: stored.error,
			reloadNeeded,
		};
	}

	/** A tick is due when the mode is "notify" and the shared state has no check from the last 24 hours. */
	automaticCheckDue(): boolean {
		const { lastCheckAt, offline } = this.stored;
		return this.mode === "notify" && (lastCheckAt === undefined || this.now() - lastCheckAt >= (offline ? FAILED_CHECK_RETRY_MS : DAILY_CHECK_MS));
	}

	/** Automatic checks: two minutes after startup, then hourly while a daily check is due. */
	start(): void {
		if (this.timer || this.startTimer) {
			return;
		}
		const tick = () => {
			if (this.automaticCheckDue()) {
				void this.check(false);
			}
		};
		this.startTimer = setTimeout(tick, START_DELAY_MS);
		this.timer = setInterval(tick, POLL_MS);
	}

	check(manual: boolean): Promise<ProviderUpdateStatus> {
		if (manual) {
			this.manualRequested = true;
		}
		const checking = this.checking ??= this.runCheck().finally(() => {
			this.manualRequested = false;
			this.checking = undefined;
			this.changes.fire();
		});
		this.changes.fire();
		return checking;
	}

	private async runCheck(): Promise<ProviderUpdateStatus> {
		const startedAt = this.now();
		const previous = this.stored;
		// Record the check before asking the network so every window skips its automatic check today.
		await this.store({ ...previous, lastCheckAt: startedAt, error: undefined });
		const collected = await this.collect();
		const error = collected.errors.length > 0 ? collected.errors.join(" ") : undefined;
		const cleaned = this.cleanPendingReload(this.stored);
		await this.store({ ...cleaned, lastCheckAt: startedAt, updates: collected.updates, error, offline: collected.reached === 0 && collected.errors.length > 0 });
		const status = this.status;
		const manual = this.manualRequested;
		this.options.log?.("provider_updates.check", { manual, updates: status.updates.length, error });
		if (manual) {
			await this.reportManual(status);
		} else if (status.updates.length > 0) {
			await this.offer(status.updates);
		}
		return status;
	}

	private async collect(): Promise<{ updates: ProviderUpdate[]; errors: string[]; reached: number }> {
		const installed = this.options.installedExtensions();
		const codexCli = this.options.codexCli();
		const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		const tasks: Promise<ProviderUpdate[]>[] = [];
		const sources: ("marketplace" | "codexCli")[] = [];
		if (installed.length > 0) {
			tasks.push(this.queryExtensions(installed, signal));
			sources.push("marketplace");
		}
		if (codexCli) {
			tasks.push(this.queryCodexCli(codexCli, signal));
			sources.push("codexCli");
		}
		const results = await Promise.allSettled(tasks);
		const updates: ProviderUpdate[] = [];
		const errors: string[] = [];
		let reached = 0;
		results.forEach((result, index) => {
			if (result.status === "fulfilled") {
				reached++;
				updates.push(...result.value);
			} else if (sources[index] === "marketplace") {
				errors.push(marketplaceError(result.reason));
			} else {
				errors.push(`Codex CLI: ${errorMessage(result.reason)}`);
			}
		});
		return { updates, errors, reached };
	}

	private async queryExtensions(
		installed: readonly { id: string; name: string; version: string }[],
		signal: AbortSignal
	): Promise<ProviderUpdate[]> {
		const response = await this.fetch(MARKETPLACE_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: MARKETPLACE_ACCEPT,
				"User-Agent": "SubHarness",
			},
			body: JSON.stringify({
				filters: [{
					criteria: installed.map(extension => ({ filterType: 7, value: extension.id })),
					pageSize: installed.length,
				}],
				flags: 17,
			}),
			signal,
		}).catch(error => {
			throw new Error(marketplaceError(error));
		});
		if (!response.ok) {
			throw new Error(`Marketplace answered ${response.status}.`);
		}
		const json: unknown = await response.json();
		const updates: ProviderUpdate[] = [];
		for (const extension of installed) {
			const entry = findMarketplaceEntry(json, extension.id);
			if (!entry) {
				continue;
			}
			const latest = pickMarketplaceVersion(entry, this.target, this.vscodeVersion);
			if (latest && compareLooseVersions(latest, extension.version) > 0) {
				updates.push({ kind: "extension", id: extension.id, name: extension.name, installed: extension.version, latest });
			}
		}
		return updates;
	}

	private async queryCodexCli(codexCli: { installed: string }, signal: AbortSignal): Promise<ProviderUpdate[]> {
		const latest = await this.options.latestCodexCli(signal);
		return compareLooseVersions(latest, codexCli.installed) > 0
			? [{ kind: "codexCli", id: "codex-cli", name: "Codex CLI", installed: codexCli.installed, latest }]
			: [];
	}

	/** Drops pending reloads once the installed extension reports the new version. */
	private cleanPendingReload(state: StoredState): StoredState {
		const pending = state.pendingReload;
		if (!pending) {
			return state;
		}
		const installed = this.installedVersions();
		const next: Record<string, string> = {};
		let changed = false;
		for (const [id, version] of Object.entries(pending)) {
			const current = installed.get(id.toLowerCase());
			if (current === undefined || compareLooseVersions(current, version) >= 0) {
				changed = true;
				continue;
			}
			next[id] = version;
		}
		return changed ? { ...state, pendingReload: Object.keys(next).length > 0 ? next : undefined } : state;
	}

	private async reportManual(status: ProviderUpdateStatus): Promise<void> {
		if (status.updates.length > 0) {
			await this.offer(status.updates);
			return;
		}
		if (status.error) {
			void this.ui.showWarningMessage(`Provider update check failed: ${status.error}`);
			return;
		}
		const skipped = Object.keys(this.stored.skipped ?? {}).length;
		void this.ui.showInformationMessage(skipped > 0
			? `All provider runtimes are up to date; ${skipped} skipped version(s).`
			: "All provider runtimes are up to date.");
	}

	private async offer(updates: readonly ProviderUpdate[]): Promise<void> {
		if (updates.length === 0) {
			return;
		}
		const text = `Provider updates: ${updates.map(update => `${update.name} ${update.installed} → ${update.latest}`).join(", ")}.`;
		const choice = await this.ui.showInformationMessage(text, "Update", "Later", "Skip These Versions");
		if (choice === "Update") {
			await this.update();
		} else if (choice === "Skip These Versions") {
			const skipped = { ...(this.stored.skipped ?? {}) };
			for (const update of updates) {
				skipped[update.id] = update.latest;
			}
			await this.store({ ...this.stored, skipped });
			this.options.log?.("provider_updates.skipped", { ids: updates.map(update => update.id) });
		}
	}

	update(): Promise<void> {
		const updating = this.updating ??= this.runUpdate().finally(() => {
			this.updating = undefined;
			this.changes.fire();
		});
		this.changes.fire();
		return updating;
	}

	private async runUpdate(): Promise<void> {
		const updates = this.status.updates;
		if (updates.length === 0) {
			return;
		}
		const failures: string[] = [];
		const installedExtensions: ProviderUpdate[] = [];
		for (const update of updates.filter(item => item.kind === "extension")) {
			try {
				await this.options.installExtension(update.id);
				const state = this.stored;
				await this.store({
					...state,
					updates: (state.updates ?? []).filter(item => item.id !== update.id),
					pendingReload: { ...(state.pendingReload ?? {}), [update.id]: update.latest },
				});
				installedExtensions.push(update);
				this.options.log?.("provider_updates.extension_installed", { id: update.id, version: update.latest });
			} catch (error) {
				failures.push(`${update.name}: ${errorMessage(error)}`);
			}
		}
		const codexCli = updates.find(item => item.kind === "codexCli");
		if (codexCli) {
			try {
				const result = await this.options.updateCodexCli();
				if (result === false) {
					// The command shows its own cancellation or failure message; keep the update pending.
					this.options.log?.("provider_updates.codex_update_incomplete", { version: codexCli.latest });
				} else {
					const state = this.stored;
					await this.store({ ...state, updates: (state.updates ?? []).filter(item => item.id !== codexCli.id) });
					this.options.log?.("provider_updates.codex_updated", { version: codexCli.latest });
				}
			} catch (error) {
				failures.push(`${codexCli.name}: ${errorMessage(error)}`);
			}
		}
		if (failures.length > 0) {
			void this.ui.showErrorMessage(`Provider updates failed: ${failures.join("; ")}`);
		}
		if (installedExtensions.length > 0) {
			const text = `Updated ${installedExtensions.map(update => `${update.name} ${update.latest}`).join(", ")}. Reload the window to use it.`;
			const choice = await this.ui.showInformationMessage(text, "Reload Window");
			if (choice === "Reload Window") {
				await this.options.reload();
			}
		}
	}

	dispose(): void {
		if (this.timer) {
			clearInterval(this.timer);
		}
		if (this.startTimer) {
			clearTimeout(this.startTimer);
		}
		this.changes.dispose();
	}
}
