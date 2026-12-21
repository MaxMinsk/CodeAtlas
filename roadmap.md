# CodeAtlas roadmap

The desktop app is the current priority. The repository stays private until the owner approves a separate visibility change. Preparing a build, signing a package and publishing a release are separate actions.

## Indexing performance

- [x] Time Git preparation, declarations, references and cache reads and writes. Measure CPU, peak process memory and time to the first semantic file separately from result verification.
- [x] Compare syntax batches, Roslyn concurrent builds, retaining semantic models and parallel file analysis with 1, 2, 4 and 8 workers. Preserve the order of symbols and graph edges.
- [x] Benchmark 420 assemblies and revision switching. Check that changing a file in one leaf assembly reuses the other 419 assemblies.
- [x] Compare per-file diagnostics with shared declarations and whole-compilation diagnostics on 500, 1,000, 2,000 and 4,000 files, including missing dependencies. Use assembly diagnostics after token publication from 2,000 files. [Measurements and commands](PERFORMANCE.md)
- [x] Compare independent assembly scheduling with parallelism inside assemblies under a shared worker budget. Check cross-assembly references and stable diagnostic order.
- [x] Compare pipelined Git reads and parsing with the existing streaming pass. Retain the current stream after measuring three layouts.
- [x] Measure bounded Roslyn model retention. Keep per-pass models after testing limits of 128 and 512. Isolate graph writes and parallelize files during incremental Unity updates. [Review measurements](PERFORMANCE.md#incremental-unity-reviews)
- [x] Measure [a single method edit](PERFORMANCE.md#editing-a-method-body) with and without a ready PR preview. Rebind one file when declarations are unchanged. Reuse a matching compilation when available and compare with a fresh graph and a disk-restored delta.
- [ ] Profile remaining Git, parsing, diagnostic and merge costs separately on real projects. Evaluate small groups of body-only edits across files, retaining assembly-wide checks for ambiguous cases.
- [ ] On a production-size Apple Silicon project, measure cold, warm and recovered caches with 1, 2, 4 and 8 workers. Include search latency during indexing, concurrent PRs, memory pressure and return trips from Code to Review.

## Preparing for public access

### Ownership and distribution

- [x] Add the MIT license, package metadata and [third-party notice index](THIRD_PARTY_NOTICES.md). Include installed runtime notices and a target-specific Rust dependency inventory in desktop staging.
- [x] Automate [local distribution checks](desktop/DISTRIBUTION.md#choosing-a-workflow) on Windows x64 and macOS arm64. Verify staged and installed resources, licenses, runtime notices and backend recovery without release credentials or uploads.
- [ ] Confirm the copyright attribution, code ownership, sample content, logo and rights to redistribute all bundled components with the owner. Review the final Windows and macOS notice files against the installers. Keep Unity DLLs and project caches out of distribution.

### Privacy and release controls

- [x] Replace private project identifiers in tracked examples and performance notes. Capture the README screenshot from the bundled sample.
- [x] Add CI checks for local home paths, unintended artifacts, source language and local documentation links. Preserve Unicode search, filename and diff fixtures.
- [x] Add a [local source export](CONTRIBUTING.md#reviewing-a-source-snapshot) from a clean Git tree with a checksum, plus tests for ignored files, metadata and overwrite protection.
- [x] Scan locally available Git history with Gitleaks and review identifiers. Review release descriptions and issue counts. The scan did not flag credentials. Older commits still contain internal project names.
- [x] Keep the existing Git history for review and replace the remaining team labels in Markdown and hover fixtures with fictional examples.
- [ ] Before changing visibility, review all refs, commit metadata, prior releases and their contents, workflow logs and artifacts, and any issue or PR attachments. Recheck the proposed public tree and its reachable history. Old commits still contain the original examples.
- [x] Run pull request checks with read-only permissions and no signing jobs. Restrict packaging to main or matching version tags on main history in the upstream repository. Create draft releases only on tags, independent of visibility.
- [ ] Confirm branch and tag protections, signing permissions, a private reporting channel and the final public release process on GitHub. Exercise a fork PR with no repository secrets.

### Documentation and verification

- [x] Provide an English [README](README.md), [contribution guide](CONTRIBUTING.md), [security policy](SECURITY.md), benchmarks and roadmap. Document setup, Unity limitations, diagnostics and local storage.
- [x] Provide English and Russian detailed guides. Check tracked link targets, case and heading anchors. Add issue and PR templates that keep private data out of reports.
- [x] Automate demo startup, unit tests and backend staging from the exported source ZIP on both target platforms.
- [ ] Walk through the remaining interactive guide examples with fresh desktop profiles, including multiple accounts, reference packs and manual upgrades.
- [x] Omit authorization headers for anonymous GitHub release downloads and preserve explicit account selection.
- [x] Test platform-specific updater pairs, draft and prerelease exclusion, pinned versions, size limits and download digests with synthetic GitHub metadata.
- [ ] Verify native first launch and a signed update on Windows x64 and macOS arm64. Test public downloads without a GitHub account, plus separate access to private project repositories.
- [ ] Obtain owner approval before opening the repository. Verify public clone, README images and downloads after publication.

## Maintainability

- [x] Cover snapshot and hint encoding, delta reuse and semantic comparison with unit tests. Preserve compatibility with 0.7.0 cache data.
- [x] Separate desktop editor calls and review assembly selection from the main UI modules. Handle cancellation on fast navigation.
- [x] Separate Git patch parsing, line coordinates, blame resolution and counts from diff rendering. Test deleted lines, metadata, empty ranges and ambiguous blame matches.
- [x] Verify theme synchronization between launcher and editor on focus. Retry failed native reads and ignore late replies after a newer choice.
- [x] Test reopening a cached project after terminating its isolated backend. The Windows test recovered the same revision on the same port with a cache hit.
- [ ] Exercise native window recovery and unsent draft retention on Windows and macOS.
- [ ] Continue extracting Git, Unity and indexing responsibilities into independently tested components.
- [ ] Revisit [centralized indexing and GitHub sign-in](STUDIO.md) after stabilizing local workflows.

## Delivered in 0.8.0

- Parallelize C# analysis, batch diagnostics on large compilations and schedule independent Unity assemblies together.
- Rebind eligible method edits in one file, reuse cached compilation inputs and preserve navigation order across review deltas. [Measurements](PERFORMANCE.md#editing-a-method-body)
- Resize the commit list. Drag assemblies with live layout updates, distinguish dependents from dependencies and customize hidden assembly prefixes.
- Improve theme synchronization, update package selection and distribution checks. Provide English and Russian reference guides.

## Delivered in 0.7.0

- Reconstruct Unity assembly graphs from Git, expose missing dependencies and compare with Bee on the same revision. [Validation notes](docs/benchmarks.ru.md)
- Explore the assembly map and open assembly definitions. Browse commit lanes and jump to assemblies at the selected SHA. Switch between Indigo, Graphite and Rider.
- Separate Git and GitHub limits, improve timeout diagnostics, coordinate disk cache writes and validate revision paths, blame dates and cached hint IDs.
- Add .NET, Rust, lint and JS tests for main and pull requests. Exercise the packaged Apple Silicon backend in CI.
