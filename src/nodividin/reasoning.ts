import type { ThinkingMode } from "../reasoning";

/**
 * The `reasoning_effort` a nodividin model's chat template takes for each thinking level; undefined leaves it out, so
 * the template keeps its own default. A template raises an exception for a value it does not know, and the gateway
 * reports that as MODEL_UNAVAILABLE, so a level never sends a value the model's template lacks.
 */
interface NodividinReasoning {
	efforts: Readonly<Record<Exclude<ThinkingMode, "auto">, string | undefined>>;
}

/**
 * Checked against the templates in the models' GGUF files on 2026-12-25 (docs/NODIVIDIN.md, "Thinking level").
 * qwen4 takes xhigh/high/low/off (default high) and fails on "medium" or on any effort next to enable_thinking false.
 * qwen3.8 takes xhigh (default)/high/medium/low. NemoChonk takes low/high/max (default high), fails on "medium" and
 * ignores enable_thinking: only the budget of 0 that "off" sends switches it off.
 */
const PROFILES: ReadonlyArray<{ match: RegExp; reasoning: NodividinReasoning }> = [
	{ match: /^qwen4/i, reasoning: { efforts: { off: undefined, light: "low", balanced: undefined, deep: "xhigh" } } },
	{ match: /^qwen3/i, reasoning: { efforts: { off: undefined, light: "low", balanced: "medium", deep: "high" } } },
	{ match: /^nemochonk/i, reasoning: { efforts: { off: "low", light: "low", balanced: undefined, deep: "max" } } },
];

/** A model without a profile gets only the values every known template takes: low, high, or none. */
const FALLBACK: NodividinReasoning = { efforts: { off: undefined, light: "low", balanced: undefined, deep: "high" } };

/** The `reasoning_effort` for this nodividin model and level; undefined means the request names none. */
export function nodividinReasoningEffort(modelId: string, mode: ThinkingMode): string | undefined {
	if (mode === "auto") {
		return undefined;
	}
	return (PROFILES.find(profile => profile.match.test(modelId))?.reasoning ?? FALLBACK).efforts[mode];
}

/**
 * Rewrites the llama.cpp thinking fields of a request body for a nodividin model. The generic mapping sends "medium"
 * for the middle level, which two of the three templates reject. enable_thinking and the budget stay as built.
 */
export function applyNodividinReasoning(body: Record<string, unknown>, modelId: string, mode: ThinkingMode): void {
	const kwargs = body.chat_template_kwargs;
	if (typeof kwargs !== "object" || kwargs === null) {
		return;
	}
	const next: Record<string, unknown> = { ...kwargs as Record<string, unknown> };
	const effort = nodividinReasoningEffort(modelId, mode);
	if (effort === undefined) {
		delete next.reasoning_effort;
	} else {
		next.reasoning_effort = effort;
	}
	body.chat_template_kwargs = next;
}
