# Git and code review

[Russian version](git.ru.md)

[Overview](../README.md) · [Run from source](development.md) · [Revision cache](indexing.md#review-and-history-deltas)

## Local review

In **Changes**, use the arrows above and below a change to reveal up to 20 unchanged lines at a time. Click the line count to expand a larger section. You can read the diff while the progress bar shows the current indexing stage and elapsed time.

If an unfinished comment blocks **Comments**, CodeAtlas scrolls to the draft and focuses it. **Reply to agent** returns a discussion to the agent's local queue. Ask your agent in chat to read the comments when ready. Saving a reply does not start the agent or post to GitHub.

Right-click a line or selection in **Code** and choose **Ask agent**. Hover a gutter marker to preview the latest message or click it to read and reply. A blue dot indicates an unread agent reply. Gray markers show earlier discussions, including other branches in this worktree. Replying to an older branch continues a copy on the current checkout branch. The original stays on its branch.

**Changes → Comments** shows the current branch. You can reply there or directly in a diff. Discussions and code excerpts stay in CodeAtlas application data outside the repository. The checkout branch owns the discussion even when **Code** shows another revision. The note records the viewed SHA.

- A new question stays active until the agent replies or CodeAtlas observes a change to the marked excerpt.
- For automatic change detection the right-side excerpt must match the working file when saved. CodeAtlas checks readable text files up to 2 MiB when reading discussions. Moving identical lines does not start the timer. A change indicates possible work on the issue, regardless of who made it.
- After 24 hours without a follow-up, the thread moves to **History**. The timer starts at the agent reply or the first observation of a change. Silence never counts as explicit approval. Reply again to bring the discussion back. **Resolve** remains optional.

Open **Projects** and find the agent's worktree by folder or branch. Up to three recently changed checkouts appear first. Click the file count or choose **Local changes** in the editor. This view follows the local checkout even when **Code** is pinned elsewhere.

1. **All edits** compares HEAD with disk. **Staged** compares HEAD with the index. **Unstaged** compares the index with disk. Untracked files appear in the disk views. Ignored files are excluded. For committed work select **Branch changes**, enter the base ref and press Enter. This compares the merge base with disk.
2. Click **+** on either side of a diff, select up to 20 consecutive visible lines and choose **Save locally**. Saved comments belong to this worktree and branch and survive a restart. Drafts stay in the current tab. Use **Comments** to revisit or resolve feedback. Review the original excerpt if its location becomes ambiguous.
3. **Copy for agent** previews comments awaiting an agent, including paths, revisions and source excerpts. Check the background section before sharing. It may contain up to two earlier threads from those files across branches. Confirm to write a Markdown snapshot under the worktree's Git metadata directory and copy a request with its absolute path. The agent can read it after CodeAtlas closes. Share a new snapshot for later changes. Old exports remain on disk after resolution. **Copy as text** works when the agent cannot access the same filesystem.

CodeAtlas sends no local comments to GitHub. Check the preview before sharing proprietary content with any agent. **Code** stays on its selected commit.

### Review another round

Choose **All edits → Save review snapshot** and confirm. CodeAtlas remembers HEAD and the contents of all changed files, including untracked files and files hidden by filters. **Since last review** shows only changes from that point, including subsequent commits on the same branch. Renames appear as a deletion and an addition. **Impact** uses the saved sources as its baseline. The original commit must still be available locally.

Each worktree and branch keeps one checkpoint in local CodeAtlas app storage. It contains private file contents. Linked files, unresolved conflicts, inputs above the configured file limit and snapshots over 32 MiB are rejected. Use **×** beside **Save review snapshot** to delete the checkpoint. Comments remain available.

The **Local changes** badge counts unread replies in open threads. Choose **Next reply** and **Mark read** to acknowledge an answer. **Resolve** closes the thread separately. While the view is open, CodeAtlas checks for filesystem events every three seconds. It reconciles against Git after 90 seconds and falls back to a 15-second interval without notifications.

Click a C# symbol on the current side of a local diff for actions. Ctrl/Cmd+click jumps to a declaration and Alt/Option+click finds usages. **Staged** uses the Git index. The other comparisons use working files. Changed destinations open in the diff. External locations and removed declarations open in a source preview. Use Refresh after editing to update the snapshot.

If the local index is still building, **Impact** prepares the report in the background. Keep reading or typing, then choose **Open Impact** when ready. **Retry Impact** retries a failed analysis.

Choose **Impact** for a summary of the entire comparison, regardless of the file filter. Inspect changed symbols, callers, assemblies and tests reachable within three static steps. Click a method or test for its source. **Base** identifies results from the previous version. Suggested tests have not been executed by CodeAtlas. Compiler errors, dynamic calls and custom test attributes can limit coverage.

The **Changes** tab between **Code** and **Pull requests** is the compact label for **Local changes**. Scroll **All files** with the current file highlighted, or select **One file** to see one full file at a time. Select **Tree** or **List**, filter paths and navigate with J/K. The layout and scroll mode persist in this browser.

If a search in **Code** finds nothing, **Search local changes** searches the current text of changed and untracked files on the checked-out branch. Select a result to open its line in **Changes**. **Back to search** restores the original Code query and scope. Results are limited to 100 matching lines, 5,000 files and 64 MiB per request. Linked files, binary content, unsupported encodings and files above the smaller of 2 MiB and the configured limit are skipped.

The number on **Changes** counts distinct files in **All edits** on the checked-out branch, including untracked files. It stays visible in **Code** and ignores review filters. A separate arrow counts unread replies. Click the indexing status to see elapsed time, files reindexed and reused, and cache details.

Use **Mark file viewed** (V), **Hide viewed** and **Next unread** to track your place. **Updated** shows previously viewed files that changed again. CodeAtlas checks Git object IDs and working file timestamps and sizes on refresh. Desktop saves marks and the last reading position locally by worktree, branch and comparison. Opening a specific file or line takes priority.

Agents can open a changed file, read pending comments and reply through the [agent CLI](agent.md). Use `comments FILE --history` for three short previews, `comments [FILE] --search TEXT` to find a topic and `comments FILE --thread ID` for one complete discussion. Refresh to see replies immediately. **Outdated** in a local thread means CodeAtlas cannot uniquely match the original snippet in the comparison. Open **Comments** to inspect the old text even after the file leaves the diff. GitHub review threads use GitHub's line information.

## Pull the current branch

Choose **Code** on **HEAD** or the checked-out local branch. Click **Pull** (down arrow in compact windows), check the displayed upstream, then confirm **Pull fast-forward**. This updates files on disk. Wait for **Open update** to read the new revision. Branch previews use the refreshed SHA directly.

Pull requires a clean worktree including untracked files, an upstream and no pending Git operation. It stops on a stale snapshot or divergent history. CodeAtlas does not auto-stash, rebase, create merge commits or switch branches. Fetch may update the upstream tracking ref even when the checkout cannot advance. Use your Git client to reconcile changes. Offline mode, remote views, detached checkouts and PR revisions have no Pull action.

## Which revision am I reading?

The branch button in the shared toolbar identifies the Code snapshot. Open **Branches** to compare it with the default index and the current checkout. CodeAtlas reads committed Git objects. Local edits stay out of the snapshot and switching views leaves your checkout untouched.

Without `--ref`, CodeAtlas tries `origin/develop`, `develop` and `HEAD` in order. The first is a local record of the remote branch at the last fetch. To read the local branch, pass `--ref develop`.

1. **Fetch origin** updates remote-tracking refs and checks for a new revision immediately. In Desktop, enable background fetch in project settings if desired. The CLI option `--watch 60` checks the local ref once a minute. A manual fetch also triggers a check with `--watch 0`.
2. Select a branch with the arrow keys and press Enter or **Preview** for a temporary snapshot. Search follows the selected SHA. Pin frequently used branches in this clone.
3. **Make default** asks for confirmation, switches the main index and starts a refresh. Desktop remembers the choice for the project.
4. **Open update** appears when the replacement snapshot is ready. You can finish reading the current diff first.

Keep the backend on loopback. The local server has no user authentication. Logs may include repository names and paths.

## Keyboard shortcuts

Use Command and Option for the corresponding Ctrl and Alt shortcuts on macOS.

| Action | Shortcut |
| --- | --- |
| Search files, symbols and text | Ctrl+K |
| Find in file or diff, switching Markdown to Source | Ctrl+F |
| Next or previous match, close find | Enter or Shift+Enter, Esc |
| Search text across the index | Ctrl+Shift+F |
| Declaration | Ctrl+click or Ctrl+B |
| Usages | Alt+click or Alt+F7 |
| Implementations | Ctrl+Alt+B |
| Toggle Blame | Alt+B |
| Back or forward | Alt+Left or Alt+Right |
| Copy line link | Ctrl+Shift+L |
| Pull requests | Alt+9 |
| Next or previous file | J or K |
| Next or previous visible change | F7 or Shift+F7 |
| Mark or unmark viewed | V |
| Cycle focus between queue, file tree and diff | F6 or Shift+F6 |

## Accounts and repositories

Choose the account in **Project settings → Git & GitHub**. GitHub CLI or Git Credential Manager can list available accounts. The desktop updater has a separate account choice. An SSH key for Git alone does not grant GitHub API access.

For CLI use, CodeAtlas checks `GH_TOKEN`, `GITHUB_TOKEN` and GitHub CLI. You can sign in with `gh auth login` before starting. To use Git's saved HTTPS account, add `--github-git-auth`. Keep tokens out of URLs. Repeat `--review-repo Studio/Shared` to add other review queues. Only the primary repository supports semantic review indexing.

```sh
./atlas "$HOME/Work/MyGame" --ref origin/develop --unity --watch 60 --watch-prs 180
```

Use `--offline` to disable remote review requests. Local commits remain available. If the API is unavailable, **Git refs** can list up to 300 PRs from the primary repository in read-only mode. Titles and authors come from commits. Merge history can leave squash merges, rebases and incomplete clones **Unverified**. For merged reviews this mode shows the merge result, while the API shows the PR head.

## Commits and file history

**All commits** connects each commit to its parents. A ring marks a merge and a square marks a shallow boundary. Drag the right edge of the list to make more room for the graph. Select a commit to compare it with its first parent. **Changed assemblies** opens the Unity graph at the selected revision for commits and locally available reviews.

Choose **History** next to Blame in Code or in a review file header. History reads Git directly and can fetch missing PR objects. It does not need a full project reindex.

- Select a version to see its change. A newly created file compares against an empty file. A missing parent in a shallow clone can prevent a reliable comparison.
- Choose **To**, then Shift+click another version to set **From**, or use the two dropdowns. **Show selected** brings the selected versions back into view after filtering.
- From a PR or **Open in code**, narrow the list to **In this PR**, follow history through the selected SHA or browse the main branch.
- **Load earlier versions** reads up to 50 more entries. Author, SHA and message filters apply to loaded entries. If a Code history request times out, use **Retry earlier versions** within 90 seconds to reuse the saved progress.

In **Blame**, older lines are darker and newer lines brighter. Click the author to open the associated merged PR when available, with a commit fallback. Right-click to choose **Open pull request** or **Open commit** explicitly.

## Reviewing changes

On the full diff of an open GitHub PR, select **Review**. Check the repository, PR number, head SHA and account. Review the counts of unviewed files, current GitHub drafts and pending private questions. These reminders do not block submission. Choose **Approve** (optional summary) or **Request changes** (explanation required) and confirm on the GitHub submission button. This publishes a review immediately. Inline comments are sent separately. You cannot review your own PR. If the account or head changes, refresh before submitting. If delivery is uncertain, check GitHub before retrying.

Filter **Pull requests** by repository, state or author. Pick a suggested login or press Enter after entering the full login. **Closed** excludes merged PRs. Combine **Review requested from me** with the other filters. The compact queue can expand again after you pick a PR. **Reading changes** shows the current stage and elapsed time.

- Use **Commits** next to the PR number to review one commit against its first parent. Switch back to the whole PR for the cumulative diff.
- **All files** follows the active file as you scroll. **One file** keeps only the selected file open. **Files** switches between the default **Tree** and a flat list. With more than four files you can filter by path.
- **Mark viewed** (V) stays local to the account and PR. After a push, files with an unchanged diff keep their marks. **Updated** shows previously viewed files with a changed diff. New files and files that cannot be compared reliably remain unread. Use **Hide viewed** to see all remaining work.
- Desktop remembers the last file and scroll position across restarts for up to 96 review positions per worktree. Following a link to a specific line takes priority. Return from Code using **Review** to reuse the current review when available.
- On the primary repository, opening a C# diff marked **On demand** checks for a cached index and queues the selected revision if needed. You can read the diff while symbols load. Search and navigation use the selected revision. A link to an evicted revision may ask you to reopen the review.

- In the file pane, switch **All files** to **With comments**, **GitHub** or **Agent**. Combine the discussion filter with text search and **Hide viewed**.
- **Project settings → Pull requests** controls which paths start collapsed. Enter one mask per line. A mask with a slash matches the repository-relative path. Otherwise it matches the filename. Matching ignores case and `*` matches any text. Clear the list to disable automatic folding.
- Right-click a diff header or line for **Copy file diff**. With multiple hunks, right-click a change or its header for **Copy hunk diff**. The clipboard includes paths and original Git lines. Labels flag partial patches.

### Reading a diff

**Split** shows the PR base on the left and head on the right. **Wrap** controls long lines. **Changes only** expands to **Full file** and back. Expand **unchanged lines** to fill a gap and join adjacent hunks. Collapse a hunk with its `@@` header. Use Ctrl+F and pick which side to search.

Ctrl+click or F12 jumps to a declaration inside the review when possible. Use Alt+Left to return. **Members** expands the relevant C# method, up to 1,000 additional lines at a time. **Hide formatting** and **Hide comments** filter whitespace and source comments. Roslyn compares syntax and cannot establish behavioral equivalence.

**Moved** folds an unchanged method. **Moved · Modified** shows edits at the destination. Use **From** and **To** to jump between locations. Cross-file detection only sees complete declarations in the C# patches of this comparison. Ambiguous or incomplete matches may remain ordinary additions and removals.

### Private PR questions

1. Select up to 20 consecutive lines on one side of the patch and right-click **Ask agent**. Alternatively, click **+** in a PR. New comments default to **GitHub** where publishing is available. Choose **Ask agent**, optionally select up to 20 consecutive lines on either side and click **Save privately**. Repeat anywhere in the diff.
2. In your agent chat for this worktree, say “I'm reviewing a PR. Please answer my questions in CodeAtlas.” Saving a question does not start an agent. The [skill](agent.md#private-pr-questions) uses the open PR or asks you to disambiguate.
3. Click **pending** or **unread** beside **Agent** to cycle through unanswered questions or new answers. **Reply privately** continues the thread. **Draft GitHub comment** copies only that answer into an editable draft at the first line. Review the text and account before publishing.

Questions and replies stay in local application data for this worktree, outside Git. They survive closing Desktop. Switching the GitHub account does not isolate these discussions. A different head, comparison base or individual commit can mark the thread **Outdated**. It keeps the original excerpt and cannot create a GitHub draft there. If the file disappears, expand the PR's inline comments.

### Comments and drafts

Click **+** next to a line or select it and choose **Comment**. On the **GitHub** tab, check the side, line and **Posting as** account. **Publish to GitHub** or Ctrl+Enter posts immediately. The server checks the account, revision and coordinates. **Comments off** explains any restrictions. Expand **inline comments** to jump to existing threads.

**Keep draft** saves text in the current tab's `sessionStorage`. Drafts are scoped to repository, PR, account, SHA, path and side plus line or thread. Changing accounts or revisions can hide a draft. Avoid closing the tab with unsent work. In Starfall, **Save demo comment** stays in the tab and **Clear demo comments** removes those comments.

## Background monitoring

The visible queue checks its first page every 90 seconds. Independently, `--watch-prs 180` polls open PRs on the primary GitHub origin every three minutes, even with the browser closed while the backend runs. The minimum interval is 30 seconds. **Backend statistics** shows the latest check.

The monitor considers two candidates among the 100 recently updated PRs. Requested reviews and your own PRs have priority, followed by recent views and updates. Git refs mode may miss conflicting reviews. Index builds run in sequence and active reading can defer background work. The poll interval and build time both affect freshness.
