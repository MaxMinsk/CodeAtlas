# Indexing and caching

[Russian version](indexing.ru.md)

[Overview](../README.md) · [Development](development.md) · [Benchmarks](performance.md)

## First run

Start at the Git root, even if the Unity project is nested. Keep packages and tests in scope to resolve their connections.

```sh
REPO="$HOME/Work/MyGame"
./atlas "$REPO" --ref origin/develop --unity-auto --watch 30
```

The server reads the Git tree, gathers declarations and resolves references. You can browse files, use Blame and search filenames before semantic analysis finishes. Each stage has its own counters. Open **Backend statistics** for the revision, time, memory, cache status and per-stage progress. Filter the browser console by `[CodeAtlas]` for progress observed while the page is open.

One missing reference can produce thousands of errors. Open **Roslyn diagnostics** to inspect a group and its example locations. Check **Backend statistics → Unity** for the source of references, DLL count and unresolved dependencies before investigating individual errors.

## How Unity assemblies are built

CodeAtlas reads `.asmdef`, `.asmdef.meta` and `.asmref` at the selected SHA. References can use names or GUIDs. The nearest assembly definition or reference assigns files to an assembly. Open these files as JSON from **Solution** or **Search Everywhere → Files** during indexing.

### External dependencies

In Desktop select **Analysis mode → Unity** and leave **Unity references folder** empty for automatic detection. The CLI equivalent is `--unity-auto`.

| Available inputs | How CodeAtlas resolves symbols |
| --- | --- |
| Matching Bee data | Read compiler options and references from local Editor response files. |
| Automatic mode without Bee | Reconstruct settings from Git. Look for matching Editor modules, cached package DLLs, local packages and Editor templates. |
| Git-only mode with `--unity` | Use source, tracked DLLs and standard .NET references. Unity and package types may remain unresolved. |

Without Bee the approximation targets the Editor and Standalone on the host OS. Project settings, the Editor version and the package manifest and lockfile inform the profile. A manifest alone cannot supply missing compiled types. Platform selection, constraints, version defines, generated code and import rules can differ from a real Unity build.

To prime the external dependency cache, open a trusted imported copy with matching lockfiles, `Library/ScriptAssemblies` and `Library/PackageCache` in automatic mode. Compatible clones can reuse DLLs in `unity-packages` when Editor version, platform and package inputs match. `--no-cache` disables this cache. Project sources in Git take precedence over compiled copies.

To select a local profile explicitly, point at the directory containing Assets, ProjectSettings and Library.

```sh
PROJECT="$REPO"  # or "$REPO/Game" for a nested project
./atlas "$REPO" --ref HEAD --unity-refs "$PROJECT"
```

Unity creates its Bee cache during builds. CodeAtlas reads defines and DLL references from `.rsp` files under `Library/Bee/artifacts` in Editor directories ending in `E.dag`, `EDbg.dag` or `ERel.dag`. It skips `.dll.mvfrm.rsp`. Check the selected suffix in Unity statistics or `summary.txt` in a diagnostics ZIP. These options may be stale if the local build used a different branch. For missing UnityEngine symbols, compare the installed Editor with `ProjectSettings/ProjectVersion.txt`. Automatic detection checks standard Unity Hub locations. CodeAtlas does not launch Unity, analyzers or source generators.

### Portable reference pack

On a trusted machine with an imported project, export to a **new directory outside the repository**. Export exits without starting the server.

```sh
PACK="$HOME/Library/Caches/CodeAtlas/MyGame-refs-v1"
./atlas "$REPO" --ref HEAD --unity-refs "$PROJECT" --export-unity-refs "$PACK"
```

Copy the folder privately to the backend host if redistribution is permitted. Set `PACK` to the destination there. The host can run without Unity or Library.

```sh
./atlas "$REPO" --ref origin/develop --unity-refs "$PACK" --watch 30
```

The pack contains `unity-references.json` and external managed DLLs. CodeAtlas checks each DLL's SHA-256 against the unsigned manifest. Use only trusted packs. New assemblies without a profile fall back with a warning. Regenerate after changing Unity, platform, packages or compile settings and restart the backend.

### Assembly map

Open **Assemblies** (Alt+6), click an assembly beside Blame or choose **Solution → Assembly graph**. The map follows the active snapshot.

