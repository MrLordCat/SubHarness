/**
 * The built-in nodividin provider: the shared model on api.nodividin.ee, reached with the nodividin sign-in
 * that Remote uses. This service knows the account's access, the running model and the runtime state, starts
 * and stops a model on the user's explicit choice, and gives the HTTP provider a source, a model list and a
 * chat transport with the nodividin waiting rules. It never starts a model by itself.
 */
import * as vscode from "vscode";
import { StreamedProviderError } from "../base-provider";
import type { ChatModelSource } from "../model-sources/source-routing";
import {
	NODIVIDIN_ACCESS_PAGE,
	NODIVIDIN_SOURCE_KEY,
	NodividinApiError,
	NodividinClient,
	NodividinSignedOutError,
	contextReasonText,
	describeRuntime,
	formatContextSize,
	launchReasonText,
	nodividinApiUrl,
	nodividinErrorAction,
	nodividinErrorMessage,
	stageText,
	streamedApiError,
	type NodividinCatalogContext,
	type NodividinCatalogModel,
	type NodividinChatWait,
	type NodividinRunningModel,
	type NodividinRuntime,
} from "./api";

export const NODIVIDIN_LABEL = "nodividin";
export const NODIVIDIN_ENABLED_SETTING = "enableNodividin";

/** The nodividin sign-in shared with Remote (src/remote/auth.ts). */
export interface NodividinAuth {
	accessToken(): Promise<string | undefined>;
	refresh(): Promise<string | undefined>;
	getSessions(): Promise<readonly vscode.AuthenticationSession[]>;
	createSession(scopes: readonly string[]): Promise<vscode.AuthenticationSession>;
	readonly onDidChangeSessions: vscode.Event<unknown>;
}

/** What the service knows about the account's API access. */
export type NodividinAccess = "signedOut" | "unknown" | "ok" | "denied" | "expired" | "unreachable";

export interface NodividinStatus {
	enabled: boolean;
	access: NodividinAccess;
	account?: string;
	runtime?: NodividinRuntime;
	running: readonly NodividinRunningModel[];
	summary: string;
	detail: string;
	/** Access is fine, nothing runs or starts and the server allows a launch (or has not said otherwise). */
	canStart: boolean;
	canStop: boolean;
	starting: boolean;
}

/** A model the HTTP provider advertises in the picker. */
export interface NodividinListedModel {
	id: string;
	displayName?: string;
	contextLength?: number;
}

/** A picker offer below the model list (the chat's ChatSignInOffer). */
export interface NodividinOffer {
	provider: string;
	label: string;
	detail?: string;
}

export const NODIVIDIN_OFFER_START = "nodividin:start";
export const NODIVIDIN_OFFER_ACCESS = "nodividin:access";
export const NODIVIDIN_OFFER_SIGN_IN = "nodividin:signin";

/** The UI the service shows; tests replace it. */
export interface NodividinUi {
	quickPick<T extends vscode.QuickPickItem>(items: readonly T[], options: vscode.QuickPickOptions): Promise<T | undefined>;
	info(message: string, ...actions: string[]): Promise<string | undefined>;
	warn(message: string, ...actions: string[]): Promise<string | undefined>;
	error(message: string): void;
	/** A modal question; true for `action`. */
	confirm(message: string, detail: string, action: string): Promise<boolean>;
	openExternal(url: string): void;
	/** Progress in a notification (a start the user asked for) or in the window status bar (a waiting request). */
	progress<T>(location: "notification" | "window", title: string, task: (report: (message: string) => void) => Promise<T>): Promise<T>;
}

