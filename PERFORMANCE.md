# Indexing performance

The backend indexes committed C# files using Roslyn. It processes bounded batches of files in parallel and merges declarations and edges in file order. The default limit per full index is half the logical CPUs, rounded down and clamped to 1–4. Override it with `--index-workers 1` through `--index-workers 16`. Partial updates that reuse a graph still run sequentially.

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

[Earlier experiments and detailed Unity comparisons in Russian](docs/benchmarks.ru.md)
