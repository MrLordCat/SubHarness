# SubHarness chat

The extension's models and tools are available in its own **SubHarness chat**.
It talks to Codex, Claude, DeepSeek, custom APIs, local servers and Coco, and
runs its tools directly.

The chat lives in the secondary side bar: click its **SubHarness** icon there. The first start after
install or update opens it once. If the secondary side bar is hidden, show it with the
layout button in the title bar or **View: Toggle Secondary Side Bar
Visibility**; VS Code then keeps it open across restarts. You can drag the
chat to the primary side bar or the panel like any other view. **SubHarness:
Open Chat in Editor** opens it as an editor tab. The side bar and the tab show
the same chat; a wide tab keeps the messages and the input in one centered
column. Quick Access stays in the **SubHarness** activity bar container.

## Writing a message

- **Enter** sends, **Shift+Enter** adds a line.
- Unsent text and attachments stay with their chat: they come back when you
  return to the chat and after VS Code reloads. A new chat that holds only
  such a draft stays in the history.
- You can write while the agent works. **Send** queues the message above the
  input, and the agent reads it after the tool calls it is running now. Several
  queued messages go out together; **×** removes one. **Stop** ends the answer
  and puts the queued messages back into the input.
- **Stop** shows as soon as a message is sent, also while the bridge still
  reads its attachments. Stopping then sends nothing and puts the text back
  into the input; deleting the chat then starts no request.
- When no model is available, a sent message is not lost: it comes back into
  the input with its attachments, and a notice says why. The same holds for
  queued messages whose delivery fails; in a chat you are not looking at they
  become its draft.
- The model picker groups models by provider and has a search box. Multiple
  Codex accounts each have their own group and limits. Each group
  shows that provider's 5-hour window, the weekly one only once it is used up,
  or its balance, fetched again when the picker opens or a model is picked. A provider with a used-up limit is dimmed with its reset
  time, and a warning above the input says so while one of its models is
  selected. While Codex or Claude is enabled but not signed in, the picker ends
  with **Sign in to Codex** or **Sign in to Claude**; Codex without a CLI
  downloads it first.
- **☆** next to a model in the picker stars it. Once a model is starred, the
  picker opens on the starred models, grouped by provider, plus the selected
  model; **All** lists every model, and a search always looks through all of
  them. A row shows the model's context window. Below the list, **No starred models** names the providers the
  starred view hides completely, such as one connected after the stars were
  set. Stars are kept for every workspace, and a model that is
  missing for a while (signed out, offline) keeps its star. From the keyboard,
  **Ctrl+D** (**Cmd+D** on macOS) in the search box stars the highlighted model,
  and Tab moves through the stars without closing the list.
- **@** and a few letters list workspace files: matches in the file name first,
  then in its folders. `@` alone lists the open files. ↑ and ↓ choose, Enter or
  Tab takes the file, Escape closes the list. The path stays in the text and
  the file is attached like any other. The list is refreshed every 15 seconds
  and leaves out `node_modules`, `.git`, `out` and `dist`.
