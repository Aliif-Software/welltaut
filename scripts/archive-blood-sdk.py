"""Package the local SDK with stable timestamps, permissions and entry order."""

import gzip
import hashlib
import json
import sys
import tarfile
from pathlib import Path

from blood_nuget import verify_package


def pack(sdk: Path, destination: Path) -> None:
    (package,) = (sdk / "nuget").glob("*.nupkg")
    metadata = json.loads((sdk / "manifest.json").read_bytes())
    if metadata["rid"] not in metadata["runtimes"]:
        raise ValueError("The SDK is missing its host runtime")
    assets = {
        rid: (sdk if rid == metadata["rid"] else sdk / "native" / rid) / "welltaut.native"
        for rid in metadata["runtimes"]
    }
    verify_package(package, metadata["version"], assets)
    manifest = sdk / "SHA256SUMS"
    # IDE design-time builds can populate these folders as soon as the
    # staged project files appear, even during a clean local build.
    paths = sorted(
        path for path in sdk.rglob("*")
        if path.is_file() and path != manifest and not {"bin", "obj"}.intersection(path.relative_to(sdk).parts)
    )
    lines = [
        f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.relative_to(sdk).as_posix()}\n"
        for path in paths
    ]
    manifest.write_bytes("".join(lines).encode("utf-8"))
    with (
        destination.open("wb") as target,
        gzip.GzipFile(filename="", mode="wb", fileobj=target, mtime=0) as compressed,
        tarfile.open(fileobj=compressed, mode="w", format=tarfile.USTAR_FORMAT) as archive,
    ):
        for path in [manifest, *paths]:
            name = path.relative_to(sdk).as_posix()
            info = tarfile.TarInfo("sdk/" + name)
            info.mode = 0o755 if path.name == "welltaut.native" else 0o644
            info.size = path.stat().st_size
            with path.open("rb") as stream:
                archive.addfile(info, stream)
    print(f"Packed {len(paths)} SDK files into {destination}")


if __name__ == "__main__":
    pack(Path(sys.argv[1]), Path(sys.argv[2]))
