# Roadmap

`0.1.0` is shipped. This document records the completed `0.1.0` baseline and planned follow-up work.
Issues and pull requests are welcome.

## Shipped in `0.1.0`

- Composed core architecture (`WtEngine` plus `WtValidation`, zero `protected` inheritance surface,
  modular core runtimes) re-exported under both `@welltaut/core` and `welltaut`.
- Locked stable core API tier (`compile`, `dispatch`, `batch`, `execute`, `preview`, `ChangeSet`,
  `exportState`, `importState`, collection row identity, and `ErrorCode`).
- Strict boolean validation and visibility semantics, prototype-pollution guards, linear-time
  `MATCH` and `email` validation guards, bounded fixed-point decimal math (`PrecisionMode.Decimal`),
  and dual-package CJS and ESM verification.
- Headless `@welltaut/react` and partial-Ivy `@welltaut/angular` Signal Forms adapters, shared
  invoice reference demos, and Cloudflare Workers Hono reference API (`apps/edge/rules-api`).

## Post `0.1.0` Candidates

- **Pre-resolved wildcard arrays:** Pass concrete collection arrays directly into wildcard aggregate
  evaluation to bring 10,000-row `SUM` latency below 1 ms while keeping exact full-recompute
  semantics.
- **Hybrid delta-based `EngineHistory`:** Record compact value deltas for value-only commits while
  falling back to full snapshots on structural changes, cutting memory and undo cost on very large
  schemas.
- **Wider exact decimal and `BigInt` support (`0.2.0`):** Explore canonical string wire values with
  bounded internal `BigInt` arithmetic for domains requiring magnitude beyond `1e9` or scale beyond
  six decimal places.
- **Community regression fixtures:** Expand real-world domain schemas (tax-tiered invoices, mortgage
  schedules, multi-step conditional forms) alongside `fast-check` property suites.

## Contributing

Good first contributions include:

- Real-world domain schema fixtures and regression tests in `packages/core/tests/`.
- Additional `fast-check` property invariants covering nested collections, migrations, and plugins.
- Documentation examples, error message polish, and framework integration guides.

See [CONTRIBUTING.md](./CONTRIBUTING.md) and [DESIGN.md](./DESIGN.md) before opening a pull
request.