export const vscodeNodividinUi: NodividinUi = {
	quickPick: (items, options) => Promise.resolve(vscode.window.showQuickPick(items, options)),
	info: (message, ...actions) => Promise.resolve(vscode.window.showInformationMessage(message, ...actions)),
	warn: (message, ...actions) => Promise.resolve(vscode.window.showWarningMessage(message, ...actions)),
	error: message => { void vscode.window.showErrorMessage(message); },
	confirm: async (message, detail, action) => (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action,
	openExternal: url => { void vscode.env.openExternal(vscode.Uri.parse(url)); },
	progress: (location, title, task) => Promise.resolve(vscode.window.withProgress({
		location: location === "notification" ? vscode.ProgressLocation.Notification : vscode.ProgressLocation.Window,
		title,
	}, progress => task(message => progress.report({ message })))),
};

export interface NodividinTimings {
	/** One `/models` answer serves the picker's bursts of catalog reads for this long. */
	modelsReuseMs: number;
	/** An account without access is asked again this rarely, so it never loops. */
	deniedRecheckMs: number;
	/** A token the API rejected even after a refresh is tried again this rarely; each try spends a refresh. */
	expiredRecheckMs: number;
	/** A `/runtime` answer is reused for this long unless a start or a waiting request needs a fresh one. */
	runtimeReuseMs: number;
	startPollMs: number;
	visiblePollMs: number;
	waitPollMs: number;
	/** A request shows its waiting status only after this long without output, so a quick answer does not flash it. */
	waitStatusDelayMs: number;
	startTimeoutMs: number;
	catalogReuseMs: number;
	/** After a network failure the last running model stays listed this long. */
	unreachableKeepMs: number;
}

const DEFAULT_TIMINGS: NodividinTimings = {
	modelsReuseMs: 5_000,
	deniedRecheckMs: 10 * 60_000,
	expiredRecheckMs: 60_000,
	runtimeReuseMs: 15_000,
	startPollMs: 2_500,
	visiblePollMs: 20_000,
	waitPollMs: 15_000,
	waitStatusDelayMs: 1_500,
	startTimeoutMs: 20 * 60_000,
	catalogReuseMs: 60 * 60_000,
	unreachableKeepMs: 2 * 60_000,
};

export interface NodividinServiceDeps {
	userAgent: string;
	/** `llamacpp.enableNodividin` by default. */
	enabled?(): boolean;
	/** https://api.nodividin.ee/v1 unless SUBHARNESS_NODIVIDIN_API names a development server. */
	baseUrl?(): string;
	fetch?: typeof fetch;
	/** Events `nodividin.*`; data never holds tokens or prompts. */
	log?(event: string, data: Record<string, unknown>): void;
	ui?: NodividinUi;
	timings?: Partial<NodividinTimings>;
	/** Tests: the client's wait between chat attempts. */
	sleep?(ms: number, signal?: AbortSignal): Promise<void>;
	now?(): number;
}

/** A chat request between sending and its first answer chunk. */
interface Wait {
	since: number;
	reason?: NodividinChatWait;
	done: boolean;
}

function isNetworkFailure(error: unknown): boolean {
	return error instanceof Error && (error.name === "TypeError" || error.name === "AbortError" || error.name === "TimeoutError");
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class NodividinService implements vscode.Disposable {
	private readonly changes = new vscode.EventEmitter<void>();
	/** The status, the picker offers or Quick Access changed. */
	readonly onDidChange = this.changes.event;
	private readonly modelChanges = new vscode.EventEmitter<void>();
	/** The running model may differ from the picker's; the HTTP provider re-reads its catalog. */
	readonly onDidChangeModels = this.modelChanges.event;
	private readonly timings: NodividinTimings;
	private readonly ui: NodividinUi;
	private readonly client: NodividinClient;
	private readonly subscriptions: vscode.Disposable[] = [];
	private auth: NodividinAuth | undefined;
	private accountId: string | undefined;
	private account: string | undefined;
	private access: NodividinAccess = "signedOut";
	/** When access became denied or expired. */
	private blockedAt = 0;
	private runtime: NodividinRuntime | undefined;
	private runtimeAt = 0;
	private runtimeInflight: Promise<NodividinRuntime | undefined> | undefined;
	private running: NodividinRunningModel[] = [];
	private modelsAt = 0;
	private modelsOkAt = 0;
	private modelsInflight: Promise<NodividinListedModel[]> | undefined;
	private catalog: NodividinCatalogModel[] | undefined;
	private catalogAt = 0;
	private visible = false;
	private pollTimer: NodeJS.Timeout | undefined;
	private following: Promise<void> | undefined;
	private readonly waits = new Map<vscode.CancellationToken, Wait>();
	private waitStatus: { resolve: () => void; report: (message: string) => void } | undefined;
	private waitStatusTimer: NodeJS.Timeout | undefined;
	private disposed = false;

	constructor(private readonly deps: NodividinServiceDeps) {
		this.timings = { ...DEFAULT_TIMINGS, ...deps.timings };
		this.ui = deps.ui ?? vscodeNodividinUi;
		this.client = this.createClient();
		this.subscriptions.push(this.changes, this.modelChanges, vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration(`llamacpp.${NODIVIDIN_ENABLED_SETTING}`)) {
				this.invalidateModels();
				this.changes.fire();
				this.modelChanges.fire();
				this.schedulePoll();
			}
		}));
	}

	private createClient(timeoutMs?: number): NodividinClient {
		return new NodividinClient({
			baseUrl: () => this.baseUrl(),
			token: () => this.auth?.accessToken() ?? Promise.resolve(undefined),
			refreshToken: () => this.auth?.refresh() ?? Promise.resolve(undefined),
			...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
			...(timeoutMs !== undefined ? { timeoutMs } : {}),
			userAgent: this.deps.userAgent,
			...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
		});
	}

	/** Remote owns the sign-in and creates it after the providers; the service follows its sessions. */
	attachAuth(auth: NodividinAuth): Promise<void> {
		this.auth = auth;
		this.subscriptions.push(auth.onDidChangeSessions(() => { void this.sessionChanged(); }));
		return this.sessionChanged();
	}

	enabled(): boolean {
		return this.deps.enabled?.() ?? vscode.workspace.getConfiguration("llamacpp").get<boolean>(NODIVIDIN_ENABLED_SETTING, true) !== false;
	}

	baseUrl(): string {
		return this.deps.baseUrl?.() ?? nodividinApiUrl();
	}

	ownsSource(source: Pick<ChatModelSource, "key">): boolean {
		return source.key === NODIVIDIN_SOURCE_KEY;
	}

	/**
	 * The HTTP source while signed in. It carries no key: the nodividin client reads the sign-in token itself
	 * for each request, so the token never reaches the provider's source objects, caches or logs.
	 */
	source(): ChatModelSource | undefined {
		if (!this.enabled() || !this.auth || this.access === "signedOut") {
			return undefined;
		}
		return {
			key: NODIVIDIN_SOURCE_KEY,
			label: NODIVIDIN_LABEL,
			serverUrl: this.baseUrl(),
			protocol: "openai",
			// The gateway hands the body to llama-server unchanged, so its thinking switches work.
			llamaCppCompat: true,
			familyOverride: "auto",
		};
	}

	/**
	 * The running model as `GET /models` reports it now. The context of a launch can differ from the last one,
	 * so the answer is reused only for a few seconds.
	 */
	listModels(): Promise<NodividinListedModel[]> {
		if (!this.enabled() || !this.auth || this.access === "signedOut") {
			return Promise.resolve([]);
		}
		if (this.blocked()) {
			return Promise.resolve([]);
		}
		if (this.modelsAt > 0 && this.now() - this.modelsAt < this.timings.modelsReuseMs) {
			return Promise.resolve(this.listed());
		}
		this.modelsInflight ??= this.loadModels().finally(() => { this.modelsInflight = undefined; });
		return this.modelsInflight;
	}

	/**
	 * Sends a chat request with the nodividin waiting rules and shows the wait in the window status bar.
	 * `timeoutMs` bounds the wait for the response headers only; the queue's SSE comments then keep the stream open.
	 */
	async postChatCompletion(headers: Record<string, string>, body: unknown, token: vscode.CancellationToken, timeoutMs?: number): Promise<Response> {
		const controller = new AbortController();
		const subscription = token.onCancellationRequested(() => controller.abort());
		if (token.isCancellationRequested) {
			controller.abort();
		}
		const wait = this.beginWait(token);
		try {
			const client = timeoutMs === undefined ? this.client : this.createClient(timeoutMs);
			const response = await client.postChatCompletion(headers, body, {
				signal: controller.signal,
				onWait: reason => {
					wait.reason = reason;
					this.log("nodividin.chat.wait", { code: reason.code, delayMs: reason.delayMs, attempt: reason.attempt });
					this.updateWaitStatus();
					this.schedulePoll();
				},
			});
			wait.reason = undefined;
			if (!response.ok || !response.body) {
				this.endWait(token);
				subscription.dispose();
				return response;
			}
			return new Response(this.watchStream(response.body, token, subscription), {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			});
		} catch (error) {
			this.endWait(token);
			subscription.dispose();
			throw error;
		}
	}

	/** Runs the HTTP provider's request and turns nodividin failures into what the user should do next. */
	async respond<T>(run: () => Promise<T>, token: vscode.CancellationToken): Promise<T> {
		try {
			const result = await run();
			if (this.access !== "ok" && this.access !== "signedOut") {
				this.setAccess("ok");
			}
			return result;
		} catch (error) {
			throw this.explain(error);
		} finally {
			this.endWait(token);
		}
	}

	/** The error a failed request should show; also updates the access and model list it reveals. */
	explain(error: unknown): unknown {
		const api = error instanceof NodividinApiError
			? error
			: error instanceof StreamedProviderError ? streamedApiError(error.payload) : undefined;
		if (api) {
			this.log("nodividin.chat.failed", { status: api.status, code: api.code });
			this.noteFailure(api);
			const action = nodividinErrorAction(api.code);
			if (action === "start" || action === "refresh-models" || action === "wait") {
				this.invalidateModels();
				void this.refreshRuntime(true);
			}
			return api;
		}
		if (error instanceof NodividinSignedOutError) {
			this.setAccess("signedOut");
		}
		return error;
	}

	status(): NodividinStatus {
		const enabled = this.enabled();
		const runtime = this.runtime;
		const starting = runtime?.state === "starting";
		const runningNow = this.running.length > 0 || runtime?.state === "ready";
		const canStart = enabled && this.access === "ok" && !runningNow && !starting && runtime?.state !== "stopping"
			&& (runtime === undefined || runtime.launch.allowed);
		const described = runtime ? describeRuntime(runtime, this.now()) : undefined;
		let summary: string;
		let detail: string;
		switch (enabled ? this.access : "off") {
			case "off":
				summary = "Off";
				detail = "Turned off with llamacpp.enableNodividin.";
				break;
			case "signedOut":
				summary = "Signed out";
				detail = "Sign in with the nodividin account Remote uses. Users with API access see the shared model in the model picker.";
				break;
			case "expired":
				summary = "Sign-in expired";
				detail = nodividinErrorMessage({ code: "INVALID_API_KEY" });
				break;
			case "denied":
				summary = "No API access";
				detail = nodividinErrorMessage({ code: "ACCESS_DENIED" });
				break;
			case "unreachable":
				summary = "Unreachable";
				detail = `${this.baseUrl()} did not answer.`;
				break;
			case "unknown":
				summary = "Checking…";
				detail = "Reading the account's access and the running model.";
				break;
			default: {
				const model = this.running[0];
				summary = described?.summary
					?? (model ? `${this.modelName(model.id) ?? model.id}${model.contextLength ? ` · ${formatContextSize(model.contextLength)}` : ""}` : "No model running");
				detail = described?.detail ?? "";
				break;
			}
		}
		return {
			enabled,
			access: this.access,
			...(this.account ? { account: this.account } : {}),
			...(runtime ? { runtime } : {}),
			running: [...this.running],
			summary,
			detail,
			canStart,
			canStop: Boolean(runtime?.canStop) && (runtime?.state === "ready" || starting),
			starting,
		};
	}

	/** The picker's offers below the model list; nothing for a user who never signed in. */
	offers(): NodividinOffer[] {
		if (!this.enabled() || !this.auth) {
			return [];
		}
		switch (this.access) {
			case "expired":
				return [{ provider: NODIVIDIN_OFFER_SIGN_IN, label: "Sign in to nodividin again", detail: "The nodividin sign-in expired" }];
			case "denied":
				return [{ provider: NODIVIDIN_OFFER_ACCESS, label: "Request nodividin API access", detail: NODIVIDIN_ACCESS_PAGE }];
			case "ok":
				break;
			default:
				return [];
		}
		const runtime = this.runtime;
		if (this.running.length > 0 || runtime?.state === "ready") {
			return [];
		}
		if (runtime?.state === "starting") {
			const name = runtime.model?.name ?? "a model";
			return [{ provider: NODIVIDIN_OFFER_START, label: `nodividin: starting ${name} (${stageText(runtime.stage)})`, detail: "Show the progress" }];
		}
		return [{
			provider: NODIVIDIN_OFFER_START,
			label: "Start a nodividin model",
			detail: runtime && !runtime.launch.allowed
				? launchReasonText(runtime.launch.reason)
				: "Shared by everyone with API access; it stops after an hour without requests",
		}];
	}

	/** A picker offer the user clicked. */
	async runOffer(provider: string): Promise<void> {
		if (provider === NODIVIDIN_OFFER_START) {
			await this.startModel();
		} else if (provider === NODIVIDIN_OFFER_ACCESS) {
			this.requestAccess();
		} else if (provider === NODIVIDIN_OFFER_SIGN_IN) {
			await this.signIn();
		}
	}

	/** Quick Access is on screen: its row follows the runtime every 20 s, and never while hidden. */
	setVisible(visible: boolean): void {
		this.visible = visible;
		if (visible) {
			void this.refreshRuntime(false);
		}
		this.schedulePoll();
	}

	async signIn(): Promise<boolean> {
		if (!this.auth) {
			return false;
		}
		try {
			await this.auth.createSession([]);
			await this.sessionChanged(true);
			return true;
		} catch (error) {
			if (!(error instanceof vscode.CancellationError)) {
				this.ui.error(messageOf(error));
			}
			return false;
		}
	}

	requestAccess(): void {
		this.ui.openExternal(NODIVIDIN_ACCESS_PAGE);
	}

	/** Re-reads access, the running model and the runtime now. */
	async refresh(): Promise<void> {
		this.invalidateModels();
		this.blockedAt = 0;
		await Promise.allSettled([this.listModels(), this.refreshRuntime(true)]);
		this.modelChanges.fire();
	}

	/**
	 * The user's choice to start the shared model: a model, then a context, both from the catalog. Shows the
	 * start's progress until the model is ready.
	 */
	async startModel(): Promise<void> {
		if (!this.enabled() || !this.auth) {
			return;
		}
		if ((this.access === "signedOut" || this.access === "expired") && !(await this.signIn())) {
			return;
		}
		let runtime: NodividinRuntime | undefined;
		try {
			runtime = await this.refreshRuntime(true, true);
		} catch (error) {
			await this.showFailure(error);
			return;
		}
		if (!runtime) {
			return;
		}
		if (runtime.state === "starting") {
			await this.followStart(false);
			return;
		}
		if (runtime.state === "ready") {
			this.invalidateModels();
			this.modelChanges.fire();
			void this.ui.info(`${runtime.model?.name ?? "A nodividin model"}${runtime.context ? ` (${formatContextSize(runtime.context)})` : ""} is running already. Pick it in the model picker.`);
			return;
		}
		if (runtime.state === "stopping") {
			void this.ui.info("The nodividin model is stopping. Start another one in a moment.");
			return;
		}
		if (!runtime.launch.allowed) {
			void this.ui.warn(`nodividin: ${launchReasonText(runtime.launch.reason)}.`);
			return;
		}
		let catalog: NodividinCatalogModel[];
		try {
			catalog = await this.loadCatalog(true);
		} catch (error) {
			await this.showFailure(error);
			return;
		}
		const startable = catalog.filter(model => model.contexts.some(context => context.available));
		if (startable.length === 0) {
			void this.ui.warn("No nodividin model can be started right now.");
			return;
		}
		const modelPick = await this.ui.quickPick(startable.map(model => ({
			label: model.name,
			...(model.variant ? { description: model.variant } : {}),
			...(model.description ? { detail: model.description } : {}),
			model,
		})), {
			title: "Start a nodividin model",
			placeHolder: "Everyone with nodividin API access shares it; it stops after an hour without requests",
		});
		if (!modelPick) {
			return;
		}
		const model = modelPick.model;
		type ContextItem = vscode.QuickPickItem & { context?: NodividinCatalogContext };
		const available = model.contexts.filter(context => context.available);
		const unavailable = model.contexts.filter(context => !context.available);
		const contextItems: ContextItem[] = [
			...available.map(context => ({
				label: formatContextSize(context.size),
				...(context.tokensPerSecond ? { description: `about ${context.tokensPerSecond} tokens/s` } : {}),
				context,
			})),
			...(unavailable.length > 0 ? [{ label: "Not available", kind: vscode.QuickPickItemKind.Separator } as ContextItem] : []),
			...unavailable.map(context => ({
				label: `$(circle-slash) ${formatContextSize(context.size)}`,
				description: contextReasonText(context.reason),
				context,
			})),
		];
		const contextPick = await this.ui.quickPick(contextItems, {
			title: `Start ${model.name}: context`,
			placeHolder: "A larger context holds longer chats and answers more slowly",
		});
		if (!contextPick?.context) {
			return;
		}
		if (!contextPick.context.available) {
			void this.ui.info(`${formatContextSize(contextPick.context.size)} is ${contextReasonText(contextPick.context.reason)} for ${model.name}.`);
			return;
		}
		this.log("nodividin.start.requested", { model: model.id, context: contextPick.context.size });
		try {
			this.setRuntime(await this.client.start(model.id, contextPick.context.size));
		} catch (error) {
			await this.showFailure(error);
			return;
		}
		await this.followStart(true);
	}

	/** Stops the shared model; only the person who started it may. */
	async stopModel(): Promise<void> {
		let runtime: NodividinRuntime | undefined;
		try {
			runtime = await this.refreshRuntime(true, true);
		} catch (error) {
			await this.showFailure(error);
			return;
		}
		if (!runtime || (runtime.state !== "ready" && runtime.state !== "starting")) {
			void this.ui.info("No nodividin model is running.");
			return;
		}
		if (!runtime.canStop) {
			void this.ui.info(nodividinErrorMessage({ code: "NOT_RUN_OWNER" }));
			return;
		}
		const name = runtime.model?.name ?? "the nodividin model";
		if (!(await this.ui.confirm(`Stop ${name}?`, "Everyone who uses it loses it, and their chats on it stop.", "Stop Model"))) {
			return;
		}
		try {
			this.setRuntime(await this.client.stop());
			this.log("nodividin.stop.done", {});
		} catch (error) {
			await this.showFailure(error);
		}
		this.invalidateModels();
		this.modelChanges.fire();
	}

	dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		if (this.pollTimer) {
			clearTimeout(this.pollTimer);
		}
		if (this.waitStatusTimer) {
			clearTimeout(this.waitStatusTimer);
		}
		this.waitStatus?.resolve();
		for (const subscription of this.subscriptions) {
			subscription.dispose();
		}
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	/** No access, or a token the API keeps rejecting: the network is left alone for a while. */
	private blocked(): boolean {
		const wait = this.access === "denied" ? this.timings.deniedRecheckMs
			: this.access === "expired" ? this.timings.expiredRecheckMs : undefined;
		return wait !== undefined && this.now() - this.blockedAt < wait;
	}

	private log(event: string, data: Record<string, unknown>): void {
		this.deps.log?.(event, data);
	}

	/** A sign-in, a sign-out or an account switch; a refreshed token of the same account changes nothing here. */
	private async sessionChanged(force = false): Promise<void> {
		const sessions = await this.auth?.getSessions().catch(() => []) ?? [];
		const session = sessions[0];
		const previous = this.accountId;
		this.accountId = session?.id;
		this.account = session?.account.label;
		if (!session) {
			this.running = [];
			this.runtime = undefined;
			this.invalidateModels();
			this.setAccess("signedOut");
			this.modelChanges.fire();
			return;
		}
		// A token refresh fires this too; only a sign-in or another account starts over.
		if (force || previous !== session.id || this.access === "signedOut") {
			this.blockedAt = 0;
			this.invalidateModels();
			this.setAccess("unknown");
			this.modelChanges.fire();
		}
	}

	private setAccess(access: NodividinAccess): void {
		if (access === "denied" || access === "expired") {
			this.blockedAt = this.now();
			this.running = [];
		}
		if (access === this.access) {
			return;
		}
		const previous = this.access;
		this.access = access;
		this.log("nodividin.access", { access });
		this.changes.fire();
		if ([previous, access].some(value => value === "denied" || value === "expired") || access === "signedOut") {
			this.modelChanges.fire();
		}
		this.schedulePoll();
	}

	private invalidateModels(): void {
		this.modelsAt = 0;
	}

	private listed(): NodividinListedModel[] {
		return this.running.map(model => {
			const name = this.modelName(model.id);
			// `/models` names the run's context; `/runtime` is the fallback for a server that leaves it out.
			const contextLength = model.contextLength ?? (this.runtime?.model?.id === model.id ? this.runtime.context : undefined);
			return {
				id: model.id,
				...(name ? { displayName: name } : {}),
				...(contextLength ? { contextLength } : {}),
			};
		});
	}

	private modelName(id: string): string | undefined {
		if (this.runtime?.model?.id === id) {
			return this.runtime.model.name;
		}
		return this.catalog?.find(model => model.id === id)?.name;
	}

	private async loadModels(): Promise<NodividinListedModel[]> {
		const before = this.running.map(model => `${model.id}@${model.contextLength ?? 0}`).join(",");
		try {
			this.running = await this.client.models();
			this.modelsAt = this.now();
			this.modelsOkAt = this.modelsAt;
			this.setAccess("ok");
			if (this.running.length === 0) {
				// The picker's "Start a nodividin model" needs to know whether a launch is possible.
				void this.refreshRuntime(false);
			} else if (this.running.some(model => !this.modelName(model.id))) {
				await this.loadCatalog(false).catch(() => undefined);
			}
		} catch (error) {
			this.noteFailure(error);
			this.modelsAt = this.now();
			if (!(this.access === "unreachable" && this.now() - this.modelsOkAt < this.timings.unreachableKeepMs)) {
				this.running = [];
			}
		}
		const after = this.running.map(model => `${model.id}@${model.contextLength ?? 0}`).join(",");
		if (after !== before) {
			this.log("nodividin.models", { count: this.running.length });
			this.changes.fire();
		}
		return this.listed();
	}

	private async loadCatalog(force: boolean): Promise<NodividinCatalogModel[]> {
		if (!force && this.catalog && this.now() - this.catalogAt < this.timings.catalogReuseMs) {
			return this.catalog;
		}
		this.catalog = await this.client.catalog();
		this.catalogAt = this.now();
		return this.catalog;
	}

	/** Reads `/runtime`, at most every 15 s unless `force`; `rethrow` hands failures to the caller. */
	private async refreshRuntime(force: boolean, rethrow = false): Promise<NodividinRuntime | undefined> {
		if (!this.enabled() || !this.auth || this.access === "signedOut") {
			return undefined;
		}
		if (!force && this.runtime && this.now() - this.runtimeAt < this.timings.runtimeReuseMs) {
			return this.runtime;
		}
		if (this.blocked() && !rethrow) {
			return undefined;
		}
		if (!this.runtimeInflight) {
			this.runtimeInflight = this.client.runtime().then(runtime => {
				this.setRuntime(runtime);
				if (this.access === "unknown" || this.access === "unreachable" || this.access === "expired") {
					this.setAccess("ok");
				}
				return runtime;
			}).finally(() => { this.runtimeInflight = undefined; });
		}
		try {
			return await this.runtimeInflight;
		} catch (error) {
			this.noteFailure(error);
			if (rethrow) {
				throw error;
			}
			return this.runtime;
		}
	}

	private setRuntime(runtime: NodividinRuntime): void {
		const previous = this.runtime;
		this.runtime = runtime;
		this.runtimeAt = this.now();
		const key = (value: NodividinRuntime | undefined): string => value ? `${value.state}|${value.model?.id ?? ""}|${value.context ?? 0}` : "";
		if (key(previous) !== key(runtime)) {
			this.log("nodividin.runtime", { state: runtime.state, ...(runtime.stage ? { stage: runtime.stage } : {}) });
			// A model became ready, stopped or changed: the picker needs the new list and context.
			this.invalidateModels();
			this.modelChanges.fire();
		}
		// Quick Access and the picker offers redraw only when what they show moved.
		const shown = (value: NodividinRuntime | undefined): string => value ? JSON.stringify([
			key(value), value.stage, value.queue, value.launch, value.canStop, value.idle?.stopsAt, value.errorCode, value.startedBy,
		]) : "";
		if (shown(previous) !== shown(runtime)) {
			this.changes.fire();
		}
		this.updateWaitStatus();
		this.schedulePoll();
	}

	private noteFailure(error: unknown): void {
		if (error instanceof NodividinApiError) {
			if (error.code === "ACCESS_DENIED") {
				this.setAccess("denied");
			} else if (error.code === "INVALID_API_KEY") {
				this.setAccess("expired");
			}
			this.log("nodividin.request.failed", { status: error.status, code: error.code });
		} else if (error instanceof NodividinSignedOutError) {
			this.setAccess("signedOut");
		} else if (isNetworkFailure(error)) {
			this.setAccess("unreachable");
			this.log("nodividin.request.failed", { reason: "network" });
		} else {
			this.log("nodividin.request.failed", { reason: error instanceof Error ? error.name : "error" });
		}
	}

	private async showFailure(error: unknown): Promise<void> {
		this.noteFailure(error);
		if (error instanceof NodividinApiError) {
			const action = nodividinErrorAction(error.code);
			if (action === "request-access") {
				if (await this.ui.info(error.message, "Request Access") === "Request Access") {
					this.requestAccess();
				}
				return;
			}
			if (action === "sign-in") {
				if (await this.ui.warn(error.message, "Sign In") === "Sign In") {
					await this.signIn();
				}
				return;
			}
			if (error.code === "ALREADY_RUNNING") {
				this.invalidateModels();
				void this.refreshRuntime(true).then(runtime => {
					const name = runtime?.model?.name;
					void this.ui.info(name ? `${error.message} ${name} is in the model picker.` : error.message);
				});
				this.modelChanges.fire();
				return;
			}
			if (error.code === "GPU_BUSY" || error.code === "LAUNCHES_DISABLED") {
				void this.ui.warn(error.message);
				return;
			}
			this.ui.error(error.message);
			return;
		}
		if (error instanceof NodividinSignedOutError) {
			void this.ui.info(error.message);
			return;
		}
		this.ui.error(`nodividin: ${messageOf(error)}`);
	}

	/** Shows the progress of a start until the model is ready, fails or stops; one follower at a time. */
	private followStart(own: boolean): Promise<void> {
		this.following ??= (async () => {
			const name = this.runtime?.model?.name ?? "the model";
			const size = this.runtime?.context ? ` (${formatContextSize(this.runtime.context)})` : "";
			const started = this.now();
			const outcome = await this.ui.progress("notification", `Starting ${name}${size} on nodividin`, async report => {
				for (;;) {
					const runtime = this.runtime;
					if (!runtime || runtime.state !== "starting") {
						return runtime;
					}
					report(stageText(runtime.stage));
					if (this.disposed || this.now() - started > this.timings.startTimeoutMs) {
						return runtime;
					}
					await new Promise<void>(resolve => setTimeout(resolve, this.timings.startPollMs));
					await this.refreshRuntime(true).catch(() => undefined);
				}
			});
			this.invalidateModels();
			this.modelChanges.fire();
			if (outcome?.state === "ready") {
				this.log("nodividin.start.ready", { ownStart: own });
				void this.ui.info(`${outcome.model?.name ?? "The nodividin model"} is ready. Pick it in the model picker.`);
			} else if (outcome?.state === "failed") {
				this.ui.error(`The nodividin model did not start${outcome.errorCode ? ` (${outcome.errorCode})` : ""}.`);
			} else if (outcome?.state === "starting") {
				void this.ui.warn("The nodividin model is still starting; Quick Access → Providers → nodividin shows when it is ready.");
			} else if (own) {
				void this.ui.warn("The nodividin model start was stopped.");
			}
		})().finally(() => {
			this.following = undefined;
			this.schedulePoll();
		});
		return this.following;
	}

	/** Polls `/runtime` only while a start runs, a request waits, or Quick Access is on screen. */
	private schedulePoll(): void {
		if (this.pollTimer) {
			clearTimeout(this.pollTimer);
			this.pollTimer = undefined;
		}
		if (this.disposed || !this.enabled() || !this.auth || (this.access !== "ok" && this.access !== "unknown")) {
			return;
		}
		const state = this.runtime?.state;
		const pending = [...this.waits.values()].filter(wait => !wait.done);
		// A start shown in a notification reads the runtime itself.
		if (this.following && state === "starting") {
			return;
		}
		// 2.5 s only while a model starts or stops; otherwise 15 s for a waiting request and 20 s for Quick Access.
		const interval = state === "starting" || state === "stopping" || pending.some(wait => wait.reason?.code === "MODEL_STARTING")
			? this.timings.startPollMs
			: pending.length > 0 ? this.timings.waitPollMs
				: this.visible ? this.timings.visiblePollMs : undefined;
		if (interval === undefined) {
			return;
		}
		this.pollTimer = setTimeout(() => {
			this.pollTimer = undefined;
			void this.refreshRuntime(true).finally(() => this.schedulePoll());
		}, interval);
		this.pollTimer.unref?.();
	}

	private beginWait(token: vscode.CancellationToken): Wait {
		const wait: Wait = { since: this.now(), done: false };
		this.waits.set(token, wait);
		if (!this.waitStatusTimer) {
			this.waitStatusTimer = setTimeout(() => {
				this.waitStatusTimer = undefined;
				this.updateWaitStatus();
				this.schedulePoll();
			}, this.timings.waitStatusDelayMs);
			this.waitStatusTimer.unref?.();
		}
		return wait;
	}

	private endWait(token: vscode.CancellationToken): void {
		const wait = this.waits.get(token);
		if (!wait) {
			return;
		}
		wait.done = true;
		this.waits.delete(token);
		this.updateWaitStatus();
	}

	/** The window status bar shows the oldest waiting request: a starting model, a back-off or the queue. */
	private updateWaitStatus(): void {
		const pending = [...this.waits.values()].filter(wait => !wait.done && this.now() - wait.since >= this.timings.waitStatusDelayMs);
		if (pending.length === 0) {
			if (this.waitStatus) {
				this.waitStatus.resolve();
				this.waitStatus = undefined;
			}
			return;
		}
		const message = this.waitMessage(pending[0]);
		if (this.waitStatus) {
			this.waitStatus.report(message);
			return;
		}
		let resolve!: () => void;
		const done = new Promise<void>(release => { resolve = release; });
		const status = { resolve, report: (_message: string) => undefined as void };
		this.waitStatus = status;
		void this.ui.progress("window", NODIVIDIN_LABEL, async report => {
			status.report = report;
			report(message);
			await done;
		});
	}

	private waitMessage(wait: Wait): string {
		const runtime = this.runtime;
		if (wait.reason?.code === "MODEL_STARTING") {
			return `starting ${runtime?.model?.name ?? "the model"}: ${stageText(runtime?.stage)}`;
		}
		if (wait.reason) {
			return `busy, trying again in ${Math.max(1, Math.round(wait.reason.delayMs / 1000))} s`;
		}
		if (!runtime || runtime.state !== "ready") {
			return "waiting in the queue";
		}
		const ahead = Math.max(0, runtime.queue.active + runtime.queue.waiting - 1);
		return ahead > 0 ? `waiting, ${ahead} ahead` : "reading the prompt";
	}

	/**
	 * Passes the stream through and ends the waiting status at the first answer chunk; the queue's SSE
	 * comments (`:` lines) keep it.
	 */
	private watchStream(body: ReadableStream<Uint8Array>, token: vscode.CancellationToken, subscription: vscode.Disposable): ReadableStream<Uint8Array> {
		const decoder = new TextDecoder();
		let pending = "";
		let answered = false;
		const finish = (): void => {
			this.endWait(token);
			subscription.dispose();
		};
		return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
			transform: (chunk, controller) => {
				if (!answered) {
					pending += decoder.decode(chunk, { stream: true });
					const lines = pending.split("\n");
					pending = lines.pop() ?? "";
					if (lines.some(line => line.startsWith("data:"))) {
						answered = true;
						pending = "";
						this.endWait(token);
					}
				}
				controller.enqueue(chunk);
			},
			flush: () => finish(),
		}));
	}
}

/** Commands for Quick Access and the command palette. */
export function registerNodividinCommands(service: NodividinService): vscode.Disposable {
	return vscode.Disposable.from(
		vscode.commands.registerCommand("llamacpp.nodividin.signIn", () => service.signIn()),
		vscode.commands.registerCommand("llamacpp.nodividin.startModel", () => service.startModel()),
		vscode.commands.registerCommand("llamacpp.nodividin.stopModel", () => service.stopModel()),
		vscode.commands.registerCommand("llamacpp.nodividin.requestAccess", () => service.requestAccess()),
		vscode.commands.registerCommand("llamacpp.nodividin.refresh", () => service.refresh()),
		vscode.commands.registerCommand("llamacpp.nodividin.toggle", async () => {
			const config = vscode.workspace.getConfiguration("llamacpp");
			await config.update(NODIVIDIN_ENABLED_SETTING, !service.enabled(), vscode.ConfigurationTarget.Global);
		}),
	);
}
