/**
 * An image file a chat message shows, read for the webview or a remote viewer. The path is resolved as a click on
 * a chat link resolves it, but nothing is asked: a short name that fits several files is refused.
 */
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { insideFolder, type WorkspaceFileSource } from "../remote/workspace-files";
import { isAbsolutePath, searchSuffix } from "./file-opener";
import { parseFileReference } from "./shared/file-reference";
import { CHAT_IMAGE_MAX_BYTES, type ChatImageAnswer } from "./shared/protocol";

const IMAGE_NAME = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

/** The type the bytes really have; a renamed file of another kind has none. */
export function sniffImageType(bytes: Buffer, name: string): string | undefined {
	const ascii = (start: number, end: number): string => bytes.toString("latin1", start, end);
	if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47) {
		return "image/png";
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	if (ascii(0, 4) === "GIF8") {
		return "image/gif";
	}
	if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
		return "image/webp";
	}
	if (/\.bmp$/i.test(name) && ascii(0, 2) === "BM") {
		return "image/bmp";
	}
	// Shown through <img>, where an SVG runs no scripts and loads nothing.
	return /\.svg$/i.test(name) && /<svg[\s>]/i.test(bytes.toString("utf8", 0, 4_096)) ? "image/svg+xml" : undefined;
}

async function isFile(target: string): Promise<boolean> {
	return (await fs.stat(target).catch(() => undefined))?.isFile() === true;
}

/** workspaceOnly: for viewers on other devices, which see only files inside the window's folders. */
export async function readChatImage(target: string, source: WorkspaceFileSource, workspaceOnly: boolean): Promise<ChatImageAnswer> {
	const reference = parseFileReference(target);
	if (!reference || !IMAGE_NAME.test(reference.path)) {
		return { reason: "This link does not name an image file." };
	}
	const folders = source.folders().map(folder => path.resolve(folder));
	const absolute = isAbsolutePath(reference.path);
	const tried = absolute ? [path.resolve(reference.path)] : folders.map(folder => path.resolve(folder, reference.path));
	for (const candidate of tried) {
		// Checked before the disk is touched, so a remote viewer cannot learn which files exist elsewhere.
		if (workspaceOnly && !folders.some(folder => insideFolder(folder, candidate))) {
			continue;
		}
		if (await isFile(candidate)) {
			return readImage(candidate, folders, workspaceOnly);
		}
	}
	const suffix = absolute ? undefined : searchSuffix(reference.path);
	const matches = suffix ? [...new Set((await source.find(suffix, 2)).map(file => path.resolve(file)))] : [];
	if (matches.length === 1) {
		return readImage(matches[0], folders, workspaceOnly);
	}
	if (matches.length > 1) {
		return { reason: "Several files have this name." };
	}
	return { reason: workspaceOnly && absolute ? "The image is not in that window's folders." : "The image file was not found." };
}

async function readImage(file: string, folders: readonly string[], workspaceOnly: boolean): Promise<ChatImageAnswer> {
	let real = file;
	if (workspaceOnly) {
		// A link inside the workspace may point anywhere on the disk.
		real = await fs.realpath(file);
		const roots = await Promise.all(folders.map(root => fs.realpath(root).catch(() => root)));
		if (!roots.some(root => insideFolder(root, real))) {
			return { reason: "The image is not in that window's folders." };
		}
	}
	const { size } = await fs.stat(real);
	if (size > CHAT_IMAGE_MAX_BYTES) {
		return { reason: `The image is over ${CHAT_IMAGE_MAX_BYTES / 1_048_576} MB.` };
	}
	const bytes = await fs.readFile(real);
	const mimeType = sniffImageType(bytes, file);
	return mimeType ? { image: { mimeType, data: bytes.toString("base64") } } : { reason: "The file is not an image the chat can show." };
}
