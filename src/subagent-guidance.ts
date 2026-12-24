import { isLoopbackServerUrl, type ChatModelSource } from "./model-sources/source-routing";
import { isDeepSeekEndpoint } from "./transport/openai-http";

export type SubagentProvider = "local" | "deepseek" | "codex" | "claude" | "api";

/** Advertised catalog order, cheapest first; paid API profiles come last. */
const SUBAGENT_PROVIDER_ORDER: readonly SubagentProvider[] = ["local", "deepseek", "codex", "claude", "api"];

export interface SubagentModelProfile {
	id: string;
	label: string;
	provider: SubagentProvider;
	defaultEffort?: string;
	useWhen: string;
	availability?: "available" | "unavailable" | "unknown";
	availabilityReason?: string;
	availabilityCheckedAt?: number;
	unavailableUntil?: string;
	/** False keeps the model off the list until the user adds it, as paid per-use API models are. */
	defaultEnabled?: boolean;
	/** The reasoning level the user picked on the Subagents page; without it the runner picks one. */
	reasoning?: string;
}

/** What the user set for one subagent model on the Subagents page; settings are keyed by the model's label. */
export interface SubagentModelSetting {
	enabled?: boolean;
	useWhen?: string;
	reasoning?: string;
	/** The model's id when the entry was written: a provider that renames the model (a new build date) keeps the entry on it. */
	id?: string;
}

export type SubagentModelSettings = Readonly<Record<string, SubagentModelSetting>>;

/** A model the Subagents page lists, on the subagent list or not. */
export interface SubagentCandidate {
	/** The profile as subagents see it: the user's description and reasoning applied. */
	profile: SubagentModelProfile;
	enabled: boolean;
	/** On while the user has not decided: the newest Codex Luna and Terra and every model except paid API ones. */
	defaultEnabled: boolean;
	/** The provider's own description, which the reset button restores. */
	defaultUseWhen: string;
	/** The list is set by the user and this model came after the last change, so it waits to be added. */
	isNew: boolean;
}

const MAX_SETTING_LABEL_CHARS = 200;
const MAX_USE_WHEN_CHARS = 300;
const REASONING_LEVEL = /^[a-z][a-z0-9_-]{0,19}$/;

/** Reads llamacpp.subagents; malformed entries and fields are dropped. */
export function parseSubagentModelSettings(value: unknown): Record<string, SubagentModelSetting> {
	const settings: Record<string, SubagentModelSetting> = {};
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return settings;
	}
	for (const [label, raw] of Object.entries(value as Record<string, unknown>)) {
		if (!label.trim() || label.length > MAX_SETTING_LABEL_CHARS || typeof raw !== "object" || raw === null || Array.isArray(raw)) {
			continue;
		}
		const entry = raw as Record<string, unknown>;
		const setting: SubagentModelSetting = {};
		if (typeof entry.enabled === "boolean") {
			setting.enabled = entry.enabled;
		}
		const useWhen = typeof entry.useWhen === "string" ? normalizeUseWhen(entry.useWhen) : "";
		if (useWhen) {
			setting.useWhen = useWhen;
		}
		const reasoning = typeof entry.reasoning === "string" ? entry.reasoning.trim().toLowerCase() : "";
		if (REASONING_LEVEL.test(reasoning)) {
			setting.reasoning = reasoning;
		}
		if (Object.keys(setting).length > 0) {
			// The id only says which model the entry belongs to; alone it sets nothing.
			if (typeof entry.id === "string" && entry.id.trim() && entry.id.length <= 512) {
				setting.id = entry.id.trim();
			}
			settings[label] = setting;
		}
	}
	return settings;
}

/** One line without a closing period: the subagent tool lists it as `- "label": useWhen.` */
export function normalizeUseWhen(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, MAX_USE_WHEN_CHARS).replace(/[\s.]+$/, "");
}

/** A model name without its build number or date, e.g. "deepseek v4.1 flash (opencode)" for "DeepSeek V4.1 Flash 1017 (OpenCode)". */
function versionlessLabel(label: string): string {
	return label.toLowerCase().split(/\s+/).filter(token => token && !/^\d{3,8}$/.test(token)).join(" ");
}

