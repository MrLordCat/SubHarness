import * as assert from "node:assert";
import { compareVersions, parseManifest, PLUGIN_API_VERSION, type PluginManifest } from "../plugins/manifest";
import { LAYOUT_LIMITS, lintLayout } from "../plugins/layout-rules";

const base = { id: "demo", name: "Demo", version: "1.0.0", api: PLUGIN_API_VERSION };
const json = (value: unknown): string => JSON.stringify(value);

function manifestOf(value: unknown): PluginManifest {
	const result = parseManifest(json(value));
	if (!result.manifest) {
		throw new Error(`expected a manifest, got problems: ${(result.problems ?? []).join(" | ")}`);
	}
	return result.manifest;
}

function problemsOf(value: unknown): string[] {
	const result = parseManifest(json(value));
	assert.strictEqual(result.manifest, undefined, "the manifest must be refused");
	return result.problems ?? [];
}

suite("Plugin manifest", () => {
	test("a minimal manifest is accepted and main defaults to main.mjs", () => {
		assert.deepStrictEqual(manifestOf(base), { id: "demo", name: "Demo", version: "1.0.0", api: PLUGIN_API_VERSION, main: "main.mjs" });
	});

	test("a full manifest keeps every field and allows $schema", () => {
		const manifest = manifestOf({
			...base,
			"$schema": "https://example.com/plugin.schema.json",
			description: "  Shows   the\n  server status.  ",
			main: "src/main.js",
			commands: ["^run\\b", "status"],
			view: { html: "views/view.html", css: "views/view.css", place: "strip" },
		});
		assert.deepStrictEqual(manifest, {
			id: "demo",
			name: "Demo",
			version: "1.0.0",
			api: PLUGIN_API_VERSION,
			description: "Shows the server status.",
			main: "src/main.js",
			commands: ["^run\\b", "status"],
			view: { html: "views/view.html", css: "views/view.css", place: "strip" },
		});
		assert.strictEqual("$schema" in manifest, false);
	});

	test("view.place defaults to answer", () => {
		const manifest = manifestOf({ ...base, view: { html: "view.html" } });
		assert.deepStrictEqual(manifest.view, { html: "view.html", place: "answer" });
	});

	test("a BOM at the start of plugin.json is accepted", () => {
		const result = parseManifest(`\ufeff${json({ ...base, main: "start.mjs" })}`);
		if (!result.manifest) {
			assert.fail((result.problems ?? []).join(" | "));
		}
		assert.strictEqual(result.manifest.id, "demo");
		assert.strictEqual(result.manifest.main, "start.mjs");
	});

	test("invalid JSON and a JSON array are refused", () => {
		const broken = parseManifest("{ \"id\": ");
		assert.strictEqual(broken.manifest, undefined);
		assert.match(broken.problems?.[0] ?? "", /^plugin\.json is not valid JSON:/);
		const array = parseManifest("[]");
		assert.strictEqual(array.manifest, undefined);
		assert.deepStrictEqual(array.problems, ["plugin.json must hold a JSON object."]);
	});

	test("an unknown field is named in the problem", () => {
		const problems = problemsOf({ ...base, colour: "green" });
		assert.strictEqual(problems.length, 1, problems.join(" | "));
		assert.match(problems[0], /"colour" is not a field of plugin\.json/);
		assert.match(problems[0], /Fields: id, name, version, api, description, main, commands, view, beforeTool, afterTool, tools, instructions, theme\./);
	});

	test("bad plugin ids are refused", () => {
		for (const id of ["A", "-a", "a-", "a".repeat(41), ""]) {
			const problems = problemsOf({ ...base, id });
			assert.ok(problems.some(problem => problem.startsWith("\"id\" must be")), `id ${JSON.stringify(id)}: ${problems.join(" | ")}`);
		}
		assert.strictEqual(manifestOf({ ...base, id: "a" }).id, "a");
		assert.strictEqual(manifestOf({ ...base, id: "a".repeat(40) }).id, "a".repeat(40));
	});

	test("bad versions are refused", () => {
		for (const version of ["1.0", "v1.0.0"]) {
			const problems = problemsOf({ ...base, version });
			assert.ok(problems.some(problem => problem.startsWith("\"version\" must be")), `version ${version}: ${problems.join(" | ")}`);
		}
	});

	test("api must be present and positive", () => {
		const missing = { id: base.id, name: base.name, version: base.version };
		for (const candidate of [missing, { ...base, api: 0 }]) {
			const problems = problemsOf(candidate);
			assert.ok(problems.some(problem => problem.startsWith("\"api\" must be")), problems.join(" | "));
		}
	});

	test("commands must be a non-empty list of valid regular expressions", () => {
		const empty = problemsOf({ ...base, commands: [] });
		assert.ok(empty.some(problem => problem.startsWith("\"commands\" must be a list of 1 to 20")), empty.join(" | "));
		const badPattern = problemsOf({ ...base, commands: ["[", "^status$"] });
		assert.strictEqual(badPattern.length, 1, badPattern.join(" | "));
		assert.match(badPattern[0], /^"commands": /);
		const badEntry = problemsOf({ ...base, commands: [""] });
		assert.ok(badEntry.some(problem => problem.startsWith("Every entry of \"commands\"")), badEntry.join(" | "));
	});

	test("main and view files may not leave the plugin folder", () => {
		for (const bad of ["../x.mjs", "/x.mjs", "C:/x.mjs", "a/../b.mjs", "C:x.mjs"]) {
			const main = problemsOf({ ...base, main: bad });
			assert.ok(main.some(problem => problem.startsWith("\"main\" must be")), `main ${bad}: ${main.join(" | ")}`);
			const html = problemsOf({ ...base, view: { html: bad } });
			assert.ok(html.some(problem => problem.startsWith("\"view.html\" must be")), `view.html ${bad}: ${html.join(" | ")}`);
			const css = problemsOf({ ...base, view: { html: "view.html", css: bad } });
			assert.ok(css.some(problem => problem.startsWith("\"view.css\" must be")), `view.css ${bad}: ${css.join(" | ")}`);
		}
		const valid = manifestOf({ ...base, main: "lib/main.mjs", view: { html: "views/view.html", css: "views/view.css" } });
		assert.strictEqual(valid.main, "lib/main.mjs");
		assert.deepStrictEqual(valid.view, { html: "views/view.html", css: "views/view.css", place: "answer" });
	});

	test("all mistakes are reported at once", () => {
		const problems = problemsOf({
			id: "Bad_Id", version: "1.0", api: 0, extra: true, main: "../x.mjs", commands: ["[", ""],
			view: { html: "/v.html", place: "top" },
		});
		const expected = [
			/"extra" is not a field/,
			/"id" must be/,
			/"name" must be/,
			/"version" must be/,
			/"api" must be/,
			/"main" must be/,
			/"commands": /,
			/Every entry of "commands"/,
			/"view\.html" must be/,
			/"view\.place" must be/,
		];
		assert.strictEqual(problems.length, expected.length, problems.join("\n"));
		for (const pattern of expected) {
			assert.ok(problems.some(problem => pattern.test(problem)), `missing ${pattern}: ${problems.join(" | ")}`);
		}
	});

	test("tools, instructions and themes are checked", () => {
		const parse = (fields: Record<string, unknown>) => parseManifest(JSON.stringify({ id: "demo", name: "Demo", version: "1.0.0", api: 1, ...fields }));
		assert.strictEqual(parse({ theme: { all: { "--vscode-foreground": "rgb(1, 2, 3)", "--vscode-font-family": "\"Fira Code\", monospace" } } }).manifest?.main, undefined);
		assert.strictEqual(parse({ instructions: "a.md", beforeTool: ["*"] }).manifest?.main, "main.mjs");
		for (const [fields, expected] of [
			[{ theme: { all: { "color": "red" } } }, /not a variable of the chat/],
			[{ theme: { all: { "--vscode-a": "x\nurl(http://a)" } } }, /plain CSS value/],
			[{ theme: { all: { "--vscode-a": "red; } body { display: none" } } }, /plain CSS value/],
			[{ theme: { blue: {} } }, /"theme" must be/],
			[{ beforeTool: "run_in_terminal" }, /"beforeTool" must be a list/],
			[{ tools: [{ name: "Bad Name", description: "x" }] }, /"name" must be 3 to 40/],
			[{ tools: [{ name: "good_name" }] }, /needs a "description"/],
			[{ tools: [{ name: "good_name", description: "x", inputSchema: { type: "string" } }] }, /"type": "object"/],
			[{ instructions: "../a.md" }, /"instructions" must be/],
		] as Array<[Record<string, unknown>, RegExp]>) {
			assert.match(parse(fields).problems?.join("\n") ?? "accepted", expected);
		}
	});

	test("compareVersions orders three-part versions", () => {
		assert.ok(compareVersions("1.2.10", "1.2.9") > 0);
		assert.ok(compareVersions("1.2.9", "1.2.10") < 0);
		assert.ok(compareVersions("2.0.0", "1.9.9") > 0);
		assert.ok(compareVersions("1.9.9", "2.0.0") < 0);
		assert.strictEqual(compareVersions("1.2.3", "1.2.3"), 0);
	});
});

