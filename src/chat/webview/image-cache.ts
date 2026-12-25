import { imageSourceKey, type ChatImageAnswer, type ChatImageSource } from "../shared/protocol";
import { postMessage } from "./api";

export interface ImageEntry {
	state: "loading" | "ready" | "failed";
	/** A data: URL once ready. */
	url?: string;
	reason?: string;
	/** The host can open the original in VS Code; a viewer on another device cannot. */
	openable?: boolean;
}

/** A window that never answers (closed, or an older SubHarness behind Remote) must not spin forever. */
const LOAD_TIMEOUT_MS = 30_000;
/** Characters of data URLs kept for images no message on screen uses. */
const MAX_IDLE_CHARS = 60_000_000;

/** Images of the shown chat. The virtual list unmounts messages all the time, so their images live here. */
export class ImageCache {
	private readonly entries = new Map<string, ImageEntry>();
	private readonly listeners = new Map<string, Set<() => void>>();
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

	get(key: string): ImageEntry | undefined {
		return this.entries.get(key);
	}

	/** Loads the image unless it is here or on its way, and reports changes until the returned function runs. */
	use(source: ChatImageSource, listener: () => void): () => void {
		const key = imageSourceKey(source);
		const listeners = this.listeners.get(key) ?? new Set();
		listeners.add(listener);
		this.listeners.set(key, listeners);
		if (!this.entries.has(key)) {
			this.load(source);
		}
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) {
				this.listeners.delete(key);
				this.evict();
			}
		};
	}

	load(source: ChatImageSource): void {
		const key = imageSourceKey(source);
		if (this.entries.get(key)?.state === "loading") {
			return;
		}
		this.set(key, { state: "loading" });
		this.timers.set(key, setTimeout(() => this.settle(key, { state: "failed", reason: "The image did not load." }), LOAD_TIMEOUT_MS));
		postMessage({ type: "loadImage", source });
	}

	receive(source: ChatImageSource, answer: ChatImageAnswer, openable: boolean): void {
		const key = imageSourceKey(source);
		// Another chat is open by now.
		if (!this.entries.has(key)) {
			return;
		}
		this.settle(key, answer.image
			? { state: "ready", url: `data:${answer.image.mimeType};base64,${answer.image.data}`, openable }
			: { state: "failed", reason: answer.reason ?? "The image did not load.", openable });
		this.evict();
	}

	/** The browser could not decode what the host sent. */
	broken(key: string): void {
		this.settle(key, { state: "failed", reason: "The image is damaged.", openable: this.entries.get(key)?.openable });
	}

	/**
	 * Another chat: paths and call ids of the old one mean nothing there. An attachment's uri is the same everywhere,
	 * and a composer that keeps its chip would not ask for it again.
	 */
	clear(): void {
		for (const key of this.entries.keys()) {
			if (!key.startsWith("attachment:")) {
				clearTimeout(this.timers.get(key));
				this.timers.delete(key);
				this.entries.delete(key);
			}
		}
	}

	private settle(key: string, entry: ImageEntry): void {
		clearTimeout(this.timers.get(key));
		this.timers.delete(key);
		this.set(key, entry);
	}

	private set(key: string, entry: ImageEntry): void {
		// Re-inserted, so the oldest entries come first.
		this.entries.delete(key);
		this.entries.set(key, entry);
		for (const listener of [...this.listeners.get(key) ?? []]) {
			listener();
		}
	}

	private evict(): void {
		const idle = [...this.entries].filter(([key, entry]) => entry.url !== undefined && !this.listeners.has(key));
		let chars = idle.reduce((total, [, entry]) => total + (entry.url?.length ?? 0), 0);
		for (const [key, entry] of idle) {
			if (chars <= MAX_IDLE_CHARS) {
				return;
			}
			chars -= entry.url?.length ?? 0;
			this.entries.delete(key);
		}
	}
}

export const images = new ImageCache();
