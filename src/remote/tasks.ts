/**
 * Sender side of a cross-project task: finds another project's window, hands it a task over the chat channel,
 * follows the chat it starts as a subagent card, and keeps it open for follow-ups. The receiving side is
 * ChatChannelHost; this file imports VS Code only for CancellationError and the chat types.
 */
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import type { RemoteSubagentHooks, RemoteSubagentRunner } from "../chat/chat-controller";
import type {
	ChatChangeSet, ChatMessage, ChatPart, ChatQuestionRequest, ChatSubagentRun, ChatSubagentStep, HostMessage,
} from "../chat/shared/protocol";
import { REMOTE_SUBAGENT_PREFIX } from "../chat/tools/subagent-tool";
import type { SubagentRequest } from "../chat/tools/types";
import { REMOTE_TASK_LIMITS, type RemoteTaskRequest } from "./chat-protocol";
import type { RemoteAccountView, RemoteChatView, RemoteProject } from "./client-session";
import type { RemoteTaskModel } from "./protocol";

export interface RemoteTaskRunnerOptions {
	/** This window's account view; undefined while Remote is off, signed out or not connected. */
	account(): RemoteAccountView | undefined;
	/** What the other window shows as the sender. */
	self(): { project: string; machine: string };
	now?(): number;
	log?(event: string, data: Record<string, unknown>): void;
	/** How long the task may wait for the other window to accept it (default 12 min). */
	acceptTimeoutMs?: number;
	/** How long the other window may stay offline mid-task before the task fails (default 5 min). */
	offlineGraceMs?: number;
}

/** Mirrors src/chat/subagent-runner.ts, so a remote card looks like a local one. */
const MAX_STEPS = 200;
const MAX_TEXT_STEP_CHARS = 4_000;
const MAX_SUMMARY_CHARS = 160;
const MAX_INPUT_CHARS = 4_000;
const MAX_OUTPUT_CHARS = 2_000;
const MAX_WAITING_TITLE_CHARS = 80;
const UPDATE_INTERVAL_MS = 250;
/** The accept timeout the receiving window uses is 10 min; this one is a little longer. */
const DEFAULT_ACCEPT_TIMEOUT_MS = 12 * 60_000;
const DEFAULT_OFFLINE_GRACE_MS = 5 * 60_000;
/** How often the follow loop rechecks the view, the clock and the token. */
const TICK_MS = 50;

const NO_ACCOUNT = "Remote is not connected in this window, so the task cannot go to another project. No subagent was started.";

/** A remote subagent that finished with keepOpen; follow-ups reopen its chat. */
interface OpenRemoteSubagent {
	id: string;
	ref: string;
	projectKey: string;
	chatId: string;
	description: string;
	model: RemoteTaskModel;
	project: string;
	machine: string;
	/** A follow-up is running: another one waits for its report. */
	busy: boolean;
}

/** The local copy of the remote chat, from init and the messages that follow it. */
interface FollowState {
	messages: ChatMessage[];
	/** Index of this task's user message in messages; -1 until it arrives. */
	turnUser: number;
	assistantSeen: boolean;
	runningSeen: boolean;
	chatId?: string;
	title?: string;
	changes?: ChatChangeSet;
	approvals: Map<string, string>;
	questions: Map<string, string>;
	/** What hooks.onWaiting gets; undefined when the remote chat does not wait. */
	waiting?: string;
	waitingNotice?: string;
	offlineSince?: number;
	offlineNotice?: string;
	/** Set once the chat was live, so "closed" after that is not a decline. */
	onlineAt?: number;
	/** A run message said the turn is over. */
	finished: boolean;
	/**
	 * User messages the chat must hold before a finished run counts: one more than the first init showed. A
	 * follow-up's chat reports its previous turn as idle before the new task even arrives.
	 */
	requiredUsers?: number;
}

interface FollowContext {
	project: RemoteProject;
	model: RemoteTaskModel;
	description: string;
	/** The follow-up's text, sent once the chat is live again. */
	prompt: string;
	keepOpen: boolean;
	followUp: boolean;
	run: ChatSubagentRun;
	startedAt: number;
	acceptTimeoutMs: number;
	offlineGraceMs: number;
}

