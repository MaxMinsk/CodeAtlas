# Optional CodeAtlas navigation trial

Test whether an agent works faster with access to a ready C# graph. This separate skill runs with stock CodeAtlas 0.11.0 and Python 3. It makes zero mandatory calls. Keep the trial instructions with the coordinator, outside the worker prompt.

## Set up on macOS

Use fresh isolated worker profiles. Give A ordinary tools only. Give B the same tools and the `codeatlas-navigation` folder from the archive or the repository's `skills` directory. Copy only that folder into the B profile's skills directory before starting the worker. Check the visible skill list in both profiles. Exclude the regular `codeatlas` skill and any rule requiring impact checks from both. Preserve your usual profile and installations.

The coordinator can reuse an already indexed server for the correct checkout and HEAD. Export its port as `CODEATLAS_PORT` in the B worker environment. If the harness strips environment variables, use port 5187 or supply `--port N` to the script. No server discovery runs in the worker.

To warm a separate server, run this in the disposable Unity checkout before timing. Choose an unused local port.

```sh
export CODEATLAS_BIN="/Applications/CodeAtlas.app/Contents/Resources/backend/CodeAtlas"
export CODEATLAS_PORT=5187
CACHE="$(mktemp -d)"
"$CODEATLAS_BIN" --repo "$PWD" --ref HEAD --unity-auto --offline --watch 0 \
  --port "$CODEATLAS_PORT" --cache-dir "$CACHE" &
SERVER_PID=$!
"$CODEATLAS_BIN" agent wait-ready --repo "$PWD" --port "$CODEATLAS_PORT" --timeout 300
```

Check that the server started successfully, `ready` is true and `indexedSha` equals `git rev-parse HEAD`. Verify a known symbol once with the wrapper from the B profile before timing. Expect `source: live` and the same SHA. End only the server you started with `kill "$SERVER_PID"` in that shell when finished. Discard the disposable profiles after the trial.

The wrapper pins every query to the running server and limits the CLI process to two seconds. It reads committed HEAD even when files have changed locally. A failed lookup should lead back to regular source tools. It cannot build a standalone index, query local edits, run impact checks or open a window.

## Compare like for like

Use identical prompts, starting files, model, effort, available tests and time budgets. Run fresh sessions and restore the same starting state between runs. Repeat each pair at least twice, alternating A/B and B/A. Keep unused skill runs and timeouts in the results. Do not tell B to use the graph.

| Task | Freeze the grading criteria before starting |
| --- | --- |
| Rename a unique symbol | All required edits, no unrelated changes |
| Change an interface signature | Implementations, direct consumers and test fixtures |
| Refactor a common method name across assemblies | Exact target sites and unrelated same-name methods to exclude |
| Trace an unfamiliar feature | Expected entry point, call sites and assembly boundaries, with possible bindings distinguished from known calls |

Record elapsed task time including fallback and verification, actual input tokens, cached input tokens separately, tool calls, graph calls and their latency. Grade correctness blind where possible. Report missed sites, false positives and tests actually run. Mark unavailable token data as unknown.

Compare paired time and input changes by task, then report the median paired changes. Targets are unchanged correctness, at least 10% less time and 15% fewer input tokens, and median warm lookup under one second. Report setup cost separately. If the trial misses its targets, keep navigation optional and review individual tasks before expanding the workflow.
