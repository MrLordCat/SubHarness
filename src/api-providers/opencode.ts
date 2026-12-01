import type { ThinkingMode } from "../reasoning";
import type { LlamaCppModelInfo } from "../model-sources/source-routing";
import type { LimitMatch } from "../providers/limit-errors";

/**
 * OpenCode Console and OpenCode Go as an API profile.
 *
 * Verified 2026-12-01 against https://opencode.ai/docs/console/go/,
 * /docs/console/harnesses/ and /docs/console/api/inference/:
 * - Go serves every paid text model at https://opencode.ai/inference/go and
 *   pay-as-you-go Console at https://opencode.ai/inference; both answer the
 *   OpenAI Chat Completions path /openai/v1/chat/completions for every model
 *   and translate it for models whose own API is Responses or Messages.
 * - Other coding agents may use Go with a personal API key when they send a
 *   stable `x-opencode-session` per conversation (routing and prompt cache)
 *   and their own User-Agent instead of a generic SDK name.
 * - Free-tier models answer 403 outside OpenCode, so they are never offered.
 * - GET /inference/go/v1/usage reports the 5-hour, weekly and monthly meters.
 */
export const OPENCODE_GO_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
/** Models a profile offers unless `llamacpp.openCodeModels` says otherwise. */
export const DEFAULT_OPENCODE_MODELS: readonly string[] = ["deepseek-v4.1-flash"];

function inferencePath(serverUrl: string): string | undefined {
	try {
		const url = new URL(serverUrl);
		if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "opencode.ai") {
			return undefined;
		}
		return /^\/inference(?:\/|$)/i.test(url.pathname) ? url.pathname.toLowerCase() : undefined;
	} catch {
		return undefined;
	}
}

/** True for any OpenCode Console inference base, Go or pay-as-you-go. */
export function isOpenCodeBase(serverUrl: string): boolean {
	return inferencePath(serverUrl) !== undefined;
}

/** True for an OpenCode Go base (https://opencode.ai/inference/go/...). */
export function isOpenCodeGoBase(serverUrl: string): boolean {
	return /^\/inference\/go(?:\/|$)/.test(inferencePath(serverUrl) ?? "");
}

/**
 * Headers OpenCode asks other coding agents to send: the product's own
 * User-Agent and a session id that stays the same for one conversation.
 */
export function openCodeHeaders(userAgent: string, conversationId: string | undefined): Record<string, string> {
	const version = /\/(\d+\.\d+\.\d+[^\s]*)/.exec(userAgent)?.[1];
	const headers: Record<string, string> = {
		"User-Agent": version ? `SubHarness/${version} (${userAgent})` : `SubHarness (${userAgent})`,
	};
	const session = conversationId?.trim();
	if (session) {
		headers["x-opencode-session"] = `subharness-${session}`;
	}
	return headers;
}

/** The models of `llamacpp.openCodeModels`, lower-cased; an empty list offers every paid chat model. */
export function normalizeOpenCodeModelList(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [...DEFAULT_OPENCODE_MODELS];
	}
	return [...new Set(value
		.filter((item): item is string => typeof item === "string")
		.map(item => item.trim().toLowerCase())
		.filter(Boolean))];
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isFreeModel(item: Record<string, unknown>): boolean {
	const id = typeof item.id === "string" ? item.id.toLowerCase() : "";
	if (/(?:^|-)free$/.test(id)) {
		return true;
	}
	const go = record(item.go);
	if (go && "monthly_usage" in go && !record(go.monthly_usage)) {
		return true;
	}
	const text = record(record(item.cost)?.text);
	const input = record(text?.input)?.price;
	const output = record(text?.output)?.price;
	return input === 0 && output === 0;
}

/**
 * Reads one item of the OpenCode model list. Returns undefined for items
 * another client cannot use: decision and embedding models, free-tier models
 * and models without tool calling.
 */
export function parseOpenCodeCatalogItem(item: unknown): LlamaCppModelInfo | undefined {
	const model = record(item);
	const id = typeof model?.id === "string" ? model.id.trim() : "";
	if (!model || !id) {
		return undefined;
	}
	// The chat runs agents: a model must say it is a chat model with tool calling.
	if (model.type !== "chat") {
		return undefined;
	}
	const capabilities = record(model.capabilities);
	if (record(capabilities?.tools)?.supported !== true || isFreeModel(model)) {
		return undefined;
	}
	const limit = record(model.limit);
	const input = strings(record(model.modalities)?.input).map(kind => kind.toLowerCase());
	const reasoning = record(capabilities?.reasoning);
	const efforts = reasoning?.supported === false ? [] : strings(reasoning?.effort).map(effort => effort.toLowerCase());
	const name = typeof model.name === "string" && model.name.trim() ? model.name.trim() : undefined;
	return {
		id,
		...(name ? { displayName: name } : {}),
		...(positiveInt(limit?.context) ? { contextLength: positiveInt(limit?.context) } : {}),
		...(positiveInt(limit?.output) ? { maxOutputTokens: positiveInt(limit?.output) } : {}),
		...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
		capabilities: ["tools"],
		modalities: {
			vision: input.some(kind => kind === "image" || kind.startsWith("image/")),
			audio: input.some(kind => kind === "audio" || kind.startsWith("audio/")),
		},
	};
}

