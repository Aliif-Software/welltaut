"""Package the local SDK with stable timestamps, permissions and entry order."""

import gzip
import hashlib
import io
import json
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
    metadata = json.loads((sdk / "manifest.json").read_bytes())
    with zipfile.ZipFile(package) as managed:
        for framework in ("net8.0", "net9.0"):
            for ext in ("dll", "xml"):
                if not managed.read(f"lib/{framework}/WellTaut.Blood.{ext}"):
                    raise ValueError(f"Missing {framework} assembly or documentation")
        expected = {f"runtimes/{rid}/native/welltaut.native" for rid in metadata["runtimes"]}
        packaged = {name for name in managed.namelist() if name.startswith("runtimes/")}
        if expected != packaged or metadata["rid"] not in metadata["runtimes"]:
            raise ValueError("Inconsistent runtime list in SDK and NuGet package")
        for rid in metadata["runtimes"]:
            folder = sdk if rid == metadata["rid"] else sdk / "native" / rid
            if (
                managed.read(f"runtimes/{rid}/native/welltaut.native")
                != (folder / "welltaut.native").read_bytes()
            ):
                raise ValueError(f"NuGet binary differs from SDK for {rid}")
    manifest = sdk / "SHA256SUMS"
    paths = sorted(p for p in sdk.rglob("*") if p.is_file() and p != manifest)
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
