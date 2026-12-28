import * as assert from "node:assert";
import { awakeTimeout } from "../awake-timeout";
import { KeepAwake, keepAwakeCommand, type KeepAwakeProcess } from "../keep-awake";

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

class FakeProcess implements KeepAwakeProcess {
	stopped = false;
	fail: (reason: string) => void = () => undefined;
	stop(): void { this.stopped = true; }
	onExit(listener: (reason: string) => void): void { this.fail = listener; }
}

suite("keep awake", () => {
	function harness(enabled = true) {
		const processes: FakeProcess[] = [];
		const events: string[] = [];
		const clock = { now: 1_000_000 };
		const keeper = new KeepAwake({
			enabled: () => enabled,
			log: event => events.push(event),
			start: () => { const process = new FakeProcess(); processes.push(process); return process; },
			startAfterMs: 20,
			releaseAfterMs: 20,
			now: () => clock.now,
		});
		return { keeper, processes, events, clock };
	}

	test("holds the request only for longer work and over a short break between turns", async () => {
		const { keeper, processes, events } = harness();
		keeper.setBusy(true);
		keeper.setBusy(false);
		await pause(40);
		assert.strictEqual(processes.length, 0, "a short turn starts nothing");
		keeper.setBusy(true);
		await pause(40);
		assert.strictEqual(processes.length, 1);
		keeper.setBusy(false);
		keeper.setBusy(true);
		await pause(40);
		assert.deepStrictEqual([processes.length, processes[0].stopped], [1, false]);
		keeper.setBusy(false);
		await pause(40);
		assert.strictEqual(processes[0].stopped, true);
		assert.deepStrictEqual(events, ["keep_awake.started", "keep_awake.stopped"]);
		keeper.dispose();
	});

	test("does nothing when turned off, and waits after a system that refuses", async () => {
		const off = harness(false);
		off.keeper.setBusy(true);
		await pause(40);
		assert.strictEqual(off.processes.length, 0);
		off.keeper.dispose();

		const { keeper, processes, clock } = harness();
		const work = async (): Promise<void> => { keeper.setBusy(true); await pause(40); keeper.setBusy(false); };
		await work();
		processes[0].fail("exit code 3");
		await work();
		assert.strictEqual(processes.length, 1);
		clock.now += 31 * 60_000;
		await work();
		assert.strictEqual(processes.length, 2);
		keeper.dispose();
		assert.strictEqual(processes[1].stopped, true, "disposing lets the computer sleep again");
		clock.now += 31 * 60_000;
		await work();
		assert.strictEqual(processes.length, 2, "nothing starts after disposing");
	});

	test("knows a command for every desktop system", () => {
		assert.match(keepAwakeCommand("win32", { SystemRoot: "C:\\Windows" })!.file, /powershell\.exe$/);
		assert.match(keepAwakeCommand("win32")!.args.at(-1)!, /SetThreadExecutionState\(\[uint32\]2147483649\)/);
		assert.match(keepAwakeCommand("darwin")!.file, /caffeinate$/);
		assert.strictEqual(keepAwakeCommand("linux")!.file, "systemd-inhibit");
		assert.strictEqual(keepAwakeCommand("aix"), undefined);
	});

	test("a timeout does not count the time the computer slept", async () => {
		let now = 0;
		let fired = 0;
		const timeout = awakeTimeout(() => { fired += 1; }, 60, { stepMs: 10, now: () => now });
		await pause(5);
		now += 3_600_000;
		await pause(30);
		assert.strictEqual(fired, 0, "an hour of sleep counts as two steps");
		const work = setInterval(() => { now += 10; }, 10);
		await pause(200);
		clearInterval(work);
		assert.strictEqual(fired, 1);
		timeout.cancel();

		const cancelled = awakeTimeout(() => { fired += 1; }, 10);
		cancelled.cancel();
		await pause(30);
		assert.strictEqual(fired, 1);
	});
});
