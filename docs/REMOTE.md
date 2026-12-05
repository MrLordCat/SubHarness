# SubHarness Remote

SubHarness Remote opens your chats on a phone or in a browser, and lets the
agent of one project hand a task to another project open in another VS Code
window. It is off by default; while it is off the extension opens no
connection and sends nothing.

Chats are end-to-end encrypted between your devices. The relay at
`remote.nodividin.ee` routes and stores only ciphertext: it sees which of your
devices are connected and when, not what the chats say.

## What you need

- A nodividin.ee account with Remote access.
- VS Code with SubHarness 2.2.0 or later, and Remote turned on.
- On the phone or computer: a current browser (Chrome 137+, Safari 17+,
  Firefox 130+), at `https://nodividin.ee/remote`.

## Turn it on

1. Quick Access → **Remote** → **Remote Access**, or **SubHarness: Turn Remote
   On or Off** (`llamacpp.remote.enabled`). Only the user setting counts, so a
   workspace cannot turn it on.
2. **SubHarness: Sign In to nodividin for Remote**. The browser opens the
   nodividin sign-in and returns to VS Code. If the return does not arrive,
   **Try Another Way** in the waiting notification signs in through a local
   `http://127.0.0.1` address instead. The account shows in VS Code's Accounts
   menu.
3. The status bar shows **Remote**. Click it for every Remote action.

The first device of an account trusts itself. Every later device has to be
linked by a device that is already trusted.

## Link a phone or a browser

1. On the phone, open `https://nodividin.ee/remote` and sign in to the same
   nodividin account. The page shows a code of ten letters and digits.
2. In VS Code, run **SubHarness: Link Another Device to Remote** and enter the
   code.
3. Both devices show the same six-digit comparison code. If they match, click
   **Link** in VS Code.

The phone keeps its keys in the browser; it is linked once. A browser that is
already linked can link another device the same way (**Link a device** above
its list).

Another VS Code on a different computer links the other way round: its Remote
menu offers **Link This Device**, which shows a code to enter on a device that
is already linked. Windows of one VS Code profile share their keys and count
as one device.

## Share a chat

Chats are shared one by one. In the chat history, **⇅** on a row shares the
chat with your linked devices and marks it **remote**; a second click stops
sharing. The phone lists your computers, their projects and the shared chats.

While the VS Code window is open, a shared chat is live on the phone:

- read the answer as it is written, with tool calls, changes and subagents;
- send messages (attachments only from VS Code), edit a sent message, retry,
  stop, pick the model and the thinking level;
- approve or deny a command, and answer the agent's questions. An approval
  from the phone counts once: **Always allow** is granted only in VS Code;
- Keep or Undo changed files, rename the chat, close open subagents;
- start a new chat in a project whose window is open (**New chat**).

The phone cannot open files, change settings, memory or tools, or choose files
on the computer.

When the window is closed, the phone shows the last saved copy of each shared
chat, read-only. A window saves the copies after changes and again after every
connect. A chat over 16 MiB is saved shortened: its newest turns that fit,
with a note saying how many messages the copy holds. An account keeps at most
512 MiB in at most 4096 copies; when that is reached, the status bar tooltip
and a message say that offline copies are not saved. Copies of a device that
has not connected for 90 days are deleted.

**SubHarness: Disconnect All Remote Viewers** closes every phone and browser
connected to this window at once.

## Notifications

With `llamacpp.remote.push` on (the default), a linked phone or browser that
does not have the chat open gets a notification when a shared chat finishes
its turn, waits for an approval or an answer, or hits a limit, and when a task
from another project waits for a decision. The content is encrypted; the
relay sees only the kind of notification. Notifications need the relay's
support; until it has it, they are skipped.

## Tasks between projects

With Remote on in several VS Code windows of the same account, the agent of
one project can hand a task to another project:

- `remote_projects` lists the other projects' windows: online or not, whether
  they take tasks, the models they run tasks with (their subagent models) and
  what each project is. That line comes from `llamacpp.remote.projectDescription`,
  else the project's `package.json` description or the start of its README.
  Long model lists are shortened; with `project` it lists one project with all
  its models, and `check: true` checks the connection to the windows (answer
  time, version, task mode) without running a model. `diagnose: true` with
  `project` shows that window's recent Remote events (names, times and codes
  only, no content), to see why it drops or declines. Two windows of the same
  name get `name@machine`, or `name@machine#key` when both are on one machine.
- `subagent` with `project` set to a listed name and `model` to one of its
  models sends the task. It works like any subagent: the card here shows the
  steps, `background` and `wait_subagents` work as usual, and the report comes
  back at the end. Until the other window starts the task, the card says what it
  waits for: the hand-over, the user's **Accept**, or a window that cannot be
  reached.
