# Changelog

## [0.6.2](https://github.com/gbasin/rulings/compare/v0.6.1...v0.6.2) (2027-01-01)


### Bug Fixes

* place show notices before body sections and alert stderr on --json citingReview ([#29](https://github.com/gbasin/rulings/issues/29)) ([4343fc2](https://github.com/gbasin/rulings/commit/4343fc266790517d86f3d983074b682b468c4eb8))

## [0.6.1](https://github.com/gbasin/rulings/compare/v0.6.0...v0.6.1) (2026-12-29)


### Bug Fixes

* find every gold doc in audit, whatever the git config or subdirectory ([#27](https://github.com/gbasin/rulings/issues/27)) ([6b21d36](https://github.com/gbasin/rulings/commit/6b21d3616d55c781b64f4e8977920987cb3df144))

## [0.6.0](https://github.com/gbasin/rulings/compare/v0.5.0...v0.6.0) (2026-12-29)


### Features

* point out rulings in force that cite one no longer in force ([#26](https://github.com/gbasin/rulings/issues/26)) ([f41a30e](https://github.com/gbasin/rulings/commit/f41a30e7be3ac49da37ba35518d05a67382cd4aa))


### Bug Fixes

* de-flake MCP concurrency test, lengthen upgrade drain, and pass repo root to parseRulingFile ([#24](https://github.com/gbasin/rulings/issues/24)) ([42a5398](https://github.com/gbasin/rulings/commit/42a53987090bd4a279cdf5fe935f47b74098b900))

## [0.5.0](https://github.com/gbasin/rulings/compare/v0.4.0...v0.5.0) (2026-12-28)


### Features

* incremental index, O(1) spend cache, parallel MCP reads, and local search worker ([#22](https://github.com/gbasin/rulings/issues/22)) ([da0718b](https://github.com/gbasin/rulings/commit/da0718b9fe5b7431068180b583aa5552d37fdeb3))

## [0.4.0](https://github.com/gbasin/rulings/compare/v0.3.0...v0.4.0) (2026-12-25)


### Features

* point to the Jev search setup after init; say it isn't only for code ([#20](https://github.com/gbasin/rulings/issues/20)) ([b17a349](https://github.com/gbasin/rulings/commit/b17a349adc9086aae934ef29760096daed57e3f7))

## [0.3.0](https://github.com/gbasin/rulings/compare/v0.2.5...v0.3.0) (2026-12-22)


### Features

* rulings bootstrap finds decisions in past agent sessions ([#16](https://github.com/gbasin/rulings/issues/16)) ([5c7f3f3](https://github.com/gbasin/rulings/commit/5c7f3f3a087c8657ac5f4df7b9e1c83ba5e873a4))

## [0.2.5](https://github.com/gbasin/rulings/compare/v0.2.4...v0.2.5) (2026-12-21)


### Bug Fixes

* add `rulings mcp` and MCP Registry metadata ([#13](https://github.com/gbasin/rulings/issues/13)) ([7cb2890](https://github.com/gbasin/rulings/commit/7cb28908a8027d302dd980bc0c53c2fe77118df1))

## [0.2.4](https://github.com/gbasin/rulings/compare/v0.2.3...v0.2.4) (2026-12-21)


### Bug Fixes

* rebuild a half-written search index instead of crashing ([#10](https://github.com/gbasin/rulings/issues/10)) ([41ae0a0](https://github.com/gbasin/rulings/commit/41ae0a0050dccd5f4216e116ebbddc4008cae56f))

## [0.2.3](https://github.com/gbasin/rulings/compare/v0.2.2...v0.2.3) (2026-12-19)


### Bug Fixes

* **readme:** shorter README with a how-it-works diagram and an agent clip ([#8](https://github.com/gbasin/rulings/issues/8)) ([ae29222](https://github.com/gbasin/rulings/commit/ae2922238fe233479c79397241e8d2265cc9b36a))

## [0.2.2](https://github.com/gbasin/rulings/compare/v0.2.1...v0.2.2) (2026-12-19)


### Bug Fixes

* read a ruling before relying on it; record after the checks ([#6](https://github.com/gbasin/rulings/issues/6)) ([fb4cae0](https://github.com/gbasin/rulings/commit/fb4cae00517008850cd9235ef66cecb2581556b6))

## [0.2.1](https://github.com/gbasin/rulings/compare/v0.2.0...v0.2.1) (2026-12-19)


### Bug Fixes

* ask unless a ruling clearly answers the same question ([#3](https://github.com/gbasin/rulings/issues/3)) ([069f2e7](https://github.com/gbasin/rulings/commit/069f2e7ad333886f9c9af32da5d62b5ef73dcf03))

## 0.2.0 - 2026-12-19

- `rulings init` downloads the embedding model with visible progress. Pass `--no-model` to skip it.
- New `rulings instructions` command prints the block that tells an agent when to search and record.
- `rulings record`, `lean` and `status` commit locally without an error when the repository has no `origin` remote.
- The first semantic search prints a one-time notice on stderr if it has to download the model.
- README rewritten around an agent-first quickstart, tested in Claude Code and Codex.
- Added a scripted terminal demo (`demo/demo.tape`), `CONTRIBUTING.md` and this changelog.

## 0.1.0 - 2026-12-18

- Initial release: `rulings` CLI, `rulings-mcp` stdio server, local hybrid search, optional provider reranking, one-time approval gate.
