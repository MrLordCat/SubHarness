import {
        getOpenAiApiRoot,
        isCloudflareWorkersAiBase,
        isCursorCloudAgentBase,
} from "../transport/openai-http";
import type { ProviderUsage } from "../providers/provider-snapshot";
import {
        blockingOpenCodeWindow,
        fetchOpenCodeUsage,
        isOpenCodeBase,
        isOpenCodeGoBase,
        type OpenCodeUsageWindow,
} from "./opencode";

/**
 * Human-readable balance/usage info for a custom API provider, fetched from
 * provider-specific endpoints:
 *  - Cursor: no balance integration; chat credentials do not grant Admin API access.
 *  - OpenRouter: GET {base}/credits (fallback {base}/auth/key) returns the
 *    remaining credits / usage for the API key.
 *  - Cloudflare Workers AI: no public balance API exists — the account
 *    billing is only visible in the dashboard, so the row shows "n/a" with
 *    an explanation instead of a fake number.
 *  - Other OpenAI-compatible hosts: no balance endpoint, returns undefined
 *    (the row is hidden).
 */
export interface ApiProviderBalanceInfo {
        usage?: ProviderUsage;
        label?: string;
        summary: string;
        tooltip: string;
        rows?: Array<{ id: string; label: string; summary: string; tooltip: string }>;
        /** Subscription windows for the chat's limits popup, labelled like the Codex and Claude ones. */
        quotaWindows?: Array<{ label: string; percent: number; resetsAt?: number }>;
}

interface BalanceJson {
        data?: {
                total_credits?: unknown;
                total_usage?: unknown;
                credits?: unknown;
                usage?: unknown;
                limit?: unknown;
                is_free_tier?: unknown;
                label?: unknown;
        };
}

function toNumber(value: unknown): number | undefined {
        return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function formatCredits(value: number): string {
        return `$${value.toFixed(2)}`;
}

async function fetchBalanceJson(endpoint: string, apiKey: string): Promise<BalanceJson | undefined> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5_000);
        try {
                const response = await fetch(endpoint, {
                        method: "GET",
                        headers: {
                                Authorization: `Bearer ${apiKey}`,
                                Accept: "application/json",
                        },
                        signal: controller.signal,
                });
                if (!response.ok) {
                        return undefined;
                }
                const body = (await response.json()) as BalanceJson;
                return body && typeof body === "object" ? body : undefined;
        } catch {
                return undefined;
        } finally {
                clearTimeout(timer);
        }
}

async function fetchOpenRouterBalance(root: string, apiKey: string): Promise<ApiProviderBalanceInfo | undefined> {
        // Preferred: GET /api/v1/credits — { data: { total_credits, total_usage, is_free_tier, credits } }
        const credits = await fetchBalanceJson(`${root}/credits`, apiKey);
        const creditsData = credits?.data;
        if (creditsData && typeof creditsData === "object") {
                if (creditsData.is_free_tier === true) {
                        return {
                                summary: "Free tier",
                                tooltip: "OpenRouter free tier — no prepaid credits; requests are billed to the free quota.",
                        };
                }
                const remaining = toNumber(creditsData.credits)
                        ?? (toNumber(creditsData.total_credits) !== undefined && toNumber(creditsData.total_usage) !== undefined
                                ? toNumber(creditsData.total_credits)! - toNumber(creditsData.total_usage)!
                                : undefined);
                if (remaining !== undefined) {
                        const usage = toNumber(creditsData.total_usage);
                        return {
                                summary: `${formatCredits(remaining)} credits`,
                                tooltip: `OpenRouter account balance for this key.\nTotal credits: ${toNumber(creditsData.total_credits) !== undefined ? formatCredits(toNumber(creditsData.total_credits)!) : "n/a"}${usage !== undefined ? `\nUsage: ${formatCredits(usage)}` : ""}`,
                        };
                }
        }

        // Fallback: GET /api/v1/auth/key — { data: { label, usage, limit, is_free_tier } }
        const keyInfo = await fetchBalanceJson(`${root}/auth/key`, apiKey);
        const keyData = keyInfo?.data;
        if (keyData && typeof keyData === "object") {
                if (keyData.is_free_tier === true) {
                        return {
                                summary: "Free tier",
                                tooltip: "OpenRouter free tier — no prepaid credits; requests are billed to the free quota.",
                        };
                }
                const usage = toNumber(keyData.usage);
                const limit = toNumber(keyData.limit);
                if (usage !== undefined && limit !== undefined) {
                        return {
                                summary: `${formatCredits(usage)} / ${formatCredits(limit)}`,
                                tooltip: "OpenRouter usage vs. the key's credit limit.",
                        };
                }
                if (usage !== undefined) {
                        return {
                                summary: `${formatCredits(usage)} used`,
                                tooltip: "OpenRouter usage reported for this key.",
                        };
                }
        }
        return undefined;
}

