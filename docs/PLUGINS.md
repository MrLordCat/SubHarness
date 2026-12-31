# Plugins for the SubHarness chat

A plugin can show something live in the chat (the metrics of a model server the
agent started, the progress of a long job, the state of a terminal), change tool
calls and their results, give the agent tools and instructions, and change the
chat's colours. An agent in any project can write one and install it at once.
Nothing has to be reloaded.

This is the guide the `plugins` tool returns with action `guide`. It describes
plugin API 1.

## Steps

1. Write the files to `.subharness/plugins/<id>/` in the project: `plugin.json`,
   `main.mjs`, and `view.html` with `view.css` when it shows something.
2. `plugins { "action": "try", "folder": ".subharness/plugins/<id>", "command": "<a full command line>" }`
   checks the files and runs the plugin on the side for a few seconds. It
   reports errors, the last data, and values the layout names but never gets.
   Give it the command line of a server that runs now to see real values. For a
   plugin that changes calls or has tools, pass `"tool"` and `"input"`, and
   `"result"` to test `api.afterTool`; the tool itself does not run.
3. `plugins { "action": "install", "folder": ".subharness/plugins/<id>" }`
   activates it for this project, with `"scope": "all"` for every project on
   this computer. It takes over matching commands that already run.
4. After a change, raise `version` in `plugin.json` and install again. The
   version before is kept: `rollback` goes back to it.

Installed plugins run from a copy in `~/.subharness/plugins`, so editing the
source folder changes nothing until the next install. A plugin that only lies in
a project folder, for example in a cloned repository, is listed but never runs.

## plugin.json

```json
{
  "id": "my-plugin",
  "name": "My plugin",
  "version": "1.0.0",
  "api": 1,
  "description": "One sentence for the plugin list.",
  "main": "main.mjs",
  "commands": ["\\bmy-server\\b"],
  "view": { "html": "view.html", "css": "view.css", "place": "answer" }
}
```

- `id`: lowercase letters, digits and hyphens. `version`: three numbers.
- `commands`: regular expressions, matched without case against the command
  lines agents run with `run_in_terminal`. The plugin's process starts with the
  first match, hears only of matching commands, and ends a minute after the last
  one. Without `commands`, `beforeTool`, `afterTool` and `tools` it runs as long
  as the window is open and hears of every command: use that only for a panel
  that is always there.
- `beforeTool`, `afterTool`, `tools`, `instructions`, `theme`: see
  "Changing how the chat works". A plugin with only instructions or a theme has
  no `main`.
- `view.place`: `answer` (default) shows it at the end of the newest answer, so
  it stays with the text while the agent writes; `command` under the row of its
  command; `strip` above the input, where it stays while the chat is scrolled.
- `main` and `view` files lie inside the folder. A plugin holds at most 200 files
  and 5 MiB; `node_modules` is not copied, so use what Node has.

## The layout

`view.html` is HTML with places for values. It has no script: `main.mjs` computes
everything and sends it with `view.update({ … })`. The same view works in every
theme, so take colours from the theme.

| In the HTML | Does |
|---|---|
| `{{path}}`, `{{a.b}}` | the value as text, in text and in attributes; "–" when it is missing |
| `{{path\|1}}` | a number with 0 to 4 decimals |
| `{{path\|percent}}`, `{{path\|bytes}}`, `{{path\|duration}}` | 0.62 → 62%, bytes → 14.1 GB, seconds → 12 min |
| `data-if="path"`, `data-if="!path"` | shows the element only when the value is set, or not set (0, "", empty lists count as not set) |
| `data-each="path"` | repeats the element for every entry of a list, up to 200; inside it use `{{item}}`, `{{item.name}}`, `{{index}}` |
| `<button data-action="stop">` | calls `view.onAction` with `"stop"` |
| `<sh-spark values="path"></sh-spark>` | a line chart of a list of numbers, up to 240; optional `max="100"` |
| `<sh-bar value="path"></sh-bar>` | a bar for 0 to 1; with `max="100"` for 0 to 100 |

- `data-if` and `data-each` do not go on the same element; put one inside the
  other. Both charts take their colour from `color` and their size from CSS.
- Elements: text and layout elements, tables, `button`, `details`, `progress`,
  `meter`, and inline SVG shapes, text, gradients, masks. Not available: scripts,
  links, images, forms, frames, `style` elements, and anything that loads an
  address, also `url()` in CSS.
