/**
 * Sender side of a cross-project task: finds another project's window, hands it a task over the chat channel,
 * follows the chat it starts as a subagent card, and keeps it open for follow-ups. The receiving side is
 * ChatChannelHost; this file imports VS Code only for CancellationError and the chat types.
 */
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { COMMAND_REPORTS_PREFIX } from "../chat/background-commands";
import type { RemoteSubagentHooks, RemoteSubagentRunner, RemoteSubagentView } from "../chat/chat-controller";
import type {
	ChatChangeSet, ChatMessage, ChatPart, ChatQuestionAnswer, ChatQuestionRequest, ChatSubagentRun, ChatSubagentStep, HostMessage,
} from "../chat/shared/protocol";
import { REMOTE_SUBAGENT_PREFIX } from "../chat/tools/subagent-tool";
import type { SubagentRequest } from "../chat/tools/types";
import { REMOTE_TASK_CHATS_LIMIT, REMOTE_TASK_LIMITS, type RemoteTaskChat, type RemoteTaskFile, type RemoteTaskRequest } from "./chat-protocol";
import { RemoteChatClient } from "./chat-client";
import { formatDiagnostics } from "./diagnostics";
import type { RemoteAccountView, RemoteChatView, RemoteChatViewState, RemoteProject } from "./client-session";
import { appLabel, type RemoteTaskModel } from "./protocol";

export interface RemoteTaskRunnerOptions {
	/** This window's account view; undefined while Remote is off, signed out or not connected. */
	account(): RemoteAccountView | undefined;
	/** What the other window shows as the sender; `projectKey` lets a task come back to this window. */
	self(): { project: string; machine: string; projectKey?: string };
	now?(): number;
	log?(event: string, data: Record<string, unknown>): void;
	/** How long the task may wait for the other window to accept it (default 12 min). */
	acceptTimeoutMs?: number;
	/** How long the other window may stay offline mid-task before the task fails (default 5 min). */
	offlineGraceMs?: number;
	/** Keeps the remote subagents across reloads (workspace state); without it they live in memory only. */
	store?: RemoteTaskStore;
	/** How long a connection check waits for a channel and for the answer (default 5 s each). */
	pingTimeoutMs?: number;
	/** Reads the workspace files a task sends; without it a task with files is refused. */
	readFiles?(paths: readonly string[]): Promise<RemoteTaskFile[]>;
	/** Saves the files a task's agent sent back; the paths the report lists. Without it they are not fetched. */
	saveReceived?(taskId: string, files: readonly RemoteTaskFile[]): Promise<string[]>;
}

export interface RemoteTaskStore {
	load(): unknown;
	save(entries: readonly StoredRemoteSubagent[]): void;
}

/** What survives a reload of an open or unfinished remote subagent. */
export interface StoredRemoteSubagent {
	id: string;
	ref: string;
	projectKey: string;
	chatId: string;
	description: string;
	model: RemoteTaskModel;
	project: string;
	machine: string;
	/** The task folder `.subharness/remote/<taskId>/` there; absent for subagents saved before 2.2.2. */
	taskId?: string;
	/** The chat here that started it; its agent sees it in open_subagents. */
	sessionId?: string;
	/** The task asked to stay open; otherwise it is forgotten once its report is in. */
	keepOpen: boolean;
	/** Its task was running when this window lost it (a reload, the other window offline): the next call collects the report. */
	pending: boolean;
	/** Its agent asked this and waits: the next call with its id answers with the prompt. */
	question?: RemoteQuestion;
	/** The task went into this existing chat there (since 2.2.3): follow-ups go in as tasks again. */
	chatTitle?: string;
	updatedAt: number;
}

/** A question of the agent there, as this side keeps it: enough to word it and to map an answer onto it. */
export interface RemoteQuestion {
	id: string;
	items: RemoteQuestionItem[];
}

export interface RemoteQuestionItem {
	header: string;
	question: string;
	/** The labels it offers. */
	options?: string[];
	multiSelect?: boolean;
	/** Own words are taken, not only a label. */
	freeform: boolean;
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
/** A turn cut short for a queued message is followed by the next one at once; without one for this long the task is over. */
const RESUME_GRACE_MS = 30_000;
/** How a chat hands itself the reports of its background subagents and commands: a queued message the user did not write. */
const BACKGROUND_REPORTS_PREFIXES = ["Background subagent reports:", COMMAND_REPORTS_PREFIX];
const isBackgroundReport = (text: string): boolean => BACKGROUND_REPORTS_PREFIXES.some(prefix => text.startsWith(prefix));
/** How often the follow loop rechecks the view, the clock and the token. */
const TICK_MS = 50;

const NO_ACCOUNT = "Remote is not connected in this window, so the task cannot go to another project. No subagent was started.";
/** Remote subagents kept across reloads; the oldest go first. */
const MAX_STORED = 50;
const DEFAULT_PING_TIMEOUT_MS = 5_000;
/** Remote events a diagnose reads from the other window. */
const DIAGNOSTIC_EVENTS = 50;

/** The other window went away mid-task; its chat goes on there, and the subagent stays to collect the report. */
class RemoteTaskLostError extends Error {}

/** A remote subagent that finished with keepOpen, or whose task this window lost; follow-ups reopen its chat. */
interface OpenRemoteSubagent extends StoredRemoteSubagent {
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
	questions: Map<string, ChatQuestionRequest>;
	/** A question for the agent here: the call returns it instead of waiting for the user there. */
	asked?: ChatQuestionRequest;
	/** The changed files of an existing chat when the task's turn began, by id: status and line counts. */
	baseline?: Map<string, string>;
	/** What hooks.onWaiting gets; undefined when the remote chat does not wait. */
	waiting?: string;
	waitingNotice?: string;
	offlineSince?: number;
	offlineNotice?: string;
	/** Set once the chat was live, so "closed" after that is not a decline. */
	onlineAt?: number;
	/** The view's state, for the card's notice until the chat is live. */
	viewState?: RemoteChatViewState;
	/** A run message said the turn is over. */
	finished: boolean;
	/**
	 * User messages the chat must hold before a finished run counts: one more than the first init showed. A
	 * follow-up's chat reports its previous turn as idle before the new task even arrives.
	 */
	requiredUsers?: number;
	/**
	 * The task's own message, once it is in the chat: the task runs from there. What the user writes in that chat
	 * later does not move the start of the task's answer.
	 */
	taskMessageId?: string;
	/** The task's message was taken out of the chat (edited or retried there): the next one stands in for it. */
	taskRewritten?: boolean;
	/** The messages of the first init: the same task may have been sent to this chat before. */
	earlier?: ReadonlySet<string>;
	/** Texts waiting in the chat's queue. */
	queued: readonly string[];
	/** When the task's turn gave way to a queued message; cleared once the next turn runs. */
	yieldedAt?: number;
	/** The user wrote in the chat while the task ran there. */
	interrupted?: boolean;
}

interface FollowContext {
	project: RemoteProject;
	model: RemoteTaskModel;
	description: string;
	/** The follow-up's text, sent once the chat is live again. */
	prompt: string;
	keepOpen: boolean;
	followUp: boolean;
	/** The call collects the report of a task this window lost; its prompt is not sent. */
	collect: boolean;
	/** The call answers the question the agent there asked; nothing is sent when the user there answered first. */
	answer?: { id: string; answers: ChatQuestionAnswer[] };
	/** The task goes into an existing chat there: the user's own, which may be busy and hold other turns. */
	existing?: { title: string };
	/** The chat here that runs the subagent. */
	sessionId?: string;
	/** The remote subagent this task is kept under, once its chat runs there. */
	entryId?: string;
	/** The sender's task id, which names the task folder in both projects. */
	taskId?: string;
	run: ChatSubagentRun;
	startedAt: number;
	acceptTimeoutMs: number;
	offlineGraceMs: number;
}

export class RemoteTaskRunner implements RemoteSubagentRunner, vscode.Disposable {
	private readonly open = new Map<string, OpenRemoteSubagent>();

