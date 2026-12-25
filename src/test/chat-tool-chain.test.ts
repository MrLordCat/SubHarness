import * as assert from "node:assert";
import type { ChatPart } from "../chat/shared/protocol";
import { CHAIN_TAIL, chainSummary, foldedItems, groupParts } from "../chat/webview/tool-chain";

const call = (callId: string, name = "read_file"): ChatPart => ({ kind: "toolCall", callId, name, input: {} });
const result = (callId: string): ChatPart => ({ kind: "toolResult", callId, text: "ok" });
const text = (value: string): ChatPart => ({ kind: "text", text: value });
const thinking: ChatPart = { kind: "thinking", text: "hm" };

suite("chat tool chains", () => {
	const shape = (parts: ChatPart[]): string[] => groupParts(parts).map(unit => unit.kind === "chain"
		? `${unit.index}:chain(${unit.items.map(item => item.index).join(",")})`
		: `${unit.index}:${unit.part.kind}`);

	test("calls of several rounds and the thinking between them are one chain; text ends it", () => {
		assert.deepStrictEqual(
			shape([thinking, call("a"), result("a"), thinking, call("b"), call("c"), result("b"), result("c"), text("Found it."), call("d"), result("d"), text("Done.")]),
			["0:chain(0,1,3,4,5)", "8:text", "9:chain(9)", "11:text"]);
		assert.deepStrictEqual(shape([call("a"), result("a"), text("\n"), call("b")]), ["0:chain(0,3)"], "blank text says nothing");
	});

	test("subagents, notices and a result without its call stay on their own", () => {
		assert.deepStrictEqual(
			shape([call("a"), result("a"), call("s", "subagent"), result("s"), call("b"), { kind: "notice", level: "info", text: "n" }, result("orphan")]),
			["0:chain(0)", "2:toolCall", "4:chain(4)", "5:notice", "6:toolResult"]);
	});

	test("a finished chain folds, a working one keeps its newest rows, an opened row stays", () => {
		const chain = { items: 10, tools: 8, active: false, open: false, pinned: undefined };
		assert.strictEqual(foldedItems(chain), 10);
		assert.strictEqual(foldedItems({ ...chain, open: true }), 0);
		assert.strictEqual(foldedItems({ ...chain, tools: 1 }), 0, "one call needs no header");
		assert.strictEqual(foldedItems({ ...chain, active: true }), 10 - CHAIN_TAIL);
		assert.strictEqual(foldedItems({ ...chain, active: true, items: 3 }), 0);
		assert.strictEqual(foldedItems({ ...chain, active: true, pinned: 2 }), 2);
		assert.strictEqual(foldedItems({ ...chain, pinned: 2 }), 2, "also after the chain ended");
	});

	test("the header sums up what was done", () => {
		assert.strictEqual(chainSummary(["read_file", "grep_search", "read_file", "create_file", "run_checks", "mcp_thing"]), "edited 1 · ran 1 · read 2 · searched 1 · other 1");
		assert.strictEqual(chainSummary(["mcp_thing", "mcp_other"]), undefined);
	});
});
