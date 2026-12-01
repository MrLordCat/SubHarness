import { randomUUID } from "node:crypto";
import { AsyncResourceCache } from "../providers/async-resource-cache";
import * as vscode from "vscode";

import { resolveSharedContextLimit } from "../context/provider-handoff";
import {
	normalizeServerUrl,
	type ApiRequestProtocol,
	type ChatModelSource,
} from "../model-sources/source-routing";
import { isCursorCloudAgentBase } from "../transport/openai-http";
import { isOpenCodeBase, isOpenCodeGoBase } from "./opencode";
import {
	fetchApiProviderBalance,
	type ApiProviderBalanceInfo,
} from "./balance";

const API_PROVIDER_STORAGE_KEY = "llamacpp.apiProviders.v1";
const API_PROVIDER_SECRET_PREFIX = "llamacpp.apiProvider.";
const CURSOR_BUDGET_USERS_STORAGE_KEY = "llamacpp.cursorBudgetUsers.v1";

export function apiProviderSecretKey(id: string): string {
	return `${API_PROVIDER_SECRET_PREFIX}${id}.apiKey`;
}

/** Cursor runs as a native agent, so it shares the Codex/Claude/Coco working context. */
export function isCursorApiProfile(profile: { protocol?: ApiRequestProtocol; baseUrl: string }): boolean {
	return profile.protocol === "cursor" || isCursorCloudAgentBase(profile.baseUrl);
}

/**
 * Profiles whose working context is the shared one of Codex, Claude and Coco
 * instead of their own slider: Cursor, a native agent, and OpenCode, a
 * subscription used for the same agent work.
 */
export function followsSharedContext(profile: { protocol?: ApiRequestProtocol; baseUrl: string }): boolean {
	return isCursorApiProfile(profile) || isOpenCodeBase(profile.baseUrl);
}

// Legacy credentials are only removed when their profile is deleted.
function cursorBudgetAdminSecretKey(id: string): string { return `${API_PROVIDER_SECRET_PREFIX}${id}.cursorAdminApiKey`; }

export const API_PROVIDER_CONTEXT_MIN = 4_096;
export const API_PROVIDER_CONTEXT_MAX = 1_048_576;
export const DEFAULT_API_PROVIDER_CONTEXT = 131_072;

export type ApiProviderFamily =
	| "auto"
	| "openai"
	| "deepseek"
	| "qwen"
	| "llama"
	| "mistral"
	| "gemma"
	| "phi";

