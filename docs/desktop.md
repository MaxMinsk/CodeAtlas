# CodeAtlas Desktop

[Russian version](desktop.ru.md)

[Home](../README.md) · [Installation](../desktop/DISTRIBUTION.md) · [Branches and reviews](git.md) · [Unity and caching](indexing.md)

## Open a project

1. Install Git. In **Projects**, choose **Open folder** and select the root of an existing clone. To start from GitHub, choose **Clone from GitHub**, supply an HTTPS URL or `owner/repository` and select a destination. Set up Git HTTPS access first for private repositories.
2. In **Open Code on**, choose **Follow checkout (HEAD)** or pin a ref such as `origin/develop`. **Code** reads the committed snapshot. In **Projects**, **Code** opens this revision. **Changes** opens the [local edits](git.md#local-review) on the working branch. When both refer to the checked-out branch, the row shows it once with **HEAD**. Neither button switches Git branches.
3. In **Analysis mode**, select **C#** for symbol navigation, **Unity** for assembly definitions or **Text only** for file and text search. The references field appears only for Unity. Leave **Unity references folder** empty for detection, or point it at a matching local Unity project with `Library/Bee` or an exported references folder containing `unity-references.json`. [How references work](indexing.md#external-dependencies)
4. Choose **Open project**. You can read text while indexing continues. Select the status at the top to see progress. Closing the project window stops its backend. Removing a recent project keeps the clone on disk.

**Git and indexing options** controls when to fetch from `origin`, poll GitHub PRs and use the disk cache. A local branch check alone cannot see new commits on a remote server. Enable **Fetch origin** to update remote-tracking refs or fetch from your usual Git client.

## Switch projects

Click the project name or press Ctrl+O on Windows or ⌘O on Mac. Search by name or branch, use the arrow keys and press Enter. **Open** means an existing window will receive focus. Switching retains other windows and their review drafts. Each open project has a separate backend, so closing unused windows frees memory.

If the backend stops unexpectedly, copy unsent comments before closing the affected window. Save a diagnostic archive from the launcher and reopen the project. Use **Retry** for a startup failure or **Back to Projects** to leave the failed project.

## Markdown and documentation repositories

When the selected paths contain no C#, CodeAtlas indexes Markdown and assembly definition or reference files as text and skips Roslyn. A root README takes priority when present. Ctrl/⌘+Shift+F searches indexed text.

Open a document from **Solution**, **Search Everywhere** or **Open in code** in a PR. **Preview** supports tables, task lists, fenced code, Mermaid diagrams and repository images. Hover a link to inspect its destination. Ctrl/⌘+F searches **Source**.

Relative links resolve from the document in the selected revision. For example, `[Type](src/Type.cs#L42)` opens line 42 there. Project filters and file-size limits apply, with an 8 MiB ceiling for images. Remote images appear as links. The renderer does not execute embedded HTML or repository SVG. Mermaid renders locally.

## Appearance

Choose **Indigo** (default), **Graphite** or **Rider** under **Desktop settings → Color theme** or **Project settings → Appearance**. Other desktop windows read the saved choice on focus. Browser preferences are local to the origin. Font size, wrapping and blame visibility are editor settings.

## Updates

1. Open **Desktop settings → Updates**. Leave **GitHub account for updates** on **Automatic** to check public releases without setting up an account. You can still select an account if GitHub limits anonymous requests. Project review identities are independent.
2. Select **Check for updates**. An optional startup check reads published stable release metadata. A draft is invisible to this check.
3. Close all project windows and select **Update to … and restart**. The launcher downloads the matching installer or Mac app archive and its signature. It checks the expected version and file digest, then verifies the update signature before installing. Keep the Mac app in Applications.

If a previously selected account is unavailable, switch to **Automatic**. For the legacy 0.1.11 ACL error, use the public installer from [Releases](https://github.com/MaxMinsk/CodeAtlas/releases). See [distribution and verification](../desktop/DISTRIBUTION.md).

## Diagnostics

Before quitting, choose **Save diagnostics ZIP…** in **Project settings**, **Backend statistics** or **Desktop settings**. The launcher prioritizes the last startup failure or backend exit in the current session. The project window reports that project. Nothing is sent automatically.

In **Backend statistics**, open **Index health** to filter the current revision by assembly, file or reason. Click a location to inspect its source. Older cached indexes may retain only sample locations. **Agent activity** shows active work and the last 16 live requests, including cache use, phase timings and errors.

For a slow graph request, save once while it runs and again a few seconds after it finishes. Desktop samples the backend every four seconds. In `diagnostics.json`, `agent.running` shows active stages and `agent.recent` holds the last 16 live graph requests and local review preparations or impact checks. Inspect Git calls, discovery, cache reads, indexing, graph time and coverage. Stage durations can overlap. Separate CLI processes using standalone mode return their own timings and have no desktop journal. `index.skipReasons` groups excluded inputs and `roslyn.topAffectedAssemblies` shows anonymous error counts. The journal omits source, paths, branch names, query arguments and exception text.

| Symptom | First check |
| --- | --- |
| Missing methods or Unity types | Read `summary.txt`. In `diagnostics.json` inspect `unity.health` for the editor version, Bee folders, matched profiles, defines and missing DLLs. |
| Many Roslyn errors | Check `roslyn.byProfile` for `matchedWithCore`, `matchedWithoutCore` or `fallback`. Use the missing assembly categories to distinguish SDK, package and source references. |
| An old result survives reinstall | Check snapshot age and cache state. Try one run with **Disable disk cache** and restore the setting afterwards. |
| Cannot see a work account | Run **Project settings → Git & GitHub → Refresh**, wait for completion and export. The accounts section records profile counts and access results. |
| Unexpected exit or blank window | Check `desktop.json` for app, WebView, Git and CLI versions, process exits, startup events and UI error counters. |

Reports also include indexing stages, memory, cache statistics and background Git and PR checks. Review the archive before sharing any part of it. Include the last action and expected result. See [reporting guidance](../SECURITY.md).
