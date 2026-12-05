/**
 * A sentence or two on what a project is, for the remote_projects list of the account's other windows: the
 * llamacpp.remote.projectDescription setting, else the `description` of package.json, else the first paragraph
 * of README.md. Node only, no VS Code.
 */
import { promises as fs } from "node:fs";
import * as path from "node:path";

export const MAX_ABOUT_CHARS = 200;
/** A README is read only this far; the first paragraph is near its top. */
const README_BYTES = 64 * 1024;
const README_NAMES = ["README.md", "readme.md", "Readme.md"];

/** One line within the limit, Markdown links and emphasis reduced to their text, cut at a word; undefined when empty. */
export function cleanAbout(text: string): string | undefined {
	const line = text
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/<[^>]*>/g, "")
		.replace(/\*\*|__|\*|`/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!line) {
		return undefined;
	}
	if (line.length <= MAX_ABOUT_CHARS) {
		return line;
	}
	const cut = line.slice(0, MAX_ABOUT_CHARS - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > MAX_ABOUT_CHARS / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

/** The first paragraph of prose in a Markdown text: headings, pictures, badges, HTML, quotes, lists, tables and code are passed over. */
export function firstParagraph(markdown: string): string | undefined {
	const paragraphs = markdown.replace(/\r\n?/g, "\n").replace(/```[\s\S]*?(```|$)/g, "\n\n").split(/\n\s*\n/);
	for (const paragraph of paragraphs) {
		const text = paragraph.trim();
		if (!text || /^(#|<|!\[|\[!\[|>|[-*+] |\d+\. |\||---|===)/.test(text)) {
			continue;
		}
		const clean = cleanAbout(text);
		if (clean && clean.length >= 20) {
			return clean;
		}
	}
	return undefined;
}

async function readStart(file: string, bytes: number): Promise<string | undefined> {
	const handle = await fs.open(file, "r").catch(() => undefined);
	if (!handle) {
		return undefined;
	}
	try {
		const buffer = Buffer.alloc(bytes);
		const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
		return buffer.subarray(0, bytesRead).toString("utf8").replace(/^\uFEFF/, "");
	} finally {
		await handle.close();
	}
}

/** What the project in `root` says about itself; undefined when it says nothing readable. */
export async function readProjectAbout(root: string): Promise<string | undefined> {
	const manifest = await fs.readFile(path.join(root, "package.json"), "utf8")
		.then(text => JSON.parse(text.replace(/^\uFEFF/, "")) as unknown)
		.catch(() => undefined);
	const description = typeof manifest === "object" && manifest !== null ? (manifest as { description?: unknown }).description : undefined;
	const fromManifest = typeof description === "string" ? cleanAbout(description) : undefined;
	if (fromManifest) {
		return fromManifest;
	}
	for (const name of README_NAMES) {
		const text = await readStart(path.join(root, name), README_BYTES);
		if (text !== undefined) {
			return firstParagraph(text);
		}
	}
	return undefined;
}