export interface ApiProviderProfile {
	id: string;
	name: string;
	baseUrl: string;
	protocol: ApiRequestProtocol;
	family: ApiProviderFamily;
	/** User-selected working context; absent means automatic. */
	contextLength?: number;
	/**
	 * Send llama.cpp-only request fields through this endpoint. Needed when a
	 * llama.cpp server is reached through an OpenAI-compatible gateway: the
	 * protocol stays `openai`, but `enable_thinking` must still be sent or the
	 * model produces no reasoning at all.
	 */
	llamaCppCompat: boolean;
	enabled: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface ApiProviderSummary extends ApiProviderProfile {
	hasApiKey: boolean;
	maximumContextLength?: number;
	contextMaximumReported?: boolean;
}

export interface ApiProviderDraft {
	id?: string;
	name: string;
	baseUrl: string;
	protocol?: ApiRequestProtocol;
	family?: ApiProviderFamily;
	contextLength?: number;
	llamaCppCompat?: boolean;
	enabled?: boolean;
}

export interface ApiProviderSecretUpdate {
	apiKey?: string;
	clearApiKey?: boolean;
}

/** Enabled profile summary for Quick Access, enriched with balance info. */
export interface QuickAccessApiProvider {
	id: string;
	name: string;
	baseUrl: string;
	protocol: ApiRequestProtocol;
	contextLength?: number;
	maximumContextLength?: number;
	contextMaximumReported?: boolean;
	llamaCppCompat: boolean;
	enabled: boolean;
	hasApiKey: boolean;
	balance?: ApiProviderBalanceInfo;
	balanceUpdating?: boolean;
}

const PROTOCOLS = new Set<ApiRequestProtocol>(["openai", "deepseek", "llamacpp", "cursor"]);
const FAMILIES = new Set<ApiProviderFamily>([
	"auto",
	"openai",
	"deepseek",
	"qwen",
	"llama",
	"mistral",
	"gemma",
	"phi",
]);

function normalizeId(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const normalized = value.trim().toLowerCase();
	return /^[a-z0-9][a-z0-9-]{5,63}$/.test(normalized) ? normalized : undefined;
}

function normalizeName(value: unknown): string {
	const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
	if (!normalized) {
		throw new Error("Provider name is required.");
	}
	if (normalized.length > 80) {
		throw new Error("Provider name must be 80 characters or fewer.");
	}
	return normalized;
}

function normalizeBaseUrl(value: unknown): string {
	const candidate = String(value ?? "").trim();
	let parsed: URL;
	try {
		parsed = new URL(candidate);
	} catch {
		throw new Error("Base URL must be a valid http:// or https:// URL.");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("Base URL must use http:// or https://.");
	}
	if (parsed.username || parsed.password) {
		throw new Error("Credentials are not allowed in the Base URL.");
	}
	if (parsed.search || parsed.hash) {
		throw new Error("Base URL cannot contain a query string or fragment.");
	}
	return normalizeServerUrl(parsed.toString());
}

function normalizeProtocol(value: unknown, baseUrl?: unknown): ApiRequestProtocol {
	// Existing Cursor profiles retain their id and SecretStorage key.
	if (typeof baseUrl === "string" && isCursorCloudAgentBase(baseUrl)) { return "cursor"; }
	return typeof value === "string" && PROTOCOLS.has(value as ApiRequestProtocol)
		? value as ApiRequestProtocol
		: "openai";
}

function normalizeFamily(value: unknown): ApiProviderFamily {
	return typeof value === "string" && FAMILIES.has(value as ApiProviderFamily)
		? value as ApiProviderFamily
		: "auto";
}

function normalizeContextLength(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number | undefined {
	if (value === undefined || value === null || value === "") { return undefined; }
	const parsed = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(parsed)) {
		return undefined;
	}
	return Math.max(
		API_PROVIDER_CONTEXT_MIN,
		Math.min(maximum, Math.round(parsed))
	);
}

function normalizeStoredProfile(value: unknown): ApiProviderProfile | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	const id = normalizeId(record.id);
	if (!id) {
		return undefined;
	}
	try {
		const now = new Date().toISOString();
		return {
			id,
			name: normalizeName(record.name),
			baseUrl: normalizeBaseUrl(record.baseUrl),
						protocol: normalizeProtocol(record.protocol, record.baseUrl),
			family: normalizeFamily(record.family),
			contextLength: normalizeContextLength(record.contextLength),
			llamaCppCompat: record.llamaCppCompat === true,
			enabled: record.enabled !== false,
			createdAt: typeof record.createdAt === "string" ? record.createdAt : now,
			updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : now,
		};
	} catch {
		return undefined;
	}
}

export class ApiProviderService implements vscode.Disposable {
	private readonly _onDidChange = new vscode.EventEmitter<void>();
	readonly onDidChange = this._onDidChange.event;
	private readonly _onDidChangeContext = new vscode.EventEmitter<void>();
	readonly onDidChangeContext = this._onDidChangeContext.event;
	private readonly _onDidChangeBalance = new vscode.EventEmitter<void>();
	readonly onDidChangeBalance = this._onDidChangeBalance.event;
	private readonly contextMaxima = new Map<string, { maximumContextLength: number; contextMaximumReported: boolean }>();
	private readonly catalogLoads = new Map<string, number>();

