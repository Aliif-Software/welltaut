"""Run the SDK's WebAssembly module directly from the source tree or extracted SDK."""

import argparse
import json
import sys
from pathlib import Path


def main() -> None:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bindings/python/src"))
    from welltaut_blood import Runtime

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--calculate", action="store_true", help="Run independent calculations")
    parser.add_argument("module", type=Path)
    parser.add_argument("inputs", type=Path, nargs="+")
    args = parser.parse_args()
    with Runtime(args.module) as runtime:
        if args.calculate:
            for path in args.inputs:
                print(json.dumps(runtime.calculate(path.read_bytes())))
        else:
            with runtime.session() as execute:
                for path in args.inputs:
                    print(json.dumps(execute(path.read_bytes())))


if __name__ == "__main__":
    main()