suite("Plugin layout rules", () => {
	const good = `<div class="card" data-each="items">
		<p data-if="item.open">{{item.name}}</p>
		<sh-spark values="history" max="100"></sh-spark>
		<sh-bar value="context" max="1"></sh-bar>
		<button data-action="stop">Stop</button>
		<svg viewBox="0 0 10 10">
			<defs><linearGradient id="g"><stop offset="0" stop-color="#fff"></stop></linearGradient></defs>
			<rect width="10" height="10" fill="url(#g)"></rect>
			<path d="M0 0 L10 10"></path>
		</svg>
	</div>`;

	test("a good layout with drawn views, bindings and a local gradient gives no problems", () => {
		assert.deepStrictEqual(lintLayout(good), []);
		assert.deepStrictEqual(lintLayout(good, ".card { color: red; }"), []);
	});

	test("script, img, a, iframe and style tags are reported by name", () => {
		const cases: Array<[string, string]> = [
			["script", "<script>alert(1)</script>"],
			["img", '<img src="x.png">'],
			["a", '<a href="https://example.com">link</a>'],
			["iframe", '<iframe src="https://example.com"></iframe>'],
			["style", "<style>p { color: red; }</style>"],
		];
		for (const [tag, html] of cases) {
			const problems = lintLayout(html);
			assert.ok(problems.some(problem => problem.startsWith(`<${tag}> is not available`)), `${tag}: ${problems.join(" | ")}`);
		}
	});

	test("an onclick attribute is reported", () => {
		const problems = lintLayout('<button onclick="alert(1)">Click</button>');
		assert.ok(problems.some(problem => problem.includes("onclick") && problem.includes("is not available on <button>")), problems.join(" | "));
	});

	test("data-action is reported on a div and allowed on a button", () => {
		assert.deepStrictEqual(lintLayout('<div data-action="run">Run</div>'), ["data-action works on <button> only, not on <div>."]);
		assert.deepStrictEqual(lintLayout('<button data-action="run">Run</button>'), []);
	});

	test("addresses in a style attribute and in css are reported, also written with a css escape", () => {
		const styleAttribute = lintLayout('<div style="background: url(http://example.com/a.png)">x</div>');
		assert.ok(styleAttribute.some(problem => problem.includes("attribute style on <div>") && problem.includes("load an address")), styleAttribute.join(" | "));
		const styleEscape = lintLayout('<div style="background: u\\72l(http://example.com/a.png)">x</div>');
		assert.ok(styleEscape.some(problem => problem.includes("attribute style on <div>") && problem.includes("load an address")), styleEscape.join(" | "));
		const css = lintLayout("<div></div>", "div { background: url(http://example.com/a.png); }");
		assert.ok(css.some(problem => problem.includes("styles may not load an address")), css.join(" | "));
		const cssEscape = lintLayout("<div></div>", "div { background: u\\72l(http://example.com/a.png); }");
		assert.ok(cssEscape.some(problem => problem.includes("styles may not load an address")), cssEscape.join(" | "));
		assert.deepStrictEqual(lintLayout('<div style="background: url(#g)">x</div>'), []);
		assert.deepStrictEqual(lintLayout("<div></div>", "div { background: url('#g'); }"), []);
	});

	test("outer at-rules are reported and layout-safe ones are not", () => {
		const reported = [
			'@import "other.css";',
			"@font-face { font-family: X; src: local(X); }",
			`@property --x { syntax: "<color>"; inherits: false; initial-value: red; }`,
		];
		for (const css of reported) {
			const problems = lintLayout("<div></div>", css);
			assert.ok(problems.some(problem => /^@[a-z-]+ is not available in a plugin's styles\.$/.test(problem)), `${css}: ${problems.join(" | ")}`);
		}
		const safe = [
			"@media (max-width: 10px) { div { color: red; } }",
			"@keyframes fade { from { opacity: 0; } to { opacity: 1; } }",
			"@supports (display: grid) { div { display: grid; } }",
			"@container (min-width: 10px) { div { color: red; } }",
		];
		for (const css of safe) {
			assert.deepStrictEqual(lintLayout("<div></div>", css), [], css);
		}
	});

	test("self-closing HTML tags are reported while void, drawn and SVG ones are allowed", () => {
		const div = lintLayout("<div/>");
		assert.ok(div.some(problem => problem.includes("<div/>") && problem.includes("does not close itself")), div.join(" | "));
		assert.deepStrictEqual(lintLayout("<div></div>"), []);
		assert.deepStrictEqual(lintLayout("<br/>"), []);
		assert.deepStrictEqual(lintLayout('<sh-bar value="x"/>'), []);
		assert.deepStrictEqual(lintLayout('<path d="M0 0"/>'), []);
	});

	test("html longer than the limit is refused as a whole", () => {
		const atLimit = `<p>${"x".repeat(LAYOUT_LIMITS.htmlChars - 7)}</p>`;
		assert.strictEqual(atLimit.length, LAYOUT_LIMITS.htmlChars);
		assert.deepStrictEqual(lintLayout(atLimit), []);
		const tooLong = `<p>${"x".repeat(LAYOUT_LIMITS.htmlChars - 6)}</p>`;
		assert.deepStrictEqual(lintLayout(tooLong), ["The layout is longer than 100,000 characters."]);
	});

	test("tags inside HTML comments are ignored", () => {
		assert.deepStrictEqual(lintLayout('<!-- <script>alert(1)</script> <img src="x"> <div/> --><p>ok</p>'), []);
	});

	test("no more than LAYOUT_LIMITS.problems problems are returned", () => {
		const attributes = Array.from({ length: LAYOUT_LIMITS.problems + 5 }, (_, index) => `x${index}="1"`).join(" ");
		const problems = lintLayout(`<div ${attributes}></div>`);
		assert.strictEqual(problems.length, LAYOUT_LIMITS.problems);
		assert.ok(problems.every(problem => problem.startsWith("The attribute x")), problems.join(" | "));
	});

	test("an unknown tag named constructor is reported as unavailable", () => {
		assert.deepStrictEqual(lintLayout("<constructor></constructor>"), ["<constructor> is not available in a plugin layout."]);
		assert.deepStrictEqual(lintLayout('<constructor foo="1"></constructor>'), ["<constructor> is not available in a plugin layout."]);
	});
});