/**
 * The settings keyed by the labels the catalogs use now. Settings are keyed by label, the name a
 * subagent is called by, but a provider can rename a model it updates (OpenCode's "DeepSeek V4.1
 * Flash 1017" gets a new date): an entry whose label no catalog lists moves to the model with its
 * stored id, or else to the one model whose name differs only by such a number. Entries that match
 * nothing stay under their label, and the Subagents page lists them as missing.
 */
export function resolveSubagentModelSettings(
	settings: SubagentModelSettings = modelSettings,
	profiles: readonly SubagentModelProfile[] = collectProfiles().map(entry => entry.profile)
): Record<string, SubagentModelSetting> {
	const labels = new Set(profiles.map(profile => profile.label));
	const resolved: Record<string, SubagentModelSetting> = {};
	const orphans: [string, SubagentModelSetting][] = [];
	for (const [label, setting] of Object.entries(settings)) {
		if (labels.has(label)) {
			resolved[label] = { ...setting };
		} else {
			orphans.push([label, setting]);
		}
	}
	for (const [label, setting] of orphans) {
		const byId = setting.id ? profiles.filter(profile => profile.id === setting.id) : [];
		const matches = byId.length > 0 ? byId : profiles.filter(profile => versionlessLabel(profile.label) === versionlessLabel(label));
		const target = matches.length === 1 && resolved[matches[0].label] === undefined ? matches[0] : undefined;
		if (target) {
			resolved[target.label] = { ...setting, id: target.id };
		} else {
			resolved[label] = { ...setting };
		}
	}
	return resolved;
}

/** Once the user has added or removed a model the list is explicit: a model nobody added stays off. */
export function subagentListConfigured(settings: SubagentModelSettings = modelSettings): boolean {
	return Object.values(settings).some(setting => typeof setting.enabled === "boolean");
}

let modelSettings: SubagentModelSettings = {};

/** The user's llamacpp.subagents; listeners hear about a change like a catalog update. */
export function setSubagentModelSettings(value: unknown): void {
	const next = parseSubagentModelSettings(value);
	if (JSON.stringify(next) === JSON.stringify(modelSettings)) {
		return;
	}
	modelSettings = next;
	notifyListeners();
}

export function subagentModelSettings(): SubagentModelSettings {
	return modelSettings;
}

/** One change from the Subagents page; null resets a field to the provider's default. */
export interface SubagentModelChange {
	label: string;
	enabled?: boolean;
	useWhen?: string | null;
	reasoning?: string | null;
	/** Drop everything set for the label, for a model no catalog lists any more. */
	forget?: boolean;
}

/**
 * The settings after one change. The first change writes the current on/off state of every listed model,
 * so adding or removing one model does not switch the others off.
 */
export function applySubagentModelChange(
	settings: SubagentModelSettings,
	candidates: readonly SubagentCandidate[],
	change: SubagentModelChange
): Record<string, SubagentModelSetting> {
	// Written under the labels the catalogs use now, so an entry of a renamed model moves to its new name.
	const next = resolveSubagentModelSettings(settings, candidates.map(candidate => candidate.profile));
	const idOf = (label: string): string | undefined => candidates.find(candidate => candidate.profile.label === label)?.profile.id;
	if (change.enabled !== undefined && !subagentListConfigured(settings)) {
		for (const candidate of candidates) {
			next[candidate.profile.label] = { ...next[candidate.profile.label], enabled: candidate.enabled, id: candidate.profile.id };
		}
	}
	const label = change.label;
	if (change.forget) {
		delete next[label];
		return next;
	}
	const entry: SubagentModelSetting = { ...next[label] };
	if (change.enabled !== undefined) {
		entry.enabled = change.enabled;
	}
	if (change.useWhen !== undefined) {
		const text = change.useWhen === null ? "" : normalizeUseWhen(change.useWhen);
		const own = candidates.find(candidate => candidate.profile.label === label)?.defaultUseWhen;
		if (text && text !== normalizeUseWhen(own ?? "")) {
			entry.useWhen = text;
		} else {
			delete entry.useWhen;
		}
	}
	if (change.reasoning !== undefined) {
		const level = change.reasoning?.trim().toLowerCase() ?? "";
		if (REASONING_LEVEL.test(level)) {
			entry.reasoning = level;
		} else {
			delete entry.reasoning;
		}
	}
	const id = idOf(label);
	delete entry.id;
	if (Object.keys(entry).length > 0) {
		next[label] = id ? { ...entry, id } : entry;
	} else {
		delete next[label];
	}
	return next;
}

