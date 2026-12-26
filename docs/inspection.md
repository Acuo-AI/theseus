# Inspect a request

Use `/inspect` in a conversation to see the last request. Use `/usage` for the whole conversation. Press Esc to return to chat. Both commands read saved measurements. They don’t ask the model another question or repeat a tool call.

From the shell, `theseus inspect --last` shows the latest recorded request in the current project, including requests made with a host. Pass `--project folder` to inspect a different project. The demo has separate storage. Run `theseus inspect --last notebook` to check it before or after recovery.

## What happened

Each call to the connected model counts once, even when the model streams several chunks or omits usage. If a host retries a conversation, summary or correction, the report keeps the failed attempt and its reported charges alongside the retry. A correction can reuse the evidence from a read. A host that corrects an answer itself adds a correction step without another model request.

If you change a request while it’s running, the report keeps both the interrupted attempt and the correction. Each queued request gets its own report when it starts. `/usage` counts queued requests and corrections across the conversation.

Automatic summaries appear with the request that needed them. If the price arrives after the answer or during a later turn, it updates the same summary once and leaves the answer times unchanged. Summaries you start with `/compact` count toward `/usage` and leave `/inspect` on the last request.

An optional title, presentation summary or other maintenance stays with the request that started it. The report distinguishes work for that reply from a separate request. Stop and corrections cancel work for the affected reply. Separate work keeps its own cancellation signal. Reopening the conversation won’t run either job again.

A tool proposal explains what the model asked for. Permission can still be denied or withdrawn. An attempt starts when the dispatcher invokes the handler. A read needs a verified value. A verified write needs a matching receipt. A successful local command counts as a completed command. It counts as a write only when the host verifies a change. A user’s confirmation stays separate.

For a file selection, check how many lines the reader returned or counted across. The byte count measures the UTF-8 JSON value returned by that read, including its coverage and source reference. The model can see the same value on several requests. Use the connection’s reported usage to check tokens. The report leaves out file paths, references, search text and file contents.

For example, the notebook can contain two lines after the second reply is lost. The report shows two attempts and one verified write. Recovering the second receipt brings the verified count to two while the attempts stay at two. Check the line and repeated write counts against the notebook itself.

## Where the time went

Time starts when the driver begins the request and includes any automatic summary needed for the model. Total time ends at stable delivery or when work stops. Resuming adds the next measured interval and excludes the gap between sessions.

* **Last tool reply** measures time from the start until the last response arrives, before verification.
* **Results accepted** includes the checks and save that let the conversation continue.
* **First useful answer** marks the first supported candidate handed to the caller. Progress, an unsupported draft and a superseded reply don’t count.
* **Stable answer** includes the required delivery checks. The terminal and script wait for the host to finish closing and hand the answer to the output stream. A request waiting for permission, proof or shutdown has no stable answer time. A failed handoff leaves the saved work available for inspection.
* **Maintenance finished** marks the end of the last optional operation, measured from the same start. It can precede or follow delivery. If the process exits before a completion is saved, that operation has no recorded end time.
* **After the last reply** runs from that reply to the end. This includes verification and any further model work.
* **Model wait** counts time waiting for the adapter, excluding pauses while the caller handles streamed output. **Tool wait** measures handler execution. **Verification** measures the host’s result checks. **Host time** covers the remaining work, including permission prompts, storage and pauses in consumption.

A direct answer has no tool reply time. With an older conversation or an interrupted measurement, the report flags missing history when it can detect a gap. Durations use the same clock within a run and are rounded for display.

## Read the totals

Theseus uses the reported token total, or adds input and output when both are available. The report lists cache reads, cache writes and reasoning tokens separately when available. It shows uncached input when the adapter can subtract known reads and writes from the input total. These counts aren’t added a second time. A summary and a failed attempt count when the adapter reports usage for them.

The report includes optional model calls in the totals and lists their usage with each operation. Their waits stay out of the answer’s model wait. The host can call `reportUsage` with a cumulative usage report for an external model request. Sending the report again updates the same charge. A price reported later preserves the token counts. Calls through the measured connection already include their own usage. A late report updates its original call even if you’ve since approved the action, resumed the request or opened a different conversation. It won’t replace newer charges or change which request `inspect --last` shows.

Each partial figure shows how many requests supplied it. Older conversations can also have gaps. A reported zero counts. A missing price stays unknown. Cost uses the amount supplied by the connection, without applying a price list or converting currencies. Treat a provider’s estimate as an estimate. Check the provider’s bill for the final charge.

Measurements stay in local session storage. The report omits prompts, replies, private reasoning, credentials, tool inputs and values, raw receipts, checkpoints and internal identifiers.
