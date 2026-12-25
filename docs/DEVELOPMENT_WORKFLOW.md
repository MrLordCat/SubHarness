# Development and release workflow

CI (`.github/workflows/ci.yml`) runs the metadata checks, lint and the
extension-host tests on every push to main and every pull request: Windows and
Linux on VS Code 1.143.1 (current stable, the default test host) and Linux on
1.131.0 (minimum supported API). Node 22 is used for tooling and the Cursor
SDK. Releases ship one package, Windows x64.

For local verification run `npm run check:metadata`, `npm run lint` and
`npm test` (VS Code 1.143.1, pinned in `.vscode-test.mjs`). To check the
minimum supported host, run `npm test -- --code-version 1.131.0`. Provider,
cache, transport and delegated tool contract suites are part of the full
extension-host test suite. To run a part of it without compiling, use
`node scripts/run-vscode-test.mjs --grep "<suite or test>"`, not
`npx vscode-test`: on Windows every VS Code start takes over `vscode://`
links, and the script gives them back to the installed VS Code after the run,
so a click on a chat notification does not open the test build.
`node scripts/run-vscode-test.mjs --restore-only` repairs the link handler
without running tests.

After deleting or renaming TypeScript sources, run `npm run clean` before
testing. Compilation does not remove old JavaScript files from `out/`, so a
stale compiled test can otherwise exercise a feature that has been removed.

Local development changes increment only the patch version in package.json
and both root entries in package-lock.json. Update README's Current build and
CHANGELOG. Compile, package and install through `code --install-extension`;
verify the installed version and `source: vsix`, then reload the window.
Development patches do not automatically create Git tags or GitHub Releases.
A patch is published only on an explicit request, the same way as a stable
release.

A stable or patch release requires an explicit release request. Prepare the requested
version and docs/RELEASE_NOTES.md before tagging. stable-release.sh, the
explicit tagging/push entry point, runs the full test suite and builds the VSIX
before it tags. The release workflow (`.github/workflows/release.yml`) runs no
tests of its own, since CI tests the same commit on its push to main: it
rejects a mismatching tag, lockfile or release-notes heading, packages
Windows x64 and the Remote web client, and publishes them. Only the release
job has repository write permission.

After publishing, the workflow deletes old releases and their tags with
`scripts/prune-releases.mjs`: x.y.0 of the three newest lines and the two
newest patches of the newest line stay. `npm run prune:local` applies the same
rule to local VSIX files and tags.

CI runs can also be started manually from GitHub Actions. Superseded CI runs
are cancelled; release runs are not cancelled by a newer run. Publishing never
runs for an ordinary CI build.