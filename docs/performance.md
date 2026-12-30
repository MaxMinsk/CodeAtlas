# Indexing performance

The backend indexes committed C# files using Roslyn. It processes bounded batches of files in parallel and merges declarations and edges in file order. The default limit per full index is half the logical CPUs, rounded down and clamped to 1–4. Override it with `--index-workers 1` through `--index-workers 16`. Partial updates that reuse a graph still run sequentially.

## Local changes

The **Changes** view uses the checked-out HEAD even when **Code** shows another branch. Previously that case created a parentless review. It could miss both the primary snapshot cache and incremental binding, then had no committed cache identity for local deltas. The backend now loads or builds a separate committed graph, using the open branch as a seed when compatible. Keeping its symbol IDs independent lets local edits use a single overlay.

Working files and Staged each retain one revision per live HEAD. This can consume more memory when both are open. Reopening a view still reads Git and checks the current contents. A new revision is checked again after indexing. Public API changes, compiler settings, missing baselines and non-Unity projects can still require wider analysis.

### Reproduce the comparison

Build the earlier revision separately, then run from the current checkout. Omit the final argument to test only the current build.

```sh
dotnet build -c Release -o .atlas/current
node tests/local-index.mjs .atlas/current/CodeAtlas.dll 2000 4 /path/to/previous/CodeAtlas.dll
```

The fixture adds two files to the requested number of callers. It starts separate servers for each build, alternates their order, and keeps separate cache directories per build and scenario. It times the local graph preparation request after Code is ready, excluding server startup, diff rendering and Impact queries. Every sample also checks the text, declaration and incoming reference outside the timed interval. The first run per scenario uses an empty cache, later runs reuse the same committed and staged content with distinct working edits.

### Changes preparation

Windows, Release, `DOTNET_PROCESSOR_COUNT=4`, 2,002 C# files across 22 synthetic Unity assemblies. Medians in milliseconds for four paired launches per scenario against revision `0a5d503`. Rows shared by both scenarios combine all eight pairs. Timings include freshness checks. They do not predict the first project index or a specific Mac's performance.

| Request | Before | After | Time saved |
| --- | ---: | ---: | ---: |
| First local edit per process, Code on a different branch | 2,788 | 1,127 | 60% |
| First local edit per process, Code follows HEAD | 1,138 | 801 | 30% |
| Edit the method body again | 652 | 383 | 41% |
| Reopen the same working copy | 313 | 191 | 39% |
| Switch to Staged | 527 | 335 | 36% |
| Reopen Staged | 550 | 190 | 65% |
| Return to the working copy | 335 | 200 | 40% |

### Git discovery

The working tree scan overlaps the tracked diff with untracked file discovery and filters paths before sorting. The table shows Windows medians over 24 runs per version for this step alone, including the HEAD check.

| Tracked filler files | Unrelated untracked files | Before | After |
| ---: | ---: | ---: | ---: |
| 40 | 8 | 182 ms | 124 ms |
| 14,000 | 3,000 | 336 ms | 275 ms |
| 100 | 18,000 | 321 ms | 265 ms |

## Large assemblies

Starting with 2,000 syntax trees in **one assembly**, CodeAtlas produces semantic tokens and edges first, then requests diagnostics once for the compilation. It groups errors by source tree in file order. Smaller assemblies keep per-file diagnostics. The threshold uses the size of each compilation, independent of the total repository size.

### One large compilation, 42,000 synthetic files

| Windows x64, .NET 10 Release, 4 workers | Wall time | CPU time | Peak working set |
| --- | ---: | ---: | ---: |
| Per-file diagnostics, revision `6c677ea` | 123.73 s | 472.22 s | 513 MiB |
| Shared declaration diagnostics only, experimental | 53.21 s | 198.41 s | 513 MiB |
| Compilation diagnostics after semantic tokens | 11.37 s | 26.36 s | 517 MiB |

One run per row. Another run of the final code took 11.55 s. Time to the first file with semantic tokens was 5.54 s in the paired run. All three approaches produced the same digest, 84,000 symbols, 83,998 usages and 41,999 calls. These short files form a deliberately extreme test of repeated per-file checks. **The 10.9× speedup only applies to this fixture.** Splitting the same files into 420 assemblies of 100 files leaves every assembly below the threshold.

### Choosing a threshold

Three runs per cell, separate processes, four workers and no CodeAtlas cache. The first series rotated the order of the three strategies. The final implementation was measured in a separate series. Each missing-type fixture references one unresolved base class per file.

