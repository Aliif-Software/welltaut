"""Build a Blood shared library or assemble a verified set of native runtimes."""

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
TARGETS = {
    "linux-arm64": "linux-arm64",
    "linux-x64": "linux-x64",
    "macos-arm64": "osx-arm64",
    "macos-x64": "osx-x64",
    "windows-arm64": "win-arm64",
    "windows-x64": "win-x64",
}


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
    if data[:6] == b"\x7fELF\x02\x01" and data[16:18] == b"\x03\0":
        return {62: "linux-x64", 183: "linux-arm64"}.get(int.from_bytes(data[18:20], "little"), "")
    if data[:4] == b"\xcf\xfa\xed\xfe" and data[12:16] == b"\x06\0\0\0":
        return {0x1000007: "osx-x64", 0x100000C: "osx-arm64"}.get(int.from_bytes(data[4:8], "little"), "")
    if data[:2] == b"MZ":
        pos = int.from_bytes(data[60:64], "little")
        flags = int.from_bytes(data[pos + 22 : pos + 24], "little")
        if data[pos : pos + 4] == b"PE\0\0" and flags & 0x2000:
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


def windows_arm64_libraries(env: dict[str, str]) -> str:
    # Python materializes Windows environment keys in uppercase when copied.
    sdk = Path(env["WINDOWSSDKDIR"]) / "Lib" / env["WINDOWSSDKVERSION"]
    libs = [Path(env["VCTOOLSINSTALLDIR"]) / "lib/arm64", sdk / "ucrt/arm64", sdk / "um/arm64"]
    if not all(path.is_dir() for path in libs):
        raise ValueError("Install the Visual Studio ARM64 tools and Windows SDK")
    return ";".join(map(str, libs))


def build(out: Path, target: str | None) -> None:
    out.mkdir(parents=True, exist_ok=True)
    # A runtime ID cannot express AVX2 or Arm dot product requirements.
    env = dict(os.environ, BLOOD_CPU="generic")
    for step in ["check", "lint", "test"]:
        subprocess.run(["blood", step], cwd=CORE, env=env, check=True)
    rid = TARGETS[target] if target else runtime_id()
    # Tests above always run on the host. Only the ARM64 linker needs
    # the target MSVC and Windows SDK libraries from the developer shell.
    if platform.system() == "Windows" and rid == "win-arm64" and runtime_id() == "win-x64":
        env["LIB"] = windows_arm64_libraries(env)
    binary = out / ("welltaut.dll" if rid.startswith("win-") else "welltaut.native")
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
            binary,
            *(["--target", target] if target else []),
        ],
        cwd=CORE,
        env=env,
        check=True,
    )
    if binary.suffix == ".dll":
        binary.replace(out / "welltaut.native")
    (out / "native.json").write_text(json.dumps(metadata(out, rid), indent=2) + "\n")


def collect(out: Path, destination: Path, *, matrix: bool) -> dict[str, Path]:
    """Keep local host builds convenient. A release must have every runtime."""
    expected = set(TARGETS.values())
    inputs: dict[str, Path] = {} if matrix else {runtime_id(): out}
    extra = out if matrix else os.environ.get("WT_NATIVE_ASSETS")
    if extra:
        for source in sorted(Path(extra).iterdir()):
            if not source.is_dir():
                continue
            if source.name in inputs or source.name not in expected:
                raise ValueError(f"Unexpected or duplicate runtime {source.name}")
            inputs[source.name] = source
    if matrix and inputs.keys() != expected:
        raise ValueError(f"Missing native runtimes: {sorted(expected - inputs.keys())}")
    if destination.exists() and any(destination.iterdir()):
        raise ValueError(f"Native output must be empty: {destination}")

    header = (next(iter(inputs.values())) / "welltaut.h").read_bytes()
    if not header:
        raise ValueError("Missing native ABI declarations")
    for rid, source in inputs.items():
        if json.loads((source / "native.json").read_bytes()) != metadata(source, rid):
            raise ValueError(f"Stale or mismatched native asset for {rid}")
        if (source / "welltaut.h").read_bytes() != header:
            raise ValueError(f"Inconsistent native ABI for {rid}")

    binaries = {}
    for rid, source in inputs.items():
        target = destination / rid / "welltaut.native"
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source / target.name, target)
        binaries[rid] = target
    return binaries


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--target", choices=sorted(TARGETS), help="Blood target for the native build")
    mode.add_argument("--collect", type=Path, metavar="DIR", help="Collect the host and WT_NATIVE_ASSETS")
    parser.add_argument("--matrix", action="store_true", help="Read all six runtime directories from OUT")
    parser.add_argument(
        "--nuget", type=Path, metavar="DIR", help="Pack the collected assets in a NuGet package"
    )
    args = parser.parse_args()
    if args.collect:
        binaries = collect(args.out.resolve(), args.collect.resolve(), matrix=args.matrix)
        if args.nuget:
            from blood_nuget import pack

            pack(args.collect.resolve(), binaries, args.nuget.resolve())
    elif args.matrix or args.nuget:
        parser.error("--matrix and --nuget require --collect")
    else:
        build(args.out.resolve(), args.target)
