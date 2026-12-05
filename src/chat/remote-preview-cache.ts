import type { RemoteChatSummary } from "../remote/protocol";

type Preview = NonNullable<RemoteChatSummary["preview"]>;

export interface RemotePreviewClock {
	now(): number;
	schedule(callback: () => void, delayMs: number): { dispose(): void };
}

const clock: RemotePreviewClock = {
	now: () => Date.now(),
	schedule: (callback, delayMs) => {
		const timer = setTimeout(callback, delayMs);
		return { dispose: () => clearTimeout(timer) };
	},
};

const INTERVAL_MS = 2_000;

interface Entry {
	value: Preview | undefined;
	initialized: boolean;
	lastChange: number;
	loading?: Promise<void>;
	timer?: { dispose(): void };
	pending?: { value: Preview | undefined };
}

function equal(left: Preview | undefined, right: Preview | undefined): boolean {
	return left?.role === right?.role && left?.text === right?.text;
}

/** Caches shared chat previews; sends the latest finished message at most once per two seconds. */
export class RemotePreviewCache {
	private readonly entries = new Map<string, Entry>();

	constructor(private readonly changed: () => void, private readonly time: RemotePreviewClock = clock) {}

	/** Load an unopened chat once. A send or a removal during the load wins over the older result. */
	async read(id: string, load: () => Promise<Preview | undefined>): Promise<Preview | undefined> {
		let entry = this.entries.get(id);
		if (!entry) {
			entry = { value: undefined, initialized: false, lastChange: 0 };
			this.entries.set(id, entry);
			const current = entry;
			current.loading = Promise.resolve().then(load).then(value => {
				if (this.entries.get(id) === current && !current.initialized) {
					current.value = value;
					current.initialized = true;
					current.lastChange = this.time.now();
				}
			}, () => {
				if (this.entries.get(id) === current && !current.initialized) {
					this.entries.delete(id);
				}
			});
		}
		await entry.loading;
		return this.entries.get(id) === entry ? entry.value : undefined;
	}

	/** Call only when a user message is sent or an assistant turn ends, never for streaming deltas. */
	update(id: string, value: Preview | undefined): void {
		let entry = this.entries.get(id);
		if (!entry) {
			entry = { value, initialized: true, lastChange: this.time.now() };
			this.entries.set(id, entry);
			if (value) {
				this.changed();
			}
			return;
		}
		if (!entry.initialized) {
			entry.initialized = true;
			entry.value = value;
			entry.lastChange = this.time.now();
			this.changed();
			return;
		}
		if (equal(entry.value, value)) {
			entry.timer?.dispose();
			entry.timer = undefined;
			entry.pending = undefined;
			return;
		}
		const delay = Math.max(0, INTERVAL_MS - (this.time.now() - entry.lastChange));
		if (delay === 0) {
			entry.timer?.dispose();
			entry.timer = undefined;
			entry.pending = undefined;
			entry.value = value;
			entry.lastChange = this.time.now();
			this.changed();
			return;
		}
		entry.pending = { value };
		entry.timer ??= this.time.schedule(() => {
			entry!.timer = undefined;
			const pending = entry!.pending;
			entry!.pending = undefined;
			if (this.entries.get(id) === entry && pending && !equal(entry!.value, pending.value)) {
				entry!.value = pending.value;
				entry!.lastChange = this.time.now();
				this.changed();
			}
		}, delay);
	}

	remove(id: string): void {
		this.entries.get(id)?.timer?.dispose();
		this.entries.delete(id);
	}

	dispose(): void {
		for (const entry of this.entries.values()) {
			entry.timer?.dispose();
		}
		this.entries.clear();
	}
}
