"""Read only a live CodeAtlas protocol 3 index for this checkout and HEAD."""
import time
START = time.monotonic()

import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys

COMMANDS = {"definition", "usages", "implementations", "callers", "calls", "assemblies"}


class Failure(Exception):
    pass


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Failure("arguments")


def record_failure(project, command, stage, code, exit_code):
    # Match SnapshotStore.CacheRoot and CliErrors.Entry. Only fixed labels and
    # numbers cross into the per-checkout log. The ZIP reader validates again.
    from datetime import datetime, timezone
    if sys.platform == "win32":
        cache = Path(os.environ.get("LOCALAPPDATA", ""))
    elif sys.platform == "darwin":
        cache = Path.home() / "Library/Caches"
    else:
        cache = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache")
    if not cache.is_absolute():
        return
    path = cache / "CodeAtlas/diagnostics" / (project + ".nav.jsonl")
    row = dict(At=datetime.now(timezone.utc).isoformat(), Command=command, Stage=stage,
               Failure=code, ElapsedMs=int(ms(START)), ExitCode=exit_code)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("ab") as output:
            if output.tell() >= 32000:
                output.truncate(0)
            output.write((json.dumps(row) + "\n").encode())
    except OSError:
        pass


def ms(start):
    return round((time.monotonic() - start) * 1000, 1)


def remaining():
    budget = 2 - (time.monotonic() - START)
    if budget <= 0:
        raise TimeoutError()
    return budget


def identity_digest(root):
    identity = root.upper() if sys.platform == "win32" else root
    return hashlib.sha256(identity.encode()).digest()


def checkout(args):
    # Leave a record for a timeout before Git can resolve HEAD when invoked
    # from the documented checkout root. Always use Git's root for requests.
    folder = Path(args.repo).resolve()
    if (folder / ".git").exists():
        args.project = identity_digest(str(folder)).hex()[:24]
    git = subprocess.run(["git", "rev-parse", "--show-toplevel", "--verify", "--end-of-options", "HEAD^{commit}"],
                         cwd=args.repo, env=dict(os.environ, GIT_NO_LAZY_FETCH="1", GIT_OPTIONAL_LOCKS="0",
                                                GIT_TERMINAL_PROMPT="0"),
                         capture_output=True, timeout=remaining())
    if git.returncode:
        raise Failure("git")
    root, sha = git.stdout.decode().rstrip("\r\n").rsplit("\n", 1)
    root = os.path.normpath(root.rstrip("\r"))
    digest = identity_digest(root)
    port = args.port or os.environ.get("CODEATLAS_PORT") or str(20000 + int.from_bytes(digest[:4], "big") % 20000)
    if not port.isdecimal() or len(port) > 5 or not 1 <= int(port) <= 65535:
        raise Failure("port")
    if args.file:
        try:
            args.file = (Path(args.repo) / args.file).resolve().relative_to(root).as_posix()
        except ValueError:
            raise Failure("path")
    return digest.hex()[:24], sha, int(port)


def request(port, route, trace, body=None, session=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=remaining())
    try:
        if body is None:
            conn.request("GET", route)
        else:
            conn.request("POST", route, json.dumps(body), {"Content-Type": "application/json",
                         "Origin": "http://127.0.0.1:" + str(port), "X-CodeAtlas-Session": session})
        response = conn.getresponse()
        trace["status"] = response.status
        if response.status == 409:
            raise Failure("wrong_revision")
        if response.status not in (200, 400):
            raise Failure("http")
        payload = response.read(8 * 1024 * 1024)
        trace["bytes"] = len(payload)
        result = json.loads(payload)
        if not isinstance(result, dict):
            raise Failure("protocol")
        return result
    finally:
        conn.close()


def query(args, trace):
    trace["stage"] = "revision"
    start = time.monotonic()
    project, sha, port = checkout(args)
    args.project = project
    trace.update(gitMs=ms(start), stage="discovery")
    start = time.monotonic()
    status = request(port, "/api/agent/status", trace)
    trace["discoveryMs"] = ms(start)
    if status.get("protocol") != 3 or not status.get("session"):
        raise Failure("protocol")
    if status.get("project") != project:
        raise Failure("wrong_project")
    if not status.get("ready") or status.get("sha") != sha:
        raise Failure("failed" if status.get("failed") else
                      "indexing" if status.get("target") == sha else "wrong_revision")
    trace["stage"] = "request"
    trace.pop("status", None)
    trace.pop("bytes", None)
    start = time.monotonic()
    body = {k: vars(args)[k] for k in ("command", "value", "file", "line", "column", "limit", "offset")}
    reply = request(port, "/api/agent/query?sha=" + sha, trace, dict(body, compact=True, depth=1), status["session"])
    trace["requestMs"] = ms(start)
    if reply.get("candidates"):
        return reply, "ambiguous"
    if not reply.get("ok"):
        raise Failure("query")
    if reply.get("source") != "live" or reply.get("sha") != sha or "snapshot" in reply:
        raise Failure("protocol")
    timing = reply.pop("timings", {})
    for key in ("elapsedMs", "graphMs"):
        if type(timing.get(key)) is int:
            trace["backendMs" if key == "elapsedMs" else key] = timing[key]
    return reply, "ok"


def main():
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("command", choices=sorted(COMMANDS))
    parser.add_argument("value", nargs="?")
    parser.add_argument("--repo", default=".")
    parser.add_argument("--port")
    parser.add_argument("--file")
    parser.add_argument("--line", type=int)
    parser.add_argument("--column", type=int)
    parser.add_argument("--limit", type=int, default=8)
    parser.add_argument("--offset", type=int, default=0)
    trace = {"stage": "options", "setupMs": ms(START)}
    code = "arguments"
    result = args = None
    try:
        args = parser.parse_args()
        result, code = query(args, trace)
    except Failure as exc:
        code = str(exc)
    except (TimeoutError, subprocess.TimeoutExpired):
        code = "timeout"
    except (OSError, http.client.HTTPException):
        code = "git" if trace["stage"] == "revision" else "connection"
    except (ValueError, TypeError, KeyError):
        code = "invalid_json"
    exit_code = 0 if code == "ok" else 2 if code == "ambiguous" else 1
    if exit_code and getattr(args, "project", None):
        record_failure(args.project, args.command, trace["stage"], code, exit_code)
    if result is None:
        result = {"ok": False, "code": code, "error": code + ". Use source tools."}
    if os.environ.get("CODEATLAS_TRACE") == "1":
        print(json.dumps(dict(trace, code=code, elapsedMs=ms(START))), file=sys.stderr)
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n").encode())
    return exit_code


if __name__ == "__main__":
    sys.exit(main())