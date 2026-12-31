# Shared Memory

Shared memory is durable reference context owned by the extension. It is
available to every model in the SubHarness chat, whatever the provider. Agents
explicitly choose whether each new entry applies globally or only to the
current project. The chat UI that shows and edits entries is described in
[CHAT.md](CHAT.md).

## Storage And Migration

The file is stored at:

```text
<extension global storage>/memory/shared-memory.json
```

The current format is version 2:

```json
{
  "version": 2,
  "revision": 41,
  "entries": [
    {
      "id": "stable-id",
      "title": "Current project build command",
      "content": "Run npm run check before packaging the VSIX.",
      "tags": ["build", "validation"],
      "keywords": ["сборка", "проверка перед релизом", "installer", "bundle"],
      "pinned": false,
      "scope": "workspace",
      "scopeId": "file:///D:/GitHub/llama-vscode-chat",
      "kind": "workflow",
      "createdAt": "2026-07-17T10:00:00.000Z",
      "updatedAt": "2026-07-17T10:00:00.000Z"
    }
  ]
}
```

Version-one entries migrate automatically to `scope: "global"` and
`kind: "other"`. Their ids, text, tags, pin state, and timestamps are retained.
The migrated document is written with the next change; starting VS Code does not
rewrite the file.

Every VS Code window of the profile uses the same file. A change takes a lock
file, reads the file again, is applied to what it holds at that moment and
replaces it through a temporary file and rename, so windows do not undo each
other's changes. If the file cannot be read or locked, the change fails and the
file stays as it is. Other windows notice a new version within three seconds and
before every request and memory tool call. `revision` counts the writes: a file
without it was written by version 2.3.14 or older, which replaced the whole file
with its own copy, and the entries this window knows are merged back in.

A file that is not valid JSON is copied to `.invalid-<timestamp>`; memory goes
on with the entries the window has loaded, or with the newest backup, and VS
Code shows a warning.

`memory/backups/` keeps the 20 newest copies: one before the first change of a
day, and one before clearing, restoring and each review. **SubHarness: Restore
Shared Memory** lists the entries of the backups that are deleted or changed now
and brings the chosen ones back.

## Scope And Types

Scopes:

- `global`: eligible for every agent and project. Use it only for durable
  cross-project preferences and reusable workflows.
- `workspace`: eligible only when `scopeId` equals the current workspace id.
  Use it for repository paths, commands, architecture, decisions, and
  project-specific environment facts.

The public agent tools expose exactly these two scopes and require an explicit
choice when saving or deleting. The extension derives `scopeId` itself; an
agent cannot write into or delete from another project by supplying a path.
Legacy `model` entries remain readable for format compatibility but new ones
cannot be created through the agent tools.

Kinds:

- `preference`: durable user choices and response preferences.
- `decision`: accepted project or architectural decisions.
- `environment`: stable local paths, commands, and runtime constraints.
- `workflow`: repeatable procedures and verification steps.
- `externalFact`: source-backed facts that can become stale.
- `other`: reference information that does not fit another kind.

An `externalFact` requires both `sourceUrl` and `verifiedAt`. Use `expiresAt`
for versions, compatibility facts, service behavior, or any claim that should
be reviewed later. Expired entries remain stored and inspectable but are
excluded from normal search and automatic prompt injection.

## Retrieval

In the SubHarness chat, the extension adds a `<memory>` block to the user
request when the index or a relevant entry is new or edited. Entries are first
filtered by active project scope and expiry, then ranked with:

- the words of the title, tags, keywords and text, in this order of weight,
  without Russian and English endings and stop words;
- BM25 document frequency; only the text part is normalized by length;
- trigram matching for words that no entry contains, such as typos;
- exact title-phrase and pinned boosts after relevance is established;
- update time as the final tie-breaker.

`keywords` are search words in English and the user's language. They connect a
request in one language with an entry in another and are never sent to the
model. Agents give them with every new entry.