/** Subagent group of an HTTP model source: self-hosted llama.cpp servers are local, DeepSeek is its own tier, other API profiles (Cursor, gateways) are paid per use. */
export function subagentProviderForSource(source: Pick<ChatModelSource, "protocol" | "serverUrl" | "llamaCppCompat"> & { key?: string }): "local" | "deepseek" | "api" {
	// The shared nodividin model runs llama.cpp on someone else's GPUs: not this machine's model.
	if (source.key === "nodividin") {
		return "api";
	}
	if (source.protocol === "deepseek" || isDeepSeekEndpoint(source.serverUrl)) {
		return "deepseek";
	}
	if (source.protocol === "llamacpp" || source.llamaCppCompat === true || isLoopbackServerUrl(source.serverUrl)) {
		return "local";
	}
	return "api";
}

/** One provider scope, a Codex account for example; scopes with a lower priority are tried first. */
interface ScopedCatalog {
	priority: number;
	profiles: SubagentModelProfile[];
	/** Ids on the list while the user has not decided; for Codex only the newest Luna and Terra. */
	defaultOn: ReadonlySet<string>;
}

const catalogs = new Map<SubagentProvider, Map<string, ScopedCatalog>>();
const modelProfileListeners = new Set<() => void>();

/** Subscribe to catalog updates. */
export function onSubagentModelProfilesChanged(listener: () => void): { dispose(): void } {
	modelProfileListeners.add(listener);
	return { dispose: () => { modelProfileListeners.delete(listener); } };
}

/** Codex subagent roles: Luna, the fast affordable model, takes small steps; Terra takes larger ones. */
export type CodexSubagentRole = "luna" | "terra";

/** Only the Codex 6.x family is used; 5.x models are never subagents. */
const CODEX_SUBAGENT_MODEL = /^gpt-(6(?:\.\d+)*)-(luna|terra)$/i;

function bareModelId(id: string): string {
	return (id.split("::").at(-1) ?? id).toLowerCase();
}

/** The subagent role of a 6.x Codex model; Sol, 5.x and every other Codex model have none and are never subagents. */
export function codexSubagentRole(modelId: string): CodexSubagentRole | undefined {
	return CODEX_SUBAGENT_MODEL.exec(bareModelId(modelId))?.[2].toLowerCase() as CodexSubagentRole | undefined;
}

/** "gpt-6.1-terra" → [6, 1]; compared part by part, so 6.1 is newer than 6. */
function codexModelVersion(modelId: string): number[] {
	return (CODEX_SUBAGENT_MODEL.exec(bareModelId(modelId))?.[1] ?? "0").split(".").map(Number);
}

function compareVersions(left: readonly number[], right: readonly number[]): number {
	for (let index = 0; index < Math.max(left.length, right.length); index++) {
		const diff = (left[index] ?? 0) - (right[index] ?? 0);
		if (diff !== 0) {
			return diff;
		}
	}
	return 0;
}

/** What the subagent list says a Codex model is for. */
export function codexSubagentUseWhen(modelId: string): string {
	switch (codexSubagentRole(modelId)) {
		case "luna":
			return "Fast and affordable: small, well-defined steps such as an edit in one or two files, a code search, a routine check or a test run";
		case "terra":
			return "Larger multi-step steps: a change across several files with its tests, a refactoring or a feature step";
		default:
			return "Use for repository-wide, multi-step coding or high-confidence verification";
	}
}

/**
 * The Codex models on the subagent list by default: the newest 6.x Luna and newest 6.x Terra. Older versions,
 * 5.x, Sol and the other models stay off until the user adds them on the Subagents page.
 */
function newestCodexSubagents(profiles: readonly SubagentModelProfile[]): SubagentModelProfile[] {
	const newest = new Map<CodexSubagentRole, SubagentModelProfile>();
	for (const profile of profiles) {
		const role = codexSubagentRole(profile.id);
		const current = role ? newest.get(role) : undefined;
		if (role && (!current || compareVersions(codexModelVersion(profile.id), codexModelVersion(current.id)) > 0)) {
			newest.set(role, profile);
		}
	}
	return [...newest.values()];
}

