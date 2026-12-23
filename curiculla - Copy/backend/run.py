from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path


def main() -> int:
    project_root = Path(__file__).resolve().parent.parent
    if os.name == "nt":
        venv_python = project_root / "backend" / ".venv" / "Scripts" / "python.exe"
    else:
        venv_python = project_root / "backend" / ".venv" / "bin" / "python"

    python = str(venv_python) if venv_python.exists() else sys.executable
    return subprocess.call(
        [
            python,
            "-m",
            "uvicorn",
            "backend.app.main:app",
            "--host",
            "127.0.0.1",
            "--port",
            "8765",
        ],
        cwd=project_root,
    )


if __name__ == "__main__":
    raise SystemExit(main())
