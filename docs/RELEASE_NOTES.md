# SubHarness 2.3.4

Patch 2.3.4 adds an optional host-owned chat list to the Remote web client
used at nodividin.ee. A page that embeds `/remote/client` can render its own
list from versioned snapshots instead of reading the client's DOM or clicking
its controls. The standalone list and existing hosts stay unchanged.

Earlier notes: [2.3.3](https://github.com/MrLordCat/SubHarness/blob/5e50872/docs/RELEASE_NOTES.md),
[2.3.2](https://github.com/MrLordCat/SubHarness/blob/b3261f9/docs/RELEASE_NOTES.md),
[2.3.1](https://github.com/MrLordCat/SubHarness/blob/d5b382f/docs/RELEASE_NOTES.md),
[2.3.0](https://github.com/MrLordCat/SubHarness/blob/38d9eea/docs/RELEASE_NOTES.md),
[2.2.8](https://github.com/MrLordCat/SubHarness/blob/c141ba4/docs/RELEASE_NOTES.md),
[2.2.7](https://github.com/MrLordCat/SubHarness/blob/9da3de3/docs/RELEASE_NOTES.md),
[2.2.6](https://github.com/MrLordCat/SubHarness/blob/dc656f9/docs/RELEASE_NOTES.md),
[2.2.5](https://github.com/MrLordCat/SubHarness/blob/46a66c6/docs/RELEASE_NOTES.md),
[2.2.4](https://github.com/MrLordCat/SubHarness/blob/0503d556de2d108f88fec738a8b9dc40f5f70794/docs/RELEASE_NOTES.md),
[2.2.3](https://github.com/MrLordCat/SubHarness/blob/64f4238/docs/RELEASE_NOTES.md),
[2.2.2](https://github.com/MrLordCat/SubHarness/blob/32797d6/docs/RELEASE_NOTES.md),
[2.2.0](https://github.com/MrLordCat/SubHarness/blob/77a9aca/docs/RELEASE_NOTES.md),
[2.1.7](https://github.com/MrLordCat/SubHarness/blob/05891cd/docs/RELEASE_NOTES.md),
[2.1.0 and before](https://github.com/MrLordCat/SubHarness/blob/1d11dd2682eb41be560d7ae9c7f271c90b55def3/docs/RELEASE_NOTES.md).
Every change is listed in the [changelog](https://github.com/MrLordCat/SubHarness/blob/main/CHANGELOG.md).

## Upgrade notes

- 2.0.5 and later offer 2.3.4 at their next update check; Quick Access →
  **Updates** → **Install Update** installs it right away. Versions before
  2.0.5 need one manual install from
  https://github.com/MrLordCat/SubHarness/releases/latest
  (`llama-vscode-chat-v2.3.4-<platform>.vsix`), then **Developer: Reload
  Window**.
- This release also attaches `subharness-remote-web-2.3.4.zip` and its
  SHA-256 for nodividin.ee. Deploy that client before opting in to the
  host-owned chat list; without the opt-in, the standalone client behaves as
  before. The extension's chat, agent and composer code is unchanged.
- No settings changed.

## Host-owned chat list

- A host installs `externalChatList.onReady(api)` on `window.SubHarnessHost`
  in the client window before `app.js` starts. The callback runs synchronously
  before asynchronous startup. If the option is absent or invalid, the
  standalone client works as before.
- `api.getSnapshot()` and `api.subscribe(listener)` return versioned,
  independent snapshots of the connection, current screen, catalog status,
  machines, projects, chats, selection and activity. Chats include title,
  state (`idle`, `running`, `approval`, `question`), update time and optional
  last-message preview. Machine, project and chat IDs are stable opaque
  handles; they are not credentials or access checks.
- Actions `openChat(id)`, `createChat(projectId)`, `closeChat()`, `refresh()`
  and `linkDevice()` replace DOM interaction. They return `false` when the
  current state or an unknown or incompatible ID does not allow the
  operation; `refresh()` resolves to `true` only after a successful reload.
  Reconnect keeps the selection and exposes the last catalog as stale until
  trust and the catalog are refreshed; an empty array is a confirmed empty
  list only when the catalog status is `ready`.
- The client keeps ownership of startup, loading, reconnect, errors, linking,
  recovery and device comparison screens. A host keeps the frame visible for
  every screen except `empty` and uses the published screen state to steer
  its own navigation. On mobile, the client's Back button closes the chat and
  updates the selection; a host handling its own Back calls `closeChat()`.
- Snapshots are allowlisted: they never contain credentials, key material,
  link or comparison codes, device public-key records, relay endpoint IDs,
  raw errors or full messages. In host-list mode, unsent drafts stay in the
  client's memory per chat when switching or closing chats; they are not sent
  to the host and do not survive a page reload.
- Regression tests cover snapshots, handles, state transitions, listener
  isolation and actions, plus an optional Edge/Chrome smoke test
  (`node src/test/remote-external-browser.mjs`) for mobile and wide layouts,
  legacy standalone mode, startup failure fallback and draft preservation.
  The complete contract is in `docs/REMOTE.md`.