	constructor(private readonly options: RemoteTaskRunnerOptions) {
		for (const entry of parseStored(options.store?.load())) {
			this.open.set(entry.id, { ...entry, busy: false });
		}
	}

	/** The remote subagents of a chat here, for its open_subagents list. */
	openFor(sessionId: string): RemoteSubagentView[] {
		return [...this.open.values()].filter(entry => entry.sessionId === sessionId).map(entry => ({
			id: entry.id, modelName: `${entry.model.label} · ${entry.project}`, description: entry.description, pending: entry.pending,
			...(entry.question ? { question: true } : {}),
		}));
	}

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
		let collect = false;
		let answer: FollowContext["answer"];
		let existing: FollowContext["existing"];
		if (followUp) {
			const id = request.subagentId ?? "";
			open = this.open.get(id);
			if (!open) {
				this.log("remote.tasks.rejected", { reason: "unknown_subagent" });
				throw new Error(`Unknown remote subagent ${id}; it was closed. Start a new task with project.`);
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
			if (open.question) {
				// Checked before the chat opens: a malformed answer goes back to the agent at once.
				answer = { id: open.question.id, answers: parseAnswers(open.question, request.prompt) };
			}
			project = known;
			model = open.model;
			description = open.description;
			collect = open.pending && !answer;
			if (open.chatTitle !== undefined && !collect && !answer) {
				// A follow-up into the user's own chat is a task again: marked, queued while that chat works, a turn of its own.
				existing = { title: open.chatTitle };
				task = { taskId: randomUUID(), from: this.options.self(), description, prompt: request.prompt, model: "", chatId: open.chatId };
				view = account.startTask(open.ref, task);
			} else {
				view = account.openChat(open.ref, open.chatId);
				if (open.chatTitle !== undefined) {
					existing = { title: open.chatTitle };
				}
			}
			open.busy = true;
			if (!collect && !answer) {
				// A reload before the report comes back leaves the follow-up to be collected.
				this.update(open, { pending: true });
			}
		} else {
			project = hooks.replyTo
				? this.resolveReply(account, request.project?.trim() ?? "", hooks.replyTo)
				: this.resolveProject(account, request.project?.trim() ?? "");
			this.checkUsable(project, !request.chat);
			let chatId: string | undefined;
			if (request.chat) {
				const chat = await this.resolveChat(account, project, request.chat);
				chatId = chat.id;
				existing = { title: chat.title };
				model = { id: "chat", label: chat.model ? `${chat.model} in "${cut(chat.title, 40)}"` : `chat "${cut(chat.title, 40)}"` };
			} else {
				model = this.pickModel(project, request.remoteModel);
			}
			description = cut(request.description.trim(), REMOTE_TASK_LIMITS.descriptionChars)
				|| cut(request.prompt.trim().split("\n")[0] ?? "", REMOTE_TASK_LIMITS.descriptionChars)
				|| "Remote task";
			if (request.prompt.length > REMOTE_TASK_LIMITS.promptChars) {
				this.log("remote.tasks.rejected", { reason: "prompt_too_long", promptChars: request.prompt.length });
				throw new Error(`The prompt is ${request.prompt.length.toLocaleString("en-US")} characters long; a task to another project carries at most ${REMOTE_TASK_LIMITS.promptChars.toLocaleString("en-US")}. Shorten it, or write the details in a file and point to it.`);
			}
			task = {
				taskId: randomUUID(), from: this.options.self(), description, prompt: request.prompt, model: chatId ? "" : model.id,
				...(chatId ? { chatId } : {}), ...(hooks.replyTo ? { depth: hooks.replyTo.depth } : {}),
			};
			if (request.files?.length) {
				task.files = await this.taskFiles(project, request.files);
			}
			view = account.startTask(project.ref, task);
		}

		const run: ChatSubagentRun = {
			callId: hooks.callId,
			description,
			modelId: model.id,
			modelName: `${model.label} · ${project.project}`,
			status: "running",
			steps: [],
			remote: true,
			startedAt,
			...(followUp && request.subagentId ? { subagentId: request.subagentId } : {}),
		};
		const context: FollowContext = {
			project, model, description, run, followUp, collect, startedAt, prompt: request.prompt,
			keepOpen: request.keepOpen === true,
			...(answer ? { answer } : {}),
			...(existing ? { existing } : {}),
			...(hooks.sessionId ? { sessionId: hooks.sessionId } : {}),
			...(open ? { entryId: open.id } : {}),
			...(task ? { taskId: task.taskId } : open?.taskId ? { taskId: open.taskId } : {}),
			acceptTimeoutMs: this.options.acceptTimeoutMs ?? DEFAULT_ACCEPT_TIMEOUT_MS,
			offlineGraceMs: this.options.offlineGraceMs ?? DEFAULT_OFFLINE_GRACE_MS,
		};
		this.log("remote.tasks.started", { followUp, collect, promptChars: request.prompt.length });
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
			throw this.afterFailure(context, error, stopped);
		} finally {
			if (open) {
				open.busy = false;
			}
			const kept = context.entryId ? this.open.get(context.entryId) : undefined;
			if (kept) {
				kept.busy = false;
			}
			run.durationMs = this.now() - startedAt;
			hooks.onFinish(snapshot(run));
		}
	}

	/** Forgets an open remote subagent; its chat stays in the other project. */
	async close(subagentId: string): Promise<string> {
		const open = this.open.get(subagentId);
		if (!open) {
			throw new Error(`Unknown remote subagent ${subagentId}; it was closed.`);
		}
		this.open.delete(subagentId);
		this.save();
		this.log("remote.tasks.closed", {});
		return `Closed ${subagentId}; its chat stays in project "${open.project}".`;
	}

	/**
	 * Text for the remote_projects tool; `focus` names one project to list with all its models. `check` pings the
	 * windows, `diagnose` reads the tail of the focused window's Remote events.
	 */
	async describeProjects(focus?: string, options: { check?: boolean; diagnose?: boolean } = {}): Promise<string> {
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
		const parts = [formatProjects(projects, this.now(), focus)];
		if (focus?.trim()) {
			parts.push(await this.listChats(account, projects, focus));
		}
		if (options.check) {
			parts.push(await this.checkProjects(account, projects, focus));
		}
		if (options.diagnose) {
			parts.push(await this.diagnoseProjects(account, projects, focus));
		}
		return parts.filter(Boolean).join("\n");
	}

