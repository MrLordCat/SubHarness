import * as assert from "node:assert";
import { parseChatChannelEvent, parseChatChannelRequest } from "../remote/chat-protocol";
import { diagnosticCodes, formatDiagnostics, parseDiagnosticEvents, RemoteEventTail } from "../remote/diagnostics";

suite("remote diagnostics", () => {
	test("keeps names and codes, never messages, sentences or paths", () => {
		assert.deepStrictEqual(diagnosticCodes({
			reason: "too_many_viewers", code: 4426, ok: false, type: "saveDraft",
			message: "short", errorText: "ECONNRESET", title: "Chat", hint: "The connection to the other window closed.",
			folder: "C:\\Users\\me", nested: { a: 1 }, "bad key": 1,
		}), { reason: "too_many_viewers", code: 4426, ok: false, type: "saveDraft" });
		assert.strictEqual(diagnosticCodes({ message: "x" }), undefined);
		assert.strictEqual(diagnosticCodes("text"), undefined);
	});

	test("records only remote events, counts repeats and keeps the newest", () => {
		let now = 1_000;
		const tail = new RemoteEventTail(() => now, 3);
		tail.record("chat.turn.started", {});
		tail.record("remote.a", { n: 1 });
		now = 2_000;
		tail.record("remote.a", { n: 1, message: "differs only in withheld text" });
		tail.record("remote.b");
		tail.record("remote.c");
		tail.record("remote.d");
		assert.deepStrictEqual(tail.tail(10).map(entry => entry.event), ["remote.b", "remote.c", "remote.d"]);
		assert.deepStrictEqual(new RemoteEventTail(() => 5).tail(0), []);

		const repeats = new RemoteEventTail(() => now);
		repeats.record("remote.a", { n: 1 });
		now = 3_000;
		repeats.record("remote.a", { n: 1 });
		repeats.record("remote.a", { n: 2 });
		assert.deepStrictEqual(repeats.tail(5), [
			{ at: 2_000, event: "remote.a", data: { n: 1 }, count: 2, last: 3_000 },
			{ at: 3_000, event: "remote.a", data: { n: 2 } },
		]);
	});

	test("the wire form is checked and filtered again", () => {
		assert.deepStrictEqual(parseDiagnosticEvents([{ at: 1, event: "remote.x", data: { reason: "peer", message: "leak" }, count: 3, last: 2 }]),
			[{ at: 1, event: "remote.x", data: { reason: "peer" }, count: 3, last: 2 }]);
		assert.strictEqual(parseDiagnosticEvents([{ at: 1, event: "chat.x" }]), undefined);
		assert.strictEqual(parseDiagnosticEvents([{ at: -1, event: "remote.x" }]), undefined);
		assert.strictEqual(parseDiagnosticEvents(Array.from({ length: 201 }, () => ({ at: 1, event: "remote.x" }))), undefined);
		assert.deepStrictEqual(parseChatChannelRequest({ t: "diagnostics", limit: 9999 }), { t: "diagnostics", limit: 50 });
		assert.deepStrictEqual(parseChatChannelRequest({ t: "diagnostics", limit: 20 }), { t: "diagnostics", limit: 20 });
		assert.deepStrictEqual(parseChatChannelEvent({ t: "diagnostics", now: 5, events: [] }), { t: "diagnostics", now: 5, events: [] });
		assert.strictEqual(parseChatChannelEvent({ t: "diagnostics", events: [] }), undefined);
	});

	test("formats a day change and a clock offset", () => {
		const day = Date.UTC(2026, 11, 3, 23, 59, 58);
		const text = formatDiagnostics("\"w\"", {
			now: day + 60_000,
			events: [{ at: day, event: "remote.a" }, { at: day + 4_000, event: "remote.b", data: { code: 4426 }, count: 2, last: day + 5_000 }],
		}, day + 30_000);
		assert.strictEqual(text, [
			"Remote events of \"w\", last 2, oldest first (UTC on that window's clock, which is 30 s ahead of this one; names and codes only):",
			"2026-12-03 23:59:58 remote.a",
			"2026-12-04 00:00:02-00:00:03 remote.b code=4426 (x2)",
		].join("\n"));
		assert.strictEqual(formatDiagnostics("\"w\"", { now: 0, events: [] }, 0), "Remote events of \"w\": none since that window started.");
	});
});
