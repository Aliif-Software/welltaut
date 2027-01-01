"""Provision a verified Blood release into a fresh GitHub Actions runner directory."""

import hashlib
import os
import platform
import subprocess
import tarfile
from pathlib import Path

VERSION = "0.0.30"
ARCHIVES = {
    "linux-arm64": ("linux-arm64.tar.gz", "db755c912a1de54152ba1cb7bebcc0cf7266356416df4f29e650df3bae96a387"),
    "linux-x64": ("linux-x86_64.tar.gz", "634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab"),
    "darwin-arm64": (
        "macos-arm64.tar.gz",
        "302e8fa1c7cdf15822870f8c4577eb7fd1f4796f06beedba6f545f2ac55007ed",
    ),
    "windows-x64": ("windows-x86_64.zip", "cd2afe5aeeb4a63d72cf7800b27bb349a99b069ddbae7592852778dbf9fddbec"),
}
INSTALLER_SHA256 = "65312de2da87419dd4a60c38e50d41441c3e292e21a97235ced05e5b0eee9c50"


def download(url: str, destination: Path, expected: str) -> None:
    subprocess.run(
        ["curl", "-fsSL", "--retry", "3", "--max-time", "300", "-o", destination, url],
        check=True,
    )
    with destination.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if digest != expected:
        raise ValueError(f"Checksum mismatch for {destination.name}")


def install(system: str, temp: Path) -> Path:
    target, digest = ARCHIVES[system]
    archive = temp / f"blood-{VERSION}-{target}"
    url = f"https://github.com/anomalyco/blood/releases/download/v{VERSION}/{archive.name}"
    download(url, archive, digest)
    root = temp / "blood"
    if archive.suffix != ".zip":
        root.mkdir()
        with tarfile.open(archive) as release:
            release.extractall(root, filter="data")
        return root

    # The Windows installer also restores standard-library proof timestamps.
    script = temp / "install.ps1"
    url = f"https://raw.githubusercontent.com/anomalyco/blood/v{VERSION}/tools/install/install.ps1"
    download(url, script, INSTALLER_SHA256)
    checksums = temp / "SHA256SUMS.txt"
    checksums.write_text(f"{digest}  {archive.name}\n", encoding="ascii")
    subprocess.run(
        [
            "pwsh",
            "-NoProfile",
            "-File",
            script,
            "-ArchivePath",
            archive,
            "-ChecksumsPath",
            checksums,
            "-InstallRoot",
            root,
            "-NoPathUpdate",
        ],
        check=True,
    )
    return root / "bin"


if __name__ == "__main__":
    package = Path("core/package.blood").read_text(encoding="utf-8")
    if f'toolchain: "{VERSION}"' not in package:
        raise ValueError("Update the pinned Blood release and checksums to match core/package.blood")
    machine = platform.machine().lower()
    cpu = {"x86_64": "x64", "amd64": "x64", "arm64": "arm64", "aarch64": "arm64"}[machine]
    binary = install(f"{platform.system().lower()}-{cpu}", Path(os.environ["RUNNER_TEMP"]))
    with Path(os.environ["GITHUB_PATH"]).open("a", encoding="utf-8") as output:
        print(binary, file=output)
