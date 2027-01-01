using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "invoice", worker = (
      compatibilityDate = "2026-01-01",
      modules = [
        (name = "conformance/worker-test.mjs", esModule = embed "worker-test.mjs"),
        (name = "conformance/worker-fixture.mjs", esModule = embed "worker-fixture.mjs"),
        (name = "build/blood/edge.mjs", esModule = embed "../build/blood/edge.mjs"),
        (name = "build/blood/welltaut.wasm", wasm = embed "../build/blood/core/dist/welltaut.wasm")
      ]
    ))
  ]
);