| Files | Missing types | Per file | Shared declarations | Entire compilation before tokens | Entire compilation after tokens |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 500 | 0 | 808 ms | 755 ms | 791 ms | — |
| 500 | 500 | 723 ms | 712 ms | 773 ms | — |
| 1,000 | 0 | 890 ms | 832 ms | 895 ms | — |
| 1,000 | 1,000 | 1,095 ms | 856 ms | 1,131 ms | — |
| 2,000 | 0 | 1,731 ms | 1,365 ms | 1,450 ms | 1,198 ms |
| 2,000 | 2,000 | 1,936 ms | 1,537 ms | 1,593 ms | 1,353 ms |
| 4,000 | 0 | 3,570 ms | 2,228 ms | 2,151 ms | 1,817 ms |
| 4,000 | 4,000 | 4,884 ms | 2,764 ms | 2,415 ms | 2,100 ms |

A dash means the final implementation kept per-file behavior. On 4,000 clean files the first semantic file took 879 ms with the final strategy versus 1,726 ms when diagnostics ran first. Median peak working sets were 182 and 181 MiB respectively. With 4,000 errors the final run had a median peak of 189 MiB. All strategies agreed on the digest for each fixture. A separate unit test compares the ordered error IDs, locations and messages for a mixture of syntax errors, duplicate types, unresolved references and invalid method bodies.

## Parallelism and revision switching

Earlier measurements on the same Windows machine with 16 logical processors. Medians of three fresh processes for each worker count.

| Snapshot | 1 worker | 4 workers | Median peak memory change |
| --- | ---: | ---: | ---: |
| Local Unity sample, 307 files, 103,430 lines, Bee | 39.80 s | 16.05 s | 423 → 485 MiB |
| Synthetic Unity sample, 420 assemblies, 42,000 files | 14.60 s | 12.29 s | 522 → 528 MiB |

In a separate local desktop test, a source file was readable after 5.38 s from process start. The 420-assembly index took 13.2 s on the backend clock including snapshot storage. Each of four single-file edits reused 419 assemblies. The median time to verified source was 398 ms for a new delta, 20 ms for an in-memory hit and 322 ms for a disk hit. No GitHub network time was involved.

## Many small assemblies

The scheduler can assign adjacent assemblies of at most 12 files to separate workers when their dependency depths match. They cannot depend on one another. A batch uses the same worker budget as file analysis, with a combined limit of 1,048,576 source characters. Each worker collects results locally. The merge updates symbol IDs, calls, error summaries and preview state in stable order.

In the sibling fixture, every feature references one shared module. All runs used four workers. The prototype numbers below are medians from three runs per mode, with rotated order.

| Layout | Parallel files | Parallel assemblies | Pipelined Git reads |
| --- | ---: | ---: | ---: |
| 400 modules × 10 files | 8.410 s | 2.785 s | 8.194 s |
| 40 modules × 100 files | 2.355 s | 2.087 s | 2.461 s |
| 420 chained modules × 100 files | 15.799 s | — | 16.157 s |

The final scheduler on the 400-module fixture took 2.537, 2.685 and 2.694 s. A separate control run without assembly scheduling took 8.084 s. Median peak memory with the scheduler was 201 MiB versus 210 MiB in that control run. The 7,998 references and 3,999 calls matched. On 200 modules with 1,000 unresolved types, 1, 4 and 8 workers produced the same digest including diagnostic summaries.

In a separate check on the 307-file Unity project with Bee, alternating the old and new scheduler produced 21.645 and 21.173 s for the old scheduler and 21.710 and 21.505 s for the new one. There was no measurable benefit on this project. The digest including 140,758 usages and 14,130 calls was identical. Machine load varied across series, so compare timings within each series only.

We kept the existing stream from Git. A separate producer thread with a queue of 16 files failed to deliver a consistent benefit. The assembly prototype buffered up to 100 files per assembly. The shipped limit is deliberately smaller to bound the extra memory and allow large assemblies to use all available workers.

## Incremental Unity reviews

The earlier incremental path forced a single worker because looking up a retained target could change the graph. Workers now resolve revision-local IDs and collect edges per file. The ordered merge detaches borrowed targets before writing and restores assembly order for mixed incoming usages and implementations.

