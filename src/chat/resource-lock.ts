/**
 * Named locks for things a computer has once, such as its GPU: one command at a time holds one, whichever chat,
 * subagent or VS Code window started it. The holder is a file in the user's home folder, so windows of different
 * profiles and VS Code editions see the same one.
 *
 * A lock ends with its command. When the window that took it is gone, nobody is left to release it, so whoever wants
 * it next looks at the processes: it stays held only while the shell it ran in still runs something.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { withFileLock } from "../remote/refresh-lock";

export interface ResourceHolder {
	id: string;
	resource: string;
	/** Extension host of the window that took the lock. */
	ownerPid: number;
	/** Shell the command runs in, once it is known. */
	shellPid?: number;
	command: string;
	project: string;
	/** "Chat" or the subagent's label. */
	chat: string;
	startedAt: number;
}

export interface ResourceLease {
	readonly resource: string;
	/** Names the shell of the command, so the lock can outlive its window but not the command. */
	setShell(pid: number | undefined): Promise<void>;
	release(): Promise<void>;
}

/** The lock is taken; `orphaned` when the window that took it is gone but its command still runs. */
export class ResourceBusyError extends Error {
	constructor(readonly holder: ResourceHolder, readonly orphaned: boolean, message: string) {
		super(message);
	}
}

export interface ProcessInfo {
	pid: number;
	parent: number;
	startedAt: number;
	name: string;
}

/** The processes with one of these ids and their children; undefined when the system does not tell. */
export type ProcessLookup = (pids: readonly number[]) => Promise<ProcessInfo[] | undefined>;

export interface ResourceLocksOptions {
	dir?: string;
	project: () => string;
	lookup?: ProcessLookup;
	/** Whether a process with this id exists; a cheap check between two lookups. */
	exists?: (pid: number) => boolean;
	now?: () => number;
	pollMs?: number;
	log?: (event: string, data: Record<string, unknown>) => void;
}

export const RESOURCE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const POLL_MS = 2_000;
/** A lookup starts a process of its own, so a long wait does not repeat it with every poll. */
const LOOKUP_INTERVAL_MS = 30_000;
const LOOKUP_TIMEOUT_MS = 10_000;
/** Longer than a lookup: the file is only changed under this short lock. */
const GUARD_STALE_MS = 20_000;
const GUARD_WAIT_MS = 25_000;
/** The clock of the process list and ours may differ by a little. */
const CLOCK_SLACK_MS = 5_000;
const GUARD_LOST = "This window was held up while it changed the lock, so the command was not started. Run it again.";
const MAX_COMMAND_CHARS = 300;
/** Windows puts a console host beside a shell; it is not what the shell runs. */
const CONSOLE_HOSTS = /^(?:conhost|openconsole)(?:\.exe)?$/i;

/** One folder for all VS Code windows of the user on this computer. */
export function defaultLockFolder(): string {
	return path.join(os.homedir(), ".subharness", "locks");
}

function processExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// A process of another user exists but may not be signalled.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function run(file: string, args: readonly string[]): Promise<string | undefined> {
	return new Promise(resolve => {
		execFile(file, args, { windowsHide: true, timeout: LOOKUP_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => resolve(error ? undefined : stdout));
	});
}

/** `[[days-]hours:]minutes:seconds`, as ps prints the age of a process. */
export function parseElapsed(text: string): number | undefined {
	const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text.trim());
	return match ? (((Number(match[1] ?? 0) * 24 + Number(match[2] ?? 0)) * 60 + Number(match[3])) * 60 + Number(match[4])) * 1_000 : undefined;
}

