import * as vscode from "vscode";
import { CLAUDE_FALLBACK_MODELS } from "./model-catalog";

export const CLAUDE_MODEL_ID_PREFIX = "claude::";
export function encodeClaudeModelId(modelId: string): string { return `${CLAUDE_MODEL_ID_PREFIX}${modelId}`; }
export function decodeClaudeModelId(modelId: string): string | undefined { return modelId.startsWith(CLAUDE_MODEL_ID_PREFIX) ? modelId.slice(CLAUDE_MODEL_ID_PREFIX.length) : undefined; }

/**
 * Fallback Claude subscription catalog. The live catalog comes from the
 * installed Claude runtime; this list covers the time before discovery
 * answers and a runtime whose model query fails.
 */
export const CLAUDE_SUBSCRIPTION_MODELS = CLAUDE_FALLBACK_MODELS;

export function estimateClaudeTokens(value: string | vscode.LanguageModelChatRequestMessage): number {
	if (typeof value === "string") {
		return Math.max(1, Math.ceil(value.length / 4));
	}
	let characters = 0;
	for (const part of value.content) {
		if (part instanceof vscode.LanguageModelTextPart) {
			characters += part.value.length;
		} else if (part instanceof vscode.LanguageModelToolCallPart) {
			characters += part.name.length + JSON.stringify(part.input).length + 24;
		} else if (part instanceof vscode.LanguageModelToolResultPart) {
			characters += part.callId.length;
			for (const item of part.content) {
				if (item instanceof vscode.LanguageModelTextPart) {
					characters += item.value.length;
				} else if (item instanceof vscode.LanguageModelDataPart) {
					characters += Math.ceil(item.data.byteLength * 4 / 3);
				}
			}
		} else if (part instanceof vscode.LanguageModelDataPart) {
			characters += Math.ceil(part.data.byteLength * 4 / 3);
		}
	}
	return Math.max(1, Math.ceil(characters / 4));
}
