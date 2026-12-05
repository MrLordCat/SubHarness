import * as assert from "node:assert";
import { RemotePreviewCache, type RemotePreviewClock } from "../chat/remote-preview-cache";

class FakeClock implements RemotePreviewClock {
	time = 0;
	private nextId = 0;
	private readonly jobs = new Map<number, { at: number; callback(): void }>();

	now(): number { return this.time; }

	schedule(callback: () => void, delayMs: number): { dispose(): void } {
		const id = this.nextId++;
		this.jobs.set(id, { at: this.time + delayMs, callback });
		return { dispose: () => { this.jobs.delete(id); } };
	}

	advance(ms: number): void {
		const end = this.time + ms;
		while (true) {
			const next = [...this.jobs.entries()].sort((a, b) => a[1].at - b[1].at)[0];
			if (!next || next[1].at > end) {
				break;
			}
			this.time = next[1].at;
			this.jobs.delete(next[0]);
			next[1].callback();
		}
		this.time = end;
	}
}

const user = { role: "user", text: "Question" } as const;
const answer = { role: "assistant", text: "Answer" } as const;
const later = { role: "user", text: "Next question" } as const;

suite("Remote preview cache", () => {
	test("coalesces rapid changes and publishes the latest at the two second boundary", async () => {
		const time = new FakeClock();
		let changes = 0;
		const cache = new RemotePreviewCache(() => { changes++; }, time);
		assert.deepStrictEqual(await cache.read("a", async () => user), user);
		time.advance(100);
		cache.update("a", answer);
		time.advance(500);
		cache.update("a", later);
		assert.deepStrictEqual(await cache.read("a", async () => undefined), user);
		time.advance(1_399);
		assert.strictEqual(changes, 0);
		time.advance(1);
		assert.strictEqual(changes, 1);
		assert.deepStrictEqual(await cache.read("a", async () => undefined), later);
		time.advance(2_000);
		cache.update("a", answer);
		assert.strictEqual(changes, 2);
		assert.deepStrictEqual(await cache.read("a", async () => undefined), answer);
		cache.dispose();
	});

	test("coalesces independently per chat and cancels a reverted pending update", async () => {
		const time = new FakeClock();
		let changes = 0;
		const cache = new RemotePreviewCache(() => { changes++; }, time);
		await cache.read("a", async () => user);
		await cache.read("b", async () => user);
		cache.update("a", answer);
		cache.update("b", answer);
		cache.update("a", user);
		time.advance(2_000);
		assert.strictEqual(changes, 1);
		assert.deepStrictEqual(await cache.read("a", async () => undefined), user);
		assert.deepStrictEqual(await cache.read("b", async () => undefined), answer);
		cache.dispose();
	});

	test("a send while loading wins, and removal or disposal cancels pending work", async () => {
		const time = new FakeClock();
		let changes = 0;
		const cache = new RemotePreviewCache(() => { changes++; }, time);
		let resolve!: (value: typeof user) => void;
		const loading = cache.read("a", () => new Promise<typeof user>(done => { resolve = done; }));
		await Promise.resolve();
		cache.update("a", answer);
		resolve(user);
		assert.deepStrictEqual(await loading, answer);
		cache.update("a", user);
		cache.remove("a");
		time.advance(2_000);
		assert.strictEqual(changes, 1);
		assert.deepStrictEqual(await cache.read("a", async () => later), later);
		cache.update("a", undefined);
		cache.dispose();
		time.advance(2_000);
		assert.strictEqual(changes, 1);
	});

	test("an old load cannot recreate a removed entry", async () => {
		const cache = new RemotePreviewCache(() => undefined, new FakeClock());
		let resolve!: (value: typeof user) => void;
		const loading = cache.read("a", () => new Promise<typeof user>(done => { resolve = done; }));
		await Promise.resolve();
		cache.remove("a");
		resolve(user);
		assert.strictEqual(await loading, undefined);
		assert.deepStrictEqual(await cache.read("a", async () => answer), answer);
		cache.dispose();
	});
});
