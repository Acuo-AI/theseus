# Contributing to Theseus

Start with the [clean install and example](README.md#run-the-example). Use a separate branch from `main` for each change. Open a pull request against `main` and include the behavior you checked, the results and any remaining risks. Update the relevant documentation or explain why the change needs none.

## Local checks

With the dependencies installed, run `mise exec -- npm exec -- lefthook install` to set up Git hooks. If Git already uses a custom hooks directory, preserve those hooks and call `lefthook run pre-commit` and `lefthook run pre-push` from the corresponding hooks.

| Command | What it does |
| --- | --- |
| `mise run check` | Checks formatting, lints, typechecks, builds and tests the package. |
| `mise run ci` | Reinstalls from the lockfile and runs the same checks as the pull request. |
| `mise run security` | Runs [Semgrep](https://semgrep.dev/docs/getting-started/quickstart) from your PATH and audits the locked npm dependencies. |
| `mise run test` | Builds the package, packs it and tests the example in a separate process. |

Before a commit, Lefthook checks formatting and lint. To apply formatting, run `mise exec -- npm run fmt -- --write`. Before a push, Lefthook runs `mise run check`.

## Review

A change needs independent review and passing Linux, macOS and Windows checks before a protected squash merge. A broken package import, a machine-specific dependency, private data, unrelated changes or a regression without a test will hold up review. Keep the example self-contained and use synthetic input.
