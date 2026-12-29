"""Verify the SDK wheel and optionally exercise each Wasmtime major in isolation."""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import tomllib
from email import message_from_bytes
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]


def verify(sdk: Path) -> tuple[Path, range]:
    version = json.loads((sdk / "manifest.json").read_bytes())["version"]
    stem = f"welltaut-{version}"
    dist = f"{stem}.dist-info"
    path = sdk / "python" / f"{stem}-py3-none-any.whl"
    project = tomllib.loads((sdk / "bindings/python/pyproject.toml").read_text(encoding="utf-8"))["project"]
    with ZipFile(path) as wheel:
        assert wheel.testzip() is None
        assert {entry.partition("/")[0] for entry in wheel.namelist()} == {"welltaut", dist}
        metadata = message_from_bytes(wheel.read(f"{dist}/METADATA"))
        assert metadata["Name"] == project["name"] == "welltaut"
        assert metadata["Version"] == project["version"] == version
        assert metadata.get_all("Requires-Dist") == project["dependencies"]
        assert metadata["License-Expression"] == "MIT"
        assert metadata["Description-Content-Type"] == "text/markdown"
        assert set(metadata.get_all("Project-URL", [])) == {
            f"{label}, {url}" for label, url in project["urls"].items()
        }, "Wheel project links differ from pyproject.toml"
        (requirement,) = project["dependencies"]
        match = re.fullmatch(r"wasmtime>=(\d+),<(\d+)", requirement)
        assert match, requirement
        majors = range(int(match[1]), int(match[2]))
        # Keep the direct CLI reproducible without pinning library consumers.
        pin = (sdk / "examples/blood/requirements.txt").read_text().strip()
        match = re.fullmatch(r"wasmtime==(\d+)\.\d+\.\d+", pin)
        assert match and int(match[1]) in majors, pin
        assert wheel.read(f"{dist}/licenses/LICENSE") == (sdk / "LICENSE").read_bytes()
        assert wheel.read("welltaut/welltaut.wasm") == (sdk / "welltaut.wasm").read_bytes()
        source = sdk / "bindings/python/src/welltaut"
        for name in [*source.glob("*.py"), source / "py.typed"]:
            data = wheel.read(f"welltaut/{name.name}")
            assert data == name.read_bytes(), name
            if name.suffix == ".py":
                compile(data, name.name, "exec")
    return path, majors


def exercise(wheel: Path, sdk: Path, major: int, *, candidate: bool = False) -> None:
    with tempfile.TemporaryDirectory() as temp:
        venv = Path(temp) / "venv"
        python = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        print(f"Testing Wasmtime {major}.x{' (candidate)' if candidate else ''}", flush=True)
        subprocess.run(["uv", "venv", "--python", sys.executable, venv], check=True)
        install = ["uv", "pip", "install", "--python", str(python)]
        runtime = f"wasmtime=={major}.*"
        if candidate:
            # Probe a future major without changing the wheel's declared bounds.
            subprocess.run([*install, runtime], check=True)
            subprocess.run([*install, "--no-deps", wheel], check=True)
        else:
            subprocess.run([*install, runtime, wheel], check=True)
        for script in (ROOT / "conformance/extensions_python.py", sdk / "examples/blood/extensions.py"):
            subprocess.run([python, "-I", "-B", script], cwd=sdk, check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sdk", nargs="?", type=Path, default=ROOT / "build/blood/sdk")
    parser.add_argument("--test-wasmtime", action="store_true", help="Test every supported Wasmtime major")
    parser.add_argument(
        "--candidate", type=int, metavar="MAJOR", help="Try the next major before raising the cap"
    )
    args = parser.parse_args()
    sdk = args.sdk.resolve()
    package, supported = verify(sdk)
    if args.candidate is not None and args.candidate != supported.stop:
        parser.error(f"Expected the next unsupported major ({supported.stop})")
    if args.test_wasmtime:
        for major in supported:
            exercise(package, sdk, major)
    if args.candidate is not None:
        exercise(package, sdk, args.candidate, candidate=True)
