// Optional real-browser test: node src/test/chat-selection-browser.mjs [--browser=<msedge.exe>]
// Selects text in a rendered answer with the mouse, presses Ctrl+C and checks what the chat puts on the clipboard.
import assert from "node:assert";
import { spawn } from "node:child_process";
import console from "node:console";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { build } from "esbuild";

const ANSWER = [
	"Before the table.",
	"",
	"| Metric | Budget | Notes |",
	"| --- | ---: | --- |",
	"| Typing latency | 16 ms | measured with **long** messages |",
	"| Rendered messages | ~20 | `OVERSCAN` keeps a margin |",
	"",
	"After the table.",
].join("\n");

const fixture = String.raw`
import "./src/chat/webview/chat.css";
import { render } from "preact";
import { useRef } from "preact/hooks";
import { Markdown } from "./src/chat/webview/markdown";
import { selectionContent } from "./src/chat/webview/selection-copy";
import { SelectionCopy } from "./src/chat/webview/selection-toolbar";

function Fixture() {
  const scroller = useRef(null);
  return (
    <div style={{ position: "relative", padding: "40px 10px" }}>
      <div ref={scroller} id="scroller"><div class="chat-message"><Markdown text={window.answer} /></div></div>
      <SelectionCopy scrollerRef={scroller} />
    </div>
  );
}
render(<Fixture />, document.getElementById("app"));
window.content = () => selectionContent(document.getElementById("scroller"));
// On window: it runs after the chat's own handler on document and sees what that one set.
window.addEventListener("copy", event => { window.copied = event.clipboardData.getData("text/plain"); });

/** Where the pointer has to be to start or end a selection at the first occurrence of a text. */
window.pointOf = (text, end) => {
  const walker = document.createTreeWalker(document.getElementById("scroller"), NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const at = node.data.indexOf(text);
    if (at < 0) { continue; }
    const range = document.createRange();
    range.setStart(node, end ? at + text.length - 1 : at);
    range.setEnd(node, end ? at + text.length : at + 1);
    const box = range.getBoundingClientRect();
    return { x: end ? box.right - 0.5 : box.left + 0.5, y: box.top + box.height / 2 };
  }
  return undefined;
};
`;