- **All** sizes nodes by C# line count. Press / to search. Select a node to inspect missing dependencies or open its definition.
- **Constellations** groups feature paths and shared names. For example, `Assets/Features/Chat` becomes **Features.Chat**.
- **Neighbors** shows direct connections. **Runtime**, **Editor** and **Tests** classify by name and path.
- **Ignore Common +2** hides `Common.`, `Zenject` and `UniTask` prefixes by default. Edit them in **Project settings → Assemblies**. Search can reveal a hidden assembly.

Bright turquoise edges point to dependencies. Dimmer purple edges come from consumers.

## Updating the index

`--watch 30` checks the local ref every 30 seconds. Remote-tracking refs need a fetch. [Branch controls](git.md#which-revision-am-i-reading)

- **Cached index** restores a compatible snapshot. **Code unchanged** updates history and SHA without analyzing the same source again.
- **Incremental index** parses changed C# files and analyzes their assemblies. Roslyn compares declarations. Changes to signatures, constants, default arguments, file membership or ambiguous inputs can invalidate direct and indirect consumers.
- **Full index** builds the initial snapshot. Configuration, active assemblies or environment changes can require another full pass. Plain C# without Unity uses a full pass on a cache miss at a new SHA.

### Method edits

For changes to method bodies in up to 16 existing C# files, CodeAtlas can rebind only those files across multiple Unity assemblies. All files remain visible to Roslyn. A matching in-memory compilation can reuse unchanged syntax trees. When a dependency also changed, CodeAtlas builds a new consumer compilation to keep source locations accurate. A disk-only base can reuse navigation data while rebuilding compiler inputs.

**Backend statistics** shows how many files were analyzed and reused across the affected assemblies. If any edit changes a declaration, involves a partial type, adds or removes a file or has syntax errors, CodeAtlas applies assembly-level checks to the batch. This also applies to configuration changes and previously failing assemblies. Downstream assemblies can still be skipped when the API is unchanged.

### Review and history deltas

The base is the selected branch snapshot. Changes between it and a PR head can include work added to develop since the PR branched off. This set can be larger than the visible PR diff. The server reuses unchanged source and assembly data and updates incoming references from changed files. Assembly configuration edits require comparing ownership, dependencies, parse options and external references. Incompatible profiles, cycles or widespread changes may force a full analysis.

Opening a revision shows Git text first. Leaving a diff keeps started work running while the project remains open. Up to four revisions can be in progress, with one Roslyn build at a time and priority for the selected waiting review. The server normally keeps the base and up to three ready revisions in memory. Memory pressure can reduce this limit. The tab separately caches up to 12 recent PR diffs for up to five minutes, scoped to project and account.

**Backend statistics → Review delta** shows the base SHA and delta size. `review-deltas` has a shared **5 GB** budget (5,000,000,000 bytes) for `.delta` files across repositories and profiles in the same cache. Older deltas are evicted on write. Full snapshots, temporary files, external packages and `review-objects` use additional space.

## Large repositories and worker limits

Full indexing shares a worker budget across small independent assemblies of up to 12 files and batches within assemblies. Incremental branch and review updates use the same limit for files within each rebuilt assembly. Workers collect edges using the revision's symbol IDs. A sequential merge applies them in file order and keeps the base graph available to readers.

The default is half the logical CPUs, clamped to 1–4. Use `--index-workers N` (1–16) per index. From 2,000 files, an assembly can publish highlighting before whole-compilation diagnostics. Changing worker count does not invalidate a cache.

- Use `--text-only` for text, tree and Blame or `--benchmark` to measure without serving the UI.
- Repeat `--include` and `--exclude` for case-sensitive paths relative to the Git root. Filtering may drop dependencies.
- Binary files, LFS pointers and files over 1,024 KiB are skipped. Adjust with `--max-kib 2048`. Submodules are not traversed.
- Plain C# treats the selection as one assembly without evaluating MSBuild or restoring packages. Pass `--define A,B` and repeat `--dll /path/to/Library.dll` for extra references. Inactive regions remain searchable as text.

## Storage and privacy

**Snapshots contain source, paths, diagnostics and relationships.** Keep caches private. The default root is `~/Library/Caches/CodeAtlas` on macOS and `%LOCALAPPDATA%\CodeAtlas` on Windows. Override with `--cache-dir` or disable with `--no-cache`.

Keys account for the clone, SHA, mode, filters, size limit, defines, DLL content and compiler, runtime and format versions. The backend keeps the last three written snapshots per main profile, writes atomically and checks integrity on read. If storage fails, the ready index remains in memory. Allow space for old and new snapshots during refresh.
