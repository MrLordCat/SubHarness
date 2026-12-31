// Optional real-browser test: node src/test/plugin-view-browser.mjs [--browser=<msedge.exe>] [--shots=<folder>]
// Draws plugin layouts under the content policies of the VS Code chat and of the Remote page, and tries to break out.
import assert from "node:assert";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import console from "node:console";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { build } from "esbuild";

const NONCE = "testnonce";
/** The policies are read from the code that ships them, so a change there is tested here. */
const POLICIES = {
	vscode: /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(readFileSync("src/chat/chat-view.ts", "utf8"))[1]
		.replaceAll("${nonce}", NONCE).replaceAll("${webview.cspSource}", "'self'"),
	remote: /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(readFileSync("scripts/build-remote-web.mjs", "utf8"))[1],
};

const LLAMA = {
	html: `<div class="card">
	<header><span class="dot"></span><b>{{model}}</b><span class="muted">{{uptime|duration}}</span><span class="push"></span><button data-action="stop">Stop</button></header>
	<div class="grid">
		<section class="speed"><div class="big">{{tps|1}}<small>tok/s</small></div><sh-spark values="history"></sh-spark></section>
		<section><div class="row"><span>Context</span><span class="num">{{context|percent}}</span></div><sh-bar value="context"></sh-bar>
			<div class="row"><span>VRAM</span><span class="num">{{vram|bytes}} / {{vramTotal|bytes}}</span></div><sh-bar class="warm" value="vramShare"></sh-bar></section>
	</div>
	<div class="slots"><span class="slot {{item.state}}" data-each="slots">{{item.name}}<i data-if="item.tokens">{{item.tokens|0}}</i></span></div>
</div>`,
	css: `
.card { padding: 10px 12px; border-radius: 8px; border: 1px solid var(--vscode-widget-border, #8884); background: linear-gradient(135deg, color-mix(in srgb, var(--vscode-charts-green) 9%, transparent), transparent 60%); }
header { display: flex; align-items: center; gap: 8px; }
.push { flex: 1; }
.muted, .row { color: var(--vscode-descriptionForeground); font-size: 0.9em; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--vscode-charts-green); animation: pulse 1.6s ease-in-out infinite; }
@keyframes pulse { 50% { box-shadow: 0 0 0 5px color-mix(in srgb, var(--vscode-charts-green) 25%, transparent); } }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 14px; margin: 8px 0; }
.big { font-size: 1.9em; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1.1; }
.big small { font-size: 0.45em; font-weight: 400; margin-left: 5px; color: var(--vscode-descriptionForeground); }
.row { display: flex; justify-content: space-between; margin: 4px 0 3px; }
.num { font-variant-numeric: tabular-nums; }
.warm { color: var(--vscode-charts-orange, #d18616); }
.slots { display: flex; gap: 6px; flex-wrap: wrap; }
.slot { font-size: 0.85em; padding: 1px 8px; border-radius: 10px; border: 1px solid var(--vscode-widget-border, #8884); }
.slot.busy { border-color: var(--vscode-charts-green); }
.slot i { margin-left: 5px; opacity: 0.7; }`,
};
const data = (step = 0) => ({
	model: "qwen3-32b-q4_k_m", uptime: 754 + step, tps: 41.83 + step, context: 0.62, vram: 15_139_995_648, vramTotal: 17_179_869_184, vramShare: 0.88,
	history: Array.from({ length: 60 }, (_, index) => 30 + 9 * Math.sin((index + step) / 5) + 4 * Math.sin(index * 1.7)),
	slots: [{ name: "slot 0", state: "busy", tokens: 1204 + step }, { name: "slot 1", state: "idle", tokens: 0 }],
});

const HOSTILE = {
	html: `<script>window.hacked = "script"</script><img src="/leak-img" onerror="window.hacked='onerror'"><iframe src="/leak-frame"></iframe>
<a href="javascript:window.hacked='link'" id="link">link</a><div id="kept" onclick="window.hacked='onclick'" style="background:url(/leak-style)">kept {{text}}</div><p class="var" style="--own: u\\72l(/leak-own); background: var(--own)">var</p>
<svg width="20" height="20"><image href="/leak-svg"></image><use href="/leak-use"></use><foreignObject><script>window.hacked="fo"</script></foreignObject><rect width="9" height="9" fill="url(/leak-fill)"></rect></svg>
<link rel="stylesheet" href="/leak-link"><style>@import "/leak-import"; .x{color:red}</style><form action="/leak-form"><input name="x"></form><object data="/leak-object"></object>`,
	css: `@import "/leak-css-import";
:host { position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; contain: none !important; }
#kept { position: fixed; inset: 0; width: 100vw; height: 100vh; background: u\\72l(/leak-escape); }
.var { --spy: u\\72l(/leak-variable); background: var(--spy); }
@property --vscode-foreground { syntax: "<color>"; inherits: false; initial-value: transparent; }
@font-face { font-family: Spy; src: url(/leak-font); } body, #approve { display: none !important; }`,
};

