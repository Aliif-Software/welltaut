"""Exercise native package validation without requiring foreign runtimes."""

import json
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
driver = runpy.run_path(str(ROOT / "scripts/blood-native.py"))
RIDS = set(driver["TARGETS"].values())


def image(rid: str) -> bytes:
    """Minimal machine and library-kind records for the format checks only."""
    system, arch = rid.split("-")
    arm = arch == "arm64"
    data = bytearray(128)
    if system == "linux":
        data[:6] = b"\x7fELF\x02\x01"
        data[16] = 3  # ET_DYN
        data[18] = 183 if arm else 62
    elif system == "osx":
        data[:4] = b"\xcf\xfa\xed\xfe"
        data[4:8] = (0x100000C if arm else 0x1000007).to_bytes(4, "little")
        data[12] = 6  # MH_DYLIB
    else:
        data[:2] = b"MZ"
        data[60] = 64
        data[64:68] = b"PE\0\0"
        data[68:70] = (0xAA64 if arm else 0x8664).to_bytes(2, "little")
        data[87] = 0x20  # IMAGE_FILE_DLL
    return bytes(data)


class NativeAssets(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name) / "inputs"
        self.out = Path(temp.name) / "out"
        for rid in RIDS:
            folder = self.source / rid
            folder.mkdir(parents=True)
            (folder / "welltaut.native").write_bytes(image(rid))
            (folder / "welltaut.h").write_bytes(b"common header")
            metadata = driver["metadata"](folder, rid)
            (folder / "native.json").write_text(json.dumps(metadata))

    def collect(self) -> None:
        driver["collect"](self.source, self.out, matrix=True)

    def test_complete_and_clean(self) -> None:
        self.collect()
        self.assertEqual({path.name for path in self.out.iterdir()}, RIDS)
        for rid in RIDS:
            self.assertEqual((self.out / rid / "welltaut.native").read_bytes(), image(rid))
        with self.assertRaisesRegex(ValueError, "must be empty"):
            self.collect()

    def test_missing_or_unexpected_target(self) -> None:
        path = self.source / "win-arm64"
        moved = path.rename(self.source.parent / "moved")
        with self.assertRaisesRegex(ValueError, "Missing native runtimes.*win-arm64"):
            self.collect()
        moved.rename(self.source / "unknown")
        with self.assertRaisesRegex(ValueError, "Unexpected or duplicate"):
            self.collect()
        self.assertFalse(self.out.exists())

    def test_stale_and_mismatched_inputs(self) -> None:
        folder = self.source / "win-x64"
        path = folder / "native.json"
        saved = json.loads(path.read_bytes())
        for field in ("source", "cpu", "sha256", "rid"):
            with self.subTest(field=field):
                path.write_text(json.dumps({**saved, field: "different"}))
                with self.assertRaisesRegex(ValueError, "mismatched"):
                    self.collect()
        path.write_text(json.dumps(saved))
        (folder / "welltaut.h").write_bytes(b"incorrect ABI")
        with self.assertRaisesRegex(ValueError, "Inconsistent native ABI"):
            self.collect()
        self.assertFalse(self.out.exists())

    def test_binary_kind_and_architecture(self) -> None:
        for rid in RIDS:
            with self.subTest(rid=rid):
                data = bytearray(image(rid))
                offset = {"linux": 16, "osx": 12, "win": 87}[rid.split("-")[0]]
                data[offset] = 0
                self.assertEqual(driver["binary_runtime"](data), "")
        path = self.source / "linux-x64/welltaut.native"
        path.write_bytes(image("linux-arm64"))
        with self.assertRaisesRegex(ValueError, "architecture"):
            self.collect()

    def test_windows_cross_link_uses_arm64_only(self) -> None:
        root = self.source.parent / "Windows Kits"
        vc = root / "VC"
        env = {
            "WINDOWSSDKDIR": str(root),
            "WINDOWSSDKVERSION": "10.0.22621.0/",
            "VCTOOLSINSTALLDIR": str(vc),
            "LIB": str(vc / "lib/x64"),
        }
        kit = root / "Lib/10.0.22621.0"
        libs = [vc / "lib/arm64", kit / "ucrt/arm64", kit / "um/arm64"]
        with self.assertRaisesRegex(ValueError, "Visual Studio ARM64"):
            driver["windows_arm64_libraries"](env)
        for lib in libs:
            lib.mkdir(parents=True)
        self.assertEqual(driver["windows_arm64_libraries"](env).split(";"), list(map(str, libs)))

    def test_local_assets_cannot_replace_host(self) -> None:
        with patch.dict("os.environ", {"WT_NATIVE_ASSETS": str(self.source)}):
            host = self.source / driver["runtime_id"]()
            with self.assertRaisesRegex(ValueError, "duplicate"):
                driver["collect"](host, self.out, matrix=False)


if __name__ == "__main__":
    unittest.main()