Windows x64, .NET 10 Release, two synthetic Unity assemblies with 1,000 callers in one assembly and a shared contract in the other. The table compares worker settings on the same build. Each row uses a separate process, one warm-up per setting, then six paired runs alternating order. Times are medians for `CodeIndex.Update` with local Git objects and an in-memory base. They exclude fixture creation, graph setup, result checks, network requests and rendering.

| Changed files | 1 worker | 4 workers | Speedup |
| --- | ---: | ---: | ---: |
| 1 of 1,000 callers | 1,088.5 ms | 622.5 ms | 1.75× |
| All 1,000 callers | 862.5 ms | 518 ms | 1.67× |

Both scenarios rebuild the caller assembly and reuse the contract assembly. Absolute timings varied during warm-up. Compare workers within each row. The results do not predict end-to-end latency on a production repository.

Each measured result matched a fresh index with 6,003 references. Checks include declarations, ordered usages, calls, implementations, tokens, hints and member lists. The base digest stayed unchanged. The smaller CI fixture also compares a restored review delta at 1, 2, 4 and 8 workers and checks the branch update path.

```sh
dotnet run --project tests/Unit -c Release -- review-profile 1000 6 single
dotnet run --project tests/Unit -c Release -- review-profile 1000 6
```

### Editing a method body

This separate fixture changes a method body without changing its interface or signature. It adds a local variable, replaces a call, shifts later IDs and retains an observer in the same assembly. The assembly contains 1,000 callers plus the observer. Its dependency supplies the interface and call targets. The earlier `single` fixture also changes a class's interface list and still exercises assembly-wide binding.

Windows x64, .NET 10 Release. The same preview-aware probe ran against the previous backend (`66b0382`), an intermediate implementation and the implementation using the existing compilation cache. Each variant ran in a separate process with six measured samples per worker count after warm-up. The table shows four-worker medians for `CodeIndex.Update` with Git tree and history already available in the PR preview.

| Variant | Bound files | Total | Before first declaration progress | Through reference start | Remaining time |
| --- | ---: | ---: | ---: | ---: | ---: |
| Assembly binding | 1,001 | 413 ms | 100 ms | 85 ms | 218 ms |
| File binding, compiler inputs rebuilt | 1 | 105.5 ms | 94 ms | 2 ms | 7.5 ms |
| File binding, cached compilation with replacement tree | 1 | 84 ms | 72 ms | 2 ms | 7 ms |

The last three columns are elapsed intervals between progress callbacks. The first includes reading changed blobs and the first declaration batch. The second includes restoring edges. The last includes diagnostics, binding usages and merging results. Medians are independent. These are approximate stage boundaries, not isolated CPU timings.

The measured **4.9×** applies to this warm local update only. The four-worker baseline ranged from 296 to 634 ms, the cached variant from 78 to 88 ms. With no prebuilt preview, the corresponding medians were 597.5 and 320 ms. Network access, PR queueing and rendering are outside both measurements. Every variant matched a fresh index with 6,006 references.

```sh
dotnet run --project tests/Unit -c Release -- review-profile 1000 6 preview
dotnet run --project tests/Unit -c Release -- review-profile 1000 6 body
```

Each `REVIEW_PROBE` row reports workers, total milliseconds, bound files and the three intervals in milliseconds. The regular unit suite also checks branch updates, reopening a saved delta and a base restored without a live Roslyn compilation.

### Editing several method bodies

The `batch` fixture edits five of 1,001 source files in a Unity assembly. Local variables shift symbol IDs, one edited method calls another and an unchanged observer calls an edited method. A separate assembly provides the interface and shared targets. Both builds matched a fresh graph with 6,008 references.

Windows x64, .NET 10 Release, warm PR preview, six measured updates per worker count after one warm-up each. The baseline was `435d38e` with the same fixture and an assembly-wide binding expectation. Both variants ran in separate processes. Times cover `CodeIndex.Update`, excluding network, preview creation and rendering.

| Workers | Previous median (range) | Batch median (range) | Files rebound |
| ---: | ---: | ---: | ---: |
| 1 | 794 ms (586–1,903) | 72.5 ms (72–102) | 1,001 → 5 |
| 4 | 312.5 ms (292–590) | 80 ms (72–101) | 1,001 → 5 |

The 4-worker median improved by 3.9× in this synthetic case. The baseline varied substantially. Real repositories, cold caches and Apple Silicon need separate measurements. The unit suite also edits a dependency and its consumer together, compares their links to a full build and reopens the saved delta.

```sh
dotnet run --project tests/Unit -c Release -- review-profile 1000 6 batch
```