- **/** at the start of a message lists commands. They act on the chat and are
  never sent to the model:
  - `/new` starts a new chat;
  - `/model` opens the model picker;
  - `/compact` shortens the context now (see Self-cleaning);
  - `/export` saves the chat as Markdown;
  - `/memory` opens the memory panel.

  A command that cannot run now is dimmed and says why. Other text that starts
  with a slash, such as a path, is sent as usual.
- The row under the text holds, on one line: attach, model, thinking level,
  tools, limits, context and Send. In a narrow chat they are icons with
  tooltips; a wide one (from 560px) also writes the level and the numbers.
  The model shows its provider only when another provider offers a model of
  the same name and there is room; the tooltip always names it.
- Send turns into a red **Stop** while the agent works and the input is
  empty. With text in the input it sends, and a smaller Stop sits beside it.
- **Thinking level**, the four bars, appears for models with reasoning levels.
  The choice is
  remembered per model and applies from the next request, also from the next
  tool round of a running turn. Subagents do not use it: they run at the level picked
  on the **Subagents** page, and on Auto Codex and DeepSeek models take the
  deepest level they offer (Extra high for Codex, Max for DeepSeek).
- **Tools**, the wrench, lists every tool the model may use. The bridge's own tools are on;
  tools of other extensions and MCP servers are off until you enable them.
  The choice is remembered. **Always allowed** at the end of the list shows
  the kinds of actions that run without an approval card; **Revoke** makes one
  ask again. **SubHarness: Manage Always Allowed Actions** (also in the chat
  view's **…** menu) lists and revokes them too.
- The limits bar shows the 5-hour window of the selected Codex, Claude or
  OpenCode Go subscription, the weekly (or OpenCode's monthly) window instead
  once it is used up, or the DeepSeek balance. Hover it for every window;
  click it for all providers and reset times.
- The ring on the right is the last request's prompt size against the
  model's full context window; its tooltip names the part reserved for the
  answer (32,768 tokens for Codex). Click it for the exact numbers, the
  prompt cache, **Compact now** (the same as `/compact`) and the settings.
  **Keep after cleaning** is how much of the context a self-cleaning keeps
  (`llamacpp.chat.cleaningTarget`, see Self-cleaning). **Shared context** is the
  working context of Codex, Claude, Coco and Cursor, each capped by its model
  window. **Follow the Codex Sol window** uses the window of the newest Sol
  that Codex has catalogued or reported and disables the slider once known.
  **Model switch** is the most a model receives when it takes over
  a chat; a longer chat is compacted first (see Long chats). A value is saved
  when you release the slider and applies to new requests. The popup changes
  the same settings as **Quick Access → Models & Context → Context**
  (`llamacpp.sharedContextLength`, `llamacpp.sharedContextFollowCodex`,
  `llamacpp.providerSwitchContextTokens`).
  **Summary by** picks who writes the compaction summary
  (`llamacpp.chat.compactionModel`, see Long chats).
- The prompt cache line in that popup is the share of prompt tokens the
  provider served from its cache, summed over the selected model's turns since
  it took over the chat, with token counts and the last request. It starts
  again after a model switch and updates after every request. Only requests
  that report cached tokens count. A lightning icon appears beside the ring
  only while the share is low. Coco reports its counters once, when its whole
  answer ends (tool rounds included), so during a Coco answer the line shows
  the earlier answers.

While idle, Claude or Codex can refresh their prompt cache with small keep-alive
turns. The settings are `llamacpp.claudeCacheKeepAliveEnabled`,
`llamacpp.claudeCacheKeepAliveMs`, `llamacpp.claudeCacheKeepAliveMaxIdleMs`,
`llamacpp.claudeCacheKeepAliveIgnoreUsageLimit`, and the matching
`llamacpp.codexCacheKeepAliveEnabled`, `llamacpp.codexCacheKeepAliveMs` and
`llamacpp.codexCacheKeepAliveIgnoreUsageLimit`; see
[tokens, reasoning and cache](TOKENS_REASONING_CACHE.md#prompt-cache-behavior).

## Attachments

Click **+** to attach the editor selection, the active file, an open editor, a
workspace file or any file on disk. You can also Shift+drag files from the
Explorer onto the input, or use **Add Selection to Chat** in the editor context
menu and **Add File to Chat** in the Explorer context menu.

**Ctrl+V** pastes a screenshot, or files copied in the system file manager,
as attachments; files dragged from the file manager work the same way. Text
that comes with a picture of itself, such as a spreadsheet range, pastes as
text. Pasted files are saved in the extension's storage and kept for 30 days;
each can be up to 20 MB, ten at a time.

Attachments show as chips above the input and under the sent message; click
one to open it. While a sent message is being edited, what you paste, drop or
pick goes to the box you used: the edit box or the input at the bottom. The
**Add Selection to Chat** and **Add File to Chat** commands go to the edit box
while one is open. Files are read when the message is sent, including unsaved
editor content. Each file is capped at 60,000 characters and a message at
150,000; binary files and files over 2 MB are named but not included. The
chip of a file the model did not get shows **⚠**; hover it for the reason.
Images (PNG, JPEG, GIF or WebP up to 3.75 MB) go to models that accept images
after the message text; other models get a note that they were left out.

## Tools and approvals

The chat's own tools read, search, create, edit (`replace_string_in_file`,
`multi_replace_string_in_file`) and delete files, show images to the model
(`view_image`: PNG, JPEG, GIF or WebP up to 3.75 MB), run terminals, fetch web
pages (`fetch_webpage`), work with symbols through the language servers
(`list_code_usages`, `rename_symbol`, `workspace_symbols`), report problems and
start subagents. Images returned by MCP and extension tools also reach the
model; the opened tool line shows them, and a click enlarges one. `send_to_terminal` with
`interrupt: true` stops the running command with Ctrl+C. Relative paths in tool
calls start from the first workspace folder.

After `create_file`, `replace_string_in_file` and
`multi_replace_string_in_file` the result lists up to 10 errors the edit
introduced in the edited files, once the language servers have checked them
(at most 1.5 s; plain text and Markdown without earlier problems are not
waited for). `llamacpp.chat.diagnosticsAfterEdit` turns this off.

`run_checks` runs the project's checks without a terminal and returns each
check's status and duration, the mocha, TypeScript and ESLint failures, and
the path of the full log. By default the checks are the package scripts
`compile` (or `build`), `typecheck`, `lint` and `test`. Without a
`package.json` they come from `Cargo.toml`, `go.mod`, a Python project that
sets up ruff or pytest, or a CMake project whose `build` folder is configured.
`.subharness/checks.json` replaces them. A check whose command matches a
dangerous-command rule asks for approval first.

```json
{ "checks": [ { "name": "compile", "command": "npm run compile", "timeoutMs": 300000, "auto": true } ] }
```

Checks marked `auto` also run by themselves after a subagent's last edit; see
[Subagents](#subagents). Without the mark these are `compile`, `typecheck` and
`lint`, but not a `build` script or a CMake build, which may take long.

Each chat and each subagent has its own terminals, and reuses an idle one.
Agent terminals open in the terminal list without being brought forward; open
one from the list to watch it. A terminal whose sync command timed out and
printed nothing for a minute, or that a command the tool did not start has
kept busy for a minute (the rest of a broken multi-line command, for example),
is closed before a new one opens. Each chat or subagent can have at most four;
when a new one is requested at the limit, the oldest idle one gives way.
A subagent's idle terminals close when it finishes, or for an open subagent
when it is closed. A command that stops at a prompt such as `(y/n)`,
`password:` or `Press Enter` returns early with the state
`waiting for input`; the model answers it or interrupts it with
`send_to_terminal`. Progress bars and spinners redrawn with `\r` are reduced
to their last state, and runs of repeated lines to one line with a count. A
terminal ID is unknown once its terminal was closed or the window was
reloaded; the error says why when it knows and lists the chat's live
terminals. Every result says when the command started and how long it ran or
has been running. A result in the state `running` says how to wait for it with
`read_terminal` and `waitMs` (up to an hour in one call), or stop it, instead
of starting it again.

`run_in_terminal` has three modes. `sync` waits for the command. `background`
is for long builds, tests and measurements: the call returns at once, the
agent goes on with other work, and the exit code and the end of the output
reach it by themselves, with the next tool result or, when the answer is
already written, with a message like the one of a background subagent. The
finished answer stays open for such a command for 30 minutes, or for the
`timeoutMs` of the call; a message from you is answered in the meantime, and
Stop ends the wait but not the command. `async` is for servers and watchers:
the answer never waits for them, and if one ends, the agent learns it with the
next tool result or your next message. What a subagent leaves running when it
finishes is reported to the chat that started it.

A lock keeps two commands from using something the computer has once, such as
its GPU. `run_in_terminal` takes one with `lock: "gpu"`, and
`llamacpp.chat.commandLocks` gives commands their lock without the agent
having to think of it:

```json
"llamacpp.chat.commandLocks": { "gpu": ["\\bllama-(?:server|bench|cli)\\b"] }
```

One command at a time holds a name, across the chats, subagents and VS Code
windows of the user on this computer (the locks are files in
`~/.subharness/locks`). A second one is not started: its call fails and names
the command, chat and project that hold the lock, or waits up to `lockWaitMs`.
The lock ends with the command or its terminal. When the window that took it
is gone, the lock counts only while the shell it named still runs something,
so a crash leaves no lock behind. The lock covers commands started with
`run_in_terminal`: not `run_checks`, commands you type yourself, or a server
that a command starts as a separate process and leaves behind
(`Start-Process`, `&`).

On Windows a new PowerShell terminal first switches its console to UTF-8.
PowerShell reports each command line to VS Code in the console code page, and
a legacy one such as 437 turns Cyrillic and other non-ASCII text into `?`;
VS Code then could not match the command, and the tool waited until its
timeout although the command had run. UTF-8 also keeps the non-ASCII output of
git, rg and other tools intact. A command VS Code still cannot match is
followed through the execution that started in its terminal. A command the
shell has not started after five seconds, usually a `>>` prompt after
unbalanced quotes, is reported as such; `send_to_terminal` with `interrupt`
then frees the terminal.

Most such commands no longer get that far: one with a quote or bracket
PowerShell would wait for is refused at once, with the place and how to write
it. When a command fails for a reason of the shell, such as `*.ts` in a path
for `rg`, a missing `head` or `&&` in Windows PowerShell, the result says what
to use instead. It also says when Windows PowerShell 5.1 took the double quotes
out of a program's argument, which changes a search without any error, and a last `rg` without matches is shown as "nothing found"
rather than as a failure. Agent terminals find the `rg` that comes with VS Code
when none is installed.

The same first command binds Ctrl+Shift+F12 to clear PowerShell's prompt line,
and the tool presses it before every command, so text left at the prompt
cannot end up in front of the command. Before this, VS Code cleared a
non-empty prompt with Ctrl+C, and with a Russian keyboard layout PowerShell
typed `с` instead: commands ran as `сecho …` or `сrg …` and failed. The
localized Ctrl+C now cancels the line as well. If the shell still receives
characters in front of a command, the result names them.

Providers cut a long tool result in the middle: Claude at 16,000 characters,
Codex at `llamacpp.codexMaxToolResultChars` (12,000) and HTTP models at
`llamacpp.maxToolResultChars` (24,000). `subagent` and `wait_subagents` reports
get up to 60,000. The tools that page their output stay under the model's
limit instead: `read_file` (one file, or up to ten files and ranges in `files`)
stops early and ends with the `startLine` to
continue from (a line longer than the page is shown cut), the terminal tools
return less of the newest output, and `changes_diff` names the files it left
out.

Every built-in tool lists the arguments it takes (`additionalProperties:
false`). A call with an argument the tool does not take still runs without it,
and its result ends with a note that names the ignored argument and the ones
the tool takes. Claude's tool check drops such an argument before the tool
runs, so the bridge restores it for the note.

A turn has no limit on tool rounds: it runs until the model answers without a
tool call or you press **Stop**. A subagent stops after 1000 tool rounds. Calls
of one response that only read run side by side, up to five at a time.

While the chat works for longer than 45 seconds, the extension asks the system
not to go to sleep (`llamacpp.keepAwake`). The screen may turn off; closing the
lid, choosing Sleep or a low battery still end the work. A chat that waits for
your answer does not keep the computer awake.

When an answer used tools, its text after the last tool round has an accent
line at its left, apart from the commentary between the tool calls. It appears once the answer is complete; an answer
without tools is shown as usual.

For longer work the agent keeps a todo list (`manage_todo_list`), shown above
the input as **Todos done/total**; click it for the whole list. With
`ask_questions` the agent asks you up to five questions in a card above the
input and waits: pick an option, type an answer, or **Skip**. Sending a message
instead also skips the questions, and the agent reads your message next.

The agent can also look for tools you have not turned on; its instructions
tell it to do so when the enabled tools are not enough. `list_tools` shows
every tool the chat can offer, including disabled MCP and extension tools, and
`request_tools` asks you to enable some of them: a card lists the tools with
the agent's reason, all checked. **Enable** turns on the ones you leave
checked; **Deny** turns on none. Enabled tools stay on, as if you had switched
them on in the Tools picker. Codex, DeepSeek and other HTTP models can use them
in the same answer. Claude, Coco and Cursor models get them with your next
message; Claude then continues its session with the new tools instead of
starting over.

## Memory

The chat gives every model the bridge's shared memory, whatever the provider.
Each message you send carries a `<memory>` block with the index of entries for
this project and the global ones, the pinned entries and the entries that match
the message. Later messages carry only what changed since then, so earlier
requests stay the same and the provider's prompt cache keeps working. The agent
saves, searches and deletes entries with the `llamacpp_*_memory` tools without
asking. The settings `llamacpp.memoryEnabled` and `llamacpp.memoryAutoInject`
turn this off. When a project's memory outgrows `llamacpp.memoryReviewTokens`,
a separate task cleans it up beside your request; see
[MEMORY.md](MEMORY.md#review).

The book button in the chat header opens the memory panel: the entries of this
project and the global ones, with search and a scope filter. Click an entry to
read it, then **Edit**, **Pin**/**Unpin** or **Delete**; **New** adds an
entry. Pinned entries reach the model with every new chat.

