# Contributing

## Set up

1. Install Node 20 or later.
2. Run `npm ci`.
3. Run `npm test`.

The tests do not download a model or call a provider. They inject stand-ins through `RULINGS_EMBED_CALL`, `RULINGS_JEV_CALL`, `RULINGS_ANTHROPIC_CALL` and `RULINGS_OPENAI_CALL`.

## Make a change

1. Open an issue first for a change in behavior or a new provider.
2. Add a test in `test/` for each behavior you change.
3. Open a pull request against `main`. CI runs the tests on Node 20 and 22.
4. Give the pull request a [Conventional Commits](https://www.conventionalcommits.org) title, for example `fix: handle an empty ledger` or `feat: add a provider`. Pull requests are squash-merged, so the title becomes the commit message.

## Release

Do not edit the version or `CHANGELOG.md` by hand. release-please keeps a release pull request open with the next version and the changelog. Merge that pull request to tag the release and publish it to npm.

## Regenerate the demo

1. Install [VHS](https://github.com/charmbracelet/vhs).
2. Put your working copy on `PATH` as `rulings`, for example with `npm link`.
3. Run `vhs demo/demo.tape` from the repository root.
4. Commit `demo/demo.gif`.

## Report a security problem

Do not open a public issue. Use GitHub's private vulnerability reporting on this repository.
