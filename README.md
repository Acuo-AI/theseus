<h1>
  <picture>
    <source media="(prefers-reduced-motion: no-preference)" type="image/webp" srcset=".github/assets/theseus.webp">
    <img src=".github/assets/theseus.png" width="100%" alt="Theseus by Acuo">
  </picture>
</h1>

Theseus is a portable TypeScript interface for running an agent in a script or behind an application. You provide the model, available tools, session store and result verification. A caller can change the engine without changing how it handles tool requests or verifies outcomes.

This developer build runs with scripted models. The application or script performs the authorized operations. There is no bundled provider or tool executor.

## Run the examples

Install [mise](https://mise.jdx.dev/getting-started.html) and run these commands from the repository root on Linux, macOS or Windows. Mise installs Node.js 24.20.0 with npm.

```sh
mise trust
mise install
mise run ci
mise run example
mise exec -- node examples/calculator.mjs
```

The [text example](examples/collect.mjs) joins three chunks and prints `red kite`. The [calculator](examples/calculator.mjs) asks for a tool, adds 7 and 5 locally and prints `12`. Neither example needs a model server, credentials or a separate application.

## Drive a run

`createHarness({ store, model, verifyResult, engine })` returns a `run(command)` function. Iterate its events with `for await`. The generator advances when the caller reads it.

```js
import { createHarness, protocolVersion } from "@acuo/theseus";

const runs = new Map();
const harness = createHarness({
  store: {
    load: id => runs.get(id),
    commit(next, previous) {
      if ((runs.get(next.runId)?.revision ?? 0) !== previous) return false;
      runs.set(next.runId, next);
      return true;
    },
  },
  async *model(turn) {
    yield { kind: "progress", text: "Reading the request" };
    yield { kind: "candidate", text: turn.input };
  },
  verifyResult: () => false,
});

for await (const event of harness.run({
  version: protocolVersion,
  runId: "first",
  kind: "start",
  input: "Hello",
  instructions: "",
  tools: [],
})) {
  if (event.kind === "candidate") console.log(event.text);
}
```

### Commands and events

Every command, event and saved run carries `version` and `runId`. Choose a fresh run ID at start. Later commands include the latest saved `revision`. Use plain JSON values. Handle an unsupported version by selecting a compatible implementation. If the revision is stale, reload the run before deciding what to do.

| Command | What happens |
| --- | --- |
| `start` with input, instructions and tools | Saves the run and emits `started`. The engine can stream `progress` before proposing `calls` or a `candidate` answer. |
| `results` with one result per pending call in order | Checks the entire batch and asks the caller to verify each result. Saves the batch, emits `accepted` and starts the next turn. |
| `suspend` | Saves the pending work, interrupts local generation and emits `suspended`. |
| `resume` | Emits `resumed` with the original pending calls. If any remain, wait for their results. Otherwise the engine starts the unfinished turn again. |
| `cancel` | Interrupts local generation and emits `cancelled`. The stored run retains earlier evidence and can no longer advance. |

A candidate ends generation. The caller decides what to display and checks claims against the actual results. A model saying it changed something supplies no evidence of a change.

### Tools and ownership

Supply the tools the model may request, each with a name, description and argument schema. A call has a unique `id`, a `name` and an `arguments` object. The caller validates the arguments against the schema and checks current permission at execution time, including after a restart. Only the caller can authorize an operation. It retains the receipts for any effects.

For each result send the original `runId`, the exact `call` and one `outcome`. Use `{ kind: "value", value: 12 }` for a calculation, `{ kind: "effect", receipt: { line: 1 } }` for a recorded change, or `denied` or `failed` with a reason. Implement `verifyResult` on the trusted side using independent evidence. Verification can run more than once and must never perform the operation.

If a result is missing, keep any available receipts with the caller. Check what happened before returning the batch. Resuming pending calls does not authorize another attempt. Cancellation cannot undo a completed operation.

### Storage and engines

The caller owns the store. `load(runId)` returns the saved `RunState` or `undefined`. `commit(next, previousRevision)` must atomically check the previous revision and save the replacement, returning true only on success. Revision zero means the run must be new. Reads must see committed writes. Keep the input, instructions, tool descriptions, pending calls, accepted results, status and candidate together. Progress is transient. A running record left by an interrupted process can be suspended and resumed once the caller has established that the original owner stopped.

The default engine calls `model(turn, signal)`. Supply an `engine(turn, model, signal)` async iterable to change that behavior. Both adapters should honor the abort signal. A different process can invalidate the old revision, while the host manages stopping the remote process. Check that a call is still current before acting on it.

Only serializable messages and caller-managed state need to travel between processes. Keep adapters, credentials and permission checks on the side that owns them. The [test host](test/host.mjs) and [worker](test/worker.mjs) use JSON on standard input and output to compare a local conversation with a new process for each command. The same interface works with other transports.

## Prepare a package

Run `mise run archive` after setup. It writes a versioned npm archive under `.build/` and prints its filename, contents and SHA-512 integrity. This command works offline. It leaves the registry and any applications using Theseus unchanged.

Applications pin their own versions of `@acuo/theseus`. A release becomes available to Dependabot once it reaches the application's npm registry. Each application adopts it by reviewing and merging its dependency update.

## License

[Apache License 2.0](LICENSE)
