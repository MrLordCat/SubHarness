# SubHarness 2.5.0

Release 2.5.0 is the stable release of the 2.4 work: plugins that agents write
and install themselves, a faster Remote that fills the phone's screen, tool
details made for reading, and a better environment for subagents and smaller
models.

Earlier notes: [2.4.5](https://github.com/MrLordCat/SubHarness/blob/1b3f513/docs/RELEASE_NOTES.md)
and, listed there, every release before it. Every change is in the
[changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- **Reload every VS Code window after the update.**
- **Update every computer you open chats from.** Long chats open faster on a
  phone only when the window with the chat also runs 2.5.0. Older windows keep
  working.
- **Phones and browsers need the 2.5.0 web client.** nodividin.ee shows the new
  Remote once it serves the `subharness-remote-web-2.5.0.zip` of this release.
- **Android's navigation bar can take a day or more to change.** Its colour comes
  from the installed app, which Chrome updates in its own time.
- **Checks run after a subagent's edits.** SubHarness runs the compile, type
  check and lint commands of the project the subagent changed.
  `llamacpp.chat.subagentChecks` turns this off.
- **Plugins run with your rights.** The agent installs them without asking, and
  their code runs as a normal process on your computer. A plugin that only came
  with a repository never runs by itself.
- **Windows x64 only.** GitHub releases carry no macOS and Linux packages.
- 2.0.5 and later offer 2.5.0 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.5.0-win32-x64.vsix`), then **Developer: Reload
  Window**.

## Remote on the phone

- **Faster start.** The page asks for the ticket, the devices and the lists at
  once. On a simulated connection with 100 ms delay the chat list was ready after
  0.9 instead of 3.4 seconds, and a long chat opened in 1.5 instead of 4.6.
- **The last list shows at once.** The browser keeps it encrypted on the device.
  Its chats open already and connect when the window can be reached.
- **Back where you were.** After the phone slept or changed networks an open chat
  stays on the screen and goes on without loading again.
- **Edge to edge.** The header and the input reach under the system bars, and the
  bars take the colours of the theme.

## Reading what the agent does

- A command stands on one line per statement, with its output, exit code and
  time; an edit shows its changed lines; a search links to files and lines.
  **Raw input** keeps the JSON.
- A running command shows its newest output with a **Stop** button, also on the
  phone.
- After a restart a notice offers to **Continue** answers that were cut off.
  Nothing runs without your click.

## Subagents and smaller models

- When a subagent has finished its edits, SubHarness runs the project's quick
  checks and sends errors back to it, at most twice. The report ends with the
  result.
- `run_checks` also finds the checks of Python, CMake, Cargo and Go projects.
- Subagents start with short instructions and with the files the main agent
  names, so they search less.
- A PowerShell command with an open quote is refused at once instead of blocking
  the terminal, and failures caused by the shell say what to write instead.

## Plugins (since 2.4.4)

Ask the agent, for example: "show the metrics of my llama.cpp server in the
chat". It reads the [plugin guide](https://github.com/MrLordCat/SubHarness/blob/main/docs/PLUGINS.md),
writes the files, tests them and installs the plugin without a reload. A plugin
can show live views, change or repair tool calls, give the agent tools and set
the chat's colours. Phones and browsers show plugins too, and **Share** offers
one to your other linked computers.

The plug button at the top of the chat, or `/plugins`, lists them with a switch,
the log, the version before and removal. A plugin that fails or hangs is turned
off at once, and the chat goes on without it.
