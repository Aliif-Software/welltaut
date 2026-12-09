# Changelog

Notable changes to WellTaut, with upgrade notes for breaking changes.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- React and Angular submit handlers use the current validation result when an edit arrives during
  submission.
- The rounding linter follows Decimal precision through rule dependencies and collection templates.
- Legacy decimal migration errors identify the concrete field that failed.
- GitHub releases wait for tag-specific CI and publication of all four npm packages. Failed
  staging jobs can resume independently.

### Changed

- Organized release notes by version and added a release index.
- Automatic history uses compact checkpoints for value-only edits. Structural changes and manual
  checkpoints retain full snapshots.
- Split demo routes to reduce the amount of JavaScript loaded by the app shell.

## Releases

- [0.2.0-alpha.2](docs/changelog/0.2.0-alpha.2.md) (2026-12-07). Numeric draft API and text-backed editors.
- [0.2.0-alpha.1](docs/changelog/0.2.0-alpha.1.md) (2026-12-07). Exact decimal strings and snapshot migration.
- [0.1.0](docs/changelog/0.1.0.md) (2026-12-06). First stable release.
- [0.1.0-rc.8](docs/changelog/0.1.0-rc.8.md) (2026-12-05)
- [0.1.0-rc.7](docs/changelog/0.1.0-rc.7.md) (2026-12-05). Package rename from `@aliifsoftware/eav-*` to WellTaut.
- [0.1.0-rc.6](docs/changelog/0.1.0-rc.6.md) (2026-12-05)
- [0.1.0-rc.5](docs/changelog/0.1.0-rc.5.md) (2026-12-04)
- [0.1.0-rc.4](docs/changelog/0.1.0-rc.4.md) (2026-12-03)
- [0.1.0-rc.3](docs/changelog/0.1.0-rc.3.md) (2026-12-03)
- [0.1.0-rc.2](docs/changelog/0.1.0-rc.2.md) (2026-12-03)
- [0.1.0-rc.1](docs/changelog/0.1.0-rc.1.md) (2026-12-02)
- [0.1.0-beta.5](docs/changelog/0.1.0-beta.5.md) (2026-12-01)
- [0.1.0-beta.4](docs/changelog/0.1.0-beta.4.md) (2026-12-01)
- [0.1.0-beta.3](docs/changelog/0.1.0-beta.3.md) (2026-11-29)
- [0.1.0-beta.2](docs/changelog/0.1.0-beta.2.md) (2026-11-29)
- [0.1.0-alpha.0](docs/changelog/0.1.0-alpha.0.md) (2026-07-30)
- [0.0.1](docs/changelog/0.0.1.md) (2026-04-12)