export class RemoteTaskRunner implements RemoteSubagentRunner, vscode.Disposable {
	private readonly open = new Map<string, OpenRemoteSubagent>();

	constructor(private readonly options: RemoteTaskRunnerOptions) {}

	async run(request: SubagentRequest, hooks: RemoteSubagentHooks, token: vscode.CancellationToken): Promise<string> {
		const startedAt = this.now();
		const account = this.options.account();
		if (!account) {
			this.log("remote.tasks.rejected", { reason: "no_account" });
			throw new Error(NO_ACCOUNT);
		}
		// A project opened or closed a moment ago may not be listed yet; a stale list beats a failed task.
		await account.refresh().catch(() => undefined);

		const followUp = request.subagentId?.startsWith(REMOTE_SUBAGENT_PREFIX) === true;
		let project: RemoteProject;
		let model: RemoteTaskModel;
		let description: string;
		let open: OpenRemoteSubagent | undefined;
		let view: RemoteChatView;
		let task: RemoteTaskRequest | undefined;
		if (followUp) {
			const id = request.subagentId ?? "";
			open = this.open.get(id);
			if (!open) {
				this.log("remote.tasks.rejected", { reason: "unknown_subagent" });
				throw new Error(`Unknown remote subagent ${id}; it was closed or this window restarted. Start a new task with project.`);
			}
			if (open.busy) {
				this.log("remote.tasks.rejected", { reason: "busy" });
				throw new Error(`Remote subagent ${id} is still working; wait for its report before sending another task.`);
			}
			const known = account.project(open.ref);
			if (!known) {
				this.log("remote.tasks.rejected", { reason: "project_gone" });
				throw new Error(`The project of ${id} is no longer listed in this window; start a new task with project instead.`);
			}
			project = known;
			model = open.model;
			description = open.description;
			view = account.openChat(open.ref, open.chatId);
			open.busy = true;
		} else {
			project = this.resolveProject(account, request.project?.trim() ?? "");
			this.checkUsable(project);
			model = this.pickModel(project, request.remoteModel);
			description = cut(request.description.trim(), REMOTE_TASK_LIMITS.descriptionChars)
				|| cut(request.prompt.trim().split("\n")[0] ?? "", REMOTE_TASK_LIMITS.descriptionChars)
				|| "Remote task";
			if (request.prompt.length > REMOTE_TASK_LIMITS.promptChars) {
				this.log("remote.tasks.rejected", { reason: "prompt_too_long", promptChars: request.prompt.length });
				throw new Error(`The prompt is ${request.prompt.length.toLocaleString("en-US")} characters long; a task to another project carries at most ${REMOTE_TASK_LIMITS.promptChars.toLocaleString("en-US")}. Shorten it, or write the details in a file and point to it.`);
			}
			task = { taskId: randomUUID(), from: this.options.self(), description, prompt: request.prompt, model: model.id };
			view = account.startTask(project.ref, task);
		}

		const run: ChatSubagentRun = {
			callId: hooks.callId,
			description,
			modelId: model.id,
			modelName: `${model.label} · ${project.project}`,
			status: "running",
			steps: [],
			startedAt,
			...(followUp && request.subagentId ? { subagentId: request.subagentId } : {}),
		};
		const context: FollowContext = {
			project, model, description, run, followUp, startedAt, prompt: request.prompt,
			keepOpen: request.keepOpen === true,
			acceptTimeoutMs: this.options.acceptTimeoutMs ?? DEFAULT_ACCEPT_TIMEOUT_MS,
			offlineGraceMs: this.options.offlineGraceMs ?? DEFAULT_OFFLINE_GRACE_MS,
		};
		this.log("remote.tasks.started", { followUp, promptChars: request.prompt.length });
		try {
			const report = await this.follow(view, context, hooks, token);
			run.status = "done";
			this.log("remote.tasks.finished", { status: run.status, steps: run.steps.length });
			return report;
		} catch (error) {
			const stopped = error instanceof vscode.CancellationError || token.isCancellationRequested;
			run.status = stopped ? "stopped" : "failed";
			if (!stopped) {
				run.steps = [...run.steps.slice(0, MAX_STEPS - 1), { kind: "notice", level: "error", text: messageOf(error) }];
			}
			this.log("remote.tasks.finished", { status: run.status, steps: run.steps.length });
			throw error;
		} finally {
			if (open) {
				open.busy = false;
			}
			run.durationMs = this.now() - startedAt;
			hooks.onFinish(snapshot(run));
		}
	}