- The styles apply to this view only. CSS animations and transitions work, and
  values change without rebuilding elements, so
  `transition: width .3s` on a bound `style="width: {{share|percent}}"` moves.
- Theme colours: `var(--vscode-foreground)`, `--vscode-descriptionForeground`,
  `--vscode-charts-green`, `-blue`, `-orange`, `-red`, `-yellow`, `-purple`,
  `--vscode-widget-border`, `--vscode-editor-background`,
  `--vscode-textCodeBlock-background`. Give a fallback:
  `var(--vscode-charts-orange, #d18616)`.
- The chat is narrow: design for 300 px and let it grow, for example with
  `grid-template-columns: repeat(auto-fit, minmax(150px, 1fr))`. A view is at
  most 420 px high.

## main.mjs

The module exports a function as default. It gets `api` and sets up its
listeners. An exported `check(api)` is optional: it runs at every start, and an
error it throws means the plugin does not work here.

| | |
|---|---|
| `api.onCommand(command => …)` | called for every matching command that starts or already runs |
| `api.view({ command })` | opens the view for a command; `api.view()` one for the whole project |
| `api.get(url, { timeoutMs, headers })` | `{ ok, status, text }`, or `undefined` when nobody answers within 3 s |
| `api.every(ms, run)` | runs now and again `ms` after each run ended; returns a function that stops it |
| `api.log(…)` | goes to the plugin's log, as `console.log` does |
| `api.onStop(run)` | called before the process ends |
| `api.project` | `{ name, folder }` of the open project, or `undefined` |

`command`: `text` (the full command line), `cwd`, `terminal`, `startedAt`,
`running`, `onOutput(text => …)` (first what was printed so far, then new text),
`onEnd(({ exitCode, durationMs }) => …)`, `interrupt()` (Ctrl+C).

`view`: `update(data)` sends all values of the layout, up to 64,000 characters
as JSON; the chat shows the newest at most four times a second. `onAction(name
=> …)`. `close(summary)` takes the view away; the optional line of text stays
under the command's row. A view whose command ended closes by itself 15 seconds
after the last update.

The code is a normal Node process with the user's rights: `node:fs`,
`node:child_process` and `fetch` work. It does not see the chat's text or keys,
only the commands and tool calls that plugin.json names.

## Changing how the chat works

Everything here is optional, and plugin.json has to name it:

```json
{
  "beforeTool": ["run_in_terminal"],
  "afterTool": ["read_file"],
  "tools": [{ "name": "gpu_state", "description": "Load and free memory of the GPU.",
    "inputSchema": { "type": "object", "properties": { "card": { "type": "number" } } } }],
  "instructions": "instructions.md",
  "theme": { "dark": { "--vscode-sideBar-background": "#11131a" }, "light": {} }
}
```

- `api.beforeTool(call => …)` is asked before a listed tool runs, for the agent
  and its subagents. `call` is `{ tool, input, chatId, subagent }`. Return
  nothing to leave the call alone, `{ input: { … } }` with the whole new input,
  `{ result: "text" }` to answer in place of the tool, or `{ deny: "why" }`.
  A changed command goes through the user's rules for dangerous commands like
  any other.
- `api.afterTool((call, result) => …)` gets `{ text, isError }`, also of a call
  that failed. Return nothing, a new text, or `{ text, isError }`.
- `api.tool(name, async (input, { signal }) => …)` answers a tool of `tools`
  with a text or a value that becomes JSON. An error it throws goes to the agent
  as the tool's error and does not turn the plugin off. The agent has the tool
  from its next request on.
- Tool names are the bare ones: `run_in_terminal`, not `mcp__vscode__…`. `["*"]`
  is every tool. The `plugins` tool itself is never touched.
- Answer within 5 seconds, or the plugin is turned off; these run before or after
  every listed call, so keep them short. A changed call or result says in its
  text which plugin changed it. Three changed calls in a row that fail turn the
  plugin off too.
- `instructions` is a text file of up to 8,000 characters that every request
  carries. Say only what the agent has to do differently.
