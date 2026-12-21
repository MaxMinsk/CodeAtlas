"""Optional committed navigation for a running CodeAtlas 0.11.0 server."""
import json
import os
from pathlib import Path
import subprocess
import sys

TABLE = {"usages", "implementations", "callers", "calls"}
COMMANDS = TABLE | {"definition", "assemblies"}
OPTIONS = {"--file", "--line", "--column", "--limit", "--offset", "--repo", "--port"}


def backend():
    override = os.environ.get("CODEATLAS_BIN")
    if override:
        path = Path(override).expanduser()
        if not path.is_absolute() or not path.is_file():
            raise FileNotFoundError()
        return path
    if sys.platform == "win32":
        paths = [Path(os.environ[k]) / "CodeAtlas/backend/CodeAtlas.exe"
                 for k in ("LOCALAPPDATA", "ProgramFiles") if k in os.environ]
    else:
        paths = [root / "CodeAtlas.app/Contents/Resources/backend/CodeAtlas"
                 for root in (Path("/Applications"), Path.home() / "Applications")]
    return next((p for p in paths if p.is_file()), None)


def fail(message):
    print(json.dumps({"ok": False, "error": message}))
    return 1


def main(args):
    if not args or args[0] not in COMMANDS or any(
            arg.startswith("--") and arg not in OPTIONS for arg in args):
        return fail("Only committed navigation is supported. Use source tools.")
    # A pinned port disables the CLI's automatic standalone index on a miss.
    if "--port" not in args:
        port = os.environ.get("CODEATLAS_PORT", "5187")
        if not port.isdecimal() or len(port) > 5 or not 1 <= int(port) <= 65535:
            return fail("Invalid CODEATLAS_PORT.")
        args.extend(["--port", port])
    if "--limit" not in args:
        args.extend(["--limit", "8"])
    if args[0] in TABLE:
        args.append("--table")
    try:
        path = backend()
        if not path:
            return fail("Backend unavailable. Use source tools.")
        prefix = ["dotnet", str(path)] if path.suffix.lower() == ".dll" else [str(path)]
        result = subprocess.run([*prefix, "agent", *args], capture_output=True, timeout=2)
        reply = json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return fail("Navigation unavailable. Use source tools.")
    if result.returncode and not reply.get("candidates"):
        return fail(reply.get("code", "Navigation unavailable") + ". Use source tools.")
    if not result.returncode and reply.get("source") != "live":
        return fail("Expected a live index. Use source tools.")
    # Definition and assembly queries lack --table and include both timing blocks.
    reply.pop("timings", None)
    reply.pop("cliTimings", None)
    sys.stdout.buffer.write((json.dumps(reply, ensure_ascii=False, separators=(",", ":")) + "\n").encode())
    return result.returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
