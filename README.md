# Theseus

Theseus is a TypeScript agent harness for standalone use and embedding in applications like Tandem. This developer build exposes `collectText` so you can verify package installation without a model or credentials. Model and tool execution are still in development.

## Use the package

```js
import { collectText } from "@acuo/theseus";

console.log(collectText(["red", " ", "kite"]));
```

## Run the example from source

Install [mise](https://mise.jdx.dev/getting-started.html) and run these commands from the repository root on Linux, macOS or Windows. Mise installs Node.js 24.20.0 with npm.

```sh
mise trust
mise install
mise run ci
mise run example
```

The example imports `collectText` from `@acuo/theseus` and combines three pieces of text. It prints `red kite`. You can run it without Tandem, a model server or credentials.

`mise run ci` installs the locked dependencies, builds the package and runs the checks. The package test installs the local tarball offline in a temporary folder and runs the same example there. Use `mise run check` to repeat the checks without reinstalling dependencies.

## Prepare a package

Run `mise run archive` after setup. It writes a versioned npm archive under `.build/` and prints its filename, contents and SHA-512 integrity. This command works offline. It leaves the registry and any applications using Theseus unchanged.

Applications pin their own versions of `@acuo/theseus`. A release becomes available to Dependabot once it reaches the application's npm registry. Each application adopts it by reviewing and merging its dependency update.

## License

[Apache License 2.0](LICENSE)
