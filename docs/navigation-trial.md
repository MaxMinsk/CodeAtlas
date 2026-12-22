# Navigation reliability and architecture trial

**Archived protocol.** The [0.12.0 trial](../roadmap.md#optional-navigation-and-diagnostics--0120) is complete. Navigation remains optional. The following instructions document how to reproduce the measurements.

Run the reliability test first. It consumes no agent sessions. Keep query names, answers and the grading key local. Use a checkout with a ready committed HEAD and Git, Python 3.9+ and CodeAtlas Desktop 0.11.0 or 0.12.0. Version 0.12.0 includes the qualified lookup fix. Keep results for different backend versions separate.

## Run on macOS

From the extracted kit, set the absolute checkout path. Use the port of the existing server for that checkout. For a dedicated server see below. The benchmark never starts a server. The CLI status probe checks the checkout and revision before the timed calls.

```sh
export CODEATLAS_BIN="/Applications/CodeAtlas.app/Contents/Resources/backend/CodeAtlas"
REPO="/path/to/checkout"
export CODEATLAS_PORT=5197
python3 scripts/navigation-bench.py --repo "$REPO" --queries queries.json --out terminal.jsonl
```

Supply a local `queries.json` with five known nonempty lookups from the same HEAD. For example, replace these names with actual symbols.

```json
[["usages","IRule.Process"],["implementations","IRule"],["usages","IView.Show"],
 ["usages","IController"],["implementations","IView"]]
```

Run the same command under the usual worker launcher with `--out runner.jsonl`. Keep the binary, port, checkout, environment and queries identical. If the launcher requires an agent session, defer that part and report terminal results separately. Use a fresh output filename each time. Avoid other Atlas requests to this server during measurement.

For a dedicated server, run these commands in a second terminal before measurement. Use the same checkout, executable and port as above.

```sh
export CODEATLAS_BIN="/Applications/CodeAtlas.app/Contents/Resources/backend/CodeAtlas"
REPO="/path/to/checkout"
"$CODEATLAS_BIN" --repo "$REPO" --ref HEAD --unity-auto --offline --watch 0 --port 5197
```

Wait for readiness. Stop your dedicated server with Ctrl+C after the test. This one-time setup can index HEAD. The skill and benchmark never build an index.

## Read the results

Each round runs every target once alone and once alongside repeated two-thread Git searches, alternating order. Ten rounds give 100 attempts. Keep the first round, failures and timeouts. An empty result for these known targets fails. The final JSON line reports success, median and nearest-rank p95 over all attempts by condition. Require over 98% success, median at most 500 ms and p95 at most 1,000 ms in both conditions. The test describes the installed Python navigation path, including startup. The full CLI is checked once before timing.

Only send the JSONL logs and the diagnostic ZIP. Logs identify targets by ordinal and operation. `wallMs` includes process launch. `setupMs`, `gitMs`, `discoveryMs` and `requestMs` describe client phases. `backendMs` includes `graphMs`. Do not sum overlapping times. The activity endpoint is sampled outside the timer. Zero completions can mean an early failure or a still-running query. Inspect `stage`, `active` and `code` together. A missing phase is unknown. Record concurrent machine load separately.

## Final read-only trial

Only proceed after passing on the target Mac. Give A ordinary source tools and B the same tools plus just the updated `skills/codeatlas` folder in a separate profile. Disable old automatic impact rules for both. Start fresh sessions, alternate AB/BA, repeat each pair at least twice and keep skipped lookups. Use a single model and effort, identical prompts and time budgets, a warm unchanged checkout and independent features. No edits, builds, Unity runs or impact commands.

| Research question | Freeze a reference answer before running |
| --- | --- |
| How does an unfamiliar feature start? | Entry points, contracts, implementations and assembly boundaries |
| How does one value reach a view? | Verified call sites, data transformations and the first dynamic boundary |
| Where could a new reward integrate? | Required extension points, registration sites and relevant tests |
| Who consumes a service? | Direct usages, interface consumers, same-name decoys and possible bindings |
| Which paths reach a failing method? | Confirmed callers and paths that depend on runtime configuration |

Blind-grade exact sites, recall and false positives. Track elapsed task time, work calls, actual input tokens and cached tokens separately. Include fallback and verification in elapsed time. Report unknown token counts when unavailable. Publish paired medians per task and overall. Continue investing only if time or input tokens improve by at least 20% or accuracy improves materially without a regression in other measured outcomes. Agree on the accuracy rubric before running.