	/**
	 * Pings each online window (or the focused one) over a fresh channel: whether it answers, how fast, and what it
	 * reports. No model runs. A window before 2.2.2 does not know ping and stays silent.
	 */
	private async checkProjects(account: RemoteAccountView, projects: readonly RemoteProject[], focus: string | undefined): Promise<string> {
		const names = displayNames(projects);
		const picked = focus?.trim() ? matchProjects(projects, names, focus) : projects.flatMap((project, index) => project.online ? [index] : []);
		if (picked.length === 0) {
			return "Connection check: no online window to check.";
		}
		const lines = await Promise.all(picked.map(async index => {
			const project = projects[index];
			const name = `"${names[index]}"`;
			if (!project.online || !project.endpointId) {
				return `- ${name}: offline, not checked`;
			}
			if (!project.features.includes("ping")) {
				return `- ${name}: online, but ${appLabel(project.app)} there has no connection check; update SubHarness there to 2.2.2 or later`;
			}
			const started = Date.now();
			const line = await this.exchange(account, project.endpointId, async (client, timeoutMs) => {
				const opened = Date.now() - started;
				const pong = await client.ping(timeoutMs);
				if (!pong) {
					return `channel opened in ${opened} ms, no answer to the check (SubHarness there is older than 2.2.2)`;
				}
				const state = [
					pong.app?.startsWith("vscode/") ? `SubHarness ${pong.app.slice("vscode/".length)}` : pong.app,
					pong.acceptTasks ? `tasks: ${pong.acceptTasks}` : undefined,
					pong.models !== undefined ? `${pong.models} task model${pong.models === 1 ? "" : "s"}` : undefined,
					pong.running ? `${pong.running} chat${pong.running === 1 ? "" : "s"} running` : undefined,
				].filter(Boolean).join(", ");
				return `answered in ${Date.now() - started} ms (channel ${opened} ms)${state ? `; ${state}` : ""}`;
			});
			return `- ${name}: ${line}`;
		}));
		this.log("remote.tasks.checked", { windows: picked.length });
		return ["Connection check (no model ran):", ...lines].join("\n");
	}

	/** The newest chats of the focused window, for a task into one of them; nothing for a window before 2.2.3. */
	private async listChats(account: RemoteAccountView, projects: readonly RemoteProject[], focus: string): Promise<string> {
		const names = displayNames(projects);
		const blocks = await Promise.all(matchProjects(projects, names, focus).map(async index => {
			const project = projects[index];
			if (!project.online || !project.endpointId || project.acceptTasks === "off" || !project.taskTargets.includes("chat") || !project.features.includes("chats.list")) {
				return "";
			}
			const name = `"${names[index]}"`;
			const listed = await this.exchangeValue(account, project.endpointId, (client, timeoutMs) => client.listChats(REMOTE_TASK_CHATS_LIMIT, timeoutMs), () => undefined);
			if (!listed) {
				return `Chats of ${name}: no answer; the window may be busy or its connection down.`;
			}
			if (listed.reason || listed.chats.length === 0) {
				return `Chats of ${name}: ${listed.reason ?? "none yet"}.`;
			}
			const now = this.now();
			return [
				`Chats of ${name}, newest first. To add the task to one, which then runs on that chat's model with its context, call subagent with project ${name} and chat "<id>" (no model):`,
				...listed.chats.map(chat => {
					const marks = [chat.model, chat.shared ? "shared ⇅" : undefined, chat.delegated ? "⇄ a task from another project, takes no tasks" : undefined].filter(Boolean).join(", ");
					return `- ${chat.id} "${cut(chat.title, 80)}": ${chat.state}, ${ago(now, chat.updatedAt)}${marks ? `; ${marks}` : ""}`;
				}),
			].join("\n");
		}));
		this.log("remote.tasks.chats_listed", { windows: blocks.filter(Boolean).length });
		return blocks.filter(Boolean).join("\n");
	}

	/** The tail of the focused window's Remote events, for finding why its connection or its tasks fail. */
	private async diagnoseProjects(account: RemoteAccountView, projects: readonly RemoteProject[], focus: string | undefined): Promise<string> {
		if (!focus?.trim()) {
			return "diagnose reads one window's events: name it with project.";
		}
		const names = displayNames(projects);
		const blocks = await Promise.all(matchProjects(projects, names, focus).map(async index => {
			const project = projects[index];
			const name = `"${names[index]}"`;
			if (!project.online || !project.endpointId) {
				return `Remote events of ${name}: the window is offline, so they cannot be read.`;
			}
			if (!project.features.includes("diagnostics")) {
				return `Remote events of ${name}: ${appLabel(project.app)} there does not share them; update SubHarness there to 2.2.2 or later.`;
			}
			return await this.exchange(account, project.endpointId, async (client, timeoutMs) => {
				const answer = await client.diagnostics(DIAGNOSTIC_EVENTS, timeoutMs);
				return answer
					? formatDiagnostics(name, answer, Date.now())
					: `Remote events of ${name}: no answer (SubHarness there is older than 2.2.2).`;
			}, reason => `Remote events of ${name}: ${reason}.`);
		}));
		this.log("remote.tasks.diagnosed", { windows: blocks.length });
		return blocks.join("\n");
	}

	/**
	 * One exchange with a window over a fresh channel, closed afterwards. When no channel opens, the text says why;
	 * `unreachable` words it for the caller.
	 */
	private exchange(
		account: RemoteAccountView, endpointId: string, use: (client: RemoteChatClient, timeoutMs: number) => Promise<string>,
		unreachable: (reason: string) => string = reason => reason,
	): Promise<string> {
		return this.exchangeValue(account, endpointId, use, unreachable);
	}

	private async exchangeValue<T>(
		account: RemoteAccountView, endpointId: string, use: (client: RemoteChatClient, timeoutMs: number) => Promise<T>,
		unreachable: (reason: string) => T,
	): Promise<T> {
		const timeoutMs = this.options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
		let client: RemoteChatClient | undefined;
		try {
			client = await withTimeout(RemoteChatClient.connect(account.endpoint, endpointId), timeoutMs);
			if (!client) {
				return unreachable(`no channel within ${seconds(timeoutMs)}; the window may be busy or its connection down`);
			}
			return await use(client, timeoutMs);
		} catch (error) {
			return unreachable(`could not connect: ${messageOf(error)}`);
		} finally {
			client?.close();
		}
	}

	dispose(): void {
		this.open.clear();
	}

	// ---- Files of a task -------------------------------------------------------------------------------------

	/** The files a new task sends; a window that would drop them (before 2.2.2) is refused instead. */
	private async taskFiles(project: RemoteProject, paths: readonly string[]): Promise<RemoteTaskFile[]> {
		if (!this.options.readFiles) {
			throw new Error("This window cannot send files with a task (no workspace folder is open).");
		}
		if (!project.features.includes("task.files")) {
			this.log("remote.tasks.rejected", { reason: "files_unsupported" });
			throw new Error(`Project "${project.project}" runs ${appLabel(project.app)}, which drops files sent with a task; update SubHarness there to 2.2.2 or later, or write the content into the prompt.`);
		}
		const files = await this.options.readFiles(paths);
		this.log("remote.tasks.files", { files: files.length });
		return files;
	}

