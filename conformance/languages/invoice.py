"""Run the same invoices on one shared Wasmtime instance per process."""
import json
import sys
from time import perf_counter

from welltaut import Runtime, WtEngine


def sample_memory():
    print("ready", flush=True)
    if not sys.stdin.readline():
        raise EOFError("Missing benchmark acknowledgement")


def graph(runtime, path):
    with open(path) as source:
        fields = json.load(source)
    pairs = len(fields) // 2
    with WtEngine(runtime) as engine:
        def edits(start, stop):
            for i in range(start, stop):
                index = i % pairs
                change = engine.set_value(f"in_{index}", 500 + i)
                if change.changes[f"out_{index}"] != 1001 + 2 * i:
                    raise ValueError("Bad graph edit")

        start = perf_counter()
        engine.compile(fields)
        compiled = perf_counter()
        edits(0, 100)
        edited = perf_counter()
        sample_memory()
        resumed = perf_counter()
        edits(100, 1100)
        warm = perf_counter() - resumed
        if fields["in_0"]["value"] != 0 or engine.view.get_value(f"out_{1099 % pairs}") != 3199:
            raise ValueError("Bad final value")
        print((compiled - start) * 1000, (edited - compiled) * 1000, warm * 1000)


def check(total, qty):
    if total != totals[qty - 2]:
        raise ValueError(f"Unexpected invoice total {total!r}")


def invoice(runtime):
    with WtEngine(runtime) as engine:
        engine.compile(schema)
        check(engine.export_state()["values"]["total"], 3)


def edit(engine, index):
    qty = 2 + index % 2
    check(engine.set_value("qty", qty).changes["total"], qty)


with Runtime() as runtime:
    if sys.argv[1] == "graph":
        graph(runtime, sys.argv[2])
        sys.exit(0)
    schema = json.loads(sys.argv[1])
    totals = json.loads(sys.argv[2])
    invoice(runtime)
    sample_memory()
    start = perf_counter()
    for i in range(100):
        invoice(runtime)
    repeat = perf_counter() - start

    with WtEngine(runtime) as engine:
        engine.compile(schema)
        for i in range(100):
            edit(engine, i)
        start = perf_counter()
        for i in range(1000):
            edit(engine, i)
        print(repeat * 1000, (perf_counter() - start) * 1000)
