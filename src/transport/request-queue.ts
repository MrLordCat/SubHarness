export interface DisposableLike {
	dispose(): void;
}

export interface CancellationTokenLike {
	readonly isCancellationRequested: boolean;
	onCancellationRequested(listener: () => void): DisposableLike;
}

export interface ChatRequestSlotLease {
	readonly waitMs: number;
	release(): void;
}

export interface SerialRequestQueueOptions {
	/** Concurrent slots granted before requests queue; defaults to 1. */
	maxActive?: number;
	/** Queue name carried by every event and named in the timeout error. */
	lane?: string;
}

export type SerialRequestQueueEvent =
	| {
		  type: "wait";
		  requestId: string;
		  activeRequests: number;
		  queueLength: number;
		  queueTimeoutMs: number;
		  lane?: string;
	  }
	| {
		  type: "acquired";
		  requestId: string;
		  waitMs: number;
		  queueLength: number;
		  lane?: string;
	  }
	| {
		  type: "released";
		  requestId: string;
		  queueLength: number;
		  lane?: string;
	  };

interface QueueWaiter {
	requestId: string;
	queuedAt: number;
	settled: boolean;
	timeoutHandle?: ReturnType<typeof setTimeout>;
	cancellationSubscription?: DisposableLike;
	resolve: (lease: ChatRequestSlotLease) => void;
	reject: (error: Error) => void;
}

export class SerialRequestQueue {
	private readonly maxActive: number;
	private readonly lane: string | undefined;
	private readonly activeRequestIds = new Set<string>();
	private readonly waiters: QueueWaiter[] = [];

	constructor(
		private readonly onEvent?: (event: SerialRequestQueueEvent) => void,
		options?: SerialRequestQueueOptions
	) {
		const maxActive = options?.maxActive ?? 1;
		this.maxActive = Number.isFinite(maxActive) ? Math.max(1, Math.floor(maxActive)) : 1;
		this.lane = options?.lane;
	}

	acquire(
		requestId: string,
		queueTimeoutMs: number,
		token: CancellationTokenLike,
		createCancellationError: () => Error
	): Promise<ChatRequestSlotLease> {
		if (token.isCancellationRequested) {
			return Promise.reject(createCancellationError());
		}

		if (this.activeRequestIds.size < this.maxActive) {
			return Promise.resolve(this.createLease(requestId, 0));
		}

		const queuedAt = Date.now();
		this.emit({
			type: "wait",
			requestId,
			activeRequests: this.activeRequestIds.size,
			queueLength: this.waiters.length + 1,
			queueTimeoutMs,
		});

		return new Promise<ChatRequestSlotLease>((resolve, reject) => {
			const waiter: QueueWaiter = {
				requestId,
				queuedAt,
				settled: false,
				resolve,
				reject,
			};

			const rejectWaiter = (error: Error): void => {
				if (waiter.settled) {
					return;
				}
				waiter.settled = true;
				this.removeWaiter(waiter);
				this.cleanupWaiter(waiter);
				waiter.reject(error);
			};

			this.waiters.push(waiter);
			waiter.cancellationSubscription = token.onCancellationRequested(() => {
				rejectWaiter(createCancellationError());
			});

			if (queueTimeoutMs > 0) {
				waiter.timeoutHandle = setTimeout(() => {
					rejectWaiter(
						new Error(
							`Timed out waiting ${queueTimeoutMs}ms for a request slot of ${this.lane ?? "the local server"}`
						)
					);
				}, queueTimeoutMs);
			}

			if (token.isCancellationRequested) {
				rejectWaiter(createCancellationError());
			}
		});
	}

	private createLease(requestId: string, waitMs: number): ChatRequestSlotLease {
		this.activeRequestIds.add(requestId);
		let released = false;

		this.emit({
			type: "acquired",
			requestId,
			waitMs,
			queueLength: this.waiters.length,
		});

		return {
			waitMs,
			release: () => {
				if (released) {
					return;
				}
				released = true;
				this.release(requestId);
			},
		};
	}

	private release(requestId: string): void {
		if (!this.activeRequestIds.delete(requestId)) {
			return;
		}

		this.emit({
			type: "released",
			requestId,
			queueLength: this.waiters.length,
		});
		this.drain();
	}

	private drain(): void {
		while (this.activeRequestIds.size < this.maxActive) {
			const waiter = this.waiters.shift();
			if (!waiter) {
				return;
			}
			if (waiter.settled) {
				continue;
			}

			waiter.settled = true;
			this.cleanupWaiter(waiter);
			const lease = this.createLease(waiter.requestId, Date.now() - waiter.queuedAt);
			waiter.resolve(lease);
		}
	}

	private emit(event: SerialRequestQueueEvent): void {
		if (!this.onEvent) {
			return;
		}
		const lane = this.lane;
		this.onEvent(lane === undefined ? event : { ...event, lane });
	}

	private removeWaiter(waiter: QueueWaiter): void {
		const index = this.waiters.indexOf(waiter);
		if (index !== -1) {
			this.waiters.splice(index, 1);
		}
	}

	private cleanupWaiter(waiter: QueueWaiter): void {
		if (waiter.timeoutHandle) {
			clearTimeout(waiter.timeoutHandle);
			waiter.timeoutHandle = undefined;
		}
		waiter.cancellationSubscription?.dispose();
		waiter.cancellationSubscription = undefined;
	}
}
