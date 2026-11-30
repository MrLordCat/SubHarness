import * as assert from "assert";
import type { Token, Tokens } from "marked" with { "resolution-mode": "import" };
import { tableToHtml, tableToTsv, tokensToHtml, tokensToPlain } from "../chat/shared/markdown-copy";

// marked is an ES module; the tests are CommonJS, so it loads with a dynamic import.
async function lex(text: string): Promise<Token[]> {
	const { lexer } = await import("marked");
	return lexer(text);
}

suite("Markdown copy formats", () => {
	const answer = [
		"## Result",
		"",
		"Run **`npm test`** and see [the docs](https://example.com/docs).",
		"",
		"- [x] done",
		"- two",
		"  - nested",
		"",
		"1. first",
		"2. second",
		"",
		"```ts",
		"const a = 1 < 2;",
		"```",
		"",
		"<script>alert(1)</script>",
	].join("\n");

	test("HTML keeps the formatting and turns raw HTML into text", async () => {
		const html = tokensToHtml(await lex(answer));
		assert.ok(html.includes("<h2>Result</h2>"), html);
		assert.ok(html.includes("<strong><code>npm test</code></strong>"), html);
		assert.ok(html.includes('<a href="https://example.com/docs">the docs</a>'), html);
		assert.ok(html.includes("<li>\u2611 done</li>"), html);
		assert.ok(html.includes("<ul><li>nested</li></ul>"), html);
		assert.ok(html.includes("<ol><li>first</li>"), html);
		assert.ok(html.includes("<pre><code>const a = 1 &lt; 2;</code></pre>"), html);
		assert.ok(!html.includes("<script>"), html);
		assert.ok(html.includes("&lt;script&gt;"), html);
	});

	test("links that are not http stay text in HTML", async () => {
		const html = tokensToHtml(await lex("[run](javascript:alert(1)) and [file](src/a.ts)"));
		assert.ok(!html.includes("href"), html);
		assert.ok(html.includes("run and file"), html);
	});

	test("plain text drops the markup and keeps the structure", async () => {
		const plain = tokensToPlain(await lex(answer));
		assert.strictEqual(plain, [
			"Result",
			"",
			"Run npm test and see the docs (https://example.com/docs).",
			"",
			"- \u2611 done",
			"- two",
			"  - nested",
			"",
			"1. first",
			"2. second",
			"",
			"const a = 1 < 2;",
			"",
			"<script>alert(1)</script>",
		].join("\n"));
	});

	test("a table copies as tab-separated cells and as an HTML table", async () => {
		const [table] = (await lex("| Name | Count |\n|:-|-:|\n| **a** | 1 |\n| b\\|c | 2 |\n")) as Tokens.Table[];
		assert.strictEqual(table.type, "table");
		assert.strictEqual(tableToTsv(table), "Name\tCount\na\t1\nb|c\t2");
		assert.strictEqual(
			tableToHtml(table),
			"<table><thead><tr><th style=\"text-align:left\">Name</th><th style=\"text-align:right\">Count</th></tr></thead>"
				+ "<tbody><tr><td style=\"text-align:left\"><strong>a</strong></td><td style=\"text-align:right\">1</td></tr>"
				+ "<tr><td style=\"text-align:left\">b|c</td><td style=\"text-align:right\">2</td></tr></tbody></table>",
		);
	});
});