- A task keeps running in the other window when this one reloads or loses it.
  The remote subagent is saved with the workspace: after a reload the agent
  sees it among its open subagents, and `subagent` with its `subagentId`
  collects the report (the prompt is not sent). A subagent kept open with
  `keepOpen` survives a reload too.
- `files` sends workspace files with the task (at most 20, 10 MiB in all).
  The other project saves them in `.subharness/remote/<task>/in/`; files its
  agent puts in `out/` come back with the report into `received/` here.
  `.subharness/` carries its own `.gitignore`, so the files stay out of git.

The other window decides with `llamacpp.remote.acceptTasks`:

| Value | What happens |
| --- | --- |
| `allow` (default) | Tasks start at once; a workspace value counts only in a trusted workspace |
| `ask` | A notification offers **Accept**, **Show Task** and **Decline**; no answer within 10 minutes declines |
| `off` | Tasks are declined |

A window without a folder takes no tasks, whatever the setting says.

An accepted task runs there as a new shared chat **⇄ …** with that window's
model and tools. You can follow it and answer its approvals and questions
there or on a linked phone or browser. A question goes to the agent that sent
the task first: its `subagent` call returns with the question, and a call with
the same `subagentId` answers it. Approvals only you can give. A chat that
runs a task can hand one back to the window that sent it, for work that
belongs there, but to no other project; the chat that runs such a returned
task hands nothing on. Tasks come only from VS Code windows, not from phones
or browsers.

## Devices and accounts

**SubHarness: Show Remote Devices** lists the linked devices: pick this device
to rename it, or another device to remove it. A removed device is disconnected
at once and can no longer read or act on your chats; to use it again, link it
anew.

- A device you block on nodividin.ee is disconnected by the relay, but your
  devices still trust its keys until a removal is signed. A linked VS Code
  window offers once to do that (**Revoke Keys**); the device list marks it
  **blocked on nodividin.ee**.
- After **Reset remote** on nodividin.ee, the relay forgets the account's
  devices and saved copies. VS Code and the browser say so and reconnect only
  when you ask; the first device to reconnect trusts itself again, and the
  others have to be linked again.
- Signing in to another nodividin account gives this VS Code new device keys,
  which have to be linked in that account.
- When this VS Code is removed or blocked, it offers **Link Again** (new keys)
  or **Turn Off Remote**.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `llamacpp.remote.enabled` | `false` | Connect this VS Code profile to the relay (user setting only) |
| `llamacpp.remote.serverUrl` | `https://remote.nodividin.ee` | Relay base URL; change it only for a development relay |
| `llamacpp.remote.acceptTasks` | `allow` | Tasks from other projects: `ask`, `allow` or `off` |
| `llamacpp.remote.projectDescription` | empty | What this project is, for the agents of your other windows; empty: `package.json` description or README |
| `llamacpp.remote.push` | `true` | Notifications to linked phones and browsers |

## Commands

All start with **SubHarness:** — Show Remote Actions, Turn Remote On or Off,
Sign In to nodividin for Remote, Sign Out of nodividin, Link This Device to
Remote, Link Another Device to Remote, Show Remote Devices, Disconnect All
Remote Viewers, Reconnect Remote.

## Security

- Every device has its own keys (Ed25519 for signatures, X25519 for
  encryption), created on first use. VS Code keeps them in SecretStorage, a
  browser as non-extractable keys in IndexedDB.
- A device trusts another only through signed endorsements that lead back to
  it, never because the relay says so. Linking compares a code on both screens,
  so a relay cannot slip in its own keys.
- Chats travel over channels encrypted with AES-256-GCM between the two
  devices; saved copies are sealed for each trusted device.
- Approving a command from the phone runs it on the computer. Only devices you
  linked can do it, each approval counts once, and **Disconnect All Remote
  Viewers**, removing a device or turning Remote off stop it at once.

## Development

`node scripts/dev-relay.mjs [--port 8098]` (after `npm run compile`) runs an
in-memory relay. Set `llamacpp.remote.serverUrl` to `http://127.0.0.1:8098`
and start VS Code with `SUBHARNESS_REMOTE_DEV_ACCOUNT=alice` to connect as
account `alice` without signing in. `npm run build:remote-web` builds the
browser client into `out/remote-web/`; served from `127.0.0.1`,
`index.html?relay=http://127.0.0.1:8098&account=bob` opens it against the same
relay. Each release attaches `subharness-remote-web-<version>.zip` and its
SHA-256 for nodividin.ee.