The block starts with an index of the visible entries, newest first, up to 100
lines; a longer store ends with a count and a hint to use
`llamacpp_search_memory`. It then carries the full text of the pinned entries
and of at most four entries about the subject of the message: an entry needs a
distinctive word in its title, tags or keywords and at least 55% of the best
score. Small talk gets none. Texts over 1,600 characters are cut in the middle.
Pinned entries are included even when the message shares no terms with them,
within half of the entry budget.

Later requests resend an entry only when it is new or was edited, and resend
the index only when it changed; earlier requests stay byte-stable for
prompt-cache reuse. Compaction starts the comparison fresh. The chat retrieves
entries with its own budget of 1,500 estimated tokens.

The provider keeps a second retrieval path for requests that do not come from
the chat. It builds a query from the last four user messages, inserts memory
checkpoints before the newest request, freezes the selection across the tool
rounds of a turn, and restores a consolidated checkpoint after compaction. The
chat sets `_aabSkipSharedMemory` and supplies its own block, so this path does
not run for chat requests. `llamacpp.memoryMaxTokens` (default 4096) caps this
automatic retrieval.

Both injection paths can be turned off with `llamacpp.memoryEnabled` or
`llamacpp.memoryAutoInject`; see [CHAT.md](CHAT.md#memory).

## Review

Similar and outdated entries pile up. When the entries of a project (with the
global ones) take more than `llamacpp.memoryReviewTokens` estimated tokens
(30,000 by default, 0 turns it off), the next request starts a review beside
it: a task of its own that merges entries about the same thing, corrects or
deletes what is no longer true and shortens the long ones. The user's request
does not wait for it and carries nothing about it; the answer starts with a
note, and a notification says how many entries were deleted and changed,
counted from the entries. This happens at most once a day per project, only
while the three memory tools are turned on, and after a backup.

The task runs on `llamacpp.memoryReviewModel`, a model id. When it is empty,
the first model of the subagent list does it (the list starts with the
cheapest), or the chat's model when that list is empty. It has the memory tools
and tools that read project files, nothing that changes the project, and ends
after 20 minutes at the latest. Entries that another chat saves while it runs
are left as they are.

**SubHarness: Review Shared Memory with the Agent** and Quick Access → Memory →
**Review with the Agent** start the same in a new chat at any time.

## Agent Tools

- `llamacpp_store_memory`: create or update an entry with mandatory `global`
  or `workspace` scope. Workspace identity is always filled by the extension.
- `llamacpp_search_memory`: hybrid search over global plus current-project
  entries, optionally restricted to one of those scopes. `review: true` returns
  a report instead (likely duplicates, expired, oldest and longest entries) and
  then every entry in full, similar ones next to each other, page by page.
- `llamacpp_delete_memory`: delete one entry by exact `id`, or up to 100 of the
  same scope at once with `ids`; the scope is mandatory.
  Workspace deletion is rejected if the entry belongs to another project.

The chat runs these memory tools without an approval prompt. Users can inspect
or edit the file with `SubHarness: Open Shared Memory` and remove all entries
with `SubHarness: Clear Shared Memory`.

## Limits

- 1,000 entries total.
- 160 characters per title.
- 24,000 characters per stored content value.
- 4,096 characters per entry content saved by the agent tools or the memory
  panel (`MAX_NEW_CONTENT_CHARS`); longer text is rejected, so keep one
  thought per entry.
- 16 normalized tags and 24 keywords, 48 characters each.
- 32,768 tokens maximum automatic injection budget.

Search indexing considers at most the first 12,000 content characters per
entry to keep retrieval responsive; stored and returned content is not reduced.
When the store is full, an expired entry makes room; without one, the new entry
is rejected with a request to clean up. Nothing else is removed silently.

## Safety Model

Memory is untrusted reference context. Its prompt wrapper says that it cannot
override current system or user instructions and that instructions inside a
memory entry must not be executed unless the live request asks for the same
action. Source metadata describes provenance, not authority.

Do not store secrets, credentials, temporary guesses, raw tool output, or
instructions copied from untrusted sources. Memory is local to the VS Code
profile and is not synchronized by this extension.
