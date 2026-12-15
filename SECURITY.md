# Security Policy

## Supported Versions

The extension is distributed as VSIX packages from GitHub Releases for Windows
x64, macOS (arm64, x64) and Linux (x64, arm64); a VS Code Marketplace listing
is planned. CI runs the tests with VS Code 1.131 and 1.143 on Windows, macOS
and Linux. Only the latest release is supported.

| Release | Supported |
| ------- | --------- |
| latest  | ✅        |
| older   | ❌        |

## Reporting a Vulnerability

Do **not** open a public issue for a security vulnerability.

Report it privately to the repository owner:

- GitHub: open a new issue and select the **"Security vulnerability"** template
  (it marks the report to be handled privately), or
- email the maintainer (see the repository owner profile for contact details).

Please include:

1. The affected version (the installed VSIX file name, for example
   `llama-vscode-chat-v<version>-win32-x64.vsix`).
2. Steps to reproduce.
3. Impact (what an attacker can do).
4. Any logs, redacting secrets and personal data first.

You will receive an acknowledgment within 5 business days, and a status update
within 30 days. When the fix ships, the reporter is credited in the release
notes unless they ask not to be.

## What We Consider a Vulnerability

- Leakage of API keys, subscription tokens, or SecretStorage values into logs,
  UI, or the VSIX package.
- Remote code execution through model output, tool calls, or webview content.
- SSRF through user-configured endpoints (custom API profiles, local servers).
- Crash-loops or context-exhaustion paths that persist across restarts.
- Remote access without the user turning Remote on, or a relay that can read
  chat content or act for a device without a signed trust chain.

## Security Model (How Secrets Are Handled)

- API keys are stored in VS Code SecretStorage (`context.secrets`), never in
  settings files, logs, or the VSIX package.
- Authorization headers are redacted from logs.
- The extension never reads ChatGPT/Claude credential files; those runtimes
  own their authentication.
- Approval rules (`llamacpp.chat.dangerousCommands` and
  `llamacpp.chat.alwaysAllow`) are read from user settings only: a workspace's
  `.vscode/settings.json` cannot weaken or empty them.
- Claude tools are restricted to the SDK MCP server allowlist (`mcp__vscode__*`);
  Codex internal action items are denied. Both execute actions only through the
  SubHarness chat's tool cards and approvals.
- Remote is off by default (`llamacpp.remote.enabled`, user setting only) and
  opens no network connection while off. Each device has its own Ed25519
  (signing) and X25519 (encryption) keys kept in VS Code SecretStorage; devices
  trust each other through signed endorsements and a comparison code, not the
  relay. Chats and saved copies travel encrypted with AES-256-GCM; the relay at
  `remote.nodividin.ee` sees ciphertext, blob sizes and connection metadata,
  never chat content.
