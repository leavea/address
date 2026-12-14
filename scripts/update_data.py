#!/usr/bin/env python3
"""One-command refresh: fetch latest public railway data and rebuild data/rail.db."""

import subprocess
import sys
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent


def main() -> None:
    fetch_args = [sys.executable, str(SCRIPTS_DIR / "fetch_sources.py"), "--data-only"]
    if "--force" in sys.argv[1:]:
        fetch_args.append("--force")

    subprocess.run(fetch_args, check=True)
    subprocess.run([sys.executable, str(SCRIPTS_DIR / "build_db.py")], check=True)


if __name__ == "__main__":
    main()