	/** Forgets an open remote subagent; its chat stays in the other project. */
	async close(subagentId: string): Promise<string> {
		const open = this.open.get(subagentId);
		if (!open) {
			throw new Error(`Unknown remote subagent ${subagentId}; it was closed or this window restarted.`);
		}
		this.open.delete(subagentId);
		this.log("remote.tasks.closed", {});
		return `Closed ${subagentId}; its chat stays in project "${open.project}".`;
	}

	/** Text for the remote_projects tool. */
	async describeProjects(): Promise<string> {
		const account = this.options.account();
		if (!account) {
			return [
				"Remote is off or not connected in this window, so no projects of other windows are listed.",
				"The user can turn it on with the command \"SubHarness: Turn Remote On or Off\".",
			].join(" ");
		}
		await account.refresh().catch(() => undefined);
		const projects = allProjects(account);
		if (projects.length === 0) {
			return "No other VS Code window of this account is open with SubHarness, so there is no project to hand work to.";
		}
		const names = displayNames(projects);
		const now = this.now();
		const lines = projects.map((project, index) => {
			const mode = project.acceptTasks === "ask" ? "ask (the user there accepts each task)" : project.acceptTasks;
			const models = project.taskModels.length > 0
				? project.taskModels.map(model => {
					const use = model.useWhen ? ` — ${model.useWhen}` : "";
					const limited = model.limitedUntil !== undefined && model.limitedUntil > now ? `, limited until ${timeOf(model.limitedUntil)}` : "";
					return `${model.id} (${model.label})${use}${limited}`;
				}).join(", ")
				: "none";
			return `- "${names[index]}" on ${project.machine} — ${project.online ? "online" : "offline"}, tasks: ${mode}; models: ${models}`;
		});
		return [
			...lines,
			"To hand work to one, call subagent with project \"<name>\" (name@machine when a name repeats) and model \"<id>\".",
		].join("\n");
	}

	dispose(): void {
		this.open.clear();
	}

	// ---- Following the remote chat ---------------------------------------------------------------------------

