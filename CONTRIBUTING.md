# Contributing to CodeAtlas

Start with the [Starfall demo](README.md#try-the-demo-from-source). A regular Git clone is enough to test browsing. You only need a GitHub account when testing authenticated workflows.

## Local checks

Use Git, Node.js 24 and the .NET SDK in [global.json](global.json). Run from the repository root.

```sh
npm ci
npm run check
npm run test:ui
```

`npm run check` runs repository and export checks, lint and type checks, quick tests, then the backend suites. The browser tests use Microsoft Edge on Windows. For another Chromium installation, set `CODEATLAS_CHROMIUM` to its executable path.

| Task | Command |
| --- | --- |
| Check the optional navigation skill with Python 3 and a Release build | `node tests/agent-navigation.mjs bin/Release/net10.0/CodeAtlas.dll` |
| Run quick tests, including all `tests/*.test.mjs` files | `npm run test:quick` |
| List suites | `npm run test:backend -- --list` or `npm run test:ui -- --list` |
| Check CLI and review scheduling | `npm run test:backend -- agent revision-pool review-queue` |
| Run the offline browser checks from pull requests | `node scripts/checks.mjs smoke` |
| Reuse a built backend for one browser suite | `npm run test:ui -- --dll .atlas/test-backend/CodeAtlas.dll review-return` |

The [runner](scripts/checks.mjs) builds the backend once when needed. Omit `--dll` after changing backend code. Each profile stops at the first failure and reports suite timings in the terminal and GitHub Actions summary. The Windows desktop workflow runs the full browser profile.

- **Backend** starts in [src/Program.cs](src/Program.cs). The project file stays at the root so the usual build commands keep working. Compare changes with a full build and a warm cache. See [benchmarks](docs/performance.md).
  - [Indexing](src/Indexing) contains Roslyn analysis and index publication. [Unity](src/Unity) resolves assemblies and [Storage](src/Storage) owns snapshots and deltas.
  - [Git](src/Git) handles local repositories and worktrees. [GitHub](src/GitHub) talks to GitHub. [Reviews](src/Reviews) serves PRs, commits and local discussions.
  - [Agent](src/Agent) implements CLI commands and graph queries. [Hosting](src/Hosting), [Desktop](src/Desktop) and [Diagnostics](src/Diagnostics) cover configuration, desktop integration and diagnostic reports.
- **Web UI** lives in `wwwroot`. Change source modules rather than generated files under `wwwroot/vendor`. Rebuild Markdown dependencies with `npm run assets:markdown`. Test keyboard navigation and narrow windows.
- **Desktop** uses Rust and Tauri. Install the stable Rust toolchain and native build tools. Windows requires the MSVC C++ workload, Windows SDK and WebView2. On macOS use Xcode command line tools. Run `npm run desktop:prepare`, then `cargo test --locked --manifest-path desktop/Cargo.toml --features custom-protocol` and `node tests/launcher-acl.mjs`. To launch the app run `npm run desktop:dev`.

## Reviewing a source snapshot

Run `npm run source:export` at the root of a clean checkout with Git supporting `git archive --mtime`. This runs the repository checks and writes a local ZIP and SHA-256 file under `.atlas/public-audit/`. It exports the committed tree without Git history, untracked files or ignored caches. Existing files with different contents are preserved. No installation of npm dependencies is required.

Review the extracted files and scan them separately before sharing. Check ownership, examples, screenshots, notices, configuration and upstream URLs. The export does not redact tracked data or review the repository's earlier commits, GitHub assets or logs. See the [distribution checklist](roadmap.md#public-distribution-and-maintenance) and [desktop verification](desktop/DISTRIBUTION.md#choosing-a-workflow).

## Pull requests

1. Create a branch and keep each change focused. Use English for source comments and UI text. Keep multilingual test fixtures where they verify Unicode behavior.
2. Add a regression test using a temporary repository or the included sample. Use fictional names, commit messages and addresses such as `author@example.invalid`. Avoid network calls and live PR comments in tests.
3. Describe the user-visible change, commands run and platforms tested. Include before and after numbers for performance changes, along with revision, cache state, file count, worker count and peak memory.
4. Exclude credentials, local paths, diagnostics archives, private project metadata, Unity binaries and caches. Check screenshots for account names and repository details. For sensitive reports follow [SECURITY.md](SECURITY.md).

Changes are reviewed under the [MIT license](LICENSE). Keep license notices for third-party code and assets. Only maintainers prepare releases.
