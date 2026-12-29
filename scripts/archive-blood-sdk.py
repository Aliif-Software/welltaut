"""Package the local SDK with stable timestamps, permissions and entry order."""

import gzip
import hashlib
import io
import sys
import tarfile
import zipfile
from pathlib import Path


def normalize_package(path: Path) -> None:
    """Preserve dotnet pack's files, including the assembly and commit metadata."""
    data = io.BytesIO()
    with zipfile.ZipFile(path) as source, zipfile.ZipFile(data, "w") as output:
        if ".signature.p7s" in source.namelist():
            raise ValueError("Normalize a local NuGet package before signing it")
        for name in sorted(source.namelist()):
            entry = zipfile.ZipInfo(name)  # Fixed ZIP epoch of 1980-01-01.
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            output.writestr(entry, source.read(name), compress_type=zipfile.ZIP_DEFLATED)
    path.write_bytes(data.getvalue())


def pack(sdk: Path, destination: Path) -> None:
    (package,) = (sdk / "nuget").glob("*.nupkg")
    normalize_package(package)
    manifest = sdk / "SHA256SUMS"
    paths = sorted(p for p in sdk.rglob("*") if p.is_file() and p != manifest)
    lines = [
        f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.relative_to(sdk).as_posix()}\n"
        for path in paths
    ]
    manifest.write_bytes("".join(lines).encode("utf-8"))
    with destination.open("wb") as target:
        with gzip.GzipFile(filename="", mode="wb", fileobj=target, mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode="w", format=tarfile.USTAR_FORMAT) as archive:
                for path in [manifest, *paths]:
                    name = path.relative_to(sdk).as_posix()
                    info = tarfile.TarInfo("sdk/" + name)
                    info.mode = 0o755 if name == "welltaut.native" else 0o644
                    info.size = path.stat().st_size
                    with path.open("rb") as stream:
                        archive.addfile(info, stream)
    print(f"Packed {len(paths)} SDK files into {destination}")


if __name__ == "__main__":
    pack(Path(sys.argv[1]), Path(sys.argv[2]))