The model runs tools without asking, with these exceptions, which wait for your
approval in the chat:

- a terminal command or a `run_checks` command that matches a rule in
  `llamacpp.chat.dangerousCommands`. The default rules cover force pushes, hard
  resets, recursive deletes, disk formatting, publishing packages and similar
  commands. Edit the list in Settings; each entry is a regular expression. The
  shutdown rule holds `shutdown`, `reboot`, `poweroff` and `halt` only where a
  command starts, so a search such as `git grep "Shutdown"` runs without asking;
- creating, editing, renaming in or deleting a file outside the workspace;
- deleting a whole folder.

The card offers **Allow**, **Always allow** and **Deny**. **Always allow**
covers the kind of action, not the one file or command line: every write
outside the workspace, every folder deletion, or every command that one rule
holds, such as every `git restore`. The card names what it covers. The choice
holds in every workspace and is saved in `llamacpp.chat.alwaysAllow`; only
your user setting counts, so a workspace cannot allow itself. A waiting card of
the same kind in another chat or subagent goes through at once. A command that
matches several rules, such as `git restore x; rm -rf y`, asks until every one
of them is allowed. A subagent's card names the subagent. When a background
subagent waits for a card, `wait_subagents` returns at once and the main
agent's next tool result says so, and the run status names what the finished
answer still waits for.

