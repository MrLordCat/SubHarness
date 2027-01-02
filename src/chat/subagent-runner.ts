import * as vscode from "vscode";
import { runAgentTurn, type AgentTurnSink, type ChatToolExecutor } from "./agent-loop";
import { appendChatText, type ChatMessage, type ChatPart, type ChatSubagentRun, type ChatSubagentStep } from "./shared/protocol";
import { subagentThinking } from "./shared/model-groups";
import { subagentReasoningSetting } from "../subagent-guidance";
import { estimateChatMessageTokens, estimateTextTokens, type ChatSummarizer, type ChatSummaryWriter } from "./compaction";
import {
	cleaningPaysOff, CONTEXT_CLEANING_MIN_SAVING_RATIO, CONTEXT_CLEANING_TARGET_RATIO, estimateRequestTokens, measuredTokenScale, modelCleaningBudget,
	planContextCleaning, providerTokenScale, staleOnlyCompaction, summarizeCleaning,
} from "./context-cleaning";
import { shortenToolResults, type ChatCompactionPart } from "./lm-messages";
import type { ChatMemoryContext } from "./memory-context";
import type { SubagentRequest } from "./tools/types";

export const SUBAGENT_INSTRUCTIONS = `<subagent>
You are a subagent that another AI agent started for one subtask. That agent sees only your final message, not your tool calls or intermediate text.
- Do the task with the tools and stay within its scope. Do not ask questions: when something is unclear, choose the most reasonable option and say which.
- You cannot turn on more tools: if one you need is missing, do what you can and name it in the report.
- After your last edit the host runs the project's quick checks and may send you their errors.
- Finish with a concise report: what you did or found, the files you changed, and anything left open. Include the exact paths, names and short code excerpts the other agent needs.
</subagent>`;

/** A running subagent's result goes stale once at least this many tool results follow it in its answer. */
export const SUBAGENT_RUN_AGE = 20;
/** Share of the model's input window a running subagent may fill before it cleans its own answer. */
export const SUBAGENT_RUN_BUDGET_RATIO = 0.5;
/**
 * Share of the model's input window at which a subagent's older work is summarized, because stubs alone no longer hold
 * it. It stays below the 90% where an HTTP provider starts to compact every request itself.
 */
export const SUBAGENT_SUMMARY_RATIO = 0.75;
const SUBAGENT_TRANSIENT_RETRIES = 3;
/** How often failed checks go back to a subagent; after that the main agent decides. */
export const SUBAGENT_CHECK_ROUNDS = 2;

const MAX_STEPS = 200;
/** A safety net against a looping subagent; a long review or refactoring needs a few hundred rounds. */
const SUBAGENT_MAX_ROUNDS = 1000;
const MAX_TEXT_STEP_CHARS = 4_000;
const MAX_SUMMARY_CHARS = 160;
const MAX_INPUT_CHARS = 4_000;
const MAX_OUTPUT_CHARS = 2_000;
const UPDATE_INTERVAL_MS = 150;

/** How a subagent's older work is summarized; the chat's own summarizer and writers. */
export interface SubagentCompaction {
	summarize: ChatSummarizer;
	writer?: ChatSummaryWriter | readonly ChatSummaryWriter[];
	deepSeek?: boolean;
	/** Share of the summary budget the history keeps; at most CONTEXT_CLEANING_TARGET_RATIO here. */
	targetRatio?: number;
	/** The most a new native session of this model replays, in estimate units. */
	replayTokens?: number;
	workState?: (history: readonly ChatMessage[], part: ChatCompactionPart) => Promise<string | undefined>;
	onCompacted?(part: ChatCompactionPart, info: { duringRun: boolean; durationMs: number }): void;
}