export const lookupProcesses: ProcessLookup = async pids => {
	const ids = pids.filter(pid => Number.isSafeInteger(pid) && pid > 0);
	if (ids.length === 0) {
		return [];
	}
	if (process.platform === "win32") {
		const filter = ids.map(pid => `ProcessId=${pid} OR ParentProcessId=${pid}`).join(" OR ");
		const output = await run(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
			"-NoProfile", "-NonInteractive", "-Command",
			`Get-CimInstance Win32_Process -Filter '${filter}' -ErrorAction Stop | ForEach-Object { '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $_.Name }`,
		]);
		return output?.split(/\r?\n/).flatMap(line => {
			const match = /^(\d+) (\d+) (\d+) (.+)$/.exec(line.trim());
			return match ? [{ pid: Number(match[1]), parent: Number(match[2]), startedAt: Number(match[3]), name: match[4] }] : [];
		});
	}
	const now = Date.now();
	const output = await run("ps", ["-eo", "pid=,ppid=,etime=,comm="]);
	return output?.split("\n").flatMap(line => {
		const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
		const age = match ? parseElapsed(match[3]) : undefined;
		return match && age !== undefined && (ids.includes(Number(match[1])) || ids.includes(Number(match[2])))
			? [{ pid: Number(match[1]), parent: Number(match[2]), startedAt: now - age, name: path.basename(match[4]) }] : [];
	});
};

function parseHolder(text: string): ResourceHolder | undefined {
	try {
		const value = JSON.parse(text) as Partial<ResourceHolder> | null;
		return value && typeof value.id === "string" && typeof value.resource === "string" && Number.isSafeInteger(value.ownerPid) && Number.isFinite(value.startedAt)
			&& typeof value.command === "string" && typeof value.project === "string" && typeof value.chat === "string"
			&& (value.shellPid === undefined || Number.isSafeInteger(value.shellPid))
			? value as ResourceHolder : undefined;
	} catch {
		return undefined;
	}
}

type HolderState = "held" | "orphaned" | "free";
type StillHeld = () => Promise<boolean>;

/** Locks this process holds. One that names this process but is not here was released, though its file stayed behind. */
const activeLeases = new Set<string>();
const RELEASE_ATTEMPTS = 10;
const RELEASE_RETRY_MS = 1_000;

export class ResourceLocks {
	private readonly dir: string;
	private readonly lookup: ProcessLookup;
	private readonly exists: (pid: number) => boolean;
	private readonly now: () => number;

	constructor(private readonly options: ResourceLocksOptions) {
		this.dir = options.dir ?? defaultLockFolder();
		this.lookup = options.lookup ?? lookupProcesses;
		this.exists = options.exists ?? processExists;
		this.now = options.now ?? Date.now;
	}

	/** Takes the lock, waiting up to waitMs for the one who has it; throws ResourceBusyError when it stays taken. */
	async acquire(resource: string, user: { command: string; chat: string }, waitMs: number, token: vscode.CancellationToken): Promise<ResourceLease> {
		if (!RESOURCE_NAME.test(resource)) {
			throw new Error(`"${resource}" is not a lock name: use up to 32 lowercase letters, digits, "-" and "_", for example "gpu".`);
		}
		const deadline = this.now() + Math.max(0, waitMs);
		const mine: ResourceHolder = {
			id: randomUUID(), resource, ownerPid: process.pid,
			command: user.command.replace(/\s+/g, " ").trim().slice(0, MAX_COMMAND_CHARS), project: this.options.project(), chat: user.chat, startedAt: 0,
		};
		let seen: { id: string; state: HolderState; at: number } | undefined;
		for (;;) {
			if (token.isCancellationRequested) {
				throw new vscode.CancellationError();
			}
			const busy = await this.exclusive(resource, async stillHeld => {
				const holder = await this.read(resource);
				if (holder) {
					// Until the next lookup a poll only checks that neither process went away.
					const known = seen?.id === holder.id && this.now() - seen.at < LOOKUP_INTERVAL_MS && this.mayRun(holder) ? seen.state : undefined;
					const state = known ?? await this.state(holder);
					if (!known) {
						seen = { id: holder.id, state, at: this.now() };
					}
					if (state !== "free") {
						return { holder, state };
					}
					this.options.log?.("chat.resource_lock.taken_over", { resource, ageMs: this.now() - holder.startedAt });
				}
				mine.startedAt = this.now();
				activeLeases.add(mine.id);
				try {
					await this.write(mine, stillHeld);
				} catch (error) {
					activeLeases.delete(mine.id);
					throw error;
				}
				return undefined;
			});
			if (!busy) {
				this.options.log?.("chat.resource_lock.acquired", { resource });
				return this.lease(mine);
			}
			const left = deadline - this.now();
			if (left <= 0) {
				throw new ResourceBusyError(busy.holder, busy.state === "orphaned", this.busyText(busy.holder, busy.state === "orphaned", waitMs));
			}
			await this.pause(Math.min(left, this.options.pollMs ?? POLL_MS), token);
		}
	}

