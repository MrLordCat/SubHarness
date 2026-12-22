export interface ClaudeSupportedModel {
	value: string;
	resolvedModel?: string;
	displayName?: string;
	description?: string;
	supportsEffort?: boolean;
	supportedEffortLevels?: readonly string[];
}

export interface ClaudeCatalogModel {
	/** Backend model id without the 1M-context tag, e.g. `claude-opus-5-6`. */
	id: string;
	name: string;
	description: string;
	effortLevels: string[];
	imageInput: boolean;
	/** Billed from usage credits, not from the subscription: a request fails until credits are bought. */
	requiresCredits: boolean;
}

export const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

/** Shown only until the installed Claude runtime answers with its own catalog. */
export const CLAUDE_FALLBACK_MODELS: readonly ClaudeCatalogModel[] = [
	{
		id: "claude-opus-5-6",
		name: "Opus 5.6 (Claude)",
		description: "Latest high-capability Claude model for complex analysis and implementation",
		effortLevels: [...CLAUDE_EFFORT_LEVELS],
		imageInput: true,
		requiresCredits: false,
	},
	{
		id: "claude-sonnet-5-6",
		name: "Sonnet 5.6 (Claude)",
		description: "Fast Claude model for routine implementation and review",
		effortLevels: [...CLAUDE_EFFORT_LEVELS],
		imageInput: true,
		requiresCredits: false,
	},
];

export function claudeModelLine(modelId: string): "opus" | "sonnet" | "haiku" | "fable" | undefined {
	const match = /(opus|sonnet|haiku|fable)/i.exec(modelId);
	return match ? match[1].toLowerCase() as "opus" | "sonnet" | "haiku" | "fable" : undefined;
}

/** "claude-opus-5-6" -> "Opus 5.6", "claude-haiku-4-5-20251001" -> "Haiku 4.5". */
export function claudeModelDisplayName(modelId: string): string {
	const normalized = modelId
		.trim()
		.replace(/^claude-/i, "")
		.replace(/\[1m\]$/i, "")
		.replace(/-\d{8}$/, "");
	const tokens = normalized.split("-").filter(Boolean);
	if (tokens.length === 0 || !/^[a-z]+$/i.test(tokens[0])) {
		return modelId;
	}
	const line = `${tokens[0].charAt(0).toUpperCase()}${tokens[0].slice(1).toLowerCase()}`;
	const numbers = tokens.slice(1).filter(token => /^\d+$/.test(token));
	return numbers.length > 0 ? `${line} ${numbers.join(".")}` : line;
}

function claudeModelLineRank(modelId: string): number {
	switch (claudeModelLine(modelId)) {
		case "opus":
			return 0;
		case "fable":
			return 1;
		case "sonnet":
			return 2;
		case "haiku":
			return 3;
		default:
			return 4;
	}
}

/** The runtime says so in the model's own description, e.g. "Fable 5 · … · Requires usage credits". */
const CREDIT_BILLED_PATTERN = /requires usage credits/i;

export function buildClaudeCatalog(rows: readonly ClaudeSupportedModel[]): ClaudeCatalogModel[] {
	const entries = new Map<string, { model: ClaudeCatalogModel; hasRowDescription: boolean }>();
	for (const row of rows) {
		const id = (row.resolvedModel ?? row.value).replace(/\[1m\]$/i, "").trim();
		// Bare aliases (default, opus, sonnet …) have no concrete model id to run or group by.
		if (!id || !id.includes("-")) {
			continue;
		}
		const description = (row.description ?? "").trim();
		const existing = entries.get(id);
		if (existing) {
			if (!existing.hasRowDescription && description) {
				existing.model.description = description;
				existing.model.requiresCredits = CREDIT_BILLED_PATTERN.test(description);
				existing.hasRowDescription = true;
			}
			continue;
		}
		const displayName = claudeModelDisplayName(id);
		const supportedEfforts = row.supportedEffortLevels
			? CLAUDE_EFFORT_LEVELS.filter(level => row.supportedEffortLevels!.includes(level))
			: [];
		entries.set(id, {
			model: {
				id,
				name: `${displayName} (Claude)`,
				description: description || `${displayName} Claude subscription model`,
				effortLevels: supportedEfforts.length > 0 ? [...supportedEfforts] : ["low", "medium", "high"],
				imageInput: true,
				requiresCredits: CREDIT_BILLED_PATTERN.test(description),
			},
			hasRowDescription: Boolean(description),
		});
	}
	return [...entries.values()]
		.map(entry => entry.model)
		.sort((left, right) =>
			claudeModelLineRank(left.id) - claudeModelLineRank(right.id)
			|| right.name.localeCompare(left.name)
		);
}
