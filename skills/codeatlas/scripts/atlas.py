"""Run the CodeAtlas agent CLI from an installed app or an explicit source build."""
import json
import os
from pathlib import Path
import subprocess
import sys


def backend():
    override = os.environ.get("CODEATLAS_BIN")
    pin = Path(__file__).resolve().parents[1] / "cli-path.txt"
    if not override and pin.is_file():
        override = pin.read_text(encoding="utf-8-sig").strip()
    if override:
        path = Path(override).expanduser()
        if path.is_absolute() and path.is_file():
            return path
        raise FileNotFoundError("Set CODEATLAS_BIN to an absolute CodeAtlas backend path.")
    if sys.platform == "win32":
        roots = [Path(os.environ[k]) for k in ("LOCALAPPDATA", "ProgramFiles") if k in os.environ]
        paths = [root / "CodeAtlas/backend/CodeAtlas.exe" for root in roots]
    else:
        paths = [root / "CodeAtlas.app/Contents/Resources/backend/CodeAtlas"
                 for root in (Path("/Applications"), Path.home() / "Applications")]
    for path in paths:
        if path.is_file():
            return path
    raise FileNotFoundError("Install a CLI-enabled CodeAtlas build or set CODEATLAS_BIN.")


def main():
    try:
        path = backend()
        prefix = ["dotnet", str(path)] if path.suffix.lower() == ".dll" else [str(path)]
        return subprocess.call([*prefix, "agent", *sys.argv[1:]])
    except OSError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
