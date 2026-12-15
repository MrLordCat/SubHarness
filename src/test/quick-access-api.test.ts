import * as assert from "node:assert";

import { buildApiProfileItem } from "../ui/quick-access";
import type { QuickAccessApiProvider } from "../api-providers/api-provider-service";

function profile(overrides: Partial<QuickAccessApiProvider> = {}): QuickAccessApiProvider {
        return {
                id: "cf-1",
                name: "Cloud",
                baseUrl: "https://api.cloudflare.com/client/v4/accounts/abc/ai/v1",
                protocol: "openai",
                contextLength: 500_000,
                maximumContextLength: 1_000_000,
                contextMaximumReported: true,
                llamaCppCompat: false,
                enabled: true,
                hasApiKey: true,
                ...overrides,
        };
}

suite("Quick Access API provider roots", () => {
        test("enabled profile card opens the manager and keeps metrics, balance and context", () => {
                const item = buildApiProfileItem(profile({
                        balance: { summary: "n/a", tooltip: "Cloudflare has no public balance API." },
                }), "online");
                assert.strictEqual(item.label, "Cloud");
                assert.strictEqual(item.command?.command, "llamacpp.openApiProviders");
                const labels = (item.children ?? []).map(child => child.label);
                assert.ok(labels.includes("Balance"), `children: ${labels.join(", ")}`);
                assert.ok(labels.includes("Maximum Context"));
                assert.ok(!labels.includes("Source"), "the fake Source toggle is gone");
                assert.ok(!labels.includes("Working Context"), "working context lives in Models & Context");
                assert.ok(!labels.includes("Providers Manager"), "the profile row itself opens the manager");
                const balance = (item.children ?? []).find(child => child.label === "Balance");
                assert.strictEqual(balance?.description, "n/a");
                const context = (item.children ?? []).find(child => child.label === "Maximum Context");
                assert.match(String(context?.description), /^1(?:\.0+)?M$/);
                assert.ok(String(item.tooltip).includes("Working context: 500"), "the effective context stays in the tooltip");
        });

        test("offline profile is labeled offline; no-key profile shows the hint", () => {
                const offline = buildApiProfileItem(profile({ balance: undefined }), "offline");
                assert.strictEqual(offline.description, "Offline");
                const labels = (offline.children ?? []).map(child => child.label);
                assert.ok(!labels.includes("Balance"), "no balance row without balance info");
                const noKey = buildApiProfileItem(profile({ hasApiKey: false }), "online");
                assert.strictEqual(noKey.description, "No API key");
        });
});