	/** Last time an authenticated model catalog loaded for `api-<id>`; proof the source is reachable. */
	catalogLoadedAt(sourceKey: string): number | undefined {
		return sourceKey.startsWith("api-") ? this.catalogLoads.get(sourceKey.slice(4)) : undefined;
	}

	recordContextMaximum(sourceKey: string, maximum: number, reported: boolean): void {
		if (!sourceKey.startsWith("api-") || !Number.isFinite(maximum)) { return; }
		const id = sourceKey.slice(4);
		if (!this.get(id)) { return; }
		const maximumContextLength = normalizeContextLength(maximum)!;
		const previous = this.contextMaxima.get(id);
		const firstLoad = !this.catalogLoads.has(id);
		this.catalogLoads.set(id, Date.now());
		if (!firstLoad && previous?.maximumContextLength === maximumContextLength && previous.contextMaximumReported === reported) { return; }
		this.contextMaxima.set(id, { maximumContextLength, contextMaximumReported: reported });
		this._onDidChangeContext.fire();
	}

	async setWorkingContextLength(id: string, value: number | null): Promise<void> {
		const profiles = this.list();
		const profile = profiles.find(candidate => candidate.id === id);
		if (!profile) { throw new Error("The API provider no longer exists."); }
		if (value !== null && (!Number.isFinite(value) || value < API_PROVIDER_CONTEXT_MIN)) {
			throw new Error("Working context must be a finite token count.");
		}
		const maximum = this.contextMaxima.get(id)?.maximumContextLength ?? API_PROVIDER_CONTEXT_MAX;
		profile.contextLength = value === null ? undefined : normalizeContextLength(value, maximum);
		profile.updatedAt = new Date().toISOString();
		await this.state.update(API_PROVIDER_STORAGE_KEY, profiles);
		this._onDidChange.fire();
	}

	constructor(
		private readonly state: vscode.Memento,
		private readonly secrets: vscode.SecretStorage,
		private readonly userAgent = "llama-vscode-chat"
	) {}

	get count(): number {
		return this.list().length;
	}

	get enabledCount(): number {
		return this.list().filter(profile => profile.enabled).length;
	}

	private readonly balances = new AsyncResourceCache<ApiProviderBalanceInfo>(() => Date.now());
	private readonly backgroundBalances = new Map<string, Promise<void>>();
	private readonly backgroundBalanceChecks = new Map<string, number>();

	private invalidateBalance(id: string): void {
		this.balances.invalidate(id);
		this.backgroundBalances.delete(id);
		this.backgroundBalanceChecks.delete(id);
	}

	private refreshBalanceInBackground(id: string, ttlMs: number): void {
		if (this.balances.peek(id, ttlMs) || this.backgroundBalances.has(id)) { return; }
		const checkedAt = this.backgroundBalanceChecks.get(id);
		if (checkedAt !== undefined && Date.now() - checkedAt < ttlMs) { return; }
		this.backgroundBalanceChecks.set(id, Date.now());
		const pending = this.getBalanceInfo(id).then(() => undefined, () => undefined).finally(() => {
			if (this.backgroundBalances.get(id) !== pending) { return; }
			this.backgroundBalances.delete(id);
			this._onDidChangeBalance.fire();
		});
		this.backgroundBalances.set(id, pending);
	}

	async refreshBalance(id: string): Promise<ApiProviderBalanceInfo | undefined> {
		const info = await this.getBalanceInfo(id, true);
		this._onDidChangeBalance.fire();
		return info;
	}

	/**
	 * Balance/usage info for a profile, fetched from provider-specific
	 * endpoints and cached for 60 seconds (like the DeepSeek balance).
	 */
	async getBalanceInfo(id: string, force = false): Promise<ApiProviderBalanceInfo | undefined> {
		const profile = this.get(id);
		if (!profile || !profile.enabled || profile.protocol === "cursor" || isCursorCloudAgentBase(profile.baseUrl)) {
			return undefined;
		}
		return this.balances.get(id, async () => {
			const apiKey = await this.getApiKey(id);
			if (!apiKey) {
				return undefined;
			}
			return fetchApiProviderBalance(profile.baseUrl, apiKey, this.userAgent);
		}, { ttlMs: 60_000, force });
	}

