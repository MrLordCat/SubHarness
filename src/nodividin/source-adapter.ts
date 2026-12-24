import type * as vscode from "vscode";
import type { ChatModelSource, LlamaCppModelInfo } from "../model-sources/source-routing";
import type { ApiSourceAdapter, SourceDiscovery, SourceResponse } from "../providers/api-source-router";
import { NODIVIDIN_SOURCE_KEY } from "./api";
import type { NodividinService } from "./service";

/**
 * The nodividin source in the HTTP provider: its models come from the service (the running model with its
 * catalog name and the context of this run), and its answers run the provider's usual HTTP path with the
 * service's errors and waiting status around it.
 */
export class NodividinSourceAdapter implements ApiSourceAdapter {
	readonly id = "nodividin";

	constructor(
		private readonly service: () => NodividinService | undefined,
		private readonly toModelInfo: (model: LlamaCppModelInfo, source: ChatModelSource) => vscode.LanguageModelChatInformation,
	) {}

	matches(source: ChatModelSource): boolean {
		return source.key === NODIVIDIN_SOURCE_KEY;
	}

	async discover(source: ChatModelSource, request: SourceDiscovery): Promise<void> {
		const service = this.service();
		if (!service) {
			return;
		}
		const models = await service.listModels();
		request.report(models.map(model => this.toModelInfo({
			id: model.id,
			...(model.displayName ? { displayName: model.displayName } : {}),
			...(model.contextLength ? { contextLength: model.contextLength } : {}),
		}, source)));
	}

	async respond(_source: ChatModelSource, request: SourceResponse, http: () => Promise<void>): Promise<void> {
		const service = this.service();
		if (!service) {
			await http();
			return;
		}
		await service.respond(http, request.token);
	}

	countTokens(_model: vscode.LanguageModelChatInformation, fallback: () => Promise<number>): Promise<number> {
		return fallback();
	}

	refresh(): void {
		// The service re-reads `/models` itself after a few seconds and after every start, stop or error.
	}

	dispose(): void {
		// The extension owns the service.
	}
}