	private lease(mine: ResourceHolder): ResourceLease {
		let released = false;
		const change = async (apply: (stillHeld: StillHeld) => Promise<void>): Promise<boolean> => {
			try {
				await this.exclusive(mine.resource, async stillHeld => {
					// Never touch the file of whoever took the lock over.
					if ((await this.read(mine.resource))?.id === mine.id) {
						await apply(stillHeld);
					}
				});
				return true;
			} catch (error) {
				this.options.log?.("chat.resource_lock.update_failed", { resource: mine.resource, message: error instanceof Error ? error.message : String(error) });
				return false;
			}
		};
		const remove = (): Promise<boolean> => change(async stillHeld => {
			if (!await stillHeld()) {
				throw new Error(GUARD_LOST);
			}
			await fs.rm(this.file(mine.resource), { force: true });
		});
		// Other windows see only the file: while this window lives, it would keep them out.
		const retryRemove = (attempt: number): void => {
			setTimeout(() => {
				void remove().then(removed => {
					if (!removed && attempt < RELEASE_ATTEMPTS) {
						retryRemove(attempt + 1);
					}
				});
			}, RELEASE_RETRY_MS * attempt).unref?.();
		};
		return {
			resource: mine.resource,
			setShell: async pid => {
				if (released || !pid) {
					return;
				}
				mine.shellPid = pid;
				await change(stillHeld => this.write(mine, stillHeld));
			},
			release: async () => {
				if (released) {
					return;
				}
				released = true;
				activeLeases.delete(mine.id);
				if (!await remove()) {
					retryRemove(1);
				}
				this.options.log?.("chat.resource_lock.released", { resource: mine.resource, heldMs: this.now() - mine.startedAt });
			},
		};
	}

	private mayRun(holder: ResourceHolder): boolean {
		return this.exists(holder.ownerPid) || (holder.shellPid !== undefined && this.exists(holder.shellPid));
	}

	private async state(holder: ResourceHolder): Promise<HolderState> {
		if (!this.mayRun(holder)) {
			return "free";
		}
		if (activeLeases.has(holder.id)) {
			return "held";
		}
		// This process released it and the file stayed, unless a crashed window had the same number.
		if (holder.ownerPid === process.pid && holder.startedAt >= Date.now() - process.uptime() * 1_000 - CLOCK_SLACK_MS) {
			return "free";
		}
		const processes = await this.lookup([holder.ownerPid, ...(holder.shellPid !== undefined ? [holder.shellPid] : [])]);
		if (!processes) {
			// Two servers on one GPU are worse than a lock that has to be removed by hand; the message names its file.
			return "held";
		}
		// A process that started after the lock was taken only got the old number again.
		const same = (pid: number | undefined) => processes.some(item => item.pid === pid && item.startedAt <= holder.startedAt + CLOCK_SLACK_MS);
		if (same(holder.ownerPid)) {
			return "held";
		}
		return holder.shellPid !== undefined && same(holder.shellPid)
			&& processes.some(item => item.parent === holder.shellPid && !CONSOLE_HOSTS.test(item.name)) ? "orphaned" : "free";
	}

