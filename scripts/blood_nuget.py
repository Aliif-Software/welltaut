"""Build the same deterministic unsigned NuGet package for local SDKs and hosted releases."""

from __future__ import annotations

import io
import re
import subprocess
import tempfile
import xml.etree.ElementTree as et
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROJECT = ROOT / "bindings/dotnet/WellTaut.csproj"
REPOSITORY = "https://github.com/aliif-software/welltaut"


def unsigned_entries(package: zipfile.ZipFile) -> set[str]:
    names = package.namelist()
    entries = set(names)
    if len(names) != len(entries) or ".signature.p7s" in entries:
        raise ValueError("Expected an unsigned package with unique entries")
    return entries


def normalize_package(path: Path) -> None:
    """Preserve dotnet pack's files, including the assembly and commit metadata."""
    data = io.BytesIO()
    with zipfile.ZipFile(path) as source, zipfile.ZipFile(data, "w") as output:
        for name in sorted(unsigned_entries(source)):
            entry = zipfile.ZipInfo(name)  # Fixed ZIP epoch of 1980-01-01.
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            output.writestr(entry, source.read(name), compress_type=zipfile.ZIP_DEFLATED)
    path.write_bytes(data.getvalue())


def verify_package(package: Path, version: str, binaries: dict[str, Path], commit: str | None = None) -> None:
    """Require a single, versioned package whose runtime files are exactly the verified inputs."""
    if package.name != f"WellTaut.{version}.nupkg":
        raise ValueError(f"Unexpected NuGet package filename: {package.name}")
    with zipfile.ZipFile(package) as managed:
        names = unsigned_entries(managed)
        spec = et.fromstring(managed.read("WellTaut.nuspec"))
        info = spec.find("{*}metadata")
        if info is None or info.findtext("{*}id") != "WellTaut" or info.findtext("{*}version") != version:
            raise ValueError(f"Expected WellTaut {version}")
        repo = info.find("{*}repository")
        if repo is None or repo.get("type") != "git" or repo.get("url") != REPOSITORY:
            raise ValueError("Invalid NuGet source repository")
        if commit and repo.get("commit") != commit:
            raise ValueError("NuGet package records a different source revision")
        tags = (info.findtext("{*}tags") or "").split()
        if info.findtext("{*}projectUrl") != REPOSITORY or not {"welltaut", "rules-engine"}.issubset(tags):
            raise ValueError("Missing NuGet project URL or tags")
        license = info.find("{*}license")
        if license is None or license.get("type") != "expression" or license.text != "MIT":
            raise ValueError("Missing NuGet MIT license expression")
        if (
            info.findtext("{*}readme") != "README.md"
            or "README.md" not in names
            or not managed.read("README.md")
        ):
            raise ValueError("Missing NuGet readme")
        for framework in ("net8.0", "net9.0"):
            prefix = f"lib/{framework}/WellTaut"
            if not {f"{prefix}.dll", f"{prefix}.xml"} <= names or not managed.read(f"{prefix}.dll"):
                raise ValueError(f"Missing {framework} assembly or documentation")
            docs = et.fromstring(managed.read(f"{prefix}.xml"))
            engine = docs.find("members/member[@name='T:WellTaut.WtEngine']")
            if docs.findtext("assembly/name") != "WellTaut" or engine is None:
                raise ValueError(f"Invalid {framework} XML documentation")
        expected = {f"runtimes/{rid}/native/welltaut.native": path for rid, path in binaries.items()}
        if not expected or set(expected) != {name for name in names if name.startswith("runtimes/")}:
            raise ValueError("Inconsistent NuGet runtime list")
        for name, source in expected.items():
            if managed.read(name) != source.read_bytes():
                raise ValueError(f"NuGet binary differs from {source}")


def pack(assets: Path, binaries: dict[str, Path], destination: Path) -> None:
    source = (ROOT / "core/package.blood").read_text(encoding="utf-8")
    match = re.search(r'^\s*version: "([^"]+)"', source, re.MULTILINE)
    if not match or et.parse(PROJECT).findtext("./PropertyGroup/Version") != match[1]:
        raise ValueError("Managed version must match core/package.blood")
    version = match[1]
    commit = None
    if (ROOT / ".git").exists():
        commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    if destination.exists() and any(destination.glob("*.nupkg")):
        raise ValueError(f"NuGet output already contains a package: {destination}")

    # Avoid reusing an assembly that embeds an older commit or a checkout-specific path.
    with tempfile.TemporaryDirectory() as work:
        subprocess.run(
            [
                "dotnet",
                "pack",
                PROJECT,
                "-c",
                "Release",
                "--disable-build-servers",
                "-m:1",
                "--artifacts-path",
                work,
                "-o",
                destination,
                "-v:q",
                "-p:NuGetAudit=false",
                "-p:ContinuousIntegrationBuild=true",
                "-p:EnableSourceLink=false",
                f"-p:BloodNativeAssets={assets}",
            ],
            cwd=ROOT,
            check=True,
        )
    (package,) = destination.glob("*.nupkg")
    normalize_package(package)
    verify_package(package, version, binaries, commit)
    print(f"Verified {package.name} for {', '.join(sorted(binaries))}")
