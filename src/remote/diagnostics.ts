/**
 * The recent `remote.*` events of this window, kept in memory so another window of the account can read their
 * tail over the chat channel: event names, times and codes only, never messages, paths, titles or chat content.
 * Imports nothing from Node or VS Code.
 */
import { isObject } from "./protocol";

export type RemoteDiagnosticCode = number | boolean | string;

export interface RemoteDiagnosticEvent {
	/** When it happened, epoch ms on the window's clock; for a repeated event the first time. */
	at: number;
	event: string;
	/** The numbers, booleans and one-word codes of the event's data. */
	data?: Record<string, RemoteDiagnosticCode>;
	/** How often it happened in a row with the same data, and the last time; absent for a single event. */
	count?: number;
	last?: number;
}

/** Events a window keeps; a request gets at most this many. */
export const REMOTE_DIAGNOSTICS_LIMIT = 200;
export const REMOTE_DIAGNOSTICS_DEFAULT = 50;

const MAX_FIELDS = 8;
const EVENT = /^remote\.[A-Za-z0-9_.-]{1,80}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
/** One word, such as a reason or a type: a sentence, a path or a long id does not fit. */
const CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
/** Fields whose text may come from a chat, a file or an error, whatever it looks like. */
const WITHHELD = /message|error|text|title|prompt|path|file|url|name|description|stack|detail/i;

/** The fields of an event's data that may leave the window; undefined when none may. */
export function diagnosticCodes(data: unknown): Record<string, RemoteDiagnosticCode> | undefined {
	if (!isObject(data)) {
		return undefined;
	}
	const codes: Record<string, RemoteDiagnosticCode> = {};
	let fields = 0;
	for (const [key, value] of Object.entries(data)) {
		if (fields >= MAX_FIELDS) {
			break;
		}
		if (!FIELD.test(key)) {
			continue;
		}
		const safe = (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean"
			|| (typeof value === "string" && CODE.test(value) && !WITHHELD.test(key));
		if (safe) {
			codes[key] = value;
			fields++;
		}
	}
	return fields > 0 ? codes : undefined;
}

/** The window's Remote events since it started, the newest {@link REMOTE_DIAGNOSTICS_LIMIT}. */
export class RemoteEventTail {
	private readonly events: RemoteDiagnosticEvent[] = [];
	private lastKey = "";

	constructor(private readonly now: () => number = Date.now, private readonly limit = REMOTE_DIAGNOSTICS_LIMIT) {}

	/** Keeps a `remote.*` event; other events are ignored. The same event with the same codes in a row is counted. */
	record(event: string, data?: unknown): void {
		if (!EVENT.test(event)) {
			return;
		}
		const codes = diagnosticCodes(data);
		const key = codes ? `${event} ${JSON.stringify(codes)}` : event;
		const at = this.now();
		const previous = this.events.at(-1);
		if (previous && key === this.lastKey) {
			previous.count = (previous.count ?? 1) + 1;
			previous.last = at;
			return;
		}
		this.lastKey = key;
		this.events.push({ at, event, ...(codes ? { data: codes } : {}) });
		if (this.events.length > this.limit) {
			this.events.shift();
		}
	}

	/** The last `count` events, oldest first, copied so a later repeat does not change an answer on its way. */
	tail(count: number = this.limit): RemoteDiagnosticEvent[] {
		const wanted = Math.max(0, Math.min(Math.floor(count), this.limit));
		return wanted === 0 ? [] : this.events.slice(-wanted).map(entry => ({ ...entry }));
	}
}

function isTime(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** A tail from the wire, its data filtered again by the same rules; undefined when it is malformed. */
export function parseDiagnosticEvents(value: unknown): RemoteDiagnosticEvent[] | undefined {
	if (!Array.isArray(value) || value.length > REMOTE_DIAGNOSTICS_LIMIT) {
		return undefined;
	}
	const events: RemoteDiagnosticEvent[] = [];
	for (const item of value) {
		if (!isObject(item) || !isTime(item.at) || typeof item.event !== "string" || !EVENT.test(item.event)) {
			return undefined;
		}
		const data = diagnosticCodes(item.data);
		const count = typeof item.count === "number" && Number.isInteger(item.count) && item.count > 1 ? item.count : undefined;
		const last = count !== undefined && isTime(item.last) ? item.last : undefined;
		events.push({
			at: item.at, event: item.event, ...(data ? { data } : {}),
			...(count !== undefined ? { count } : {}), ...(last !== undefined ? { last } : {}),
		});
	}
	return events;
}

function utc(at: number): { day: string; time: string } {
	const stamp = new Date(at).toISOString();
	return { day: stamp.slice(0, 10), time: stamp.slice(11, 19) };
}

/**
 * The tail as the agent reads it: one line per event in UTC on the other window's clock, as its log files have
 * them, with the date where the day changes; a repeated event once, with its count.
 */
export function formatDiagnostics(name: string, answer: { now: number; events: readonly RemoteDiagnosticEvent[] }, localNow: number): string {
	const skew = Math.round((answer.now - localNow) / 1000);
	const clock = Math.abs(skew) >= 5 ? `, which is ${Math.abs(skew)} s ${skew > 0 ? "ahead of" : "behind"} this one` : "";
	if (answer.events.length === 0) {
		return `Remote events of ${name}: none since that window started.`;
	}
	const lines: string[] = [];
	let day = "";
	for (const entry of answer.events) {
		const start = utc(entry.at);
		const time = start.day === day ? start.time : `${start.day} ${start.time}`;
		day = start.day;
		const until = entry.last !== undefined ? `-${utc(entry.last).time}` : "";
		const fields = Object.entries(entry.data ?? {}).map(([key, value]) => ` ${key}=${String(value)}`).join("");
		lines.push(`${time}${until} ${entry.event}${fields}${entry.count ? ` (x${entry.count})` : ""}`);
	}
	return [
		`Remote events of ${name}, last ${answer.events.length}, oldest first (UTC on that window's clock${clock}; names and codes only):`,
		...lines,
	].join("\n");
}
