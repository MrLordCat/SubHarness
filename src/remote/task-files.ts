/**
 * Files that travel with a task between projects: the sender's files go into the receiving project's
 * `.subharness/remote/<taskId>/in/`, the receiving agent puts its own into `out/`, and the sender stores those
 * in its `received/`. Node only, no VS Code; the folder is hidden from git by its own .gitignore.
 */
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { RemoteTaskFile } from "./chat-protocol";
import { REMOTE_TASK_LIMITS } from "./chat-protocol";

/** The task folder, relative to the workspace root, with forward slashes as the agents write them. */
export function taskFolder(taskId: string): string {
	return `.subharness/remote/${taskId}`;
}

/** A file name the other side may use: no folders, no dot names, no characters Windows refuses. */
export function safeFileName(name: string): string | undefined {
	const base = name.split(/[\\/]/).at(-1)?.trim() ?? "";
	const control = [...base].some(character => character.charCodeAt(0) < 0x20);
	if (!base || base.length > 200 || base.startsWith(".") || control || /[<>:"|?*]/.test(base) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base)) {
		return undefined;
	}
	return base;
}

function within(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Reads the files a task sends, all inside the workspace root; throws a message the agent can act on. */
export async function readTaskFiles(root: string, paths: readonly string[]): Promise<RemoteTaskFile[]> {
	if (paths.length > REMOTE_TASK_LIMITS.files) {
		throw new Error(`A task carries at most ${REMOTE_TASK_LIMITS.files} files; ${paths.length} were given.`);
	}
	const files: RemoteTaskFile[] = [];
	const names = new Set<string>();
	const realRoot = await fs.realpath(root).catch(() => root);
	let total = 0;
	for (const given of paths) {
		const target = path.resolve(root, given);
		if (!within(root, target)) {
			throw new Error(`File ${given} is outside this workspace; only workspace files can go with a task.`);
		}
		const stat = await fs.stat(target).catch(() => undefined);
		if (!stat?.isFile()) {
			throw new Error(`File ${given} does not exist or is not a file.`);
		}
		// A link inside the workspace may point anywhere on the disk.
		if (!within(realRoot, await fs.realpath(target))) {
			throw new Error(`File ${given} links to a place outside this workspace; only workspace files can go with a task.`);
		}
		total += stat.size;
		if (total > REMOTE_TASK_LIMITS.fileBytes) {
			throw new Error(`The files of a task may total at most ${REMOTE_TASK_LIMITS.fileBytes / 1_048_576} MiB.`);
		}
		const name = safeFileName(path.basename(target));
		if (!name) {
			throw new Error(`File ${given} has a name that cannot be sent; rename or copy it first.`);
		}
		if (names.has(name.toLowerCase())) {
			throw new Error(`Two files are named ${name}; a task carries files by name only, so rename one.`);
		}
		names.add(name.toLowerCase());
		files.push({ name, data: (await fs.readFile(target)).toString("base64") });
	}
	return files;
}

/** Writes files into `<root>/.subharness/remote/<taskId>/<sub>/`; the saved paths, relative to the root. */
export async function saveTaskFiles(root: string, taskId: string, sub: "in" | "received", files: readonly RemoteTaskFile[]): Promise<string[]> {
	if (files.length === 0) {
		return [];
	}
	await hideFromGit(root);
	const folder = path.join(root, ...taskFolder(taskId).split("/"), sub);
	await fs.mkdir(folder, { recursive: true });
	const saved: string[] = [];
	for (const file of files) {
		const name = safeFileName(file.name);
		if (!name) {
			continue;
		}
		await fs.writeFile(path.join(folder, name), Buffer.from(file.data, "base64"));
		saved.push(`${taskFolder(taskId)}/${sub}/${name}`);
	}
	return saved;
}

/** The files the receiving agent left in the task's `out/` folder, within the task limits; none when it has none. */
export async function readOutbox(root: string, taskId: string): Promise<RemoteTaskFile[]> {
	const folder = path.join(root, ...taskFolder(taskId).split("/"), "out");
	const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
	const files: RemoteTaskFile[] = [];
	let total = 0;
	for (const entry of entries) {
		const name = entry.isFile() ? safeFileName(entry.name) : undefined;
		if (!name || files.length >= REMOTE_TASK_LIMITS.files) {
			continue;
		}
		const data = await fs.readFile(path.join(folder, name));
		if (total + data.length > REMOTE_TASK_LIMITS.fileBytes) {
			continue;
		}
		total += data.length;
		files.push({ name, data: data.toString("base64") });
	}
	return files;
}

async function hideFromGit(root: string): Promise<void> {
	const folder = path.join(root, ".subharness");
	await fs.mkdir(folder, { recursive: true });
	const ignore = path.join(folder, ".gitignore");
	if (!await fs.stat(ignore).then(() => true, () => false)) {
		await fs.writeFile(ignore, "# SubHarness Remote task files\n*\n");
	}
}