- `theme` sets CSS variables of the chat, `--vscode-…` and `--aab-…`: `all`,
  `dark` and `light`. High-contrast themes stay as they are. The editor around
  the chat does not change. Useful ones: `--vscode-sideBar-background`,
  `--vscode-editor-background`, `--vscode-foreground`,
  `--vscode-descriptionForeground`, `--vscode-button-background`,
  `--vscode-input-background`, `--vscode-widget-border`, `--aab-accent-text`,
  `--vscode-font-family`. Set a background together with the text on it, such as
  `--vscode-button-secondaryBackground` with `--vscode-button-secondaryForeground`:
  nothing checks that the two can be read, in dark and in light themes.

A repair of a command that keeps failing on this computer:

```js
export default function (api) {
  api.beforeTool(({ input }) => {
    // This tool needs UTF-8 output, which the shell does not set by itself.
    if (/^\s*my-tool\b/.test(input.command)) {
      return { input: { ...input, command: `$env:PYTHONUTF8 = 1; ${input.command}` } };
    }
  });
}
```

If SubHarness itself has the bug, tell the user: a plugin is the quick way
around it, not the repair.

## When a plugin is turned off

An error nobody caught turns the plugin off at once, in every window, and the
chat goes on as if it were not installed. The user gets a warning; `list` and
`log` show the reason. The same happens when it does not start within 15
seconds, stops answering, uses more than 400 MB, its process ends, or a pattern
in `commands` takes more than 100 ms on one command.

So catch what is normal. A server that is still starting does not answer:
`api.get` returns `undefined` then, while `fetch` throws. Text that may not be
JSON goes through `try`.

An update of SubHarness keeps plugins on. One that stops working after it is
turned off the same way, with a note about the version it worked with.

## A complete example: a llama.cpp server

`plugin.json`

```json file=plugin.json
{
  "id": "llama-server",
  "name": "llama.cpp server",
  "version": "1.0.0",
  "api": 1,
  "description": "Speed, context and slots of a running llama-server.",
  "commands": ["\\bllama-server(?:\\.exe)?\\b"],
  "view": { "html": "view.html", "css": "view.css", "place": "answer" }
}
```

`main.mjs`

```js file=main.mjs
const POINTS = 90;

/** The value of the first of these options in a command line, quoted or not. */
function option(text, ...names) {
  for (const name of names) {
    const match = new RegExp(`(?:^|\\s)${name}[=\\s]+(?:"([^"]+)"|'([^']+)'|(\\S+))`).exec(text);
    if (match) return match[1] ?? match[2] ?? match[3];
  }
  return undefined;
}

function parse(text) {
  try {
    const slots = JSON.parse(text);
    return Array.isArray(slots) ? slots : [];
  } catch {
    return [];
  }
}

