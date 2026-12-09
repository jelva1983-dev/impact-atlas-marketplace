"""Export and check the Marketplace plugin and its versioned ZIP."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import zipfile


ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / "dist" / "plugins" / "impact-atlas"
MARKETPLACE = ROOT / "plugins" / "impact-atlas"


def files_in(directory):
    files = set()
    for entry in directory.rglob("*"):
        if entry.is_symlink() or entry.is_junction():
            raise SystemExit(f"Unexpected link in plugin: {entry}")
        if entry.is_file():
            files.add(entry.relative_to(directory))
    return files


def release_files():
    release = json.loads((BUILD / "release.json").read_bytes())
    if not isinstance(release, str) or len(release) != 64 or any(
        char not in "0123456789abcdef" for char in release
    ):
        raise SystemExit("Invalid built release identifier.")
    version = json.loads((ROOT / "package.json").read_bytes())["version"]
    manifest = Path(".codex-plugin/plugin.json")
    if json.loads((BUILD / manifest).read_bytes())["version"] != version:
        raise SystemExit("Built plugin version differs from package.json.")
    source = ROOT / "src" / "plugins" / "impact-atlas"
    entries = {name: BUILD / name for name in files_in(source)}
    for name in ("LICENSE", "release.json", "server/stdio-server.cjs", "hooks/refresh.cjs"):
        entries[Path(name)] = BUILD / name
    runtime = Path("releases") / release
    required = ("server/stdio-server.mjs", "hooks/refresh.cjs", "THIRD_PARTY_NOTICES.md")
    if not all((BUILD / runtime / name).is_file() for name in required):
        raise SystemExit("Built release is missing runtime files.")
    entries.update({runtime / name: BUILD / runtime / name for name in files_in(BUILD / runtime)})
    entries[Path("THIRD_PARTY_NOTICES.md")] = BUILD / runtime / "THIRD_PARTY_NOTICES.md"
    return version, entries


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sync", action="store_true", help="Update the tracked Marketplace copy.")
    parser.add_argument("--zip-dir", type=Path, help="Write the versioned ZIP and its checksum.")
    args = parser.parse_args()
    version, entries = release_files()
    if MARKETPLACE.resolve() != MARKETPLACE:
        raise SystemExit("Marketplace directory must be inside this checkout.")
    existing = files_in(MARKETPLACE)
    if args.sync:
        for relative, source in entries.items():
            destination = MARKETPLACE / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, destination)
        for relative in existing - entries.keys():
            obsolete = MARKETPLACE / relative
            obsolete.unlink()
            parent = obsolete.parent
            while parent != MARKETPLACE and not any(parent.iterdir()):
                parent.rmdir()
                parent = parent.parent
    if files_in(MARKETPLACE) != entries.keys() or any(
        source.read_bytes() != (MARKETPLACE / name).read_bytes()
        for name, source in entries.items()
    ):
        raise SystemExit("Marketplace plugin differs from the build. Run again with --sync.")
    print(f"Marketplace and build agree for {len(entries)} plugin files (v{version}).")
    if args.zip_dir:
        args.zip_dir.mkdir(parents=True, exist_ok=True)
        archive = args.zip_dir / f"impact-atlas-v{version}.zip"
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as output:
            for name in sorted(entries, key=Path.as_posix):
                member = zipfile.ZipInfo("impact-atlas/" + name.as_posix())
                output.writestr(member, entries[name].read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        archive.with_suffix(".zip.sha256").write_text(f"{digest}  {archive.name}\n", encoding="ascii")
        print(f"{archive.name} SHA-256 {digest}")


if __name__ == "__main__":
    main()