	private busyText(holder: ResourceHolder, orphaned: boolean, waitedMs: number): string {
		const minutes = Math.max(0, Math.round((this.now() - holder.startedAt) / 60_000));
		const here = holder.ownerPid === process.pid;
		return [
			`The command was not started: "${holder.resource}" is in use on this computer${waitedMs > 0 ? " and did not become free in time" : ""}.`,
			`Held for ${minutes} min by: ${holder.command}`,
			`Started by: ${holder.chat}, project ${holder.project}${here ? " (this window)" : ""}.`,
			orphaned
				? `The window that started it is gone, but its shell (process ${holder.shellPid}) still runs it. Ask the user before you end that process; the lock is free once it ended.`
				: here
					? "Stop that command if it is yours and no longer needed, or run yours again with lockWaitMs to wait for it."
					: "Run your command again with lockWaitMs to wait for it, or do other work first. Do not stop another project's command.",
			`Do not run it without the lock. If the lock is wrong, the user can delete ${this.file(holder.resource)}.`,
		].join("\n");
	}

	private file(resource: string): string {
		return path.join(this.dir, `${resource}.json`);
	}

	private async read(resource: string): Promise<ResourceHolder | undefined> {
		try {
			return parseHolder(await fs.readFile(this.file(resource), "utf8"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return undefined;
			}
			throw error;
		}
	}

	private async write(holder: ResourceHolder, stillHeld: StillHeld): Promise<void> {
		// Not in place: a crash in between must not leave half a record.
		const temporary = `${this.file(holder.resource)}.${holder.id}.tmp`;
		try {
			await fs.writeFile(temporary, JSON.stringify(holder), "utf8");
			// A window that was held up too long lost the guard, and another one may have taken the lock since.
			if (!await stillHeld()) {
				throw new Error(GUARD_LOST);
			}
			await fs.rename(temporary, this.file(holder.resource));
		} catch (error) {
			await fs.rm(temporary, { force: true }).catch(() => undefined);
			throw error;
		}
	}

	private async exclusive<T>(resource: string, change: (stillHeld: StillHeld) => Promise<T>): Promise<T> {
		const outcome = await withFileLock({ dir: this.dir, name: resource, staleMs: GUARD_STALE_MS, waitMs: GUARD_WAIT_MS, pollMs: 50 }, async (acquired, stillHeld) => {
			if (!acquired) {
				throw new Error(`The lock folder ${this.dir} is not writable or busy, so the command was not started.`);
			}
			return change(stillHeld);
		});
		return outcome.value;
	}

	private pause(ms: number, token: vscode.CancellationToken): Promise<void> {
		return new Promise(resolve => {
			const done = (): void => {
				clearTimeout(timer);
				subscription.dispose();
				resolve();
			};
			const timer = setTimeout(done, ms);
			const subscription = token.onCancellationRequested(done);
		});
	}
}

export interface CommandLockRule {
	resource: string;
	pattern: RegExp;
}

/** `llamacpp.chat.commandLocks`: lock names with the regular expressions of the commands that need them. */
export function compileCommandLockRules(value: unknown, onInvalid?: (pattern: string, error: string) => void): CommandLockRule[] {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return [];
	}
	return Object.entries(value).flatMap(([resource, patterns]) => {
		if (!RESOURCE_NAME.test(resource)) {
			onInvalid?.(resource, "not a lock name");
			return [];
		}
		return (Array.isArray(patterns) ? patterns : [patterns]).flatMap(pattern => {
			if (typeof pattern !== "string" || !pattern) {
				return [];
			}
			try {
				return [{ resource, pattern: new RegExp(pattern, "i") }];
			} catch (error) {
				onInvalid?.(pattern, error instanceof Error ? error.message : String(error));
				return [];
			}
		});
	});
}

/** The locks a command needs: the one the call names and those of the matching rules, always in the same order. */
export function commandLocks(command: string, named: string | undefined, rules: readonly CommandLockRule[]): string[] {
	const resources = new Set(rules.filter(rule => rule.pattern.test(command)).map(rule => rule.resource));
	if (named) {
		resources.add(named);
	}
	return [...resources].sort();
}
