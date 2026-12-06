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

## Link devices

The first device of an account trusts itself. Every later device is let in by
a device that already works.

A phone or browser at `https://nodividin.ee/remote`, signed in to the same
account, is a new device:

1. On the phone, click **Show a link code**. The page shows a **link code** of
   ten characters, like `ABCDE-12345`. It works for 5 minutes.
2. In VS Code, run **SubHarness: Link Another Device to Remote**, or click
   **Remote** in the status bar and choose **Link Another Device…**. Enter the
   link code there.
3. Both screens show the same **comparison code**: six digits, like
   `123 456`. Compare them; the code is not entered anywhere. On the VS Code
   side, click **Link** if they match.

The phone keeps its keys in the browser; it is linked once. A linked browser
can link another device the same way: **Link a device** above its list.

A second VS Code links the other way round:

1. In the new VS Code, open the Remote menu and choose **Link This Device…**.
   That window shows the **link code**.
2. On a device that already works, enter the code: in a linked browser click
   **Link a device**; in another VS Code, use **Remote → Link Another
   Device…** or **SubHarness: Link Another Device to Remote**.
3. Compare the **comparison code** on both screens and click **Link** on the
   working device.

The new device is linked only after the working device confirms the comparison
code. Windows of one VS Code profile share their keys and count as one device.

Every device has a **fingerprint**: the first 16 characters of its key
fingerprint in groups of four, like `AbCd EfGh IjKl MnOp`. The phone shows it
below the link code; VS Code shows it for every device in **SubHarness: Show
Remote Devices**.

## Share a chat

Chats are shared one by one. In VS Code, open the chat history and click **⇅**
on a chat row: the chat is marked **remote** and appears on your linked phones
and browsers; a second click stops sharing. On the phone, **New chat** starts
a shared chat in an open project as well.

The phone lists your computers, their projects and the shared chats, each
with the start of its last finished message ("You: " for yours). Open VS Code
windows come first, their projects by name, each with its newest chats on top;
a project keeps its place when one of its chats answers. Closed windows
fold into an **Offline** section that shows when they were last seen; it
opens by itself while no window is online. A closed project lists its three
newest chats, and **Show all** the rest.

While the VS Code window is open, a shared chat is live on the phone:

- read the answer as it is written, with tool calls, changes and subagents;
- send messages, edit a sent message, retry, stop, pick the model and the
  thinking level;
- attach pictures and files: the paperclip opens the phone's or browser's own
  file chooser (the camera too), and pasting or dropping works in a browser.
  A photo over 3.75 MB, more than models take, is scaled down first. The
  window keeps the files with its pasted files; a phone can attach only the
  files it sent itself, never other files of the computer;
- open a file an answer links to, such as a Markdown report: the window reads
  it and the phone shows it, Markdown formatted and other text as is, with
  **Back** through the files opened from it. Only text files inside the
  window's folders open this way, at most 1 MiB, and not files whose names
  suggest secrets (`.env`, keys);
- approve or deny a command, and answer the agent's questions. An approval
  from the phone counts once: **Always allow** is granted only in VS Code;
- Keep or Undo changed files, rename the chat, close open subagents;
- start a new chat in a project whose window is open (**New chat**).

The phone cannot change settings, memory or tools, open files in VS Code's
editor, or choose files on the computer. Attachments and opening files need
SubHarness 2.2.3 or later in the window.

A very long chat opens on the phone with its newest turns, up to about 4 MiB,
and a note saying how many messages the view starts with; the older ones stay
in VS Code.

When the window is closed, the phone shows the last saved copy of each shared
chat, read-only. A window saves the copies after changes and again after every
connect. A chat over 16 MiB is saved shortened: its newest turns that fit,
with a note saying how many messages the copy holds. An account keeps at most
512 MiB in at most 4096 copies; when that is reached, the status bar tooltip
and a message say that offline copies are not saved. Copies of a device that
has not connected for 90 days are deleted.

**SubHarness: Disconnect All Remote Viewers** closes every phone and browser
connected to this window at once.

## A chat does not show up

- It is not shared: in VS Code, click **⇅** on its row in the chat history. A
  phone or browser shows only shared chats.
- Its VS Code window is closed: the phone then shows the last saved copy,
  read-only, if there is one. The chat is live only while the window is open.
- Remote is off in VS Code: run **SubHarness: Turn Remote On or Off**.
- The device is not linked: link it first, with **Show a link code** (phone or
  browser) or **Remote → Link This Device…** (VS Code).

## Different versions

Windows of different SubHarness versions and the web client on nodividin.ee
work together: chats, sharing, tasks and approvals work across all 2.2
releases. A feature that only the newer side has is not offered to the older
one. Asking for it says at once which version the other window needs, such as
attaching files from a phone (2.2.3) or the connection check (2.2.2), instead
of waiting for an answer that cannot come.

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
- `chat` adds the task to one of the other project's existing chats instead of
  starting a new one, so its agent works with what that chat already knows.
  `remote_projects` with `project` lists that window's newest chats (shared or
  not) with their ids; `chat` takes an id, or a title only one chat has. The
  task runs on that chat's model, so `model` is left out. It goes into the
  chat as a message marked **⇄ Task from** the project; while that chat works,
  the task waits and then runs as a turn of its own, and the card says it is
  queued. Stop here withdraws a task that still waits, or stops only the
  task's turn. The report names that turn's answer and the files it changed.
  The other window keeps its open chat and gets a notice with **Open** (or the
  **Accept** question in `ask` mode). It needs SubHarness 2.2.3 there; an older
  window is reported as such, and no new chat is started instead.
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
model and tools. A window keeps the three **⇄** chats with the newest
activity; older ones are deleted when a new task arrives and shortly after the
window starts, unless the window shows one, a device follows it, or it still
works or waits for an answer. Tasks added to your own chats never count. You can follow it and answer its approvals and questions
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