	/**
	 * Tracks the chat the view is attached to and turns its host messages into the card, until a `run` says the
	 * turn is over or something goes wrong. The view is closed here; follow-ups reopen it by chat id.
	 */
	private async follow(view: RemoteChatView, context: FollowContext, hooks: RemoteSubagentHooks, token: vscode.CancellationToken): Promise<string> {
		const state: FollowState = {
			messages: [], turnUser: -1, assistantSeen: false, runningSeen: false, finished: false,
			// A new task's chat holds the task from its start, whichever init this side sees first.
			...(context.followUp ? {} : { requiredUsers: 1 }),
			approvals: new Map(), questions: new Map(),
			...(context.followUp && view.chatId ? { chatId: view.chatId } : {}),
		};
		let finished = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let lastPublish = 0;
		const publish = (): void => {
			timer = undefined;
			if (finished) {
				return;
			}
			lastPublish = Date.now();
			context.run.steps = this.steps(state);
			hooks.onUpdate(snapshot(context.run));
		};
		// Leading edge first: the card appears with the chat, later updates coalesce.
		const schedule = (): void => {
			if (finished) {
				return;
			}
			const wait = UPDATE_INTERVAL_MS - (Date.now() - lastPublish);
			if (wait <= 0 && timer === undefined) {
				publish();
				return;
			}
			timer ??= setTimeout(publish, Math.max(wait, 1));
		};
		const host = view.onHost(message => {
			this.apply(message, state, context, hooks);
			schedule();
		});
		const stateChange = view.onState(() => {
			this.onViewState(view, state, context);
			schedule();
		});
		let sent = !context.followUp;
		if (view.state === "online") {
			this.onViewState(view, state, context);
		}
		try {
			for (;;) {
				if (token.isCancellationRequested) {
					await this.stop(view);
					throw new vscode.CancellationError();
				}
				if (state.finished) {
					break;
				}
				if (!sent && view.state === "online") {
					// A follow-up: the chat is live again, so the new task goes out.
					sent = await view.command({ type: "send", text: context.prompt });
					if (sent) {
						this.log("remote.tasks.follow_up_sent", {});
					}
				}
				if (view.state === "closed") {
					if (state.onlineAt === undefined) {
						if (context.followUp) {
							throw new Error(`The chat in project "${context.project.project}" is not available any more: ${view.reason ?? "it was closed."}`);
						}
						throw new Error(`Project "${context.project.project}" declined the task: ${view.reason ?? "no reason was given."}`);
					}
					throw new Error(`The chat in project "${context.project.project}" closed before the task finished${view.reason ? `: ${view.reason}` : "."}`);
				}
				const at = this.now();
				if (state.onlineAt === undefined && at - context.startedAt > context.acceptTimeoutMs) {
					const minutes = Math.max(1, Math.round(context.acceptTimeoutMs / 60_000));
					throw new Error(context.followUp
						? `The chat in project "${context.project.project}" did not come back within ${minutes} min; its chat stays there.`
						: `Project "${context.project.project}" did not accept the task within ${minutes} min; no task was started there.`);
				}
				if (state.offlineSince !== undefined && at - state.offlineSince > context.offlineGraceMs) {
					throw new Error(`The window of project "${context.project.project}" went offline before the task finished; its chat stays there.`);
				}
				await new Promise<void>(resolve => setTimeout(resolve, TICK_MS));
			}
			let openId: string | undefined;
			if (context.keepOpen && !context.followUp && state.chatId) {
				openId = `${REMOTE_SUBAGENT_PREFIX}${context.project.projectKey}:${state.chatId}`;
				this.open.set(openId, {
					id: openId, ref: context.project.ref, projectKey: context.project.projectKey, chatId: state.chatId,
					description: context.description, model: context.model, project: context.project.project, machine: context.project.machine,
					busy: false,
				});
				context.run.subagentId = openId;
				this.log("remote.tasks.kept_open", {});
			}
			return this.report(state, context, openId);
		} finally {
			finished = true;
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			host.dispose();
			stateChange.dispose();
			if (state.waiting !== undefined) {
				hooks.onWaiting?.(undefined);
			}
			context.run.steps = this.steps(state);
			view.close();
		}
	}

	private apply(message: HostMessage, state: FollowState, context: FollowContext, hooks: RemoteSubagentHooks): void {
		switch (message.type) {
			case "init": {
				state.messages = message.messages.map(copyMessage);
				// A follow-up's first init comes before the follow-up is sent (the view goes online after it).
				state.requiredUsers ??= userCount(state.messages) + 1;
				state.title = message.session.title;
				state.changes = message.changes;
				state.approvals = new Map(message.approvals.map(request => [request.id, request.title]));
				state.questions = new Map((message.questions ?? []).map(request => [request.id, questionTitle(request)]));
				state.turnUser = lastUserIndex(state.messages);
				state.assistantSeen = hasAssistantAfter(state.messages, state.turnUser);
				if (message.run.running) {
					state.runningSeen = true;
				}
				state.chatId ??= message.session.id;
				break;
			}
			case "messageAdded": {
				const added = copyMessage(message.message);
				const index = state.messages.findIndex(item => item.id === added.id);
				if (index >= 0) {
					state.messages[index] = added;
				} else {
					state.messages.push(added);
				}
				const at = index >= 0 ? index : state.messages.length - 1;
				if (added.role === "user") {
					// A new task in the chat: its turn starts after this message.
					state.turnUser = at;
					state.assistantSeen = false;
					state.runningSeen = false;
				} else if (at > state.turnUser) {
					state.assistantSeen = true;
				}
				break;
			}
			case "partAdded": {
				const message2 = state.messages.find(item => item.id === message.messageId);
				if (!message2) {
					break;
				}
				message2.parts.push(copyPart(message.part));
				if (message2.role === "assistant" && state.messages.indexOf(message2) > state.turnUser) {
					state.assistantSeen = true;
				}
				break;
			}
			case "textDelta": {
				const message2 = state.messages.find(item => item.id === message.messageId);
				if (!message2) {
					break;
				}
				appendText(message2.parts, message.kind, message.text);
				if (message2.role === "assistant" && state.messages.indexOf(message2) > state.turnUser) {
					state.assistantSeen = true;
				}
				break;
			}
			case "truncated": {
				const index = state.messages.findIndex(item => item.id === message.messageId);
				if (index >= 0) {
					state.messages.splice(index);
					state.turnUser = lastUserIndex(state.messages);
					state.assistantSeen = hasAssistantAfter(state.messages, state.turnUser);
				}
				break;
			}
			case "run": {
				if (message.run.running) {
					state.runningSeen = true;
				} else if (state.turnUser >= 0 && (state.runningSeen || state.assistantSeen) && userCount(state.messages) >= (state.requiredUsers ?? 1)) {
					state.finished = true;
				}
				break;
			}
			case "changes":
				state.changes = message.changes;
				break;
			case "approval":
				state.approvals.set(message.request.id, message.request.title);
				break;
			case "approvalResolved":
				state.approvals.delete(message.id);
				break;
			case "questions":
				state.questions.set(message.request.id, questionTitle(message.request));
				break;
			case "questionsResolved":
				state.questions.delete(message.id);
				break;
			default:
				break;
		}
		this.updateWaiting(state, context, hooks);
	}

