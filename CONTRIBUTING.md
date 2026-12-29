# Contributing to Theseus

Start with the [clean install and examples](README.md#run-the-examples). Use a separate branch from `main` for each change. Open a pull request against `main` and include the behavior you checked, the results and any remaining risks. Update the relevant documentation or explain why the change needs none.

## Local checks

With the dependencies installed, run `mise exec -- npm exec -- lefthook install` to set up Git hooks. If Git already uses a custom hooks directory, preserve those hooks and call `lefthook run pre-commit` and `lefthook run pre-push` from the corresponding hooks.

| Command | What it does |
| --- | --- |
| `mise run check` | Checks formatting, lints, typechecks, builds and tests the package. |
| `mise run ci` | Reinstalls from the lockfile and runs the same checks as the pull request. |
| `mise run security` | Runs [Semgrep](https://semgrep.dev/docs/getting-started/quickstart) from your PATH and audits the locked npm dependencies. |
| `mise run test` | Checks run transitions, tool dispatch and the package in a clean consumer. |
| `mise run archive` | Builds the npm tarball and prints its SHA-512 integrity and file list. |
| `mise run preview` | Builds a standalone consumer with the original tarball and a disposable upgrade. |

Before a commit, Lefthook checks formatting and lint. To apply formatting, run `mise exec -- npm run fmt -- --write`. Before a push, Lefthook runs `mise run check`.

## Model setup

Run `mise run test` and check the installed picker in [model setup](test/model-setup.mjs). The fixture replaces the credential store and catalog requests with disposable local equivalents. Check cancellation, hidden paste, a locked store and a restart. The [discovery checks](test/model-discovery.test.ts) supply known devices and service announcements. Keep setup independent of paid providers and the developer's network.

## Command changes

Keep `bin.theseus` in the package manifest and lockfile in sync. The [archive builder](scripts/pack.ts) copies only the listed runtime files, stages the executable with execute permissions and includes the command mapping in the packed manifest. List every compiled module the command imports. Register commands in [the executable](src/cli.ts) with their usage and summary. Load terminal code inside the handler so help and ordinary library imports stay independent of terminal setup. Validate options before opening a session or calling a model.

Run `mise run test` to install in a path with spaces. The [consumer](test/verify.mjs) checks the POSIX link or Windows shims, captures help and an invalid command with a clean profile, then imports the library entries with redirected input. Check the version and exit status after the first install, the runtime-only install, the disposable upgrade and rollback. Keep the `-test-upgrade` archive separate from release builds.

The [pipeline test](test/pipeline.mjs) starts the installed command with separate input and output streams. On Linux and macOS it uses Python 3's standard `pty` module to supply a real terminal for stdin. Run `mise run check` and compare the command's exit status, parsed records and effect count with the [test host's ledger](test/pipeline-host.mjs). Keep the [script interface](README.md#run-a-request-from-a-script) compatible with the independent consumer. Include missing approval, a refusal, a preauthorized action, a lost response and a late effect after Stop. Reopen each saved conversation and check what a follow-up would see. Fail the next results commit, cancellation commit and host shutdown separately. Verify that earlier effects still count exactly once.

### Agent Client Protocol

The [installed client test](test/acp.mjs) runs over stdio with scripted local providers. The runtime-only install omits optional packages as well as development dependencies because the protocol library lists the test server as an optional peer. Verify the model, unchanged prompt and working folder, progress, final answer, cancellation, permission decisions and reported token counts. Check the edited file and both command results after a correction. Keep the stock client independent of the repository.

### Request inspection

Run `mise run test`. The [timing tests](test/inspection.test.ts) vary each wait separately. Compare the [installed CLI](test/inspection.mjs) with the [host ledger](test/inspection-host.mjs) and the actual notebook. Check that the two inspection paths agree, the conversation counts summaries and failed attempts once, and private inputs and receipts stay out of both the saved measurements and their display.

The [delivery exercise](test/delivery.mjs) holds a title and presentation summary open while an app, script and terminal check the same order. Reopen the script’s conversation in another process before releasing the work. The title fails after reporting usage twice. Release the summary price twice after completion. Check the original app report again and compare it with the saved measurements. Expect one answer, one read, eleven additional tokens and a cost of 0.05 across both operations. Each operation keeps its original completion time and sends one callback.

The same exercise holds the host open for the script and for the terminal with and without assignments. Check the recorded order of shutdown, output and summary. A failed shutdown must withhold the answer and leave the summary unstarted. Open `/sessions` and press Tab to read the saved answer without another lookup. Pause for approval between two batches and check that every requested change has its own verified receipt.

The [summary exercise](test/summary-usage.mjs) forces an automatic summary before a terminal reply and runs a summary inside a scripted request. Send the price twice, including after delivery or a later turn. Check for five tokens and a cost of 0.30 on the original request. Reopen the conversation and compare the totals with the independent record. The [storage tests](test/inspection-store.test.ts) also check late charges after approval, interruption and manual compaction. Hold the database open for writing while a second connection reads the report or records a price. Verify the original charge once the writer finishes.

To compare with a retained install, copy `delivery.mjs`, `terminal-client.mjs` and `orders.mjs` into a disposable copy of that consumer. Run `node delivery.mjs --previous` there and `node delivery.mjs` in the current installed preview. The earlier host waits for the same callbacks in `close`. This checks delivery order with controlled waits. The [storage tests](test/inspection-store.test.ts) also hold permission, verification and acknowledgement separately and check the recorded times against a simulated clock.

### Notebook recovery

Run `mise run test`. The [notebook tests](test/notebook.test.ts) reopen the service and the journal independently. The [installed exercise](test/notebook.mjs) uses the runtime-only install and a fresh home for each case. Compare line contents, attempts, receipts and lookups after each interruption. Check that a saved confirmation stays separate from a service receipt after the model connection drops. The loopback servers for both routes should see ordered tool outcomes without any receipt details or notebook history.

Ask for Iris and Moss in one batch and in separate batches. Run `theseus inspect --last notebook` before and after recovering the second reply. The interrupted request has no answer times. With both receipts, expect two verified writes, one answer and both answer times. Reopening the answer must leave the measurements and service ledger unchanged.

Try the [walkthrough](README.md#recover-an-interrupted-notebook-reply) in the installed preview. Use Ctrl+C at the first approval, then in a fresh demo at the second. Expect zero lines, then just Iris. Reopen a completed exercise and check that the counts stay put. With a host selected, verify that a conversation named `notebook` still opens with `theseus resume notebook --host ./orders.mjs`.

### First launch and diagnostics

Run `mise run check` for the [startup and diagnostic tests](test/first-launch.test.ts) and the [installed walkthrough](test/first-launch.mjs). In a clean account, run `npm exec --offline -- theseus` from the installed preview and try each [first launch choice](README.md#open-theseus). Move the chosen host and reopen the client. It should offer to choose the host again. Check that Esc cancels a choice, a saved connection skips setup, and an unusable optional connection still lets you enter the notebook.

Compare the [52-column capture](docs/first-launch.svg) with the first screen on a dark truecolor terminal. Use black `#090909`, white `#FFFFFF` and signal yellow `#FFDB22`. The ship's prompt stays in the mark when the input cursor moves. On a light terminal and with `NO_COLOR=1`, check the same five rows in plain text. In a 37-column window the initial screen reads as follows.

```text
Theseus

> Try Theseus without a model
  Connect a model
  Open an existing project
Up/down. Enter opens. Esc exits.
```

Run `theseus doctor` with an empty profile, a missing credential, an unreachable server and a session folder you can't write. Use copies of the install and profile for failure cases. Check the server logs for model and tool lists. No completion or tool call should appear. Compare the original settings and grants with the files after each check.

### Interactive changes

Add slash commands and keyboard shortcuts together in [the terminal](src/terminal.ts). Each action receives the terminal, its arguments and a signal for Ctrl+C. Use `present` for choices and `show` for a message. This keeps help, keyboard controls and plain rendering in sync.

Run `mise run test`. The [installed terminal checks](test/terminal.mjs) drive the command in a clean home with an offline host, including a slow answer, approval, a stopped write and a follow-up after a restart. On Linux and macOS, Python 3 also drives a [pseudo-terminal](test/terminal.py) using only its standard library. It resizes during a multiline paste, pages through long approvals and conversation lists at 30 by 7 and 18 by 5, then checks the saved terminal mode after Ctrl+C and exit.

The [terminal test client](test/terminal-client.mjs) gives each expected screen and exit its own timeout. To check a slow session, delay several replies so their combined time exceeds the timeout but each arrives in time. Then stall one step and check the timeout, exit status and signal.

The [steering tests](test/steering.test.ts) release two workers in both orders and check the old grant, a late receipt and a fresh request against an independent ledger. The [installed command](test/steering.mjs) uses a second copy of the package. Interrupt it after a correction and again after it saves an answer but before display. Confirm only the corrected answer appears on reopen, queued work stays in its conversation and no completed change repeats.

The [compaction tests](test/compaction.test.ts) interrupt summaries, race them against newer turns and check that the original transcript and verified results survive. The [installed terminal test](test/compaction.mjs) uses a local HTTP fixture. Ask another question after correcting an order, then switch to a small context window. Compare `/compact` followed by a restart with automatic compaction. Check that the next request includes the corrected order, the read-only instruction and the shipping date. Verify a pending order change still needs permission.

For a manual check in the installed preview, run `npm exec --offline -- theseus --host ./orders.mjs`. Ask for the ship date, start a new conversation and reopen the first one. Try “Hold order 218” and press Esc. Continue with Enter. Press Esc and Ctrl+D, reopen with `npm exec --offline -- theseus resume --host ./orders.mjs` and verify the same order needs a decision. Decline the hold. Repeat at 52 and 51 columns and with `NO_COLOR=1`. Only the wider window should have a five-line mark. The current selection must remain visible in plain text and the shell should retain its original colors on exit.

Check an untitled order field alongside credentials marked `writeOnly` through `$ref` and `allOf`. Hold an order, then leave a second order pending with Esc. Repeat with a different action on the first order. Compare the saved activity with the two receipts. Verify both actions and order numbers in the picker, Tab preview and reopened conversation. Check that credentials, handler names and receipt data stay out of those views and every script format. Change a handler between discovery and dispatch. Verify that the live permission check still rejects a mismatch. Repeat with a title and an empty description, then leave the decision open and continue after a restart. Stop before and after the first write with both dispatchers. Confirm that a late report from the ordinary dispatcher stays unconfirmed until the harness accepts it. With a multiline draft, page through every reply in both directions and verify the submitted message matches the draft.

### Tool visibility and consent

Use the [installed permission checks](test/permissions-client.mjs) to compare model requests with the [order service's](test/permissions-host.mjs) attempt and change counts. Hide a tool, reopen the menu and confirm the next model request omits it. Revoke access from a second terminal while the first is waiting after **Allow once**. Check for zero attempts, including after reopening the conversation. Restore the host's permission and compare the approved hold with the service receipt. Repeat after Stop and a lost reply. Check the saved conversation for the actual outcome and keep credentials and grants out of every display.

Run `mise run test` for the installed checks, the real terminal on Linux and macOS, and the [dispatcher tests](test/permissions.test.ts). Change the handler, arguments, target and grant during authorization. Exercise both dispatchers and keep a missing reply distinct from a refusal.

### Files and attachments

Run `mise run test` for the [installed file comparison](test/evidence.mjs). Verify the cancellation against the complete file, then check the exact booking outside the first page. Compare bytes at each step, elapsed milliseconds and the score separately. The sample misses the cancellation and must score zero. The scripted model reports no tokens, so uncached input stays unknown. Check a duplicate name, a missing seat, a changed file and a revoked grant. Reopen the saved source in another process with fresh approval and compare the whole file with the joined ranges.

The [follow-up checks](test/continued-evidence.mjs) use a route to find a booking and its platform. Change either file or withdraw access to the route. Reopen the conversation and check the later call descriptions, arguments and results for the old route. An independent notice requested alongside the route should remain available. Run both host paths with a shorter transcript, an older conversation, an interrupted count and a fresh process after an approval wait.

The [interactive checks](test/foreground-evidence.mjs) run the installed standalone client with a scripted connection and a temporary profile. Ask for the first train again, then retrieve a different row from the same source and count bookings. Each answer should stream once and match the saved reply. Repeat after restarting, changing the file, withdrawing access or correcting the question during approval.

The [reuse checks](test/reused-evidence.mjs) supply the original route through `selectTools.previous` after compaction. Change the route while approving a count or preparing the answer. Check that the answer callback never receives the new route with the old count. Reuse the count to find a platform, then remove the route or withdraw access and check what the next request can see. Repeat with a host that supplies observations directly.

Run the route and count together, then repeat with separate calls in one request. Retain just a later notice or omit the transcript. Reuse the count and change the route during platform approval. The independent count should still work. Check the same cases with an older run saved before `fileBatches` and a further lookup based on the platform.

Edit a departure time after counting bookings for it. Check that neither the old count nor its platform reaches correction, fallback or replay. Read the new time and repeat the count. Run both host paths with alternate paths to the same file, automatic compaction, a reused count and a restart during approval. Then edit the departure before counting bookings for a route from another file. Change the route or revoke access and check that replay drops that count too.

Pair each input with each lookup in the [file tests](test/files.test.ts). Cover a path alone, a full selection, a range, a sample, a count and a saved source. Change the row or filename that chose the platform. Verify that a fresh lookup can supply the new platform, the old lookup stays out of the answer and a notice requested alongside the input still replays.

Run `mise run test` with the [file tests](test/files.test.ts) and [installed checks](test/file-client.mjs). Use temporary folders and the scripted connection. Compare what the model receives with the selected files, then check the saved conversation and actual bytes. Exercise out-of-project links and a competing save after each read, create and edit. Keep the old passage in the competing version. Fill an empty file, then try the same replacement in a nonempty file. Stop, revoke permission or change the saved request while the write is staged. Verify the original bytes and check for leftover temporary files. Check the receipts after a lost reply, an upgrade and a rollback.

Open a project by its real path and through a directory link. Confirm that the files, permissions and conversations agree. On POSIX include a link followed by `..` in the project path.

Compare a read-only answer about when a file was created with a claim that the model just created an extensionless file or replaced a passage. Test a reply that names the correct file and gives the wrong replacement. Verify the actual edit remains in the file and the saved conversation flags the discrepancy.

When changing the approval prompt, verify the exact path, old text and replacement in the decision. Keep the text out of session previews. Test a reply claiming a change with no calls and with an approved write to a different file. Check streamed output and saved answers as well as the final result.

### Local commands

Run `mise run test` to exercise `theseus run --unattended` through the installed [command fixture](test/process-client.mjs). Compare the saved changes to the actual file and the two exit codes after a failed check and a correction. Check a competing edit, a command outside the project, Stop and a fresh invocation. Resume the pending command, decline it and confirm the next command in the project still needs approval. Check hidden, revoked and explicitly approval-required tools separately.

Run `mise run test` for the [handler tests](test/processes.test.ts) and [installed client](test/process-client.mjs). The fixtures use temporary project and profile folders, a scripted local connection and an [opt-in host](test/process-host.mjs). Compare the exact arguments, working directory, exit code and both output streams with the child’s record. Check that the terminal stays usable after Ctrl+C and the worker and its descendant have exited. Try a helper in the same process group and one in its own group that ignores the first signal. On macOS and Linux, have a launcher pass the command's output streams to a helper in a separate process group. Wait for the launcher to exit before pressing Ctrl+C. Repeat with the approved command itself acting as the launcher. Check that the helper's delayed write never appears, an unrelated command stays alive and the terminal accepts the next request.

Try declining, revoking access from a second terminal and stopping while permission is being saved. Each case needs zero starts. Drop the result after a write and reopen the same conversation. Check one start and one line in the file, then compare the owner’s receipt with the reported change. Repeat with a receipt that arrives after the reply is lost and confirm the original exit code survives recovery. Verify that an inactive connection's credential, including one split across output chunks, stays out of the model request, terminal, JSON and stored results.

### Web search and page reading

Run `mise run test` for the [web handlers](test/web.test.ts) and the [installed command](test/web-client.mjs). The tests use disposable loopback services and synthetic credentials. Compare the server logs with the final links and the saved reply. A supplied address should skip search. A discovered page should replace the stale snippet. Change the page, check the follow-up and ask for an update. Keep every verified link when sources disagree or one page is unavailable.

Follow a long list of search matches with a large file read so the conversation needs a summary. Without a page read, the stream and saved answer should keep the snippet out and make clear which links remain unopened. Open a result and check that the answer cites the final address.

Exercise **Ask every time**, **Allow in this project** and **Revoke access**. Declining a redirect must leave its destination untouched. Leave a redirect pending in a script, then continue in the terminal. The original service should receive one request and the next service should receive no credential. Revoke access in another terminal before returning a page. Stop a streaming read and confirm the connection closes and the next answer survives. Keep the HTML parser and its license notices in sync with the lockfile.

## Model connections

Run `mise run test`. The [installed CLI checks](test/model-client.mjs) use local HTTP servers for both routes. Compare the request bodies with the configured model IDs, tool arguments, verified results and subsequent conversation. Start a hold in a pipeline, replace the saved connection, resume the pending operation in the terminal and decline it. The original endpoint must receive the denial. The next question must use the new selection. Check both the terminal and saved history for false success claims. Keep credentials, private reasoning and raw error bodies out of the output. The [connection guide](docs/models.md) includes separate live checks for developers with their own accounts.

## Run interface changes

Use `mise run test` to exercise the source and the installed archive. The package test compiles a consumer against the shipped declarations. It compares local events and saved state with a worker that uses a different engine and restarts for each command. The cases include a plain reply, a calculation and a denied request. Run `mise exec -- node examples/calculator.mjs` after building to try the local handoff.

Keep the host's record of actions independent from model output. Cover rejected results, cancellation and stale deliveries when changing a run transition. A change to the wire format needs a compatibility check against saved state.

## Shared host

Run `mise exec -- node examples/orders.mjs` after building. Expect `Order 218 ships on May 12.` Run `mise run test` for the [installed consumers](test/orders-host.mjs). Compare the direct factory with the explicitly loaded module. Check the question, arguments, events and answer against the host's order records. An approved hold needs one attempt and one change. Denial, revocation and a missing decision must have no effect. Restart with the original journal after losing a reply and verify the hold happened once.

Revoke permission while the journal saves the attempt. Expect one verified denial and zero attempts. Revoke again in a separate run after the hold and check that the receipt survives. Exercise both callers through restart and Stop during generation, authorization and execution, including a late receipt. Check that the host closes on failure and that selecting an invalid module never falls back to another host.

Delay the store read for cancellation. Trigger Stop just before the model yields progress and again from the progress callback in a separate run. In both cases the model should see its signal abort before its generator closes. Expect one cancellation event and no late answer.

Check both write orders. When cancellation is visible before the store acknowledges it, the old model must still see Stop, even if it was saving a reply. When an answer wins, keep that answer. No delayed cancellation can read or write after the host closes. If a tool proposal wins the first write, Stop must still prevent dispatch.

## Tool dispatch

Run `mise exec -- node examples/dispatch.mjs` after building to exercise the local calculator. Run `mise run test` to compare it with an authorized child process. The installed test sends the same calculation to [the scripted host](test/tool-host.mjs), checks both answers and counts requests, attempts and recorded writes separately. For appends the host checks permission at approval and again at execution. Test approval, denial and withdrawal between those checks. Only the approved case can create a line and a receipt.

Keep the model's proposal separate from permission, execution and result verification. Test a malformed second call before any effects, revoke access while authorization is pending and stop a delayed handler both before and after a write. Verify that a lost or invalid reply leaves earlier results intact. Keep private values, raw errors and receipts out of traces.

## Tool selection

Run `mise run test` to replay [the installed selection cases](test/selection.mjs) with and without selection. Both engines use the same local and separate-process [service](test/selection-host.mjs). The service records attempts, assignments and writes independently. Reversing tool order and reordering argument keys must preserve the result.

Compare the model's proposals with the calls the harness saved. Then compare the calls with service attempts and the ordered results accepted by the harness. A denial is an accepted result with no execution. A failed sensor read needs a new observation. Check that a repeated question can use a current value, a changed or expired value requires a read and a revoked grant cannot supply an answer. A background handoff needs the full assignment and a verified receipt. An inline search supplies neither.

Request a group together and one member at a time. Have the model choose the next member from `context.messages` alone. Repeat an observation before asking for the next one. For known targets, propose discovery by itself and check that it never reaches the service.

For a partially known group, mix discovery with a reading in both orders. Supply a current reading and check that only discovery and the missing reads run. Put a write between two requests for the same observation, first in one batch and then in separate turns. Check authorization and receipt order, including refusal and a pause for approval. Expiring an earlier value must refresh only that reading and leave the write count unchanged.

Restart the harness before and after accepting the last result. Change a pending or reused target or remove the checkpoint's engine name and verify the run rejects it before another handoff. Expire the first value while the second call runs. Revoke a grant during dispatch, the final store read and answer correction. Verify that only affected calls need fresh authorization, a denial never restores the earlier value and superseded readings stay out of the next model input. Keep a reading stale across attempts and check that the run ends without claiming its value.

## Check supported answers

Run `mise run test`. The [installed answer cases](test/answers.mjs) compare the saved candidate with the actual reply for both engines. Check the read-only time with a supplied document and with a verified lookup. Neither needs a user retry. Denying the switch must leave the attempt count at zero even after a second false claim. Verify the success case against the host ledger. A missing reply must keep the original pending call.

To compare with a build predating the answer policy, copy the fixture to its installed preview directory and run `node answers.mjs --original`. This checks which drafts the original package passed through. Run `node answers.mjs` in the new installed preview for the corrected cases.

## Recovery changes

Run `mise exec -- node examples/recovery.mjs` after building. The recovery tests cover permission changes, stale evidence, Stop and concurrent delivery. `mise run test` also runs [the restart cases](test/restart.mjs) through the installed package with the Theseus engine. The fixture uses one writer per file and exits at specific handoffs. Production journal implementations need atomic durable writes. The real process exits cover a local handler and a separate host.

Check the independent notebook history as well as the model's answer. Iris and Moss require exactly two attempts and two effects across all restarts. Saved receipts need no service reads. A missing receipt may require one lookup. If there's no proof, keep Iris and ask about Moss. A user decision must survive another restart and stay separate from the receipts. Stop after Iris must leave one line.

### Assignment changes

The [installed checklist comparison](test/checklist.mjs) restarts both placements on disposable copies of the same notebook task. Compare the open steps before and after an unchanged read. Lose the reply to the first write, correct the second step and change its dependencies. Check the actual lines, grants and receipts after compaction. The summary claims the task is finished while Fern is still missing. Denying a grant or withdrawing a read must leave the dependent step open.

Stop a copy while the next write is pending. Check that the original can still take a correction and ignore a late result. Change an operation under the same step ID and check that the earlier receipt only confirms the original work. Repeat both placements with [worker file access](test/worker-evidence.mjs) and [worker recovery](test/worker-recovery.mjs). Withdraw a source, retry an outstanding receipt and replay the saved answer. Check the visible messages and the service record for stale details or repeated writes.

The [checklist order tests](test/checklist-order.mjs) ask for two identical writes in a batch and in separate turns. Lose one reply or fail one write. Reopen, reorder and remove steps. Check the receipt for each copy and the actual line order after a correction and compaction. Try a background submission before a required read and revoke the read while approval is pending. The handler must only run while the read is valid.

In the same exercise, expire one or both selections while their saved results still verify. Resume the replacement batch, correct a copy and reopen the original. Check the new answer against the fresh reads. Correct only the wording of a background reply before changing the requested task. Check the actual submissions and their arguments in both placements.

Read the page before and after adding Iris. Renew the first read while Fern waits and check that Iris still appears once. Supply an earlier observation through `selectTools`, change its value or grant, then retry approval and delivery. Repeat with both assignment APIs. Check that an unavailable observation can be replaced and a newly required operation still needs its own proof.

Use distinct step IDs for the two page reads, then move a single check across the write in a correction. Compare a supplied first read with a local first read. Reopen with the second check pending and compare both values against the service log. Revoke each grant separately and confirm that only the affected check needs renewal.

Compare the model inputs with just the checklist messages grouped separately. Both placements must contain the same instructions and evidence, including after restart. The fixture reports completion separately from calls, consecutive matching messages and elapsed milliseconds. It estimates input and output tokens as one per four UTF-16 code units of serialized fixture data, rounded up per request and reply. These are local measurements without a provider or cache.

Run `mise run test` for the [installed assignment replay](test/assignments.mjs). Compare both completion orders in the default loop and the Theseus engine, including a delayed commit. Check the saved instruction, the verified trail fact and the single current answer. A separate guide must still finish independently. The replay exits after saving the correction and again after saving the answer. Delivery should need no new model request.

The [assignment file checks](test/assignment-evidence.mjs) change the route before a correction, during approval and after an answer was saved. Check the model input, answer correction and delivery retry. The old count and its arguments should disappear together. Keep the independent notice and the receipt for the saved note. Repeat after a restart, with compacted history and with observations supplied directly by the host.

Repeat with a missing booking file, a denied lookup and a separate tool that took the train name as an argument. Check both the saved journal and what the model receives. The journal should retain the original request. A new lookup should use the current train. Run the access check through a directory link or Windows junction as well.

Correct the guide before submitting journaled results. Keep the trail fact and drop an expired forecast. Pause authorization, pause again before the write and replace the target. Only the new grant can authorize the replacement. After a completed write the original receipt must survive cancellation.

Delay Moss after both writes, then try a late reply, a saved receipt, a mismatched result and no proof. Check the service log for two attempts and two lines. A rejected reply must leave Moss unresolved and Iris verified. After an inconclusive lookup, interrupt a plain resume at `resumed`, suspend and resume again. The service should still show one lookup and no user retries.

Race the late receipt against several user retries and an error rechecking Iris. Keep the receipt, error and retry count. Expire a stored receipt and an already accepted result, then retry with fresh proof from local storage or the service. Check for one retry in the original batch, two total writes, an unchanged prior checkpoint and one corrected answer after verification.

Finish the original worker during a service lookup. Check which receipt survives when both verify, when one expires and when the worker loses its reply. While waiting for Moss, expire Iris's receipt, interrupt resume and check Iris again. The service should still show one lookup for Moss. Retry on either side of a released reservation and check that only the newly authorized write runs.

Delay or lose the correction acknowledgement with a handler waiting to write. Check the native cancellation signal, the saved assignment and the actual notebook. Reject a save before and after an invocation. Reload the original checkpoint and check that a completed write needs no further grant.

Retry Moss while Iris has expired. Check the service and journal before restoring Iris. The retry must count once and a plain resume must reuse any proof it found. Run this in shared and separate batches. Delay the original reply through several retries, then check that a late failure and a valid receipt survive together. Try a rejected receipt save and a successful one whose acknowledgement is lost.

Save a failure or denial before and after a verified receipt for the same call. Check both orders with the worker finishing during a retry. Pause at `resumed`, while saving the request for proof and at `progress`. Let the receipt arrive, expire or change. A late receipt should clear the request. No calls or answer based on expired proof should reach the host. Check the service log and the retry count even when a lookup rejects.

Let a failure prompt a second append. Restore the original receipt while saving calls or the answer, during authorization, before the write and after a restart. Check that the old approval and answer are stale and the corrected request can finish. Repeat with another append already completed in the interrupted batch. Preserve that receipt, grant the remaining work separately and check the final line count after one more correction.

Hold the journal acknowledgement while another worker checks its signal before writing. Correct the request again before the unused replacement call runs. Test a verified receipt arriving before and after acceptance of a user decision. Check that the original decision survives alongside the service proof. Expire a trail fact while drafting, saving and checking delivery. Keep any remaining verified facts.

Pause tool selection while checking a trail fact, preparing an answer and correcting an unsupported draft. Cancel or correct the assignment. Check that the paused callback receives cancellation and the old answer cannot become current.

Interrupt a replacement batch with a read before a completed append and again before an untouched append. Expire the read before resume, while answering and before delivery. Verify that the next append runs once, any completed receipt survives another correction and the answer uses only current facts. Hold a cancellation or suspension acknowledgement while a handler waits to write. Check the service ledger before and after releasing it. Reject the save and verify that the prior request can recover.

Repeat with the read accepted in its own batch. Expire it while authorizing the next action, during a suspension and after the answer is saved. Check both engines with and without a late receipt. Keep the accepted call in the journal and leave its expired value out of the answer.

## Session changes

Run `mise run test` to exercise [installed session storage](test/sessions.mjs) in temporary directories. The test opens two conversations with the same title and restarts real workers at the notebook handoffs. Check the service ledger for two attempts and two lines after recovery. Only Iris should appear if access to Moss is denied or the user stops before it runs.

Cover a second process trying to resume the same session, a missing journal, a failed commit and an incompatible checkpoint. Check that a copy can recover while the original remains readable. For host-owned storage, interrupt after the host commits its answer and before the session sees it. Reopen from the original store and verify that the local conversation records the answer once.

The [handoff tests](test/session-handoffs.mjs) use each pairing of session and host storage. Stop before dispatch, during a reservation and after a write. Advance a copy of the untouched journal with delivery retries. Even a higher revision must preserve evidence for each call in a partial batch. Check that a worker interrupted while releasing an unused reservation can finish the release and ask permission again. Compare a rejected first save with a committed save whose acknowledgement was lost. Close and reopen using the same adapters to check that the old worker released them.

The installed test also loads a [host](test/session-host.mjs) from a second project with its own copy of the package. Remove its journal after a write, then put back the copy from before dispatch. Both attempts to resume must stop. Restore the original journal and check that the notebook still contains Iris exactly once.

Run `mise run test` for the [installed worker exercise](test/workers.mjs). It uses separate processes and a copy of the sessions. Compare each worker's requests with its own previous messages. Try one worker, then interleave Iris and Moss in both orders. Check for one append per worker after a lost reply, no repeat after another delivery, and one append total when the other worker stops before writing. Revoke access to a read before resuming and correct a worker during authorization. Check the parent receives only approved receipt fields and the current answer wins.

The [file handoff exercise](test/worker-evidence.mjs) reopens a worker that used an earlier route to count tickets. Change the route, hide the reader or withdraw permission. Check that the parent drops the stale count, a second worker needs its own grant, and the original worker can still verify an append without revealing the route.

The [worker permission exercise](test/worker-access.mjs) changes a worker's reply or withdraws permission before an append, during approval and inside the handler. Repeat with the name coming from an earlier conversation turn. Check that the service sees no stale write, the next model request omits the withdrawn name, and a confirmed append still has just one receipt.

The [worker receipt exercise](test/worker-receipts.mjs) passes a name as a value or a receipt field, then keeps just a later lookup after a correction. Check both saved results and replies held only in the journal. Withdrawing the name must prevent a new append even when an intervening call failed or was denied. A completed append can still supply its line number.

## MCP changes

Run `mise run test`. The [installed host](test/mcp.mjs) starts a separate [stdio server](test/mcp-server.mjs). The server generates a fresh mark for each stamp and keeps the canvas in memory. It records protocol messages and the canvas separately on stderr. Check the selected server, listing pages, wire arguments and reply ID against that record. A local handler with the same underlying tool name must remain unused during remote dispatch.

Cover an unavailable tool, a changed definition, denied access, tool and protocol errors, a mismatched reply, a disconnect and cancellation. Check that the server exits. Keep the server SDK in development dependencies and update the tested versions in the README when either SDK changes. This test exercises the connection and makes no benchmark claim.

The [installed CLI exercise](test/mcp-client.mjs) uses the same server with an isolated home and project. Check discovery and one approved test before configuring a model, then check chat, a script, approval after restart and Stop. Revoke access and remove the server after losing a reply. Resume must recover the saved receipt without reconnecting or making a second stamp.

The [connection tests](test/mcp-cli.test.ts) cover changed definitions, same-name tools, denied and missing credentials, read-only inspection and teardown on loopback. Check that approvals hide private items inside arrays and referenced schemas while showing the other arguments. The server should receive the original arguments after approval. Keep tokens and raw replies out of prompts, logs and model inputs. No external server is needed.

## Trace a read

Run `mise run test` to replay two light questions against the installed package. To compare revisions, run `mise run preview` on each revision, copy the same [read fixture](test/reads.mjs) into each printed directory, then run `npm ci --ignore-scripts` and `node reads.mjs` there. Compare matching engine and model rows. The remote model is a scripted child process. No network or devices are involved.

Each row reports the requests in order, reads per question and four simulated times in milliseconds. From a start of zero these are the last necessary tool reply, acceptance after verification, time from that reply to the first complete answer and total time. A model request costs 7, a read costs 11 and verification costs 2. Progress chunks add no requests. The test independently adds 50 to a read, verification, model response or pause in consumption. A pause delays the answer without using more model requests. These values test the accounting. They do not estimate real model latency.

Selection chooses a read. A missing fact can require another lookup. Summary requests compact the context and an explicit correction checks a contradictory draft with the same evidence. The service records requests separately from the consumer. Compare those counts and the answer checks before attributing a change to the engine.

## Engine changes

The [installed history check](test/stable-history.mjs) runs during `mise run test`. To compare with preview 3, install a fresh copy of each standalone consumer with `npm ci --offline --ignore-scripts`. Run `node stable-history.mjs /path/to/previous/consumer` in the new consumer. The full comparison runs this check automatically. It seeds a conversation with the older package and runs each path on separate copies. Both local and hosted routes use loopback fixtures.

Check the answer and the notebook’s single write before comparing the requests. Each row counts matching messages and tool definitions from the start of the preceding request. Look for the first change at the reminder, edited instructions, withdrawn read and summary. Reopening after acceptance should produce the same requests. The reported token counts come from the fixture. A null means no count was recorded. Elapsed time includes local storage and loopback traffic. None of these observations measures a live cache or a price.

The [retained evidence check](test/retained-evidence.mjs) uses two identical questions and answers with different shipment dates in the tool results. It checks manual and automatic compaction, the provider’s fallback and reopening a saved conversation. The later date should survive with the retained exchange. Neither date should enter a summary request. Reordering connection fields should keep the result available. Changing a field or revoking access should remove it.

The [preference check](test/preference-context.mjs) runs the same parcel question through all four routes on loopback. The full comparison repeats it with a session created by preview 3. To repeat just that check, run `node preference-context.mjs /path/to/previous/consumer` in the new installed consumer. It creates fresh projects and a separate copy of the conversation for each comparison. Check the name and formatting after a correction, manual and automatic compaction, a restart and a change of route. A deleted note must stay out of reminders and summaries.

The fixture checks name and formatting separately from the city and date. Strict scoring requires both facts. Equal scoring gives each half credit. Weighted scoring gives the date twice the weight of the city. The placement check moves the same messages and compares the request bodies. Read, written and uncached counts come from scripted usage. A null means there was no usable count.

Run `mise exec -- node examples/engine.mjs` after building. The [engine tests](test/engine.test.ts) check scripted requests, tool order, interruption, errors and summaries. The [installed comparison](test/engine-comparison.mjs) changes the model and engine independently while checking the same permission, effect and receipt.

The CLI and model host use `createEngine` through [connections](src/connections.ts). The [installed TypeScript consumer](test/consumer.mts) imports that function and `EngineOptions` from `@acuo/theseus/engine`. Follow the [host upgrade guide](README.md#upgrade-an-existing-host) to make the same change on preview 3. The [installed import check](test/imports.mjs) expects preview 4 to reject `@acuo/theseus/dsh`. Keep the retired export, JavaScript file and declaration out of both current archives.

| Responsibility | Implementation and checks |
| --- | --- |
| Model requests and streaming | [The engine](src/engine.ts) passes the caller’s budgets, instructions and ordered tool schemas. Check progress before calls, private reasoning on later requests and cancellation with a reply in flight. |
| History and recovery | [History](src/engine-history.ts) reads version 1 logs from all earlier previews. Match each assistant call, argument object and result to the host record. Reopen a compacted conversation with a pending batch. A new handoff keeps the session identity. Earlier plugin lifecycle events remain readable. New entries keep the message, call and result data needed for replay. |
| Token accounting | [Budget helpers](src/budget.ts) estimate one token per four UTF-16 code units rounded up, plus four per block and four per role. Price system text with role framing and tools as one JSON block. Count tool names and serialized arguments separately. [Conversation compaction](src/compaction.ts) uses the same threshold. |
| Automatic summaries | Set aside a quarter of the current input window, up to 65,536 tokens. Subtract that amount and the previous request’s output budget from the context window. Start at the lower of that threshold and 80% of the window. Retain at least 16% of the message budget, rounding down and keeping call batches together. Check the second pass if the first summary leaves the request over the threshold. Reject summaries that don’t save space. |
| Decisions and evidence | The harness, assignment and dispatcher still own corrections, permissions, verification and effects. Check denial, late delivery, Stop and recovery against the service ledger. An unsupported draft must yield to the host’s verified evidence. |

With the original archives in place, the [installed engine replay](test/engine-parity.mjs) compares previews 2, 3 and 4. It resumes a copy of preview 2’s compacted checkpoint in preview 3 and separately resumes copies from previews 2 and 3 in preview 4. It checks the serialized model requests, streamed events, ordered calls, results, delegated answer, decisions and ledger. It tests both sides of the compaction threshold when instructions, tool visibility or the output budget change. The model-facing summary instruction uses a comma after “empty section” where the original used a dash. The replay verifies the original prompt digest and normalizes just that punctuation. The [notice](THIRD-PARTY-NOTICES.md) retains its attribution.

The [history verifier](test/preview-history.mjs) also runs the answers, assignments, orders, reads, interruption, selection, notebook and compaction scenarios in isolated copies of previews 2 and 3. Only the engine import changes for preview 2. The third preview also runs the earlier host with the same delayed title and summary as the new [delivery exercise](test/delivery.mjs). Compare scripted answers and recovery separately from elapsed fixture time. No provider cache or live model is involved. Keep any authorized live comparison separate and record the model and provider settings alongside its results.

## Prepare an independent release

Build the reviewed revision from a clean checkout with the [README setup](README.md#run-the-examples). Run `mise run archive` and `mise run preview`. Check that the archive's SHA-512 equals the first integrity printed by the preview task. Copy just the printed folder outside the checkout. Keep both integrity values from the builder separately.

For a full comparison, create `previous` in that copy. Put the retained first preview's `package.json`, `package-lock.json` and `acuo-theseus-0.1.0-preview.1.tgz` there. To reproduce those files, run the setup and `mise run preview` on revision `00540f199063f70c237b5e79cea89b5d49898f3a` in another clean checkout. The original packer uses the filesystem permissions. On Linux and macOS use `umask 022` before checkout and build so the staged files have mode `0644`. Keep only those three files. The first preview's throwaway update has the same filename as the real second preview. The [history check](test/preview-history.mjs) pins the original archive and manifests by digest and rejects that disposable update.

Create a separate `second` folder for the second preview's `package.json`, `package-lock.json` and `acuo-theseus-0.1.0-preview.2.tgz`. Use the retained files or rebuild revision `0e380408e709f6f963bdf2affb5750d196963580` with its original lock. Keep each archive with its own manifests even if filenames match.

Put the third preview’s `package.json`, `package-lock.json` and `acuo-theseus-0.1.0-preview.3.tgz` in `third`. Use the retained files or rebuild revision `cd91bf93fc976202b2937707b5f216ae5b308535` with its original lock. Pass `./previous ./second ./third` after the two current digests. With the dependencies cached, use `npm --offline --ignore-scripts run verify` with the same arguments.

[Verify the copy](README.md#try-the-standalone-preview) using its own lockfile and the two current integrity values. Check the version and `doctor` output. [Interrupt and recover the notebook](README.md#recover-an-interrupted-notebook-reply), [try a script](README.md#run-a-request-from-a-script) and [run the app example](README.md#use-the-same-host-from-a-terminal-or-an-app) with a fresh profile. Use the [model setup](docs/models.md) for a separate live check only when authorized. The automatic checks use scripted responses, local servers and synthetic credentials.

The [engine upgrade](test/engine-upgrade.mjs) saves two conversations with each of previews 2 and 3. One needs permission. The other loses a reply after the service writes a line. Compile the consumer after the upgrade, run the calculator, resume a copy twice, request a summary and stop the pending operation. Restore each build with its own manifests. Preview 2 should reject the new checkpoint without changing it. Preview 3 should resume a copy of it, keep the verified append and decline the second one. Both should reopen their own original records. Check for one line and the same receipt throughout. In `comparison.json`, look for the restored archive, writes, repeats and engine comparison in `history.engine` for preview 2 and `history.third` for preview 3.

On preview 3, check that the earlier import still gives you the native engine. Save a pending append with that import. On a separate copy, approve it with preview 4’s `createEngine`. Restore preview 3 and reopen the completed request. The same answer and receipt should remain, with one line in the notebook.

Linux supplies only the two SHA-512 values. Each Linux, macOS and Windows runner builds the current archives and all three earlier previews independently. It compares `mise run archive` with the primary tarball from `mise run preview` byte for byte. It copies the standalone project and the three rollback folders outside the checkout, verifies both current digests against Linux and checks the earlier previews against their saved digests. The runner uses one npm cache for the locked installs, the independent consumer probe and the offline comparison.

Compare the versions, digests, order counts, usage and restored pin in the three job logs. The captures and `comparison.json` stay in the local verification folder. CI doesn't upload the preview or the reports. Recheck the archive if its digest changes. The consumer's [orders app](test/preview-orders-app.mjs) imports the same host as the script and terminal and supplies its own prompt. Compare the service's attempts and receipts with each accepted result. Expect one hold after approval or a recovered reply and none after denial or revocation.

Review the `.ans` captures with the December 23 Theseus guide. The [terminal comparison](test/preview-terminal.mjs) checks the original five lines and the `#090909`, `#FFFFFF` and `#FFDB22` palette on a dark truecolor terminal. Check monochrome output with `NO_COLOR` and on a light background. Look for the compact name at 43 columns. Use the arrows, Enter, Esc, Ctrl+C and Ctrl+D through setup, chat, help, errors, a hold, `/inspect` and `/usage`. Linux and macOS use Python 3 and a real pseudoterminal. Windows checks the command shims and emulates a 24-row console for keyboard input. Record native console behavior separately if you test it.

The [terminal fixture](test/terminal-client.mjs) restarts its timer after a key sequence or an expected prompt. A long conversation can span several waits. When a step stalls, check the missing prompt, the last output, the exit status and the signal.

Compare `inspect-*.txt` with the [orders service](test/preview-orders-host.mjs) record. Reading a report must leave the attempt and change counts alone. The [usage check](test/preview-usage.mjs) counts local server requests and adds the reported input and output tokens. Check that a manual summary changes the conversation total, leaves the last answer's report intact and survives a restart. The amounts come from a fixture.

The [package test](test/package.test.ts) corrupts each current archive in turn and checks that verification stops before install. The real rollback uses a temporary project, the original packages and interrupted protocol 1 records. Finish new work with its own engine before restoring the first preview. Resume the untouched notebook with its original build. Check the service for six attempts, six lines and zero repeats. Keep all three original archives and their manifests available. Never distribute an archive whose version ends in `-test-upgrade` as an update.

Keep the [compatibility notes](README.md#compatibility) and [third-party notices](THIRD-PARTY-NOTICES.md) current. The preview exercises scripted runs with protocol 1. Compare the default loop, the Theseus engine and the replacement engine against the same host record. Check that late replies cannot move a cancelled run forward. Report only the test counts and fixture outputs. Leave credentials, run data and checkpoint contents out of diagnostics.

The repository is public. Use descriptive branch names and Conventional Commits. Leave issue keys and tracker links out of branch names, commits, pull requests and tracked files. The package stays private until publication is approved. For a release, update the version in `package.json` and `package-lock.json` together in a pull request. Run `mise run ci` and `mise run archive` from the reviewed revision. The archive contains only the compiled entry points, their type declarations, package metadata, README, first launch illustration, connection and inspection guides, license and third-party notices. The package test installs the real archive offline in a fresh directory. It uses the locked runtime dependencies cached by the project install and checks the installed bytes, lockfile, declarations, integrity and example output.

Only publish after release approval. Verify ownership of the npm scope and check the name, version and SHA-512 integrity of the exact archive before uploading it. After publication compare the registry's `dist.integrity` with the recorded value. Keep the previous consumer version and lockfile available for rollback. Theseus releases do not bump the application version.

## Review

A change needs independent review and passing Linux, macOS and Windows checks before a protected squash merge. A broken package import, a machine-specific dependency, private data, unrelated changes or a regression without a test will hold up review. Keep the example self-contained and use synthetic input.
