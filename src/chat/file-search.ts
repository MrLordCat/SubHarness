import type { ChatFileMatch } from "./shared/protocol";

export const FILE_MATCH_LIMIT = 12;

/** The characters of `query` appear in `text` in this order. */
function isSubsequence(query: string, text: string): boolean {
	let position = 0;
	for (const character of query) {
		position = text.indexOf(character, position) + 1;
		if (position === 0) {
			return false;
		}
	}
	return true;
}

/** Lower is better; undefined when the file does not match. The query and the path are lowercase. */
function matchTier(path: string, query: string): number | undefined {
	if (query.includes("/")) {
		return path.startsWith(query) ? 0
			: path.includes(`/${query}`) ? 1
				: path.includes(query) ? 2
					: isSubsequence(query, path) ? 3 : undefined;
	}
	const name = path.slice(path.lastIndexOf("/") + 1);
	return name === query || name.startsWith(`${query}.`) ? 0
		: name.startsWith(query) ? 1
			: name.includes(query) ? 2
				: path.includes(query) ? 3
					: isSubsequence(query, name) ? 4 : undefined;
}

/**
 * The files an `@` mention offers, best first: a match in the file name before one in its folders, then open files,
 * then short paths. An empty query lists only the open files.
 */
export function rankFiles(files: readonly ChatFileMatch[], rawQuery: string, open: ReadonlySet<string>, limit = FILE_MATCH_LIMIT): ChatFileMatch[] {
	const query = rawQuery.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
	const found: Array<{ file: ChatFileMatch; tier: number; open: number }> = [];
	for (const file of files) {
		const isOpen = open.has(file.uri);
		const tier = query ? matchTier(file.path.toLowerCase(), query) : isOpen ? 0 : undefined;
		if (tier !== undefined) {
			found.push({ file, tier, open: isOpen ? 0 : 1 });
		}
	}
	return found
		.sort((a, b) => a.tier - b.tier || a.open - b.open || a.file.path.length - b.file.path.length || (a.file.path < b.file.path ? -1 : 1))
		.slice(0, limit)
		.map(item => item.file);
}