### Local contract changes

`npm run test:backend -- agent-contracts` starts a warm HEAD in a temporary Git repository. Two simultaneous CLI calls request changed symbols and impact. The test checks that they share one build and the unchanged follow-up uses memory. An independent cold build verifies the interface outline, implementations and usages through both interface and concrete types. The fixture checks an unrelated same-name method and a concrete test caller. A separate define change must invalidate the unchanged source.

For five rounds with extra consumer files in a POSIX shell, run

```sh
CODEATLAS_CONTRACT_RUNS=5 CODEATLAS_CONTRACT_FILES=1000 npm run test:backend -- agent-contracts
```

The test prints one JSON record per edit with wall times, build counters and per-command timings. Each round starts a new server with disk caching disabled. The first edit changes an interface and five implementations from int to long. The next edit renames the original method and updates two consumers. Each overlay is relative to the same committed graph.

Windows x64, .NET SDK 10.0.401 Release, Node 26.14, Git-only Unity profile, 1,009 synthetic files in nine assemblies. Both prototypes used the same instrumentation on top of `ac9ca0e`. The second borrowed immutable syntax trees from the warm compilation cache. Measurements preceded the final cache locking and define regression test. The interval includes CLI process startup and ends when both requests complete. Server startup, parity checks and repeat calls are outside it.

| Edit | Tree reuse | Concurrent pair, ms (all runs) | Median / max, ms | Repeat median, ms | Files parsed | Median file preparation, ms |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| Signature | Off | 1469, 2028, 1438, 1427, 1877 | 1469 / 2028 | 489 | 1008 | 11 |
| Signature | On | 1530, 1453, 1473, 1431, 1401 | 1453 / 1530 | 490 | 6 | 1 |
| Rename | Off | 1387, 1382, 1455, 1404, 1391 | 1391 / 1455 | 465 | 1008 | 7 |
| Rename | On | 1430, 1444, 1626, 1423, 1532 | 1444 / 1626 | 489 | 8 | <1 |

Both edits still rebind eight assemblies. Unchanged trees save parsing but require fresh semantic checks against changed dependencies. Overall timings moved in opposite directions. This small fixture cannot establish a speedup for large projects or predict agent task duration.

### Bounded semantic model experiment

A local prototype retained Roslyn semantic models between declaration and reference passes for the first 128 or 512 eligible trees, capped at 4,194,304 source characters. Three fresh processes per setting, rotated order, four workers, 3,000 files generated with `tests/unity-scale.mjs` and `--siblings 100` or `--siblings 1000`. The table shows median full indexing times.

| Layout | No retention | 128 models | 512 models |
| --- | ---: | ---: | ---: |
| 30 assemblies × 100 files | 2,340 ms | 2,695 ms | 2,568 ms |
| 3 assemblies × 1,000 files | 1,827 ms | 1,837 ms | 1,834 ms |

Digests agreed within each layout. Peak working sets ranged from 171 to 178 MiB. Retention showed no consistent benefit, so the prototype was left out. The existing bounded cache of Unity dependency compilations remains separate.

## Reproduce

Run from the repository root with Node.js, Git and the pinned .NET SDK. The generator prints a temporary repository path. Use the same path for each pair. Remove the temporary clone when finished.

```sh
REPO=$(node tests/unity-scale.mjs 42000)
INDEX_WORKERS=4 INDEX_ROUNDS=1 node tests/index-performance.mjs --repo "$REPO" --ref HEAD
node tests/index-performance.mjs --repo "$REPO" --ref HEAD --unity
BROKEN=$(node tests/unity-scale.mjs 4000 --missing)
node tests/index-performance.mjs --repo "$BROKEN" --ref HEAD
SIBLINGS=$(node tests/unity-scale.mjs 4000 --siblings 10)
node tests/index-performance.mjs --repo "$SIBLINGS" --ref HEAD --unity
dotnet build -c Release
node tests/review-performance.mjs bin/Release/net10.0/CodeAtlas.dll --preview
```

To compare versions, run the same probe from both checkouts against the same Git SHA. Record worker count, OS, SDK, reference inputs and cache state. The probe times index publication in offline mode. Process startup and digest calculation are outside the interval. The OS file cache is retained. The digest covers ordered symbols, usages, calls, implementations, source files, tokens, hints and diagnostic summaries. A mismatch fails the series.

[Earlier experiments and detailed Unity comparisons in Russian](benchmarks.ru.md)