function findBrowser() {
	const given = process.argv.find(arg => arg.startsWith("--browser="))?.slice("--browser=".length);
	const candidates = given ? [given] : process.platform === "win32"
		? [
			path.join(process.env["ProgramFiles(x86)"] ?? "", "Microsoft/Edge/Application/msedge.exe"),
			path.join(process.env.ProgramFiles ?? "", "Microsoft/Edge/Application/msedge.exe"),
			path.join(process.env.ProgramFiles ?? "", "Google/Chrome/Application/chrome.exe"),
		]
		: ["/usr/bin/microsoft-edge", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
	const found = candidates.find(candidate => existsSync(candidate));
	if (!found) {
		throw new Error("No Edge or Chrome found; pass --browser=<path>.");
	}
	return found;
}

async function devtools(profile) {
	const portFile = path.join(profile, "DevToolsActivePort");
	for (let attempt = 0; attempt < 100; attempt++) {
		try {
			const port = readFileSync(portFile, "utf8").split("\n", 1)[0].trim();
			const pages = await (await globalThis.fetch(`http://127.0.0.1:${port}/json/list`)).json();
			const page = pages.find(entry => entry.type === "page");
			if (page) {
				return page.webSocketDebuggerUrl;
			}
		} catch {
			// The browser is still starting.
		}
		await sleep(100);
	}
	throw new Error("The browser did not open a DevTools endpoint.");
}

const dir = mkdtempSync(path.join(tmpdir(), "chat-selection-"));
const profile = path.join(dir, "profile");
let server;
let browser;
let socket;
let failed = 0;
try {
	await build({
		stdin: { contents: fixture, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, outfile: path.join(dir, "app.js"),
		format: "iife", jsx: "automatic", jsxImportSource: "preact", logLevel: "error",
	});
	writeFileSync(path.join(dir, "index.html"), `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="app.css"><body><div id="app"></div>
<script>window.answer = ${JSON.stringify(ANSWER)}; window.acquireVsCodeApi = () => ({ postMessage() {}, getState() {}, setState() {} });</script><script src="app.js"></script>`);
	const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
	server = createServer((request, response) => {
		const name = request.url === "/" ? "index.html" : path.basename(request.url ?? "");
		if (!["index.html", "app.js", "app.css"].includes(name)) {
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, { "Content-Type": types[path.extname(name)] });
		response.end(readFileSync(path.join(dir, name)));
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	browser = spawn(findBrowser(), ["--headless", "--disable-gpu", "--disable-extensions", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
	socket = new globalThis.WebSocket(await devtools(profile));
	await new Promise(resolve => socket.addEventListener("open", resolve, { once: true }));
	let nextId = 0;
	const pending = new Map();
	socket.addEventListener("message", event => {
		const message = JSON.parse(event.data);
		pending.get(message.id)?.(message);
		pending.delete(message.id);
	});
	const send = async (method, params = {}) => {
		const id = ++nextId;
		const message = await new Promise(resolve => { pending.set(id, resolve); socket.send(JSON.stringify({ id, method, params })); });
		if (message.error) {
			throw new Error(`${method}: ${message.error.message}`);
		}
		return message.result;
	};
	const evaluate = async expression => {
		const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
		if (result.exceptionDetails) {
			throw new Error(result.exceptionDetails.exception?.description ?? "evaluation failed");
		}
		return result.result.value;
	};
	const pointOf = async (text, end = false) => {
		const point = await evaluate(`window.pointOf(${JSON.stringify(text)}, ${end})`);
		assert.ok(point, `"${text}" is not on the page`);
		return point;
	};
	const mouse = (type, point, clickCount = 1, buttons = 1) => send("Input.dispatchMouseEvent", { type, ...point, button: "left", buttons, clickCount });
	const copied = async () => {
		await evaluate("window.copied = undefined");
		for (const type of ["rawKeyDown", "keyUp"]) {
			await send("Input.dispatchKeyEvent", { type, key: "c", code: "KeyC", windowsVirtualKeyCode: 67, modifiers: 2 });
		}
		const content = await evaluate("window.content()");
		return { clipboard: await evaluate("window.copied"), markdown: content?.markdown, html: content?.html };
	};
	/** Drags over the text from the first to the last word, or clicks `clicks` times on the first. */
	const select = async (from, to = from) => {
		const start = await pointOf(from);
		const end = await pointOf(to, true);
		await mouse("mousePressed", start);
		await mouse("mouseMoved", { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 });
		await mouse("mouseMoved", end);
		await mouse("mouseReleased", end, 1, 0);
	};
	const click = async (text, clicks) => {
		const point = await pointOf(text);
		for (let count = 1; count <= clicks; count++) {
			await mouse("mousePressed", point, count);
			await mouse("mouseReleased", point, count, 0);
		}
	};
	const cases = [
		{ name: "part of a cell", act: () => select("latency"), plain: "latency", markdown: "latency", table: false },
		{ name: "part of a header cell", act: () => select("Budg"), plain: "Budg", markdown: "Budg", table: false },
		{ name: "bold text in a cell", act: () => select("long"), plain: "long", markdown: "**long**", table: false },
		{ name: "code in a cell", act: () => select("OVERSCAN"), plain: "OVERSCAN", markdown: "`OVERSCAN`", table: false },
		{ name: "a cell with formatting, end to end", act: () => select("measured", " messages"), plain: "measured with long messages", markdown: "measured with **long** messages", table: false },
		{ name: "a word by double click", act: () => click("Rendered", 2), plain: "Rendered", markdown: "Rendered", table: false },
		{ name: "a cell by triple click", act: () => click("16 ms", 3), plain: "16 ms", markdown: "16 ms", table: false },
		{ name: "the last cell of a row by triple click", act: () => click("measured", 3), plain: "measured with long messages", markdown: "measured with **long** messages", table: false },
		{ name: "two cells of a row", act: () => select("latency", "16 ms"), plain: "latency\t16 ms", markdown: "| latency | 16 ms |\n| --- | --- |", table: true },
		{ name: "cells of two rows", act: () => select("16 ms", "Rendered"), plain: "16 ms\tmeasured with long messages\nRendered", table: true },
		{ name: "text before the table and its first cell", act: () => select("table.", "Metric"), plain: "table.\n\nMetric", markdown: "table.\n\nMetric", table: false },
		{ name: "text outside the table", act: () => select("After"), plain: "After", markdown: "After", table: false },
	];
	for (const item of cases) {
		// A fresh page per case: no selection or click count is left from the one before.
		await send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/` });
		for (let attempt = 0; attempt < 100 && !await evaluate("!!window.pointOf && document.readyState === 'complete'").catch(() => false); attempt++) {
			await sleep(50);
		}
		try {
			await item.act();
			const result = await copied();
			assert.strictEqual(result.clipboard, item.plain, "plain text on the clipboard");
			if (item.markdown !== undefined) {
				assert.strictEqual(result.markdown, item.markdown, "Markdown");
			}
			assert.strictEqual(/<table/.test(result.html ?? ""), item.table, `a table in the HTML: ${result.html}`);
			console.log(`ok   ${item.name}`);
		} catch (error) {
			failed++;
			console.log(`FAIL ${item.name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	console.log(`${cases.length - failed} of ${cases.length} passed`);
} finally {
	socket?.close();
	browser?.kill();
	server?.close();
	server?.closeAllConnections?.();
	await sleep(500);
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	} catch (error) {
		// Edge may hold a file for a while.
		console.warn(`Temporary profile left behind: ${error.message}`);
	}
}
process.exitCode = failed > 0 ? 1 : 0;
