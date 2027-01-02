/**
 * The quick checks of a project (compile, lint), run by the host after a subagent's last edit: a small model often
 * skips them or reads the result wrong. Errors go back to the subagent before the main agent sees its report.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { findDangerousCommands, type DangerousCommandRule } from "./danger";
import { parseCheckOutput, resolveChecks, runCheck, withProjectLock, type Check } from "./check-tools";

export interface AutoCheckResult {
	/** One line for the report: what ran and how it ended. */
	summary: string;
	/** What failed, for the agent that made the changes; absent when nothing did. */
	failures?: string;
}

export interface AutoCheckOptions {
	roots(): readonly string[];
	rules(): readonly DangerousCommandRule[];
	isTrusted(): boolean;
	timeoutMs?: number;
	log?(event: string, data: Record<string, unknown>): void;
}

/** Nobody asked for these checks, so a slow one must not hold a report up for long. */
const TIMEOUT_MS = 180_000;
const MAX_FAILURE_CHARS = 6_000;
/** Files no compiler or linter reads. */
const TEXT_FILE = /\.(?:md|mdx|txt|rst|png|jpe?g|gif|webp|svg|ico|pdf|log|csv)$/i;

const inside = (file: string, root: string): boolean => {
	const relative = path.relative(root, file);
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/** The nearest folder above a file, up to the workspace folder, that has checks of its own. */
function projectOf(file: string, roots: readonly string[], known: Map<string, Check[]>): string | undefined {
	const root = roots.filter(candidate => inside(file, candidate)).sort((a, b) => b.length - a.length)[0];
	if (!root || file.split(/[\\/]/).includes("node_modules")) {
		return undefined;
	}
	for (let folder = path.dirname(file); inside(folder, root); folder = path.dirname(folder)) {
		let checks = known.get(folder);
		if (!checks) {
			try {
				checks = resolveChecks(folder);
			} catch {
				checks = [];
			}
			known.set(folder, checks);
		}
		if (checks.length > 0) {
			return folder;
		}
		if (folder === path.dirname(folder)) {
			break;
		}
	}
	return undefined;
}

/** What `npm run x` really runs, so the rules for dangerous commands see it too. */
function scriptText(check: Check, folder: string): string {
	const name = /^npm run (\S+)$/.exec(check.command)?.[1];
	if (!name) {
		return check.command;
	}
	try {
		const scripts = (JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts;
		return `${check.command}\n${String(scripts?.[name] ?? "")}`;
	} catch {
		return check.command;
	}
}

/** Runs the quick checks of every project the files belong to; undefined when there is nothing to run. */
export async function runAutoChecks(files: readonly string[], options: AutoCheckOptions, token: vscode.CancellationToken, onStart?: (names: string[]) => void): Promise<AutoCheckResult | undefined> {
	if (!options.isTrusted()) {
		return undefined;
	}
	const roots = options.roots();
	const known = new Map<string, Check[]>();
	/** By its path as the file system compares it: models write D:\Repo and d:\repo. */
	const folders = new Map<string, string>();
	for (const file of files) {
		const folder = TEXT_FILE.test(file) ? undefined : projectOf(file, roots, known);
		if (folder) {
			const key = process.platform === "win32" ? folder.toLowerCase() : folder;
			folders.set(key, folders.get(key) ?? folder);
		}
	}
	const jobs = [...folders.values()].flatMap(folder => (known.get(folder) ?? []).filter(check => {
		const text = scriptText(check, folder);
		// A check that needs the user's yes, or that changes files itself, is not one to start unasked.
		return check.auto && findDangerousCommands(text, options.rules()).length === 0 && !/--(?:fix|write)\b/.test(text);
	}).map(check => ({ folder, check })));
	if (jobs.length === 0) {
		return undefined;
	}
	onStart?.(jobs.map(job => job.check.name));
	const ended: string[] = [];
	const failures: string[] = [];
	for (const { folder, check } of jobs) {
		const started = Date.now();
		const limit = options.timeoutMs ?? TIMEOUT_MS;
		// Another agent's tests may hold the folder for long; the report does not wait for them.
		const turn = new vscode.CancellationTokenSource();
		const link = token.onCancellationRequested(() => turn.cancel());
		const timer = setTimeout(() => turn.cancel(), limit);
		const { status, output } = await withProjectLock(folder, turn.token, () => {
			clearTimeout(timer);
			return runCheck(check, folder, check.timeoutMs ?? limit, turn.token);
		}).finally(() => {
			clearTimeout(timer);
			link.dispose();
			turn.dispose();
		});
		if (token.isCancellationRequested) {
			return undefined;
		}
		const place = roots.some(root => path.relative(root, folder) === "") ? "" : ` in ${path.basename(folder)}`;
		ended.push(`${check.name}${place} ${status === "TIMED OUT" ? "did not finish in time" : status === "CANCELLED" ? "did not run, another check kept the project busy" : status}`);
		options.log?.("chat.subagent.check", { name: check.name, status, durationMs: Date.now() - started });
		if (status.startsWith("FAILED")) {
			failures.push(`${check.name} (${check.command}${place}) ${status}\n${parseCheckOutput(output, true)}`);
		}
	}
	const text = failures.join("\n\n");
	return {
		summary: ended.join(", "),
		...(text ? { failures: text.length > MAX_FAILURE_CHARS ? `${text.slice(0, MAX_FAILURE_CHARS)}\n… (cut)` : text } : {}),
	};
}
