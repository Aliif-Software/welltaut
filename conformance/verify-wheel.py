"""Check the Python distribution without requiring a Wasmtime installation."""

import sys
from email import message_from_bytes
from pathlib import Path
from zipfile import ZipFile

version = sys.argv[1]
stem = f"welltaut_blood-{version}"
dist = f"{stem}.dist-info"
with ZipFile(Path("python") / f"{stem}-py3-none-any.whl") as wheel:
    assert wheel.testzip() is None
    metadata = message_from_bytes(wheel.read(f"{dist}/METADATA"))
    assert metadata["Name"] == "welltaut-blood"
    assert metadata["Version"] == version
    assert metadata.get_all("Requires-Dist") == ["wasmtime>=49,<52"]
    # Reproducible CLI tests use a pinned member of the library's supported range.
    assert Path("examples/blood/requirements.txt").read_text().strip() == "wasmtime==51.0.0"
    assert wheel.read(f"{dist}/licenses/LICENSE") == Path("LICENSE").read_bytes()
    assert wheel.read("welltaut_blood/welltaut.wasm") == Path("welltaut.wasm").read_bytes()
    source = Path("bindings/python/src/welltaut_blood")
    for name in [*source.glob("*.py"), source / "py.typed"]:
        data = wheel.read(f"welltaut_blood/{name.name}")
        assert data == name.read_bytes(), name
        if name.suffix == ".py":
            compile(data, name.name, "exec")
