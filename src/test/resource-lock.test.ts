import * as assert from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { commandLocks, compileCommandLockRules, lookupProcesses, parseElapsed, ResourceBusyError, ResourceLocks, type ProcessInfo, type ResourceHolder } from "../chat/resource-lock";

suite("Cross-window resource locks", function () {
	this.timeout(10_000);

	let dir: string;
	let source: vscode.CancellationTokenSource;
	let processes: ProcessInfo[] | undefined;
	let live: Set<number>;
	let lookups: number[][];
	let locks: ResourceLocks;

	const request = { command: "npm run build", chat: "Build chat" };
	const file = (name = "gpu"): string => path.join(dir, name + ".json");
	const makeLocks = (): ResourceLocks => new ResourceLocks({
		dir, project: () => "Project Red", now: () => Date.now(), pollMs: 5,
		exists: pid => live.has(pid),
		lookup: async pids => { lookups.push([...pids]); return processes; },
	});
	const readHolder = async (name = "gpu"): Promise<ResourceHolder> =>
		JSON.parse(await fs.readFile(file(name), "utf8")) as ResourceHolder;
	const writeHolder = async (holder: ResourceHolder): Promise<void> =>
		fs.writeFile(file(holder.resource), JSON.stringify(holder), "utf8");
	const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

	setup(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "resource-lock-test-"));
		source = new vscode.CancellationTokenSource();
		live = new Set([process.pid]);
		processes = [];
		lookups = [];
		locks = makeLocks();
	});

	teardown(async () => {
		source.dispose();
		await fs.rm(dir, { recursive: true, force: true });
	});

	test("writes the holder, names it when busy, and releases it for another window", async () => {
		const lease = await locks.acquire("gpu", request, 0, source.token);
		const holder = await readHolder();
		assert.strictEqual(holder.resource, "gpu");
		assert.strictEqual(holder.command, request.command);
		assert.strictEqual(holder.chat, request.chat);
		assert.strictEqual(holder.project, "Project Red");
		assert.strictEqual(holder.ownerPid, process.pid);
		assert.ok(holder.id);
		assert.ok(holder.startedAt <= Date.now());
		await lease.setShell(12345);
		assert.strictEqual((await readHolder()).shellPid, 12345);

		await assert.rejects(makeLocks().acquire("gpu", { command: "other", chat: "Other chat" }, 0, source.token), error => {
			assert.ok(error instanceof ResourceBusyError);
			assert.strictEqual(error.orphaned, false);
			assert.strictEqual(error.holder.id, holder.id);
			for (const text of [request.command, request.chat, "Project Red"]) { assert.ok(error.message.includes(text)); }
			return true;
		});
		await lease.release();
		await assert.rejects(fs.stat(file()), { code: "ENOENT" });
		const next = await makeLocks().acquire("gpu", request, 0, source.token);
		assert.notStrictEqual((await readHolder()).id, holder.id);
		await next.release();
		await assert.rejects(fs.stat(file()), { code: "ENOENT" });
	});

	test("a waiting window acquires after the holder releases", async () => {
		const first = await locks.acquire("gpu", request, 0, source.token);
		let acquired = false;
		const waiting = makeLocks().acquire("gpu", { command: "waiting", chat: "Next" }, 3_000, source.token)
			.then(lease => { acquired = true; return lease; });
		await pause(50);
		assert.strictEqual(acquired, false);
		await first.release();
		const second = await waiting;
		assert.strictEqual((await readHolder()).command, "waiting");
		await second.release();
	});

	test("cancellation during a wait leaves the original holder untouched", async () => {
		const first = await locks.acquire("gpu", request, 0, source.token);
		const original = await readHolder();
		const waiter = new vscode.CancellationTokenSource();
		try {
			const cancelled = assert.rejects(makeLocks().acquire("gpu", { command: "cancelled", chat: "Next" }, 3_000, waiter.token), vscode.CancellationError);
			await pause(50);
			waiter.cancel();
			await cancelled;
			assert.deepStrictEqual(await readHolder(), original);
			assert.deepStrictEqual((await fs.readdir(dir)).sort(), ["gpu.json"]);
		} finally {
			waiter.dispose();
			await first.release();
		}
	});

	test("two waiters cannot hold the same resource together", async () => {
		const first = await locks.acquire("gpu", request, 0, source.token);
		const acquired: string[] = [];
		const enter = (name: string) => makeLocks().acquire("gpu", { command: name, chat: name }, 4_000, source.token).then(lease => {
			acquired.push(name);
			return { name, lease };
		});
		const a = enter("a");
		const b = enter("b");
		await pause(50);
		assert.deepStrictEqual(acquired, []);
		await first.release();
		const winner = await Promise.race([a, b]);
		await pause(100);
		assert.deepStrictEqual(acquired, [winner.name], "the other waiter must remain blocked");
		assert.strictEqual((await readHolder()).command, winner.name);
		await winner.lease.release();
		const loser = await (winner.name === "a" ? b : a);
		assert.notStrictEqual(loser.name, winner.name);
		assert.deepStrictEqual(acquired, [winner.name, loser.name]);
		await loser.lease.release();
	});

	function crashedHolder(): ResourceHolder {
		return {
			id: "old-window", resource: "gpu", ownerPid: process.pid + 1_000_000,
			shellPid: process.pid + 1_000_001, command: "old benchmark", project: "Old project",
			chat: "Old chat", startedAt: Date.now() - 60_000,
		};
	}

	test("takes over a crashed holder when neither process exists", async () => {
		await writeHolder(crashedHolder());
		const lease = await locks.acquire("gpu", request, 0, source.token);
		assert.strictEqual((await readHolder()).command, request.command);
		assert.strictEqual(lookups.length, 0);
		await lease.release();
	});

	test("keeps an orphaned holder while its shell has a live command", async () => {
		const old = crashedHolder();
		live.add(old.shellPid!);
		processes = [
			{ pid: old.shellPid!, parent: 1, startedAt: old.startedAt - 1_000, name: "pwsh.exe" },
			{ pid: old.shellPid! + 1, parent: old.shellPid!, startedAt: old.startedAt, name: "node.exe" },
		];
		await writeHolder(old);
		await assert.rejects(locks.acquire("gpu", request, 0, source.token), error => {
			assert.ok(error instanceof ResourceBusyError);
			assert.strictEqual(error.orphaned, true);
			assert.strictEqual(error.holder.id, old.id);
			return true;
		});
		assert.deepStrictEqual(await readHolder(), old);
		assert.deepStrictEqual(lookups, [[old.ownerPid, old.shellPid]]);
	});

	test("takes over when the orphaned shell has only a console host child", async () => {
		const old = crashedHolder();
		live.add(old.shellPid!);
		processes = [
			{ pid: old.shellPid!, parent: 1, startedAt: old.startedAt - 1_000, name: "pwsh.exe" },
			{ pid: old.shellPid! + 1, parent: old.shellPid!, startedAt: old.startedAt, name: "conhost.exe" },
		];
		await writeHolder(old);
		const lease = await locks.acquire("gpu", request, 0, source.token);
		assert.strictEqual((await readHolder()).command, request.command);
		await lease.release();
	});

	test("takes over a reused owner pid when the new process started after the holder", async () => {
		const old = { ...crashedHolder(), shellPid: undefined };
		live.add(old.ownerPid);
		processes = [{ pid: old.ownerPid, parent: 1, startedAt: old.startedAt + 10_000, name: "Code.exe" }];
		await writeHolder(old);
		const lease = await locks.acquire("gpu", request, 0, source.token);
		assert.strictEqual((await readHolder()).command, request.command);
		await lease.release();
	});

	test("keeps a holder when process lookup is unavailable", async () => {
		const old = crashedHolder();
		live.add(old.ownerPid);
		processes = undefined;
		await writeHolder(old);
		await assert.rejects(locks.acquire("gpu", request, 0, source.token), error => {
			assert.ok(error instanceof ResourceBusyError);
			assert.strictEqual(error.orphaned, false);
			assert.strictEqual(error.holder.id, old.id);
			return true;
		});
		assert.deepStrictEqual(await readHolder(), old);
		assert.strictEqual(lookups.length, 1);
	});

	test("a file that stayed after this window released its lock does not block it", async () => {
		const lease = await locks.acquire("gpu", request, 0, source.token);
		const holder = await readHolder();
		await assert.rejects(makeLocks().acquire("gpu", request, 0, source.token), ResourceBusyError);
		await lease.release();
		await writeHolder(holder);
		const next = await makeLocks().acquire("gpu", request, 0, source.token);
		await next.release();
	});

	test("a window that was held up does not write over the one that took its place", async () => {
		const old = crashedHolder();
		live.add(old.ownerPid);
		const newer: ResourceHolder = { ...old, id: "newer", command: "newer benchmark" };
		const slow = new ResourceLocks({
			dir, project: () => "Slow", exists: pid => live.has(pid), pollMs: 5,
			lookup: async () => {
				// Meanwhile another window found the guard stale, took it and the lock.
				await fs.writeFile(path.join(dir, "gpu.lock"), JSON.stringify({ id: "other-guard", pid: 1, at: Date.now() }), "utf8");
				await writeHolder(newer);
				return [];
			},
		});
		await writeHolder(old);
		await assert.rejects(slow.acquire("gpu", request, 0, source.token), /held up/);
		assert.deepStrictEqual(await readHolder(), newer);
		assert.deepStrictEqual((await fs.readdir(dir)).filter(name => name.endsWith(".tmp")), []);
	});

	test("a broken holder file does not prevent acquisition", async () => {
		await fs.writeFile(file(), "{broken", "utf8");
		const lease = await locks.acquire("gpu", request, 0, source.token);
		assert.strictEqual((await readHolder()).command, request.command);
		await lease.release();
	});

	test("an old lease cannot update or delete a replacement holder", async () => {
		const lease = await locks.acquire("gpu", request, 0, source.token);
		const replacement = { ...await readHolder(), id: "new-window", command: "new work" };
		await writeHolder(replacement);
		await lease.setShell(12345);
		assert.deepStrictEqual(await readHolder(), replacement);
		await lease.release();
		assert.deepStrictEqual(await readHolder(), replacement);
	});

	test("different names are independent and invalid names create no files", async () => {
		const gpu = await locks.acquire("gpu", request, 0, source.token);
		const other = await makeLocks().acquire("disk", request, 0, source.token);
		assert.strictEqual((await readHolder("gpu")).resource, "gpu");
		assert.strictEqual((await readHolder("disk")).resource, "disk");
		for (const name of ["../x", "GPU 1"]) {
			await assert.rejects(locks.acquire(name, request, 0, source.token), /not a lock name/);
		}
		assert.deepStrictEqual((await fs.readdir(dir)).sort(), ["disk.json", "gpu.json"]);
		await Promise.all([gpu.release(), other.release()]);
		assert.deepStrictEqual(await fs.readdir(dir), []);
	});

	test("compiles valid rules, reports invalid entries, and chooses sorted distinct names", () => {
		const invalid: Array<[string, string]> = [];
		const rules = compileCommandLockRules({
			gpu: ["model", "build", "["], disk: "build", "GPU 1": "build", unused: [null, "", 42],
		}, (pattern, error) => invalid.push([pattern, error]));
		assert.deepStrictEqual(rules.map(rule => rule.resource), ["gpu", "gpu", "disk"]);
		assert.ok(invalid.some(([pattern, error]) => pattern === "[" && error.length > 0));
		assert.ok(invalid.some(([pattern, error]) => pattern === "GPU 1" && error === "not a lock name"));
		assert.deepStrictEqual(commandLocks("BUILD model", "gpu", rules), ["disk", "gpu"]);
		assert.deepStrictEqual(commandLocks("no match", "zeta", rules), ["zeta"]);
		for (const value of [null, undefined, [], 42, "gpu"]) {
			assert.deepStrictEqual(compileCommandLockRules(value), []);
		}
	});

	test("parses ps elapsed times", () => {
		assert.strictEqual(parseElapsed("01:02"), 62_000);
		assert.strictEqual(parseElapsed("03:04:05"), 11_045_000);
		assert.strictEqual(parseElapsed("2-03:04:05"), 183_845_000);
		assert.strictEqual(parseElapsed("garbage"), undefined);
	});

	test("looks up this process and its real child", async () => {
		const child = spawn("node", ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
		try {
			await once(child, "spawn");
			const found = await lookupProcesses([process.pid]);
			assert.ok(found, "process lookup is unavailable");
			const self = found.find(info => info.pid === process.pid);
			assert.ok(self, "current process is missing");
			const now = Date.now();
			assert.ok(self.startedAt <= now, "current process starts in the past");
			assert.ok(self.startedAt >= now - process.uptime() * 1_000 - 60_000, "current process start is not older than its uptime");
			const descendant = found.find(info => info.pid === child.pid);
			assert.ok(descendant, "child process is missing");
			assert.strictEqual(descendant.parent, process.pid);
		} finally {
			child.kill();
			if (child.exitCode === null && child.signalCode === null) {
				await Promise.race([once(child, "exit"), pause(2_000)]);
			}
		}
	});
});