	/** After the turn: the files the agent there left for this one, saved here; none when it left none or cannot say. */
	private async receiveFiles(context: FollowContext): Promise<string[]> {
		const account = this.options.account();
		const project = account?.project(context.project.ref);
		if (!account || !context.taskId || !this.options.saveReceived || !project?.online || !project.endpointId || !project.features.includes("task.files")) {
			return [];
		}
		const timeoutMs = this.options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
		let client: RemoteChatClient | undefined;
		try {
			client = await withTimeout(RemoteChatClient.connect(account.endpoint, project.endpointId), timeoutMs);
			// Up to 10 MiB come back: more time than a ping.
			const files = client ? await client.taskFiles(context.taskId, timeoutMs * 6) : undefined;
			if (!files?.length) {
				return [];
			}
			const saved = await this.options.saveReceived(context.taskId, files);
			this.log("remote.tasks.files_received", { files: saved.length });
			return saved;
		} catch (error) {
			this.log("remote.tasks.files_failed", { message: messageOf(error) });
			return [];
		} finally {
			client?.close();
		}
	}

	// ---- Remote subagents across reloads ---------------------------------------------------------------------

	/** The task runs in that chat now; until its report is in, a reload leaves it to be collected. */
	private remember(context: FollowContext, chatId: string): OpenRemoteSubagent {
		const id = `${REMOTE_SUBAGENT_PREFIX}${context.project.projectKey}:${chatId}`;
		const entry: OpenRemoteSubagent = this.open.get(id) ?? {
			id, ref: context.project.ref, projectKey: context.project.projectKey, chatId,
			description: context.description, model: context.model, project: context.project.project, machine: context.project.machine,
			...(context.taskId ? { taskId: context.taskId } : {}),
			...(context.sessionId ? { sessionId: context.sessionId } : {}),
			...(context.existing ? { chatTitle: context.existing.title } : {}),
			keepOpen: context.keepOpen, pending: true, updatedAt: this.now(), busy: true,
		};
		this.open.set(id, entry);
		context.entryId = id;
		this.save();
		return entry;
	}

	private update(entry: OpenRemoteSubagent, patch: Partial<Pick<StoredRemoteSubagent, "pending" | "keepOpen" | "question">>): void {
		Object.assign(entry, patch, { updatedAt: this.now() });
		if (entry.question === undefined) {
			delete entry.question;
		}
		this.save();
	}

	private forget(id: string): void {
		if (this.open.delete(id)) {
			this.save();
		}
	}

	private save(): void {
		const entries = [...this.open.values()]
			.sort((left, right) => left.updatedAt - right.updatedAt)
			.slice(-MAX_STORED)
			.map(({ busy: _busy, ...entry }) => entry);
		try {
			this.options.store?.save(entries);
		} catch (error) {
			this.log("remote.tasks.save_failed", { message: messageOf(error) });
		}
	}

	/**
	 * After a failed or stopped task: a window gone mid-task keeps the subagent to collect the report later, and
	 * says how; a stop or any other end forgets it unless it stays open.
	 */
	private afterFailure(context: FollowContext, error: unknown, stopped: boolean): unknown {
		const entry = context.entryId ? this.open.get(context.entryId) : undefined;
		if (!entry) {
			return error;
		}
		if (!stopped && error instanceof RemoteTaskLostError) {
			this.update(entry, { pending: true });
			this.log("remote.tasks.lost", {});
			return new Error(`${error.message} To collect its report once that window is back, call subagent with subagentId "${entry.id}" (the prompt is not sent).`);
		}
		if (entry.keepOpen || context.keepOpen) {
			this.update(entry, { pending: false, keepOpen: true, question: undefined });
		} else {
			this.forget(entry.id);
		}
		return error;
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
			...(context.followUp || context.existing ? {} : { requiredUsers: 1 }),
			approvals: new Map(), questions: new Map(), queued: [],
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
			context.run.steps = this.steps(state, context);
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
		// A task into an existing chat carries its prompt in task.start; a follow-up sends it once the chat is live.
		let sent = !context.followUp || context.collect || context.existing !== undefined;
		let entry: OpenRemoteSubagent | undefined = context.entryId ? this.open.get(context.entryId) : undefined;
		state.viewState = view.state;
		if (view.state === "online") {
			this.onViewState(view, state, context);
		}
		// The card shows at once what the task waits for.
		schedule();
		try {
			for (;;) {
				if (token.isCancellationRequested) {
					await this.stop(view, state, context);
					throw new vscode.CancellationError();
				}
				if (state.yieldedAt !== undefined && view.state === "online" && this.now() - state.yieldedAt > RESUME_GRACE_MS) {
					// The queued message was taken back or could not be sent: nothing goes on there.
					state.finished = true;
				}
				if (state.finished || state.asked) {
					break;
				}
				if (!entry && state.onlineAt !== undefined && state.chatId) {
					// The task runs there now: a reload of this window can collect its report.
					entry = this.remember(context, state.chatId);
				}
				if (!sent && view.state === "online" && context.answer) {
					// The chat's init is in: if the user there answered first, this call only collects the report.
					const waiting = state.questions.has(context.answer.id);
					sent = !waiting || await view.command({ type: "answerQuestions", id: context.answer.id, answers: context.answer.answers });
					if (sent) {
						this.log("remote.tasks.answered", { by: waiting ? "agent" : "user" });
						if (entry) {
							this.update(entry, { question: undefined });
						}
					}
				} else if (!sent && view.state === "online") {
					// A follow-up: the chat is live again, so the new task goes out.
					sent = await view.command({ type: "send", text: context.prompt });
					if (sent) {
						this.log("remote.tasks.follow_up_sent", {});
					}
				}
				if (view.state === "closed") {
					if (state.onlineAt === undefined) {
						if (context.followUp && !context.existing) {
							throw new Error(`The chat in project "${context.project.project}" is not available any more: ${view.reason ?? "it was closed."}`);
						}
						throw new Error(`Project "${context.project.project}" declined the task: ${view.reason ?? "no reason was given."}`);
					}
					throw new Error(`The chat in project "${context.project.project}" closed before the task finished${view.reason ? `: ${view.reason}` : "."}`);
				}
				const at = this.now();
				if (state.onlineAt === undefined && at - context.startedAt > context.acceptTimeoutMs) {
					const minutes = Math.max(1, Math.round(context.acceptTimeoutMs / 60_000));
					if (context.followUp) {
						throw new RemoteTaskLostError(`The chat in project "${context.project.project}" did not come back within ${minutes} min; its chat stays there.`);
					}
					throw new Error(`Project "${context.project.project}" did not accept the task within ${minutes} min; no task was started there.`);
				}
				if (state.offlineSince !== undefined && at - state.offlineSince > context.offlineGraceMs) {
					throw new RemoteTaskLostError(`The window of project "${context.project.project}" went offline before the task finished; its chat stays there.`);
				}
				await new Promise<void>(resolve => setTimeout(resolve, TICK_MS));
			}
			entry ??= state.chatId ? this.remember(context, state.chatId) : undefined;
			if (state.asked && entry) {
				// The turn there waits on this agent: the question is the result, the next call answers it.
				this.update(entry, { pending: true, question: remoteQuestion(state.asked) });
				this.log("remote.tasks.asked", { questions: state.asked.questions.length });
				return questionReport(state.asked, context.project.project, entry.id);
			}
			let openId: string | undefined;
			if (entry && (entry.keepOpen || context.keepOpen)) {
				this.update(entry, { pending: false, keepOpen: true, question: undefined });
				if (!context.followUp) {
					openId = entry.id;
					context.run.subagentId = openId;
					this.log("remote.tasks.kept_open", {});
				}
			} else if (entry) {
				this.forget(entry.id);
			}
			const received = await this.receiveFiles(context);
			return this.report(state, context, openId, received);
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
			// The final card: what the task waited for is over either way.
			context.run.steps = this.steps(state, context, true);
			view.close();
		}
	}