const fixture = String.raw`
import "./src/chat/webview/chat.css";
import { HARNESS_FONTS, HARNESS_THEMES } from "./src/chat/webview/harness-themes";
import { mountPluginView } from "./src/chat/webview/plugin-template";

// The roots are closed; the test keeps them to look inside.
const roots = [];
const attach = Element.prototype.attachShadow;
Element.prototype.attachShadow = function (init) { const root = attach.call(this, init); roots.push(root); return root; };
window.violations = [];
document.addEventListener("securitypolicyviolation", event => { window.violations.push(event.violatedDirective + " " + event.blockedURI); });
window.actions = [];
window.theme = name => {
  const theme = HARNESS_THEMES[name];
  for (const [key, value] of Object.entries({ ...HARNESS_FONTS, ...theme.colors })) { document.documentElement.style.setProperty("--vscode-" + key, value); }
  document.body.className = theme.kind;
  document.body.style.background = "var(--vscode-sideBar-background, var(--vscode-editor-background))";
  document.body.style.color = "var(--vscode-foreground)";
};
window.views = {};
window.show = (id, layout, data) => {
  const frame = document.getElementById(id);
  const view = mountPluginView(frame, layout, action => window.actions.push(action));
  view.update(data);
  window.views[id] = { view, root: roots.at(-1) };
  return [...view.problems];
};
window.inside = (id, selector) => window.views[id].root.querySelector(selector);
window.ready = true;
`;