	private updateWaiting(state: FollowState, context: FollowContext, hooks: RemoteSubagentHooks): void {
		const approval = [...state.approvals.values()][0];
		const question = [...state.questions.values()][0];
		const waiting = approval !== undefined
			? `approval in project "${context.project.project}": ${cut(approval, MAX_WAITING_TITLE_CHARS)}`
			: question !== undefined
				? `question in project "${context.project.project}": ${cut(question, MAX_WAITING_TITLE_CHARS)}`
				: undefined;
		if (waiting === state.waiting) {
			return;
		}
		state.waiting = waiting;
		state.waitingNotice = waiting ? `Waiting for the user in project "${context.project.project}" (in that window, or on a linked phone or browser)…` : undefined;
		if (waiting !== undefined) {
			this.log("remote.tasks.waiting", { kind: approval !== undefined ? "approval" : "question" });
		}
		hooks.onWaiting?.(waiting);
	}

	private onViewState(view: RemoteChatView, state: FollowState, context: FollowContext): void {
		if (view.state === "online") {
			state.chatId ??= view.chatId;
			state.onlineAt ??= this.now();
			state.offlineSince = undefined;
			return;
		}
		if (view.state === "offline" && state.onlineAt !== undefined && state.offlineSince === undefined) {
			state.offlineSince = this.now();
			state.offlineNotice ??= `Project "${context.project.project}" went offline; waiting for its window to come back.`;
			this.log("remote.tasks.offline", {});
		}
	}

	/** Stops the turn on the other side before this window lets go of the chat. */
	private async stop(view: RemoteChatView): Promise<void> {
		if (view.state === "online") {
			await view.command({ type: "stop" }).catch(() => undefined);
		}
	}

	private steps(state: FollowState): ChatSubagentStep[] {
		const steps = deriveSteps(state.messages, state.turnUser);
		if (state.offlineNotice) {
			steps.push({ kind: "notice", level: "warning", text: state.offlineNotice });
		}
		if (state.waitingNotice) {
			steps.push({ kind: "notice", level: "info", text: state.waitingNotice });
		}
		return steps.slice(-MAX_STEPS);
	}

	/** The turn's text after its last tool call, then changed files and where the chat lives. */
	private report(state: FollowState, context: FollowContext, openId: string | undefined): string {
		const parts = state.messages.slice(state.turnUser + 1)
			.filter(message => message.role === "assistant")
			.flatMap(message => message.parts);
		let lastTool = -1;
		for (let index = 0; index < parts.length; index++) {
			if (parts[index].kind === "toolCall") {
				lastTool = index;
			}
		}
		const text = parts.slice(lastTool + 1)
			.filter((part): part is Extract<ChatPart, { kind: "text" }> => part.kind === "text")
			.map(part => part.text)
			.join("")
			.trim();
		const files = state.changes?.files.map(file => file.path) ?? [];
		const title = state.title ?? context.description;
		const lines = [
			text || "The task finished without a report.",
			...(files.length > 0 ? [`Changed files: ${files.join(", ")}`] : []),
			`[Ran in project "${context.project.project}" on ${context.project.machine} as chat "${title}"; the chat stays there.]`,
		];
		if (openId) {
			lines.push(`Open as ${openId}: send follow-ups with subagentId, close it with close_subagent.`);
		}
		return lines.join("\n\n");
	}