	private apply(message: HostMessage, state: FollowState, context: FollowContext, hooks: RemoteSubagentHooks): void {
		switch (message.type) {
			case "init": {
				state.messages = message.messages.map(copyMessage);
				// A follow-up's first init comes before the follow-up is sent (the view goes online after it); a collect sends none.
				state.requiredUsers ??= userCount(state.messages) + (context.collect || context.answer ? 0 : 1);
				state.title = message.session.title;
				state.changes = message.changes;
				state.approvals = new Map(message.approvals.map(request => [request.id, request.title]));
				state.questions = new Map((message.questions ?? []).map(request => [request.id, request]));
				state.queued = (message.queued ?? []).map(item => item.text);
				state.earlier ??= new Set(state.messages.map(item => item.id));
				state.taskMessageId ??= taskMessageIn(state, context);
				state.turnUser = taskIndex(state);
				state.assistantSeen = hasAssistantAfter(state.messages, state.turnUser);
				if (message.run.running) {
					state.runningSeen = true;
					state.yieldedAt = undefined;
				}
				state.chatId ??= message.session.id;
				if ((context.collect || context.answer) && !message.run.running && state.turnUser >= 0 && state.assistantSeen) {
					// The lost task finished there meanwhile (its question answered there): its answer is already in the chat.
					state.finished = true;
				}
				break;
			}
			case "messageAdded": {
				if (state.finished) {
					// The chat's next turn, which is not this task's.
					break;
				}
				const added = copyMessage(message.message);
				const index = state.messages.findIndex(item => item.id === added.id);
				if (index >= 0) {
					state.messages[index] = added;
				} else {
					state.messages.push(added);
				}
				const at = index >= 0 ? index : state.messages.length - 1;
				if (added.role === "user" && state.taskMessageId !== undefined) {
					// The task goes on after what the user added there, or after the reports of its background work.
					if (added.id !== state.taskMessageId && !isBackgroundReport(messageText(added))) {
						state.interrupted = true;
					}
				} else if (added.role === "user") {
					// A new task in the chat: its turn starts after this message.
					state.turnUser = at;
					state.assistantSeen = false;
					state.runningSeen = false;
					state.taskMessageId = taskMessageIn(state, context);
					if (context.existing && state.baseline === undefined && state.taskMessageId !== undefined) {
						// What the chat had changed before; the report names only what this turn adds.
						state.baseline = changeSignatures(state.changes);
					}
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
					if (state.taskMessageId !== undefined && !state.messages.some(item => item.id === state.taskMessageId)) {
						state.taskMessageId = undefined;
						state.taskRewritten = true;
					}
					state.turnUser = taskIndex(state);
					state.assistantSeen = hasAssistantAfter(state.messages, state.turnUser);
				}
				break;
			}
			case "run": {
				if (message.run.running) {
					state.runningSeen = true;
					state.yieldedAt = undefined;
				} else if (state.turnUser >= 0 && (state.runningSeen || state.assistantSeen) && state.taskMessageId !== undefined) {
					if (goesOn(state)) {
						state.yieldedAt = this.now();
						state.runningSeen = false;
						state.assistantSeen = false;
						this.log("remote.tasks.yielded", {});
					} else {
						state.finished = true;
					}
				}
				break;
			}
			case "queued":
				state.queued = message.queued.map(item => item.text);
				break;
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
				state.questions.set(message.request.id, message.request);
				break;
			case "questionsResolved":
				state.questions.delete(message.id);
				break;
			default:
				break;
		}
		// Questions of this task's turn go to the agent here first; the one this call answers is not asked again.
		state.asked ??= [...state.questions.values()].find(request => request.id !== context.answer?.id && inTaskTurn(state, request.messageId));
		this.updateWaiting(state, context, hooks);
	}