	private subscriptionProfiles(): ApiProviderProfile[] {
		return this.list().filter(profile => profile.enabled && isOpenCodeGoBase(profile.baseUrl));
	}

	/**
	 * Subscription limits of API profiles (OpenCode Go) for the chat's limits
	 * popup, from the cached usage. A missing or stale value loads in the
	 * background and publishes onDidChangeBalance when it arrives.
	 */
	subscriptionQuotas(): Array<{ provider: string; plan: string; windows: NonNullable<ApiProviderBalanceInfo["quotaWindows"]> }> {
		return this.subscriptionProfiles().flatMap(profile => {
			this.refreshBalanceInBackground(profile.id, 60_000);
			const windows = this.balances.peek(profile.id)?.quotaWindows;
			return windows && windows.length > 0 ? [{ provider: profile.name, plan: "Go", windows }] : [];
		});
	}

	/** Reloads the subscription usage now; the chat asks for it when its limits popup opens. */
	async refreshSubscriptionQuotas(): Promise<void> {
		const profiles = this.subscriptionProfiles();
		if (profiles.length === 0) {
			return;
		}
		await Promise.allSettled(profiles.map(profile => this.getBalanceInfo(profile.id, true)));
		this._onDidChangeBalance.fire();
	}

	/** Tree rendering uses cached balances; background loads publish a separate update. */
	async quickAccessApiProviders(refreshBalances = true): Promise<QuickAccessApiProvider[]> {
		const summaries = await this.listSummaries();
		return Promise.all(summaries
			.filter(profile => profile.enabled)
			.map(async profile => {
								const supportsBalance = profile.protocol !== "cursor" && !isCursorCloudAgentBase(profile.baseUrl);
								if (!refreshBalances && supportsBalance) { this.refreshBalanceInBackground(profile.id, 60_000); }
				return {
				id: profile.id,
				name: profile.name,
				baseUrl: profile.baseUrl,
				protocol: profile.protocol,
				contextLength: profile.contextLength,
				...this.contextMaxima.get(profile.id),
				llamaCppCompat: profile.llamaCppCompat,
				enabled: profile.enabled,
				hasApiKey: profile.hasApiKey,
								balance: supportsBalance ? (refreshBalances ? await this.getBalanceInfo(profile.id) : this.balances.peek(profile.id)) : undefined,
								balanceUpdating: supportsBalance && !refreshBalances && this.backgroundBalances.has(profile.id),
			};
			}));
	}

	list(): ApiProviderProfile[] {
		const stored = this.state.get<unknown[]>(API_PROVIDER_STORAGE_KEY, []);
		if (!Array.isArray(stored)) {
			return [];
		}
		return stored
			.map(normalizeStoredProfile)
			.filter((profile): profile is ApiProviderProfile => profile !== undefined)
			.sort((left, right) => left.name.localeCompare(right.name));
	}

	get(id: string): ApiProviderProfile | undefined {
		return this.list().find(profile => profile.id === id);
	}

	async listSummaries(): Promise<ApiProviderSummary[]> {
		const profiles = this.list();
		return Promise.all(profiles.map(async profile => ({
			...profile,
			...this.contextMaxima.get(profile.id),
			hasApiKey: Boolean(await this.secrets.get(this.secretKey(profile.id))),
		})));
	}

	async getModelSources(): Promise<ChatModelSource[]> {
		const enabled = this.list().filter(profile => profile.enabled);
		return Promise.all(enabled.map(async profile => ({
			key: `api-${profile.id}`,
			label: profile.name,
			serverUrl: profile.baseUrl,
			apiKey: await this.secrets.get(this.secretKey(profile.id)),
			familyOverride: profile.family,
			workingContextLength: followsSharedContext(profile) ? resolveSharedContextLimit() : profile.contextLength,
			contextLengthFallback: DEFAULT_API_PROVIDER_CONTEXT,
			protocol: profile.protocol,
			llamaCppCompat: profile.llamaCppCompat,
		})));
	}