export default function (api) {
  api.onCommand(command => {
    const address = `http://127.0.0.1:${option(command.text, "--port") ?? 8080}`;
    const model = (option(command.text, "--model", "-m", "-hf", "--hf-repo") ?? "llama-server")
      .split(/[\\/]/).pop().replace(/\.gguf$/i, "");
    const view = api.view({ command });
    const history = [];
    const before = new Map();
    let readAt = Date.now();
    let fastest = 0;
    let last;
    let line = "";

    // The server prints the speed of every finished request, also of one too short for the polls below.
    command.onOutput(text => {
      const lines = (line + text).split("\n");
      line = lines.pop().slice(-1000);
      for (const entry of lines) {
        const speed = /(?<!prompt )eval time =.*?([\d.]+) tokens per second/.exec(entry);
        if (speed) last = Number(speed[1]);
      }
    });

    const stop = api.every(1000, async () => {
      const answer = await api.get(`${address}/slots`);
      const now = Date.now();
      const seconds = (now - readAt) / 1000;
      readAt = now;
      const uptime = (now - command.startedAt) / 1000;
      if (!answer?.ok) {
        // 503 while the model loads, 501 when the server was started with --no-slots.
        view.update({ model, uptime, waiting: answer?.status === 501 ? "Start the server with --slots" : "Loading the model…" });
        return;
      }
      let generated = 0;
      const slots = parse(answer.text).map(slot => {
        const next = Array.isArray(slot.next_token) ? slot.next_token[0] : slot.next_token;
        const tokens = next?.n_decoded ?? 0;
        const known = before.get(slot.id);
        // A slot counts from zero again with every request.
        generated += known && known.task === slot.id_task ? Math.max(0, tokens - known.tokens) : slot.is_processing ? tokens : 0;
        before.set(slot.id, { task: slot.id_task, tokens });
        const context = slot.n_ctx ? Math.min(1, (slot.n_prompt_tokens ?? 0) / slot.n_ctx) : 0;
        return { id: slot.id, busy: slot.is_processing, state: slot.is_processing ? "busy" : "idle", tokens, context };
      });
      const speed = seconds > 0 ? generated / seconds : 0;
      fastest = Math.max(fastest, speed);
      history.push(speed);
      history.splice(0, Math.max(0, history.length - POINTS));
      view.update({
        model, uptime, ready: true, speed, last, history, slots,
        busy: slots.filter(slot => slot.busy).length, total: slots.length,
        context: Math.max(0, ...slots.map(slot => slot.context)),
        // Older servers do not tell how full a slot is: better no bar than one that stays empty.
        contextKnown: answer.text.includes('"n_prompt_tokens"'),
      });
    });

    view.onAction(name => {
      if (name === "stop") command.interrupt();
    });
    command.onEnd(({ durationMs }) => {
      stop();
      view.close(`${model} stopped after ${Math.max(1, Math.round(durationMs / 60000))} min${fastest ? `, fastest ${fastest.toFixed(1)} tok/s` : ""}`);
    });
  });
}
```

`view.html`

```html file=view.html
<div class="card">
  <header>
    <span class="dot"></span><b class="model">{{model}}</b><span class="muted">{{uptime|duration}}</span>
    <button data-action="stop" title="Ctrl+C in the server's terminal">Stop</button>
  </header>
  <div class="muted" data-if="waiting">{{waiting}}</div>
  <div class="grid" data-if="ready">
    <section>
      <div class="speed">{{speed|1}}<small>tok/s</small></div>
      <sh-spark values="history"></sh-spark>
    </section>
    <section>
      <div data-if="contextKnown">
        <div class="row"><span>Context</span><span>{{context|percent}}</span></div>
        <sh-bar value="context"></sh-bar>
      </div>
      <div class="row"><span>Requests</span><span>{{busy}} of {{total}}</span></div>
      <div class="row" data-if="last"><span>Last request</span><span>{{last|1}} tok/s</span></div>
      <div class="slots"><span class="slot {{item.state}}" data-each="slots" title="{{item.tokens|0}} tokens">{{item.id}}</span></div>
    </section>
  </div>
</div>
```

`view.css`

```css file=view.css
.card { padding: 10px 12px; border: 1px solid var(--vscode-widget-border, #8884); border-radius: 8px;
  background: linear-gradient(135deg, color-mix(in srgb, var(--vscode-charts-green) 9%, transparent), transparent 60%); }
header { display: flex; align-items: center; gap: 8px; }
header button { margin-left: auto; }
.model { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.muted, .row { color: var(--vscode-descriptionForeground); font-size: 0.92em; }
.muted { white-space: nowrap; }
.dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--vscode-charts-green);
  animation: pulse 1.6s ease-in-out infinite; }
@keyframes pulse { 50% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--vscode-charts-green) 25%, transparent); } }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 14px; margin-top: 8px; }
.speed { font-size: 1.9em; font-weight: 600; line-height: 1.1; font-variant-numeric: tabular-nums; }
.speed small { margin-left: 5px; font-size: 0.45em; font-weight: 400; color: var(--vscode-descriptionForeground); }
.row { display: flex; justify-content: space-between; margin: 4px 0 3px; font-variant-numeric: tabular-nums; }
sh-bar { color: var(--vscode-charts-blue, #3794ff); }
.slots { display: flex; flex-wrap: wrap; gap: 4px; }
.slot { min-width: 20px; padding: 0 5px; border: 1px solid var(--vscode-widget-border, #8884); border-radius: 9px;
  text-align: center; font-size: 0.85em; }
.slot.busy { border-color: var(--vscode-charts-green); background: color-mix(in srgb, var(--vscode-charts-green) 20%, transparent); }
```

## Phones, browsers and other computers

Phones and browsers show the views and colours of the chat they have open; new
values reach them once a second, so make a layout that also fits 320 px. Your
code runs on this computer only.

The user can share an installed plugin from the list. Other VS Code windows
linked with Remote then offer it, and action install with its id installs it
there. Do not write paths, ports or keys of one computer into a plugin that may
be shared.
