"""Compile the pinned stable analyzer locally and compare on one candidate snapshot."""
import io
from pathlib import Path
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
STABLE = "340f98872247153bac64073aaa7162144d6c57e4"


def compare():
    # Only the immutable TypeScript sources and compiler metadata are needed.
    archive = subprocess.check_output(
        ["git", "archive", "--format=zip", STABLE, "src", "tsconfig.json", "package.json"], cwd=ROOT
    )
    modules = ROOT / "node_modules"
    if modules.resolve() != modules:
        raise SystemExit("Install dependencies in this checkout before comparing.")
    with tempfile.TemporaryDirectory(dir=modules, prefix=".atlas-baseline-") as directory:
        with zipfile.ZipFile(io.BytesIO(archive)) as source:
            for name in source.namelist():
                if name.endswith(".ts") or name in {"tsconfig.json", "package.json"}:
                    source.extract(name, directory)
        subprocess.run(["node", "node_modules/typescript/bin/tsc", "-p", directory,
                        "--declaration", "false", "--declarationMap", "false", "--sourceMap", "false"],
                       cwd=ROOT, check=True)
        subprocess.run(["node", "scripts/self-check.mjs", "--compare", directory], cwd=ROOT, check=True)


if __name__ == "__main__":
    compare()
