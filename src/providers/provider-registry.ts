import * as vscode from "vscode";
import { parseProviderModelId } from "../model-sources/source-routing";

export interface ProviderSourceDefinition {
	id: string;
	label: string;
	description: string;
	kind: "local" | "deepseek" | "codex" | "claude" | "coco" | "api";
	mode: "http" | "subscription";
	enabledSetting: string;
}

export const BUILTIN_PROVIDER_SOURCES: readonly ProviderSourceDefinition[] = [
	{ id: "primary", label: "Local LLM", description: "Local model server", kind: "local", mode: "http", enabledSetting: "enableLocalServer" },
	{ id: "deepseek", label: "DeepSeek", description: "DeepSeek API", kind: "deepseek", mode: "http", enabledSetting: "enableDeepSeek" },
	{ id: "codex", label: "Codex", description: "ChatGPT subscription", kind: "codex", mode: "subscription", enabledSetting: "enableCodexSubscription" },
	{ id: "claude", label: "Claude", description: "Claude subscription", kind: "claude", mode: "subscription", enabledSetting: "enableClaudeSubscription" },
	{ id: "coco", label: "Coco", description: "Snowflake Cortex Code", kind: "coco", mode: "subscription", enabledSetting: "enableCoco" },
];

/** Persisted identifiers retain their format; all consumers use source identity. */
export function providerSourceId(modelId: string): string {
	return parseProviderModelId(modelId).sourceKey ?? "primary";
}

export function ownsHttpModel(modelId: string): boolean {
	const id = providerSourceId(modelId);
	return ["primary", "local", "deepseek", "nodividin"].includes(id) || id.startsWith("api-");
}

export interface ChatProviderRegistration {
	id: string;
	source?: ProviderSourceDefinition;
	provider: vscode.LanguageModelChatProvider;
	ownsModel(modelId: string): boolean;
	usesConversationHistory?: (model: vscode.LanguageModelChatInformation) => Promise<boolean>;
	/** Optional background observation of requests to another adapter. */
	onForeignRequest?: (conversationId?: unknown) => Promise<unknown>;
	/** The caller will not continue this conversation; release turns that wait for its tool results. */
	abandonConversation?: (conversationId: string) => void | Promise<void>;
}

/**
 * VS Code re-reads the whole catalog on every model selection, and the host
 * re-selects models on each model-change event, so one agent turn can ask
 * for it dozens of times within a second. Answers are shared for this long;
 * any adapter change event drops them at once.
 */
const CATALOG_REUSE_MS = 3_000;
/**
 * A change of one provider leaves the catalogs of the others valid: they are reused this long. At startup every
 * provider reports several changes within seconds, and each used to re-read all of them.
 */
const PROVIDER_REUSE_MS = 20_000;
/**
 * The first change is announced at once, the ones that follow within this time together: each announcement makes
 * VS Code and the chat read the catalog.
 */
const CHANGE_ANNOUNCE_MS = 300;
/**
 * A provider whose catalog read fails keeps its last catalog this long, so one failed read
 * (a timeout, a file being rewritten) does not empty the model picker and the favorites.
 */
export const STALE_CATALOG_MAX_MS = 30 * 60_000;
/** A provider that keeps failing is logged again at most this often. */
const FAILURE_LOG_INTERVAL_MS = 5 * 60_000;

export interface ProviderRegistryOptions {
	log?: (event: string, data: Record<string, unknown>) => void;
	now?: () => number;
}

interface ProviderCatalogHealth {
	/** The last catalog that had models, and when it was read. */
	lastGood?: { models: vscode.LanguageModelChatInformation[]; at: number };
	/** When a provider that had models answered with none. */
	emptiedAt?: number;
	/** When the current run of failed reads was last logged. */
	failureLoggedAt?: number;
}

interface CatalogEntry {
	generation: number;
	at?: number;
	models?: vscode.LanguageModelChatInformation[];
	pending?: Promise<vscode.LanguageModelChatInformation[]>;
}