The SubHarness chat offers its built-in tools and tools from MCP servers and
other extensions in the **Tools** picker. External tools are off until enabled.
They run through VS Code, which asks in its own modal dialog before every tool
that may change something, such as an MCP tool not marked read-only. VS Code
applies its saved tool approvals only inside its own chat sessions, so for
calls from this chat that dialog cannot be skipped.

## Changed files: Keep and Undo

Files the agent changes are listed above the input. Open one to see its diff,
then **Keep** or **Undo** single files or all of them. Undo restores a file only
while it still holds the agent's version, so later edits by hand survive.

The list updates after tool calls that may write. After you press **Stop**,
the chat shows **Stopping…** while it saves the final file list. **Keep** and
**Undo** unlock when **Stopped.** appears.

The bridge records changes with a private git snapshot of the workspace
folders in the extension's storage. The snapshot before the first tool that
may write includes files that already exist, including untracked files.
Ignored files are also recorded up to a limit, excluding build and dependency
folders (`node_modules`, `out`, `dist`, `build`, `target`, `.vscode-test`, `.venv`
and similar) and ignored files over 1 MB.

When two chats work at the same time, a chat lists only the files its own
edit tools wrote, and says how many other changed files it left out. Undo in
one chat therefore cannot revert another chat's work. Do not let two chats
edit the same file.

