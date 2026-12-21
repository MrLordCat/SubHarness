import { randomUUID } from "node:crypto";
import * as vscode from "vscode";

interface BackgroundRun {
	id: string;
	description: string;
	status: "running" | "ok" | "error" | "cancelled";
	report: string;
	delivered: boolean;
	noted: boolean;
	promise: Promise<void>;
	/** Terminal owner id of the run's tool calls, which approval requests carry. */
	owner?: string;
	/** What the run waits for from the user, such as an approval, while it waits. */
	waiting?: string;
	/** The parent was already told about the current wait (by wait_subagents or a tool result note). */
	waitingNoted?: boolean;
}

function formatReport(run: BackgroundRun): string {
	return `## ${run.id} — ${run.description} (${run.status})\n${run.report}`;
}

function formatPending(run: BackgroundRun): string {
	return run.waiting ? `${run.id} (${run.description}) — waiting for the user: ${run.waiting}` : `${run.id} (${run.description})`;
}

const WAITING_HINT = "A subagent that waits for the user continues only after the user answers the card in this chat; tell the user what it waits for.";

export class BackgroundSubagents implements vscode.Disposable {
	private readonly runs = new Map<string, BackgroundRun>();
	private readonly changed = new vscode.EventEmitter<void>();

	/** Fires when a task finishes or starts or stops waiting for the user. */
	readonly onDidChange = this.changed.event;

	dispose(): void {
		this.changed.dispose();
	}

	/** Run-status line while a turn waits for its tasks; undefined when none runs. */
	pendingSummary(): string | undefined {
		const pending = [...this.runs.values()].filter(run => run.status === "running");
		return pending.length ? `Waiting for background subagents: ${pending.map(formatPending).join(", ")}` : undefined;
	}

	/** Marks the running task whose tools belong to owner as waiting for the user (or no longer waiting). */
	setWaiting(owner: string, waiting: string | undefined): void {
		const entry = [...this.runs.values()].find(run => run.status === "running" && run.owner === owner);
		if (!entry) {
			return;
		}
		entry.waiting = waiting;
		entry.waitingNoted = false;
		this.changed.fire();
	}

	start(prepare: () => { id?: string; description: string; owner?: string; run: () => Promise<string> }, token: vscode.CancellationToken): string {
		const active = [...this.runs.values()].filter(run => run.status === "running");
		if (active.length >= 3) {
			throw new Error(`Three background subagents are already running: ${active.map(run => `${run.id} (${run.description})`).join(", ")}.`);
		}
		const task = prepare();
		let id = task.id ?? `bg-${randomUUID().slice(0, 8)}`;
		while (this.runs.has(id) && !this.runs.get(id)?.delivered) {
			if (task.id) {
				throw new Error(`Collect the previous report for ${id} before starting another background task.`);
			}
			id = `bg-${randomUUID().slice(0, 8)}`;
		}
		const entry: BackgroundRun = {
			id, description: task.description, status: "running", report: "", delivered: false, noted: false, promise: Promise.resolve(),
			...(task.owner ? { owner: task.owner } : {}),
		};
		this.runs.set(id, entry);
		entry.promise = task.run().then(report => {
			entry.report = report;
			entry.status = "ok";
		}, error => {
			entry.report = error instanceof Error ? error.message : String(error);
			entry.status = token.isCancellationRequested || error instanceof vscode.CancellationError ? "cancelled" : "error";
		}).finally(() => {
			entry.waiting = undefined;
			this.changed.fire();
		});
		return `Started background subagent ${id}: ${entry.description}. Continue your own work; call wait_subagents to collect its report.`;
	}

	async wait(ids: string[] | undefined, timeoutMs: number, token: vscode.CancellationToken): Promise<string> {
		const entries = ids ? ids.map(id => {
			const entry = this.runs.get(id);
			if (!entry) {
				throw new Error(`Unknown background subagent ${id}.`);
			}
			return entry;
		}) : [...this.runs.values()].filter(entry => !entry.delivered);
		if (!entries.length) {
			return "No background subagent reports to collect.";
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		let subscription: vscode.Disposable | undefined;
		let listener: vscode.Disposable | undefined;
		// A task that starts waiting for the user ends the wait at once: the parent should tell the user.
		const newlyWaiting = () => entries.some(entry => entry.status === "running" && entry.waiting && !entry.waitingNoted);
		try {
			await Promise.race([
				Promise.all(entries.map(entry => entry.promise)),
				new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); }),
				new Promise<void>(resolve => {
					if (newlyWaiting()) {
						resolve();
					} else {
						listener = this.changed.event(() => { if (newlyWaiting()) { resolve(); } });
					}
				}),
				new Promise<void>((_resolve, reject) => {
					if (token.isCancellationRequested) {
						reject(new vscode.CancellationError());
					} else {
						subscription = token.onCancellationRequested(() => reject(new vscode.CancellationError()));
					}
				}),
			]);
		} finally {
			if (timer) {
				clearTimeout(timer);
			}
			subscription?.dispose();
			listener?.dispose();
		}
		const finished = entries.filter(entry => entry.status !== "running" && !entry.delivered);
		for (const entry of finished) {
			entry.delivered = true;
		}
		const pending = entries.filter(entry => entry.status === "running");
		const lines = finished.map(formatReport);
		if (pending.length) {
			lines.push(`Still running: ${pending.map(formatPending).join(", ")}.`);
		}
		if (pending.some(entry => entry.waiting)) {
			lines.push(WAITING_HINT);
		}
		for (const entry of pending) {
			if (entry.waiting) {
				entry.waitingNoted = true;
			}
		}
		return lines.join("\n\n") || "No background subagent reports to collect.";
	}

	/** One-time notes for the parent's next tool result: finished tasks, and tasks that started waiting for the user. */
	takeNotes(): string {
		const notes: string[] = [];
		for (const entry of this.runs.values()) {
			if (entry.status !== "running" && !entry.delivered && !entry.noted) {
				entry.noted = true;
				notes.push(`[Background subagent ${entry.id} finished; collect its report with wait_subagents.]`);
			} else if (entry.status === "running" && entry.waiting && !entry.waitingNoted) {
				entry.waitingNoted = true;
				notes.push(`[Background subagent ${entry.id} is waiting for the user: ${entry.waiting}. ${WAITING_HINT}]`);
			}
		}
		return notes.join("\n");
	}

	async settled(): Promise<void> {
		await Promise.all([...this.runs.values()].map(entry => entry.promise));
	}

	undelivered(): string {
		const reports = [...this.runs.values()].filter(entry => !entry.delivered);
		for (const entry of reports) {
			entry.delivered = true;
		}
		return reports.map(formatReport).join("\n\n");
	}

	/** Reports of runs that finished ok or with an error and were not collected; cancelled runs are kept as subagents instead. */
	undeliveredFinished(): string[] {
		const reports = [...this.runs.values()].filter(entry => !entry.delivered && (entry.status === "ok" || entry.status === "error"));
		for (const entry of reports) {
			entry.delivered = true;
		}
		return reports.map(formatReport);
	}
}
