"""Replay optional navigation with a warm HEAD. Logs contain counters only."""
import argparse
import http.client
import json
import math
import os
from pathlib import Path
import statistics
import subprocess
import sys
import threading
import time

SCRIPTS = Path(__file__).resolve().parents[1] / "skills" / "codeatlas" / "scripts"
sys.dont_write_bytecode = True
sys.path.insert(0, str(SCRIPTS))
from atlas import backend
from navigate import COMMANDS


def activity(port):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        connection.request("GET", "/api/agent/activity")
        return json.loads(connection.getresponse().read())
    except (OSError, ValueError, http.client.HTTPException):
        return None
    finally:
        connection.close()


def load(repo, term, stop, counts):
    while not stop.is_set():
        try:
            p = subprocess.run(["git", "grep", "--threads=2", "-F", "-l", "-e", term, "--", "*.cs"],
                               cwd=repo, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
            if p.returncode not in (0, 1):
                break
            counts.append(1)
        except (OSError, subprocess.TimeoutExpired):
            break


def measure(args, query, sha, busy):
    before = activity(args.port)
    stop, counts = threading.Event(), []
    worker = threading.Thread(target=load, args=(args.repo, query[1].split(".")[-1], stop, counts))
    if busy:
        worker.start()
    start = time.perf_counter()
    row = {"code": "launcher", "load": busy}
    try:
        p = subprocess.run([sys.executable, SCRIPTS / "navigate.py", *query], cwd=args.repo,
                           env=dict(os.environ, CODEATLAS_TRACE="1", CODEATLAS_PORT=str(args.port)),
                           capture_output=True, timeout=6)
        row["wallMs"] = round((time.perf_counter() - start) * 1000, 1)
        trace = json.loads(p.stderr)
        for field in ("setupMs", "gitMs", "discoveryMs", "requestMs", "backendMs", "graphMs", "elapsedMs", "status", "bytes"):
            if type(trace.get(field)) in (int, float):
                row[field] = trace[field]
        if trace.get("stage") in ("options", "revision", "discovery", "request"):
            row["stage"] = trace["stage"]
        if trace.get("code") in ("ok", "timeout", "git", "connection", "protocol", "invalid_json", "wrong_project",
                                 "wrong_revision", "indexing", "failed", "query", "ambiguous", "http"):
            row["code"] = trace["code"]
        row["exit"] = p.returncode
        row["startupMs"] = round(row["wallMs"] - trace["elapsedMs"], 1)
        reply = json.loads(p.stdout)
        if row["code"] == "ok":
            if p.returncode or reply.get("source") != "live" or reply.get("sha") != sha:
                row["code"] = "unexpected_reply"
            elif not reply["result"].get("items", [reply["result"]]):
                row["code"] = "empty"
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
        row["code"] = "launcher"
    finally:
        stop.set()
        row.setdefault("wallMs", round((time.perf_counter() - start) * 1000, 1))
        after = activity(args.port)
        if busy:
            worker.join()
            row["searches"] = len(counts)
    # For failed calls, attribute a completion only under exclusive use.
    if before and after:
        delta = after["total"] - before["total"]
        row.update(completed=delta, active=after["active"])
        if not before["active"] and not after["active"] and delta == 1:
            last = after["recent"][-1]
            if last["operation"] == query[0] and "backendMs" not in row:
                row.update(backendMs=last["timings"]["elapsedMs"], graphMs=last["timings"]["graphMs"])
    return row


def summary(rows):
    times = sorted(row["wallMs"] for row in rows)
    rate = sum(row["code"] == "ok" for row in rows) / len(times)
    median = statistics.median(times)
    p95 = times[math.ceil(len(times) * .95) - 1]
    valid = all(row.get("searches", 1) > 0 for row in rows)
    return dict(n=len(rows), success=round(rate, 4), medianMs=round(median, 1), p95Ms=p95,
                passed=valid and rate > .98 and median <= 500 and p95 <= 1000)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--port", type=int, default=os.environ.get("CODEATLAS_PORT", "5187"))
    parser.add_argument("--queries", type=Path, required=True)
    parser.add_argument("--rounds", type=int, default=10)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    queries = json.loads(args.queries.read_text(encoding="utf-8-sig"))
    if not 1 <= args.port <= 65535 or not 1 <= args.rounds <= 100:
        parser.error("Invalid port or round count")
    if not queries or not all(isinstance(q, list) and len(q) == 2 and all(isinstance(s, str) and s
                              and not s.startswith("-") for s in q) and q[0] in COMMANDS for q in queries):
        parser.error("Supply an array of [command, symbol] pairs")
    path = backend()
    prefix = ["dotnet", path] if path.suffix.lower() == ".dll" else [path]
    status = json.loads(subprocess.check_output([*prefix, "agent", "status", "--port", str(args.port)],
                                                cwd=args.repo, timeout=8))
    if not status["ready"] or status["status"]["busy"]:
        parser.error("Open the matching committed HEAD and wait until ready")
    sha = status["indexedSha"]
    rows = []
    with args.out.open("x", encoding="utf8") as log:
        for r in range(args.rounds):
            for i, query in enumerate(queries):
                for busy in ([False, True] if (i + r) % 2 == 0 else [True, False]):
                    row = measure(args, query, sha, busy)
                    row.update(round=r + 1, target=i + 1, command=query[0])
                    print(json.dumps(row), file=log, flush=True)
                    rows.append(row)
            print("Round", r + 1, summary(rows), flush=True)
        groups = {"idle": summary([r for r in rows if not r["load"]]),
                  "loaded": summary([r for r in rows if r["load"]]), "all": summary(rows)}
        groups["readyForTrial"] = len(rows) >= 100 and all(group["passed"] for group in groups.values())
        print(json.dumps(groups), file=log)
        print(json.dumps(groups, indent=2))


if __name__ == "__main__":
    main()
