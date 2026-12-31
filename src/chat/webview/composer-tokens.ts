export type SlashCommandName = "new" | "model" | "compact" | "export" | "memory" | "plugins";

export interface SlashCommand {
	name: SlashCommandName;
	description: string;
	/** Why it cannot run now; the menu shows it and does not run the command. */
	unavailable?: string;
}

/** What `/` offers. `remote`: a phone or browser, which has no memory panel, export or new chat of its own here. */
export function slashCommands(state: { remote: boolean; running: boolean; empty: boolean; continues: boolean; plugins?: boolean }): SlashCommand[] {
	const empty = state.empty ? { unavailable: "The chat is empty" } : {};
	const compact = state.running ? { unavailable: "Available when the answer ends" }
		: state.continues ? { unavailable: "The chat is waiting to continue after a limit" }
			: empty;
	const commands: SlashCommand[] = [
		{ name: "new", description: "Start a new chat" },
		{ name: "model", description: "Choose the model" },
		{ name: "compact", description: "Shorten the context now", ...compact },
		{ name: "export", description: "Save the chat as Markdown", ...empty },
		{ name: "memory", description: "Open the shared memory" },
	];
	if (state.plugins) {
		commands.push({ name: "plugins", description: "Show the plugins" });
	}
	return state.remote ? commands.filter(command => command.name === "model" || command.name === "compact" || command.name === "plugins") : commands;
}

/** The letters after a `/` that starts the message; undefined when the text is anything else. */
export function commandQuery(text: string, caret: number): string | undefined {
	return caret === text.length ? /^\/([a-z]*)$/i.exec(text)?.[1].toLowerCase() : undefined;
}

export interface Mention {
	/** Position of the `@`. */
	start: number;
	query: string;
}

/** The `@` word the caret is in; an `@` inside a word, as in an e-mail address, is not one. */
export function mentionAt(text: string, caret: number): Mention | undefined {
	const match = /(?:^|[\s(])@([^\s@]{0,200})$/.exec(text.slice(0, caret));
	return match ? { start: caret - match[1].length - 1, query: match[1] } : undefined;
}

/** Puts the chosen file's path in place of the `@` word; the caret lands after the space that follows. */
export function insertMention(text: string, mention: Mention, path: string): { text: string; caret: number } {
	const rest = text.slice(mention.start).replace(/^@[^\s@]*/, "");
	const before = `${text.slice(0, mention.start)}@${path}`;
	return { text: `${before}${/^\s/.test(rest) ? rest : ` ${rest}`}`, caret: before.length + 1 };
}