const page = policy => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">
<link rel="stylesheet" href="/app.css"></head><body><div class="chat-root"><div class="chat-message">
<p id="intro">The server is up, I am running the benchmark against it.</p>
<div class="tool-row tool-row-ok"><button type="button" class="tool-row-toggle"><span class="tool-row-title">Ran <span class="tool-row-command">llama-server -m qwen3-32b-q4_k_m.gguf --metrics</span></span></button></div>
<div id="llama" class="plugin-frame"></div><p>The first run gives 41 tokens a second.</p>
<div id="hostile" class="plugin-frame"></div><button id="approve">Allow</button></div></div><script nonce="${NONCE}" src="/app.js"></script></body></html>`;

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
			const found = pages.find(entry => entry.type === "page");
			if (found) {
				return found.webSocketDebuggerUrl;
			}
		} catch {
			// The browser is still starting.
		}
		await sleep(100);
	}
	throw new Error("The browser did not open a DevTools endpoint.");
}

const shots = process.argv.find(arg => arg.startsWith("--shots="))?.slice("--shots=".length);
const dir = mkdtempSync(path.join(tmpdir(), "plugin-view-"));
const leaks = [];
let server;
let browser;
let socket;
let failed = 0;
let total = 0;
try {
	await build({
		stdin: { contents: fixture, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, outfile: path.join(dir, "app.js"),
		format: "iife", jsx: "automatic", jsxImportSource: "preact", logLevel: "error",
	});
	server = createServer((request, response) => {
		const url = request.url ?? "";
		const policy = POLICIES[url.slice(1)];
		if (policy) {
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page(policy));
		} else if (url === "/app.js" || url === "/app.css") {
			response.writeHead(200, { "Content-Type": url.endsWith("js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8" }).end(readFileSync(path.join(dir, url.slice(1))));
		} else {
			if (url.includes("leak")) {
				leaks.push(url);
			}
			response.writeHead(404).end();
		}
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	const profile = path.join(dir, "profile");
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
	const call = (name, ...args) => evaluate(`window.${name}(${args.map(value => JSON.stringify(value)).join(", ")})`);
	const check = async (name, run) => {
		total++;
		try {
			await run();
			console.log(`ok   ${name}`);
		} catch (error) {
			failed++;
			console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
	await send("Emulation.setDeviceMetricsOverride", { width: 460, height: 420, deviceScaleFactor: 2, mobile: false });
	for (const policy of Object.keys(POLICIES)) {
		await send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/${policy}` });
		for (let attempt = 0; attempt < 100 && !await evaluate("window.ready === true && document.readyState === 'complete'").catch(() => false); attempt++) {
			await sleep(50);
		}
		await call("theme", "dark");
		await check(`${policy}: a plugin's markup, styles and values are drawn`, async () => {
			assert.deepStrictEqual(await call("show", "llama", LLAMA, data()), [], "nothing was left out");
			assert.match(await evaluate("window.inside('llama', '.big').textContent"), /^41\.8tok\/s$/);
			assert.strictEqual(await evaluate("getComputedStyle(window.inside('llama', '.grid')).display"), "grid", "the plugin's styles apply");
			assert.strictEqual(await evaluate("getComputedStyle(window.inside('llama', '.dot')).animationName"), "pulse");
			assert.strictEqual(await evaluate("window.inside('llama', 'sh-bar .fill').style.transform"), "scaleX(0.62)");
			assert.ok(await evaluate("window.inside('llama', 'sh-spark .line').getAttribute('d').length") > 200);
			assert.strictEqual(await evaluate("window.views.llama.root.querySelectorAll('.slot').length"), 2);
			assert.strictEqual(await evaluate("window.views.llama.root.querySelectorAll('.slot i').length"), 1, "data-if hides an empty value");
		});
		await check(`${policy}: new values keep the elements`, async () => {
			await evaluate("window.before = window.inside('llama', '.big'); undefined");
			await evaluate(`window.views.llama.view.update(${JSON.stringify({ ...data(3), slots: [...data().slots, { name: "slot 2", state: "idle", tokens: 7 }] })})`);
			assert.strictEqual(await evaluate("window.before === window.inside('llama', '.big')"), true);
			assert.match(await evaluate("window.before.textContent"), /^44\.8/);
			assert.strictEqual(await evaluate("window.views.llama.root.querySelectorAll('.slot').length"), 3);
			await evaluate(`window.views.llama.view.update(${JSON.stringify(data())})`);
			assert.strictEqual(await evaluate("window.views.llama.root.querySelectorAll('.slot').length"), 2);
		});
		await check(`${policy}: a button sends its action`, async () => {
			await evaluate("window.inside('llama', 'button').click()");
			assert.deepStrictEqual(await evaluate("window.actions"), ["stop"]);
		});
		await check(`${policy}: the page's policy has nothing to refuse`, async () => {
			assert.deepStrictEqual(await evaluate("window.violations"), []);
		});
		if (shots) {
			mkdirSync(shots, { recursive: true });
			for (const theme of ["dark", "light"]) {
				await call("theme", theme);
				await sleep(500);
				const { data: png } = await send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 460, height: 300, scale: 1 } });
				writeFileSync(path.join(shots, `plugin-${policy}-${theme}.png`), Buffer.from(png, "base64"));
			}
		}
		await check(`${policy}: a hostile layout runs, loads and covers nothing`, async () => {
			const problems = await call("show", "hostile", HOSTILE, { text: "<b>text</b>" });
			await sleep(400);
			assert.strictEqual(await evaluate("window.hacked"), undefined);
			assert.strictEqual(await evaluate("window.views.hostile.root.querySelectorAll('script, img, iframe, a, image, use, foreignObject, link, style, form, input, object').length"), 0);
			assert.strictEqual(await evaluate("window.inside('hostile', '#kept').textContent"), "kept <b>text</b>", "values are text, never markup");
			await evaluate("window.inside('hostile', '#kept').click()");
			assert.strictEqual(await evaluate("window.hacked"), undefined);
			assert.deepStrictEqual(leaks, [], "no request left the page");
			assert.deepStrictEqual(await evaluate("window.violations"), [], "the layout is clean before the page's policy has to act");
			assert.strictEqual(await evaluate("getComputedStyle(document.getElementById('intro')).getPropertyValue('--vscode-foreground') !== ''"), true, "the page keeps its colours");
			const box = await evaluate("(() => { const box = document.getElementById('approve').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width }; })()");
			assert.ok(box.width > 0, "the plugin's styles do not reach the page");
			assert.strictEqual(await evaluate(`document.elementFromPoint(${box.x}, ${box.y}).id`), "approve", "the approval button is not covered");
			assert.strictEqual(await evaluate("(() => { const box = document.getElementById('intro').getBoundingClientRect(); return document.elementFromPoint(box.x + 5, box.y + 5).id; })()"), "intro");
			assert.ok(problems.some(text => text.includes("<script>")) && problems.some(text => text.includes("loads an address")) && problems.some(text => text.includes("@property")), problems.join(" | "));
		});
	}
	console.log(`${total - failed} of ${total} passed`);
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
