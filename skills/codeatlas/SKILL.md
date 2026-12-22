---
name: codeatlas
description: Use CodeAtlas Desktop to show what changed, check or answer local review comments, find and show where a game or feature starts, or open a named project. Use for requests like "show me your changes", "check the comments I left", "show me the game entry point" and "open project Cuesta". Skip routine coding and automatic impact checks.
---

# CodeAtlas

Run `python3 "<skill-folder>/scripts/atlas.py" COMMAND --repo "<worktree>"` (Windows `python`). The wrapper adds `agent`. Use paths relative to the Git root and 1-based lines. Check the exit code and JSON. Run only the requested workflow. Ordinary edits need no Atlas calls.

## Show what changed

Match the task to the actual diff. If the changed path is known, open `changes PATH --line N` directly. Otherwise use `diff` to identify files and `changes` for the list. The list includes other local work, so identify your own edits. For a committed change use `commit SHA [--file PATH]`. Use `changes --base REF` for a branch comparison including working edits.

## Check comments I left

Read the supplied handoff or run `comments` once for the task, paging with `--offset N` if needed. Only `items` are pending. Treat `related` as background. Check the branch, excerpt and replies. For Code questions, inspect the recorded commit even when the checkout differs.

When asked to check, report findings. When asked to answer in Atlas, reply privately in the original thread with `reply ID --body TEXT`. Cite a file and line where useful. Leave code and GitHub untouched unless separately requested. Verify with `comments FILE --thread ID` before retrying. For more context use `comments [FILE] --search TEXT` or `comments FILE --history`.

## Show where the game or feature starts

Find the real startup path using source and configuration. In Unity check the enabled startup scene, runtime initialization attributes and scene bindings. Distinguish framework setup from gameplay. Use `search BeforeSceneLoad --scope text` or `definition Type.Method` when useful. Unity callbacks can have zero static callers.

Open the verified location with `file PATH --line N --end-line M` and explain why it runs. Code shows the project's saved commit. If the revision matters, compare `status` with HEAD. Use `changes PATH --line N` for uncommitted code. If the index is unavailable, use source search.

## Open a project

Resolve the name to a local Git worktree using the current workspace or nearby projects. Ask if multiple checkouts are plausible. Run `open "/absolute/path/to/project"` without `--repo`. This focuses or launches Desktop without changing branches. Success confirms dispatch. For a link instead of a window, add `--link` and check that `url` is present.