/**
 * Codex passes its account id so two ChatGPT accounts keep their own subagents;
 * without a scope the call replaces every scope of the provider. Accounts list
 * the same models under the same labels, and the priority decides which
 * account a subagent tries first.
 */
export function setSubagentModelProfiles(
	provider: SubagentProvider,
	profiles: readonly SubagentModelProfile[],
	scope?: string,
	priority = 0
): void {
	updateSubagentModelProfiles(provider, profiles, scope, priority);
	logListChange(`${provider}${scope ? `:${scope}` : ""}`);
	notifyListeners();
}

let listLog: ((event: string, data: Record<string, unknown>) => void) | undefined;
let listedLabels: ReadonlySet<string> | undefined;

/** Logs each change of the subagent list, so a model that drops off it can be traced to the catalog that dropped it. */
export function setSubagentListLogger(log: ((event: string, data: Record<string, unknown>) => void) | undefined): void {
	listLog = log;
	listedLabels = undefined;
}

function logListChange(catalog: string): void {
	if (!listLog) {
		return;
	}
	const current = new Set(getSubagentModelProfiles().map(profile => profile.label));
	const previous = listedLabels;
	listedLabels = current;
	if (!previous) {
		return;
	}
	const added = [...current].filter(label => !previous.has(label));
	const removed = [...previous].filter(label => !current.has(label));
	if (added.length > 0 || removed.length > 0) {
		listLog("subagents.list_changed", { catalog, added, removed, listed: current.size });
	}
}

function notifyListeners(): void {
	for (const listener of modelProfileListeners) {
		try { listener(); } catch { /* One listener must not block the others. */ }
	}
}

function updateSubagentModelProfiles(provider: SubagentProvider, profiles: readonly SubagentModelProfile[], scope: string | undefined, priority: number): void {
	// Every model is kept so the user can add it; Codex starts with only its newest Luna and Terra on.
	const unique = new Map(profiles.map(profile => [profile.id, profile]));
	const newestCodex = provider === "codex" ? new Set(newestCodexSubagents([...unique.values()]).map(profile => profile.id)) : undefined;
	const defaultOn = new Set([...unique.values()]
		.filter(profile => profile.defaultEnabled !== false && (newestCodex?.has(profile.id) ?? true))
		.map(profile => profile.id));
	const sorted = [...unique.values()].sort((left, right) => {
		if (provider === "codex") {
			// Luna, the cheaper model for small steps, comes before Terra; the models nobody added come last.
			const tier = (id: string): number => codexSubagentRole(id) === "luna" ? 0 : codexSubagentRole(id) === "terra" ? 1 : 2;
			const tierDiff = tier(left.id) - tier(right.id);
			if (tierDiff !== 0) { return tierDiff; }
		}
		return left.label.localeCompare(right.label);
	});

	if (scope === undefined) {
		if (sorted.length === 0) {
			catalogs.delete(provider);
		} else {
			catalogs.set(provider, new Map([["", { priority, profiles: sorted, defaultOn }]]));
		}
		return;
	}

	let scopes = catalogs.get(provider);
	if (sorted.length === 0) {
		scopes?.delete(scope);
		if (scopes?.size === 0) {
			catalogs.delete(provider);
		}
		return;
	}
	if (!scopes) {
		scopes = new Map();
		catalogs.set(provider, scopes);
	}
	scopes.set(scope, { priority, profiles: sorted, defaultOn });
}

/** Every catalog model, each label once, with whether it is on the list by default. */
function collectProfiles(): { profile: SubagentModelProfile; defaultOn: boolean }[] {
	// A subagent is selected by label, so each label is listed once. API catalogs can expose the
	// same display name twice (two Cursor ids named "Auto"): the first one stays. Codex accounts
	// share the labels of their models: the account tried first stays unless its limit is used up
	// and a later account's is not, so a second subscription stands in for the first.
	const indexByLabel = new Map<string, number>();
	const entries: { profile: SubagentModelProfile; defaultOn: boolean }[] = [];
	for (const provider of SUBAGENT_PROVIDER_ORDER) {
		const scopes = [...(catalogs.get(provider)?.entries() ?? [])].sort(([left, a], [right, b]) => {
			if (a.priority !== b.priority) { return a.priority - b.priority; }
			if (left === "") { return right === "" ? 0 : -1; }
			if (right === "") { return 1; }
			return left.localeCompare(right);
		});
		for (const [, catalog] of scopes) {
			for (const profile of catalog.profiles) {
				const entry = { profile, defaultOn: catalog.defaultOn.has(profile.id) };
				const index = indexByLabel.get(profile.label);
				if (index === undefined) {
					indexByLabel.set(profile.label, entries.length);
					entries.push(entry);
				} else if (entries[index].profile.availability === "unavailable" && profile.availability !== "unavailable") {
					entries[index] = entry;
				}
			}
		}
	}
	return entries;
}

