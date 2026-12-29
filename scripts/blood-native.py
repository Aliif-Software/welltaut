"""Build one local native asset or collect matching assets for an SDK."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
from pathlib import Path

CORE = Path(__file__).resolve().parents[1] / "core"


def source_digest() -> str:
    digest = hashlib.sha256()
    for path in sorted(CORE.glob("*.blood")):
        digest.update(path.name.encode() + b"\0")
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def runtime_id() -> str:
    system = {"Darwin": "osx", "Linux": "linux", "Windows": "win"}[platform.system()]
    cpu = {"arm64": "arm64", "aarch64": "arm64", "x86_64": "x64", "amd64": "x64"}[platform.machine().lower()]
    return f"{system}-{cpu}"


def binary_runtime(data: bytes) -> str:
    """Reject mislabeled binaries, including cross-builds for the build host."""
    if data[:6] == b"\x7fELF\x02\x01":
        return {62: "linux-x64", 183: "linux-arm64"}.get(int.from_bytes(data[18:20], "little"), "")
    if data[:4] == b"\xcf\xfa\xed\xfe":
        return {0x1000007: "osx-x64", 0x100000C: "osx-arm64"}.get(int.from_bytes(data[4:8], "little"), "")
    if data[:2] == b"MZ":
        pos = int.from_bytes(data[60:64], "little")
        if data[pos : pos + 4] == b"PE\0\0":
            return {0x8664: "win-x64", 0xAA64: "win-arm64"}.get(
                int.from_bytes(data[pos + 4 : pos + 6], "little"), ""
            )
    return ""


def metadata(folder: Path, rid: str) -> dict[str, str]:
    binary = (folder / "welltaut.native").read_bytes()
    if binary_runtime(binary) != rid:
        raise ValueError(f"Native binary architecture does not match {rid}")
    return {
        "cpu": "generic",
        "rid": rid,
        "source": source_digest(),
        "sha256": hashlib.sha256(binary).hexdigest(),
    }


def build(out: Path, target: str | None) -> None:
    out.mkdir(parents=True, exist_ok=True)
    # A runtime ID cannot express AVX2 or Arm dot product requirements.
    env = dict(os.environ, BLOOD_CPU="generic")
    for step in ["check", "lint", "test"]:
        subprocess.run(["blood", step], cwd=CORE, env=env, check=True)
    subprocess.run(
        [
            "blood",
            "build",
            "welltaut",
            "--release",
            "--emit",
            "cdylib",
            "--emit-header",
            out / "welltaut.h",
            "-o",
            out / "welltaut.native",
            *(["--target", target] if target else []),
        ],
        cwd=CORE,
        env=env,
        check=True,
    )
    rid = target.replace("macos-", "osx-") if target else runtime_id()
    (out / "native.json").write_text(json.dumps(metadata(out, rid), indent=2) + "\n")


def collect(out: Path, destination: Path) -> None:
    host = runtime_id()
    inputs = {host: out}
    if extra := os.environ.get("WT_NATIVE_ASSETS"):
        for folder in sorted(Path(extra).iterdir()):
            if not folder.is_dir():
                continue
            if folder.name == host or folder.name not in {
                "osx-arm64",
                "osx-x64",
                "linux-arm64",
                "linux-x64",
                "win-x64",
                "win-arm64",
            }:
                raise ValueError(f"Unexpected or duplicate runtime {folder.name}")
            inputs[folder.name] = folder

    for rid, folder in inputs.items():
        if json.loads((folder / "native.json").read_text()) != metadata(folder, rid):
            raise ValueError(f"Stale or mismatched native asset for {rid}")
        if (folder / "welltaut.h").read_bytes() != (out / "welltaut.h").read_bytes():
            raise ValueError(f"Inconsistent native ABI for {rid}")
        target = destination / rid
        target.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(folder / "welltaut.native", target / "welltaut.native")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--target", choices=["macos-x64", "macos-arm64"], help="Cross-build a macOS slice")
    mode.add_argument(
        "--collect", metavar="DESTINATION", type=Path, help="Collect the host and WT_NATIVE_ASSETS"
    )
    args = parser.parse_args()
    if args.collect:
        collect(args.out.resolve(), args.collect)
    else:
        build(args.out.resolve(), args.target)