	async upsert(
		draft: ApiProviderDraft,
		secretUpdate: ApiProviderSecretUpdate = {}
	): Promise<ApiProviderProfile> {
		const profiles = this.list();
		const requestedId = normalizeId(draft.id);
		const existingIndex = requestedId
			? profiles.findIndex(profile => profile.id === requestedId)
			: -1;
		if (requestedId && existingIndex < 0) {
			throw new Error("The API provider no longer exists. Refresh the manager and try again.");
		}
		const existing = existingIndex >= 0 ? profiles[existingIndex] : undefined;
		const now = new Date().toISOString();
		const profile: ApiProviderProfile = {
			id: existing?.id ?? randomUUID(),
			name: normalizeName(draft.name),
			baseUrl: normalizeBaseUrl(draft.baseUrl),
					protocol: normalizeProtocol(draft.protocol, draft.baseUrl),
			family: normalizeFamily(draft.family),
			contextLength: draft.contextLength === undefined ? existing?.contextLength : normalizeContextLength(draft.contextLength),
			llamaCppCompat: draft.llamaCppCompat === true,
			enabled: draft.enabled !== false,
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
		};

		const duplicate = profiles.find(candidate =>
			candidate.id !== profile.id
			&& candidate.name.toLocaleLowerCase() === profile.name.toLocaleLowerCase()
		);
		if (duplicate) {
			throw new Error(`An API provider named "${profile.name}" already exists.`);
		}

		if (existingIndex >= 0) {
			profiles.splice(existingIndex, 1, profile);
		} else {
			profiles.push(profile);
		}
		await this.state.update(API_PROVIDER_STORAGE_KEY, profiles);

		const apiKey = secretUpdate.apiKey?.trim();
		if (apiKey) {
			await this.secrets.store(this.secretKey(profile.id), apiKey);
		} else if (secretUpdate.clearApiKey) {
			await this.secrets.delete(this.secretKey(profile.id));
		}
		this.invalidateBalance(profile.id);
		if (!existing || existing.baseUrl !== profile.baseUrl || existing.family !== profile.family) {
			this.contextMaxima.delete(profile.id);
		}

		this._onDidChange.fire();
		return profile;
	}

	async setEnabled(id: string, enabled: boolean): Promise<void> {
		const profile = this.get(id);
		if (!profile) {
			throw new Error("The API provider no longer exists.");
		}
		await this.upsert({ ...profile, enabled });
	}

	async remove(id: string): Promise<boolean> {
		const profiles = this.list();
		const next = profiles.filter(profile => profile.id !== id);
		if (next.length === profiles.length) {
			return false;
		}
		await this.state.update(API_PROVIDER_STORAGE_KEY, next);
		await this.secrets.delete(this.secretKey(id));
		await this.secrets.delete(cursorBudgetAdminSecretKey(id));
		const budgetUsers = { ...this.state.get<Record<string, string>>(CURSOR_BUDGET_USERS_STORAGE_KEY, {}) };
		delete budgetUsers[id]; await this.state.update(CURSOR_BUDGET_USERS_STORAGE_KEY, budgetUsers);
		this.invalidateBalance(id);
		this.contextMaxima.delete(id);
		this._onDidChange.fire();
		return true;
	}

	dispose(): void {
		this.backgroundBalances.clear(); this.backgroundBalanceChecks.clear();
		this.balances.clear();
		this._onDidChange.dispose();
		this._onDidChangeContext.dispose();
		this._onDidChangeBalance.dispose();
	}

	private secretKey(id: string): string {
		return apiProviderSecretKey(id);
	}

	/** The saved API key for a profile, or undefined when none is stored. */
	async getApiKey(id: string): Promise<string | undefined> {
		return this.secrets.get(this.secretKey(id));
	}

}