function formatResetTime(resetAt: number | undefined, now = Date.now()): string | undefined {
        if (resetAt === undefined) {
                return undefined;
        }
        const date = new Date(resetAt);
        const sameDay = date.toDateString() === new Date(now).toDateString();
        return sameDay
                ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
                : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function openCodeWindowSummary(window: OpenCodeUsageWindow): string {
        const reset = formatResetTime(window.resetAt);
        const state = window.limited ? "used up" : `${Math.round(window.usedPercent)}% used`;
        return reset ? `${state} · resets ${reset}` : state;
}

/** OpenCode Go: the 5-hour, weekly and monthly meters of GET /inference/go/v1/usage. */
export function openCodeUsageBalance(windows: readonly OpenCodeUsageWindow[]): ApiProviderBalanceInfo {
        const blocking = blockingOpenCodeWindow(windows);
        const short = (window: OpenCodeUsageWindow) => `${window.id === "rolling" ? "5h" : window.id === "weekly" ? "week" : "month"} ${Math.round(window.usedPercent)}%`;
        return {
                label: "Go usage",
                summary: blocking
                        ? `${blocking.label} limit used up${blocking.resetAt !== undefined ? ` · resets ${formatResetTime(blocking.resetAt)}` : ""}`
                        : windows.map(short).join(" · "),
                tooltip: [
                        "OpenCode Go usage of this key's workspace.",
                        "The 5-hour limit is 20% of the monthly allowance, the weekly limit 50%; the week resets on Monday 00:00 UTC.",
                        ...windows.map(window => `${window.label}: ${openCodeWindowSummary(window)}`),
                ].join("\n"),
                rows: windows.map(window => ({
                        id: window.id,
                        label: window.label,
                        summary: openCodeWindowSummary(window),
                        tooltip: `${window.label} OpenCode Go limit: ${openCodeWindowSummary(window)}.`,
                })),
                quotaWindows: windows.map(window => ({
                        label: window.id === "rolling" ? "5h" : window.id === "weekly" ? "Week" : "Month",
                        // A rate-limited window refuses requests whatever its percent says.
                        percent: window.limited ? 100 : Math.round(window.usedPercent),
                        ...(window.resetAt !== undefined ? { resetsAt: window.resetAt } : {}),
                })),
        };
}

/**
 * A refused usage read. 403 means either no Go subscription (EntitlementError)
 * or a restricted key without Usage › Read; the limits still apply either way.
 */
export function openCodeUsageFailure(usage: { status?: number; message: string }): ApiProviderBalanceInfo {
        if (usage.status === 403 && /subscription/i.test(usage.message)) {
                return { label: "Go usage", summary: "No Go subscription", tooltip: `${usage.message}\nSubscribe to Go in the OpenCode Console, or use a key of the workspace that has it.` };
        }
        if (usage.status === 401 || usage.status === 403) {
                return {
                        label: "Go usage",
                        summary: usage.status === 401 ? "Key rejected" : "Key cannot read usage",
                        tooltip: `${usage.message}\nThe usage meters need a key with Models › Request and Usage › Read (Permissions: Restricted) or All. Without Usage › Read, chat still works, but a used-up window shows as an ordinary 429 error.`,
                };
        }
        return { label: "Go usage", summary: "n/a", tooltip: usage.message };
}

export async function fetchApiProviderBalance(
        baseUrl: string,
        apiKey: string,
        userAgent = "llama-vscode-chat"
): Promise<ApiProviderBalanceInfo | undefined> {
        try {
                if (isCursorCloudAgentBase(baseUrl)) { return undefined; }
                if (!apiKey) {
                        return undefined;
                }
                if (isOpenCodeGoBase(baseUrl)) {
                        const usage = await fetchOpenCodeUsage(apiKey, userAgent);
                        return usage.ok ? openCodeUsageBalance(usage.windows) : openCodeUsageFailure(usage);
                }
                if (isOpenCodeBase(baseUrl)) {
                        return {
                                summary: "n/a",
                                tooltip: "OpenCode pay-as-you-go credits have no balance API; see https://opencode.ai/console. Each response reports its cost.",
                        };
                }
                if (isCloudflareWorkersAiBase(baseUrl)) {
                        return {
                                summary: "n/a",
                                tooltip: "Cloudflare Workers AI has no public balance API.\nBilling and included usage are shown in the dashboard: dash.cloudflare.com → Billing → Usage.",
                        };
                }
                const root = getOpenAiApiRoot(baseUrl);
                const host = new URL(root).hostname;
                if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) {
                        return await fetchOpenRouterBalance(root, apiKey);
                }
                return undefined;
        } catch {
                return undefined;
        }
}