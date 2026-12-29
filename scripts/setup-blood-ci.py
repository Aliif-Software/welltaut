"""Provision a verified Blood release into a fresh GitHub Actions runner directory."""

import hashlib
import os
import platform
import subprocess
import tarfile
from pathlib import Path

VERSION = "0.0.25"
ARCHIVES = {
    "linux-arm64": ("linux-arm64.tar.gz", "68a0dd09f4386ee8a39c4120857e015fc94afa1830ca98341bb7a0fb294b2249"),
    "linux-x64": ("linux-x86_64.tar.gz", "0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84"),
    "darwin-arm64": (
        "macos-arm64.tar.gz",
        "d480f13c805a11a829297fd5dcc9cb0cef71fbcbbacae87725dd3edaabdbe566",
    ),
    "windows-x64": ("windows-x86_64.zip", "5a1b0c39c73243f5371d05e60f9f9880255f1d8e3b5069a86c4c77f4bf81b914"),
}
INSTALLER_SHA256 = "d9d321a1b85fa34f6dd2ba8ebcf2ab4229d657381c043e84cebd7d6b281574df"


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
