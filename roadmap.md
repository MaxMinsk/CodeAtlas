# CodeAtlas roadmap

The desktop app is the current priority. CodeAtlas is public under the MIT license. The main branch can contain features that are not yet in the [latest release](https://github.com/MaxMinsk/CodeAtlas/releases/latest).

## Review usability · 0.14.0

- [x] Keep verified file marks across PR pushes. Filter **Updated** files in PRs and local changes.
- [x] Resume the last local file and scroll position after restarting. Show the working tree file count on the **Changes** tab.
- [x] Show indexing work, reuse and elapsed time from the status indicator.
- [x] Prepare Impact in the background, offer a retry and keep the current line in place while local analysis finishes.
- [x] Distinguish private PR drafts from confirmed saves and keep them separate from GitHub drafts.
- [x] Show the pinned Code revision and Changes checkout in Projects. Make C#, Unity and Text only explicit choices.
- [x] Distinguish file marks from whole review snapshots. Confirm the file count, untracked files and remaining review work.
- [x] Offer to search changed files after an empty Code search. Open the matching line and preserve the original search.

## Local indexing · in progress

- [x] Measure **Changes** with Code on both the checkout and a different branch. Keep a [repeatable benchmark](docs/performance.md#local-changes) for edits, Staged, switching back and restarting.
- [x] Reuse a compatible committed graph and disk snapshots when the checked-out HEAD differs from Code. Check declarations, calls and usages against a full build.
- [x] Keep separate working tree and staged revisions. Overlap Git discovery and avoid redundant reads while still checking freshness.
- [ ] Measure startup, warm edits and peak memory on a large Apple Silicon checkout with Bee. Separate Git discovery, Roslyn work, cache I/O and time blocked by the UI.

## Review responsiveness · 0.13.1

- [x] Load nearby PR diffs and symbols in the scroll direction, keep the last file in view and place tests last in both layouts.
- [x] Expand unchanged context in local diffs while indexing progresses. Show the current stage and elapsed time.
- [x] Focus unfinished drafts and clarify how to reply to an agent locally.

## Local discussions and GitHub reviews · 0.13.0

- [x] Join **Code** and **Changes** discussions in local storage. Show line markers, unread replies and earlier threads.
- [x] Return unanswered questions by default. Move quiet threads to history after 24 hours and reopen on a user reply. Keep [history](docs/agent.md#inspect-work-in-progress) optional.
- [x] Publish **Approve** and **Request changes** for a specific GitHub PR revision after checking the review account and head.
- [x] Focus the [Codex skill](skills/codeatlas/SKILL.md) on showing changes, checking local comments, finding an entry point and opening a project.

### Reviewing large pull requests

- [x] Filter files by discussion source and navigate unanswered questions and unread replies.
- [x] Start a private question from selected diff lines. Copy original file or hunk patches without discussions.
- [x] Show unviewed files, unpublished drafts and pending questions before submitting a review.
- [x] Configure auto-collapse masks by project and resume a review across Desktop restarts.

### Private PR questions

- [x] Keep **GitHub** as the default when available. Offer **Ask agent** in PRs and Code. Save questions and excerpts locally with their worktree, PR, revision, side and line range.
- [x] Teach the skill to [answer on request](docs/agent.md#private-pr-questions), disambiguate PRs and use the pinned code. Guard against duplicate or stale replies.
- [x] Show unread answers and private follow-ups. Mark changed revisions **Outdated** and keep answers available outside the patch.
- [x] Prepare an editable GitHub draft from a selected answer on a current line. Require explicit publication.

## Optional navigation and diagnostics · 0.12.0

**Maintenance only.** Keep the existing skill, CLI and graph navigation available. Agents can use ordinary source tools throughout a task. No mandatory Atlas calls, new agent features or further adoption trials are planned.

- [x] Simplify the [bundled skill](skills/codeatlas/SKILL.md). Make committed navigation optional and reserve local indexing, impact and review actions for explicit requests.
- [x] Reuse the current file's syntax tree when resolving repeated method names. Cover escaped identifiers and overloads.
- [x] Include bounded CLI, navigation and API failure records in the diagnostics ZIP.
- [x] Measure [navigation reliability](docs/navigation-trial.md) on macOS. All 200 lookups succeeded. Median latency was 307 ms at idle and 341 ms alongside Git searches.
- [x] Complete the read-only trial across five tasks and ten pairs. Hydrogen Medium made zero voluntary Atlas calls. The trial measured uptake and leaves the benefit of graph answers unknown.

## Incremental review and agent efficiency · 0.11.0

- [x] Measure [contract changes](docs/performance.md#local-contract-changes), verify concurrent requests and cold-build parity, and reuse unchanged syntax trees while rebinding consumers.
- [ ] Profile semantic binding and Git discovery on large overlays. Trace the invalidation path per assembly before changing the dependency boundary.
- [x] Combine changes, old and new signatures, callers and test candidates in one paged [agent check](docs/agent.md#one-final-check).
- [x] Share [test profiles](CONTRIBUTING.md#local-checks) between local runs and CI. Run offline review UI checks on pull requests and verify toolbar alignment across workspace sizes.
- [x] Isolate CLI option validation and review retention rules. Cover conflicting flags, memory thresholds, active readers and eviction order.
- [x] Preserve the scroll position in Commits when details arrive late. Cover dragging the separator after scrolling.
- [x] Rebind a small batch of method edits across Unity assemblies. Verify fresh graph parity, cached deltas and fallback for mixed edits. [Batch measurements](docs/performance.md#editing-several-method-bodies)
- [x] Add opt-in [table output](docs/agent.md#spend-fewer-tokens-on-graph-results) to the agent CLI. Compare response sizes and verify paths, roles, coverage and page cursors.
- [x] Separate Git blob reading, Unity compilation planning and incremental file selection. Exercise malformed Git streams, cycles, inactive dependencies and symbol ID changes across edits.

## Agent field feedback · 0.10.0

- [x] Add Index health and Agent activity to Backend statistics, including filters and source navigation.
- [x] Install or update the Codex skill and verify the bundled CLI from Desktop settings.
- [x] Highlight unread local replies, jump to the next reply and acknowledge it without resolving the thread.

- [x] Separate possible interface consumers from exact impact, page ambiguous candidates and support normalized caller and test results.
- [x] Reuse explicit local snapshots, verify checkout identity and expose per-stage timings, coverage and anonymous desktop diagnostics.

## Local review with an agent · 0.9.0

An agent starts a branch in a worktree. Open that checkout from **Projects**, review its edits before a push, leave line comments and hand the agent one path to read. The entire flow should work offline.

### Projects

Keep one list. Move up to three recently changed checkouts to the top without duplicating them. Reuse the branch column for the actual local branch and keep the folder underneath the name.

```text
Recent projects                              Last change
Starfall         ⎇ feature/save-game    4 files     2m ago
  ~/work/starfall-agent
Starfall         ⎇ develop                         45m ago
  ~/work/starfall
Handbook         ⎇ main                             2d ago
  ~/work/handbook
```

- [x] Discover linked worktrees of known projects. Resolve each checkout's branch independently, with a short SHA for detached HEAD. Search by folder or branch. Show the saved Code target in a tooltip when it differs.
- [x] Rank up to three checkouts by modified file and commit timestamps over the last seven days. Ignore fetches, ignored files and app launches. Use last opened as a fallback when activity is unknown. Read cached rows immediately, refresh Git status in the background and keep rows still during interaction. Skip unavailable folders without blocking the list.
- [x] Make the changed-file count a shortcut to **Local changes**. Hide it on clean rows. Default new local projects to **Follow checkout** and let each project opt out. Preserve existing pinned targets such as `origin/develop`. Never switch the user's Git branch.

### Local changes

- [x] Put **Local changes** next to **Code**. Open on the selected worktree's current branch. Reuse the review file tree, unified and split diffs, full-file context and line comments. Start with **All edits** (HEAD to disk), with separate **Staged** and **Unstaged** views. Include untracked files, renames and deletions. Exclude ignored files and avoid reading through symlinks outside the worktree.
- [x] Add **Branch changes** for agents that commit while working. Compare from the merge base with a selectable target through the working tree, including local commits. Show the base and head explicitly. Keep local review usable when no upstream exists.
- [x] Refresh after filesystem events or manually. Reconcile every 90 seconds and fall back to a 15-second interval without a watcher. Preserve selection, scroll and drafts. If HEAD or the branch changes, show what changed before moving the review. Never stage, stash, commit or push.
- [x] Establish a local review baseline on Windows with 42,123 synthetic C# files in 422 folders, two edits and one untracked file. After one warm-up, the five-run medians were 1,114 ms for launcher discovery, 1,005 ms for the file list and 297 ms for a single patch. These timings exclude rendering.
- [x] Navigate the current side of local C# diffs with the local graph. Persist viewed files across sessions and clear stale marks. Show changed symbols, callers, assemblies and suggested tests in Impact and via `impact --changed`.
- [x] Coalesce filesystem events and measure idle refresh cost on the synthetic Windows fixture. Across nine warm runs, the median notification check was 1.79 ms and a full list took 680 ms. Repeat on a production checkout on macOS.
- [x] Save a checkpoint per checkout and branch, compare subsequent changes with the last review and compute impact against that checkpoint.

### Hand off comments

- [x] Store comments in local app data by repository, worktree and review ID. Record the branch, base and head SHA, file path, diff side, line range, content hash and nearby lines. Reattach only when the match is unique. Keep ambiguous notes visible as **Outdated**. Never send local comments to GitHub.
- [x] **Copy for agent** exports open comments to a versioned Markdown snapshot under the worktree's Git metadata directory, resolved with `git rev-parse --absolute-git-dir`. Keep the file out of commits and the changes list. Include relative paths, line ranges, small excerpts, stable comment IDs and review revision. Preview the export and omit unrelated files and diffs.
- [x] Copy a ready-to-paste request with the absolute path, e.g. “Read the review in `<path>/review-42.md`. Check that this is the right checkout and the lines still match. Address each open comment and report by ID.” No running server or login required. Offer **Copy as text** for sandboxed or remote agents. Keep resolution under the reviewer's control.
- [x] Test two worktrees on different branches, a clean checkout with local commits, staged and unstaged edits in one file, renames, a new commit mid-review and an agent moving the commented lines. Verify the handoff survives closing CodeAtlas and leaves Git status unchanged.

## Agent tools and checkout updates · 0.9.0

- [x] Use the [agent CLI](docs/agent.md) and [skill](skills/codeatlas/SKILL.md) to open the desktop project, file range, local patch, PR, commit or assembly. Query the running Roslyn graph or warm the disk cache. Keep local comments and working tree diffs independent of indexing.
- [x] Offer an explicit upstream fast-forward in Code for a clean, checked-out branch. Keep the agent commands read-only with respect to Git.
- [x] Reuse the PR scroll and file layout controls in local review. Show outdated discussions, accept local agent replies and include them in the handoff.
- [x] Build an on-demand local graph over HEAD. Support `changed-symbols`, `impact`, `trace` and bounded `context`. Check local and restored results against an independent committed build.
- [x] Compare two agents on one controlled C# refactor. Both recovered the four-edge path and all seven callers. Warm graph access took 6 commands versus 16. The initial graph output was larger, prompting qualified lookup and compact edge output. Repeat on more tasks before generalizing.
- [ ] Compare two indexed revisions for API and dependency changes. Benchmark compact responses against full file reads before adding an MCP adapter.

## Indexing performance

- [x] Time Git preparation, declarations, references and cache reads and writes. Measure CPU, peak process memory and time to the first semantic file separately from result verification.
- [x] Compare syntax batches, Roslyn concurrent builds, retaining semantic models and parallel file analysis with 1, 2, 4 and 8 workers. Preserve the order of symbols and graph edges.
- [x] Benchmark 420 assemblies and revision switching. Check that changing a file in one leaf assembly reuses the other 419 assemblies.
- [x] Compare per-file diagnostics with shared declarations and whole-compilation diagnostics on 500, 1,000, 2,000 and 4,000 files, including missing dependencies. Use assembly diagnostics after token publication from 2,000 files. [Measurements and commands](docs/performance.md)
- [x] Compare independent assembly scheduling with parallelism inside assemblies under a shared worker budget. Check cross-assembly references and stable diagnostic order.
- [x] Compare pipelined Git reads and parsing with the existing streaming pass. Retain the current stream after measuring three layouts.
- [x] Measure bounded Roslyn model retention. Keep per-pass models after testing limits of 128 and 512. Isolate graph writes and parallelize files during incremental Unity updates. [Review measurements](docs/performance.md#incremental-unity-reviews)
- [x] Measure [a single method edit](docs/performance.md#editing-a-method-body) with and without a ready PR preview. Rebind one file when declarations are unchanged. Reuse a matching compilation when available and compare with a fresh graph and a disk-restored delta.
- [ ] Profile remaining Git, parsing, diagnostic and merge costs separately on real projects. Validate the batch limit against real Unity reviews.
- [ ] On a production-size Apple Silicon project, measure cold, warm and recovered caches with 1, 2, 4 and 8 workers. Include search latency during indexing, concurrent PRs, memory pressure and return trips from Code to Review.

## Public distribution and maintenance

### Ownership and distribution

- [x] Add the MIT license, package metadata and [third-party notice index](THIRD_PARTY_NOTICES.md). Include installed runtime notices and a target-specific Rust dependency inventory in desktop staging.
- [x] Automate [local distribution checks](desktop/DISTRIBUTION.md#choosing-a-workflow) on Windows x64 and macOS arm64. Verify staged and installed resources, licenses, runtime notices and backend recovery without release credentials or uploads.
- [ ] Confirm the copyright attribution, code ownership, sample content, logo and rights to redistribute all bundled components with the owner. Review the final Windows and macOS notice files against the installers. Keep Unity DLLs and project caches out of distribution.
- [x] Bundle the [upstream MIT notice](https://github.com/madsmtm/objc2/blob/ee9a7ada2131f5944b8750428e265c15632f2a19/LICENSE-MIT.txt) for the 13 macOS crates from the objc2 project that shipped without a separate license file in their crate archives. The 0.8.0 release notes include the supplement. Added an installed-resource assertion for the next macOS build.

### Privacy and release controls

- [x] Replace private project identifiers in tracked examples and performance notes. Capture the README screenshot from the bundled sample.
- [x] Add CI checks for local home paths, unintended artifacts, source language and local documentation links. Preserve Unicode search, filename and diff fixtures.
- [x] Add a [local source export](CONTRIBUTING.md#reviewing-a-source-snapshot) from a clean Git tree with a checksum, plus tests for ignored files, metadata and overwrite protection.
- [x] Scan locally available Git history with Gitleaks and review identifiers. Review release descriptions and issue counts. The scan did not flag credentials. Older commits still contain internal project names.
- [x] Keep the existing Git history for review and replace the remaining team labels in Markdown and hover fixtures with fictional examples.
- [x] Reviewed visible refs, author metadata, release descriptions, artifact names, issue counts and Actions logs before publication. Scanned 82 commits and 38 nonempty run logs. The owner accepted historical sample names. This did not include a binary audit of every legacy installer.
- [x] Run pull request checks with read-only permissions and no signing jobs. Restrict packaging to main or matching version tags on main history in the upstream repository. Create draft releases only on tags, independent of visibility.
- [x] Protect `main` against force pushes and deletion. Reserve direct pushes and creation of `v*` tags for the owner. Block changes and deletion of existing release tags for everyone. [Release workflow](desktop/DISTRIBUTION.md#preparing-a-release)
- [ ] Confirm signing permissions, a private reporting channel and the final public release process on GitHub. Exercise a fork PR with no repository secrets.

### Documentation and verification

- [x] Provide an English [README](README.md), [contribution guide](CONTRIBUTING.md), [security policy](SECURITY.md), benchmarks and roadmap. Document setup, Unity limitations, diagnostics and local storage.
- [x] Provide English and Russian detailed guides. Check tracked link targets, case and heading anchors. Add issue and PR templates that keep private data out of reports.
- [x] Automate demo startup, unit tests and backend staging from the exported source ZIP on both target platforms.
- [ ] Walk through the remaining interactive guide examples with fresh desktop profiles, including multiple accounts, reference packs and manual upgrades.
- [x] Omit authorization headers for anonymous GitHub release downloads and preserve explicit account selection.
- [x] Test platform-specific updater pairs, draft and prerelease exclusion, pinned versions, size limits and download digests with synthetic GitHub metadata.
- [ ] Verify native first launch and a signed update on Windows x64 and macOS arm64. Test public downloads without a GitHub account, plus separate access to private project repositories.
- [x] Opened the repository with owner approval. Verified an anonymous clone, both README images, all eight 0.8.0 release assets and signed package downloads through the updater for Windows and Apple Silicon without a GitHub login.

## Maintainability

- [x] Cover snapshot and hint encoding, delta reuse and semantic comparison with unit tests. Preserve compatibility with 0.7.0 cache data.
- [x] Separate desktop editor calls and review assembly selection from the main UI modules. Handle cancellation on fast navigation.
- [x] Separate Git patch parsing, line coordinates, blame resolution and counts from diff rendering. Test deleted lines, metadata, empty ranges and ambiguous blame matches.
- [x] Verify theme synchronization between launcher and editor on focus. Retry failed native reads and ignore late replies after a newer choice.
- [x] Test reopening a cached project after terminating its isolated backend. The Windows test recovered the same revision on the same port with a cache hit.
- [ ] Exercise native window recovery and unsent draft retention on Windows and macOS.
- [ ] Continue extracting Git, Unity and indexing responsibilities into independently tested components.
- [ ] Revisit [centralized indexing and GitHub sign-in](docs/studio.md) after stabilizing local workflows.

## Delivered in 0.8.0

- Parallelize C# analysis, batch diagnostics on large compilations and schedule independent Unity assemblies together.
- Rebind eligible method edits in one file, reuse cached compilation inputs and preserve navigation order across review deltas. [Measurements](docs/performance.md#editing-a-method-body)
- Resize the commit list. Drag assemblies with live layout updates, distinguish dependents from dependencies and customize hidden assembly prefixes.
- Improve theme synchronization, update package selection and distribution checks. Provide English and Russian reference guides.

## Delivered in 0.7.0

- Reconstruct Unity assembly graphs from Git, expose missing dependencies and compare with Bee on the same revision. [Validation notes](docs/benchmarks.ru.md)
- Explore the assembly map and open assembly definitions. Browse commit lanes and jump to assemblies at the selected SHA. Switch between Indigo, Graphite and Rider.
- Separate Git and GitHub limits, improve timeout diagnostics, coordinate disk cache writes and validate revision paths, blame dates and cached hint IDs.
- Add .NET, Rust, lint and JS tests for main and pull requests. Exercise the packaged Apple Silicon backend in CI.
