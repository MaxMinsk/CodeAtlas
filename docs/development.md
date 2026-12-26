# Running and developing CodeAtlas

[Russian version](development.ru.md)

[Overview](../README.md) · [Desktop builds](../desktop/DISTRIBUTION.md) · [Git options](git.md) · [Unity indexing](indexing.md)

## Start from source

Install Git and the [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0) compatible with [global.json](../global.json). Keep CodeAtlas and the project you want to browse in separate directories. Run from the CodeAtlas root.

```sh
dotnet --version
dotnet run -c Release --no-launch-profile
```

Open [the local app](http://127.0.0.1:5187/). Stop it with Ctrl+C. To read a Unity project on macOS, use the launcher with the path of an existing clone.

```sh
REPO="$HOME/Work/MyGame"
git -C "$REPO" fetch origin
./atlas "$REPO" --ref origin/develop --unity-auto --watch 60
```

On Windows use PowerShell.

```powershell
dotnet run -c Release --no-launch-profile -- --repo "C:\Work\MyGame" --ref origin/develop --unity-auto --watch 60
```

Use `--ref HEAD` for the current commit and omit `--unity-auto` for plain C#. The watch interval checks the local ref. [How fetching works](git.md#which-revision-am-i-reading)

## Explore Starfall

Without a project path, the first run copies [Sample](../Sample) into `.atlas/Starfall` and creates an independent Git demo with fictional commits.

1. Start in `DamageService.cs`. Open a usage in `Fireball.cs` and press Ctrl+B to return to its declaration.
2. Compare the usage counts above the two `ApplyDamage` overloads. The numeric overload has four usages and the weapon overload has one.
3. Choose **Call Hierarchy** to explore callers and callees. In `IDamageService.cs` open the implementation count.
4. Enable **Blame** and click the author next to a line. Try a demo review without publishing anything to GitHub.

[Keyboard shortcuts](git.md#keyboard-shortcuts)

## Architecture

ASP.NET Core serves the UI, source and queries. The backend builds a Roslyn symbol graph per revision and keeps the previous ready snapshot available while updating. The browser can display Git text before the graph is ready. The project references the compiler under `Roslyn/bincore` in the selected SDK. SDK upgrades may change binding and require cache compatibility checks.

## Verification

Start with [local checks](../CONTRIBUTING.md#local-checks) using Node.js 24. [CI](../.github/workflows/checks.yml) runs on pull requests and pushes to main. Run `npm ci` and `npm run check` for the source and backend checks. Use `npm run test:ui` for browser coverage or select suites with `npm run test:ui -- review-loading review-return`. For standalone scripts outside these profiles, build with `dotnet build -c Release` and run `node tests/<name>.mjs`.

| Area | Tests |
| --- | --- |
| Cache persistence, concurrent cleanup and restart | `cache`, `cache-robustness`, `soak` |
| Unity ownership, GUIDs, cycles, packs and full-index parity | `unity`, `incremental` |
| Branch changes, Git history and queued revisions | `branches`, `commits`, `revision-pool` |
| Review filters, account selection, PR monitoring and delta recovery | `reviews`, `deltas` |
| Diff alignment, syntax comparison and moved methods | `diff-pairing`, `semantic-comparer` |
| Browser scrolling, drafts and returning to reviews with Playwright | `review-stream`, `review-context`, `review-switch` |

- Build the sample with `dotnet build Sample/Starfall.slnx`. Run `node tests/verify.mjs` against the original running demo.
- For disk compatibility, run `node tests/deltas.mjs <new-CodeAtlas.dll> <previous-CodeAtlas.dll>`. Test history resumption with `node tests/desktop.mjs path/to/published/CodeAtlas.dll --history-resume`. The latter deliberately waits for a timeout.
- For a large synthetic review run `node tests/review-performance.mjs bin/Release/net10.0/CodeAtlas.dll --preview`. See [measurements](performance.md) for worker and cache comparisons. Set `CODEATLAS_REVIEW_CAPACITY` to 1 or 2 to limit ready reviews in memory.
- To measure continuous PR scrolling, set `CODEATLAS_SCROLL_BENCH` to `github` for inline patches or `git` for lazy patches and run `node tests/review-stream.mjs`. Unset the variable to run the usual interaction tests. The 120-file fixture delays patch, comparison and symbol responses by 120 ms each. It scrolls down and back for three seconds each at `CODEATLAS_SCROLL_SPEED` pixels/ms (default 4). At the leading edge, `missing` counts frames without diff rows and `plain` counts frames missing symbols or change annotations, including missing rows. Compare each count against `frames`. The report also includes the peak number of mounted diffs, the 95th percentile frame interval in ms and the count of intervals over 50 ms.
- Regenerate fonts and icons with `node frontend/assets.mjs` after `npm ci`. Use `npm run assets:markdown` for Markdown libraries and `npm run assets:icons` after changing [the logo](../wwwroot/atlas.svg).

### Test a generated clone

```sh
FIXTURE=$(node tests/fixture.mjs 3000)
./atlas "$FIXTURE" --exclude Excluded.cs --port 5191
```

Once indexed, run `node tests/repository.mjs 5191` in a second terminal from the CodeAtlas directory. The fixture has a develop branch and a different active branch so the test can detect accidental checkout dependencies.
