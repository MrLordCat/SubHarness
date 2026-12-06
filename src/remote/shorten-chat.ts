/**
 * A chat's init message with only its newest messages, for a copy or a view that cannot carry all of a long
 * chat. Imports nothing from VS Code, so the window, its presence and the tests share it.
 */
import { isObject } from "./protocol";

export interface ShortenWording {
	/** Id of the notice message put in front. */
	id: string;
	text(kept: number, total: number): string;
	/** When not even the last turn fits, keep that turn anyway instead of giving up. */
	keepLastTurn?: boolean;
}

/**
 * The init message with its newest messages, from the start of a turn, so its JSON stays within `bytes`; a notice
 * in front says how many were left out. Undefined when it is no init, when it fits already, or when not even the
 * last turn fits and `keepLastTurn` is off.
 */
export function shortenChat(snapshot: unknown, bytes: number, wording: ShortenWording): { snapshot: unknown; kept: number; total: number } | undefined {
	if (!isObject(snapshot) || !Array.isArray(snapshot.messages)) {
		return undefined;
	}
	const messages = snapshot.messages as unknown[];
	const encoder = new TextEncoder();
	const size = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;
	const isUser = (value: unknown): boolean => isObject(value) && value.role === "user";
	// Room for the notice and the commas between messages.
	let budget = bytes - size({ ...snapshot, messages: [] }) - 600;
	let start = messages.length;
	for (let index = messages.length - 1; index >= 0; index--) {
		const cost = size(messages[index]) + 1;
		if (cost > budget) {
			break;
		}
		budget -= cost;
		start = index;
	}
	if (start === 0) {
		return undefined;
	}
	while (start < messages.length && !isUser(messages[start])) {
		start++;
	}
	if (start >= messages.length) {
		if (!wording.keepLastTurn || messages.length === 0) {
			return undefined;
		}
		let lastUser = messages.length - 1;
		while (lastUser > 0 && !isUser(messages[lastUser])) {
			lastUser--;
		}
		start = lastUser;
		if (start === 0) {
			return undefined;
		}
	}
	const kept = messages.slice(start);
	const first = kept[0] as Record<string, unknown>;
	const notice = {
		id: wording.id, role: "assistant",
		turn: typeof first.turn === "number" ? first.turn : 0, createdAt: typeof first.createdAt === "number" ? first.createdAt : 0,
		parts: [{ kind: "notice", level: "info", text: wording.text(kept.length, messages.length) }],
	};
	return { snapshot: { ...snapshot, messages: [notice, ...kept] }, kept: kept.length, total: messages.length };
}
