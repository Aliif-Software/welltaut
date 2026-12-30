"""Time verified public SDK calls in fresh processes on macOS or Linux."""
import argparse
import json
import math
import os
from pathlib import Path
import platform
import select
import shutil
from statistics import median
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SDK = ROOT / "build/blood/sdk"
CASES = {
    "Number": ({"value": 12}, [24, 36]),
    "Decimal": ({"value": "12.49", "precision": "DECIMAL"}, ["24.98", "37.47"]),
}


def build(args, work, env):
    subprocess.run(args, cwd=work, env=env, check=True, stdout=sys.stderr)


def managed(work, env, version):
    # Build against each locally installed, supported SDK. Isolate NuGet
    # to avoid loading an older native binary with the same preview version.
    sdks = subprocess.check_output(["dotnet", "--list-sdks"], text=True, env=env)
    targets = {int(line.split(".")[0]): line.split()[0] for line in sdks.splitlines() if line.strip()}
    available = sorted(targets.keys() & {8, 9, 10, 11})
    if not available:
        raise RuntimeError("Install a supported .NET SDK")
    for major in available:
        dest = work / f"net{major}"
        dest.mkdir()
        (dest / "global.json").write_text(json.dumps({"sdk": {"version": targets[major]}}))
        shutil.copyfile(HERE / "Program.cs", dest / "Program.cs")
        (dest / "Invoice.csproj").write_text(f"""<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net{major}.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <ImplicitUsings>enable</ImplicitUsings>
  </PropertyGroup>
  <ItemGroup><PackageReference Include="WellTaut" Version="{version}" /></ItemGroup>
</Project>
""")
        build(["dotnet", "build", "-c", "Release", "--disable-build-servers",
               "--source", SDK / "nuget", "-p:NuGetAudit=false", "-v:q", "-o", dest / "out"], dest, env)
        yield f"C# / .NET {major}", ["dotnet", dest / "out/Invoice.dll"]


def prepare(work, env):
    version = json.loads((SDK / "manifest.json").read_text())["version"]
    build(["tar", "-xzf", SDK / f"npm/welltaut-core-{version}.tgz"], work, env)
    # Resolve the npm package normally from the benchmark's own directory.
    modules = work / "node_modules/@welltaut"
    modules.mkdir(parents=True)
    (work / "package").rename(modules / "core")
    shutil.copyfile(HERE / "invoice.mjs", work / "invoice.mjs")
    python = os.environ.get("WT_WASMTIME_PYTHON", sys.executable)
    build(["uv", "pip", "install", "--offline", "--no-cache", "--no-deps", "--python", python,
           "--target", work, SDK / f"python/welltaut-{version}-py3-none-any.whl"], work, env)
    shutil.copyfile(HERE / "invoice.py", work / "invoice.py")
    prefix = os.environ.get("JSON_C_PREFIX") or next(
        (p for p in ("/opt/homebrew/opt/json-c", "/usr/local/opt/json-c") if Path(p).exists()), None)
    flags = [f"-I{prefix}/include", f"-L{prefix}/lib"] if prefix else []
    native = SDK / "bindings/c"
    shutil.copyfile(SDK / "welltaut.native", work / "welltaut.native")
    origin = "@loader_path" if sys.platform == "darwin" else "$ORIGIN"
    build([os.environ.get("CC", "cc"), "-std=c11", "-O3", "-Wall", "-Wextra", "-Werror",
           f"-I{SDK}", f"-I{native}", *flags, HERE / "invoice.c", *sorted(native.glob("*.c")),
           "-ljson-c", "./welltaut.native", f"-Wl,-rpath,{origin}", "-o", "invoice"], work, env)
    return {
        "TypeScript": ["node", "invoice.mjs"],
        "Blood / Node": ["node", "invoice.mjs"],
        "Python / Wasmtime": [python, "invoice.py"],
        "C / json-c": [work / "invoice"],
        **dict(managed(work, env, version)),
    }


