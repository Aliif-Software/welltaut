"""Select tested files from one successful upstream SDK run. Never build or publish here."""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import subprocess
import tarfile
import xml.etree.ElementTree as et
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPO = "Aliif-Software/welltaut"
BRANCH = "main"
WORKFLOW = ".github/workflows/blood-native.yml"
CI_WORKFLOW = ".github/workflows/ci.yml"
MAX_COMPARE_FILES = 300
RUNTIMES = {f"{os_name}-{cpu}" for os_name in ("linux", "osx", "win") for cpu in ("x64", "arm64")}
PACKAGES = ("@welltaut/core", "@welltaut/json-schema", "@welltaut/react", "@welltaut/angular", "welltaut")
MODES = ("inspect", "stage-npm", "publish-pypi", "sign", "publish-nuget", "draft")


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def api(path: str) -> bytes:
    return subprocess.check_output(["gh", "api", f"repos/{REPO}/{path}"])


def read_ci_paths(workflow_path: Path | None = None) -> list[str]:
    source = (workflow_path or ROOT / CI_WORKFLOW).read_text(encoding="utf-8").splitlines()
    patterns: list[str] = []
    in_push = False
    in_paths = False
    for line in source:
        if re.match(r"^  \S", line):
            in_push = line.startswith("  push:")
            in_paths = False
            continue
        if in_push and re.match(r"^    paths:", line):
            in_paths = True
            continue
        if in_paths:
            match = re.match(r"^      - (.+)$", line)
            if not match:
                if line.strip() and not line.lstrip().startswith("#"):
                    break
                continue
            item = match[1].strip()
            if len(item) >= 2 and item[0] == item[-1] and item[0] in ("'", '"'):
                item = item[1:-1]
            patterns.append(item)
    if not patterns:
        raise ValueError("Could not read on.push.paths from ci.yml")
    return patterns


def glob_to_regex(pattern: str) -> re.Pattern[str]:
    parts: list[str] = ["^"]
    index = 0
    while index < len(pattern):
        char = pattern[index]
        if char == "*":
            if index + 1 < len(pattern) and pattern[index + 1] == "*":
                if index + 2 < len(pattern) and pattern[index + 2] == "/":
                    parts.append("(?:.*/)?")
                    index += 3
                    continue
                parts.append(".*")
                index += 2
                continue
            parts.append("[^/]*")
        elif char == "?":
            parts.append("[^/]")
        else:
            parts.append(re.escape(char))
        index += 1
    parts.append("$")
    return re.compile("".join(parts))


def matches_github_paths(filename: str, patterns: list[str]) -> bool:
    matched = False
    for pattern in patterns:
        negated = pattern.startswith("!")
        raw = pattern[1:] if negated else pattern
        if glob_to_regex(raw).match(filename):
            matched = not negated
    return matched


def check_run(run: dict, commit: str) -> None:
    if (
        run["repository"]["full_name"] != REPO
        or run["head_repository"]["full_name"] != REPO
        or run["head_branch"] != BRANCH
        or run["head_sha"] != commit
        or run["event"] not in ("push", "workflow_dispatch")
        or run["path"] != WORKFLOW
        or run["status"] != "completed"
        or run["conclusion"] != "success"
    ):
        raise ValueError(f"Expected a successful upstream Blood workflow on this exact {BRANCH} commit")


