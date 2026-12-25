# Connect a model

If you installed the command in a project, run `npm exec --offline -- theseus` there. For the shell examples below, replace `theseus` with `npm exec --offline -- theseus` as needed. `--offline` keeps npm from fetching a package. The selected model can still receive network requests.

Start `theseus` and enter `/model` to choose a saved connection. Use `/model add` to set one up. Each connection has a name you choose and a model ID the server recognizes.

## Local server

Run an OpenAI-compatible Chat Completions server. Replace `YOUR_MODEL_ID` and the example address with its model ID and API base URL. Include the API version if your server uses one. Theseus adds `/models` and `/chat/completions`.

```text
/model add local local YOUR_MODEL_ID --url http://127.0.0.1:8080/v1 --context 8192 --output 1024
```

If the server requires a bearer token, load it into an environment variable before starting Theseus. Add `--key-env LOCAL_MODEL_KEY` to the command if that's the variable you used. Keep credentials out of the URL, command line and conversation.

## Hosted model

Use an account with access to a model that supports [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/). Set `OPENAI_API_KEY` in the environment where you start Theseus. For example, Bash and Zsh can read a key without displaying it or including it in shell history.

```sh
read -rs OPENAI_API_KEY
export OPENAI_API_KEY
theseus
```

Enter the key when `read` waits for input. In Theseus, substitute your account's model ID and its supported budgets.

```text
/model add hosted openai YOUR_MODEL_ID --context 8192 --output 1024
```

The hosted route uses `https://api.openai.com/v1`. To select another compatible hosted endpoint, supply its HTTPS base URL with `--url` and explicitly name the credential variable with `--key-env`. Theseus saves the variable name in `~/.theseus/models.json`. Keep it available each time you launch the client. Hosted requests can incur charges.

## Choose a connection

A successful setup selects the connection. To change its settings, repeat the add command with the same name. Theseus checks the server's model list before saving. If a local server doesn't implement model listing, Theseus saves the new settings after the first successful reply. A successful retry still saves the connection after a restart. Choosing another connection in the meantime keeps your newer choice as the default. A failed setup leaves the previously saved selection intact.

Use `/model local` or `/model hosted` to switch in a conversation. The next request includes conversation history. Theseus checks incoming replies and outgoing messages for credentials from your configured connections, including after removing terminal controls. Start a new conversation with `/new` before switching if you want to keep earlier messages off the new endpoint. An unfinished request keeps its original endpoint, model and credential reference. A failed local request stays local.

From a shell, select a saved name for one request.

```sh
theseus run --model local "What is 12 times 8?"
theseus run --model hosted "What is 12 times 8?"
```

With an explicit `--host`, choose a model that host supports. A model change preserves the host's tools and permissions.

## Check a connection

1. In a fresh conversation, ask the model to remember a short public phrase. Switch connections, ask it to repeat the phrase and check the reply. Try the same saved names with `theseus run --model` after restarting.
2. To check [function calling](https://developers.openai.com/api/docs/guides/function-calling?api-mode=chat), try the included orders example below. Look for a verified value and compare the answer with the order record.
3. Ask for a long reply and press Ctrl+C during generation. The draft should stay unfinished. Check that the server observed the interruption.

From the preview directory containing `orders.mjs`, try both connections with the same host.

```sh
theseus run --host ./orders.mjs --model local --format jsonl "When does order 218 ship?"
theseus run --host ./orders.mjs --model hosted --format jsonl "When does order 218 ship?"
theseus --host ./orders.mjs --model local
```

The example has May 12 on file. A successful read produces a `verified` event with the outcome `value`. The answer alone can't establish that a read happened. In the interactive example, ask “Put order 218 on hold” and decline the request. A model that skips the tool can't confirm a hold. Run the example without `--model` to use its offline script.

The default context window is 8,192 tokens with 1,024 reserved for output. Set `--context` to the model's window and `--output` to a smaller positive token budget. Theseus estimates the space for earlier messages, your request, piped input, tools and their results. Usage comes from the server when it supplies counts.

As you approach the limit, Theseus asks the selected model to summarize earlier exchanges. You can also type `/compact` to do this yourself. A long conversation may take several requests, each of which can incur charges. Summaries can't invoke tools. Theseus saves the shorter context for follow-ups and keeps the full conversation available when you resume. If a summary fails, try `/compact` again or choose a model with a larger context window.

| If this happens | What to check |
| --- | --- |
| The server can't be reached | Check the base URL, server process and network connection. Supply the final address directly. Theseus doesn't follow redirects. |
| Credentials are rejected | Make sure the named variable exists in the launching shell and the account can use that model. |
| A model isn't found | Check the exact ID and the API base URL. A saved name such as `local` can differ from the model ID. |
| The model can't call a tool | Check that the model and server support streamed function calls and that the host offers the tool. |
| Tool arguments are invalid | Theseus checks the entire proposal before running any tools. It rejects numbers that would round to a different value. If the tool accepts text, quote large IDs. Correct the request or the endpoint and resume to retry. |
| The request exceeds the context window | Shorten the draft or piped input, hide unused tools with `/tools` or choose a larger window. The terminal keeps your unsent draft and attachments. Ctrl+C clears both. |
| A reply reaches the token limit | Use `/model add` with the same name, endpoint, model ID and credential reference to adjust the token budgets. Press Enter to retry. If no tool work has started, you can also type a shorter request in the same conversation. |
| A stream ends early | Check the connection. Check any completed actions before retrying an interrupted request. |

## Test without an account

From the repository, run `mise run test` to check the installed CLI and both model adapters. For a focused run, use `mise exec -- node --test test/provider.test.ts test/connections.test.ts`. The tests use temporary settings, synthetic credentials and HTTP servers on the loopback interface for both routes. They check split text and arguments, verified reads, denial, summaries, usage, selection, cancellation and errors. A pass verifies the local fixtures. Run the connection checks above separately if you want to test a live service.
