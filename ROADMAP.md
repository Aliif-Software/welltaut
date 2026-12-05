# Roadmap

This document tracks the path to `0.1.0` and planned follow-up work. Issues and pull requests are
welcome.

## Toward `0.1.0` (API Freeze)

- Stabilize the composed core architecture (`WtEngine` plus `WtValidation`, zero `protected`
  inheritance surface, modular core runtimes).
- Lock the stable core API tier (`compile`, `dispatch`, `batch`, `execute`, `preview`, `ChangeSet`,
  `exportState`, `importState`, collection row identity, and `ErrorCode`).
- Expand Linux CI benchmark reporting and release bundle-size tracking across every RC.
- Add real-world community regression schema fixtures (tax-tiered invoices, mortgage schedules,
  multi-step conditional forms) alongside expanded `fast-check` property suites.

## Post `0.1.0` Candidates

- **Pre-resolved wildcard arrays:** Pass concrete collection arrays directly into wildcard aggregate
  evaluation to bring 10,000-row `SUM` latency below 1 ms while keeping exact full-recompute
  semantics.
- **Hybrid delta-based `EngineHistory`:** Record compact value deltas for value-only commits while
  falling back to full snapshots on structural changes, cutting memory and undo cost on very large
  schemas.

## Contributing

Good first contributions include:

- Real-world domain schema fixtures and regression tests in `packages/core/tests/`.
- Additional `fast-check` property invariants covering nested collections, migrations, and plugins.
- Documentation examples, error message polish, and framework integration guides.

See [CONTRIBUTING.md](./CONTRIBUTING.md) and [DESIGN.md](./DESIGN.md) before opening a pull
request.
