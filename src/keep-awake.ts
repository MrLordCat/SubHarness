/**
 * Keeps the computer from going to sleep on its own while an agent works. VS Code offers extensions no such call,
 * so a small system process holds the request: PowerShell on Windows, caffeinate on macOS, systemd-inhibit on Linux.
 * The screen may still turn off, and closing the lid or choosing Sleep still puts the computer to sleep.
 */
import { spawn } from "node:child_process";
import * as path from "node:path";

/** Short turns need no process of their own. */
const START_AFTER_MS = 45_000;
/** The next turn often follows at once. */
const RELEASE_AFTER_MS = 30_000;
/** A system that refuses is not asked again and again. */
const RETRY_AFTER_MS = 30 * 60_000;

export interface KeepAwakeCommand {
	file: string;
	args: string[];
}

/** A running request; closing its input or killing it ends the request. */
export interface KeepAwakeProcess {
	stop(): void;
	onExit(listener: (reason: string) => void): void;
}

export interface KeepAwakeOptions {
	enabled(): boolean;
	log?: (event: string, data: Record<string, unknown>) => void;
	start?: () => KeepAwakeProcess | undefined;
	startAfterMs?: number;
	releaseAfterMs?: number;
	now?: () => number;
}

/** Undefined where no system tool is known. */
export function keepAwakeCommand(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): KeepAwakeCommand | undefined {
	switch (platform) {
		case "win32": {
			// ES_CONTINUOUS | ES_SYSTEM_REQUIRED holds for as long as the calling thread lives. It then waits for the
			// end of its input, which also comes when the extension host is gone, so the process never outlives it.
			const script = "$type = Add-Type -PassThru -Namespace SubHarness -Name KeepAwake -MemberDefinition "
				+ "'[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'; "
				+ "if ($type::SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 3 }; "
				+ "[void][Console]::In.ReadToEnd()";
			return {
				file: path.join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
				args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
			};
		}
		case "darwin":
			return { file: "/usr/bin/caffeinate", args: ["-i", "-w", String(process.pid)] };
		case "linux":
			return {
				file: "systemd-inhibit",
				args: ["--what=idle:sleep", "--who=SubHarness", "--why=An agent is working", "--mode=block", "cat"],
			};
		default:
			return undefined;
	}
}

function startSystemProcess(): KeepAwakeProcess | undefined {
	const command = keepAwakeCommand(process.platform);
	if (!command) {
		return undefined;
	}
	const child = spawn(command.file, command.args, { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
	child.stdin?.on("error", () => undefined);
	return {
		stop: () => {
			child.stdin?.end();
			child.kill();
		},
		onExit: listener => {
			child.once("error", error => listener(error.message));
			child.once("exit", code => listener(`exit code ${code ?? "none"}`));
		},
	};
}

export class KeepAwake {
	private readonly options: KeepAwakeOptions;
	private busy = false;
	private disposed = false;
	private timer: NodeJS.Timeout | undefined;
	private held: KeepAwakeProcess | undefined;
	private failedAt: number | undefined;

	constructor(options: KeepAwakeOptions) {
		this.options = options;
	}

	/** Tells whether an agent works now; waiting for the user's answer is not work. */
	setBusy(busy: boolean): void {
		if (busy === this.busy || this.disposed) {
			return;
		}
		this.busy = busy;
		clearTimeout(this.timer);
		if (busy && !this.held) {
			this.timer = setTimeout(() => this.hold(), this.options.startAfterMs ?? START_AFTER_MS);
			this.timer.unref?.();
		} else if (!busy && this.held) {
			this.timer = setTimeout(() => this.release(), this.options.releaseAfterMs ?? RELEASE_AFTER_MS);
			this.timer.unref?.();
		}
	}

	dispose(): void {
		this.disposed = true;
		clearTimeout(this.timer);
		this.busy = false;
		this.release();
	}

	private hold(): void {
		const now = (this.options.now ?? Date.now)();
		if (!this.busy || this.held || !this.options.enabled() || (this.failedAt !== undefined && now - this.failedAt < RETRY_AFTER_MS)) {
			return;
		}
		const started = (this.options.start ?? startSystemProcess)();
		if (!started) {
			return;
		}
		this.held = started;
		this.options.log?.("keep_awake.started", {});
		started.onExit(reason => {
			if (this.held === started) {
				this.held = undefined;
				this.failedAt = (this.options.now ?? Date.now)();
				this.options.log?.("keep_awake.failed", { reason });
			}
		});
	}

	private release(): void {
		const held = this.held;
		this.held = undefined;
		if (held) {
			held.stop();
			this.options.log?.("keep_awake.stopped", {});
		}
	}
}