The agent reads the same changes with the `changes_diff` tool: a unified diff
of the running turn (`scope: "turn"`, the default, with its subagents' edits)
or of everything waiting for Keep or Undo (`scope: "pending"`). It starts with
a list of the files and their line counts. `paths` narrows it to files or
folders, `contextLines` sets the unchanged lines around a change (3 by
default), and a diff over `maxChars` (40,000 by default) is cut and names the
files left out. A subagent can call it too, so the agent can ask a cheap model
to review the turn's changes against the request before it answers. The tool
only reads the snapshots and starts none.

## Reading the chat

- When you scroll up, **↓** at the bottom right takes you back to the latest
  message; a dot on it means a new message or more of the answer arrived.
- Under an answer are three copy icons. They show under the newest answer, on
  hover or keyboard focus under older ones, and always on touch screens. The
  first copies the answer formatted together with its Markdown: Slack, mail
  and documents keep bold, lists, links, code and tables, and editors get the
  Markdown. The second copies only the Markdown, the third the answer without
  markup. They copy the answer, not the notes the agent wrote between tool
  calls before it. The copy icon next to a sent message copies that message.
  Hovering an answer shows which model wrote it, from which provider, and
  when. The
  tooltip of a sent message shows when it was sent.
- Text selected in the chat copies with Ctrl+C (or Ctrl+Insert) as formatted
  HTML and plain text. The chat runs the copy itself, so it does not depend on
  VS Code passing the shortcut to the webview. A toolbar over the selection
  copies it with formatting, as Markdown or as plain text; code block labels
  and buttons stay out of the copy.
- A table in an answer shows **Copy** and **Markdown** when the pointer is over
  it. **Copy** puts tab-separated cells (a spreadsheet pastes them into cells)
  and an HTML table (for documents and mail) on the clipboard. A wide table
  scrolls sideways.
- A sent message longer than twelve lines or 800 characters is folded;
  **Show more** unfolds it.
- File links in answers open the file. This includes Markdown links
  (`[report](docs/report.md#L12)`), `file:` links and file paths in inline
  code (`src/chat/index.ts:40`). A line or range opens the file there, and a
  folder reveals itself in the Explorer. A path that is not in a workspace
  folder is searched by its tail. Several matches ask which one to open. When
  the chat is an editor tab, the file opens in another editor group. Inline
  code counts as a path only when it ends in a known file extension, so code
  identifiers such as `Promise.all` stay plain text.

- Images in answers: when the agent writes `![what it shows](path/to/image.png)`
  the chat shows the picture, and a click enlarges it: fit or actual size,
  **Open in editor**, Escape closes. A link or an inline path to a picture
  opens the same viewer. PNG, JPEG, GIF, WebP, BMP and embedded SVG up to
  10 MB are shown; the type is read from the file itself. A picture on the web
  is never loaded, because the request alone would tell its server about you:
  it stays a link. Files on network shares (`\\server\share`) are not
  read either.
- Tool calls and thinking with no text between them are one chain. A finished
  chain of two or more calls is one line with the number of actions, the
  errors and what was done (edited, ran, read, searched); click it for the
  rows. The chain the agent is working on keeps its newest four rows in view.
  Rows from one you opened onward are not folded when the chain ends.
- Attached pictures show as thumbnails in the input and in sent messages; a
  click enlarges one. A picture that cannot be read shows as a file name.
- Three moving dots under the newest message mean the model is at work, with
  the current step and, after five seconds, the time.
  Animations are short, a message animates only when it arrives, and the
  system's "reduce motion" setting turns all of them off.
- `llamacpp.chatAccent` picks the accent colors: `nodividin` (the default)
  makes buttons, selection, focus and progress sage green on your theme's
  background, `theme` keeps the theme's own accents. High-contrast themes
  always keep their colors, and the Remote client uses its host's. The setting
  also colors the Subagents, Shared Memory, Providers Manager, Provider Context
  and Live Report pages.

Click a tool call to see its details. A command stands on one line per
statement and is copied as it was sent; the exit code, start time and terminal
are under its output. A long output shows its end, **Show all** opens the rest,
and tables scroll sideways. An edit shows the lines it changed, a search links
each hit to its file and line, and other tools show named values. **Raw input**
has the JSON of the call. The model still gets the same text as before.

A command that runs longer than a moment shows its newest lines under its row,
with **Stop** (Ctrl+C); the agent goes on with what the command returned.

## Editing a sent message

Click a sent message, or press **↑** in the empty input, to edit it (↑ opens
the last one). The editor has the same controls as the
input: model, thinking level, tools and attachments. Sending replaces that
message and everything after it. If the agent changed files since then, a
checkbox also undoes those changes; if they cannot be undone, the message and
the chat stay as they were and an error says why. **Escape** or **Cancel**
closes the editor.

## Chat history and background chats

Click the chat title, or the history button in the view title, to search
earlier chats grouped by day, open one, start a new chat or delete one.
Arrow keys, Enter and Delete work from the search box; Escape closes the list. A chat keeps its model
when you return to it. A chat you leave without sending anything is removed.

**✎** in a row renames the chat: Enter or a click elsewhere saves, Escape
cancels, and an empty name brings the automatic title back. A chosen name stays
when the chat goes on or a message is edited. **⤓** exports the chat to a
Markdown file: every message with its text, attached files and tool names,
without thinking and tool output. While SubHarness Remote is on, **⇅** shares
the chat with your linked phones and browsers and marks it **remote**; a second
click stops sharing (see [Remote](REMOTE.md)).

Opening another chat does not stop a running answer. Several chats can run at
the same time. The header badge counts chats that are running (●), waiting for
an approval (!) or finished while you were elsewhere (✓). When a background
chat needs an approval, a notification offers to open it. **Stop** stops only
the chat you are looking at; deleting a running chat stops it first.

While the VS Code window is not focused or is minimized, the operating system
announces a finished turn, an approval request and a question (a toast on
Windows, Notification Center on macOS, `notify-send` on Linux). On Windows,
clicking the notification focuses the VS Code window that ran the chat and opens
that chat. The first click may show VS Code's one-time **Allow 'SubHarness'
extension to open this URI?** prompt; select **Do not ask me again**. Set
`llamacpp.chat.systemNotifications` to `false` to turn notifications off.

## Subagents

The `subagent` tool lets the model hand a self-contained task to a cheaper
model from the bridge's subagent list. The task runs with the same tools, but
without its own subagents. The main agent's independent tool calls from the
same model response can run while the subagent works, with up to three
foreground subagent calls in parallel. The model receives their results before
its next response. The subagent card shows the model, the task and the current
step. Expand it for the prompt, steps and report. Reports include a **Files
changed by this subagent** block when tracked files changed.

`files` names what the task is about, as paths or ranges such as
`src/a.ts:120-260`. Their text goes into the task, up to 80,000 characters or a
fifth of the subagent's context, so it starts with the code instead of a search.

After the subagent's last edit SubHarness runs the quick checks of the project
it changed (`compile`, `typecheck`, `lint`, or those marked `auto` in
`.subharness/checks.json`; see [Tools](#tools-and-approvals)). Errors go back to
it, at most twice and not when they are the same again, and its report ends with
the result. The project is the nearest folder above the changed file with checks
of its own. Text files start no checks, and neither do commands that match a
dangerous-command rule or repair files themselves (`--fix`, `--write`). Tests
are left to the main agent. `llamacpp.chat.subagentChecks` turns this off.

A subagent gets short instructions of its own and no tools for the shared
memory, plugins or other projects, which are the main agent's to decide on.
Memory entries that match its task still come with it. It reads the
repository's `AGENTS.md` except for the sections that only concern the main
agent, such as delegation or releases, when you mark them:

```md
<!-- subharness:main -->
## Releases
…
<!-- /subharness:main -->
```

With `background: true`, `subagent` returns an id immediately so the main
agent can continue; at most three background runs can work at once. Use
`wait_subagents` to wait for and collect their reports. The turn remains
running until all its background runs finish, and **Stop** cancels them along
with the turn. Any reports not collected are sent together as an automatic
follow-up message after the turn; reports that finished before a **Stop**
arrive with your next message instead.

A subagent that is stopped or fails (**Stop**, a provider error, a connection
that stays lost after three retries) keeps its conversation under its id. The
next requests list it as stopped or failed, so the main agent can tell it to
continue, or to stop and report what it has done, instead of starting the work
again. One nobody addresses closes after three turns. A subagent that is still
running takes a message the same way, `subagent` with its id: it reads the
message after its current step and keeps working. **Stop** on a running
subagent's card, or in **Open subagents**, stops only that subagent; the main
agent keeps working and is told. After a dropped connection a subagent repeats
the request up to three times, after 2, 8 and 20 seconds. Its card counts every
step and shows the newest 200.

While the tool is offered, the main agent's system prompt carries a short
delegation guide: plan the task, delegate routine steps to the cheapest model
that fits, do tiny steps itself, write self-contained prompts, review every
report, send fixes with `subagentId` and close accepted subagents, fall back to
a model of similar size and agree on large plans first. Subagents do not get
it; repository instructions such as `AGENTS.md` take precedence.

With `keepOpen` the subagent stays open after its report, with its own
conversation. The model checks the work and either closes it with
`close_subagent` or sends the same subagent a follow-up task with its id
(`subagentId`), as often as needed; the subagent keeps its model, context and
terminals. Each new request tells the model which subagents are open, so a
long chat does not lose them. **Open subagents** above the input lists them
with their model, what they are doing or their last task and report; **×**
closes one that is not working. Open subagents are saved with the chat and
survive a reload. A chat keeps at most six; when a subagent's context fills
up, its older tool output is shortened, and near the limit the model is told
to close it and start a new one.

From Codex the list starts with the newest 6.x Luna and the newest 6.x Terra
of the ChatGPT subscription (now GPT-6-Luna and GPT-6.1 Terra): Luna for small,
well-defined steps such as an edit in one or two files, a search or a test run,
Terra for larger multi-step steps such as a change across several files with
its tests. Other Codex models (Sol, Astra, older versions) stay off the list
until you add them.

Models from API profiles (Cursor and other OpenAI-compatible gateways) are
paid per use and stay off the list until you add them; OpenCode Go models are
included in the subscription and are on it. Local llama.cpp servers stay in
the local group.

The **Subagents** page (Quick Access → Subagents, or **SubHarness:
Subagents**) lists every model of every provider. There you add a model to the
list or remove it, for example a DeepSeek API model without balance, rewrite
the description the main agent reads to choose a model, and pick the reasoning
level a subagent runs with; Auto keeps the rule above. The choices are kept in
`llamacpp.subagents`, keyed by the model's label. Your first change fixes the
list: models that appear later, such as a new Luna, stay off until you add
them, and the page marks them as new. **Reset to defaults** returns to the
starting list.

When a model's subscription limit is used up on every account that offers it,
the tool lists it apart as used up. A call to it starts nothing and answers at
once: the reason, the reset time when the provider reports it, and the models
that can run now. An open subagent on such a model answers its next task the
same way and stays open, unless the same model of another account can take it
over.

Subagent runs keep their Codex threads and Claude sessions in memory only, so
they do not show up in the Codex and Claude Code history.

With SubHarness Remote on, a subagent can also work in another project open in
another VS Code window: `remote_projects` lists those windows, their models
and whether they take tasks, and `subagent` with `project` hands the task
over. The other window runs it as a new chat **⇄ …** with its own models and
tools, or, with `chat`, in one of its existing chats on that chat's model.
Tasks start at once by default; `llamacpp.remote.acceptTasks` can ask
first or turn them off. The task chat is shared, so approvals and questions can
be answered there or on a linked phone or browser; a question reaches the agent
here first, and it answers with the same `subagentId`. The card here follows it
like any subagent. See
[Remote](REMOTE.md#tasks-between-projects).

## Long chats

A chat keeps its newest 1,000 requests and their answers. Older requests are
deleted from the chat and its log when the chat is opened or VS Code starts.
Nothing is deleted by age; what the model sees is still limited by compaction.

When another model takes over a chat that is larger than
`llamacpp.providerSwitchContextTokens` (default 250,000 tokens), older turns
are summarized first, down to about 110,000 tokens or half the limit if that is
lower. The newest turns stay verbatim while they fit. The turn that does not
fit whole keeps its request and the newest tool rounds of its answer; only its
earlier rounds go into the summary, so one long task is not reduced to a
summary. Tool results longer than 12,000 characters in the kept turns before
your latest message reach the model as their first 8,000 and last 3,800
characters.

**Summary by** in the context popup (`llamacpp.chat.compactionModel`) picks who
writes the summary (up to 32,000 characters):

- **Automatic** (the default): DeepSeek's API when a DeepSeek API key is
  configured. Without a key, or when DeepSeek fails, the next writer takes the
  same prompt, without tools:
  1. a local llama.cpp model with at least 32,000 tokens of context, other than
     the chat model; it gets two minutes;
  2. the model taking the chat over;
  3. if that fails too, the bridge builds an extract of the older turns.

  An empty DeepSeek balance is remembered for 30 minutes for that key, so
  further compactions do not ask DeepSeek again until then.
- **The chat model**: the model taking the chat over writes it.
- **A model from the list**, for example an OpenCode Go model: that model
  writes it, and the model taking the chat over when it fails or its provider is
  off. A model that is no longer offered stays in the list as **not available**.

The last two never use DeepSeek's API, so they need neither its key nor its
balance. The summary also carries your summarized requests verbatim (up to 2,000
characters each and 12,000 in total; when there are more, the first and the
newest stay) and names the chat's log file, so the model can look up details
it left out.

The extension also adds facts it collects itself, without a model, so a wrong
or incomplete summary does not hide finished work: `git status`, the
`git diff --stat` of staged and unstaged changes and the last five commits of
each workspace repository (at most four), the files the summarized part edited
with tools, and its last eight commands with exit code and the end of their
output. The block takes at most 8,000 characters. Git gets eight seconds;
without git, or when it fails, the summary is written as before.

A card in the answer shows what was summarized, who wrote the summary, why a
fallback was used, the collected facts and your requests.

### Self-cleaning

A chat cleans its context, so you do not need to start a new one. The budget is
`llamacpp.chatContextBudget`, a cap in provider tokens: 1,048,576 by default,
values below 64,000 count as 64,000, and 0 turns cleaning off. The chat cleans
when a request would fill 90% of the model's context window, or the budget when
it is lower; the default leaves the ceiling to the model. A new request is
checked before it is sent, and a running turn before each later tool round.
The chat cleans the history down to about 60% of that ceiling, and the model's
next request starts a new session with it, also in the middle of an answer.
**Keep after cleaning** in the context popup (`llamacpp.chat.cleaningTarget`, 20
to 80) changes that share: lower cleans less often, higher keeps more.
Codex keeps at most about 700,000 characters, the size of one input. Cursor and
Coco keep no more than 70% of `llamacpp.providerSwitchContextTokens`, the most
their new session replays:

1. Stale tool results from earlier requests become a one-line stub with their
   size and first line. A result is stale when:
   - it is a file read, and the file was edited or read again in full later;
   - it is a command, check, test run or browser snapshot that ran again later;
   - it is a search, file list or web page from an earlier request;
   - it is 8,000 characters or longer and two requests old.

   Results shorter than 1,200 characters stay. So do subagent reports, answers
   to questions, the todo list, memory, and everything of the current request.
2. Edits and subagent tasks of earlier requests lose their long text: the
   `content` of `create_file`, `oldString` and `newString` of the replace
   tools and the `prompt` of `subagent`, from 300 characters, become a note with
   their line and character count. The file, the model and the other
   arguments stay, so the call still reads like a normal one.
3. Older memory index lists go once a later message carries a newer one.
4. When that is not enough, older turns are summarized as on a model switch
   (during a turn, also the answer's earlier tool rounds).

Sizes are counted as the provider counts them: the chat's estimate times the
ratio of the last reported prompt to its estimate. So a session that Claude or
Codex compacted on its own does not start a cleaning. A cleaning that would
save less than 10% of the budget is skipped.

Cleaning runs before a new request and, during a running turn, before a later
tool round once the request reaches the ceiling. The prompt cache is rebuilt
once per cleaning: the first request after a cleaning starts the provider's
session again from the cleaned history: Claude, Codex, Cursor and Coco open a
new native session from it, as after a model switch, and HTTP models drop
their compacted snapshot. Until a model answers after the cleaning, a retry
starts again from the cleaned history too. The provider's own compaction near
the edge of its window stays a safety net for one very long request.

`/compact` runs the same cleaning at once, whatever the size and also with
self-cleaning turned off. It keeps about a quarter of the conversation, the
newest turns, beside the summary, and the last request is never dropped. The
result is a line of its own in the chat. When the context would shrink by less
than 10%, the chat says there is nothing to compact.

An open subagent (`keepOpen`) is cleaned the same way before its next task,
when its history is over the chat budget or half its model's context: its
earlier tasks are its earlier requests. Its panel then shows **Earlier tasks
cleaned**, and the provider starts its session again from the cleaned history.

A running subagent also cleans its current task once its request passes half
its model's input window, or the chat budget when that is lower. Within the
task, a result counts as stale once 20 later results follow it (a file read
again or changed, a command run again, a lookup), and a large result once 40
follow. The card then shows **Context cleaned during the run**. Without this, a
long run reached the provider's own compaction, which rewrote the history on
every request and broke the prompt cache.

The line **Context cleaned** shows the size before and after. Opened, it lists
how many results were stubbed, how many arguments were shortened, how many
messages were summarized, and the budget; a warning sign means another
summary writer had to step in. The full messages stay in the chat and its log.
Live Report counts the cleanings and the tokens they saved, and its
**Request breakdown** shows what the first request of each turn spends its
tokens on: system prompt, tool schemas, summary, memory, user requests, model
answers, tool arguments, tool results and images, for the latest turn and on
average. The log has the same numbers as `chat.request.breakdown`.

The chat window renders only the visible messages. Long tool output and long
thinking text reach the window as short previews and load in full when you
expand them.

## Limits, errors and interruptions

When a subscription limit or an empty balance stops a request, the answer shows
when the limit resets and a **Choose another model** button. A failed answer
has **Retry**, which continues the answer instead of starting it over: its
text, tool results and file changes stay in the chat and in Keep/Undo, and the
bridge sends the model a continuation message with the error that stopped it.
The chat shows that message as a one-line marker; it cannot be edited. Coco
continues its saved native session; the model gets the failed answer's tool
rounds in the history. To start the request over instead, edit your message.

When the 5-hour Codex or Claude window stops an answer, the chat continues it
by itself a minute after the reset, the same way Retry does, with the chat's
model. This also works for a chat in the background and after VS Code reloads;
a continuation that came due while VS Code was closed runs shortly after start
unless it is more than a day old. The limit card shows **Continue
automatically after the reset** with the time; clear it to wait for you
instead. Sending a message or pressing Retry yourself replaces the pending
continuation. After three continuations in a row that hit the limit again,
auto-continue stops until you tick the box again. A weekly limit shows the
box cleared, with the real reset date and the wait in days (`in 2 d 5 h`);
tick it to continue then. Empty balances are not continued.

With a second subscription of the same provider (two ChatGPT or two Claude
accounts), the limit card also offers **Continue on Codex 2** or **Continue on
Claude 2** while that subscription has room. It switches the chat to the same
model of that account and continues the answer like Retry.

The window and the reset come from the provider's own report when it gives
one: Claude's rate-limit event of that request or a usage report of the last
ten minutes, and Codex's rate-limit windows (of two used-up windows, the one
that resets later). Otherwise they are read from the error text, which also
understands a date (`resets Nov 28, 4pm`, `try again at Nov 28th, 2026 4:12
PM`).

If VS Code closes or reloads while an answer runs, the chat reopens with a
note that the answer was interrupted, and **Continue**, which goes on with it
like Retry. A notice after the start offers the same for up to three chats, also
ones that are not open; nothing runs again until you choose Continue. Files changed by an interrupted turn are not listed for Keep/Undo;
the changes panel says so.

## Plugins

A plugin shows something live in the chat: the speed and context of a model
server the agent started, the progress of a long job, the state of a terminal.
Ask the agent for one, in any project: "show the metrics of my llama.cpp server
in the chat". It reads the [plugin guide](PLUGINS.md) with the `plugins` tool,
writes the files, tests them and installs the plugin. Nothing is reloaded, and
a command that already runs is picked up.

A plugin can also change how the chat works. It can repair a command before it
runs, change a result, give the agent a tool or instructions, or set the chat's
colours. The row of the plugin in the list says which of these it does, and a
call or result it changed names it. A changed command is checked by the rules
for dangerous commands after the change, so the approval card shows what will
really run.

What a plugin shows stands at the end of the newest answer, under the row of
its command, or above the input; the plugin decides which. When the command
ends, a line such as "stopped after 12 min, fastest 41.8 tok/s" can stay under
its row until the window is reloaded.

The plug button at the top of the chat, or `/plugins`, opens the list: active
plugins, inactive ones, and those found in `.subharness/plugins` of the project
but not installed on this computer. A row opens to its description, its log,
an update from the project folder, the version before, and **Remove**. A plugin
is installed for one project or for all projects on this computer, in
`~/.subharness/plugins`; every VS Code window follows a change within seconds.

SubHarness watches its plugins. The first error nobody caught, a hang or a
plugin that does not start turns it off in every window; its view goes, the chat
works as without it, and a warning says so. **Fix with the agent** opens a new
chat that gets the error and the files. An update that does not start is not
installed, and the version before stays active.

Phones and browsers show the views, values and colours of plugins in the chat
they have open, with new values once a second, and the list with its switches.
The log opens only in VS Code. **Fix with the agent** there sends the error into
the open chat.

With Remote on, **Share** in a plugin's row offers it to your other linked VS
Code windows. Their lists show it under **Shared, not installed here** while a
window of this computer is online, and **Install** brings its files over the
encrypted channel. A newer shared version shows as an update. **Stop sharing**
ends the offer; installed copies stay. Nothing is shared by itself.

A plugin's layout has no script and loads nothing, so it cannot reach the chat,
an approval or the keys of a device. Its code, though, runs as a Node process
with your rights, like a command the agent runs, and the agent installs plugins
without asking. A plugin that only came with a repository never runs: someone
has to install it here.

## Commands

| Command | Where |
| --- | --- |
| SubHarness: New Chat | Chat view title |
| SubHarness: Show Chats | Chat view title |
| SubHarness: Open Chat in Editor | Chat view title |
| SubHarness: Manage Always Allowed Actions | Chat view **…** menu |
| SubHarness: Add Selection to Chat | Editor context menu |
| SubHarness: Add File to Chat | Explorer context menu |

## Where chats are stored

Chats are saved per workspace in the extension's workspace storage:
`chat-sessions` holds one JSONL log per chat and an index, `chat-changes`
holds the Keep/Undo state and the private snapshots, and `chat-attachments`
holds pasted files. Images sent with a message are kept in its chat log.
`llamacpp.journalImageRetention` (default 100) limits the images kept in the
shared chat transcript used for model switches and reloads; older images are
replaced with a short marker and their files are deleted, and 0 keeps none.
Drafts are kept in the workspace state.

Cleanup runs in the background after startup and never touches a chat that
exists: a deleted chat's log goes at once, stale temporary files and subagent
files without a chat log after 7 days; a log that the index cannot read is
kept for `scripts/repair-chat-sessions.cjs`. The private snapshot repositories
are packed once they hold more than 2,000 loose objects (every object is kept),
and a repository of a folder that no longer exists is removed after 30 days.
Extension logs start a new file every 16 MB and keep the folder under 60 MB.

## Checking the chat's look

`node scripts/build-webview.mjs --harness` builds a browser harness of the
chat with a fake host in `artifacts/chat-harness/`. The harness URL takes
`theme` (`dark`, `dark-plus`, `abyss`, `light`, `hc-dark`, `hc-light`),
`host=editor`, `count` (number of messages) and `demo` (`running` or `done`,
the sample chat of the README).

`node scripts/chat-harness-shots.mjs` opens the harness in headless Edge or
Chrome and saves screenshots of fixed scenarios (light theme errors, the
cards, a wide editor tab, a 320 px sidebar with its popups) to
`artifacts/screens/`. The script serves `artifacts/chat-harness/` itself on a
random local port, so no python or http-server is needed. `--only=name,name`
picks scenarios; `--widths=320,420,1000` repeats every shot at each width and
adds a `-<width>` suffix to the file name. Without `--widths`, each scenario
keeps its own width and file name.

`node scripts/chat-harness-shots.mjs --readme` takes the README pictures again
and writes them to `assets/`. Run it after a visible change of the chat; the
sample data, with the model names, is in `src/chat/webview/harness-demo.ts`.
Keep the file names: published versions show the pictures from GitHub.

It shows no dialogs and closes its server, so an agent can run it unattended.
If the harness is missing, it prints the build command and exits with code 1.

`node src/test/chat-selection-browser.mjs` selects text in a rendered answer
with the mouse, presses Ctrl+C in headless Edge or Chrome and checks what is
copied. Run it after a change to tables or to copying; `npm test` has no
browser page and does not cover it. `node src/test/plugin-view-browser.mjs`
draws plugin layouts under the content policies of the chat and of the Remote
page, among them a hostile one; run it after a change to
`plugin-template.ts`, `layout-rules.ts` or one of the policies.