	// ---- Picking the project and the model -------------------------------------------------------------------

	private resolveProject(account: RemoteAccountView, wanted: string): RemoteProject {
		const projects = allProjects(account);
		const lower = wanted.toLowerCase();
		const matches = projects.filter(project => project.ref.toLowerCase() === lower
			|| `${project.project}@${project.machine}`.toLowerCase() === lower
			|| project.project.toLowerCase() === lower)
			.filter((project, index, list) => list.findIndex(item => item.ref === project.ref) === index);
		if (matches.length > 1) {
			this.log("remote.tasks.rejected", { reason: "ambiguous_project", matches: matches.length });
			throw new Error(`Project "${wanted}" matches several projects: ${matches.map(project => `"${project.project}@${project.machine}"`).join(", ")}. Use the name@machine form.`);
		}
		if (matches.length === 0) {
			this.log("remote.tasks.rejected", { reason: "unknown_project" });
			const names = displayNames(projects);
			throw new Error(`Unknown project "${wanted}". ${names.length > 0 ? `Projects in other windows: ${names.join(", ")}.` : "No other project windows are available."} Call remote_projects to list them.`);
		}
		return matches[0];
	}

	private checkUsable(project: RemoteProject): void {
		const name = project.project;
		if (!project.online) {
			this.log("remote.tasks.rejected", { reason: "offline" });
			throw new Error(`Project "${name}" is offline: its VS Code window is closed. Open that window and try again.`);
		}
		if (!project.compatible) {
			this.log("remote.tasks.rejected", { reason: "incompatible" });
			throw new Error(`Project "${name}" runs a different SubHarness protocol version; update SubHarness in one of the windows.`);
		}
		if (project.acceptTasks === "off") {
			this.log("remote.tasks.rejected", { reason: "tasks_off" });
			throw new Error(`Project "${name}" does not take tasks; the user can allow them there with the llamacpp.remote.acceptTasks setting.`);
		}
		if (project.taskModels.length === 0) {
			this.log("remote.tasks.rejected", { reason: "no_models" });
			throw new Error(`Project "${name}" lists no task models, so no task can run there now.`);
		}
	}

	private pickModel(project: RemoteProject, wanted: string | undefined): RemoteTaskModel {
		const models = project.taskModels;
		const name = project.project;
		if (!wanted?.trim()) {
			if (models.length === 1) {
				return models[0];
			}
			this.log("remote.tasks.rejected", { reason: "model_required", models: models.length });
			throw new Error(`Project "${name}" offers ${models.length} task models: ${modelList(models)}. Pass model with the id or the label.`);
		}
		const lower = wanted.trim().toLowerCase();
		const found = models.filter(model => model.id.toLowerCase() === lower || model.label.toLowerCase() === lower);
		if (found.length === 0) {
			this.log("remote.tasks.rejected", { reason: "unknown_model" });
			throw new Error(`Project "${name}" has no task model "${wanted}". Its models: ${modelList(models)}.`);
		}
		const now = this.now();
		const available = found.filter(model => model.limitedUntil === undefined || model.limitedUntil <= now);
		if (available.length > 0) {
			return available[0];
		}
		const limited = found[0];
		this.log("remote.tasks.rejected", { reason: "model_limited" });
		const others = models.filter(model => model !== limited);
		throw new Error(`Task model "${limited.label}" in project "${name}" is limited until ${timeOf(limited.limitedUntil ?? now)}.${others.length > 0 ? ` Other models there: ${modelList(others)}.` : " It has no other models."}`);
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}

	private log(event: string, data: Record<string, unknown>): void {
		this.options.log?.(event, data);
	}
}

// ---- Helpers -------------------------------------------------------------------------------------------------

function allProjects(account: RemoteAccountView): RemoteProject[] {
	return account.machines.flatMap(machine => machine.projects);
}