export interface SubagentRunOptions {
	backend: Pick<vscode.LanguageModelChatProvider, "provideLanguageModelChatResponse">;
	model: vscode.LanguageModelChatInformation;
	request: SubagentRequest;
	/** The open subagent's conversation so far; absent for a new subagent. */
	history?: ChatMessage[];
	/** Stable id for the provider; an open subagent keeps one across its tasks. Default chat-subagent-<callId>. */
	invocationId?: string;
	/** Receives the history even when the run fails or stops. */
	onHistory?(history: ChatMessage[]): void;
	/** The subagent tool call this run answers. */
	callId: string;
	conversationId: string;
	tools: ChatToolExecutor;
	token: vscode.CancellationToken;
	/** The parent's system prompt; the subagent instructions are added to it. */
	system?: string;
	hostContext?: string;
	/** Memory for this task. It goes into the task message once, so every tool round sends the same prompt prefix. */
	memory?: ChatMemoryContext;
	/**
	 * The chat context budget in provider tokens (llamacpp.chatContextBudget). An open subagent whose earlier tasks
	 * take more cleans them like the chat does; 0 or absent turns that off.
	 */
	cleaningBudget?: number;
	/** Absent: old results still become stubs, but nothing is summarized. */
	compaction?: SubagentCompaction;
	/** Test seam: delays before repeated requests; the agent loop's defaults apply when absent. */
	retryDelays?: readonly number[];
	/**
	 * Checks the work once the subagent is done. `feedback` goes back to it as a message, at most SUBAGENT_CHECK_ROUNDS
	 * times; `summary` ends its report.
	 */
	verify?(attempt: number, onStart: (text: string) => void): Promise<{ summary: string; feedback?: string } | undefined>;
	/** Drains messages the parent agent sent while this run is going; the subagent reads them after its current step. */
	inbox?: () => string[];
	/** Live state, at most every UPDATE_INTERVAL_MS. */
	onUpdate(run: ChatSubagentRun): void;
	/** Final state, also after a failure or Stop. */
	onFinish(run: ChatSubagentRun): void;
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

function snapshot(run: ChatSubagentRun): ChatSubagentRun {
	return { ...run, steps: run.steps.map(step => ({ ...step })), ...(run.usage ? { usage: { ...run.usage } } : {}) };
}

/** A subagent report and the conversation that produced it. */
export interface SubagentRunResult {
	/** The final report. */
	report: string;
	/** The conversation including the new task and answer. */
	history: ChatMessage[];
}

/**
 * Cleans an open subagent's earlier tasks before the next one, as the chat cleans its history: once the history with
 * the new task is over the budget (the chat's, or half the model's context when that is smaller), results, edit
 * arguments and memory indexes of earlier tasks that went stale become stubs. The part goes first into the task's
 * answer; the provider then starts its session again from the cleaned history, once. Undefined when nothing pays off.
 */
export function cleanSubagentHistory(history: readonly ChatMessage[], budgetTokens: number, maxInputTokens: number, fixedTokens = 0): ChatCompactionPart | undefined {
	const budget = Math.min(budgetTokens, maxInputTokens > 0 ? Math.floor(maxInputTokens / 2) : Number.POSITIVE_INFINITY);
	if (!(budget > 0) || history.length < 2) {
		return undefined;
	}
	const plan = planContextCleaning(history, { budgetTokens: budget, fixedTokens });
	if (!plan || (plan.newStale === 0 && plan.newStaleMemoryIndex === 0 && plan.freshArguments.length === 0)) {
		return undefined;
	}
	const part = staleOnlyCompaction(history, plan);
	return part && cleaningPaysOff(part, budget) ? part : undefined;
}

/** What the model receives of the history: with a cleaning part, its stubs count instead of the full results. */
function historyTokens(history: readonly ChatMessage[], cleaning: ChatCompactionPart | undefined): number {
	if (!cleaning) {
		return history.reduce((sum, message) => sum + estimateChatMessageTokens(message), 0);
	}
	const marker: ChatMessage = { id: "subagent-cleaning", role: "assistant", turn: 0, createdAt: 0, parts: [cleaning] };
	return estimateRequestTokens([...history, marker], 0);
}

/**
 * Shortens old tool results and rejects a nearly full context; a cleaning part's stubs count as the model gets them.
 * `scale` turns the chat's estimate into provider tokens, which the window is measured in: the estimate alone is about
 * twice as high and turned away subagents whose context was not half full.
 */
export function fitSubagentHistory(history: ChatMessage[], maxInputTokens: number, cleaning?: ChatCompactionPart, scale = 1): ChatMessage[] {
	let result = history;
	let total = Math.round(historyTokens(result, cleaning) * scale);
	if (total > maxInputTokens / 2) {
		result = history.map((message, index) => index < history.length - 3 ? { ...message, parts: shortenToolResults(message.parts) } : message);
		total = Math.round(historyTokens(result, cleaning) * scale);
	}
	if (total > maxInputTokens * 0.8) {
		throw new Error(`This subagent's context is nearly full (${total} of ${maxInputTokens} tokens). Close it with close_subagent and start a new subagent with a short summary of its work.`);
	}
	return result;
}

/** Runs a nested agent turn and resolves with its report and conversation. */
export async function runChatSubagent(options: SubagentRunOptions): Promise<SubagentRunResult> {
	const { request, model, token } = options;
	const run: ChatSubagentRun = {
		callId: options.callId,
		description: request.description,
		modelId: model.id,
		modelName: model.name,
		status: "running",
		steps: [],
		totalSteps: 0,
		startedAt: Date.now(),
	};
	const toolSteps = new Map<string, Extract<ChatSubagentStep, { kind: "tool" }>>();
	const notices: string[] = [];
	/** What the host's checks said, and the report from before they failed: the last one may only name the repair. */
	let checkSummary = "";
	let reportBeforeChecks = "";
	const checksLine = (): string => checkSummary
		? `Checks run by the host after its last edit: ${checkSummary}.${checkSummary.includes("FAILED") ? " It was shown the errors and did not repair them." : ""}` : "";
	// Text after the last tool call is the report; earlier text was narration between tool rounds.
	let report = "";
	let timer: ReturnType<typeof setTimeout> | undefined;
	const publish = (): void => {
		timer ??= setTimeout(() => {
			timer = undefined;
			options.onUpdate(snapshot(run));
		}, UPDATE_INTERVAL_MS);
	};
	let totalSteps = 0;
	const addStep = (step: ChatSubagentStep): void => {
		totalSteps += 1;
		run.totalSteps = totalSteps;
		if (run.steps.length >= MAX_STEPS) {
			run.steps.splice(0, 1);
		}
		run.steps.push(step);
	};
	let turn = Math.max(0, ...(options.history ?? []).map(message => message.turn)) + 1;
	const task: ChatMessage = {
		id: `subagent-${options.callId}`,
		role: "user",
		turn,
		createdAt: run.startedAt,
		parts: [{ kind: "text", text: request.prompt }],
		...(options.hostContext ? { hostContext: options.hostContext } : {}),
		...(options.memory ? { memoryContext: options.memory.text, memoryRevisions: options.memory.revisions.map(revision => ({ ...revision })) } : {}),
	};
	let answer: ChatMessage = { id: `subagent-answer-${options.callId}`, role: "assistant", turn, createdAt: Date.now(), modelId: model.id, parts: [] };
	// Until the task reaches the model, a failure leaves the subagent's conversation as it was.
	let history: ChatMessage[] = options.history ?? [];
	let retrySnapshot: { parts: number; last?: ChatPart; report: string } | undefined;
	const pendingParentMessages: string[] = [];
	const pullParentMessages = (): void => {
		if (!options.inbox) {
			return;
		}
		for (const text of options.inbox()) {
			if (text) {
				pendingParentMessages.push(text);
			}
		}
	};
	const sink: AgentTurnSink = {
		text: (kind, text) => {
			appendChatText(answer.parts, kind, text);
			if (kind !== "text" || !text) {
				return;
			}
			report += text;
			const last = run.steps.at(-1);
			if (last?.kind === "text") {
				last.text = (last.text + text).slice(-MAX_TEXT_STEP_CHARS);
			} else {
				addStep({ kind: "text", text: text.slice(-MAX_TEXT_STEP_CHARS) });
			}
			publish();
		},
		part: part => {
			answer.parts.push(part);
			if (part.kind === "toolCall") {
				report = "";
				const step: Extract<ChatSubagentStep, { kind: "tool" }> = {
					kind: "tool",
					name: part.name,
					summary: summarizeInput(part.input),
					input: formatInput(part.input),
				};
				toolSteps.set(part.callId, step);
				addStep(step);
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
			} else if (part.kind === "notice") {
				notices.push(part.text);
				addStep({ kind: "notice", level: part.level, text: part.text });
			}
			publish();
		},
		usage: (usage, _totals) => {
			run.usage = usage;
			answer.usage = usage;
		},
		roundStart: () => {
			const last = answer.parts.at(-1);
			retrySnapshot = { parts: answer.parts.length, last: last ? { ...last } : undefined, report };
		},
		roundRetry: info => {
			if (retrySnapshot) {
				if (retrySnapshot.parts > 0 && retrySnapshot.last) {
					answer.parts[retrySnapshot.parts - 1] = retrySnapshot.last;
				}
				answer.parts.length = retrySnapshot.parts;
				report = retrySnapshot.report;
			}
			const firstLine = info.message.split(/\r?\n/, 1)[0].trim();
			const wait = info.delayMs >= 1000 ? `${Math.round(info.delayMs / 1000)} s` : `${info.delayMs} ms`;
			addStep({ kind: "notice", level: "warning", text: `Connection lost (${firstLine}); retrying in ${wait} (attempt ${info.attempt} of ${info.of}).` });
			publish();
		},
	};
	const system = [options.system, SUBAGENT_INSTRUCTIONS].filter(Boolean).join("\n\n");
	const fixedTokens = estimateTextTokens(system);
	const settingBudget = options.cleaningBudget && options.cleaningBudget > 0 ? modelCleaningBudget(options.cleaningBudget, model) : 0;
	const shareOfWindow = (ratio: number): number => {
		const share = model.maxInputTokens > 0 ? Math.floor(model.maxInputTokens * ratio) : 0;
		return settingBudget > 0 && share > 0 ? Math.min(settingBudget, share) : settingBudget > 0 ? settingBudget : share;
	};
	const summaryBudget = shareOfWindow(SUBAGENT_SUMMARY_RATIO);
	let summaryRetryAt: number | undefined;
	/** Summarizes the older work once the history is over the summary budget; undefined when it fits or it would not pay off. */
	const summarizeHistory = async (messages: readonly ChatMessage[], during?: { scale?: number }): Promise<ChatCompactionPart | undefined> => {
		const compaction = options.compaction;
		if (!compaction || !(summaryBudget > 0)) {
			return undefined;
		}
		const plan = planContextCleaning(messages, {
			budgetTokens: summaryBudget, fixedTokens,
			// Kept below the budget of the stubs, so the next round does not start cleaning again.
			targetRatio: Math.min(compaction.targetRatio ?? CONTEXT_CLEANING_TARGET_RATIO, CONTEXT_CLEANING_TARGET_RATIO),
			...(compaction.replayTokens !== undefined ? { replayTokens: compaction.replayTokens } : {}),
			...(during ? { duringTurn: true, runAge: SUBAGENT_RUN_AGE, ...(during.scale !== undefined ? { scale: during.scale } : {}) } : {}),
		});
		if (!plan) {
			return undefined;
		}
		const before = Math.round(plan.tokensBefore * plan.scale);
		if (summaryRetryAt !== undefined && before < summaryRetryAt) {
			return undefined;
		}
		const startedAt = Date.now();
		try {
			const part = await summarizeCleaning(messages, plan, {
				fixedTokens, summarize: compaction.summarize, token,
				...(compaction.writer ? { writer: compaction.writer } : {}),
				...(compaction.deepSeek === false ? { deepSeek: false } : {}),
				...(compaction.workState ? { workState: (part: ChatCompactionPart) => compaction.workState!(messages, part) } : {}),
				...(during ? { runningAnswer: true } : {}),
				onStart: () => {
					addStep({ kind: "notice", level: "info", text: "The context is filling up: summarizing the earlier work…" });
					publish();
				},
			});
			if (part && cleaningPaysOff(part, summaryBudget)) {
				summaryRetryAt = undefined;
				addStep({ kind: "notice", level: "info", text: `Earlier work summarized; about ${part.tokensBefore.toLocaleString("en-US")} → ${part.tokensAfter.toLocaleString("en-US")} tokens.` });
				compaction.onCompacted?.(part, { duringRun: during !== undefined, durationMs: Date.now() - startedAt });
				return part;
			}
		} catch (error) {
			if (token.isCancellationRequested) {
				throw error instanceof vscode.CancellationError ? error : new vscode.CancellationError();
			}
			addStep({ kind: "notice", level: "warning", text: `The earlier work could not be summarized: ${error instanceof Error ? error.message : String(error)}` });
		}
		// Every later round would try the same again; the history first has to grow by the saving a summary needs.
		summaryRetryAt = before + Math.floor(summaryBudget * CONTEXT_CLEANING_MIN_SAVING_RATIO);
		return undefined;
	};
	try {
		const withTask = [...(options.history ?? []), task];
		const summarized = options.history?.length ? await summarizeHistory(withTask) : undefined;
		const cleaning = summarized ?? (options.history?.length
			? cleanSubagentHistory(withTask, options.cleaningBudget ?? 0, model.maxInputTokens, fixedTokens)
			: undefined);
		if (summarized) {
			answer.parts.push(summarized);
		} else if (cleaning) {
			answer.parts.push(cleaning);
			const cleaned = cleaning.cleaning;
			const what = [
				...(cleaned?.staleResults ? [`${cleaned.staleResults} stale tool ${cleaned.staleResults === 1 ? "result" : "results"} replaced with a stub`] : []),
				...(cleaned?.staleArguments ? [`arguments of ${cleaned.staleArguments} earlier ${cleaned.staleArguments === 1 ? "edit" : "edits"} shortened`] : []),
			].join(", ") || "older memory indexes removed";
			addStep({ kind: "notice", level: "info", text: `Earlier tasks cleaned: ${what}; about ${cleaning.tokensBefore.toLocaleString("en-US")} → ${cleaning.tokensAfter.toLocaleString("en-US")} tokens.` });
		}
		let inputHistory = options.history?.length ? fitSubagentHistory(withTask, model.maxInputTokens, cleaning, providerTokenScale(withTask, fixedTokens)) : [task];
		history = [...inputHistory, answer];
		const thinking = subagentThinking(model, subagentReasoningSetting(model.id));
		// Half the model's input window stays well under the provider's own force-compaction threshold: once the
		// provider rewrites the history on every request, the prompt cache breaks and each round pays full prompt tokens.
		const runBudget = shareOfWindow(SUBAGENT_RUN_BUDGET_RATIO);
		let scale: number | undefined;
		let stopReason: "done" | "maxRounds" = "done";
		let checkRounds = 0;
		for (let segment = 0; ; segment++) {
			let sent = { parts: answer.parts.length, usage: answer.usage };
			let cleaningRetryAt: number | undefined;
			const cleanDuringRun = async (): Promise<readonly ChatPart[]> => {
				if (!(runBudget > 0)) {
					return [];
				}
				const usage = answer.usage;
				if (usage?.promptTokens && usage !== sent.usage) {
					const covered: ChatMessage = { ...answer, parts: answer.parts.slice(0, sent.parts) };
					scale = measuredTokenScale(usage.promptTokens, estimateRequestTokens([...inputHistory, covered], fixedTokens));
				}
				const runHistory = [...inputHistory, answer];
				const plan = planContextCleaning(runHistory, { budgetTokens: runBudget, fixedTokens, duringTurn: true, runAge: SUBAGENT_RUN_AGE, ...(scale !== undefined ? { scale } : {}) });
				const sentNow = (): readonly ChatPart[] => {
					sent = { parts: answer.parts.length, usage: answer.usage };
					return [];
				};
				if (!plan) {
					return sentNow();
				}
				const scaledBefore = Math.round(plan.tokensBefore * plan.scale);
				const summary = scaledBefore > summaryBudget ? await summarizeHistory(runHistory, { ...(scale !== undefined ? { scale } : {}) }) : undefined;
				if (summary) {
					cleaningRetryAt = undefined;
					answer.parts.push(summary);
					sent = { parts: answer.parts.length, usage: answer.usage };
					return [summary];
				}
				if (cleaningRetryAt !== undefined && scaledBefore < cleaningRetryAt) {
					return sentNow();
				}
				const part = plan.newStale > 0 || plan.newStaleMemoryIndex > 0 || plan.freshArguments.length > 0 ? staleOnlyCompaction(runHistory, plan) : undefined;
				if (!part || !cleaningPaysOff(part, runBudget)) {
					// Every later round would plan the same cleaning; it is retried once the answer grew by the saving it needs.
					cleaningRetryAt = scaledBefore + Math.floor(runBudget * CONTEXT_CLEANING_MIN_SAVING_RATIO);
					return sentNow();
				}
				cleaningRetryAt = undefined;
				answer.parts.push(part);
				const stubbed = part.cleaning?.staleResults ?? plan.newStale;
				addStep({
					kind: "notice", level: "info",
					text: `Context cleaned during the run: ${stubbed} older tool ${stubbed === 1 ? "result" : "results"} replaced with stubs; about ${part.tokensBefore.toLocaleString("en-US")} → ${part.tokensAfter.toLocaleString("en-US")} tokens.`,
				});
				sent = { parts: answer.parts.length, usage: answer.usage };
				return [part];
			};
			const result = await runAgentTurn({
				backend: options.backend,
				model,
				history: inputHistory,
				conversationId: options.conversationId,
				turn,
				tools: options.tools,
				sink,
				token,
				system,
				...(segment === 0 && cleaning ? { initialParts: [cleaning] } : {}),
				// A message from the parent agent waits for the current tool round, then starts a new segment.
				shouldYield: () => {
					pullParentMessages();
					return pendingParentMessages.length > 0;
				},
				// A delegated task nobody watches step by step keeps a bound; the chat turn itself has none.
				maxRounds: SUBAGENT_MAX_ROUNDS,
				// A running answer that grows past its share of the window is cleaned like the chat's, not left to the provider.
				beforeRound: cleanDuringRun,
				// A summary cuts this answer by its id and part index, so later requests render the stored message.
				message: () => answer,
				transientRetries: SUBAGENT_TRANSIENT_RETRIES,
				...(options.retryDelays ? { retryDelays: options.retryDelays } : {}),
				// The composite then keeps the run off the parent's conversation, journal and native session.
				// Without that conversation the provider cannot freeze its memory block, and a block picked
				// again every round lands right after the task and breaks the prompt cache.
				modelOptions: {
					...(thinking ? { reasoningEffort: thinking } : {}),
					_subagentInvocationId: options.invocationId ?? `chat-subagent-${options.callId}`, _aabSkipSharedMemory: true, _aabStrictTools: true,
				},
			});
			if (result.stopReason === "maxRounds") {
				stopReason = "maxRounds";
				// It may have edited since the checks ran.
				checkSummary = "";
				break;
			}
			if (result.stopReason === "done") {
				// A message that arrived while the last request ran still gets its own segment.
				pullParentMessages();
			}
			let feedback: string | undefined;
			if (pendingParentMessages.length === 0) {
				const checked = await options.verify?.(checkRounds, text => {
					addStep({ kind: "notice", level: "info", text });
					publish();
				});
				if (token.isCancellationRequested) {
					throw new vscode.CancellationError();
				}
				if (checked) {
					checkSummary = checked.summary;
					addStep({ kind: "notice", level: checked.feedback ? "warning" : "info", text: `Checks: ${checked.summary}.` });
				}
				// Checks take a while; a message that came meanwhile goes on with the run.
				pullParentMessages();
				if (checked?.feedback && checkRounds < SUBAGENT_CHECK_ROUNDS) {
					checkRounds++;
					feedback = checked.feedback;
					reportBeforeChecks ||= report.trim();
				} else if (pendingParentMessages.length === 0) {
					break;
				}
			}
			const messages = pendingParentMessages.splice(0);
			const parentText = messages.join("\n\n");
			const nextTurn = turn + 1;
			turn = nextTurn;
			const firstLine = parentText.split(/\r?\n/, 1)[0].trim();
			const summary = firstLine.length > MAX_SUMMARY_CHARS ? `${firstLine.slice(0, MAX_SUMMARY_CHARS - 1)}…` : firstLine;
			if (parentText) {
				addStep({ kind: "notice", level: "info", text: `Message from the parent agent: ${summary}` });
			}
			publish();
			const fromParent: ChatMessage = {
				id: `subagent-parent-${options.callId}-${nextTurn}`,
				role: "user",
				turn: nextTurn,
				createdAt: Date.now(),
				parts: [{ kind: "text", text: [...(feedback ? [feedback] : []), ...(parentText ? [`Message from the agent that started you:\n\n${parentText}`] : [])].join("\n\n") }],
			};
			inputHistory = [...inputHistory, answer, fromParent];
			report = "";
			retrySnapshot = undefined;
			answer = { id: `subagent-answer-${options.callId}-${nextTurn}`, role: "assistant", turn: nextTurn, createdAt: Date.now(), modelId: model.id, parts: [] };
			history = [...inputHistory, answer];
		}
		const last = report.trim();
		const text = [
			last,
			...(reportBeforeChecks && last.length < reportBeforeChecks.length ? [`Its report before the checks:\n${reportBeforeChecks}`] : []),
			...(last || reportBeforeChecks ? [checksLine()] : []),
		].filter(Boolean).join("\n\n");
		if (!text && notices.length > 0) {
			throw new Error(`The subagent did not finish: ${notices.join(" ")}`);
		}
		run.status = "done";
		if (!text) {
			return { report: ["The subagent finished without a report.", checksLine()].filter(Boolean).join("\n\n"), history };
		}
		return { report: stopReason === "maxRounds" ? `${text}\n\n[The subagent hit the tool round limit before it finished.]` : text, history };
	} catch (error) {
		const stopped = error instanceof vscode.CancellationError || token.isCancellationRequested;
		run.status = stopped ? "stopped" : "failed";
		if (!stopped) {
			const message = error instanceof Error ? error.message : String(error);
			addStep({ kind: "notice", level: "error", text: message });
			if (reportBeforeChecks) {
				// Its work was done and reported; only the repair of what the checks found broke off.
				run.status = "done";
				return { report: `${reportBeforeChecks}\n\nChecks run by the host after its last edit: ${checkSummary || "not finished"}. Its repair broke off: ${message.split(/\r?\n/, 1)[0]}`, history };
			}
		}
		throw error;
	} finally {
		if (timer) {
			clearTimeout(timer);
			timer = undefined;
		}
		run.durationMs = Date.now() - run.startedAt;
		options.onHistory?.(history);
		options.onFinish(snapshot(run));
	}
}