/** Every model the Subagents page lists, on the list or not, with the user's settings applied. */
export function getSubagentCandidates(settings: SubagentModelSettings = modelSettings): SubagentCandidate[] {
	const configured = subagentListConfigured(settings);
	const entries = collectProfiles();
	const resolved = resolveSubagentModelSettings(settings, entries.map(entry => entry.profile));
	return entries.map(({ profile, defaultOn }) => {
		const setting = resolved[profile.label];
		const decided = typeof setting?.enabled === "boolean";
		const adjusted = setting?.useWhen || setting?.reasoning
			? { ...profile, ...(setting.useWhen ? { useWhen: setting.useWhen } : {}), ...(setting.reasoning ? { reasoning: setting.reasoning } : {}) }
			: profile;
		return {
			profile: adjusted,
			enabled: decided ? setting.enabled === true : !configured && defaultOn,
			defaultEnabled: defaultOn,
			defaultUseWhen: profile.useWhen,
			isNew: configured && !decided,
		};
	});
}

/** The subagent list: the models the user keeps on it, or the default ones until the user changes it. */
export function getSubagentModelProfiles(): SubagentModelProfile[] {
	return getSubagentCandidates().filter(candidate => candidate.enabled).map(candidate => candidate.profile);
}

/** The reasoning level the user picked for the model a subagent runs on; any account's copy of it counts. */
export function subagentReasoningSetting(modelId: string): string | undefined {
	const own = [...catalogs.values()]
		.flatMap(scopes => [...scopes.values()].flatMap(catalog => catalog.profiles))
		.find(profile => profile.id === modelId);
	return own ? resolveSubagentModelSettings()[own.label]?.reasoning : undefined;
}

/** Profiles a subagent may start with now; exhausted subscriptions are left out. */
export function availableSubagentModelProfiles(): SubagentModelProfile[] {
	return getSubagentModelProfiles().filter(profile => profile.availability !== "unavailable");
}

/** Listed models whose limit is used up on every account that offers them; a call to one is answered at once. */
export function unavailableSubagentModelProfiles(): SubagentModelProfile[] {
	return getSubagentModelProfiles().filter(profile => profile.availability === "unavailable");
}

/** The profile of an open subagent's model when its limit is used up and no other account can take it over. */
export function blockedSubagentModel(modelId: string): SubagentModelProfile | undefined {
	const own = [...catalogs.values()]
		.flatMap(scopes => [...scopes.values()].flatMap(catalog => catalog.profiles))
		.find(profile => profile.id === modelId);
	return own?.availability === "unavailable" && !subagentStandIn(modelId) ? own : undefined;
}

/**
 * The model an open subagent moves to when the subscription of its own model is used up or
 * gone: the available model listed under the same label, that is the same Codex model of
 * another account. Undefined while the own model is available or nothing can stand in.
 */
export function subagentStandIn(modelId: string): string | undefined {
	const own = [...catalogs.values()]
		.flatMap(scopes => [...scopes.values()].flatMap(catalog => catalog.profiles))
		.find(profile => profile.id === modelId);
	const slug = bareModelId(modelId);
	if (own) {
		return own.availability === "unavailable"
			? availableSubagentModelProfiles().find(profile => profile.id !== modelId && (own.provider === "claude"
				? profile.provider === "claude" && bareModelId(profile.id) === slug
				: profile.label === own.label))?.id
			: undefined;
	}
	// The account dropped its catalog: find the same model on another account.
	if (modelId.startsWith("claude::")) {
		return availableSubagentModelProfiles().find(profile => profile.provider === "claude" && bareModelId(profile.id) === slug)?.id;
	}
	return modelId.startsWith("codex::")
		? availableSubagentModelProfiles().find(profile => profile.provider === "codex" && bareModelId(profile.id) === slug)?.id
		: undefined;
}



