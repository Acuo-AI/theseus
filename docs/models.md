# Connect a model

If you installed the command in a project, run `npm exec --offline -- theseus` there. For the shell examples below, replace `theseus` with `npm exec --offline -- theseus` as needed. `--offline` keeps npm from fetching a package. The selected model can still receive network requests.

Choose **Connect a model** on first launch or enter `/model` in a conversation. Use the arrow keys and Enter to choose a connection. Press Esc to go back. A custom host can offer its own model choices.

## Find local models

Opening the picker starts discovery on this computer. Use **Choose a local network** to include another device. Theseus remembers the selected interface and subnet and checks it whenever you open the picker. Select **This computer only** to stop looking on that network.

Theseus requests the model catalog from local servers. It checks the usual ports for Ollama, LM Studio, vLLM and llama.cpp, listens for advertised services and checks nearby devices already known to your operating system. It sends no prompt, key or files during discovery. Select the model beside the address you recognize before starting a conversation.

If the server isn't listed, choose **Custom endpoint** and enter its API base URL. Make sure the server accepts connections from your device. You can enter the model ID yourself if the server doesn't list models.

## Choose a provider

Select [OpenAI](https://developers.openai.com/api/reference/resources/models/methods/list/), [Anthropic](https://platform.claude.com/docs/en/api/openai-sdk) or [OpenRouter](https://openrouter.ai/docs/quickstart). Type part of a model name to filter the list. Choose a model that supports chat and the tools you plan to use. Theseus uses Chat Completions by default. For OpenAI models that require Responses for tools, [configure a Responses connection](#openai-responses).

Theseus can read `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `OPENROUTER_API_KEY` from the shell that starts it. To use a different key, select **Use another API key**. Choose one of the following options.

* **Paste API key** hides your input. After you select a model, Theseus stores the key in your device's credential store and saves a reference with the connection. On macOS this uses Keychain. Windows uses Credential Manager. Linux uses Secret Service or the kernel keyring, which can be session-specific.
* **Use an environment variable** accepts the name of the variable. Keep it set in the shell that starts Theseus.

If the credential store is locked or unavailable, unlock it or choose an environment variable. Never put a key in your prompt, the connection name, an endpoint URL or a command argument.

## Configure a connection by name

You can also use `/model add` with a connection name, model ID and token budgets.

### Local server

Run an OpenAI-compatible Chat Completions server. Replace `YOUR_MODEL_ID` and the example address with its model ID and API base URL. Include the API version if your server uses one. Theseus adds `/models` and `/chat/completions`.

```text
/model add local local YOUR_MODEL_ID --url http://127.0.0.1:8080/v1 --context 8192 --output 1024
```

If the server requires a bearer token, load it into an environment variable before starting Theseus. Add `--key-env LOCAL_MODEL_KEY` to the command if that's the variable you used. Keep credentials out of the URL, command line and conversation.

### Hosted model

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

The OpenAI route uses `https://api.openai.com/v1`. To select another compatible hosted endpoint, supply its HTTPS base URL with `--url` and explicitly name the credential variable with `--key-env`. Theseus saves the variable name in `~/.theseus/models.json`. Keep it available each time you launch the client. Hosted requests can incur charges.

### OpenAI Responses

Choose [Responses](https://developers.openai.com/api/docs/guides/migrate-to-responses) when your model needs it for function calls with reasoning. Set the effort and output budget to values your model supports. The output budget includes reasoning tokens.

```text
/model add answers openai YOUR_MODEL_ID --api responses --reasoning-effort medium --store false --context 65536 --output 8192
```

This sends `reasoning.effort` set to `medium` and `store` set to `false` on every request to `/responses`, including tool results and summaries. Without `--reasoning-effort`, a new connection uses the model's default effort. New Responses connections send `store: false` unless you specify `--store true`. This controls [response storage at OpenAI](https://developers.openai.com/api/docs/guides/your-data). Theseus still saves your conversation locally, including the [encrypted reasoning](https://developers.openai.com/api/docs/guides/reasoning#preserve-reasoning-without-stored-responses) needed to resume a tool call.

When you update the same OpenAI connection at the same address, Theseus keeps the API, effort and storage settings you omit. If you repeat `--key-env`, include your token budgets to keep them. Use `--api chat` to return to Chat Completions. An unfinished request keeps its original API, effort and storage choice.

### Set up a script

For a fresh profile, create `~/.theseus/models.json` in the home directory of the account running the command. Replace the example IDs, local base URL and token budgets. If you already have saved connections, use `/model add` to keep them.

```json
{
  "selected": "local",
  "profiles": [
    {
      "name": "answers",
      "provider": "openai",
      "url": "https://api.openai.com/v1",
      "model": "YOUR_HOSTED_MODEL_ID",
      "keyEnv": "OPENAI_API_KEY",
      "api": "responses",
      "reasoningEffort": "medium",
      "store": false,
      "contextTokens": 65536,
      "outputTokens": 8192
    },
    {
      "name": "local",
      "provider": "local",
      "url": "http://127.0.0.1:8080/v1",
      "model": "YOUR_LOCAL_MODEL_ID",
      "contextTokens": 8192,
      "outputTokens": 1024
    }
  ]
}
```

Set `OPENAI_API_KEY` in the environment for the hosted request. Choose a connection for each invocation.

```sh
theseus run --model answers "What is 12 times 8?"
theseus run --model local "What is 12 times 8?"
```

Match the name after `--model` to its saved profile. `theseus doctor --model answers` checks availability. To confirm the actual settings, check the destination, model ID, reasoning effort and storage flag in server diagnostics if available. The local request goes straight to `/chat/completions` without these OpenAI options or the hosted key. A rejected request stays on the chosen connection. Run `theseus inspect --last` to see any usage the server reported.

## Choose a connection

A successful setup selects the connection. The picker shows the saved name and destination. For a new connection, it uses the model ID as the name and adds a number if that name is already taken. Use the saved name with `--model`. To change its settings, repeat the add command with the same name. Theseus checks the server's model list before saving. If a local server doesn't implement model listing, Theseus saves the new settings after the first successful reply. A successful retry still saves the connection after a restart. Choosing another connection in the meantime keeps your newer choice as the default. A failed setup leaves the previously saved selection intact.

Use `/model local` or `/model hosted` to switch in a conversation. The next request includes conversation history. Theseus checks incoming replies and outgoing messages for credentials from your configured connections, including after removing terminal controls. Start a new conversation with `/new` before switching if you want to keep earlier messages off the new endpoint. An unfinished request keeps its original endpoint, model and credential reference. A failed local request stays local.

From a shell, select a saved name for one request.

```sh
theseus run --model local "What is 12 times 8?"
theseus run --model hosted "What is 12 times 8?"
```

With an explicit `--host`, choose a model that host supports. A model change preserves the host's tools and permissions.

## Switch between versions

The previous CLI can use local and OpenAI Chat Completions connections saved in `~/.theseus/models.json`. It can read keys from environment variables. Connections added with `/model` that use OpenAI Responses, Anthropic, OpenRouter or a pasted key are saved separately in `~/.theseus/models-v2.json`. Pasted keys stay in your device's credential store. Use a separate profile for earlier versions that don't recognize Responses settings.

Leave these files in place when you switch versions. If you select OpenRouter after using a local model, the previous CLI still opens with the local model. When you upgrade again, OpenRouter is still selected unless you chose another connection with `/model` while using the previous CLI. You can use `--model NAME` for one request without changing that choice.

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

## What carries over

In a follow-up, Theseus keeps earlier questions and answers in order. For tools managed by the client, a prior call and its result can go back to the same connection if the definition still matches, the host can verify the result and current permissions allow it without a new approval. A one-time approval doesn’t authorize another use. A change carries a confirmation, with its receipt kept locally. Hiding a tool removes it from the list. Revoking permission blocks a new operation even when the tool is still listed.

Piped text and attachments belong to the current request, including a restart of that request. An application can also supply a reminder for a single model call. It goes after the reusable messages. The Chat Completions endpoint receives ordinary text. A later reminder can change without editing the saved conversation.

Changing the instructions, correcting a request, withdrawing access or summarizing earlier exchanges can change where two requests first differ. A matching sequence tells you which messages stayed the same. Only server usage can tell you how many tokens were read from a cache or written to it. Compare those figures on the same service and model. Missing counts stay unknown.

As you approach the limit, Theseus asks the selected model to summarize earlier exchanges. You can also type `/compact` to do this yourself. A long conversation may take several requests, each of which can incur charges. Summaries can't invoke tools.

For example, you might ask Theseus to look up a shipment date and reply only “Ready.” If that exchange stays in context, Theseus can still use the verified date after a restart. It checks access again before sharing the result. The summary uses the questions and answers alone, so withdrawing access also removes a date that appeared only in a tool reply.

Theseus saves the shorter context for follow-ups and keeps the full conversation available when you resume. If a summary fails, try `/compact` again or choose a model with a larger context window.

## User preferences

An application can use `session.preferences` on the session returned by `openSession`. Supply settings and instructions the user has given you explicitly. Theseus doesn't build a profile by reading the transcript. A host using the CLI receives the same API in `options.preferences`.

| Source | Where it applies | How it reaches the model |
| --- | --- | --- |
| Saved identity or preference | Conversations in this project with the same host | Each request starts with the active settings after the host instructions. |
| Conversation instruction | Only this conversation, including after a restart | A matching key overrides the saved setting. |
| Retrieved memory | This project and host | Choose its key for each request. A setting or conversation instruction with the same key takes precedence. |
| Reminder | This model call | A short note at the end of the request. Use a memory reference for a reminder that depends on a saved note. |

For example, a user usually wants one line per field but asks once to use commas in this conversation.

```ts
const { set } = session.preferences;
set("saved", "name", "Call me Dispatch.");
set("saved", "format", "Use one line per field.");
set("conversation", "format", "Use commas between the fields.");
set("memory", "dispatch", "A dispatch slip is ready.");
```

Use the same key for a correction. Pass `null` to remove a value from its source. Removing a conversation override restores the saved default. Removing a memory also removes reminders that refer to its key.

```ts
set("conversation", "format", "Use pipes between the fields.");
set("memory", "dispatch", null);
```

Read the current selection each time the engine asks for context. If the application needs verified tool results, load the history with `session.requestHistory` instead of `session.modelHistory`.

```ts
const select = () => ({
  memories: ["delivery"],
  reminders: [{ memory: "dispatch" }, "One print copy."]
});
const engine = createEngine({
  contextTokens: 8192,
  outputTokens: 1024,
  context() {
    return { history: session.modelHistory(), ...session.preferences.context(select()) };
  }
});
```

A CLI host can pass `select` to `options.connectModel(select)`. The built-in connection reads the current settings and conversation instructions automatically. The selection callback can run during preparation and again after a summary. Keep it free of side effects. Supply a memory by key so a deletion takes effect even if the caller still has an old selection. A literal reminder is fresh text supplied by the host.

The current request takes precedence over user preferences. The model receives notes and reminders as background for this reply. It gets the current preferences separately from any summary. Theseus omits verbatim preference statements and notes from the questions and answers it replays. Editing or deleting a value leaves the original transcript available through `session.history()`. It can't retract information already sent to an endpoint or recognize every paraphrase in an answer.

If you make a correction while a tool is waiting or a reply is on the way, the change also applies when that request resumes. Theseus keeps the original input and verified tool results intact. It omits the retired wording from the next model request, including the text around saved calls and the input to a summary. A later request can use the same wording again.

## Translation and usage

In a model adapter, call `modelMessages(turn, context)` once. The engine supplies `context.preferences.saved`, `context.preferences.conversation`, `context.preferences.memories` and `context.preferences.reminders` when applicable. Other temporary input, including checklist steps, stays separate in `context.temporary`. The helper places settings and conversation instructions before the reusable history. Notes and reminders follow the active request. The Chat Completions routes use text labels and message order for this distinction. They don't send the local lookup keys or a cache breakpoint.

| Route | What the interface preserves |
| --- | --- |
| Local | The server receives the ordered messages. Its chat template and cache behavior depend on the server. |
| [OpenAI](https://developers.openai.com/api/docs/guides/prompt-caching) | Eligible models can reuse matching prefixes automatically. The adapter leaves model-specific cache options unset. |
| [Anthropic compatibility](https://platform.claude.com/docs/en/api/openai-sdk) | The interface combines system messages at the beginning. This route doesn't support the native prompt cache controls. |
| [OpenRouter](https://openrouter.ai/docs/guides/best-practices/prompt-caching) | Support for explicit markers and automatic caching depends on the selected model and provider. The adapter sends the same text to each route. |

When a response supplies total input, cache reads and new writes, the adapter subtracts both counts from input to calculate uncached input. A missing counter or a negative difference leaves that calculation unknown. A reported zero counts. A matching prefix alone tells you nothing about actual cache use.

## Troubleshooting

| If this happens | What to check |
| --- | --- |
| The server can't be reached | Check the base URL, server process and network connection. Supply the final address directly. Theseus doesn't follow redirects. |
| Credentials are rejected | Unlock your credential store or check the key variable and confirm that the account can use that model. |
| A model isn't found | Check the exact ID and the API base URL. A saved name such as `local` can differ from the model ID. |
| The model can't call a tool | Check that the model and server support streamed function calls and that the host offers the tool. |
| Tool arguments are invalid | Theseus checks the entire proposal before running any tools. It rejects numbers that would round to a different value. If the tool accepts text, quote large IDs. Correct the request or the endpoint and resume to retry. |
| The request exceeds the context window | Shorten the draft or piped input, hide unused tools with `/tools` or choose a larger window. The terminal keeps your unsent draft and attachments. Ctrl+C clears both. |
| A reply reaches the token limit | Use `/model add` with the same name, endpoint, model ID and credential reference to adjust the token budgets. Press Enter to retry. If no tool work has started, you can also type a shorter request in the same conversation. |
| A stream ends early | Check the connection. Check any completed actions before retrying an interrupted request. |

## Test without an account

From the repository, run `mise run test` to check the installed CLI and the local and hosted connections. For a focused run, use `mise exec -- node --test test/provider.test.ts test/connections.test.ts test/model-discovery.test.ts`. The tests use temporary settings, synthetic credentials and HTTP servers on the loopback interface for both routes. They check split text and arguments, verified reads, denial, summaries, usage, selection, cancellation and errors. A pass verifies the local fixtures. Run the connection checks above separately if you want to test a live service.
