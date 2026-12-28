/**
 * A lock file shared by every VS Code window of a profile (it lives in global storage), so only one window
 * at a time sends a refresh token. The identity server rotates refresh tokens: a second window that sends
 * the old one gets invalid_grant and would sign the user out everywhere.
 */
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";

export interface FileLockOptions {
	dir: string;
	name: string;
	/** A lock older than this belongs to a window that crashed or hung; it is taken over. */
	staleMs?: number;
	/** How long to wait for another window before going ahead without the lock. */
	waitMs?: number;
	pollMs?: number;
	sleep?: (ms: number) => Promise<void>;
}

export interface FileLockOutcome<T> {
	value: T;
	/** False when the lock could not be taken (unwritable folder, or the wait ran out). */
	acquired: boolean;
	waitedMs: number;
}

/** Which session a window wrote last; another window waits for its own view of the secrets to catch up. */
export interface WrittenGeneration {
	gen: string;
	relay: string;
	at: number;
}

const DEFAULT_STALE_MS = 40_000;
const DEFAULT_WAIT_MS = 45_000;
const DEFAULT_POLL_MS = 100;
/** Windows denies access to a lock file for a moment while its last holder removes it. */
const DENIED_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);
const MAX_DENIED = 10;

interface LockRecord {
	id: string;
	pid: number;
	at: number;
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The holder of the lock, or undefined while its file is still being written or was just removed. */
async function readHolder(file: string): Promise<{ record?: LockRecord; modifiedAt: number } | undefined> {
	let text: string;
	let modifiedAt: number;
	try {
		[text, modifiedAt] = await Promise.all([fs.readFile(file, "utf8"), fs.stat(file).then(stat => stat.mtimeMs)]);
	} catch {
		return undefined;
	}
	try {
		const value: unknown = JSON.parse(text);
		if (isRecord(value) && typeof value.id === "string" && typeof value.at === "number") {
			return { record: { id: value.id, pid: typeof value.pid === "number" ? value.pid : 0, at: value.at }, modifiedAt };
		}
	} catch {
		// A window created the file and has not written it yet.
	}
	return { modifiedAt };
}

/** Removes the lock only while it still is the one judged stale or owned, never a newer holder's. */
async function removeIfHeldBy(file: string, id: string | undefined): Promise<void> {
	const holder = await readHolder(file);
	if (!holder || holder.record?.id !== id) {
		return;
	}
	await fs.unlink(file).catch(() => undefined);
}

/**
 * Runs `run` while holding `<dir>/<name>.lock`; waits for another window that holds it. `run` learns whether it is
 * held, and `stillHeld` tells later whether another window took the lock over as stale.
 */
export async function withFileLock<T>(
	options: FileLockOptions,
	run: (acquired: boolean, stillHeld: () => Promise<boolean>) => Promise<T>
): Promise<FileLockOutcome<T>> {
	const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
	const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
	const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
	const sleep = options.sleep ?? defaultSleep;
	const file = path.join(options.dir, `${options.name}.lock`);
	const id = randomUUID();
	const started = Date.now();
	let acquired = false;
	let denied = 0;
	try {
		await fs.mkdir(options.dir, { recursive: true });
		for (;;) {
			try {
				await fs.writeFile(file, JSON.stringify({ id, pid: process.pid, at: Date.now() } satisfies LockRecord), { flag: "wx" });
				acquired = true;
				break;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code ?? "";
				if (code !== "EEXIST" && !(DENIED_ERRORS.has(code) && ++denied <= MAX_DENIED)) {
					break;
				}
			}
			const holder = await readHolder(file);
			const heldSince = holder?.record?.at ?? holder?.modifiedAt;
			if (holder && heldSince !== undefined && Date.now() - heldSince > staleMs) {
				await removeIfHeldBy(file, holder.record?.id);
				continue;
			}
			if (Date.now() - started >= waitMs) {
				break;
			}
			await sleep(pollMs);
		}
	} catch {
		// Global storage is not writable: refreshing without the lock beats not refreshing.
		acquired = false;
	}
	const waitedMs = Date.now() - started;
	try {
		const stillHeld = async (): Promise<boolean> => acquired && (await readHolder(file))?.record?.id === id;
		return { value: await run(acquired, stillHeld), acquired, waitedMs };
	} finally {
		if (acquired) {
			await removeIfHeldBy(file, id);
		}
	}
}

/** Records the generation of the session a window just wrote, next to the lock. */
export async function writeGeneration(dir: string, name: string, generation: Omit<WrittenGeneration, "at">): Promise<void> {
	try {
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, `${name}.gen`), JSON.stringify({ ...generation, at: Date.now() } satisfies WrittenGeneration));
	} catch {
		// Without the record another window only waits less; the lock still serializes refreshes.
	}
}

export async function readGeneration(dir: string, name: string): Promise<WrittenGeneration | undefined> {
	try {
		const value: unknown = JSON.parse(await fs.readFile(path.join(dir, `${name}.gen`), "utf8"));
		if (isRecord(value) && typeof value.gen === "string" && typeof value.relay === "string" && typeof value.at === "number") {
			return { gen: value.gen, relay: value.relay, at: value.at };
		}
	} catch {
		// No window wrote a session since the folder was created.
	}
	return undefined;
}
