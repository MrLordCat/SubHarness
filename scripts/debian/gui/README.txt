Debian GUI / SubHarness manual verification

VS Code starts from a user-owned application folder.
SubHarness is NOT installed automatically.

1. In VS Code, open Extensions.
2. Open the ... menu, choose "Install from VSIX...".
3. Select the newest Linux x64 VSIX in /packages
   (llama-vscode-chat-v<version>-linux-x64.vsix).
4. Run "Developer: Reload Window".
5. Open the SubHarness chat in the secondary side bar. The SubHarness icon in
   the activity bar opens Quick Access.

Firefox is available for account sign-in. This environment has its own accounts,
settings and extension storage. Windows credentials are not mounted.

Desktop launchers:
- VS Code (user-owned): application files are writable by UID 1000.
- VS Code (system-owned): /opt/vscode-system belongs to root.
  Installations share extensions but use separate settings/profile directories.

The host browser opens http://127.0.0.1:6080/vnc.html?autoconnect=true&resize=scale.
The Docker port should be bound to 127.0.0.1 only.
Use the noVNC clipboard panel to paste text. Alt+Shift switches US/Russian layout.
Files, settings and extensions under /home/node persist in the GUI Docker volume.
