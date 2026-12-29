<h1>
  <picture>
    <source media="(prefers-reduced-motion: no-preference)" type="image/webp" srcset=".github/assets/theseus.webp">
    <img src=".github/assets/theseus.png" width="100%" alt="Theseus by Acuo">
  </picture>
</h1>

Theseus is a portable TypeScript interface for running an agent in a script or behind an application. You provide the model, available tools, session store and result verification. A caller can change the engine without changing how it handles tool requests or verifies outcomes.

Have the [standalone preview](#try-the-standalone-preview)? Open it in a new folder and [start Theseus](#open-theseus). Try the [offline notebook](#recover-an-interrupted-notebook-reply) or [connect a local or hosted model](docs/models.md). Then [run a request from a script](#run-a-request-from-a-script) and [use the same host in your app](#use-the-same-host-from-a-terminal-or-an-app).

## Run the examples

Install [mise](https://mise.jdx.dev/getting-started.html) and run these commands from the repository root on Linux, macOS or Windows. Mise installs Node.js 24.20.0 with npm.

```sh
mise trust
mise install
mise run ci
mise run example
mise exec -- node examples/calculator.mjs
mise exec -- node examples/dispatch.mjs
mise exec -- node examples/engine.mjs
mise exec -- node examples/recovery.mjs
```

The [text example](examples/collect.mjs) prints `red kite`. The [calculator](examples/calculator.mjs), [registered handler](examples/dispatch.mjs) and [Theseus engine](examples/engine.mjs) all add 7 and 5 and print `12`. They run without credentials, an application or a model server.

The [recovery example](examples/recovery.mjs) saves two receipts, drops the second reply and replaces the worker. It prints `Iris and Moss. 2 writes.`

## Install the local command

Use Node.js 24.20.0 and npm 11.19.0. If you've already [verified the preview folder](#try-the-standalone-preview), the command is installed there. For a separate project, put the verified preview archive next to your package manifest and run these commands in that project.

```sh
npm install --ignore-scripts --save-exact ./acuo-theseus-0.1.0-preview.4.tgz
npm exec --offline -- theseus --help
```

If your shell says `command not found: theseus`, start it from the project with `npm exec --offline -- theseus`. A local install puts the executable in the project's `node_modules/.bin`. The command uses the same package as `import "@acuo/theseus"`. To run it directly, use `./node_modules/.bin/theseus --help` on Linux or macOS and `.\node_modules\.bin\theseus.cmd --help` on Windows.

Help prints the installed version and available commands without opening a session or loading credentials. Unsupported commands print usage on standard error and exit with status 2. If startup fails, check the installation and restore the pinned package with `npm ci --ignore-scripts`.

## Open Theseus

```sh
npm exec --offline -- theseus
```

![First launch with Try Theseus without a model selected](docs/first-launch.svg)

Use the arrows to choose and Enter to open. Esc goes back or exits the menu.

* **Try Theseus without a model** opens the [notebook](#recover-an-interrupted-notebook-reply). You can run `theseus demo` any time, even with a broken connection.
* **Connect a model** looks for local servers as soon as the picker opens. Choose a network to find nearby models, select OpenAI, Anthropic or OpenRouter, or enter a [custom endpoint](docs/models.md). Use `/model` to switch later.
* **Open an existing project** asks for a host file. Opening it runs the project's code. Choose a file you trust. In the installed preview, enter `./orders.mjs` and ask “When does order 218 ship?” The host answers May 12. Try `/tools` and `/permissions` to check what it can do.

When you open a project from the menu, Theseus remembers your choice for the folder you launched from. The host's folder becomes the project. Start from the same place to return, or use `theseus resume` to open a saved conversation. Use `--host`, `--model` or `--project` to override the startup choice. For a script, pass the host or use a saved model.

### Check setup

```sh
npm exec --offline -- theseus doctor
```

This checks the installation, session storage and selected connections. It can request a model list or start a configured tool server to list its tools. It sends no prompt and runs no tool. If you specify a host, use its `/model` menu to check host-managed choices. Use `--model NAME`, `--host FILE` or `--project FOLDER` to check a particular setup.

| What you see | Next step |
| --- | --- |
| No model selected | Use `theseus demo` offline or connect a model. |
| The shell can't find `theseus` | In the folder where you installed the package, try `npm exec --offline -- theseus --help`. A working local install can be outside your shell's search path. |
| The local command is missing, npm reports `ENOTCACHED` or Node can't read the package | Check that the pinned archive and lockfile are in the project. Run `npm ci --ignore-scripts` there, then retry `npm exec --offline -- theseus doctor`. |
| The package doesn't match its pinned version | Restore the matching archive and lockfile together and run `npm ci --ignore-scripts`. |
| Project moved | Open Theseus from the original folder and choose the host at its new path. |
| Session storage unavailable | Check that your account can read and write `~/.theseus/sessions`. Keep existing files when restoring access. |
| Model unavailable | Check the server, API base URL and model ID in `/model`. Unlock your credential store or check the environment variable in the shell that starts Theseus. |
| Tool server unavailable or changed | Review the server in `/mcp` and check which tools are selected in `/tools`. |

## Recover an interrupted notebook reply

Start with the [installed command](#install-the-local-command). The default exercise uses a script and an empty notebook. It works offline, even if you've already selected a model.

```sh
npm exec --offline -- theseus demo
```

1. Theseus asks to add Iris. Use the arrows to select **Allow once** and press Enter.
2. Approve Moss the same way. The notebook adds the line, but the exercise interrupts the reply. The command prints the actual notebook and exits with status 6.
3. Open a new terminal in the same installation and run the following command.

```sh
npm exec --offline -- theseus resume notebook
```

At the interruption, `Saved receipts 2` means the notebook saved both receipts. Only the first reached Theseus. On resume, Theseus verifies Moss from the second receipt without writing again. Look for `Verified changes 2`.

```text
Notebook
1. "Iris"
2. "Moss"
Attempts 2   Verified changes 2   Repeated writes 0   Lookups 0
```

Run the resume command again to check the finished notebook. Starting another demo creates a fresh notebook. The exercise keeps its own files in `~/.theseus/notebook`, separate from project conversations. The resume command opens the latest exercise.

Try declining the first request or pressing Ctrl+C before approving it. The notebook stays empty. Stopping at the second request keeps Iris. Esc leaves an approval open so you can decide when you resume.

### Try a missing receipt

Run either command below, approve both lines, then run `npm exec --offline -- theseus resume notebook`.

| Start the exercise | What happens on resume |
| --- | --- |
| `npm exec --offline -- theseus demo --recovery lookup` | You authorize one lookup for the interrupted write. The service supplies the missing receipt. Expect two verified changes and one lookup. |
| `npm exec --offline -- theseus demo --recovery missing` | Only Iris has a receipt. Theseus asks whether Moss was added. Choose **Leave unresolved** if you're unsure. You can answer later. |

Your answer survives another restart. If you confirm Moss, you'll still see one verified change because the count comes from receipts. Check the numbered lines for yourself. The notebook keeps every actual write, including repeated text. With redirected input, supply `yes` or `no` on its own line for each decision, or `unsure` to leave a result open.

### Try your model

After you [save a connection](docs/models.md), run `npm exec --offline -- theseus demo --model local` or `npm exec --offline -- theseus demo --model hosted` with the name you chose. You can combine `--model` with any recovery option. Here `--offline` applies to npm. The selected model receives the task and tool outcomes, and a hosted service can charge for requests.

Review each proposed line before approving it. The model might skip a line, change it or ask to write it twice. Compare its actual reply with the notebook. The interrupted request continues with its original connection when you resume.

## Work with files

In chat, type `/attach train checklist.txt` and press Enter. Then ask “When does the train leave?” You can paste the path after typing `/attach `. Repeat the command to add another file. Ctrl+C clears the draft and its attachments. Each attachment gives the selected model or host the file's name and text for this request. Only attach files you're willing to share with that connection. An attachment grants no further access to the file or its folder.

For a script, use `--attach` once per file. Paths are relative to the project folder, which defaults to the current directory. If you select a project through a symbolic link, its files, permissions and conversations all use the folder the link points to. You can also select a file by absolute path. With a prompt, piped text and attachments go in context separately from your question. Hosts receive JSON with an `attachments` array of `name` and `content` pairs and an optional `stdin` string.

```sh
npm exec --offline -- theseus run --project ./trip --attach "train checklist.txt" "When does the train leave?"
npm exec --offline -- theseus run --project ./trip --format json "Summarize the files in this directory."
```

The second command lets a saved model request project files. By default each request needs your approval. To allow unattended reads, open `npm exec --offline -- theseus --project ./trip`, enter `/permissions` and choose **Allow in this project** separately for **List a folder**, **Inspect a file or folder** and **Read a file**. These choices apply to the whole project, including hidden files. Use **Ask every time** or **Revoke access** to change them. A custom host supplies its own tools and access rules.

For a long file, try “Count the lines containing cancelled in bookings.txt, then show me the first match.” Theseus can [return selected lines or a count](#select-evidence-from-a-file) while checking the whole file locally. Each follow-up read uses the same permission rules.

Ask “Change 08:45 to 09:20 in train checklist.txt.” Review the path and the exact replacement before choosing **Allow once**. By default, a script waits for approval of a proposed change. Use `theseus resume --project ./trip` to open the request. Creating a file preserves existing files. Edits can fill an empty file or replace one matching passage. They preserve the original encoding. Use UTF-8 or UTF-16 with a byte order mark.

Theseus checks the version of a project file you attached, read, created or edited during the request. When several changes arrive together, Theseus remembers every proposed file before the first approval, even if you close the terminal. Consecutive edits to one file can build on a verified change. If someone saves the file in the meantime, ask Theseus to read it again and propose a new edit. If a read and an edit arrive together, the model hasn't seen the new text yet. Check the new text before approving another change, even if the passage you want to replace still matches.

If a reply says both attachments changed, Theseus checks for a confirmed edit to each file. It also checks the final value after successive edits. If you changed 08:45 to 09:20 and then to 10:00, a reply that still gives 09:20 as the new time is marked unconfirmed. Both edits stay in your history.

The standalone command checks explicit English claims like “I created update.txt” against verified changes for that request. An unsupported claim returns `unresolved`. Check the saved changes or the script's `effects` count for confirmation. Short replies like “Done” don't identify a file. Keep `~/.theseus` private. Saved requests can include attached text, and `files.sqlite` keeps file version checks, attachment identifiers, edit positions, read results and receipts for recovery.

## Run a local command

In a standalone conversation, ask “Run `node --version` in this project.” Check the executable, each quoted argument and the working directory. Press Enter on **Decline** or select **Allow once**. The decision covers only this invocation. Use `/tools` to hide **Run a local command** or `/permissions` to revoke access.

The folder defaults to the project. To use a subfolder, ask “Run `node --version` in the folder named Build Tools.” Theseus starts the program directly. Spaces, redirections and wildcard characters inside an argument stay literal. If a command needs a shell, review the interpreter and its arguments too.

Output and error output appear as they arrive. Theseus quotes control characters, keeps your keyboard connected to the conversation and checks the exit status. A program that prints “success” and exits with code 7 still fails. Press Ctrl+C to stop a running command and its children. You can send the next message in the same terminal.

Approved commands run with your account's access. Theseus leaves configured service credentials out of the child's environment. The program can still read files and use the network. Output can go to the selected model. Keep credentials out of command arguments and protect the saved conversation and `~/.theseus/commands.sqlite`.

For a script, try the same request with a [saved model](docs/models.md).

```sh
npm exec --offline -- theseus run --format json "Run node --version in this project."
```

The standalone command returns `needs_approval` before starting the program. Open `theseus resume` in the same project, select the conversation and press Enter to decide. A [host with permission for that exact command](#connect-a-host-to-the-permission-menus) can run it unattended. Text mode sends progress to stderr and the answer to stdout. JSON Lines sends quoted output as progress. Both JSON formats include a `commands` array for verified runs. Each entry contains `stdout`, `stderr`, `exitCode` and, when applicable, the terminating `signal`.

If you stop a report generator after it writes a file, the file can still exist. An exit code of zero tells you the program finished successfully. Only an independent receipt from the resource owner counts toward `effects`. If the reply is lost, resume the original conversation. Theseus can recover the saved exit status and output without running the command again. A receipt that arrives later can confirm the change even if the command failed. If Theseus can't verify what ran, the request stays unresolved. Check the file before starting a new request.

## Search the web and read a page

With a [model connection](docs/models.md) selected, try “Read https://docs.searxng.org/dev/search_api.html and tell me how to request JSON.” **Read a web page** works without a search service. Review the address and choose **Allow once**. If a site redirects you, check the new address before approving it. Esc leaves the decision open. Ctrl+C stops a pending request.

To find pages, set `THESEUS_SEARCH_URL` to the full [SearXNG search endpoint](https://docs.searxng.org/dev/search_api.html) with JSON enabled. For example, if you run an instance on port 8080, start the terminal from that environment.

```sh
export THESEUS_SEARCH_URL=http://127.0.0.1:8080/search
npm exec --offline -- theseus
```

If the service requires a bearer token, supply `THESEUS_SEARCH_KEY` through your environment. Keep credentials out of URLs and prompts. The key goes only to the configured endpoint. Search sends your query to that service. The selected model receives the results and any page text you choose to read.

Ask “Find the SearXNG search documentation, open it and explain which response formats are available.” Check the links in the answer. Search snippets can be stale. Theseus distinguishes search matches from pages it opened and includes the final addresses after redirects. If a page fails, you can still inspect the links that worked. The reader extracts text without running page scripts. For a follow-up, refer to the previous answer or ask to open the page again for an update. Keep `~/.theseus/web.sqlite` private. It holds queries, addresses and retrieved text for recovery.

Use `/tools` to show or hide **Search the web** and **Read a web page** independently. Both start with **Ask every time**. For unattended use, choose **Allow in this project** under `/permissions` for each tool you need. Page access covers web addresses requested in that project. Search permission applies to the configured endpoint. A change of search service or a redirect to another origin can require a fresh decision. Use **Revoke access** to withdraw permission.

```sh
npm exec --offline -- theseus run --format json "Open https://docs.searxng.org/dev/search_api.html and explain the format parameter."
```

If the script returns `needs_approval`, open `npm exec --offline -- theseus resume` in the same project to review the pending request.

## Connect and test an MCP server

In the [installed preview](#try-the-standalone-preview), run the following command in the folder containing `mcp-cli-server.mjs`. Use `--project .` on first launch to try a server before saving a model.

```sh
npm exec --offline -- theseus --project .
```

Type the following line in the terminal. Pasted text stays in your message.

```text
/mcp add art stdio ["node","mcp-cli-server.mjs","success","studio.log"]
```

Choose **stamp** and **Inspect argument schema**. The list includes tools from every page. Connecting starts the program and reads its tool list. It doesn't stamp the canvas. Only connect to programs and endpoints you trust. A local server runs in the project with your account's access.

Press Esc and type `/mcp test art stamp {"color":"teal"}`. Check the server, operation and color. Choose **Allow once** to send one real call, or **Decline** to leave the canvas alone. The standalone client reports a reply. Check `studio.log` for one `tools/call` with that color and the matching stamp. A reply alone can't prove a change.

To use your own Streamable HTTP endpoint, type `/mcp add docs http https://docs.example.com/mcp DOCS_KEY` with your URL and the name of the environment variable holding the bearer token. Omit the variable name for a server that doesn't need one. Use HTTPS for remote credentials. Keep secrets out of slash commands, arguments and URLs.

Enter `/mcp`, choose the saved server and select **Reconnect and list tools**. Choose an operation and **Add to /tools**. Review its access in `/permissions`. You can now ask a [saved model](docs/models.md) to use it in chat or with `theseus run`. A script that needs a decision exits with `needs_approval`. Resume it in the same project and host to decide. If the definition changes, inspect the new one and select it again.

To try a verified write without a model service, open `npm exec --offline -- theseus --host ./mcp-cli-host.mjs` in the preview. Settings are separate for each project and host. Enter the same `/mcp add` command, choose **stamp** and **Add to /tools**, then ask “Stamp teal.” Allow the call to see one confirmed change. This [example host](test/mcp-cli-host.mjs) checks the request and the stamp in the server log before reporting a change. You can also try a script from the same folder.

```sh
npm exec --offline -- theseus run --host ./mcp-cli-host.mjs --format json "Stamp teal."
npm exec --offline -- theseus resume --host ./mcp-cli-host.mjs "Stamp teal."
```

Ctrl+C stops an active request. If you lose a reply, resume the original conversation to recover any verified receipt. Check the server before trying an unconfirmed operation again.

Under `/mcp`, choose **Remove from /tools** on an operation or **Remove connection** on a server to stop using it. You can still recover a saved receipt in the same project and host. Theseus checks the original request locally without reconnecting or repeating it. Keep `~/.theseus/mcp.sqlite` private. It contains connection settings, selected definitions and checked results.

## Inspect a request

In chat, use `/inspect` to see what happened on the last request and `/usage` for the conversation total. In a shell, run `theseus inspect --last` in the same project. To check the demo, use `theseus inspect --last notebook`. Inspection reads the saved report without calling a model or repeating any work.

The [inspection guide](docs/inspection.md) explains how to compare attempts and verified writes, read the timeline and identify partial token and cost totals.

## Run a request from a script

To ask a saved model directly, run `npm exec --offline -- theseus run --model local "What is 12 times 8?"`. You can also select a trusted host module. In the installed preview, run these examples from the folder containing [orders.mjs](examples/orders.mjs). The same commands work outside a checkout. The examples below use the project's local executable.

```sh
npm exec --offline -- theseus run --host ./orders.mjs "When does order 218 ship?"
printf 'When does order 218 ship?' | npm exec --offline -- theseus run --host ./orders.mjs --format json
npm exec --offline -- theseus run --format jsonl --host ./orders.mjs "Put order 218 on hold"
```

The first command prints `Order 218 ships on May 12.` once on stdout. Progress and errors go to stderr. The second writes one JSON object to stdout.

```json
{"type":"result","outcome":"answered","effects":0,"answer":"Order 218 ships on May 12."}
```

The last command needs approval. It exits with status 4 without sending the hold. To decide later, run `npm exec --offline -- theseus resume --host ./orders.mjs "Put order 218 on hold"` and press Enter. JSON Lines writes one object per line, in order. A `started` record can be followed by `progress` with a public `message`, `requested` with a call count and `verified` with a result outcome. Read through the final `result` record. Both structured formats include a numeric `effects` count and either an `answer` or a diagnostic `message`. Unconfirmed writes stay out of the count. Keep stdout free for the command when implementing a host.

| Exit | Outcome | Meaning |
| --- | --- | --- |
| 0 | `answered` | An answer is available and any required changes are verified. |
| 1 | `failed` | The request or a tool failed. Check the host. |
| 2 | `invalid` | Check the flags and supply one prompt or piped input. |
| 3 | `configuration` | Check the host module or model selection. |
| 4 | `needs_approval` | A decision is still needed. No prompt will open in a pipeline. |
| 5 | `denied` | Access was refused. |
| 6 | `unresolved` | Evidence is missing. Check the original operation before retrying. |
| 130 | `cancelled` | The request stopped. An earlier change may have succeeded. |

Without a prompt, stdin supplies the entire request. With a prompt, piped content goes to `createHost({ context })` separately. For example, `cat report.txt | theseus run --host ./review.mjs "Summarize this report"` gives your module the document in `context` and sends the instruction as the turn's input. Treat that document as untrusted content. Slashes and flags in the pipe stay text. To pass a prompt starting with a hyphen, put `--` before it.

Without `--host`, `--model` selects a saved connection for one invocation. With `--host`, the factory receives `modelName` and returns the selected `modelName` on the host. A different selection causes a configuration error. A host can supply `listModels()` for the picker and manage its own connections. To use a saved connection when the caller specifies a name, the host can call `connectModel()` and use the returned model, engine, session store and journal. The [orders example](examples/orders.mjs) does this and otherwise stays scripted. The host still decides which requests it can authorize without a person. Keep secrets and private reasoning out of public progress and answers.

A host that accepts change requests should return `expectedEffects(input)` with the required tool names and arguments. The order example requires one verified hold for order 218. Each expectation consumes a separate matching result. A model's “Done” can't satisfy one. Only verified changes count toward `effects`. The conversation keeps the checked reply, including an explanation if a change was denied or remains unconfirmed. When integrating your own host, define what counts as a change in your application and use the [answer policy](#check-an-answer-before-saving-it) to check other claims.

If shutdown fails, a denial or unconfirmed change keeps its original outcome. For an otherwise successful answer, the script exits with status 1 and the terminal reports that delivery failed. Open `/sessions` and press Tab to check the saved reply and verified changes without repeating the request. Inspect the host's saved records after interruption or a lost reply before sending a second request.

### Run unattended in a disposable workspace

Start a disposable container or VM, copy the project into it and configure a [saved model](docs/models.md) there. Keep personal files, credentials the commands don't need and access to the host outside that environment. Set network access in the container or VM. A command can access anything its account can reach, even when it starts in the project folder.

Run this inside that environment, using your connection name and project path.

```sh
theseus run --unattended --project ./work --model local --format json "Read the project, fix the failing check and run it again."
```

`--unattended` lets Theseus list, inspect, read, create and edit project files and start commands in the project or its subfolders. Without `--project`, the current directory is the project. A command that requests a different working directory still needs approval. The option applies only to this standalone request. It can't be combined with `--host`. It leaves web and connected tools, hidden tools, revoked access and explicit **Ask every time** choices alone.

Another run or a resumed conversation uses the usual permissions. File version checks and Stop still apply. If a check fails and a later command succeeds, the run still exits with status 1. Read the ordered `commands` entries for both exit codes and `effects` for the number of verified changes.

## Connect an ACP client

Configure a [saved model](docs/models.md) in the account that runs Theseus. Set the credential variable in that account's environment. Keep its value out of the launcher, working directory and prompt.

Start the installed `theseus` executable with `acp` as its argument. The command speaks [Agent Client Protocol v1](https://agentclientprotocol.com/protocol/v1/overview) over standard input and output. For a client that reads ACP registry entries, use the absolute file URI of your verified archive. For example, if you keep it in `/opt/packages`, use this entry.

```json
{
  "id": "theseus",
  "name": "Theseus",
  "version": "0.1.0-preview.4",
  "description": "Standalone agent",
  "distribution": {
    "npx": {
      "package": "file:///opt/packages/acuo-theseus-0.1.0-preview.4.tgz",
      "args": ["acp"]
    }
  }
}
```

The client sends `initialize`, then `session/new` with the project's absolute `cwd` and an empty `mcpServers` list. Theseus uses its own configured tools. Choose an advertised model with `session/set_config_option`, using `configId` of `model` and the option's `value`. This is the model ID unless several connections use it. In that case, choose the entry that also names the connection. Your saved default stays unchanged.

Select a model before the first prompt in each session. If the selection is missing or invalid, Theseus returns an error before sending anything to a provider.

Send text with `session/prompt`. The client receives tool progress, verified outcomes and the answer through `session/update`. It can respond to `session/request_permission` or stop the turn with `session/cancel`. A failed command still fails the turn after a successful correction. Use `theseus inspect --last --project FOLDER` for the saved request and its usage. Clients that read turn usage receive totals only when every model call supplied the counts. Canceling a turn preserves the reported usage.

For one [unattended request](#run-unattended-in-a-disposable-workspace), use `["acp", "--unattended"]` inside the disposable environment. Only the first prompt gets the temporary file and command permissions. Any action that still needs approval waits for a person in `theseus resume` in the same project.

## Chat in the terminal

On [first launch](#open-theseus), choose **Connect a model**. In a conversation, enter `/model` to set up or select a [model connection](docs/models.md). You can also select a trusted host. From an installed preview with the orders example, run the following command and ask “When does order 218 ship?”

```sh
npm exec --offline -- theseus --host ./orders.mjs
```

Enter sends your message. Ctrl+J adds a line. Use the arrow keys, Home, End, Backspace and Delete to edit. Pasting into a terminal with bracketed paste keeps line breaks and slash commands in your message. Review the text and press Enter to send it. Page Up and Page Down move through the transcript without changing your draft. In a short window the editor scrolls with the cursor to leave room for previous replies.

Suppose you asked for a 200-word hiking guide for beginners. While it’s underway, type “Write it for experienced hikers instead” and press Enter. The revised guide keeps the topic and length. Only the revised answer joins the conversation. You can type a correction while an approval is open. A changed action needs a fresh decision.

To keep both guides, type “Write a separate guide for experienced hikers” and press Ctrl+Q, or use `/queue Write a separate guide for experienced hikers`. The second request waits in this conversation for its turn.

While a reply is in progress, Ctrl+C stops the request. If an earlier action succeeded, Theseus reports the confirmed change. Stopping doesn't undo it. If the host reports a write before Theseus can verify it, the conversation marks that action as unconfirmed. Check the original record before retrying. For an approval, use Page Up and Page Down to read the details. The arrows move the selection between Decline and Allow once. Enter confirms the highlighted choice. Esc leaves the decision open. The conversation shows what was confirmed and which action still needs approval, including after a restart.

| Command | Key | Action |
| --- | --- | --- |
| `/model` | | Find a local model or [connect a provider](docs/models.md). |
| `/attach path` | | Attach a text file to the next request. |
| `/mcp` | | [Connect a server, inspect tools or test an operation](#connect-and-test-an-mcp-server). |
| `/tools` | | Show or hide tools for the next request. |
| `/permissions` | | Check access, require approval or revoke permission. |
| `/new` | Ctrl+N | Start another conversation and keep this one. |
| `/queue MESSAGE` | Ctrl+Q | Keep the current request and run this one afterward. |
| `/compact` | | Summarize earlier messages for the next reply. |
| `/sessions` | Ctrl+S | Pick a saved conversation with the arrows and Enter. |
| `/help` | F1 | See the installed commands and controls. |

Ctrl+C leaves queued work saved. Press Enter on an empty line to start the next request. Ctrl+D exits when idle. If a request is unfinished, Enter continues it and Ctrl+D leaves it saved for later. Theseus keeps accepted replies with the conversation. A partial draft does not become a reply when you stop.

Use `/compact` to shorten a long conversation for the model. Theseus also summarizes earlier exchanges automatically as the conversation approaches the model’s limit. Your selected model may charge for these requests. You can scroll back or reopen the conversation to read the full transcript.

If a request is underway, `/compact` waits for it to finish or pause. A summary can’t run tools, grant permission or change the record of a completed action. Press Ctrl+C to stop a manual summary, or send a new message to continue instead. If the summary stops or fails, Theseus keeps the previous context. Keep chatting or retry `/compact`.

Run `theseus resume` to choose a conversation or `theseus resume orders` to select one by name. The exact command `theseus resume notebook` opens the [notebook demo](#recover-an-interrupted-notebook-reply). To find a project conversation with that title, enter `/sessions notebook` in chat. When titles match, the list shows a message, reply or outcome that differs. Press Tab to read a conversation without opening it. Esc returns to the list. For the orders example, use `npm exec --offline -- theseus resume --host ./orders.mjs`. Choose the same host and project you used before. The project defaults to the current directory. Use `--project ./shop` to select a different folder without changing how the host path resolves.

### Choose tools and approve a request

In the orders example, enter `/tools`. Use the arrows to select **Hold an order** and press Enter to hide it. The next request leaves that tool out of the model's list, even when you continue a saved request. Select it again to show it. On a small screen, press Tab to read a long tool name and Esc to return to the menu. Showing a tool lets the model ask to use it. The host still decides whether each operation can run.

Enter `/permissions` to check which tools can run now, need approval or have been denied by the host. Press Enter on a tool to see your choices. **Revoke access** blocks new attempts, including a pending hold that hasn't reached the service. **Ask every time** requires a separate decision for each operation. **Use the host's permission** restores the host's existing authorization when it's available. A host can also manage its own tools directly. You can't override its denial. Use Esc or Ctrl+C to leave a menu without making a change.

Ask “Put order 218 on hold.” Check the action and order number. Press Enter on **Decline** to refuse it, or select **Allow once** to approve this hold only. The host must verify the actual change before Theseus counts it. If you stop after the service has acted, check the saved outcome before retrying. Revoking access doesn't undo an earlier change.

Theseus saves visibility and permission choices separately for each project folder and host in `~/.theseus/permissions.sqlite`. Keep this file private. It also records which exact operations were declined so a restart can't approve one later. One-time approvals aren't saved. Scripts use the same settings. A preauthorized request can run, a missing decision returns `needs_approval` (exit 4) and a refusal returns `denied` (exit 5).

## Try the standalone preview

Use a fresh copy of the private preview 4 folder outside any checkout. It includes a small npm project with its own lockfile, two archives and the orders example. Use the full `sha512-` values from the builder for `ORIGINAL_INTEGRITY` and `UPGRADE_INTEGRITY`. Keep their order. A filename alone can't identify the second preview. The first preview used that same filename for a disposable test.

The project checks the library and command together. The other archive ends in `-test-upgrade` and only exercises an update. Keep the original archives and their matching manifests in `previous`, `second` and `third` for previews 1, 2 and 3.

```sh
npm --ignore-scripts run verify -- "ORIGINAL_INTEGRITY" "UPGRADE_INTEGRITY" ./previous ./second ./third
npm exec --offline -- theseus --help
npm exec --offline -- theseus
```

The verifier checks the archives before installing. The first install fetches the public packages pinned in the lockfile. For comparisons, the verifier also caches earlier dependencies in a disposable project before installing each build offline. If you’ve cached all the versions, add `--offline` before `run`. Linux and macOS also need Python 3 for the keyboard tests. Each install replaces the test project's `node_modules`. Verification finishes with the original build from this folder installed. If you have only the first one or two previews, leave off the later folders. Omit all three folders to skip comparisons with earlier builds.

Open the folder printed at the end of verification for command output, keyboard captures and `comparison.json`. The recorded usage comes from local fixtures, including a summary and a restart. Check the version and integrity against the builder. The orders example should give May 12 for the ship date, one hold for each approval and zero for a refusal or a revoked grant. The first preview check resumes three interrupted notebooks. Expect six writes in six attempts. The second and third preview checks each start with an outstanding approval and a lost reply. Each should show one write and zero repeats after the upgrade and rollback. The third preview can also resume a copy of a pending native checkpoint from preview 4 with its verified receipt intact.

The [engine comparison](test/engine-parity.mjs) runs the same scripted conversation in previews 2, 3 and 4. Preview 3 continues a copy of preview 2’s compacted conversation. Preview 4 continues copies from both earlier builds. Check the requests, approval decisions and final answer against the service record. Each run should add Iris once and leave Moss alone. Elapsed time includes the fixture checks. The scripts don’t measure a provider’s cache, latency or answer quality on live requests.

Use the default **Try Theseus without a model** to see an interrupted notebook reply, then [resume it](#recover-an-interrupted-notebook-reply). To try your own model, choose **Connect a model** and follow the [connection guide](docs/models.md). To try your app's workflow before connecting anything, choose **Open an existing project**, enter `./orders.mjs` and ask “When does order 218 ship?” [Run the same question from a script](#run-a-request-from-a-script), then [import the same host](#use-the-same-host-from-a-terminal-or-an-app).

### Compatibility

The preview targets Node.js 24.20.0 with npm 11.19.0 on Linux, macOS and Windows. The Linux and macOS comparisons use a pseudoterminal. Windows checks the installed command shims and simulates interactive console input. The local and hosted model checks use loopback servers with scripted replies. Use ES modules and run protocol 1. The consumer checks the declarations with TypeScript 6.0.3 and Node types 24.19.5. Previews 3 and 4 use the native Theseus engine on Node.js without the earlier engine packages. The [third-party notices](THIRD-PARTY-NOTICES.md) cover the adapted summary prompt and remaining dependencies. The MCP client and test server use 2.6.0 and negotiate 2025-11-25 over stdio. See `preview.json` for the exact dependency versions and the lockfile for the full tree. Other combinations and live services haven't been qualified by these examples.

### Embed or remove the package

In a private test application, keep the verified archive alongside the application manifests. Install the verified build with `npm install --ignore-scripts --save-exact ./acuo-theseus-0.1.0-preview.4.tgz`. Import by package name. Keep the caller's existing model and permission checks and supply them through the adapters below. Omit `engine` for the default loop or choose an engine when starting a run. The host checks permission again where the resource is used. It owns credentials, the journal and the independent record of what happened.

Start with `npm exec --offline -- theseus doctor` to [check the setup](#check-setup). For an unconfirmed operation, use the dispatch trace's call position and outcome. Keep arguments, receipts, credentials and checkpoints out of logs. A missing reply alone can't establish whether an effect happened.

To remove Theseus, finish or reconcile pending operations through the original engine, switch the caller back to its previous adapter and run `npm uninstall @acuo/theseus`. Keep the host's receipts and saved state. A file dependency works for this private test. Dependabot needs a version source available to the consuming application.

### Upgrade an existing host

Stop the workers. Save the host code, `package.json`, `package-lock.json` and matching archive together. Back up the sessions, run store, journals and host receipts at the same point. Try the upgrade on a copy.

Preview 3 is the last build that exports `@acuo/theseus/dsh`. Before installing preview 4, replace that import and rename `createDshEngine` to `createEngine` and `DshOptions` to `EngineOptions`. In TypeScript, use this line.

```ts
import { createEngine, type EngineOptions } from "@acuo/theseus/engine";
```

In JavaScript, import just `createEngine`. You can make this change while still on preview 3. The [engine example](examples/engine.mjs) uses the same token budgets as before. The CLI and connected model host use the native TypeScript engine. Calling `createHarness` without an engine still selects the direct loop.

Keep the new archive in a separate folder, especially if two builds share a filename. In the copy of your app, run `npm install --ignore-scripts --save-exact` with the path to the new archive. Check the integrity for `node_modules/@acuo/theseus` in the updated lockfile against the builder's SHA-512 value. Run `npm ci --ignore-scripts` to check the new pin.

Resume with the original store and result verifier. Preview 4 reads version 1 checkpoints from all three earlier previews, including summaries, and checks them against the run, pending calls and accepted results. Resuming an outstanding approval leaves the checkpoint untouched. The next tool request saves the Theseus checkpoint with the same session identity. An unanswered approval still needs a decision. A lost reply needs the original receipt or reconciliation with the host.

### Roll back a host

Stop the workers and keep a copy of the latest state. Previews 1 and 2 can't read native engine checkpoints. Preview 3 can resume the pending append in the [upgrade exercise](test/engine-upgrade.mjs). Finish or reconcile work that advanced after the backup with the newer build. Never replay an earlier copy against a service that may already have made the change.

Restore the earlier host code, both manifests and their archive, then run `npm ci --ignore-scripts`. Reopen an untouched backup with its matching journals and receipts. Check each outstanding operation against the service before continuing. The first preview can reopen its original notebook records but has no CLI.

If you switch between CLI builds, keep both [model settings files](docs/models.md#switch-between-versions) in `~/.theseus`. An earlier CLI without the provider picker uses your last compatible selection. Check it with `/model` before sending a message. Connections that need the newer CLI are available again when you upgrade.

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

### Correct an assignment or start another

Use `createAssignment` when a user can change a request while a worker is busy. Give each assignment its own ID. Start each attempt with a fresh run ID across the store and journal. The host decides whether a follow-up replaces the current request or starts separate work.

```js
import { createAssignment } from "@acuo/theseus/assignments";

const options = { store, model, verifyResult, applies, recovery };
const guide = createAssignment({ ...options, assignmentId: "guide" });
const extra = createAssignment({ ...options, assignmentId: "second-guide" });
const start = {
  version: 1, runId: "beginners", kind: "start",
  input: "Write a 200-word hiking guide for beginners.",
  instructions: "Use verified trail facts.", tools,
};
const original = guide.run(start);
await original.next();
const { runId, revision } = (await store.load("guide")).current;
```

| User intent | Operation |
| --- | --- |
| Change the audience and keep the topic and length | Iterate `guide.run({ version: 1, runId, revision, kind: "correct", nextRunId: "experienced", input: "Write it for experienced hikers instead." })`. |
| Keep both guides | Iterate `extra.run({ ...start, runId: "another", input: "Also write a 200-word hiking guide for experienced hikers." })`. |
| Retrieve the corrected answer after a lost reply | Call `await guide.retryDelivery("experienced")`. It reads the saved answer without running the model or tools. |

The assignment store loads by assignment ID. Its `commit(state, previousRevision)` must atomically compare the **assignment** revision and save the entire record, including `current` and `previous`. Zero means create. Each attempt remains a protocol 1 run with its own revision for run commands. A correction saves the previous attempt and the new input together before generation. It keeps the request and appends the correction with precedence over earlier wording. The new attempt starts with a fresh engine session.

Check `await guide.isCurrent(event)` before showing progress, asking permission or delivering a result. An older worker can return `superseded`. Discard that answer and retain its receipts. A delivery retry returns `saved` with the original answer and position, `superseded` for an older attempt or `undefined` while there's no answer. The host owns actual delivery. Use the assignment ID, run ID and answer revision to recognize a repeated delivery.

Return true from `applies({ runId, call }, correctedInput)` for operations whose evidence still matters. Theseus checks selected evidence with `verifyResult` and supplies it as `turn.evidence` with the original run and call. The Theseus engine includes it in the conversation request. Keep `turn.results` for the current attempt. A verified trail fact can survive while an expired forecast drops out, even if the worker saved both in the journal just before the correction. An unverified effect stays unresolved.

If a route file supplied the train name for a booking count, keep both reads in scope when correcting the assignment. Theseus checks the route before offering the count to a later attempt, even if the count was saved only in the journal or the two reads happened in different attempts. A changed, missing or inaccessible route leaves the count unavailable. Read the current route and count again. An independent notice requested alongside the route and a verified receipt for a completed action can still be used.

Even a failed or denied lookup can carry the train name in its arguments. Theseus checks the file inputs before replaying any later tool call. If the route is no longer available, the model can still see a verified receipt or a user confirmation without the old arguments. The journal keeps the original request for recovery.

For effects, supply `recovery` from the start with the handlers, journal, read and optional lookup described under [recovery](#recover-interrupted-work). Use `guide.dispatcher` to run current calls. Correcting or cancelling the assignment aborts local selection, answer checks, authorization and execution on that instance. Check the signal after waits and immediately before writing. For a separate worker or process, the host must propagate cancellation, revoke the old grant and check the current assignment and permission at the resource before acting. A changed operation needs its own grant. Keep a receipt for any effect that already happened, even if its reply arrives late.

Storage can publish a correction, cancellation or suspension before acknowledging it. While an asynchronous save for any of these commands is pending, Theseus revokes the prior local tool grant. If saving fails, reload the assignment. When the original request is still current, keep its checkpoint and use the dispatcher to recover pending work. Untouched calls can get fresh grants. An interrupted invocation may already have changed the resource. Check for a receipt or confirm its outcome before asking for another write.

If Iris is verified and Moss hasn't returned, the replacement suspends and emits `unresolved` with Iris in `evidence` and Moss alone in `request`. A reply that fails verification leaves the attempt unresolved, even if the reply claims the write failed. A plain `resume` checks for a newly saved receipt without repeating an inconclusive service lookup.

Save the full assignment record, including `unresolved` and `deferred` when present. If Iris's receipt expires while Moss is outstanding, Iris becomes the current request and Moss stays in `deferred`. Retrying Iris won't repeat the service lookup for Moss, even if the host restarts during resume. For a user-requested check, take the latest suspended position and the current outstanding request.

```js
function retryReceipt(assignment, { version, runId, revision, request }) {
  return assignment.run({ version, runId, revision, kind: "retryReceipt", request });
}
```

Iterate `retryReceipt(assignment, event)` as usual. The dispatcher checks the requested receipt first, even if an earlier receipt has since expired. It counts one retry in the original journal and saves the check with the requesting run, revision and call so a lost acknowledgement won't count it twice. If proof is missing or has expired, it checks `read` and can make another authorized `lookup` for that operation alone. Before reporting a missing receipt, it checks for proof the other worker just saved. A verified replacement receipt stays in the journal, even for a result the previous run already accepted. The original run and its checkpoint remain unchanged.

If two workers return proof of the same operation, Theseus keeps the first saved receipt that still verifies. A verified receipt can replace expired proof, a failed or denied reply, or an uncertain outcome. The journal retains the first failure alongside any later proof. Theseus never repeats the service lookup or write to resolve a save conflict. A user confirmation remains a user-supplied value and cannot establish a line number.

The host can pause at `resumed` or `progress`. Theseus rechecks the selected facts and receipts when the host continues, before saving proposed calls or an answer and when checking delivery. If a fact expires, Theseus drops it and keeps the remaining evidence. If a receipt expires, Theseus uses refreshed proof when available or asks for the missing receipt. If `isCurrent` returns false for an earlier request for proof, reload the assignment. A late receipt may already have resolved it. A plain resume can use that receipt without another service lookup or user retry.

A late receipt can also change an answer or action that was already saved. For example, a failed reply might prompt a second append. If the first worker then supplies the receipt, the earlier proposal is stale. Check `isCurrent` again before showing or granting it. The assignment dispatcher rechecks before invoking the tool. Workers sharing the same journal object receive a cancellation signal before the new receipt goes to storage. That protection also applies to a worker starting while the save is pending. A worker in another process still needs the host's check at the resource.

If the current proposal is stale, `retryDelivery` has no answer to return. Reload the current assignment and send `resume` with its latest position, even if the store still shows the old answer or pending calls. Theseus keeps the input and run ID, checks for work already attempted and resumes with the current evidence. A partly completed batch keeps verified results. A missing receipt still needs reconciliation. A new operation requires a fresh grant.

Keep the optional `proposal`, `restored` and `replaced` fields when saving or copying the record. They preserve the earlier evidence and checkpoint, the number of results kept after an interrupted batch, and any unused calls that a fresh decision can replace. Existing records still load.

For an interrupted batch, `current.results` keeps each completed call in order, including a read that later expired. This keeps the next call aligned with its journal entry. The model and answer checks receive only results that still verify, including reads accepted in earlier batches of the corrected request. Theseus records that subset in `proposal.retained` and checks it again before dispatch or delivery. A later correction can still recover a write made after the expired read.

If an interrupted worker releases a reservation before ever invoking the tool, a retry can continue the correction. Any new write needs fresh authorization.

Plain `createHarness` runs still use protocol 1. Check [engine compatibility](#upgrade-an-existing-host) before switching builds. For rollback, stop workers, retain the assignment records, journals and host receipts, and restore the previous package and lockfile. Use the earlier build for plain runs. Keep the assignment-aware build available to reconcile or finish outstanding assignments with their saved engine. Never restart a superseded attempt as new work.

### Keep a working checklist

Pass `checklist` to `createAssignment`, `assignmentFactory` or `session.worker` when the host knows which operations a request needs. Give each step a stable ID and name its prerequisites by ID. Put the instructions the model needs in the description. Keep private arguments and receipts out of it.

```js
const add = (text) => ({ name: "append", arguments: { text } });
const first = { id: "first", description: "Add Iris", operation: add("Iris") };
const checklist = {
  steps(input, previous) {
    if (input === "Use Fern for the second line.") {
      return [previous[0], {
        id: "second", description: "Add Fern", dependsOn: ["first"],
        operation: add("Fern"),
      }];
    }
    if (previous.length) return;
    return [first, {
      id: "second", description: "Add Moss", dependsOn: ["first"],
      operation: add("Moss"),
    }];
  },
};
const notebook = createAssignment({ ...options, assignmentId: "notebook", checklist });
```

The host gets the new input and a copy of the current steps on `start` and `correct`. Return the full revised list, `[]` to clear it or `undefined` to leave it alone. Keep IDs for unchanged work. Remove obsolete steps and update any dependencies that pointed to them. Theseus checks the graph before saving the edit with the request. It drops superseded operations and waits for dependencies before handing off calls from the model.

A step needs a verified receipt for the same tool name and arguments. For a read, set `expected: "value"` to require a verified observation instead. Keep returning true from `applies` for earlier results the plan still needs. Each turn rebuilds progress from the original results and recovery journal. A changed operation needs its own proof. A denied write stays open. A summary can't complete a step or authorize an action.

To request two identical writes, give them separate step IDs. Each call belongs to one step and each write needs its own receipt. Use `dependsOn` to require the first receipt before the second call. Independent copies can run in one batch. Moving or removing a step won't transfer its receipt to another copy.

If Iris was added before Fern and a correction requires Fern first, the Iris receipt still proves that write. The step stays waiting with `outOfOrder: true` because the order wasn't met. Theseus reports the conflict and won't repeat the write. The same prerequisite checks apply to background submissions and pending calls when the host checks approval or resumes.

For a background submission, put the original task in the step's operation. A correction to the reply's wording keeps that task, its prerequisites and any receipt. To submit a different task, update the operation. A separate planned submission gets a separate step ID.

With `selectTools`, a read must still pass `current` before it can confirm a step or support a dependent action. An expired read can be replaced while other readings in the batch stay available. Keep the same selection policy on restart so the host can recheck each grant.

If the plan asks for a page before adding Iris, renewing access to that page keeps the original order. A later write can proceed once the read verifies again. Asking to read the page after adding Iris gets a fresh observation. A failed refresh leaves dependent work waiting and preserves the Iris receipt.

A matching value from `selectTools.previous` can confirm a read when the model sees it. Keep the original observation available to the selector on restart. Theseus checks the tool, arguments, independent record, `applies` and current grant again before using it for a pending action or saved reply. Replacing or withdrawing the observation invalidates a request based on the old value.

Give a before and after check separate IDs, even when they read the same page. An earlier observation can satisfy the first check. The second needs a read after the write. If a correction moves the original check after the write, Theseus asks for fresh evidence even when the page still says the same thing.

If a file changes or a worker loses access to an earlier answer, the next request drops the affected observations. Steps that relied on those observations wait for fresh evidence. An existing receipt can still confirm a write without showing the arguments that came from the withdrawn source. Stop leaves the receipts in place and prevents the remaining steps from running.

The model adapter receives `turn.checklist` with the current steps and their status. With the Theseus engine, use `modelMessages(turn, context)` once. The default `placement: "temporary"` adds the plan and confirmations after the rest of the request. With `"recorded"`, the definition precedes the first call and each confirmation follows its verified batch. The two placements use the same text. Neither inserts a checklist into the transcript, engine checkpoint or summary requests.

If work remains, Theseus reports confirmed and open steps. To keep a partial answer in the host's own words, implement `checklist.claims(text)`. Return the IDs the answer claims to have completed, an empty array for a known answer with no completion claims or `undefined` for an answer you can't interpret. An unsupported claim falls back to the verified list.

On restart, restore the whole assignment, including `checklist`, with the same engine, journal and verifier. The session queue saves it with the run automatically. Resume pending calls through the assignment dispatcher so a lost reply can reuse the service receipt. Existing assignments without a checklist still work. Keep a copy of the assignment and receipts together before rollback. Finish interrupted checklist work with the build that saved it.

### Check an answer before saving it

Pass an `answers` policy to `createHarness` when the host can identify the requested facts and interpret the draft. The policy works with the default loop and `createEngine`. Without one, the harness returns the original candidate. It never treats a grant, a progress message or a model claim as proof of a change.

Suppose a checklist already gives the departure time. A host can bind that document to the question and recognize the forms of answer it supports.

```js
const answers = {
  subjects() {
    return [{
      kind: "fact",
      label: "The train departure",
      sources: [{ document: "Trip checklist", value: checklist.departure }],
    }];
  },
  claims(text) {
    const match = /^(?:It leaves at )?(\d{2}:\d{2})\.?$/.exec(text);
    if (match) return [{ kind: "value", label: "The train departure", value: match[1] }];
  },
};
```

Use trusted document values or point to a verified read with `{ callId, path: ["departure"] }`. Omit the path for a scalar result. Supply all equally authoritative sources. A disagreement produces a conflict and a missing fact stays unknown. A request to change something needs its own subject, such as `{ kind: "action", label: "hold the order", callId }`. Bind that ID to the exact requested operation. Only its verified effect can establish completion. A denial, a known failure and an unconfirmed change are different outcomes. A lost reply stays with recovery until the batch is complete.

The caller owns the interpretation of the request and the draft. Return every requested subject and every claim, including extra assertions of success. Return `undefined` from `claims` for text you cannot fully interpret. An empty subject list leaves this answer unchecked. If the claims match, the original wording survives. Otherwise the optional `correct({ turn, draft, evidence }, signal)` can propose revised text using the same facts. Theseus checks that text again. If correction fails or is absent, it saves an answer built from the supported facts and any remaining uncertainty. The [installed cases](test/answers.mjs) show both paths.

A correction can keep a fact from an earlier attempt when the host confirms the read still applies and verifies its result. When attempts reuse a call ID, include the original `runId` with `callId` in the fact source. An ambiguous ID alone can't prove a value. An earlier action can't certify delivery of a new version.

### Check a deliverable

A receipt for creating a file can prove the write. To verify what was submitted, include a `deliverable` in `answers.subjects(turn)`. Derive the target from the active request. For example, an invoice export might require the following facts.

```js
const report = {
  kind: "deliverable",
  label: "submit the invoice CSV",
  destination: "finance/invoices.csv",
  version: "2",
  required: { columns: ["invoice", "total"], rows: 2, total: 95 }
};
```

Implement `answers.inspectDelivery(target, turn, signal)` on the trusted host. Read the actual submitted version and its authorization record independently. Return the observed `destination`, `version`, `kind` (`draft` or `delivered`), `authorized` and `contents`. Compute the contents from the submitted data. Copying the expected fields from the request would accept an incorrect file. For a confirmed refusal or failure, return the matching destination and version with `kind` set to `denied` or `failed`. Return `undefined` if you can't check. This callback can run repeatedly. Never write, send or repair an artifact in it.

Theseus compares every required field, including nested values. Only a matching authorized delivery supports a `completed` claim. An exact draft supports `draft`. Wrong contents fail the check. A different version or destination, missing evidence or an unavailable check leaves the outcome unconfirmed. Use a separate label for each requested deliverable and identify every claim in `answers.claims`. A correction receives the checked claims, and Theseus checks again before accepting the revised answer.

Keep `deliveries` in the saved run and `reviewDelivery` on the assignment. They preserve the requested checks and allow a fresh result after an interruption. Keep sensitive material out of the requested fields. Use a version or content digest when that is sufficient. Reopen an assignment with the same answer policy. If you add a required delivery check to an older answer, a receipt arrives late or the file changes, `isCurrent` rejects the stale answer and `retryDelivery` returns no answer. Resume the assignment at its current revision to review the evidence again without submitting the artifact again. The [installed comparison](test/deliverables.mjs) checks a real CSV, a stale attachment, a draft, an empty patch and an interrupted submission.

### Tools and ownership

Supply the tools the model may request, each with a name, description and argument schema. A call has a unique `id`, a `name` and an `arguments` object. If you handle calls manually, validate each argument object against its schema and check current permission at execution time, including after a restart. Only the caller can authorize an operation. It retains the receipts for any effects.

For each result send the original `runId`, the exact `call` and one `outcome`. Use `{ kind: "value", value: 12 }` for a calculation, `{ kind: "effect", receipt: { line: 1 } }` for a recorded change, or `denied` or `failed` with a reason. Implement `verifyResult` on the trusted side using independent evidence. Verification can run more than once and must never perform the operation.

If a result is missing, keep any available receipts with the caller. Check what happened before returning the batch. Resuming pending calls does not authorize another attempt. Cancellation cannot undo a completed operation.

### Use the same host from a terminal or an app

Run `mise exec -- node examples/orders.mjs` after building. It prints `Order 218 ships on May 12.` The [complete example](examples/orders.mjs) includes the model, handlers, store, recovery journal and independent order records. The example runs in memory when you call it directly. With a CLI session, it keeps each conversation’s order records and receipts in a private SQLite file under `~/.theseus/orders`. This lets you leave a decision open with Esc and continue it after a restart.

Give each tool a public description. If it's blank, Theseus looks for a title or description on the argument schema. The prompt uses the same tool definitions the harness received at the start of the request. It uses the titles or field names of declared scalar arguments to identify the target. Mark sensitive fields with `writeOnly: true` and keep credentials out of descriptions and public values. Theseus checks local references and matching schema branches before showing or saving those fields. A confirmed change keeps its public description and target together so the conversation picker can distinguish different actions on the same order.

Save this as `app.mjs` next to `orders.mjs` in the verified preview folder. It imports the host and supplies its own approval prompt. No CLI process is involved.

```js
import { createInterface } from "node:readline/promises";
import { createHost } from "./orders.mjs";
import { runHost } from "@acuo/theseus/host";

async function approve({ call }, signal) {
  if (call.name !== "hold") return false;
  const form = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const choice = await form.question(`Hold order ${call.arguments.order}? [yes/no] `, { signal });
    return choice.trim() === "yes";
  } finally {
    form.close();
  }
}

const host = createHost({ approve });
const result = await runHost(host, {
  kind: "start", runId: "order", input: process.argv[2]
});
if (result.kind === "candidate") console.log(result.text);
```

```sh
node app.mjs "When does order 218 ship?"
node app.mjs "Put order 218 on hold"
```

The first command prints `Order 218 ships on May 12.` The second asks you to approve the hold. Enter `yes` to allow it. Each invocation uses a fresh in-memory example. For an app that needs to recover work, use a durable store, journal and service receipts with a unique ID for each request. The host checks its own permission before acting and verifies each reply against the order records. Changing the callback can't grant access the host denied. The host records a denial if access is revoked while the journal saves the attempt. Revoking access after the change leaves its receipt intact.

A terminal can load the same factory from a path the developer selected. Replace the direct import and factory call with the following.

```js
import { loadHost } from "@acuo/theseus/host";
const host = await loadHost("./orders.mjs", { approve });
```

Only select code you trust. The module and its imports run with the Node process's access to files, environment and connections. The loader resolves the path from the working directory or the supplied `cwd`. Importing Theseus alone doesn't look for or execute a host. A failed load stops there.

Export `createHost({ approve })` and return `{ harness, dispatcher, close }`, directly or through a promise. Both adapters share the host's store and result checks. A session owner can also pass `sessionId` and `history` to the factory. Hosts can expose their `store`, `journal` and `engine` for recovery. Keep credentials and live grants with the host.

* Call `approve(request, signal)` when the host needs a decision. Return `true` to agree, `false` to decline or `undefined` if nobody has decided. Return the host's revocable grant from `authorize` only when permission is still valid.
* Pass optional `instructions` with the start request. Use `runHost(host, request, { onEvent, signal })` for progress and Stop. The observer sees copies of the [run events](#commands-and-events). Supply `onDispatch(report)` to inspect a copy of the dispatcher report before the next state change. The recovery dispatcher checks each saved reply before returning it, so you can retain the verified portion even if saving the next state or closing the host fails. Use accepted results to check the answer. Keep raw events and receipts out of the transcript.
* A `pending` result includes the original event and the dispatch report. Check `report.status` and retain the host's records. When the old worker has stopped, use `{ kind: "suspend", runId, revision }` and then `{ kind: "resume", runId, revision }` with the new revision and the same durable records. Follow [recovery](#recover-interrupted-work) for missing replies. A cancelled run stays cancelled.
* If Stop and the answer arrive together, the first successful store commit decides the outcome. The driver waits for outstanding cancellation work before calling the optional `close()` on success, interruption or failure. Use it to disconnect handlers and release connections. Create a fresh host around the same storage for the next request. If the factory itself fails, it owns cleanup of anything it opened.

To support corrections, return `assignment: assignmentFactory({ model, verifyResult, recovery, applies })` alongside the harness and dispatcher. Import `assignmentFactory` from `@acuo/theseus/host`. Use the same engine, result verifier, journal and handlers as the host. Supply `store` if the host keeps a separate copy of each run. The session owns the assignment and queue. `applies(request, input)` decides which earlier results still matter. An applicable, verified change keeps its original receipt even if the model requests the same operation again. The terminal can also queue requests for hosts that only expose a harness and dispatcher.

### Keep optional work separate

Keep permission, evidence checks, summaries needed to fit the next model request and confirmation of delivery in the request. The driver waits for `onEvent` and `close`. Use `close` to release the host's resources. A title or presentation summary can use the optional `maintenance` list instead. The terminal, script and app can all use the same list.

```js
host.maintenance = [{
  after: "answer",
  owner: "reply",
  purpose: "summary",
  authorize: (request, signal) => accessFor(request.runId, signal),
  async run(request, { signal, reportUsage }) {
    const result = await summarizeForDisplay(request.text, signal);
    reportUsage(result.usage);
    signal.throwIfAborted();
    await saveForDisplay(request.runId, result.text, signal);
  }
}];
```

Supply your own access check, summary and save functions. Return a live `AbortSignal` from `authorize` to allow the operation. Return `false` or `undefined` to skip it. Revoke the grant when access changes. Each operation gets a copy of the request with `after: "start"` or the delivered candidate with `after: "answer"`. Its return value can’t replace the answer or send progress. Use `purpose: "title"`, `"summary"` or `"maintenance"` to identify its charges.

Work scheduled after an answer waits for the host to close successfully and for the client to deliver the answer. On resume, Theseus checks the original input and counts verified effects from every accepted batch. If two changes were required, one receipt still leaves the request unconfirmed. If you wrap the harness, return its `store` with the host so the driver can check the earlier results.

Stop cancels work owned by the reply. In the terminal, Ctrl+C at an empty prompt also stops work still running for the last reply. A correction cancels the old reply's work before the replacement starts. For work requested separately, use `owner: "independent"` and supply its own `signal`. A correction won’t start that work twice. A separately queued request keeps its own place in the conversation.

Optional work can outlive `close()` and the conversation. Give it its own resources. The script writes the result as soon as it’s ready. Open connections or timers can keep the process alive afterward. If work needs to survive the process itself, keep it with a durable host. Theseus keeps the saved answer and [recorded usage](docs/inspection.md) when you reopen the conversation. It won’t replay unfinished maintenance on its own.

Pass `onMaintenance(report)` to `runHost` to receive one report when each operation finishes. The driver doesn’t wait for this callback. A failed title, summary or reporting callback leaves the delivered answer intact.

Keep the report for each operation. Its outcome and elapsed time stay fixed. Each read of `report.usage` gives you the charges reported so far. If a price arrives later, read `report.usage` again and replace the earlier totals for that operation. For example, a summary can show three tokens at completion and the same three tokens with a cost of 0.28 later. The callback runs once even if the provider sends that price twice.

### Dispatch a tool

Import `createDispatcher` from `@acuo/theseus/tools`. Give it the same store as the harness and a function that returns the currently available handlers. Pass `dispatcher.discover()` to the start command as `tools`. The model sees only the name, description and JSON Schema. Use schemas from a trusted source. The default is draft 7. Use `$schema` to select 2019-09 or 2020-12.

```js
import { createDispatcher } from "@acuo/theseus/tools";

const dispatcher = createDispatcher({ store, handlers: () => [calculator] });
const stop = new AbortController();

for await (const event of harness.run({ ...start, tools: dispatcher.discover() })) {
  if (event.kind !== "calls") continue;
  const { status, results } = await dispatcher.dispatch(event, stop.signal);
  if (status !== "complete") break;
  const { version, runId, revision } = event;
  for await (const reply of harness.run({ version, runId, revision, kind: "results", results })) {
    if (reply.kind === "candidate") console.log(reply.text);
  }
}
```

See the [calculator handler](examples/dispatch.mjs) for a complete run. Each handler supplies a `tool` description and two functions.

* `authorize({ runId, call }, signal)` returns `false` to deny a request, `undefined` to wait for a decision or an `AbortSignal` controlled by the caller to allow it. Abort the grant to revoke access. Keep the handler object stable while it's available. Removing or replacing it during authorization prevents execution.
* `execute({ runId, call }, { signal, progress })` receives the same frozen request. Check the signal before acting, including after a wait. Return a single matching result. Call `progress()` to report activity. An optional `trace` callback on the dispatcher receives only a zero-based call index and an event kind.

Both `createDispatcher` and `createRecoverableDispatcher` accept an optional `onDenied(request)` callback. Use it to record a denial against the exact frozen request when the dispatcher blocks a call before execution. The dispatcher waits for the record and ignores the callback's return value. A missing decision stays pending. Once `execute` starts, the host owns the evidence, including a denial from the service or a reply that never arrives.

A local calculator can add the numbers directly. To delegate, have `execute` send the request to the application. The application checks its own current permissions, records any change and returns the result. Keep grants, credentials and original receipts there. Return only information the model may see. Use `verifyResult` to check the contents of each receipt, even when its call ID matches.

The dispatcher checks the full ordered batch against the saved run and schemas before the first authorization. It rechecks the run, handler and grant before each operation. A `complete` report has one matched result per call. That includes explicit `denied` and `failed` outcomes. Submit only a complete batch.

| Other status | What to do |
| --- | --- |
| `needs_approval` | Leave the call pending. Preserve earlier results and get the missing decision before continuing. |
| `invalid` | Check the event, schema and arguments. The batch did not run. |
| `stale` | Reload the run and check existing receipts. This also covers repeated dispatch of a pending batch on the same dispatcher. |
| `cancelled` | Keep returned evidence. Check which operations finished before Stop. |
| `missing`, `unexpected` or `error` | A handler returned no result, sent a mismatched response or an adapter threw. Check with the resource owner before continuing. |

For Stop, abort the signal passed to `dispatch` and cancel the run. Handlers must cooperate with cancellation. The dispatcher waits for an in-flight reply and retains matched results, including late receipts. It stops before the next operation. Coordinate dispatch through one owner. An in-memory dispatcher can't detect previous attempts in another process. If you suspend during authorization, wait for the dispatcher to settle. Pass the new `resumed` event for fresh authorization only after checking the pending calls haven't run.

### Choose which tools to run

Wrap the harness adapters in `selectTools` to resolve repeated reads before the default loop or the Theseus engine saves calls. Keep passing `dispatcher.discover()` as the start command's tools. The host chooses a policy for the current request. Return `undefined` for ordinary dispatch.

```js
import { createHarness } from "@acuo/theseus";
import { selectTools } from "@acuo/theseus/selection";

const harness = createHarness(selectTools(adapters, request => {
  const task = tasks.get(request.runId);
  if (!task) return;
  if (task.backgroundResearch) {
    return { kind: "background", tool: research.tool, argument: "task" };
  }
  if (!task.checkState) return;
  return {
    kind: "reads",
    reads: [reader.tool],
    discovery: [directory.tool],
    resolved: task.targetsKnown,
    previous: task.observations,
    refresh: task.refresh,
    current: (result, signal) => task.checkAccessAndFreshness(result, signal),
    answer: (results, signal) => task.describe(results, signal),
  };
}));
```

Use the complete tool definitions from the host. Include a tool in `reads` only when matching proposals for this question describe one observation. Leave it out when the user asks for separate samples. Mark `resolved` when the available context identifies the targets. Theseus then skips the listed discovery tools even if the model asks for discovery in a separate step. Leave discovery available when membership is unknown. Ask for clarification if more than one target fits. The model still chooses the arguments. Theseus validates the full proposal, keeps the first equivalent read and preserves separate operations in order.

For a follow-up, supply earlier verified `{ tool, result }` pairs in `previous`, oldest first. Keep them scoped to this conversation. A refresh ignores earlier runs. Matching checks the tool definition and all arguments, including the target and requested facts. Object key order and call IDs can differ. Only a matching value can be reused. A later failure or denial takes precedence over an earlier value.

Have `current` check the independent record, current definition, permission and freshness for this request. The check covers every selected value, including the latest batch. One reading can expire while the next is in flight. Return `false` to request a fresh read or a live `AbortSignal` to allow use of the value. Abort the signal if access or freshness changes. The harness checks access again after any answer correction, immediately before handing a candidate to the store. If the grant expires, only the affected reads go back for fresh authorization.

The model can request several observations together or one at a time. Its temporary input includes each current observation with its original run and call IDs. The Theseus engine also shows the corresponding calls and values in `context.messages`. If two runs used the same call ID, the earlier pair gets a unique ID in that message list only. The harness saves only actual handoffs and their accepted results.

Discovery can appear before, after or between the readings it helps identify. The model sees the discovery result and the current readings. Theseus keeps the selected calls in proposal order. Other operations can change what a read would return, so an explicit request for the same reading after one of those operations gets a fresh authorization. Refreshing a reading never repeats a write. If the user asked for a write too, report its outcome from the verified results for this run.

The engine saves the ordered group at each handoff and checks it against the saved request and calls when resuming. Use the same selector after a restart. A repeated request for a current observation gives the model another chance to ask for anything missing without executing the repeat. When the model answers or keeps repeating the same request with unchanged evidence, `answer` receives the whole group in request order, including failed or denied reads. Handle those outcomes explicitly.

If a fresh attempt leaves the same facts unverified with no change in the available evidence, Theseus reports that it couldn't verify the current information. It keeps the accepted batch intact and withholds unverified values from the model and answer correction.

When using [answer checks](#check-an-answer-before-saving-it), include every requested subject. The answer policy sees only calls dispatched in this run in `turn.results`. A reused observation can share a call ID with a different operation in the current run. Bind a fresh result by its exact current call. For a reused fact, supply the verified host record as a trusted `{ document, value }` source while its grant holds. A denial or failure takes precedence over the earlier record.

Select `background` for an explicit background research request. Theseus puts the full input in the configured argument and requests the matching host tool once. The host schedules the work. Return an `effect` with a verifiable receipt only when the host accepts the assignment. A missing tool, refusal or failure can't confirm a handoff.

### Select evidence from a file

The standalone file reader accepts a `select` argument. To use the same reader in your own host, give it the project, a private storage directory outside the project and a stable worker name. The host decides who can use that name. Keep the store and journal private to that worker.

```js
import { createHarness } from "@acuo/theseus";
import { createFileReader } from "@acuo/theseus/selection";
import { createDispatcher } from "@acuo/theseus/tools";

function fileHost({ project, directory, worker, approve, store, model }) {
  const reader = createFileReader({
    project, directory, worker, approve,
    access: () => "ask",
  });
  const dispatcher = createDispatcher({ store, ...reader });
  const harness = createHarness({
    store, model: reader.model(model), verifyResult: reader.verifyResult,
  });
  return { harness, dispatcher, inventory: reader.inventory };
}
```

`access()` checks the general rule. `access(target)` checks the resolved path. Return `"allowed"`, `"ask"` or `"denied"`. When a decision is needed, `approve(request, signal, description)` receives the resolved target in the description. For recovery, use `createRecoverableDispatcher({ store, journal, ...reader })`. Keep the same worker name and directory after a restart.

For `read_file`, passing just `{ path }` still returns the complete `content` and its edit `version`. Add a selection to get a `source` for later verification and `coverage` with the selection kind and total line count. The version covers the original file bytes. The reader processes the file locally and returns only the requested data.

| `select` | What comes back |
| --- | --- |
| `{ kind: "range", from: 7, to: 12 }` | Exact text with the original line endings. Lines start at one. Both endpoints count. The returned range ends at the last available line. Omit `to` for one line. |
| `{ kind: "sample", size: 4 }` | Up to four evenly spaced rows with their line numbers and text. A sample can miss a decisive record. |
| `{ kind: "count", contains: "cancelled" }` | The number of lines containing the case-sensitive literal, plus the first and last matching line numbers when present. A line counts once. |
| `{ kind: "full" }` | The complete text. |

To check a match, take `value` from a verified count and submit `{ ...value.source, select: { kind: "range", from: value.first } }` as a new call. Use `value.source` alone to request all the text. A source contains just the project path and a reference bound to the file and version. Pass only that source to another worker. It needs its own permission to read the file. Each call checks the resolved file again. A missing line, changed file or denied request leaves the requested evidence unavailable. Say what remains unknown. A new read without the reference starts from the current file.

Use the count only for questions it answers. A text match can occur in a heading or a summary. Check the actual records when totals conflict. If two bookings have the same name, check their numbers or ask which booking the user means. The [installed comparison](test/evidence.mjs) shows these steps with `selectTools` and a second worker. When reusing observations, keep checking the live grant and calling `reader.verifyResult` for the current worker.

For a saved conversation, pass `verifyResult: reader.canReplay` to `session.requestHistory` on each request. Return those messages directly as `history` from the engine’s `context` callback. Theseus keeps the checks for replayed selections private. Serializing the messages alone loses those checks. Reopen the session to rebuild them after a restart.

Keep `fileBatches`, `fileInputs`, `fileDependencies` and `fileTargets` when saving a run. They record which calls were requested together, which file results the model saw, which earlier runs supplied evidence and which files a path resolved to. A read with just `{ path }` gets the same checks on current bytes and permission as a selection. If the model uses a saved route to request a booking count, Theseus checks the route again after the count, including after an approval wait or restart. Changing the route or withdrawing access makes that count unavailable for the answer. A new request can still read other files.

This also applies when `selectTools` supplies the route through `previous` after a summary replaced the original exchange. Reusing the count to find a platform still requires the original route and the booking records. A refreshed route needs a fresh count. An observation offered in `previous` only affects later calls once the model sees it.

If your host supplies observations without a conversation history, keep the original runs in the store and check access to each source in `current`. Pass the earlier observations again when resuming work that uses them. Theseus saves references to the results and checks them against the original records when the work continues.

The same check applies when the route and count come from successive tool calls in one request. On a follow-up, Theseus checks the earlier files before sharing a later call’s arguments, description or result. A host can record just the final exchange or omit the transcript and still reuse the count safely. Reads requested together can still be shared independently.

Keep the recovery journal with older conversations. Theseus can recover the original groups from that journal or the saved exchanges. When an older run has no record of which calls went together, a later read may need a fresh check of earlier files.

With the same worker, connection and current permission, a selected read keeps its requested range and source across restarts. If the file changes or access requires approval again, ask for a fresh read. The earlier question and answer stay in the conversation.

Theseus rechecks selected reads before answer correction and before saving an answer. If you change a departure time after counting bookings for that time, read the new time and repeat the count. The run keeps the old records for recovery. The old time, the count and later lookups based on that count no longer supply facts for an answer. If an automatic summary included them, Theseus rebuilds the context from the remaining exchanges.

The same rule applies when a file supplies a name, row number or sample size. For example, switching the active train from row two to row one makes the previous platform lookup unavailable even if the platform list hasn't changed. Read the new row before answering.

Request independent reads together. If the route and departure time arrive in the same batch, editing the time leaves the route available. If the model saw the time before asking for the route, it can request the route again after the edit. Theseus checks access again and saves the new read separately. A booking count for that route still depends on both the route and the bookings.

If you wrap the file verifier, forward both arguments with `verifyResult: (result, history) => reader.verifyResult(result, history)`. For recovery, `history?.followingEdits` identifies later calls to check against the private records. A proposed edit alone proves nothing. Only a recorded edit in the same run on the same target can account for a replaced selection, even when the two calls used different paths to that file. For a path-only read, `history?.followingReads` can also identify a recorded reread of the same file after a competing save. Use `reader.verifyResult(result)` without history to check a current value.

### Connect a host to the permission menus

The [orders host](examples/orders.mjs) uses the CLI's optional `manageTools` callback. Keep the same `ManagedTool` objects while they're available. Return the current list each time the callback runs. Pass the resulting policy to either dispatcher and return its `inventory` on the host.

```js
const policy = manageTools(() => tools);
const harness = createHarness({ store, model, verifyResult: policy.verifyResult });
const dispatcher = createRecoverableDispatcher({ store, journal, ...policy });
return { store, journal, harness, dispatcher, inventory: policy.inventory };
```

The CLI returns its original `approve` callback on the policy. The orders example uses it to recognize a host override such as `orders({ ...options, approve: checkOrder })`. The host can preauthorize a specific hold, deny it or forward the request to the CLI for one prompt. A denial from `holdAccess` or a saved revocation still blocks the hold.

The CLI checks visibility before each turn and each model request, including when the host supplies the model. If you wrap `harness.run`, forward both the command and its optional visibility callback. The callback returns the set of visible tool names. The saved definitions stay available for checking earlier calls and receipts. Engines that bind a checkpoint to those definitions can use `session.originalTools ?? turn.tools`.

Each entry pairs a public `title` and `handler` with the owner's checks.

* `access()` reports the current rule for the menu. `access(request)` checks the exact operation. Return `"allowed"`, `"ask"` or `"denied"`. The handler's `authorize` still has to supply a live grant. The CLI asks for a decision when required.
* `describe(request)` returns a safe action and resolved target for the approval prompt. For example, use “Put order 218 on hold?” Keep credentials and private inputs out of it. Return `undefined` when the operation can't be identified safely. A changed target or changed arguments need a new decision.
* In `execute`, use `await context.recheck()` after any wait, immediately before acting. It reloads the saved run and checks the grant and request again. Stop if it returns false. Check `context.signal` and `context.permitted()` for synchronous permission changes. Check the service's own authorization at the resource too. Preserve a receipt even if access is withdrawn after the operation.
* Provide `read`, optional `lookup` and `verifyResult` for the owner's evidence. Use `onDenied` to record a blocked call in the owner's ledger as well. A denial can't stand in for an unknown result.

Hosts that decide access directly can keep their existing handlers and `approve` callback. Without an inventory, the menus list their public tools as managed by the host.

The CLI also supplies `localCommand` to `createHost`. To use the same [command handler](#run-a-local-command) with your own rules, include its return value in the list you pass to `manageTools`. This example allows one version check. It asks for a decision on other commands.

```js
import { realpathSync } from "node:fs";

const project = realpathSync.native(process.cwd());
const node = realpathSync.native(process.execPath);
const command = localCommand({
  access(invocation) {
    if (!invocation) return "ask";
    const { executable, path, args, cwd } = invocation;
    return executable === "node" && path === node && cwd === project &&
      args.length === 1 && args[0] === "--version" ? "allowed" : "ask";
  },
});
const policy = manageTools(() => [command]);
```

For a change your service can verify, supply `lookupChange(request)` alongside `access`. Look up the original run and call in the service's own records. Return `{ runId, call, receipt }` with the matching arguments and a nonempty receipt for the completed change. If the reply is lost before the host has a receipt, recovery can check the original operation again. A lookup must never repeat the command. Without a receipt, leave the effect unconfirmed. The [installed host](test/process-host.mjs) exercises both a lost reply and Stop after a write.

For [MCP tools](#connect-and-test-an-mcp-server), call the CLI's `mcpTools({ access, verify })` once when building your host. Include the returned tools in `manageTools`. The same checks apply to `/mcp test` and model requests. Each target includes the local label, server name, operation and configured endpoint. For HTTP the endpoint names the credential variable. `access(target)` supplies the menu rule. `access(target, request)` can preauthorize an exact endpoint, operation and arguments for a script. The connection checks the current definition and access again before sending.

In `verify(reply, request, target, signal)`, check the matching operation against the resource owner's record. Return only a safe `{ kind: "value", value }` for a read or `{ kind: "effect", receipt }` for a verified change. Return `undefined` if you can't verify it. Raw responses stay with the host. See the [stamp verifier](test/mcp-cli-host.mjs) and its [installed test](test/mcp-client.mjs).

### Recover interrupted work

Use `createRecoverableDispatcher` from the first handoff if a worker might exit between a write and its reply. Keep the run, recovery journal and host receipts across restarts. The [example](examples/recovery.mjs) uses maps to show the handoff in one process. The [restart test](test/restart.mjs) replaces the process and reloads the records from disk.

```js
import { createRecoverableDispatcher } from "@acuo/theseus/tools";

const dispatcher = createRecoverableDispatcher({
  store, handlers, journal, read, lookup, verifyResult
});
const report = await dispatcher.dispatch(event, signal);
```

The journal belongs to the caller. `load(runId, offset)` returns the saved `RecoveryRecord` for that batch. The offset is the number of results already accepted by the harness. Return `undefined` only when you know there's no prior reservation. Throw if storage is unavailable. `commit(next, previousRevision)` must atomically compare the revision at that key and durably save the whole replacement before returning true. Zero means the record must be new. A conflicting update returns false. Keep the journal and receipts until the run can no longer need them. Protect them like the run itself.

Theseus records that a call may have started before handing it to a handler. If a final permission or run check throws before execution, the worker can release its own reservation while the journal is available. If the worker exits or can't save that change, the reservation remains uncertain. After the previous worker stops, suspend and resume the run. Give the new `resumed` event to the recoverable dispatcher. It checks the original calls and tools, verifies saved results and requests fresh permission for any untouched work. A reservation alone proves neither success nor failure.

* `read(request, signal)` retrieves the host's saved reply. If it returns `undefined`, an optional `lookup(request, signal)` can check the original operation with the service. The host checks current permission for each read, honors cancellation and saves any new evidence. A lookup never repeats the operation.
* Use the same `verifyResult` as the harness. Check the run, call, arguments and outcome against independent evidence. Only a `complete` report can be submitted as a results batch. A known failure stays in the results. The first failure category for each affected call stays in `failures` across retries. A permission check that throws leaves the operation untouched. A failed check of a saved reply keeps that reply available for verification.
* If `report.unresolved` is present, keep the verified prefix and ask only about that request. After the user answers, save their decision and call `await dispatcher.confirm(event, { ...report.unresolved, occurred }, signal)` with the current event and their boolean answer. Check that it returns true. This records a user decision separately. Delivery represents it as a value containing `{ confirmedBy: "user", occurred }`. Verify that value against the saved decision and attribute the answer to the user. It supplies no service receipt.
* If a worker or `read` later supplies a verified receipt, delivery can use the actual receipt. Keep the optional `result` alongside `occurred` on the confirmed journal entry. The decision and confirmation count survive even when the service result differs from the user's recollection.
* Use `dispatch` to continue. While waiting for an answer, a restart checks for a newly saved receipt without repeating the service lookup. For a user-requested retry of delivery, use `retryDelivery(event, signal)`. It can look for evidence again and never starts another operation. The report counts `userConfirmations` and `userRetries` separately and marks recovery as `assisted` after either.

Keep one owner for the run and journal. If you lose the journal or are switching from ordinary dispatch mid-run, reconcile outstanding effects with the host before continuing. Starting with an empty journal in either case can repeat a write.

### Connect an MCP tool

Local tools work without an MCP server. To add a server tool, supply a fresh transport from the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), the expected server name and the tool to select. Configure the endpoint, authentication and credentials on the host. A matching server name checks the selection. It can't authenticate the endpoint.

```js
import { connectMcpTool } from "@acuo/theseus/mcp";
import { createDispatcher } from "@acuo/theseus/tools";

async function stamp(transport, store, authorize, run, signal) {
  const connection = await connectMcpTool({
    transport,
    server: "studio",
    tool: "stamp",
    authorize,
    readResult({ structuredContent }, { call }) {
      if (structuredContent?.color !== call.arguments.color) return;
      if (typeof structuredContent?.mark !== "string") return;
      return { kind: "effect", receipt: { mark: structuredContent.mark } };
    },
  }, signal);
  if (!connection) return;
  try {
    const dispatcher = createDispatcher({ store, handlers: () => [connection.handler] });
    return await run(dispatcher, signal);
  } finally {
    await connection.close();
  }
}
```

Use the dispatch loop above for `run`. The adapter initializes the connection, checks the server and finds the tool across the listing pages. It returns `undefined` and closes the connection if the server doesn't match or the tool isn't available by a unique name. Setup errors reject the promise and close the connection. Keep those errors private.

The model requests `studio/stamp`. Theseus encodes each name separately and sends the original tool name and arguments to the selected server. The discovered input schema defaults to [JSON Schema 2020-12](https://modelcontextprotocol.io/specification/2025-11-25/basic/index#json-schema-usage). As with local handlers, use trusted schemas and require permission for every call. Use the optional `acceptDefinition` callback to compare the full live definition to the one you selected earlier. Returning false closes the connection. After a tool list change notification, the adapter checks that the selected definition still matches before calling it.

Use `readResult` to extract only the value or receipt the model may see. Return `undefined` for an unmatched reply. Independently verify the receipt in the harness's `verifyResult`. A permission denial produces `denied`. An MCP tool reporting `isError` produces `failed`. A protocol error, disconnect or invalid output interrupts dispatch without a confirmed result. Aborting the dispatch signal or revoking the grant requests cancellation. Check the server's record before retrying an interrupted operation.

The [installed test](test/mcp.mjs) uses `@modelcontextprotocol/client` and `@modelcontextprotocol/server` 2.6.0, the [2025-11-25 handshake](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) and the [studio fixture](test/mcp-server.mjs) 1.0.0 over stdio. It runs during `mise run test` without credentials. TypeScript hosts using the SDK need Node types. The test uses `@types/node` 24.19.5 with `"types": ["node"]`.

### Storage and engines

The caller owns the store. `load(runId)` returns the saved `RunState` or `undefined`. `commit(next, previousRevision)` must atomically check the previous revision and save the replacement, returning true only on success. Revision zero means the run must be new. Reads must see committed writes. Keep the input, instructions, tool descriptions, pending calls, accepted results, status and candidate together. Progress is transient. A running record left by an interrupted process can be suspended and resumed once the caller has established that the original owner stopped.

The default engine calls `model(turn, signal)`. Supply an `engine(turn, model, signal)` async iterable to change that behavior. Both adapters should honor the abort signal. A different process can invalidate the old revision, while the host manages stopping the remote process. Check that a call is still current before acting on it.

Only serializable messages and caller-managed state need to travel between processes. Keep adapters, credentials and permission checks on the side that owns them. The [test host](test/host.mjs) and [worker](test/worker.mjs) use JSON on standard input and output to compare a local conversation with a new process for each command. The same interface works with other transports.

### Save and reopen a conversation

Use `openSession()` from `@acuo/theseus/sessions` for a fresh conversation. The first saved request gives it a title unless you pass `title`. To reopen it, call `listSessions()` and match the title and last question (`lastInput`) to the user's selection. Pass the selected `id` to `openSession({ id })`. Two conversations can share a title. Use `previewSession(scope, id)` to read the saved requests, accepted replies and any stopped or unfinished work without opening a host. Keep the selection explicit when several match. In an open conversation, `session.transcript()` separates a pending `approval`, confirmed `changes` and `unconfirmed` actions. Each known action keeps its public description and target details. Use `session.history()` for the full list of accepted exchanges. Pass `session.modelHistory()` to the model to reuse any saved summary along with newer replies.

Each project folder and host has its own records under `~/.theseus/sessions`. The project defaults to the current directory. Pass the same `project`, `host` and optional storage `directory` when listing or opening. Use the resolved module path as the host name. Pick a private local directory outside the source tree. The SQLite files contain readable conversation text and can include sensitive tool results and engine checkpoints.

Pass the session's `store` to the harness and its `store` and `journal` to the recoverable dispatcher from the first call. Keep the session open while the worker is active and close it after all work settles. A second worker can open it once the first closes or exits.

```js
import { createHarness, protocolVersion } from "@acuo/theseus";
import { openSession } from "@acuo/theseus/sessions";

async function ask(input, reply, id) {
  const session = openSession({ id });
  try {
    const request = await session.start(input);
    const history = session.modelHistory();
    const harness = createHarness({
      store: session.store,
      verifyResult: () => false,
      async *model(turn, signal) {
        const messages = [...history, { role: "user", content: turn.input }];
        yield { kind: "candidate", text: await reply(messages, signal) };
      },
    });
    const command = { ...request, version: protocolVersion, instructions: "", tools: [] };
    for await (const event of harness.run(command)) {
      if (event.kind === "candidate") return { id: session.id, answer: event.text };
    }
  } finally {
    session.close();
  }
}
```

Pass the returned conversation ID on a follow-up. Each `start` creates a new run. `history()` returns the earlier answered questions and replies in order. It leaves out progress, tool records and cancelled requests. `session.lastTurn()` returns a read-only copy of the last locally observed `{ input, status }`, or `undefined` for an empty conversation. It works without opening the host. Use it to identify a saved conversation. Always check the saved run with `await session.current(host)` before acting on it. A cancelled run stays cancelled.

For unfinished work, use `await session.resume({ harness, engine })` with the original engine after the previous worker stops. This checks the checkpoint, suspends interrupted work when necessary and returns a resume request. Send it through the same harness with `version: protocolVersion`. Give the resumed pending calls to the [recoverable dispatcher](#recover-interrupted-work). When the session owns both records, the saved batch and its first journal entry commit together. The dispatcher verifies prior receipts and checks current permission before attempting untouched work. If a journal is missing or a checkpoint fails validation, restore the original records and reconcile any outstanding effects with the host.

A custom host can own the run store, the recovery journal or both. Choose each independently. Pass the same store object to the harness and dispatcher. Give the host the session ID and prior history. Set `host.store` and `host.journal` to the exact objects used by the dispatcher. With the session's store, you can pass just `{ journal }` to `start`. Pass the host to `session.start(input, host)`, `session.current(host)` and `session.resume(host)`. Include the harness and any checkpointed engine on the host. Pass each committed event to `session.observe(event)` before dispatch. If the host keeps its store private, you can still view observed turns and answered questions. Recovery requires access to the original store.

The session tracks progress for each call in the latest batch. A host-owned journal retains its receipts and confirmations. The dispatcher records its reservation before it hands a call to the handler. A worker that stops before dispatch can resume untouched work. A newer journal revision cannot erase an attempt, receipt or confirmation by marking the call ready again. Only the worker that reserved a call can record that it stopped before invoking the handler. Recovery can finish saving that release and check permission again. Restore the original journal if its evidence is missing. Stop any remote worker before resuming and keep grants out of the transcript.

Both storage adapters must check revisions and durably commit each replacement before reporting success. Throw on a failed read. Return `undefined` only when you can confirm there's no record. If the first host save failed before any event and both records are absent, `current(host)` returns `undefined` and `resume(host)` returns the original start request with the same input and run ID. If the host saved the run and only the acknowledgement was lost, recovery continues from that run.

Before rolling back, stop active workers and copy the session directory and host records together. Test reopening the copy with the same project and host. Finish or reconcile pending operations with the original engine before switching versions. Keep the originals until you've verified the restored conversation and receipts.

### Resume a delegated worker

Open a separate session for each worker. Save its session ID and assignment ID with the parent's request. Two workers can have the same title. Always reopen by ID, even when a different worker answered most recently.

When the parent asks for a tool, bind that exact pending call to the worker's first assignment. Give the worker just the instructions and tools needed for the job.

```js
import { randomUUID } from "node:crypto";
import { openSession } from "@acuo/theseus/sessions";

const session = openSession(scope);
const worker = session.worker({
  ...adapters,
  assignmentId,
  parent: { sessionId: parent.id, runId: request.runId, call: request.call },
});
const events = worker.run({
  kind: "start", version: 1, runId: randomUUID(),
  input, instructions, tools: worker.dispatcher.discover(),
});
```

Use [assignment adapters](#correct-an-assignment-or-start-another) for `model`, `applies`, `verifyResult` and `recovery`. The session supplies the assignment store and the default journal. Supply the same host journal on every open if you use your own. In the model adapter, use `turn.history` for this worker's previous exchanges, `turn.results` for this attempt and `turn.evidence` for applicable results from earlier attempts. Check current permission and the independent service record in `verifyResult`. A worker's private notes stay in its session.

For [file evidence](#select-evidence-from-a-file), open the reader with the worker's own ID. Pass the same `connection` to `session.worker` and `session.requestHistory`. Build the engine with the open session each time.

```js
import { createEngine } from "@acuo/theseus/engine";

function workerEngine(session, reader, connection, budget) {
  return createEngine({
    ...budget,
    async context({ tools }, signal) {
      const history = await session.requestHistory({
        tools, connection, verifyResult: reader.canReplay,
      }, signal);
      return { history };
    },
  });
}
```

Use the returned engine with `recovery: reader` and `verifyResult: reader.verifyResult`. The model receives the verified history in both `turn.history` and `context.history`. Include it once. Without a history callback, `turn.history` contains the worker's earlier questions and answers.

Iterate `events`. Keep the event's `sessionId` when routing it between workers. Send pending calls to `worker.dispatcher.dispatch(event)` and submit complete results through `worker.run`. Close the session once the work settles. After an interruption, stop the old worker and reopen the saved conversation.

```js
const reopened = openSession({ ...scope, id: sessionId });
const resumed = reopened.worker({ ...adapters, assignmentId });
for await (const event of resumed.resume()) {
  if (await resumed.isCurrent(event)) await handle(event);
}
```

The saved assignment keeps its original parent. A `resumed` event can carry the original pending calls. The dispatcher checks their receipts before starting untouched work. A `saved` reply needs no new model request.

If you stopped after `accepted`, resume the worker without submitting those results again. A corrected request checks the earlier results it used along with its own accepted work. If an earlier receipt no longer verifies, use `retryReceipt` on the `unresolved` event to check the original operation. A new verified receipt updates that batch without repeating later work.

The worker also checks a handoff saved in the journal before the first `results` command. When a reply was lost, a verified receipt covers the same tool and arguments even if the model proposes a new call ID. Use `applies` to decide whether that change still counts toward the request. A separate assignment can make its own change.

If a file changed, a worker corrected a reply or access ended, `retryDelivery(runId)` can return `undefined`. Resume the current assignment to check what still applies. Theseus checks the earlier replies before sending them to the model. It keeps the original records for recovery. A confirmed action keeps its receipt even when the input that supplied its arguments is no longer available. A fresh lookup can have a new call ID. Handle the calls from the latest event.

To correct the worker or stop it, read its latest position. Iterate the command on that worker.

```js
const { runId, revision } = reopened.requests.load(assignmentId).current;
const position = { sessionId, version: 1, runId, revision };
const command = stop
  ? { ...position, kind: "cancel" }
  : { ...position, kind: "correct", nextRunId: randomUUID(), input: correction };
for await (const event of resumed.run(command)) {
  if (await resumed.isCurrent(event)) await handle(event);
}
```

### Return one result to the parent

Use a current `candidate` or `saved` reply and the original worker operation `source = { runId, call }`. Run the sharing check on the worker's side. This example lets the parent verify an append by its public line number.

```js
const result = await resumed.handoff(parent, reply, source, async ({ parent, result }) => {
  if (result?.outcome.kind !== "effect") return;
  const access = await allowSharing(parent, result);
  if (!access) return;
  const { line } = result.outcome.receipt;
  return { access, outcome: { kind: "effect", receipt: { line } } };
});
```

Return a live `AbortSignal` as `access` and abort it if permission changes. Select only fields the parent may receive. To share a checked answer without a tool result, pass `undefined` for `source` and choose a `value` from the callback's `answer`. A value can't establish an effect.

The handoff checks the worker's current answer, the evidence and the parent's pending call again after authorization. It returns a tool result for that parent call or `undefined` when no result can be shared. Use the same check in the parent handler and its recovery reader. Verify the returned result against the original service record and current permission in the parent. A delivery retry should read the same receipt. Keep the original run, call and receipt in the service ledger.

For a file, pass just `result.outcome.value.source` from a selected read. The parent or another worker needs its own permission to open it. Keep the sharing grant and original worker reply with the host. Before accepting or replaying a result, check the grant, call `await resumed.isCurrent(reply)` and verify the approved fields again. The [installed file example](test/worker-evidence.mjs) covers changes during authorization and after delivery.

Keep that check in the parent's `verifyResult` when reopening the session or starting a follow-up. If the parent asks to write a name from an earlier reply, the dispatcher checks the reply again before and after approval. Inside the handler, call `await context.current()` immediately before writing. If it returns false, leave the service unchanged. Resume the assignment to get the current request.

The same permission follows a field from a receipt. If the parent used a shared name in a later lookup, asking for just that lookup still requires permission to use the name. When access ends, the parent can verify its own completed append by line number without reusing the original arguments.

The [installed worker exercise](test/workers.mjs) interleaves two workers, restarts them from a copy and checks the service's write count. To compare visible history, match each request to the previous request in the same session. Only the provider can report cache usage.

### Use the Theseus engine

A custom engine can provide `compaction(model)` to make summarization available in the terminal. Return `{ contextTokens, outputTokens, summarize(messages, signal) }`. Return the finished summary as text and honor cancellation. The Theseus engine provides this hook automatically.

Select the engine when you create the harness. Set the context window and output budget in tokens for your model. The output budget must fit inside the window.

```ts
import { createHarness } from "@acuo/theseus";
import { createEngine, type EngineOptions } from "@acuo/theseus/engine";

const options: EngineOptions = { contextTokens: 8192, outputTokens: 1024 };
const engine = createEngine(options);
const harness = createHarness({ store, model, verifyResult, engine });
```

The engine assembles the prompt, manages conversation history and requests summaries when context runs low. It calls your `model(turn, signal, context)`. The current run’s instructions, calls and replies are in `context.messages`. Use `turn.tools` for the current definitions and `context.toolChoice` for the request. On a `compaction` request, return a summary as a candidate with no calls. The engine uses the summary internally. On a `conversation` request, return calls or a candidate answer. Mark cut-off output with `truncated: true` and throw on a provider error. Neither can finish the run successfully.

### Continue a conversation

Give the engine a `context` callback to load earlier exchanges, current instructions and temporary reminders. In the model adapter, use `modelMessages(turn, context)` from `@acuo/theseus/engine` to assemble them once. It places the current instructions first, then `context.history`, then the rest of the active run. Each string in `context.temporary` goes at the end as a user message. The helper leaves out the model’s private reasoning and replaces each receipt with a confirmation. An adapter that already supplies history should use just one source.

```ts
const engine = createEngine({
  contextTokens: 8192,
  outputTokens: 1024,
  async context(turn, signal) {
    const history = await session.requestHistory({
      tools: turn.tools,
      verifyResult: canStillShare
    }, signal);
    return { history, instructions: currentInstructions(), temporary: reminders() };
  }
});
```

Have `canStillShare(result, tool)` check current access and the original result against the host’s records. Return true only when this model may see the arguments and result again. If you supplied a connection in `session.start`, pass the same `connection` to `requestHistory`. The order of object keys can change when you reload the connection. Its values and the order of any lists must still match. To send just the questions, answers and any saved summary, use `session.modelHistory()` instead.

For runs stored by the session, `requestHistory` keeps verified calls in their original batches. A change appears as an effect. The receipt stays with the host. If your adapter filters the active messages, call `session.recordModel(turn.runId, context)` with that view before sending it. Theseus skips omitted or changed results on later turns. Earlier builds and external stores without this record still supply the accepted exchanges. If separate runs reuse a call ID, `modelMessages` renames the later pair in the assembled messages only.

The callback runs again when work resumes. Return the latest instructions, including an empty string to clear them. Reminders stay out of the checkpoint, accepted exchanges and summaries. A correction starts a new attempt.

If your application keeps [user preferences](docs/models.md#user-preferences), return `{ history, ...session.preferences.context(selection) }` from the callback. Theseus puts the current settings and conversation instructions before the history. Retrieved notes and reminders go after the active request. Read them again for each call so a change takes effect after a summary or restart.

When Theseus shortens saved history, it summarizes questions and answers. It keeps a link from each retained exchange to its original tool records. On the next request, including after a restart, `requestHistory` checks those results again before placing them between the question and the answer. See [model requests and usage](docs/models.md#what-carries-over).

Before continuing after a batch, Theseus estimates the space used by the instructions, tool definitions, previous messages, reasoning, calls and results. It reserves the output budget and room for the next request. A summary covers an earlier part of the conversation. Calls stay together with their replies. The engine keeps recent messages and restores the original request if it fell outside that window. `turn.results` includes only the replies still visible to the model. The host keeps all accepted results for verification.

If a summary fails, is interrupted or wouldn’t save space, Theseus keeps the previous messages. Stop cancels the request. A partial summary can’t become an answer or a tool call.

Pass tool arguments as JSON objects. Invalid JSON must be handled by the model adapter before a call can reach the host. Text alongside calls appears as progress. The host still handles permission, execution and verification. String results pass through to the model. Other values and receipts become JSON text. Denials and failures supply the reason.

Save the entire run, including its optional `checkpoint`, in one commit. The checkpoint contains the engine's private session history, which can include model reasoning. Protect it like the conversation. Keep it out of events and model requests. After a restart, use the same engine to resume that run. The engine checks pending calls against its log before resuming or accepting results. When resuming a checkpoint, the harness asks the host to verify saved results again against independent evidence. This also covers an interruption just after acceptance. A summary changes the active conversation but leaves the host's verified results intact.

Custom engines can use the fourth argument, `session`, to read `session.checkpoint` and stage a replacement with `session.save(value)` before yielding calls. The harness commits that value only with the new batch. A custom engine can supply `validate(state)` to reject an incompatible checkpoint before `resume` or `results`.

## Prepare a package

Run `mise run archive` after setup. It writes a versioned npm archive under `.build/` and prints its filename, contents and SHA-512 integrity. This command works offline. It leaves the registry and any applications using Theseus unchanged.

Applications pin their own versions of `@acuo/theseus`. A release becomes available to Dependabot once it reaches the application's npm registry. Each application adopts it by reviewing and merging its dependency update.

## License

[Apache License 2.0](LICENSE)

See [third-party notices](THIRD-PARTY-NOTICES.md) for the adapted prompt, original fixtures and package dependencies.
