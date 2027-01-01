# Contributing

- Read `DESIGN.md` before changing code. It records design rules, settled contracts, verified invariants, and error codes.
- If a change conflicts with `DESIGN.md`, update it in the same pull request and explain why.

## Setup

Use Node 24 and pnpm 11.

```bash
pnpm install
pnpm run check
```

- `pnpm run check` runs `typecheck`, `lint`, `format:check`, `test`, `benchmark`, `build`, `verify:pack`, `docs:check`, and `verify:release`.
- Run `pnpm run format` before checking file lengths with `pnpm run lint:lines`.
  See [formatting rules](./FORMATTING.md#file-length) for the 600-line target and 800-line limit.
- All checks must pass before a pull request is ready.

## Layout

- `packages/core`: engine, parser, dependency graph, schema transform, validation, history, and migrations.
- `packages/json-schema`: closed JSON Schema compiler and bounded instance checker.
- `packages/welltaut`: unscoped convenience package re-exporting `@welltaut/core`.
- `packages/angular` and `packages/react`: thin framework adapters.
- `internal/focus` contains the private focus session bundled into both adapters.
- `apps/`: Angular and React invoice demos plus the Cloudflare Workers rules API.
- `apps/shared` holds the invoice schema, playground and validation helpers used by both demos.
- [`apps/docs`](./apps/docs/README.md) builds the static site from guides, the API reference and package READMEs.
- Core owns the rules and adapters read Core state. Do not reimplement visibility, validation, or coercion in adapter code.

## Writing style

- Use plain prose and prefer bullet points over lengthy paragraphs.
- Do not use em dashes, en dashes, arrows, emojis, decorative symbols, section signs, or heavy emphasis.
- Keep code and file paths in backticks.

## Changes

- Keep changes small and focused.
- Add a regression test that fails before the change and passes after it.
- Use named constants instead of repeated strings and numbers.
- Prefer discriminated unions over optional flags.
- Record breaking changes under `Unreleased` in `CHANGELOG.md`. Describe what users need to update.
- Update `API.md`, `README.md`, and relevant package READMEs when a public contract changes.

## Release notes

- Refresh `docs/BENCHMARKS.md` with `pnpm run benchmark:report` on an idle
  machine. Record the environment, sample counts and any comparison baseline.
  Run `pnpm run build` and `pnpm run verify:release` for the bundle sizes.
- Move the `Unreleased` entries into `docs/changelog/<version>.md` when preparing a release. Start
  the file with `## [<version>] - YYYY-MM-DD` and add its link at the top of `Releases` in
  `CHANGELOG.md`. Keep the `Unreleased` heading for the next changes.
- Run `pnpm run docs:generate`. The package build and pack scripts assemble the full changelog,
  and the GitHub release workflow reads the notes for the tagged version.
- The tag runs CI and stages the five npm packages in separate jobs. Approve Core on npm first,
  then approve the packages that depend on it. The GitHub release waits for all five exact versions
  to appear in the public registry.
- If staging or the publication wait fails, rerun the failed jobs to reuse the prepared tarballs.
  If npm accepted a package before its staging job failed, approve that package first so the retry
  can verify its published tarball against the original build.