def check_ci(commit: str) -> None:
    runs = json.loads(
        api(f"actions/workflows/ci.yml/runs?branch={BRANCH}&event=push&head_sha={commit}&per_page=20")
    )["workflow_runs"]
    matching = [item for item in runs if item["head_sha"] == commit]
    if matching:
        if any(item["status"] == "completed" and item["conclusion"] == "success" for item in matching):
            return
        raise ValueError(f"The workspace CI must pass on the same {BRANCH} commit")
    latest = json.loads(
        api(f"actions/workflows/ci.yml/runs?branch={BRANCH}&event=push&status=success&per_page=1")
    )["workflow_runs"]
    if not latest:
        raise ValueError(f"The workspace CI must pass on {BRANCH} before release")
    ci_sha = latest[0]["head_sha"]
    comparison = json.loads(api(f"compare/{ci_sha}...{commit}"))
    files = comparison.get("files")
    if comparison.get("status") not in ("ahead", "identical") or not isinstance(files, list):
        raise ValueError(f"Cannot confirm workspace CI coverage between {ci_sha} and {commit}")
    if len(files) >= MAX_COMPARE_FILES:
        raise ValueError(f"Too many changed files since workspace CI run {ci_sha}; run ci.yml on {commit}")
    patterns = read_ci_paths()
    for entry in files:
        for key in ("filename", "previous_filename"):
            name = entry.get(key)
            if name and matches_github_paths(name, patterns):
                raise ValueError(f"The workspace CI must pass for changed file {name}")


def download(run_id: str, commit: str, name: str, filename: str) -> bytes:
    if not re.fullmatch(r"[1-9][0-9]*", run_id):
        raise ValueError("Supply a numeric GitHub Actions run ID")
    run = f"actions/runs/{run_id}"
    check_run(json.loads(api(run)), commit)
    check_ci(commit)
    artifacts = json.loads(api(f"{run}/artifacts?per_page=100"))["artifacts"]
    matching = [a for a in artifacts if a["name"] == name and not a["expired"]]
    if len(matching) != 1:
        raise ValueError(f"Expected one unexpired {name} artifact in run {run_id}")
    artifact = matching[0]
    data = api(f"actions/artifacts/{artifact['id']}/zip")
    if artifact["digest"] != "sha256:" + sha256(data):
        raise ValueError("Artifact digest differs from GitHub's record")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if archive.namelist() != [filename]:
            raise ValueError(f"Expected only {filename} in {name}")
        return archive.read(filename)


def check_nuget(data: bytes, version: str, commit: str, *, signed: bool) -> None:
    with zipfile.ZipFile(io.BytesIO(data)) as package:
        names = package.namelist()
        if len(names) != len(set(names)) or (".signature.p7s" in names) != signed:
            raise ValueError("Unexpected NuGet signature state or duplicate entries")
        info = et.fromstring(package.read("WellTaut.nuspec")).find("{*}metadata")
        if info is None or info.findtext("{*}id") != "WellTaut" or info.findtext("{*}version") != version:
            raise ValueError("NuGet package identity mismatch")
        repo = info.find("{*}repository")
        if (
            repo is None
            or repo.get("commit") != commit
            or repo.get("url", "").lower() != f"https://github.com/{REPO}".lower()
        ):
            raise ValueError("NuGet source commit mismatch")
        expected = {f"runtimes/{rid}/native/welltaut.native" for rid in RUNTIMES}
        if expected != {name for name in names if name.startswith("runtimes/")}:
            raise ValueError("NuGet must include the complete native matrix")
    # dotnet nuget verify checks the actual signature and signer in the publishing job.


def npm_packages(version: str) -> dict[str, str]:
    return {f"{name.lstrip('@').replace('/', '-')}-{version}.tgz": name for name in PACKAGES}


def check_npm(data: bytes, name: str, version: str) -> None:
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as package:
        names = set()
        for entry in package:
            parts = entry.name.split("/")
            if (not entry.isfile() or parts[0] != "package" or len(parts) < 2
                    or any(part in ("", ".", "..") or "\\" in part for part in parts)
                    or entry.name in names):
                raise ValueError("Invalid npm archive entry")
            names.add(entry.name)
        if "package/package.json" not in names:
            raise ValueError("Missing npm package manifest")
        manifest = json.load(package.extractfile("package/package.json"))
    if (
        manifest["name"] != name
        or manifest["version"] != version
        or manifest["publishConfig"]["tag"] != "blood"
        or manifest["publishConfig"]["access"] != "public"
        or manifest["repository"]["url"] != f"https://github.com/{REPO}"
        or (name != "@welltaut/core" and manifest["dependencies"]["@welltaut/core"] != "^" + version)
    ):
        raise ValueError(f"Unexpected package identity, Core dependency or dist-tag for {name}")


