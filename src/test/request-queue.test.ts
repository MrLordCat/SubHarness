import * as assert from "assert";
import * as vscode from "vscode";
import { SerialRequestQueue, type SerialRequestQueueEvent } from "../transport/request-queue";

const cancellationError = (): Error => new vscode.CancellationError();

suite("serial request queue", () => {
	test("grants request slots in FIFO order", async () => {
		const events: SerialRequestQueueEvent[] = [];
		const queue = new SerialRequestQueue(event => events.push(event));
		const token = new vscode.CancellationTokenSource().token;
		const first = await queue.acquire("first", 0, token, cancellationError);
		const order: string[] = [];
		const secondPromise = queue.acquire("second", 0, token, cancellationError).then(lease => {
			order.push("second");
			return lease;
		});
		const thirdPromise = queue.acquire("third", 0, token, cancellationError).then(lease => {
			order.push("third");
			return lease;
		});

		first.release();
		const second = await secondPromise;
		assert.deepStrictEqual(order, ["second"]);
		second.release();
		const third = await thirdPromise;
		assert.deepStrictEqual(order, ["second", "third"]);
		third.release();

		assert.deepStrictEqual(
			events.filter(event => event.type === "acquired").map(event => event.requestId),
			["first", "second", "third"]
		);
	});

	test("removes a cancelled waiter without blocking the next request", async () => {
		const queue = new SerialRequestQueue();
		const activeToken = new vscode.CancellationTokenSource().token;
		const cancelledSource = new vscode.CancellationTokenSource();
		const first = await queue.acquire("first", 0, activeToken, cancellationError);
		const cancelled = queue.acquire("cancelled", 0, cancelledSource.token, cancellationError);
		const thirdPromise = queue.acquire("third", 0, activeToken, cancellationError);

		cancelledSource.cancel();
		await assert.rejects(cancelled, error => error instanceof vscode.CancellationError);
		first.release();
		const third = await thirdPromise;
		third.release();
	});

	test("times out a waiter and keeps the queue usable", async () => {
		const queue = new SerialRequestQueue();
		const token = new vscode.CancellationTokenSource().token;
		const first = await queue.acquire("first", 0, token, cancellationError);
		const timedOut = queue.acquire("timed-out", 5, token, cancellationError);

		await assert.rejects(timedOut, /Timed out waiting 5ms/);
		first.release();
		const next = await queue.acquire("next", 0, token, cancellationError);
		next.release();
	});

	test("release is idempotent", async () => {
		const events: SerialRequestQueueEvent[] = [];
		const queue = new SerialRequestQueue(event => events.push(event));
		const token = new vscode.CancellationTokenSource().token;
		const lease = await queue.acquire("only", 0, token, cancellationError);

		lease.release();
		lease.release();

		assert.strictEqual(events.filter(event => event.type === "released").length, 1);
	});

	test("runs up to maxActive requests at once and queues the rest in FIFO order", async () => {
		const events: SerialRequestQueueEvent[] = [];
		const queue = new SerialRequestQueue(event => events.push(event), { maxActive: 2 });
		const token = new vscode.CancellationTokenSource().token;
		const first = await queue.acquire("first", 0, token, cancellationError);
		const second = await queue.acquire("second", 0, token, cancellationError);
		const acquiredOrder: string[] = [];
		const thirdPromise = queue.acquire("third", 0, token, cancellationError).then(lease => {
			acquiredOrder.push("third");
			return lease;
		});
		const fourthPromise = queue.acquire("fourth", 0, token, cancellationError).then(lease => {
			acquiredOrder.push("fourth");
			return lease;
		});

		await Promise.resolve();
		assert.deepStrictEqual(acquiredOrder, []);
		const waits = events.filter(
			(event): event is Extract<SerialRequestQueueEvent, { type: "wait" }> => event.type === "wait"
		);
		assert.deepStrictEqual(
			waits.map(event => ({
				requestId: event.requestId,
				activeRequests: event.activeRequests,
				queueLength: event.queueLength,
			})),
			[
				{ requestId: "third", activeRequests: 2, queueLength: 1 },
				{ requestId: "fourth", activeRequests: 2, queueLength: 2 },
			]
		);

		first.release();
		const third = await thirdPromise;
		assert.deepStrictEqual(acquiredOrder, ["third"]);

		second.release();
		const fourth = await fourthPromise;
		assert.deepStrictEqual(acquiredOrder, ["third", "fourth"]);
		third.release();
		fourth.release();
	});

	test("reports active requests in the wait event", async () => {
		const events: SerialRequestQueueEvent[] = [];
		const queue = new SerialRequestQueue(event => events.push(event));
		const token = new vscode.CancellationTokenSource().token;
		const first = await queue.acquire("first", 0, token, cancellationError);
		const secondPromise = queue.acquire("second", 0, token, cancellationError);

		const wait = events.find(event => event.type === "wait");
		assert.ok(wait && wait.type === "wait");
		assert.strictEqual(wait.activeRequests, 1);
		assert.strictEqual(wait.queueLength, 1);

		first.release();
		const second = await secondPromise;
		second.release();
	});

	test("double release does not free two slots", async () => {
		const queue = new SerialRequestQueue(undefined, { maxActive: 2 });
		const token = new vscode.CancellationTokenSource().token;
		const first = await queue.acquire("first", 0, token, cancellationError);
		const second = await queue.acquire("second", 0, token, cancellationError);
		const thirdPromise = queue.acquire("third", 0, token, cancellationError);

		first.release();
		first.release();
		const third = await thirdPromise;

		let fourthAcquired = false;
		const fourthPromise = queue.acquire("fourth", 0, token, cancellationError).then(lease => {
			fourthAcquired = true;
			return lease;
		});
		await Promise.resolve();
		assert.strictEqual(fourthAcquired, false);

		third.release();
		const fourth = await fourthPromise;
		assert.strictEqual(fourthAcquired, true);
		second.release();
		fourth.release();
	});

	test("cancels and times out waiters when maxActive is above one", async () => {
		const queue = new SerialRequestQueue(undefined, { maxActive: 2 });
		const token = new vscode.CancellationTokenSource().token;
		const first = await queue.acquire("first", 0, token, cancellationError);
		const second = await queue.acquire("second", 0, token, cancellationError);
		const cancelledSource = new vscode.CancellationTokenSource();
		const cancelled = queue.acquire("cancelled", 0, cancelledSource.token, cancellationError);
		const timedOut = queue.acquire("timed-out", 5, token, cancellationError);

		cancelledSource.cancel();
		await assert.rejects(cancelled, error => error instanceof vscode.CancellationError);
		await assert.rejects(timedOut, /Timed out waiting 5ms/);

		first.release();
		const next = await queue.acquire("next", 0, token, cancellationError);
		next.release();
		second.release();
	});

	test("names the lane in events and in the timeout message", async () => {
		const events: SerialRequestQueueEvent[] = [];
		const queue = new SerialRequestQueue(event => events.push(event), { lane: "deepseek" });
		const token = new vscode.CancellationTokenSource().token;
		const first = await queue.acquire("first", 0, token, cancellationError);
		const timedOut = queue.acquire("timed-out", 5, token, cancellationError);

		await assert.rejects(timedOut, /Timed out waiting 5ms for a request slot of deepseek/);
		first.release();

		assert.deepStrictEqual(
			events.map(event => ({ type: event.type, lane: event.lane })),
			[
				{ type: "acquired", lane: "deepseek" },
				{ type: "wait", lane: "deepseek" },
				{ type: "released", lane: "deepseek" },
			]
		);
	});

	test("omits the lane and names the local server without the lane option", async () => {
		const events: SerialRequestQueueEvent[] = [];
		const queue = new SerialRequestQueue(event => events.push(event));
		const token = new vscode.CancellationTokenSource().token;
		const first = await queue.acquire("first", 0, token, cancellationError);
		const timedOut = queue.acquire("timed-out", 5, token, cancellationError);

		await assert.rejects(
			timedOut,
			/Timed out waiting 5ms for a request slot of the local server/
		);
		first.release();

		assert.ok(events.every(event => !("lane" in event)));
	});
});
