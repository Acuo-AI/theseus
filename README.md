# Theseus

Theseus is a private TypeScript project for running the same agent harness on its own or inside an application like Tandem. The first build demonstrates how a separate Node process can use the package. Model and tool execution are still to come.

## Run the example

Install [mise](https://mise.jdx.dev/getting-started.html) and run these commands from the repository root on Linux, macOS or Windows. Mise installs Node.js 24.20.0 with npm.

```sh
mise trust
mise install
mise run ci
mise run example
```

The [example](examples/collect.mjs) imports `collectText` from `@acuo/theseus` and combines three pieces of text. It prints `red kite`. You can run it without Tandem, a model server or credentials.

`mise run ci` installs the locked dependencies, builds the package and runs the checks. The [package test](test/package.test.ts) installs the local tarball offline in a temporary folder and runs the same example there. Use `mise run check` to repeat the checks without reinstalling dependencies.

See [Contributing](CONTRIBUTING.md) for Git hooks, security checks and pull requests.