def measure(name, command, case, work, env):
    if isinstance(case, int):
        args = [*command, "graph", work / f"{case}.json"]
    else:
        price, totals = CASES[case]
        schema = {"price": price, "qty": {"value": 3}, "total": {"rule": "price * qty"}}
        args = [*command, json.dumps(schema), json.dumps(totals)]
    if command[0] == "node":
        args.append("@welltaut/core" if name == "Blood / Node" else (ROOT / "packages/core/dist/index.mjs").as_uri())
    # Observe RSS from one parent while the child waits, either after closing
    # the first invoice or with a flat graph still open after 100 edits.
    start = perf_counter()
    with subprocess.Popen(args, cwd=work, env=env, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as child:
        try:
            if not select.select([child.stdout], [], [], 120)[0]:
                raise TimeoutError(f"{name} timed out on {case}")
            ready = child.stdout.readline().strip()
            first = (perf_counter() - start) * 1000
            if ready != "ready":
                raise RuntimeError(f"{name} failed before the RSS sample for {case}: {ready!r}")
            rss = int(subprocess.check_output(["ps", "-o", "rss=", "-p", str(child.pid)], text=True)) / 1024
            output, _ = child.communicate("\n", timeout=120)
        finally:
            if child.poll() is None:
                child.kill()
    if child.returncode:
        raise RuntimeError(f"{name} exited with {child.returncode}")
    times = list(map(float, output.split()))
    if not all(math.isfinite(x) and x > 0 for x in (first, rss, *times)):
        raise ValueError("Invalid measurement")
    if isinstance(case, int):
        compiled, edits, warm = times
        return dict(compile_ms=compiled, rss_mib=rss, edit_us=edits * 10, warm_edit_us=warm)
    # Milliseconds for a batch of 1,000 edits equal microseconds per edit.
    elapsed, edits = times
    return dict(first_ms=first, rss_mib=rss, repeat_us=elapsed * 10, edit_us=edits)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=9)
    parser.add_argument("--only", choices=["invoices", "graphs"])
    parser.add_argument("--json", type=Path, help="Also save every sample")
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("--samples must be positive")
    with TemporaryDirectory(prefix="welltaut-bench-") as temp:
        work = Path(temp)
        env = dict(os.environ, NODE_DISABLE_COMPILE_CACHE="1", DOTNET_CLI_TELEMETRY_OPTOUT="1",
                   DOTNET_NOLOGO="1", DOTNET_CLI_HOME=temp, NUGET_PACKAGES=str(work / "cache"))
        hosts = prepare(work, env)
        cases = [] if args.only == "graphs" else list(CASES)
        if args.only != "invoices":
            for size in [100, 1000, 10000, 50000]:
                fields = {}
                for i in range(size // 2):
                    fields[f"in_{i}"] = {"value": i}
                    fields[f"out_{i}"] = {"rule": f"in_{i} * 2 + 1"}
                (work / f"{size}.json").write_text(json.dumps(fields))
                cases.append(size)
        data = {case: {name: [] for name in hosts} for case in cases}
        names = list(hosts)
        for i in range(args.samples):
            order = names[i % len(names):] + names[:i % len(names)]
            for case in (cases if i % 2 == 0 else reversed(cases)):
                for name in order:
                    data[case][name].append(measure(name, hosts[name], case, work, env))
            print(f"Finished round {i + 1} of {args.samples}", file=sys.stderr, flush=True)
    if args.json:
        args.json.write_text(json.dumps(data, indent=2) + "\n")
    print(f"{platform.system()} {platform.machine()}, medians of {args.samples} fresh processes per row")
    for case, results in data.items():
        if isinstance(case, int):
            print(f"\n### {case:,} fields\n")
            print("| Host | Compile (ms) | RSS (MiB) | First 100 (µs/edit) | Next 1,000 (µs/edit) |")
            print("| --- | ---: | ---: | ---: | ---: |")
        else:
            print(f"\n### {case}\n")
            print("| Host | Launch to invoice (ms) | RSS (MiB) | Repeat (µs) | Edit (µs) |")
            print("| --- | ---: | ---: | ---: | ---: |")
        for name, rows in results.items():
            cells = [f"{median(row[key] for row in rows):.3f}" for key in rows[0]]
            print("|", name, "|", " | ".join(cells), "|")


if __name__ == "__main__":
    main()
