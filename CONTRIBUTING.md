# Contributing

## Set up

1. Install Node 20 or later.
2. Run `npm ci`.
3. Run `npm test`.

The tests do not download a model or call a provider. They inject stand-ins through `RULINGS_EMBED_CALL`, `RULINGS_JEV_CALL`, `RULINGS_ANTHROPIC_CALL` and `RULINGS_OPENAI_CALL`.

## Make a change

1. Open an issue first for a change in behavior or a new provider.
2. Add a test in `test/` for each behavior you change.
3. Add a line under `Unreleased` in `CHANGELOG.md`.
4. Open a pull request against `main`. CI runs the tests on Node 20 and 22.

## Regenerate the demo

1. Install [VHS](https://github.com/charmbracelet/vhs).
2. Put your working copy on `PATH` as `rulings`, for example with `npm link`.
3. Run `vhs demo/demo.tape` from the repository root.
4. Commit `demo/demo.gif`.

## Report a security problem

Do not open a public issue. Use GitHub's private vulnerability reporting on this repository.