/** Repeated names become name@machine, the form the errors and describeProjects use. */
function displayNames(projects: readonly RemoteProject[]): string[] {
	const counts = new Map<string, number>();
	for (const project of projects) {
		const key = project.project.toLowerCase();
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return projects.map(project => (counts.get(project.project.toLowerCase()) ?? 0) > 1 ? `${project.project}@${project.machine}` : project.project);
}

function modelList(models: readonly RemoteTaskModel[]): string {
	return models.map(model => `"${model.id}" (${model.label})`).join(", ");
}

/** The model's reset as the user reads it, in their time zone. */
function timeOf(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function userCount(messages: readonly ChatMessage[]): number {
	return messages.filter(message => message.role === "user").length;
}

function lastUserIndex(messages: readonly ChatMessage[]): number {
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index].role === "user") {
			return index;
		}
	}
	return -1;
}

function hasAssistantAfter(messages: readonly ChatMessage[], index: number): boolean {
	return messages.some((message, at) => at > index && message.role === "assistant");
}

function copyMessage(message: ChatMessage): ChatMessage {
	return { ...message, parts: message.parts.map(copyPart) };
}

function copyPart(part: ChatPart): ChatPart {
	return { ...part };
}

function appendText(parts: ChatPart[], kind: "text" | "thinking", text: string): void {
	for (let index = parts.length - 1; index >= 0; index--) {
		const part = parts[index];
		if (part.kind === kind) {
			parts[index] = { ...part, text: part.text + text };
			return;
		}
	}
	parts.push({ kind, text });
}

/** Tool calls, results, text and notices of the current turn, as the local subagent runner shows them. */
function deriveSteps(messages: readonly ChatMessage[], turnUser: number): ChatSubagentStep[] {
	const steps: ChatSubagentStep[] = [];
	const toolSteps = new Map<string, Extract<ChatSubagentStep, { kind: "tool" }>>();
	const add = (step: ChatSubagentStep): void => {
		if (steps.length >= MAX_STEPS) {
			steps.shift();
		}
		steps.push(step);
	};
	for (const message of messages.slice(turnUser + 1)) {
		if (message.role !== "assistant") {
			continue;
		}
		for (const part of message.parts) {
			if (part.kind === "toolCall") {
				const step: Extract<ChatSubagentStep, { kind: "tool" }> = {
					kind: "tool", name: part.name, summary: summarizeInput(part.input), input: formatInput(part.input),
				};
				toolSteps.set(part.callId, step);
				add(step);
			} else if (part.kind === "toolResult") {
				const step = toolSteps.get(part.callId);
				if (step) {
					const images = (part.images ?? []).map(image => `[image: ${image.name ?? image.mimeType}]`);
					const output = [part.text, ...images].filter(text => text.length > 0).join("\n");
					step.output = output.slice(0, MAX_OUTPUT_CHARS);
					step.outputChars = output.length;
					if (part.isError) {
						step.isError = true;
					}
				}
			} else if (part.kind === "text") {
				const last = steps.at(-1);
				if (last?.kind === "text") {
					last.text = (last.text + part.text).slice(-MAX_TEXT_STEP_CHARS);
				} else {
					add({ kind: "text", text: part.text.slice(-MAX_TEXT_STEP_CHARS) });
				}
			} else if (part.kind === "notice") {
				add({ kind: "notice", level: part.level, text: part.text });
			}
		}
	}
	return steps;
}

function summarizeInput(input: unknown): string {
	let text: string;
	try {
		text = typeof input === "string" ? input : JSON.stringify(input) ?? "";
	} catch {
		text = String(input);
	}
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > MAX_SUMMARY_CHARS ? `${line.slice(0, MAX_SUMMARY_CHARS - 1)}…` : line;
}

function formatInput(input: unknown): string {
	let text: string;
	try {
		text = JSON.stringify(input, null, 2) ?? "";
	} catch {
		text = String(input);
	}
	return text.length > MAX_INPUT_CHARS ? `${text.slice(0, MAX_INPUT_CHARS - 1)}…` : text;
}

function questionTitle(request: ChatQuestionRequest): string {
	return request.title ?? request.questions[0]?.header ?? request.questions[0]?.question ?? "the agent asked a question";
}

/** Cuts to `max` code points, so a surrogate pair is never split. */
function cut(text: string, max: number): string {
	if (text.length <= max) {
		return text;
	}
	const points = Array.from(text);
	return points.length <= max ? text : points.slice(0, max).join("");
}

function snapshot(run: ChatSubagentRun): ChatSubagentRun {
	return { ...run, steps: run.steps.map(step => ({ ...step })) };
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