/** The usable models of an OpenCode model list response. */
export function parseOpenCodeCatalog(entries: readonly unknown[]): LlamaCppModelInfo[] {
	return entries.flatMap(item => parseOpenCodeCatalogItem(item) ?? []);
}

/** Whether a profile offers a model: an empty list offers them all. */
export function isOpenCodeModelOffered(modelId: string, offered: readonly string[]): boolean {
	return offered.length === 0 || offered.includes(modelId.trim().toLowerCase());
}

/**
 * The `reasoning_effort` to send for a model, from the levels its catalog
 * lists. A level the picker set and the model knows is sent as it is;
 * otherwise the thinking mode picks the nearest level. `auto` leaves the
 * model's default.
 */
export function pickOpenCodeReasoningEffort(
	requested: unknown,
	mode: ThinkingMode,
	efforts: readonly string[] | undefined
): string | undefined {
	if (!efforts || efforts.length === 0) {
		return undefined;
	}
	const raw = typeof requested === "string" ? requested.trim().toLowerCase() : "";
	if (raw && efforts.includes(raw)) {
		return raw;
	}
	const first = (...candidates: string[]) => candidates.find(candidate => efforts.includes(candidate));
	switch (mode) {
		case "off":
			return first("none", "minimal", "low");
		case "light":
			return first("low", "minimal", "medium", "high");
		case "balanced":
			return first("medium", "high", "low");
		case "deep":
			return first("max", "xhigh", "high");
		case "auto":
		default:
			return undefined;
	}
}

export interface OpenCodeUsageWindow {
	id: "rolling" | "weekly" | "monthly";
	label: string;
	usedPercent: number;
	limited: boolean;
	resetAt?: number;
}

const USAGE_WINDOWS: ReadonlyArray<{ id: OpenCodeUsageWindow["id"]; label: string }> = [
	{ id: "rolling", label: "5-hour" },
	{ id: "weekly", label: "Weekly" },
	{ id: "monthly", label: "Monthly" },
];

/** Parses the Go usage response: {usage: {rolling, weekly, monthly: {status, percent, resetsAt}}}. */
export function parseOpenCodeUsage(body: unknown): OpenCodeUsageWindow[] {
	const usage = record(record(body)?.usage);
	if (!usage) {
		return [];
	}
	return USAGE_WINDOWS.flatMap(({ id, label }) => {
		const meter = record(usage[id]);
		const percent = typeof meter?.percent === "number" && Number.isFinite(meter.percent) ? meter.percent : undefined;
		if (!meter || percent === undefined) {
			return [];
		}
		const resetAt = typeof meter.resetsAt === "string" ? Date.parse(meter.resetsAt) : Number.NaN;
		return [{
			id,
			label,
			usedPercent: Math.max(0, Math.min(100, percent)),
			limited: meter.status === "rate-limited",
			...(Number.isFinite(resetAt) ? { resetAt } : {}),
		}];
	});
}

/**
 * The window that blocks requests: the used-up window that resets last, as
 * a request needs every window to have room. Undefined while all have room.
 */
export function blockingOpenCodeWindow(windows: readonly OpenCodeUsageWindow[]): OpenCodeUsageWindow | undefined {
	return windows
		.filter(window => window.limited || window.usedPercent >= 100)
		.sort((left, right) => (right.resetAt ?? 0) - (left.resetAt ?? 0))[0];
}

/** The limit notice data of a used-up Go window. */
export function openCodeLimitMatch(window: OpenCodeUsageWindow): LimitMatch {
	return {
		provider: "opencode",
		window: window.id === "rolling" ? "5-hour" : window.id,
		...(window.resetAt !== undefined ? { resetAt: new Date(window.resetAt) } : {}),
		reason: "usage limit",
	};
}

export type OpenCodeUsageResult =
	| { ok: true; windows: OpenCodeUsageWindow[] }
	| { ok: false; status?: number; message: string };

/** Reads the Go usage meters with the profile's key. Never throws. */
export async function fetchOpenCodeUsage(
	apiKey: string,
	userAgent: string,
	fetchImplementation: typeof fetch = fetch,
	timeoutMs = 5_000
): Promise<OpenCodeUsageResult> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchImplementation(OPENCODE_GO_USAGE_URL, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${apiKey}`,
				Accept: "application/json",
				"User-Agent": openCodeHeaders(userAgent, undefined)["User-Agent"],
			},
			signal: controller.signal,
		});
		const body = await response.json().catch(() => undefined) as unknown;
		if (!response.ok) {
			const message = record(record(body)?.error)?.message;
			return {
				ok: false,
				status: response.status,
				message: typeof message === "string" && message.trim()
					? message.trim()
					: `OpenCode usage request failed: HTTP ${response.status}`,
			};
		}
		const windows = parseOpenCodeUsage(body);
		return windows.length > 0
			? { ok: true, windows }
			: { ok: false, status: response.status, message: "OpenCode returned no usage meters." };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	} finally {
		clearTimeout(timer);
	}
}
