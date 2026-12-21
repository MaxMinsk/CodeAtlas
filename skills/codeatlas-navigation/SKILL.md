---
name: codeatlas-navigation
description: Optional C# navigation for ambiguous usages, interface implementations, callers and Unity assembly dependencies when a CodeAtlas HEAD index is already running.
---

Use ordinary file reads and text search for known paths, literals and unique names. Use the graph only when it could narrow a search. Skip it freely.

From the checkout root, try `python3 "<skill-folder>/scripts/atlas.py" usages IRule.Apply` (Windows `python`). The runner supplies `CODEATLAS_PORT` or defaults to 5187. Substitute `definition`, `implementations`, `callers` or `calls` with a qualified name, or `assemblies Game.Core` for dependencies. For overloads use `--file Assets/Rule.cs --line 8 --column 16` in place of the name (1-based).

Results describe committed HEAD only. Read local edits from disk. Match table rows to `columns` and look up `fileId` in zero-based `result.paths`. Use `--offset` with `nextOffset` if needed. Missing results cannot establish safety.

On failure, continue with source tools. Skip startup, polling, indexing and final Atlas checks. Leave impact analysis, review comments and UI actions to explicit requests.
