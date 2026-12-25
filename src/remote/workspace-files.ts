/**
 * A text file of this window's workspace for a remote viewer, found as a click on a chat link finds it on the
 * desktop: next to the file the link is in, in a workspace folder, else the only workspace file whose path ends
 * with it. Only files inside the folders (a link that leads out is refused), no secret-looking names, text only,
 * at most REMOTE_FILE_LIMITS.bytes.
 */
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { isAbsolutePath, searchSuffix } from "../chat/file-opener";
import { parseFileReference } from "../chat/shared/file-reference";
import { REMOTE_FILE_LIMITS, type RemoteFileAnswer } from "./chat-protocol";

export interface WorkspaceFileSource {
	folders(): readonly string[];
	/** Workspace files whose path ends with the relative path, at most limit. */
	find(relative: string, limit: number): Promise<string[]>;
}

const SECRET_NAME = /^\.env(\..*)?$|^id_(rsa|dsa|ecdsa|ed25519)$|\.(pem|key|p12|pfx|jks|keystore)$/i;
const MARKDOWN = /\.(md|markdown|mdx)$/i;
/** Bytes searched for a NUL, which marks a binary file. */
const SNIFF_BYTES = 8_000;

export function insideFolder(folder: string, target: string): boolean {
	const relative = path.relative(folder, target);
	return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function folderOf(folders: readonly string[], target: string): string | undefined {
	return folders.find(folder => insideFolder(folder, target));
}

/** The workspace path as the chat writes it: relative to its folder, forward slashes. */
function display(folder: string, target: string): string {
	return path.relative(folder, target).split(path.sep).join("/");
}

function clip(text: string): string {
	return text.length > REMOTE_FILE_LIMITS.reasonChars ? `${text.slice(0, REMOTE_FILE_LIMITS.reasonChars - 1)}…` : text;
}

async function kind(target: string): Promise<"file" | "directory" | undefined> {
	const stat = await fs.stat(target).catch(() => undefined);
	return stat?.isFile() ? "file" : stat?.isDirectory() ? "directory" : undefined;
}

/** `base` is the workspace path of the file the link is in, when the viewer opened that one this way. */
export async function readWorkspaceFile(target: string, base: string | undefined, source: WorkspaceFileSource): Promise<RemoteFileAnswer> {
	const reference = parseFileReference(target);
	if (!reference) {
		return { reason: "This link does not name a file." };
	}
	const folders = source.folders().map(folder => path.resolve(folder));
	if (folders.length === 0) {
		return { reason: "That VS Code window has no folder open." };
	}
	const absolute = isAbsolutePath(reference.path);
	const tried: string[] = [];
	if (absolute) {
		tried.push(path.resolve(reference.path));
	} else {
		const from = base ? parseFileReference(base) : undefined;
		if (from && !isAbsolutePath(from.path)) {
			tried.push(...folders.map(folder => path.resolve(folder, path.dirname(from.path), reference.path)));
		}
		tried.push(...folders.map(folder => path.resolve(folder, reference.path)));
	}
	for (const candidate of tried) {
		const folder = folderOf(folders, candidate);
		const found = folder ? await kind(candidate) : undefined;
		if (folder && found === "file") {
			return read(folders, folder, candidate, reference.line);
		}
		if (folder && found === "directory") {
			return { reason: clip(`${display(folder, candidate)} is a folder; it opens only in VS Code.`) };
		}
	}
	if (absolute) {
		return { reason: folderOf(folders, tried[0]) ? clip(`No file ${reference.path} in that window.`) : "The file is outside that window's folders." };
	}
	const suffix = searchSuffix(reference.path);
	const matches = suffix
		? [...new Set((await source.find(suffix, REMOTE_FILE_LIMITS.candidates + 1)).map(file => path.resolve(file)))].filter(file => folderOf(folders, file))
		: [];
	if (matches.length === 1) {
		return read(folders, folderOf(folders, matches[0])!, matches[0], reference.line);
	}
	if (matches.length > 1) {
		return { candidates: matches.slice(0, REMOTE_FILE_LIMITS.candidates).map(file => display(folderOf(folders, file)!, file)) };
	}
	return { reason: clip(`No file ${reference.path} in that window's folders.`) };
}

async function read(folders: readonly string[], folder: string, file: string, line: number | undefined): Promise<RemoteFileAnswer> {
	const name = path.basename(file);
	if (SECRET_NAME.test(name)) {
		return { reason: clip(`${name} may hold secrets, so it opens only in VS Code.`) };
	}
	// A link inside the workspace may point anywhere on the disk.
	const real = await fs.realpath(file).catch(() => file);
	const roots = await Promise.all(folders.map(root => fs.realpath(root).catch(() => root)));
	if (!roots.some(root => insideFolder(root, real))) {
		return { reason: "The file links to a place outside that window's folders." };
	}
	const handle = await fs.open(real, "r");
	try {
		const { size } = await handle.stat();
		const buffer = Buffer.alloc(Math.min(size, REMOTE_FILE_LIMITS.bytes));
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		const bytes = buffer.subarray(0, bytesRead);
		if (bytes.subarray(0, SNIFF_BYTES).includes(0)) {
			return { reason: clip(`${name} is not a text file; it opens only in VS Code.`) };
		}
		const truncated = size > bytesRead;
		let text = bytes.toString("utf8").replace(/^\uFEFF/, "");
		if (truncated) {
			// The cut may split the last character.
			text = text.replace(/\uFFFD+$/, "");
		}
		return { file: { path: display(folder, file), text, markdown: MARKDOWN.test(name), truncated, ...(line ? { line } : {}) } };
	} finally {
		await handle.close();
	}
}
