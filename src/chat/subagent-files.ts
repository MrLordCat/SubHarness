import { promises as fs } from "node:fs";
import { TextDecoder } from "node:util";
import { lineDiff } from "./line-diff";
import { displayPath } from "./tools/workspace-paths";

type Snapshot = string | null | undefined;

async function snapshot(file: string): Promise<Snapshot> {
	try {
		const stat = await fs.stat(file);
		if (!stat.isFile() || stat.size > 2 * 1024 * 1024) { return undefined; }
		const data = await fs.readFile(file);
		if (data.length > 2 * 1024 * 1024 || data.includes(0)) { return undefined; }
		return new TextDecoder("utf-8", { fatal: true }).decode(data);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
	}
}

export class SubagentFiles {
	private readonly before = new Map<string, Promise<Snapshot>>();
	/** Files it only read, which a command of its may have changed. */
	private readonly seen = new Map<string, Promise<Snapshot>>();
	/** Of those, the ones written while a command of its ran; other agents change files too. */
	private readonly byCommand = new Set<string>();

	private readonly names = new Map<string, string>();

	/** One spelling per file: on Windows models write D:\Repo\a.ts and d:\repo\a.ts for the same one. */
	private name(file: string): string {
		const key = process.platform === "win32" ? file.toLowerCase() : file;
		const known = this.names.get(key);
		if (known === undefined) { this.names.set(key, file); }
		return known ?? file;
	}

	async capture(written: readonly string[]): Promise<void> {
		const files = written.map(file => this.name(file));
		for (const file of files) {
			if (!this.before.has(file)) { this.before.set(file, snapshot(file)); }
		}
		await Promise.all(files.map(file => this.before.get(file)));
	}

	/** Remembers files the subagent reads: some models edit with a script in the terminal, which names no files. */
	async watch(read: readonly string[]): Promise<void> {
		const files = read.map(file => this.name(file));
		for (const file of files) {
			if (!this.before.has(file) && !this.seen.has(file)) { this.seen.set(file, snapshot(file)); }
		}
		await Promise.all(files.map(file => this.seen.get(file)));
	}

	/** Runs a command and notes which of the files read so far were written meanwhile. */
	async during<T>(run: () => Promise<T>): Promise<T> {
		// File times come from a coarser clock, which may be a tick behind.
		const started = Date.now() - 20;
		try {
			return await run();
		} finally {
			await Promise.all([...this.seen.keys()].map(async file => {
				const stat = await fs.stat(file).catch(() => undefined);
				if (!stat || stat.mtimeMs >= started) { this.byCommand.add(file); }
			}));
		}
	}

	private writtenByCommand(): Array<[string, Promise<Snapshot>]> {
		return [...this.seen].filter(([file]) => this.byCommand.has(file) && !this.before.has(file));
	}

	/** Files this subagent left with another content than before. */
	async changed(): Promise<string[]> {
		const result: string[] = [];
		for (const [file, pending] of [...this.before, ...this.writtenByCommand()]) {
			const before = await pending, after = await snapshot(file);
			if (before === undefined && after === undefined ? this.before.has(file) : before !== after) { result.push(file); }
		}
		return result;
	}

	async report(roots: readonly string[]): Promise<string> {
		const entries: string[] = [];
		for (const [file, pending] of this.before) {
			const before = await pending, after = await snapshot(file);
			if (before !== undefined && after !== undefined && before === after) { continue; }
			const name = displayPath(file, roots);
			if (before === undefined || after === undefined) { entries.push(`- ${name} (changed)`); continue; }
			const { added, removed } = lineDiff(before ?? "", after ?? "");
			const details = [before === null ? "new" : after === null ? "deleted" : "", added ? `+${added}` : "", removed ? `−${removed}` : ""].filter(Boolean).join(", ");
			entries.push(`- ${name} (${details || "changed"})`);
		}
		for (const [file, pending] of this.writtenByCommand()) {
			const before = await pending, after = await snapshot(file);
			if (before === after) { continue; }
			const { added, removed } = lineDiff(before ?? "", after ?? "");
			entries.push(`- ${displayPath(file, roots)} (${after === null ? "deleted" : `+${added}, −${removed}`}; written while a command ran)`);
		}
		if (!entries.length) { return ""; }
		return `\n\nFiles changed by this subagent:\n${entries.slice(0, 30).join("\n")}${entries.length > 30 ? `\n… and ${entries.length - 30} more` : ""}`;
	}
}
