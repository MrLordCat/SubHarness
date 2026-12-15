import * as assert from "assert";

import {
	availableSubagentModelProfiles,
	codexSubagentRole,
	codexSubagentUseWhen,
	getSubagentModelProfiles,
	onSubagentModelProfilesChanged,
	setSubagentModelProfiles,
	subagentProviderForSource,
	subagentStandIn,
	blockedSubagentModel,
	unavailableSubagentModelProfiles,
	applySubagentModelChange,
	resolveSubagentModelSettings,
	getSubagentCandidates,
	parseSubagentModelSettings,
	setSubagentModelSettings,
	subagentListConfigured,
	subagentModelSettings,
	subagentReasoningSetting,
} from "../subagent-guidance";

suite("subagent model guidance", () => {
	test("notifies listeners synchronously and stops after disposal", () => {
		let calls = 0;
		const broken = onSubagentModelProfilesChanged(() => { throw new Error("listener"); });
		const subscription = onSubagentModelProfilesChanged(() => { calls++; });
		try {
			setSubagentModelProfiles("api", []);
			setSubagentModelProfiles("api", [], "missing");
			assert.strictEqual(calls, 2);
			subscription.dispose();
			setSubagentModelProfiles("api", []);
			assert.strictEqual(calls, 2);
		} finally {
			broken.dispose();
			subscription.dispose();
		}
	});










	test("excludes Sol from subagent routing while retaining Opus 5", () => {
		setSubagentModelProfiles("codex", [
			{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", provider: "codex", useWhen: "Large tasks" },
			{ id: "gpt-6-luna", label: "GPT-6-Luna", provider: "codex", useWhen: "Subagent tasks" },
		]);
		setSubagentModelProfiles("claude", [
			{ id: "claude-opus-5", label: "Opus 5", provider: "claude", useWhen: "Subagent tasks" },
		]);
		const profiles = getSubagentModelProfiles();
		assert.ok(!profiles.some(profile => profile.id === "gpt-6.2-sol"));
		assert.ok(profiles.some(profile => profile.id === "gpt-6-luna"));
		assert.ok(profiles.some(profile => profile.id === "claude-opus-5"));
	});

	test("offers only the newest Codex Luna and Terra, Luna first", () => {
		const codex = (slug: string) => ({ id: `codex::${slug}`, label: `${slug} (Codex)`, provider: "codex" as const, useWhen: "x" });
		const codexIds = () => getSubagentModelProfiles().filter(profile => profile.provider === "codex").map(profile => profile.id);
		setSubagentModelProfiles("codex", ["gpt-5.4-mini", "gpt-5.5", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-5.6-terra", "gpt-6.1-terra", "gpt-5.6-luna", "gpt-6-luna", "gpt-5.6-codex"].map(codex));
		assert.deepStrictEqual(codexIds(), ["codex::gpt-6-luna", "codex::gpt-6.1-terra"]);

		// The newest 6.x version of each wins.
		setSubagentModelProfiles("codex", ["gpt-6.1-terra", "gpt-6.2-luna", "gpt-6-luna", "gpt-6-terra"].map(codex));
		assert.deepStrictEqual(codexIds(), ["codex::gpt-6.2-luna", "codex::gpt-6.1-terra"]);

		// Only the 6.x family is used: an account with only 5.x models offers no Codex subagent.
		setSubagentModelProfiles("codex", ["gpt-5.6-terra", "gpt-5.6-sol", "gpt-5.6-luna"].map(codex));
		assert.deepStrictEqual(codexIds(), []);
		setSubagentModelProfiles("codex", []);
	});

	test("keeps scoped Codex catalogs for separate accounts", () => {
		const codex = (slug: string, suffix: string) => ({
			id: `codex::${slug}`,
			label: `${slug} (Codex)${suffix}`,
			provider: "codex" as const,
			useWhen: "x",
		});
		setSubagentModelProfiles("codex", ["gpt-6.1-terra", "gpt-6-luna"].map(slug => codex(slug, " A")), "acc-a");
		setSubagentModelProfiles("codex", ["gpt-6.1-terra", "gpt-6-luna"].map(slug => codex(slug, " B")), "acc-b");

		const profiles = getSubagentModelProfiles().filter(profile => profile.provider === "codex");
		assert.deepStrictEqual(profiles.map(profile => profile.label), [
			"gpt-6-luna (Codex) A",
			"gpt-6.1-terra (Codex) A",
			"gpt-6-luna (Codex) B",
			"gpt-6.1-terra (Codex) B",
		]);
		setSubagentModelProfiles("codex", []);
	});

	test("removes only the selected scoped Codex catalog", () => {
		const codex = (slug: string, suffix: string) => ({
			id: `codex::${slug}`,
			label: `${slug} (Codex)${suffix}`,
			provider: "codex" as const,
			useWhen: "x",
		});
		setSubagentModelProfiles("codex", ["gpt-6-luna", "gpt-6.1-terra"].map(slug => codex(slug, " A")), "acc-a");
		setSubagentModelProfiles("codex", ["gpt-6-luna", "gpt-6.1-terra"].map(slug => codex(slug, " B")), "acc-b");

		setSubagentModelProfiles("codex", [], "acc-a");
		assert.deepStrictEqual(
			getSubagentModelProfiles().filter(profile => profile.provider === "codex").map(profile => profile.label),
			["gpt-6-luna (Codex) B", "gpt-6.1-terra (Codex) B"]
		);
		setSubagentModelProfiles("codex", []);
	});

	test("lists a model of two accounts once and lets the second stand in while the first is used up", () => {
		const luna = (account: string, availability: "available" | "unavailable") => ({
			id: account ? `codex::${account}::gpt-6-luna` : "codex::gpt-6-luna",
			label: "GPT-6-Luna (Codex)",
			provider: "codex" as const,
			useWhen: "x",
			availability,
		});
		const codexIds = () => availableSubagentModelProfiles().filter(profile => profile.provider === "codex").map(profile => profile.id);
		try {
			setSubagentModelProfiles("codex", [luna("", "available")], "", 0);
			setSubagentModelProfiles("codex", [luna("work", "available")], "work", 2);
			assert.deepStrictEqual(codexIds(), ["codex::gpt-6-luna"], "one entry, on the account tried first");
			assert.strictEqual(subagentStandIn("codex::gpt-6-luna"), undefined, "an available model keeps its account");

			setSubagentModelProfiles("codex", [luna("", "unavailable")], "", 0);
			assert.deepStrictEqual(codexIds(), ["codex::work::gpt-6-luna"], "the second subscription stands in");
			assert.strictEqual(subagentStandIn("codex::gpt-6-luna"), "codex::work::gpt-6-luna");

			assert.deepStrictEqual(unavailableSubagentModelProfiles().map(profile => profile.id), [], "a used-up account with a stand-in is not reported");
			assert.strictEqual(blockedSubagentModel("codex::gpt-6-luna"), undefined, "an open subagent moves instead");

			setSubagentModelProfiles("codex", [luna("work", "unavailable")], "work", 2);
			assert.deepStrictEqual(codexIds(), [], "no Codex subagent while both are used up");
			assert.strictEqual(subagentStandIn("codex::gpt-6-luna"), undefined);
			assert.deepStrictEqual(unavailableSubagentModelProfiles().map(profile => profile.id), ["codex::gpt-6-luna"], "listed once, as used up");
			assert.strictEqual(blockedSubagentModel("codex::gpt-6-luna")?.id, "codex::gpt-6-luna");
			assert.strictEqual(blockedSubagentModel("codex::work::gpt-6-luna")?.id, "codex::work::gpt-6-luna");
		} finally {
			setSubagentModelProfiles("codex", []);
		}
	});

	test("an open subagent of an account that dropped its catalog moves to the same model of another", () => {
		try {
			setSubagentModelProfiles("codex", [{ id: "codex::work::gpt-6-luna", label: "GPT-6-Luna (Codex)", provider: "codex", useWhen: "x" }], "work", 1);
			assert.strictEqual(subagentStandIn("codex::gpt-6-luna"), "codex::work::gpt-6-luna");
			assert.strictEqual(subagentStandIn("codex::gpt-6.1-terra"), undefined, "no Terra on the other account");
			assert.strictEqual(subagentStandIn("claude::smart"), undefined, "other providers keep their model");
		} finally {
			setSubagentModelProfiles("codex", []);
		}
	});

	test("Claude models fall back to the same model on another account", () => {
		try {
			setSubagentModelProfiles("claude", [{ id: "claude::opus", label: "Opus (Claude 1)", provider: "claude", useWhen: "x", availability: "available" }], "", 0);
			setSubagentModelProfiles("claude", [{ id: "claude::work::opus", label: "Opus (Claude 2)", provider: "claude", useWhen: "x", availability: "unavailable" }], "work", 1);
			assert.strictEqual(subagentStandIn("claude::work::opus"), "claude::opus");
			setSubagentModelProfiles("claude", [], "work");
			assert.strictEqual(subagentStandIn("claude::work::opus"), "claude::opus");
			assert.strictEqual(subagentStandIn("claude::work::sonnet"), undefined);
		} finally {
			setSubagentModelProfiles("claude", []);
		}
	});

	test("tries the account with the lower priority first, whatever its id", () => {
		const luna = (account: string) => ({ id: `codex::${account}::gpt-6-luna`, label: "GPT-6-Luna (Codex)", provider: "codex" as const, useWhen: "x" });
		try {
			setSubagentModelProfiles("codex", [luna("a")], "a", 2);
			setSubagentModelProfiles("codex", [luna("b")], "b", 0);
			assert.deepStrictEqual(getSubagentModelProfiles().filter(profile => profile.provider === "codex").map(profile => profile.id), ["codex::b::gpt-6-luna"]);
		} finally {
			setSubagentModelProfiles("codex", []);
		}
	});

	test("unscoped empty Codex catalog clears every scope", () => {
		const codex = (suffix: string) => ({
			id: "codex::gpt-6-luna",
			label: `gpt-6-luna (Codex)${suffix}`,
			provider: "codex" as const,
			useWhen: "x",
		});
		setSubagentModelProfiles("codex", [codex(" A")], "acc-a");
		setSubagentModelProfiles("codex", [codex(" B")], "acc-b");

		setSubagentModelProfiles("codex", []);
		assert.deepStrictEqual(getSubagentModelProfiles().filter(profile => profile.provider === "codex"), []);
		setSubagentModelProfiles("codex", []);
	});

	test("gives Luna the small steps and Terra the larger ones", () => {
		assert.strictEqual(codexSubagentRole("gpt-6-luna"), "luna");
		assert.strictEqual(codexSubagentRole("codex::work::gpt-6.1-terra"), "terra");
		assert.strictEqual(codexSubagentRole("gpt-6.2-sol"), undefined);
		assert.strictEqual(codexSubagentRole("gpt-5.6-codex"), undefined);
		assert.strictEqual(codexSubagentRole("gpt-5.6-luna"), undefined, "5.x is not used");
		assert.strictEqual(codexSubagentRole("codex::gpt-5.6-terra"), undefined, "5.x is not used");
		assert.match(codexSubagentUseWhen("codex::gpt-6-luna"), /^Fast and affordable: small, well-defined steps/);
		assert.match(codexSubagentUseWhen("codex::gpt-6.1-terra"), /^Larger multi-step steps/);
		assert.match(codexSubagentUseWhen("gpt-6.2-sol"), /repository-wide/);
	});













	test("classifies HTTP model sources into local, DeepSeek and paid API groups", () => {
		assert.strictEqual(
			subagentProviderForSource({ protocol: "cursor", serverUrl: "https://api.cursor.com" }),
			"api",
			"Cursor models are billed per use"
		);
		assert.strictEqual(
			subagentProviderForSource({ protocol: "openai", serverUrl: "https://gateway.example.com/v1" }),
			"api",
			"a remote OpenAI-compatible gateway is a paid API profile"
		);
		assert.strictEqual(
			subagentProviderForSource({ protocol: "openai", serverUrl: "http://127.0.0.1:1234" }),
			"local",
			"a loopback endpoint is self-hosted"
		);
		assert.strictEqual(
			subagentProviderForSource({ protocol: "llamacpp", serverUrl: "https://llama.example.com" }),
			"local",
			"the llama.cpp protocol marks a self-hosted server"
		);
		assert.strictEqual(
			subagentProviderForSource({ protocol: "openai", serverUrl: "https://gateway.example.com/v1", llamaCppCompat: true }),
			"local",
			"llama.cpp behind an OpenAI-compatible gateway is still self-hosted"
		);
		assert.strictEqual(
			subagentProviderForSource({ protocol: "deepseek", serverUrl: "https://api.deepseek.com" }),
			"deepseek"
		);
		assert.strictEqual(
			subagentProviderForSource({ protocol: "openai", serverUrl: "https://api.deepseek.com" }),
			"deepseek",
			"the DeepSeek URL alone identifies the tier"
		);
	});



	test("lists a duplicated API label once", () => {
		setSubagentModelProfiles("local", []);
		setSubagentModelProfiles("deepseek", []);
		setSubagentModelProfiles("codex", []);
		setSubagentModelProfiles("claude", []);
		setSubagentModelProfiles("api", [
			{ id: "cursor::auto-a", label: "Auto", provider: "api", useWhen: "Automatic routing" },
			{ id: "cursor::auto-b", label: "Auto", provider: "api", useWhen: "Automatic routing" },
		]);
		const profiles = getSubagentModelProfiles();
		assert.strictEqual(profiles.length, 1, "a label can be selected only once");
		assert.strictEqual(profiles[0].provider, "api");
		setSubagentModelProfiles("api", []);
	});

	suite("user settings", () => {
		const clearAll = (): void => {
			setSubagentModelSettings({});
			for (const provider of ["local", "deepseek", "codex", "claude", "api"] as const) {
				setSubagentModelProfiles(provider, []);
			}
		};
		const seed = (): void => {
			setSubagentModelProfiles("deepseek", [{ id: "deepseek::flash", label: "Flash (DeepSeek)", provider: "deepseek", useWhen: "Focused tasks" }]);
			setSubagentModelProfiles("codex", [
				{ id: "codex::gpt-6-luna", label: "GPT-6-Luna (Codex)", provider: "codex", useWhen: "Small steps" },
				{ id: "codex::gpt-6.3-astra", label: "GPT-6.3-Astra (Codex)", provider: "codex", useWhen: "Hard work" },
			]);
			setSubagentModelProfiles("api", [
				{ id: "cursor::opus", label: "Opus (Cursor)", provider: "api", useWhen: "Paid", defaultEnabled: false },
				{ id: "opencode::flash", label: "Flash (OpenCode)", provider: "api", useWhen: "Included" },
			]);
		};
		const labels = (): string[] => getSubagentModelProfiles().map(profile => profile.label);
		setup(() => { clearAll(); seed(); });
		teardown(clearAll);

		test("without settings the default list leaves out paid API models and Codex models other than Luna and Terra", () => {
			assert.deepStrictEqual(labels(), ["Flash (DeepSeek)", "GPT-6-Luna (Codex)", "Flash (OpenCode)"]);
			const candidates = getSubagentCandidates();
			assert.deepStrictEqual(candidates.map(candidate => candidate.profile.label),
				["Flash (DeepSeek)", "GPT-6-Luna (Codex)", "GPT-6.3-Astra (Codex)", "Flash (OpenCode)", "Opus (Cursor)"], "every model can be added");
			assert.ok(candidates.every(candidate => !candidate.isNew), "nothing is new before the first change");
		});

		test("the first change keeps the other models as they were and later models stay off", () => {
			const next = applySubagentModelChange(subagentModelSettings(), getSubagentCandidates(), { label: "Flash (DeepSeek)", enabled: false });
			setSubagentModelSettings(next);
			assert.deepStrictEqual(labels(), ["GPT-6-Luna (Codex)", "Flash (OpenCode)"]);
			assert.ok(subagentListConfigured());

			setSubagentModelSettings(applySubagentModelChange(subagentModelSettings(), getSubagentCandidates(), { label: "GPT-6.3-Astra (Codex)", enabled: true }));
			assert.deepStrictEqual(labels(), ["GPT-6-Luna (Codex)", "GPT-6.3-Astra (Codex)", "Flash (OpenCode)"], "a model off by default can be added");

			setSubagentModelProfiles("codex", [
				{ id: "codex::gpt-6-luna", label: "GPT-6-Luna (Codex)", provider: "codex", useWhen: "Small steps" },
				{ id: "codex::gpt-6.1-luna", label: "GPT-6.1-Luna (Codex)", provider: "codex", useWhen: "Small steps" },
				{ id: "codex::gpt-6.3-astra", label: "GPT-6.3-Astra (Codex)", provider: "codex", useWhen: "Hard work" },
			]);
			assert.ok(!labels().includes("GPT-6.1-Luna (Codex)"), "a model that came after the change waits to be added");
			assert.strictEqual(getSubagentCandidates().find(candidate => candidate.profile.label === "GPT-6.1-Luna (Codex)")?.isNew, true);
		});

		test("descriptions and reasoning reach the list and reset to the provider's own", () => {
			let settings = applySubagentModelChange({}, getSubagentCandidates(), { label: "GPT-6-Luna (Codex)", useWhen: "  Code searches\nand  checks. ", reasoning: "HIGH" });
			assert.deepStrictEqual(settings, { "GPT-6-Luna (Codex)": { useWhen: "Code searches and checks", reasoning: "high", id: "codex::gpt-6-luna" } });
			assert.ok(!subagentListConfigured(settings), "a description alone does not fix the list");
			setSubagentModelSettings(settings);
			const luna = getSubagentModelProfiles().find(profile => profile.label === "GPT-6-Luna (Codex)");
			assert.strictEqual(luna?.useWhen, "Code searches and checks");
			assert.strictEqual(luna?.reasoning, "high");
			assert.strictEqual(subagentReasoningSetting("codex::gpt-6-luna"), "high");
			assert.strictEqual(subagentReasoningSetting("codex::gpt-6.3-astra"), undefined);

			settings = applySubagentModelChange(settings, getSubagentCandidates(), { label: "GPT-6-Luna (Codex)", useWhen: "Small steps." });
			assert.deepStrictEqual(settings, { "GPT-6-Luna (Codex)": { reasoning: "high", id: "codex::gpt-6-luna" } }, "the provider's own text is not stored");
			settings = applySubagentModelChange(settings, getSubagentCandidates(), { label: "GPT-6-Luna (Codex)", reasoning: null });
			assert.deepStrictEqual(settings, {}, "Auto removes the entry");
		});

		test("an entry follows a model its provider renamed", () => {
			setSubagentModelSettings({ "Flash 1017 (OpenCode)": { enabled: true, reasoning: "max" }, "Flash (DeepSeek)": { enabled: false } });
			setSubagentModelProfiles("api", [
				{ id: "cursor::opus", label: "Opus (Cursor)", provider: "api", useWhen: "Paid", defaultEnabled: false },
				{ id: "opencode::flash", label: "Flash 1214 (OpenCode)", provider: "api", useWhen: "Included" },
			]);
			assert.ok(labels().includes("Flash 1214 (OpenCode)"), "the new build date keeps the model on the list");
			assert.strictEqual(subagentReasoningSetting("opencode::flash"), "max");
			assert.strictEqual(getSubagentCandidates().find(candidate => candidate.profile.label === "Flash 1214 (OpenCode)")?.isNew, false);
			assert.deepStrictEqual(Object.keys(resolveSubagentModelSettings()).sort(), ["Flash (DeepSeek)", "Flash 1214 (OpenCode)"]);

			const next = applySubagentModelChange(subagentModelSettings(), getSubagentCandidates(), { label: "Flash 1214 (OpenCode)", reasoning: "high" });
			assert.deepStrictEqual(next["Flash 1214 (OpenCode)"], { enabled: true, reasoning: "high", id: "opencode::flash" }, "the page writes it under the new name with the id");
			assert.ok(!("Flash 1017 (OpenCode)" in next));

			setSubagentModelSettings(next);
			setSubagentModelProfiles("api", [{ id: "opencode::flash", label: "Flash Turbo (OpenCode)", provider: "api", useWhen: "Included" }]);
			assert.ok(labels().includes("Flash Turbo (OpenCode)"), "with an id any new name follows");

			setSubagentModelSettings({ "Pro 1017 (OpenCode)": { enabled: true } });
			setSubagentModelProfiles("api", [
				{ id: "opencode::pro-a", label: "Pro 1214 (OpenCode)", provider: "api", useWhen: "Included" },
				{ id: "opencode::pro-b", label: "Pro 1215 (OpenCode)", provider: "api", useWhen: "Included" },
			]);
			assert.ok(!labels().some(label => label.startsWith("Pro ")), "two equally close names: no guess");
			assert.ok("Pro 1017 (OpenCode)" in resolveSubagentModelSettings(), "the entry stays as missing");
		});

		test("forgets a model and ignores malformed settings", () => {
			const settings = applySubagentModelChange({ "Gone (Codex)": { enabled: true }, "Flash (DeepSeek)": { enabled: false } }, getSubagentCandidates(), { label: "Gone (Codex)", forget: true });
			assert.deepStrictEqual(settings, { "Flash (DeepSeek)": { enabled: false } });
			assert.deepStrictEqual(parseSubagentModelSettings({ a: { enabled: "yes", reasoning: "x y" }, b: [], c: { enabled: true, extra: 1 } }), { c: { enabled: true } });
			assert.deepStrictEqual(parseSubagentModelSettings([1]), {});
		});

		test("a settings change notifies listeners once", () => {
			let calls = 0;
			const subscription = onSubagentModelProfilesChanged(() => { calls++; });
			try {
				setSubagentModelSettings({ "Flash (DeepSeek)": { enabled: false } });
				setSubagentModelSettings({ "Flash (DeepSeek)": { enabled: false } });
				assert.strictEqual(calls, 1);
			} finally {
				subscription.dispose();
			}
		});
	});
});
