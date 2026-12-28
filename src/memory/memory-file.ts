/**
 * The shared memory file on disk. Every VS Code window of the profile reads and writes the same file, so a
 * write happens only under a lock file and starts from what is on disk at that moment (see SharedMemoryService).
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { withFileLock } from "../remote/refresh-lock";
import { byUpdatedAt, parseMemoryDocument, type MemoryDocument } from "./memory-entry";
import type { SharedMemoryEntry } from "./types";

const MEMORY_FORMAT_VERSION = 2;
const MEMORY_FILE_NAME = "shared-memory.json";
const BACKUP_FOLDER = "backups";
const MAX_BACKUPS = 20;
/** Antivirus, sync and backup tools hold a file open for a moment; Windows then refuses to read or replace it. */
const TRANSIENT_ERRORS = new Set(["EPERM", "EACCES", "EBUSY", "EMFILE", "ENFILE", "EAGAIN"]);
const RETRIES = 10;
const RETRY_DELAY_MS = 40;
/** A write takes milliseconds: a lock this old belongs to a window that crashed. Shorter than the wait on purpose. */
const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_MS = 8_000;
const LOCK_POLL_MS = 25;

export const MEMORY_BUSY = "Shared memory is busy in another VS Code window or its folder is not writable; nothing was changed. Try again.";

/** The file exists but is not a memory document (broken JSON, for example after an edit by hand). */
export class InvalidMemoryFileError extends Error {}

export interface MemoryFileContent extends MemoryDocument {
	/** Changes with every write of the file; compared to notice writes of other windows. */
	stamp: string;
}

export interface MemoryBackup {
	name: string;
	createdAt: number;
	reason: string;
}

function errorCode(error: unknown): string {
	return error && typeof error === "object" && "code" in error ? String(error.code) : "";
}

function pause(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function withRetries<T>(run: () => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await run();
		} catch (error) {
			if (attempt >= RETRIES || !TRANSIENT_ERRORS.has(errorCode(error))) {
				throw error;
			}
			await pause(RETRY_DELAY_MS);
		}
	}
}

export class MemoryFile {
	readonly directory: string;
	readonly filePath: string;
	private readonly backupDirectory: string;

	constructor(globalStoragePath: string) {
		this.directory = path.join(globalStoragePath, "memory");
		this.filePath = path.join(this.directory, MEMORY_FILE_NAME);
		this.backupDirectory = path.join(this.directory, BACKUP_FOLDER);
	}

	/**
	 * Runs `run` while no other window writes. Fails rather than writing without the lock. A window that was held up
	 * may have lost the lock meanwhile, so `run` asks `stillHeld` right before it writes.
	 */
	async exclusive<T>(run: (stillHeld: () => Promise<boolean>) => Promise<T>): Promise<T> {
		await fs.mkdir(this.directory, { recursive: true });
		const outcome = await withFileLock(
			{ dir: this.directory, name: "shared-memory", staleMs: LOCK_STALE_MS, waitMs: LOCK_WAIT_MS, pollMs: LOCK_POLL_MS },
			async (acquired, stillHeld) => {
				if (!acquired) {
					throw new Error(MEMORY_BUSY);
				}
				return run(stillHeld);
			}
		);
		return outcome.value;
	}

	async stamp(): Promise<string | undefined> {
		try {
			const stat = await fs.stat(this.filePath);
			// Every write is a new file, so its number tells two writes of the same moment and size apart.
			return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
		} catch {
			return undefined;
		}
	}

	/** Undefined when there is no file; InvalidMemoryFileError when it is not a memory document. */
	async read(): Promise<MemoryFileContent | undefined> {
		for (let attempt = 1; ; attempt += 1) {
			// Taken before reading: a write in between leaves an old stamp, and the next check reads again.
			const stamp = await this.stamp();
			let raw: string;
			try {
				raw = await withRetries(() => fs.readFile(this.filePath, "utf8"));
			} catch (error) {
				if (errorCode(error) === "ENOENT") {
					return undefined;
				}
				throw error;
			}
			try {
				return { ...parseMemoryDocument(raw), stamp: stamp ?? "" };
			} catch (error) {
				// An editor that saves in place leaves a half-written file for a moment.
				if (attempt >= 3) {
					throw new InvalidMemoryFileError(error instanceof Error ? error.message : String(error));
				}
				await pause(RETRY_DELAY_MS);
			}
		}
	}

	/** Replaces the file in one step; the old one stays when that fails. Returns the new stamp. */
	async write(entries: readonly SharedMemoryEntry[], revision: number): Promise<string> {
		const document = { version: MEMORY_FORMAT_VERSION, revision, entries: [...entries].sort(byUpdatedAt) };
		const temporary = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
		try {
			await fs.writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, "utf8");
			await withRetries(() => fs.rename(temporary, this.filePath));
		} catch (error) {
			await fs.rm(temporary, { force: true }).catch(() => undefined);
			throw error;
		}
		return await this.stamp() ?? "";
	}

	/** Copies a file that is not a memory document aside, so replacing it loses nothing. */
	async keepInvalidCopy(): Promise<string> {
		const copy = `${this.filePath}.invalid-${Date.now()}`;
		await withRetries(() => fs.copyFile(this.filePath, copy));
		return copy;
	}

	/** Copies the current file, if there is one, into the backup folder. Without `reason` only once a day. */
	async backup(reason?: string): Promise<void> {
		if (await this.stamp() === undefined) {
			return;
		}
		const now = new Date().toISOString();
		const backups = await this.backups();
		if (!reason && backups.some(backup => new Date(backup.createdAt).toISOString().slice(0, 10) === now.slice(0, 10))) {
			return;
		}
		await fs.mkdir(this.backupDirectory, { recursive: true });
		const name = `${now.replace(/[:.]/g, "-")}_${reason ?? "daily"}.json`;
		await withRetries(() => fs.copyFile(this.filePath, path.join(this.backupDirectory, name)));
		for (const old of backups.slice(MAX_BACKUPS - 1)) {
			await fs.rm(path.join(this.backupDirectory, old.name), { force: true }).catch(() => undefined);
		}
	}

	/** Newest first. */
	async backups(): Promise<MemoryBackup[]> {
		const names = await fs.readdir(this.backupDirectory).catch(() => [] as string[]);
		const backups: MemoryBackup[] = [];
		for (const name of names) {
			const match = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z_([\w-]+)\.json$/.exec(name);
			if (match) {
				backups.push({ name, createdAt: Date.parse(`${match[1]}:${match[2]}:${match[3]}.${match[4]}Z`), reason: match[5] });
			}
		}
		return backups.sort((left, right) => right.createdAt - left.createdAt);
	}

	/** Undefined when the backup cannot be read. */
	async readBackup(name: string): Promise<SharedMemoryEntry[] | undefined> {
		try {
			return parseMemoryDocument(await fs.readFile(path.join(this.backupDirectory, path.basename(name)), "utf8")).entries;
		} catch {
			return undefined;
		}
	}
}
