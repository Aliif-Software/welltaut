"""Check release selection using the actual SDK archive, without publishing credentials."""

import io
import json
import runpy
import subprocess
import sys
import tarfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import blood_release as release

OUT = ROOT / "build/blood"
SDK = OUT / "sdk"
MANIFEST = json.loads((SDK / "manifest.json").read_bytes())
VERSION = MANIFEST["version"]
LOCAL = "--local" in sys.argv
REQUIRED_RUNTIMES = release.RUNTIMES
COMMIT = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
FILENAME = f"welltaut-sdk-{VERSION}-linux-x64.tar.gz"
RUN = {
    "repository": {"full_name": release.REPO},
    "head_repository": {"full_name": release.REPO},
    "head_branch": release.BRANCH,
    "head_sha": COMMIT,
    "event": "push",
    "path": release.WORKFLOW,
    "status": "completed",
    "conclusion": "success",
}


class Release(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        host = MANIFEST
        archive = f"welltaut-sdk-{VERSION}-{host['platform']}-{host['architecture']}.tar.gz"
        cls.archive = (OUT / archive).read_bytes()

        # A developer build has one native asset. Exercise selection against
        # that exact host while keeping the production gate independently tested.
        if LOCAL and len(MANIFEST["runtimes"]) == 1:
            rid = runpy.run_path(str(ROOT / "scripts/blood-native.py"))["runtime_id"]()
            if MANIFEST["runtimes"] != [rid]:
                raise AssertionError(f"Expected a local {rid} archive")
            cls.enterClassContext(patch.object(release, "RUNTIMES", {rid}))

    @unittest.skipUnless(LOCAL and len(MANIFEST["runtimes"]) == 1, "single-host archive only")
    def test_local_archive_is_not_publishable(self):
        with patch.object(release, "RUNTIMES", REQUIRED_RUNTIMES), self.assertRaisesRegex(ValueError, "six generic"):
            release.read_sdk(self.archive, VERSION, COMMIT)

    def test_only_successful_upstream_builds(self):
        release.check_run(RUN, COMMIT)
        release.check_run({**RUN, "event": "workflow_dispatch"}, COMMIT)
        for field, value in (
            ("repository", {"full_name": "other/welltaut"}),
            ("head_repository", {"full_name": "other/welltaut"}),
            ("head_branch", "blood"),
            ("head_sha", "0" * 40),
            ("event", "pull_request"),
            ("path", ".github/workflows/ci.yml"),
            ("status", "in_progress"),
            ("conclusion", "failure"),
        ):
            with self.subTest(field=field), self.assertRaises(ValueError):
                release.check_run({**RUN, field: value}, COMMIT)

    def test_numeric_run_id_required(self):
        for run in ("", "0", "1/../2", "1\n", "1?status=success"):
            with self.assertRaises(ValueError):
                release.download(run, COMMIT, "sdk-candidate", FILENAME)

    def test_download_digest_and_ci(self):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr(FILENAME, b"tested bytes")
        payload = data.getvalue()
        artifact = {
            "name": "sdk-candidate",
            "expired": False,
            "id": 7,
            "digest": "sha256:" + release.sha256(payload),
        }

        def download(*, builds=(RUN,), artifacts=(artifact,), body=payload):
            responses = [
                json.dumps(RUN),
                json.dumps({"workflow_runs": builds}),
                json.dumps({"artifacts": artifacts}),
                body,
            ]
            with patch.object(release, "api", side_effect=responses):
                return release.download("24", COMMIT, "sdk-candidate", FILENAME)

        self.assertEqual(download(), b"tested bytes")
        with (
            patch.object(
                release,
                "api",
                side_effect=[
                    json.dumps(RUN),
                    json.dumps({"workflow_runs": []}),
                    json.dumps({"workflow_runs": []}),
                ],
            ),
            self.assertRaisesRegex(ValueError, "workspace CI"),
        ):
            release.download("24", COMMIT, "sdk-candidate", FILENAME)
        with (
            patch.object(
                release,
                "api",
                side_effect=[
                    json.dumps(RUN),
                    json.dumps({"workflow_runs": [{**RUN, "conclusion": "failure"}]}),
                ],
            ),
            self.assertRaisesRegex(ValueError, "workspace CI"),
        ):
            release.download("24", COMMIT, "sdk-candidate", FILENAME)
        with self.assertRaisesRegex(ValueError, "digest"):
            download(body=payload + b"changed")
        for candidates in ([], [artifact, artifact], [{**artifact, "expired": True}]):
            with self.assertRaisesRegex(ValueError, "unexpired"):
                download(artifacts=candidates)

    def test_ci_path_filter_allows_blood_only_commits_and_blocks_ci_paths(self):
        patterns = release.read_ci_paths()
        self.assertTrue(release.matches_github_paths("packages/core/src/index.ts", patterns))
        self.assertTrue(release.matches_github_paths("apps/site/src/App.tsx", patterns))
        self.assertTrue(release.matches_github_paths("bindings/python/README.md", patterns))
        self.assertTrue(release.matches_github_paths("docs/BLOOD.md", patterns))
        self.assertFalse(release.matches_github_paths("docs/BLOOD-RELEASE.md", patterns))
        self.assertFalse(release.matches_github_paths("docs/BLOOD-NUGET.md", patterns))
        self.assertFalse(release.matches_github_paths("core/decimal.blood", patterns))
        self.assertFalse(release.matches_github_paths("scripts/blood_release.py", patterns))

        def check_compare(files, status="ahead"):
            responses = [
                json.dumps({"workflow_runs": []}),
                json.dumps({"workflow_runs": [{"head_sha": "1" * 40}]}),
                json.dumps({"status": status, "files": files}),
            ]
            with patch.object(release, "api", side_effect=responses):
                release.check_ci(COMMIT)

        check_compare([{"filename": "core/decimal.blood"}, {"filename": "scripts/blood_release.py"}])
        with self.assertRaisesRegex(ValueError, "workspace CI"):
            check_compare([{"filename": "packages/core/src/index.ts"}])
        with self.assertRaisesRegex(ValueError, "workspace CI"):
            check_compare([{"filename": "core/moved.blood", "previous_filename": "docs/BLOOD.md"}])
        with self.assertRaisesRegex(ValueError, "Cannot confirm"):
            check_compare([{"filename": "core/decimal.blood"}], status="diverged")
        with self.assertRaisesRegex(ValueError, "Too many changed files"):
            check_compare([{"filename": "core/decimal.blood"}] * release.MAX_COMPARE_FILES)

    def test_no_build_or_repack_during_selection(self):
        expected = {
            "stage-npm": sorted((SDK / "npm").glob("*.tgz")),
            "publish-pypi": list((SDK / "python").glob("*.whl")),
            "sign": list((SDK / "nuget").glob("*.nupkg")),
            "publish-nuget": list((SDK / "nuget").glob("*.nupkg")),
        }
        for mode, paths in expected.items():
            with self.subTest(mode=mode), patch.object(release, "download", return_value=self.archive):
                actual = release.select(mode, "24", VERSION, COMMIT)
                self.assertEqual(actual, {path.name: path.read_bytes() for path in paths})
        with patch.object(release, "download", return_value=self.archive):
            draft = release.select("draft", "24", VERSION, COMMIT)
            self.assertEqual(draft[FILENAME], self.archive)
            self.assertEqual(draft["SHA256SUMS"], f"{release.sha256(self.archive)}  {FILENAME}\n".encode())
            self.assertEqual(draft, release.select("inspect", "24", VERSION, COMMIT))

    def test_modified_sdk_payload(self):
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode="w:gz") as archive:
            for name, value in (("SHA256SUMS", b"0" * 64 + b"  file\n"), ("file", b"changed")):
                entry = tarfile.TarInfo("sdk/" + name)
                entry.size = len(value)
                archive.addfile(entry, io.BytesIO(value))
        with self.assertRaisesRegex(ValueError, "checksums"):
            release.read_sdk(data.getvalue(), VERSION, COMMIT)

    def test_signed_nuget_selection_requires_matching_signature_state(self):
        unsigned = (SDK / f"nuget/WellTaut.{VERSION}.nupkg").read_bytes()
        signed_buf = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(unsigned)) as src, zipfile.ZipFile(signed_buf, "w") as dst:
            for name in src.namelist():
                dst.writestr(name, src.read(name))
            dst.writestr(".signature.p7s", b"stub signature")
        signed = signed_buf.getvalue()

        with (
            patch.object(release, "download", return_value=unsigned),
            self.assertRaisesRegex(ValueError, "signature"),
        ):
            release.select("publish-nuget", "25", VERSION, COMMIT, signed_nuget=True)

        with patch.object(release, "download", return_value=signed):
            actual = release.select("publish-nuget", "25", VERSION, COMMIT, signed_nuget=True)
            self.assertEqual(actual, {f"WellTaut.{VERSION}.nupkg": signed})

        with self.assertRaisesRegex(ValueError, "signature"):
            release.check_nuget(signed, VERSION, COMMIT, signed=False)

    def test_wrong_commit_version_and_package(self):
        with self.assertRaisesRegex(ValueError, "commit"):
            release.read_sdk(self.archive, VERSION, "0" * 40)
        with self.assertRaisesRegex(ValueError, "version"):
            release.read_sdk(self.archive, VERSION + ".1", COMMIT)
        tarball = (SDK / f"npm/welltaut-core-{VERSION}.tgz").read_bytes()
        with self.assertRaisesRegex(ValueError, "identity"):
            release.check_npm(tarball, "welltaut", VERSION)


if __name__ == "__main__":
    if LOCAL:
        sys.argv.remove("--local")
    unittest.main()