	private updateWaiting(state: FollowState, context: FollowContext, hooks: RemoteSubagentHooks): void {
		const approval = [...state.approvals.values()][0];
		const request = [...state.questions.values()][0];
		const question = request ? questionTitle(request) : undefined;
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
		state.viewState = view.state;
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

	/**
	 * Stops the task on the other side before this window lets go of the chat. A task still waiting in someone's busy
	 * chat is withdrawn instead, so the turn running there goes on.
	 */
	private async stop(view: RemoteChatView, state: FollowState, context: FollowContext): Promise<void> {
		if (view.state !== "online") {
			return;
		}
		const waiting = context.existing !== undefined && context.taskId !== undefined && state.taskMessageId === undefined;
		await view.command(waiting ? { type: "removeQueued", id: context.taskId! } : { type: "stop" }).catch(() => undefined);
	}

	private steps(state: FollowState, context: FollowContext, final = false): ChatSubagentStep[] {
		const steps = deriveSteps(state.messages, state.turnUser);
		const pending = final ? undefined : pendingNotice(state, context);
		if (pending) {
			steps.push({ kind: "notice", level: "info", text: pending });
		}
		if (state.offlineNotice) {
			steps.push({ kind: "notice", level: "warning", text: state.offlineNotice });
		}
		if (!final && context.existing && state.onlineAt !== undefined && state.requiredUsers !== undefined && state.taskMessageId === undefined) {
			steps.push({ kind: "notice", level: "info", text: `Queued in chat "${cut(context.existing.title, MAX_WAITING_TITLE_CHARS)}" of project "${context.project.project}"; it starts when that chat's current turn ends.` });
		}
		if (state.asked) {
			steps.push({ kind: "notice", level: "info", text: `The agent there asks: ${cut(questionTitle(state.asked), MAX_WAITING_TITLE_CHARS)}. This agent answers it with the subagent id, or the user answers there.` });
		} else if (state.waitingNotice) {
			steps.push({ kind: "notice", level: "info", text: state.waitingNotice });
		}
		return steps.slice(-MAX_STEPS);
	}

	/** The text after the last tool call of each answer to the task, then changed files and where the chat lives. */
	private report(state: FollowState, context: FollowContext, openId: string | undefined, received: readonly string[] = []): string {
		const answers = state.messages.slice(state.turnUser + 1).filter(message => message.role === "assistant");
		const parts = answers.flatMap(message => message.parts);
		const text = answers.map(message => closingText(message.parts)).filter(Boolean).join("\n\n");
		const baseline = state.baseline;
		const signatures = changeSignatures(state.changes);
		const files = (state.changes?.files ?? []).filter(file => !baseline || baseline.get(file.id) !== signatures.get(file.id)).map(file => file.path);
		const title = state.title ?? context.description;
		const lines = [
			text || fallbackReport(parts),
			...(files.length > 0 ? [`Changed files: ${files.join(", ")}`] : []),
			...(received.length > 0 ? [`Files sent back, saved here: ${received.join(", ")}`] : []),
			...(state.interrupted ? ["[The user wrote in that chat while the task ran, so its last answer may be about their message too.]"] : []),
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
		const names = displayNames(projects);
		const matches = matchProjects(projects, names, wanted);
		if (matches.length > 1) {
			this.log("remote.tasks.rejected", { reason: "ambiguous_project", matches: matches.length });
			throw new Error(`Project "${wanted}" matches several projects: ${matches.map(index => `"${names[index]}"`).join(", ")}. Use one of these names.`);
		}
		if (matches.length === 0) {
			// A model that names its own project wants a local subagent: say so, or it repeats the call with another name.
			if (wanted.trim().toLowerCase() === this.options.self().project.trim().toLowerCase()) {
				this.log("remote.tasks.rejected", { reason: "own_project" });
				throw new Error(`"${wanted}" is this window's own project. Leave project out to run the task here on one of the subagent models; project is only for another window's project.`);
			}
			this.log("remote.tasks.rejected", { reason: "unknown_project" });
			throw new Error(`Unknown project "${wanted}". ${names.length > 0 ? `Projects in other windows: ${names.join(", ")}.` : "No other project windows are available."} Call remote_projects to list them.`);
		}
		return projects[matches[0]];
	}

	/** A chat that runs a task hands a task back to the window that sent it, and to no other project. */
	private resolveReply(account: RemoteAccountView, wanted: string, sender: NonNullable<RemoteSubagentHooks["replyTo"]>): RemoteProject {
		const projects = allProjects(account);
		const names = displayNames(projects);
		const own = projects.flatMap((project, index) => (sender.ref
			? project.ref === sender.ref
			: project.project === sender.project && project.machine === sender.machine) ? [index] : []);
		if (own.length === 0) {
			this.log("remote.tasks.rejected", { reason: "sender_gone" });
			throw new Error(`Project "${sender.project}" on ${sender.machine}, which sent this task, is not listed now (its window may be closed). No task was started; report back what is needed instead.`);
		}
		const matches = new Set(matchProjects(projects, names, wanted));
		const index = own.find(candidate => matches.has(candidate));
		if (index === undefined) {
			this.log("remote.tasks.rejected", { reason: "not_sender" });
			throw new Error(`This chat runs a task from project "${sender.project}", so it can hand a task back to that project only (project "${names[own[0]]}"), not to "${wanted}".`);
		}
		this.log("remote.tasks.reply", { depth: sender.depth });
		return projects[index];
	}

	/**
	 * The chat a task goes into: an id from the window's chat list, or a title only one chat there has. An id past the
	 * newest REMOTE_TASK_CHATS_LIMIT chats goes as given; the window checks it.
	 */
	private async resolveChat(account: RemoteAccountView, project: RemoteProject, wanted: string): Promise<RemoteTaskChat> {
		const name = project.project;
		if (!project.taskTargets.includes("chat") || !project.features.includes("task.chat")) {
			this.log("remote.tasks.rejected", { reason: "chat_unsupported" });
			throw new Error(`Project "${name}" runs ${appLabel(project.app)}, which takes tasks only into new chats; tasks into existing chats need SubHarness 2.2.3 there. Update SubHarness in that window, or leave chat out to start a new chat.`);
		}
		const listed = await this.exchangeValue(account, project.endpointId ?? "", (client, timeoutMs) => client.listChats(REMOTE_TASK_CHATS_LIMIT, timeoutMs), () => undefined);
		if (!listed || listed.reason) {
			this.log("remote.tasks.rejected", { reason: "chats_unlisted" });
			throw new Error(`Project "${name}" did not list its chats${listed?.reason ? `: ${listed.reason}` : "; its window may be busy or its connection down"}. No task was sent.`);
		}
		const id = wanted.trim();
		const lower = id.toLowerCase();
		const byTitle = listed.chats.filter(chat => chat.title.trim().toLowerCase() === lower);
		const found = listed.chats.find(chat => chat.id === id) ?? (byTitle.length === 1 ? byTitle[0] : undefined);
		if (found?.delegated) {
			this.log("remote.tasks.rejected", { reason: "chat_delegated" });
			throw new Error(`Chat "${found.title}" in project "${name}" runs a task from another project, so it takes no tasks. Pick another chat, or leave chat out to start a new one.`);
		}
		if (found) {
			return found;
		}
		if (byTitle.length === 0 && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
			return { id, title: id, state: "idle", updatedAt: 0, shared: false, delegated: false };
		}
		this.log("remote.tasks.rejected", { reason: byTitle.length > 1 ? "chat_ambiguous" : "chat_unknown" });
		const list = (byTitle.length > 1 ? byTitle : listed.chats).map(chat => `${chat.id} "${cut(chat.title, 60)}"`).join("; ") || "none";
		throw new Error(byTitle.length > 1
			? `Several chats of project "${name}" are titled "${wanted}": ${list}. Pass chat with one of these ids.`
			: `Project "${name}" has no chat "${wanted}" among its newest. Its chats: ${list}. Pass chat with an id from remote_projects with project "${name}".`);
	}

	private checkUsable(project: RemoteProject, needsModels = true): void {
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
		if (needsModels && project.taskModels.length === 0) {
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

/** The value, or undefined once `ms` pass; a late value is closed when it is a client. */
async function withTimeout<T extends { close(): void }>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<undefined>(resolve => {
		timer = setTimeout(() => {
			timedOut = true;
			resolve(undefined);
		}, ms);
	});
	void promise.then(value => { if (timedOut) { value.close(); } }, () => undefined);
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** "5 min ago" and the like, for the chat list. */
function ago(now: number, at: number): string {
	const minutes = Math.max(0, Math.round((now - at) / 60_000));
	return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1_440)} d ago`;
}

/** Changed files by id with their status and line counts, to tell what a turn added to a chat's set. */
function changeSignatures(changes: ChatChangeSet | undefined): Map<string, string> {
	return new Map((changes?.files ?? []).map(file => [file.id, `${file.status}:${file.additions ?? ""}:${file.deletions ?? ""}`]));
}

/** The message is in this task's turn: after the task's user message, once that has arrived. */
function inTaskTurn(state: FollowState, messageId: string): boolean {
	return state.taskMessageId !== undefined && state.messages.findIndex(message => message.id === messageId) > state.turnUser;
}

function messageText(message: ChatMessage): string {
	return message.parts.flatMap(part => part.kind === "text" ? [part.text] : []).join("");
}

/**
 * The id of the task's own message, once the chat holds it. In the user's own chat another message can go first while
 * the task waits, so there the message has to carry the task's prompt or id.
 */
function taskMessageIn(state: FollowState, context: FollowContext): string | undefined {
	if (context.existing && !context.collect && !context.answer && !state.taskRewritten) {
		const prompt = context.prompt.trim();
		return state.messages.findLast(message => {
			const text = message.role === "user" ? messageText(message) : "";
			return (context.taskId !== undefined && text.includes(context.taskId))
				|| (prompt !== "" && !state.earlier?.has(message.id) && text.includes(prompt));
		})?.id;
	}
	return userCount(state.messages) >= (state.requiredUsers ?? 1) ? state.messages[lastUserIndex(state.messages)]?.id : undefined;
}

/** Where the task's turn starts: its own message, or the newest user message until that one is in the chat. */
function taskIndex(state: FollowState): number {
	const own = state.taskMessageId === undefined ? -1 : state.messages.findIndex(message => message.id === state.taskMessageId);
	return own >= 0 ? own : lastUserIndex(state.messages);
}

/** The text after an answer's last tool call; empty for a turn cut short after a tool round. */
function closingText(parts: readonly ChatPart[]): string {
	const lastTool = parts.findLastIndex(part => part.kind === "toolCall");
	return parts.slice(lastTool + 1).flatMap(part => part.kind === "text" ? [part.text] : []).join("").trim();
}

/**
 * The turn that just ended is not the end of the task: it gave way to a queued message after a tool round, or its
 * background subagents' reports are queued. A turn that ended with its report is done, whatever the user sent next.
 */
function goesOn(state: FollowState): boolean {
	if (state.queued.length === 0) {
		return false;
	}
	const answer = state.messages.findLast((message, index) => index > state.turnUser && message.role === "assistant");
	return state.queued.some(isBackgroundReport) || !answer || closingText(answer.parts) === "";
}

function seconds(ms: number): string {
	return `${Math.round(ms / 100) / 10} s`;
}

// ---- Questions of the agent there ----------------------------------------------------------------------------

const MAX_QUESTION_ITEMS = 10;
const MAX_QUESTION_CHARS = 300;

function remoteQuestion(request: ChatQuestionRequest): RemoteQuestion {
	return {
		id: request.id,
		items: request.questions.slice(0, MAX_QUESTION_ITEMS).map(question => ({
			header: question.header,
			question: cut(question.question, MAX_QUESTION_CHARS),
			...(question.options?.length ? { options: question.options.map(option => option.label) } : {}),
			...(question.multiSelect ? { multiSelect: true } : {}),
			freeform: question.allowFreeformInput !== false || !question.options?.length,
		})),
	};
}

function parseQuestion(value: unknown): RemoteQuestion | undefined {
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	if (typeof record.id !== "string" || !record.id || record.id.length > 200 || !Array.isArray(record.items)
		|| record.items.length === 0 || record.items.length > MAX_QUESTION_ITEMS) {
		return undefined;
	}
	const items: RemoteQuestionItem[] = [];
	for (const raw of record.items as unknown[]) {
		const item = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
		const options = item.options;
		if (typeof item.header !== "string" || !item.header || typeof item.question !== "string"
			|| (options !== undefined && (!Array.isArray(options) || !options.every(option => typeof option === "string")))) {
			return undefined;
		}
		items.push({
			header: item.header, question: item.question,
			...(Array.isArray(options) && options.length > 0 ? { options: options as string[] } : {}),
			...(item.multiSelect === true ? { multiSelect: true } : {}),
			freeform: item.freeform !== false,
		});
	}
	return { id: record.id, items };
}

/**
 * The agent's prompt as answers: a line "Header: answer" per question, or the whole prompt for a single one. An
 * answer that names an offered label selects it (several with ";" where allowed); other words go as free text.
 */
export function parseAnswers(question: RemoteQuestion, prompt: string): ChatQuestionAnswer[] {
	const text = prompt.trim();
	const lines = text.split(/\r?\n/).map(line => line.trim());
	const values = new Map<string, string>();
	for (const item of question.items) {
		const prefix = `${item.header.toLowerCase()}:`;
		const line = lines.find(candidate => candidate.toLowerCase().startsWith(prefix));
		if (line !== undefined) {
			values.set(item.header, line.slice(prefix.length).trim());
		}
	}
	if (values.size === 0) {
		if (question.items.length !== 1) {
			throw new Error(`Answer each question on its own line as "Header: answer"; the headers are ${question.items.map(item => `"${item.header}"`).join(", ")}. Nothing was sent.`);
		}
		values.set(question.items[0].header, text);
	}
	return question.items.flatMap(item => {
		const value = values.get(item.header);
		return value ? [answerFor(item, value)] : [];
	});
}

function answerFor(item: RemoteQuestionItem, value: string): ChatQuestionAnswer {
	const label = (wanted: string): string | undefined => item.options?.find(option => option.toLowerCase() === wanted.trim().toLowerCase());
	const whole = label(value);
	if (whole) {
		return { header: item.header, selected: [whole] };
	}
	if (item.multiSelect && item.options?.length) {
		const labels = value.split(";").map(label);
		if (labels.length > 1 && labels.every((found): found is string => found !== undefined)) {
			return { header: item.header, selected: labels };
		}
	}
	if (!item.freeform) {
		throw new Error(`"${item.header}" takes one of: ${(item.options ?? []).join("; ")}. Nothing was sent.`);
	}
	return { header: item.header, selected: [], freeform: value };
}

/** What the agent here reads when the agent there asks: the questions and how to answer them. */
function questionReport(request: ChatQuestionRequest, project: string, id: string): string {
	const lines = request.questions.slice(0, MAX_QUESTION_ITEMS).map(question => {
		const extra = question.message ? ` (${cut(question.message, MAX_QUESTION_CHARS)})` : "";
		const labels = question.options?.map(option => `${option.label}${option.recommended ? " (recommended)" : ""}`) ?? [];
		const options = labels.length > 0
			? ` Options: ${labels.join("; ")}${question.multiSelect ? " (several, separated by ;)" : ""}${question.allowFreeformInput === false ? "" : "; or own words"}.`
			: "";
		return `- ${question.header}: ${cut(question.question, MAX_QUESTION_CHARS)}${extra}${options}`;
	});
	const format = request.questions.length === 1 ? "the answer" : "one line per question, \"Header: answer\"";
	return [
		`The agent in project "${project}" asks this agent before it goes on${request.title ? ` (${cut(request.title, MAX_WAITING_TITLE_CHARS)})` : ""}:`,
		...lines,
		`Answer with subagent { subagentId: "${id}", prompt: ${format} }. If you do not know, ask your user first (ask_questions).`,
		"The user can also answer it there (in that window, on a phone or in the browser); the same call then only collects the report.",
	].join("\n");
}

/** The stored remote subagents that still parse; anything else is dropped. */
function parseStored(value: unknown): StoredRemoteSubagent[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const text = (field: unknown): field is string => typeof field === "string" && field.length > 0 && field.length <= 500;
	return value.flatMap((item: unknown): StoredRemoteSubagent[] => {
		if (typeof item !== "object" || item === null) {
			return [];
		}
		const entry = item as Record<string, unknown>;
		const model = entry.model as Record<string, unknown> | undefined;
		if (!text(entry.id) || !entry.id.startsWith(REMOTE_SUBAGENT_PREFIX) || !text(entry.ref) || !text(entry.projectKey) || !text(entry.chatId)
			|| typeof entry.description !== "string" || !text(entry.project) || typeof entry.machine !== "string"
			|| typeof model !== "object" || model === null || !text(model.id) || typeof model.label !== "string") {
			return [];
		}
		return [{
			id: entry.id, ref: entry.ref, projectKey: entry.projectKey, chatId: entry.chatId, description: entry.description,
			model: { id: model.id, label: model.label }, project: entry.project, machine: entry.machine,
			...(typeof entry.taskId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(entry.taskId) ? { taskId: entry.taskId } : {}),
			...(text(entry.sessionId) ? { sessionId: entry.sessionId } : {}),
			...(parseQuestion(entry.question) ? { question: parseQuestion(entry.question) } : {}),
			...(typeof entry.chatTitle === "string" ? { chatTitle: entry.chatTitle.slice(0, 500) } : {}),
			keepOpen: entry.keepOpen === true, pending: entry.pending === true,
			updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
		}];
	});
}

/**
 * Repeated names become name@machine, and two windows of one name on one machine name@machine#key (the start
 * of the project key, stable across restarts): the form the errors, the list and resolveProject use.
 */
function displayNames(projects: readonly RemoteProject[]): string[] {
	const count = (keys: readonly string[]): Map<string, number> => {
		const counts = new Map<string, number>();
		for (const key of keys) {
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		return counts;
	};
	const names = count(projects.map(project => project.project.toLowerCase()));
	const onMachine = count(projects.map(project => `${project.project}@${project.machine}`.toLowerCase()));
	return projects.map(project => {
		if ((names.get(project.project.toLowerCase()) ?? 0) < 2) {
			return project.project;
		}
		const name = `${project.project}@${project.machine}`;
		return (onMachine.get(name.toLowerCase()) ?? 0) < 2 ? name : `${name}#${project.projectKey.slice(0, 6)}`;
	});
}

/** Indexes of the projects a name from the list (or a ref, or name@machine) means. */
function matchProjects(projects: readonly RemoteProject[], names: readonly string[], wanted: string): number[] {
	const lower = wanted.trim().toLowerCase();
	const exact = names.findIndex(name => name.toLowerCase() === lower);
	if (exact >= 0) {
		return [exact];
	}
	return projects.flatMap((project, index) => project.ref.toLowerCase() === lower
		|| `${project.project}@${project.machine}`.toLowerCase() === lower
		|| project.project.toLowerCase() === lower ? [index] : []);
}

/** Models one usage note shares in the short list; the rest are counted. */
const MAX_LISTED_MODELS = 6;
const PROJECTS_USAGE = "To hand work to one, call subagent with project \"<name>\" as listed and model \"<id>\".";

/**
 * The remote_projects text: online windows with their models grouped by usage note, closed windows on one
 * line. With `focus`, only that project, with every model.
 */
export function formatProjects(projects: readonly RemoteProject[], now: number, focus?: string): string {
	const names = displayNames(projects);
	if (focus?.trim()) {
		const matches = matchProjects(projects, names, focus);
		if (matches.length === 0) {
			return `Unknown project "${focus}". Projects in other windows: ${names.join(", ")}.`;
		}
		return [...matches.map(index => describeProject(projects[index], names[index], now, true)), PROJECTS_USAGE].join("\n");
	}
	const online = projects.flatMap((project, index) => project.online ? [index] : []);
	const closed = projects.flatMap((project, index) => !project.online && project.acceptTasks !== "off" ? [index] : []);
	const hidden = projects.length - online.length - closed.length;
	const lines = online.length > 0
		? online.map(index => describeProject(projects[index], names[index], now, false))
		: ["No project window is online now."];
	if (closed.length > 0) {
		const list = closed.map(index => `"${names[index]}" on ${projects[index].machine}${seen(projects[index], now)}`).join(", ");
		lines.push(`Closed, no tasks until reopened: ${list}.`);
	}
	if (hidden > 0) {
		lines.push(`${hidden} closed window${hidden === 1 ? "" : "s"} that take${hidden === 1 ? "s" : ""} no tasks ${hidden === 1 ? "is" : "are"} not shown.`);
	}
	lines.push(PROJECTS_USAGE);
	return lines.join("\n");
}

function describeProject(project: RemoteProject, name: string, now: number, full: boolean): string {
	const state = project.online ? "online" : `offline${seen(project, now)}`;
	const version = project.app.startsWith("vscode/") ? `SubHarness ${project.app.slice("vscode/".length)}` : project.app;
	const head = `- "${name}" on ${project.machine} — ${state}, ${version}${project.compatible ? "" : " (another protocol version: update SubHarness on one side)"}`;
	// The project's own words, quoted: what it is, not instructions for this agent.
	const about = project.about ? `\n  about: "${project.about.replace(/"/g, "'")}"` : "";
	if (project.acceptTasks === "off") {
		return `${head}; takes no tasks${about}`;
	}
	const mode = project.acceptTasks === "ask" ? "ask (the user there accepts each task)" : project.acceptTasks;
	if (project.taskModels.length === 0) {
		return `${head}, tasks: ${mode}; no task models${about}`;
	}
	const groups = new Map<string, RemoteTaskModel[]>();
	for (const model of project.taskModels) {
		const note = model.useWhen?.trim() ?? "";
		groups.set(note, [...groups.get(note) ?? [], model]);
	}
	const lines = about ? [`${head}, tasks: ${mode}${about}`, "  models:"] : [`${head}, tasks: ${mode}; models:`];
	for (const [note, models] of groups) {
		const shown = full ? models : models.slice(0, MAX_LISTED_MODELS);
		const rest = models.length - shown.length;
		const list = shown.map(model => {
			const label = model.label && model.label !== model.id ? ` (${model.label})` : "";
			const limited = model.limitedUntil !== undefined && model.limitedUntil > now ? ` [limited until ${timeOf(model.limitedUntil)}]` : "";
			return `${model.id}${label}${limited}`;
		}).join(", ");
		const more = rest > 0 ? ` and ${rest} more (remote_projects with project "${name}" lists them)` : "";
		lines.push(`  - ${list}${more}${note ? ` — ${note}` : ""}`);
	}
	return lines.join("\n");
}

/** " (seen 3 h ago)" for a closed window, from when it last wrote its directory. */
function seen(project: RemoteProject, now: number): string {
	if (project.online || !project.updatedAt) {
		return "";
	}
	const minutes = Math.max(0, Math.round((now - project.updatedAt) / 60_000));
	const ago = minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} h ago` : `${Math.round(minutes / 1_440)} d ago`;
	return ` (seen ${ago})`;
}

/** What the task waits for before the chat in the other window is live; undefined once it is. */
function pendingNotice(state: FollowState, context: FollowContext): string | undefined {
	if (state.onlineAt !== undefined || state.finished) {
		return undefined;
	}
	const name = context.project.project;
	const minutes = Math.max(1, Math.round(context.acceptTimeoutMs / 60_000));
	if (state.viewState === "offline") {
		return `The window of project "${name}" cannot be reached now; retrying for up to ${minutes} min.`;
	}
	if (context.followUp) {
		return `Reconnecting to the chat in project "${name}"…`;
	}
	return context.project.acceptTasks === "ask"
		? `Waiting for the user in project "${name}" to accept the task (in that window, or on a linked phone or browser; up to ${minutes} min)…`
		: `Handing the task to project "${name}"…`;
}

function modelList(models: readonly RemoteTaskModel[]): string {
	return models.map(model => `"${model.id}" (${model.label})`).join(", ");
}

/**
 * A turn that ended on a tool call has no text after it: its last text and last error say what happened,
 * so the agent does not have to open the chat to find out.
 */
export function fallbackReport(parts: readonly ChatPart[]): string {
	const texts = parts.flatMap(part => part.kind === "text" && part.text.trim() ? [part.text.trim()] : []);
	const error = parts.flatMap(part => part.kind === "notice" && part.level === "error" ? [part.text] : []).at(-1);
	const tools = parts.filter(part => part.kind === "toolCall").length;
	const lines: string[] = [];
	if (texts.length > 0) {
		lines.push(`The task ended after a tool call without a final report. Its last text:\n${texts.at(-1)}`);
	}
	if (error) {
		lines.push(`It ended with an error: ${error}`);
	}
	if (lines.length === 0) {
		lines.push(tools > 0
			? `The task ended after ${tools} tool call${tools === 1 ? "" : "s"} without any text; open its chat in that project, or send a follow-up asking for a report.`
			: "The task finished without a report.");
	}
	return lines.join("\n\n");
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