def read_sdk(data: bytes, version: str, commit: str) -> dict[str, bytes]:
    files = {}
    # Never extract a downloaded archive into the checkout. Only fixed names are written below.
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for entry in archive:
            if not entry.isfile() or not entry.name.startswith("sdk/") or entry.name[4:] in files:
                raise ValueError("Invalid SDK entry")
            files[entry.name[4:]] = archive.extractfile(entry).read()
    manifest = files.pop("SHA256SUMS")
    expected = "".join(f"{sha256(value)}  {key}\n" for key, value in sorted(files.items()))
    if expected.encode() != manifest:
        raise ValueError("SDK checksums do not match the archived files")
    sdk = json.loads(files["manifest.json"])
    if sdk["version"] != version or sdk["runtimes"] != sorted(RUNTIMES) or sdk["cpu"] != "generic":
        raise ValueError("Expected this SDK version with all six generic native builds")
    for filename, name in npm_packages(version).items():
        check_npm(files["npm/" + filename], name, version)
    check_nuget(files[f"nuget/WellTaut.{version}.nupkg"], version, commit, signed=False)
    with zipfile.ZipFile(io.BytesIO(files[f"python/welltaut-{version}-py3-none-any.whl"])) as wheel:
        if wheel.read("welltaut/welltaut.wasm") != files["welltaut.wasm"]:
            raise ValueError("Python wheel and SDK use different WebAssembly modules")
    return files


def select(
    mode: str, run_id: str, version: str, commit: str, *, signed_nuget: bool = False
) -> dict[str, bytes]:
    nuget = f"WellTaut.{version}.nupkg"
    if mode == "publish-nuget" and signed_nuget:
        signed = download(run_id, commit, "nuget-signed", nuget)
        check_nuget(signed, version, commit, signed=True)
        return {nuget: signed}
    archive = f"welltaut-sdk-{version}-linux-x64.tar.gz"
    data = download(run_id, commit, "sdk-candidate", archive)
    files = read_sdk(data, version, commit)
    if mode == "stage-npm":
        return {name: files["npm/" + name] for name in npm_packages(version)}
    if mode == "publish-pypi":
        wheel = f"welltaut-{version}-py3-none-any.whl"
        return {wheel: files["python/" + wheel]}
    # Author signing is optional for NuGet previews because NuGet.org applies
    # its own repository signature on ingest. Pass --signed when publishing an
    # author-signed package produced by delivery=sign.
    if mode in ("sign", "publish-nuget"):
        return {nuget: files["nuget/" + nuget]}
    if mode in ("draft", "inspect"):
        return {archive: data, "SHA256SUMS": f"{sha256(data)}  {archive}\n".encode()}
    raise ValueError("Unknown delivery mode")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--mode", choices=MODES, default="inspect")
    parser.add_argument(
        "--signed",
        action="store_true",
        help="Require nuget-signed from a signing run for publish-nuget",
    )
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.signed and args.mode != "publish-nuget":
        parser.error("--signed requires --mode publish-nuget")
    source = (ROOT / "core/package.blood").read_text()
    match = re.search(r'^\s*version: "(\d+\.\d+\.\d+)"', source, re.MULTILINE)
    if not match or match[1] != args.version:
        parser.error("Confirm the exact version in core/package.blood")
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    branch = json.loads(api(f"branches/{BRANCH}"))
    if branch["commit"]["sha"] != commit:
        parser.error(f"Check out the current upstream {BRANCH} commit")
    files = select(args.mode, args.run, args.version, commit, signed_nuget=args.signed)
    print(f"WellTaut {args.version} at {commit} from run {args.run}")
    if args.output:
        args.output.mkdir(parents=True)
    for name, data in files.items():
        print(f"{sha256(data)}  {name}")
        if args.output:
            (args.output / name).write_bytes(data)
    if os.environ.get("GITHUB_OUTPUT") and args.mode in ("sign", "publish-nuget"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as out:
            print("sha256=" + sha256(next(iter(files.values()))), file=out)


if __name__ == "__main__":
    main()
