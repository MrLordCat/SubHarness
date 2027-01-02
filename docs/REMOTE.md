# SubHarness Remote

SubHarness Remote opens your chats on a phone or in a browser, and lets the
agent of one project hand a task to another project open in another VS Code
window. It is off by default; while it is off the extension opens no
connection and sends nothing.

Chats are end-to-end encrypted between your devices. The relay at
`remote.nodividin.ee` routes and stores only ciphertext: it sees which of your
devices are connected and when, not what the chats say.

## Phone layout

Below 600 pixels everything under the messages is one sheet across the screen:
the todo list, the changed files with **Keep** and **Undo**, waiting approvals,
open subagents and queued messages are its rows, and the input is its end.

## Phone gestures

On a narrow screen, swipe right to return from a file or chat. Swipe down on a
composer sheet or an unzoomed image to close it, or on the focused composer to
hide the keyboard. In the built-in chat list, pull down from the top to refresh
the devices and chats. The buttons remain available for each action.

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
newest chats, and **Show all** the rest. Task chats are folded under **Tasks
from other projects** at the end of each project. Use **⋯** beside a chat in
the list or in its header to rename or delete it.

While the VS Code window is open, a shared chat is live on the phone:

- read the answer as it is written, with tool calls, changes and subagents;
- send messages, edit a sent message, retry, stop, pick the model and the
  thinking level (stored for the model of the chat on the phone, not the one
  selected in the window);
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
- see the images of an answer, of tool results and attached ones, and tap one to enlarge it.
  Image files come only from the window's folders, up to 10 MB each. Needs
  SubHarness 2.3.10 or later in the window;
- type `/model` or `/compact`; `/compact` needs SubHarness 2.3.11 or later in
  the window. `@` files stay in VS Code: a phone does not choose the
  computer's files;
- tap the ring for the context: the numbers, **Compact now** and the same
  settings as in VS Code (how much a cleaning keeps, shared context, model
  switch, who writes the summary). They are the computer's own settings, so a
  change applies to every chat there. This and starring models need SubHarness
  2.3.14 or later in the window;
- tap the limits for every subscription's windows and reset times;
- approve or deny a command, and answer the agent's questions. An approval
  from the phone counts once: **Always allow** is granted only in VS Code;
- Keep or Undo changed files, rename the chat, close open subagents;
- rename or delete a shared chat from the list while its window is open; this
  needs SubHarness 2.4.1 or later in that window;
- start a new chat in a project whose window is open (**New chat**).

On a touch screen Enter starts a new line and the Send button sends; with a
keyboard attached, Ctrl+Enter (Cmd+Enter) sends too. The model list opens
without raising the on-screen keyboard; tap the search to type.

The phone cannot change other settings, memory or tools, open files in VS Code's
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

## Plugins

Since 2.4.5 a phone or browser shows what chat plugins show in the chat it has
open, with new values once a second, their colours and the plugin list. Their
code runs only in VS Code; the page gets a layout and values, and no script.

