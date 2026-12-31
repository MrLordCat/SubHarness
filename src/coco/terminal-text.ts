import { stripVTControlCharacters } from "node:util";

/** Removes control sequences across chunks without retaining the body of terminal strings. */
export class TerminalTextCleaner {
	private state: "text" | "escape" | "escape-intermediate" | "csi" | "string" = "text";
	private pending = "";

	push(chunk: string): string {
		const output: string[] = [];
		let index = 0;
		while (index < chunk.length) {
			if (this.state === "text") {
				let next = index;
				while (next < chunk.length && chunk[next] !== "\u001b" && chunk[next] !== "\u009b") { next++; }
				if (next === chunk.length) {
					output.push(stripVTControlCharacters(chunk.slice(index)));
					break;
				}
				if (next > index) { output.push(stripVTControlCharacters(chunk.slice(index, next))); }
				this.pending = chunk[next];
				this.state = chunk[next] === "\u001b" ? "escape" : "csi";
				index = next + 1;
				continue;
			}
			const char = chunk[index];
			const code = chunk.charCodeAt(index);
			if (this.state === "string") {
				index++;
				if (char === "\u001b") {
					this.pending = char;
					this.state = "escape";
				} else if (char === "\u0007" || char === "\u0018" || char === "\u001a" || char === "\u009c") {
					this.state = "text";
				}
				continue;
			}
			if (char === "\u001b") {
				// A new escape cancels an unfinished sequence.
				this.pending = char;
				this.state = "escape";
				index++;
				continue;
			}
			if (this.state === "escape" && "]PX^_".includes(char)) {
				this.pending = "";
				this.state = "string";
				index++;
				continue;
			}
			if (this.state === "escape" && char === "\\") {
				this.pending = "";
				this.state = "text";
				index++;
				continue;
			}
			if (this.state === "escape" && char === "[") {
				this.pending += char;
				this.state = "csi";
				index++;
				continue;
			}
			const intermediate = code >= 0x20 && code <= 0x2f;
			const parameter = code >= 0x30 && code <= 0x3f;
			const final = code >= (this.state === "csi" ? 0x40 : 0x30) && code <= 0x7e;
			if (intermediate || (this.state === "csi" && parameter)) {
				this.pending += char;
				if (this.state === "escape") { this.state = "escape-intermediate"; }
				index++;
				if (this.pending.length > 256) {
					output.push(this.pending);
					this.pending = "";
					this.state = "text";
				}
			} else if (final) {
				const stripped = stripVTControlCharacters(this.pending + char);
				if (stripped) { output.push(stripped); }
				this.pending = "";
				this.state = "text";
				index++;
			} else {
				// An invalid continuation is text; process it again outside the sequence.
				output.push(stripVTControlCharacters(this.pending));
				this.pending = "";
				this.state = "text";
			}
		}
		return output.join("");
	}

	end(): string {
		this.pending = "";
		this.state = "text";
		return "";
	}
}

/** Cleans a whole terminal output using the same rules as the streaming cleaner. */
export function cleanTerminalText(text: string): string {
	const cleaner = new TerminalTextCleaner();
	return cleaner.push(text) + cleaner.end();
}

/** Formats an epoch timestamp in the user's local time. */
export function formatLocalTime(ms: number): string {
	const date = new Date(ms);
	const pad = (value: number): string => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Formats elapsed time without implying sub-second precision on long commands. */
export function formatDuration(ms: number): string {
	const duration = Math.max(0, ms);
	if (duration < 10_000) { return `${(duration / 1_000).toFixed(1)} s`; }
	const seconds = Math.floor(duration / 1_000);
	if (seconds < 60) { return `${seconds} s`; }
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) { return `${minutes} min ${seconds % 60} s`; }
	return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