/** Routing, catalog ownership and change propagation share one registration list. */
export class ProviderRegistry implements vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;
	private readonly owners = new Map<string, ChatProviderRegistration>();
	private readonly subscriptions: vscode.Disposable[];
	private readonly catalogs = new Map<boolean, CatalogEntry>();
	/** Each provider's last answer, until that provider reports a change. */
	private readonly providerCatalogs = new Map<ChatProviderRegistration, { silent: boolean; at: number; models: readonly vscode.LanguageModelChatInformation[] }>();
	private announcing: NodeJS.Timeout | undefined;
	private announceAgain = false;
	private readonly health = new Map<ChatProviderRegistration, ProviderCatalogHealth>();
	private readonly log?: (event: string, data: Record<string, unknown>) => void;
	private readonly now: () => number;
	private generation = 0;
	readonly registrations: readonly ChatProviderRegistration[];
	get sources(): readonly ProviderSourceDefinition[] {
		return [
			...BUILTIN_PROVIDER_SOURCES.filter(source => source.mode === "http"),
			...this.registrations.flatMap(registration => {
				const source = registration.source ?? BUILTIN_PROVIDER_SOURCES.find(item => item.id === registration.id);
				return source ? [source] : [];
			}),
		];
	}

	constructor(registrations: readonly ChatProviderRegistration[], options: ProviderRegistryOptions = {}) {
		this.log = options.log;
		this.now = options.now ?? Date.now;
		const ids = new Set<string>();
		for (const registration of registrations) {
			if (ids.has(registration.id)) { throw new Error(`Duplicate provider registration: ${registration.id}`); }
			ids.add(registration.id);
		}
		this.registrations = [...registrations];
		this.subscriptions = registrations.flatMap(registration => {
			const listener = registration.provider.onDidChangeLanguageModelChatInformation?.(() => {
				for (const [id, owner] of this.owners) { if (owner === registration) { this.owners.delete(id); } }
				this.generation++; this.catalogs.clear(); this.providerCatalogs.delete(registration);
				this.announce();
			});
			return listener ? [listener] : [];
		});
	}

	private announce(): void {
		if (this.announcing) {
			this.announceAgain = true;
			return;
		}
		this.announcing = setTimeout(() => {
			this.announcing = undefined;
			if (this.announceAgain) {
				this.announceAgain = false;
				this.announce();
			}
		}, CHANGE_ANNOUNCE_MS);
		this.changed.fire();
	}

	async models(options: { silent: boolean }, token: vscode.CancellationToken): Promise<vscode.LanguageModelChatInformation[]> {
		const silent = options.silent === true;
		let entry = this.catalogs.get(silent);
		if (entry?.generation !== this.generation) {
			entry = { generation: this.generation };
			this.catalogs.set(silent, entry);
		}
		if (entry.models && entry.at !== undefined && Date.now() - entry.at < CATALOG_REUSE_MS) {
			return [...entry.models];
		}
		const current = entry;
		current.pending ??= this.loadModels(options).then(models => {
			if (current.generation === this.generation) { current.models = models; current.at = Date.now(); }
			return models;
		}).finally(() => { current.pending = undefined; });
		// The shared load does not follow one caller's token: a cancelled caller
		// leaves, the others keep waiting for the same answer.
		const models = await raceCancellation(current.pending, token);
		return [...models];
	}

	private async loadModels(options: { silent: boolean }): Promise<vscode.LanguageModelChatInformation[]> {
		const source = new vscode.CancellationTokenSource();
		const generation = this.generation;
		try {
			const results = await Promise.allSettled(this.registrations.map(async registration => ({
				registration, models: await this.readProvider(registration, options, source.token),
			})));
			// After a change during the reads a newer load decides what is remembered.
			const current = generation === this.generation;
			const models = new Map<string, vscode.LanguageModelChatInformation>();
			const owners = new Map<string, ChatProviderRegistration>();
			for (const [index, result] of results.entries()) {
				const registration = this.registrations[index];
				const catalog = result.status === "fulfilled"
					? current ? this.recordCatalog(registration, result.value.models) : result.value.models
					: this.fallbackCatalog(registration, result.reason);
				for (const model of catalog) {
					if (owners.has(model.id) && owners.get(model.id) !== registration) { throw new Error(`Model has multiple provider owners: ${model.id}`); }
					owners.set(model.id, registration); models.set(model.id, model);
				}
			}
			if (current) {
				this.owners.clear();
				for (const [id, owner] of owners) { this.owners.set(id, owner); }
			}
			return [...models.values()].sort((a, b) => a.name.localeCompare(b.name));
		} finally {
			source.dispose();
		}
	}

	private async readProvider(
		registration: ChatProviderRegistration, options: { silent: boolean }, token: vscode.CancellationToken
	): Promise<readonly vscode.LanguageModelChatInformation[]> {
		const silent = options.silent === true;
		const known = this.providerCatalogs.get(registration);
		if (known && known.silent === silent && this.now() - known.at < PROVIDER_REUSE_MS) {
			return known.models;
		}
		let changed = false;
		// A change during the read makes its answer old before it is stored.
		const listener = registration.provider.onDidChangeLanguageModelChatInformation?.(() => { changed = true; });
		try {
			const models = await registration.provider.provideLanguageModelChatInformation(options, token) ?? [];
			if (!changed && listener) {
				this.providerCatalogs.set(registration, { silent, at: this.now(), models });
			}
			return models;
		} finally {
			listener?.dispose();
		}
	}

	/** Remembers a catalog with models; logs when a provider that had models answers with none, and when they return. */
	private recordCatalog(registration: ChatProviderRegistration, catalog: readonly vscode.LanguageModelChatInformation[]): readonly vscode.LanguageModelChatInformation[] {
		const health = this.health.get(registration) ?? {};
		const now = this.now();
		health.failureLoggedAt = undefined;
		if (catalog.length > 0) {
			if (health.emptiedAt !== undefined) {
				this.log?.("models.provider_restored", { provider: registration.id, models: catalog.length, afterMs: now - health.emptiedAt });
				health.emptiedAt = undefined;
			}
			health.lastGood = { models: [...catalog], at: now };
		} else if (health.lastGood) {
			// The provider decided (signed out, turned off): its models go, and the log says when.
			this.log?.("models.provider_emptied", { provider: registration.id, previous: health.lastGood.models.length });
			health.lastGood = undefined;
			health.emptiedAt = now;
		}
		this.health.set(registration, health);
		return catalog;
	}

	/** A failed read keeps the provider's last catalog while it is recent enough. */
	private fallbackCatalog(registration: ChatProviderRegistration, reason: unknown): readonly vscode.LanguageModelChatInformation[] {
		const health = this.health.get(registration) ?? {};
		const now = this.now();
		const stale = health.lastGood !== undefined && now - health.lastGood.at <= STALE_CATALOG_MAX_MS ? health.lastGood.models : undefined;
		if (health.failureLoggedAt === undefined || now - health.failureLoggedAt >= FAILURE_LOG_INTERVAL_MS) {
			const message = reason instanceof Error ? reason.message : String(reason);
			this.log?.("models.provider_failed", { provider: registration.id, message: message.slice(0, 300), stale: stale !== undefined, models: stale?.length ?? 0 });
			health.failureLoggedAt = now;
		}
		this.health.set(registration, health);
		return stale ?? [];
	}

	resolve(modelId: string): ChatProviderRegistration {
		const known = this.owners.get(modelId);
		if (known) { return known; }
		const matches = this.registrations.filter(registration => registration.ownsModel(modelId));
		if (matches.length !== 1) { throw new Error(matches.length ? `Ambiguous model provider: ${modelId}` : `No registered provider owns model: ${modelId}`); }
		return matches[0];
	}

	observeRequest(selected: ChatProviderRegistration, token: vscode.CancellationToken, conversationId?: unknown): void {
		if (token.isCancellationRequested) { return; }
		for (const registration of this.registrations) {
			if (registration !== selected) { void registration.onForeignRequest?.(conversationId).catch(() => undefined); }
		}
	}

	async abandonConversation(conversationId: string): Promise<void> {
		await Promise.allSettled(this.registrations.map(async registration => registration.abandonConversation?.(conversationId)));
	}

	dispose(): void { clearTimeout(this.announcing); for (const subscription of this.subscriptions) { subscription.dispose(); } this.owners.clear(); this.providerCatalogs.clear(); this.catalogs.clear(); this.health.clear(); this.changed.dispose(); }
}

function raceCancellation<T>(promise: Promise<T>, token: vscode.CancellationToken): Promise<T> {
	if (token.isCancellationRequested) { return Promise.reject(new vscode.CancellationError()); }
	return new Promise<T>((resolve, reject) => {
		const listener = token.onCancellationRequested(() => { listener.dispose(); reject(new vscode.CancellationError()); });
		promise.then(
			value => { listener.dispose(); if (token.isCancellationRequested) { reject(new vscode.CancellationError()); } else { resolve(value); } },
			error => { listener.dispose(); reject(error); }
		);
	});
}