**Share** in the plugin list of VS Code offers an installed plugin to your other
linked VS Code windows, from any window of that computer that is online. Its
files go to a window that installs it, over the encrypted channel; phones and
browsers get none. The code then runs there with your rights, so link only
computers you trust. See [Chat](CHAT.md#plugins).

Since 2.5.0 it also shows the output of a running command, once a second, with
**Stop**.

Since 2.5.0 the page connects faster: it asks for everything at once, shows the
last known list meanwhile, and an open chat goes on where it was after the phone
slept or changed networks, without loading again. Long chats cross the relay
compressed when the window also runs 2.5.0.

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
- The same sign-in also gives access to the [nodividin models](NODIVIDIN.md);
  signing out of Remote removes them. Its refresh token rotates, so the VS Code
  windows of a profile refresh it one at a time and share the result.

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
- A linked device can rename or delete only chats shared with Remote. Before
  deletion the page asks for confirmation; VS Code shows no second dialog.

## Embedding with a host-owned chat list

The client keeps its standalone list by default. A host that owns the list can
opt in with `externalChatList` on `window.SubHarnessHost` **before** the
client's `app.js` starts. The object must be installed in the client's own
window, including when it is a same-origin iframe; setting it on the parent or
after the script starts is too late. Keep the existing host fields and
credential callback. A server-served bootstrap script before `app.js` can set
the object without changing the client's content security policy.

The types are exported by [external-list.ts](../src/remote-web/external-list.ts)
and the host option by [host.ts](../src/remote-web/host.ts). For example:

```ts
import type { ExternalListApi, ExternalListSnapshot } from "./external-list";

// Run in the client window before app.js. The existing host supplies
// platform, getCredential, openExternal, locale, colorScheme, etc.
let api: ExternalListApi | undefined;
window.SubHarnessHost = {
  ...existingHost,
  externalChatList: {
    onReady(bridge) {
      api = bridge;
      bridge.subscribe((snapshot: ExternalListSnapshot) => {
        renderHostCatalog(snapshot.machines, snapshot.catalogStatus, snapshot.selection);
        // Keep the frame visible for every service screen, including startup,
        // errors and both linking flows; also show it for an open chat.
        setClientFrameVisible(snapshot.screen !== "empty");
      });
    },
  },
};

// Host list controls, after receiving the IDs in a snapshot:
api?.openChat(chat.id);          // the chat can be online or an offline copy
api?.createChat(project.id);     // only online, compatible projects
api?.closeChat();
await api?.refresh();           // reload the catalog
api?.linkDevice();              // opens the client's comparison/linking screen

if (project.canManageChats && api && typeof api.renameChat === "function") {
  const result = await api.renameChat(chat.id, newTitle);
  if (!result.ok) showError(result.reason);
}
if (project.canManageChats && api && typeof api.deleteChat === "function" && confirm("Delete this chat?")) {
  const result = await api.deleteChat(chat.id);
  if (!result.ok) showError(result.reason);
}
```

`onReady` runs synchronously before asynchronous startup. `subscribe` calls
its listener immediately with the current snapshot and returns an unsubscribe
function; `getSnapshot()` is available for polling. Snapshots are independent
copies. A failing host listener does not stop the client or other listeners.
The first snapshot has `connection: "starting"` and `screen: "starting"`;
startup failures produce `connection: "error"` and `screen: "error"`.
An absent or invalid option leaves the standalone client unchanged.

### Fast start and the phone's system bars

Three more host options, all optional and read before `app.js` starts:

- `cacheScope`: an opaque, stable name of the signed-in account (8 to 128
  letters, digits, `_`, `.`, `:` or `-`), not an email address. With it the
  browser keeps the account's last lists in IndexedDB, as the relay sent them:
  signed device records and ciphertext. The client then shows them before it is
  connected. Only one account's lists are kept, and a removed device deletes
  them. Without the option nothing is kept.
- `setBarColors({ top, bottom })`: called with the colours (`rgb(…)`) at the
  client's top and bottom edge at the start and whenever they change: the theme,
  a plugin's colours, the list, a chat or an open sheet. Use them for
  `theme-color` and for the page background behind the navigation bar.
- `getCredential` is called once as soon as the client starts, and ahead of a
  reconnect; a credential that waited longer than 25 seconds is not used.

The client draws under the system bars and keeps its controls clear of them.
Inside an iframe `env(safe-area-inset-*)` is 0, so the host measures the insets
in its own page (with `viewport-fit=cover`) and sets them on the root element of
the client's document, again whenever they change:

```ts
const root = frame.contentDocument!.documentElement;
root.style.setProperty("--remote-safe-top", "32px");
root.style.setProperty("--remote-safe-bottom", "24px"); // also -left and -right
```

The host then adds no padding, border or toolbar of its own around the frame on
a phone.

Each snapshot has `version: 1`, `connection`, `screen`, `catalogStatus`,
`machines`, and an optional `selection`. Machines contain projects; projects
contain all shared chats, including empty projects and offline copies. Names,
online and compatibility flags, project last-seen time, chat title, activity
(`idle`, `running`, `approval`, `question`), update time and optional
last-message preview are included. `canManageChats` is true for online,
compatible projects whose windows support chat management. A chat may have
`task: { from }` naming the project that sent it. Its title still begins with
`⇄ ` for older clients; a host grouping tasks can strip that prefix from the
displayed title. Times are Unix epoch milliseconds. A mixed
machine occurs once with its online and offline projects. The selection has
`projectId`, an optional `chatId`, and `creating` while a new chat has no ID.
It survives reconnect and is updated when the chat's own Back or Close button
is pressed.

Treat the machine, project and chat IDs as opaque strings. They are
deterministic across reloads while the underlying project/chat identity stays
the same, unique for their scope, and do not depend on names, order or online
state. They are handles, not authentication tokens or secrets. Their encoding
is reversible; do not parse them, treat them as confidential, or use them as
an access check.

`catalogStatus` is `unavailable`, `loading`, `ready`, `stale`, or
`error`. Only `ready` means an empty array is a confirmed empty list.
`stale` and `loading` may retain the last successful catalog while it is
refreshed, or show the one kept under `cacheScope`; do not treat it as current.
Its chats open already and connect when the window can be reached. In the kept
list every project has `online: false`; `wasOnline: true` marks those that were
online when it was kept: show them where online projects stand, so that the list
does not move a moment later. Since 2.5.0 an open chat keeps `screen: "chat"`
while the connection comes back. On sign-out, revocation or a stopped
connection the catalog is cleared. `screen` is `starting`, `loading`,
`status`, `link-this-device`, `link-device`, `error`, `empty` or `chat`.
The frame must remain visible for all screens except `empty`: it owns
connection recovery, errors and linking, including code comparison. Do not
cover or recreate it during those transitions.

The host confirms deletion itself before calling `deleteChat`. `renameChat`
and `deleteChat` return a promise with `ok` and an optional `reason`; they use
chat IDs from the snapshot. Check `typeof api.renameChat === "function"` and
`typeof api.deleteChat === "function"` for older clients, and use
`canManageChats` to decide whether to offer them.

The other actions return `false` when unavailable or given an unknown/incompatible ID;
`refresh()` resolves to `true` only after a successful reload. A `true`
from another action means it was accepted, not that the remote window has
finished opening or creating a chat. Observe subsequent snapshots and the
chat's own status. Opening the already selected chat is a no-op. On mobile,
the client's Back button closes the chat and publishes the new selection.
A host that handles browser or app Back itself should call `closeChat()`
and use the snapshot to update its own navigation; the bridge does not change
the host's browser history.

The existing host is trusted with catalog names, titles and previews, which
may contain chat content. The bridge does not send credentials, key material,
link/comparison codes, device public-key records, relay endpoint IDs, raw errors or
full messages. The frame keeps unsent remote-chat drafts in memory when
switching or closing chats; they are not sent to the host and do not survive a
page reload.

## Development

`node scripts/dev-relay.mjs [--port 8098]` (after `npm run compile`) runs an
in-memory relay. Set `llamacpp.remote.serverUrl` to `http://127.0.0.1:8098`
and start VS Code with `SUBHARNESS_REMOTE_DEV_ACCOUNT=alice` to connect as
account `alice` without signing in. `npm run build:remote-web` builds the
browser client into `out/remote-web/`; served from `127.0.0.1`,
`index.html?relay=http://127.0.0.1:8098&account=bob` opens it against the same
relay. Each release attaches `subharness-remote-web-<version>.zip` and its
SHA-256 for nodividin.ee. `node src/test/remote-external-browser.mjs` runs the
optional host-list browser smoke test with Edge or Chrome and a simulated
client; it does not connect to a relay.
