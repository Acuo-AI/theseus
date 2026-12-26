import assert from "node:assert/strict";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createHarness } from "@acuo/theseus";
import { createEngine, modelMessages } from "@acuo/theseus/engine";
import { openSession } from "@acuo/theseus/sessions";

const installed = import.meta.resolve("@acuo/theseus/engine");
async function modules(url) {
	const load = (file) => import(new URL(file + ".js", url));
	return {
		...(await load("index")),
		...(await load("engine")),
		...(await load("sessions")),
		...(await load("provider")),
		...(await load("compaction")),
	};
}
const current = await modules(installed);
assert.equal(current.createHarness, createHarness);
assert.equal(current.createEngine, createEngine);
assert.equal(current.openSession, openSession);
const previous =
	process.argv[2] &&
	(await modules(
		pathToFileURL(
			resolve(process.argv[2], "node_modules/@acuo/theseus/.build/engine.js"),
		),
	));
if (previous) assert.equal(previous.modelMessages, undefined);
const area = mkdtempSync(join(tmpdir(), "history "));
const seed = join(area, "initial");
const signal = new AbortController().signal;
const tools = ["read", "append"].map((name) => ({
	name,
	description: "Use " + name + " on the notebook.",
	schema: {
		type: "object",
		properties: { line: { type: "string" } },
		required: ["line"],
		additionalProperties: false,
	},
}));
const instructions = "Check the notebook.";
const edited = "Give only the confirmed count.";
const reminder = "Temporary note for this request.";
const replacement = "Use the newest reminder.";
const first = "Check the blue line and add the name Iris.";
const second = "Check the green line.";
const corrected = "Correction. Count the saved names, including Iris.";
const final = "How many names are saved?";
const answer = "One name, Iris.";
const mark = "Blue observation 37.";
const book = "Iris";
const prompt = (i) => "Which note belongs to shelf " + i + "?";
const reply = (i) =>
	"Shelf " + i + ". " + "No other note on this shelf. ".repeat(8);
const budget = { contextTokens: 16384, outputTokens: 512 };
const version = 1;
const count = 16;

async function initialize(api) {
	const session = api.openSession({ directory: seed });
	try {
		for (let i = 0; i < count; i++) {
			const request = await session.start(prompt(i));
			const host = api.createHarness({
				engine: api.createEngine(budget),
				store: session.store,
				async *model() {
					yield { kind: "candidate", text: reply(i) };
				},
				verifyResult: () => false,
			});
			const events = await Array.fromAsync(
				host.run({ ...request, version, tools, instructions }),
			);
			assert.equal(events.at(-1).text, reply(i));
		}
		return session.id;
	} finally {
		session.close();
	}
}

function usage(i) {
	return {
		prompt_tokens: 500 + i,
		completion_tokens: 9,
		prompt_tokens_details: {
			cached_tokens: i % 3 ? 20 : 0,
			...(i % 2 && { cache_write_tokens: i % 3 ? 8 : 0 }),
		},
	};
}

function prefix(a, b) {
	let i = 0;
	while (
		i < a.length &&
		i < b.length &&
		JSON.stringify(a[i]) === JSON.stringify(b[i])
	)
		i++;
	return i;
}

async function compare(api, id, provider, reopen) {
	const legacy = api !== current;
	const directory = mkdtempSync(join(area, "copy "));
	cpSync(seed, directory, { recursive: true });
	let session = api.openSession({ directory, id });
	const requests = [];
	const ledger = [];
	const lines = [];
	const verifyResult = (result) =>
		ledger.some((row) => isDeepStrictEqual(result, row));
	let next;
	const server = createServer(async (req, res) => {
		assert.equal(req.method, "POST");
		assert.equal(req.url, "/v1/chat/completions");
		const body = JSON.parse(await text(req));
		const { messages } = body;
		const index = requests.length;
		requests.push({ ...next, body });
		assert.doesNotMatch(
			JSON.stringify(body),
			/private receipt|internal reasoning|runId|checkpoint/,
		);
		let message;
		if (next.calls)
			message = {
				tool_calls: next.calls.map(({ id, name, arguments: args }) => ({
					id,
					type: "function",
					function: { name, arguments: JSON.stringify(args) },
				})),
			};
		else {
			const has = (value) => messages.some((m) => m.content?.includes(value));
			const supported =
				next.stage === "accepted"
					? has(mark) && has('{"kind":"effect"}')
					: next.stage === "corrected"
						? has(edited) && has(corrected)
						: next.stage === "summary"
							? has(corrected) && has(answer)
							: next.stage === "compacted"
								? has(answer) && has(final)
								: true;
			message = { content: supported ? next.answer : "Missing evidence." };
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				choices: [
					{
						index: 0,
						message: { role: "assistant", ...message },
						finish_reason: next.calls ? "tool_calls" : "stop",
					},
				],
				...(provider === "openai" && { usage: usage(index) }),
			}),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const config = {
		name: "fixture",
		provider,
		model: "scripted",
		url: "http://127.0.0.1:" + server.address().port + "/v1",
		...budget,
		...(provider === "openai" && { keyEnv: "TEST_KEY" }),
	};
	const build = () => {
		const engine = api.createEngine({
			...budget,
			async context(turn, signal) {
				const history = await session.requestHistory(
					{ tools: turn.tools, verifyResult },
					signal,
				);
				return {
					history,
					temporary: next.temporary ? [next.temporary] : [],
					instructions: next.instructions,
				};
			},
		});
		const host = api.createHarness({
			engine,
			store: session.store,
			verifyResult,
			async *model(turn, signal, context) {
				next.ingress = structuredClone(context);
				next.results = structuredClone(turn.results);
				const model = api.createProvider(config, {
					env: { TEST_KEY: "fixture-only" },
					...(legacy && {
						history: session.modelHistory(),
						context: next.temporary,
					}),
					onUsage(counts) {
						requests.at(-1).counts = counts;
					},
				});
				yield* model(turn, signal, context);
			},
		});
		return { engine, harness: host };
	};
	let owner = build();
	const run = async (command) =>
		(await Array.fromAsync(owner.harness.run(command))).at(-1);
	const begin = async (input, stage, reply, available = tools) => {
		next = { stage, ...reply };
		const cmd = await session.start(input, owner);
		return run({
			...cmd,
			version,
			instructions: legacy ? (next.instructions ?? instructions) : instructions,
			tools: available,
		});
	};
	const call = (id, name, line) => ({ id, name, arguments: { line } });
	const accept = async (event, stage, expected, temporary) => {
		assert.equal(event.kind, "calls");
		const { runId, calls, revision } = event;
		const results = calls.map((call) => ({
			runId,
			call,
			outcome:
				call.name === "read"
					? {
							kind: "value",
							value:
								call.arguments.line === "blue" ? mark : "Green observation 12.",
						}
					: {
							kind: "effect",
							receipt: {
								line: lines.push(call.arguments.line),
								note: "private receipt",
							},
						},
		}));
		ledger.push(...structuredClone(results));
		next = { stage, answer: expected, temporary };
		const cmd = { kind: "results", version, runId, revision, results };
		if (!reopen) return run(cmd);
		const stream = owner.harness.run(cmd);
		assert.equal((await stream.next()).value.kind, "accepted");
		await stream.return();
		session.close();
		session = api.openSession({ directory, id });
		owner = build();
		return run({ ...(await session.resume(owner)), version });
	};
	const start = performance.now();
	try {
		for (let i = count; i < count + 8; i++) {
			const event = await begin(prompt(i), "ordinary", { answer: reply(i) });
			assert.equal(event.text, reply(i));
		}
		const event = await begin(first, "batch", {
			calls: [call("read1", "read", "blue"), call("save", "append", book)],
		});
		assert.equal((await accept(event, "accepted", answer)).text, answer);
		const before = session.modelHistory();
		const read = await begin(second, "reminder", {
			calls: [call("read1", "read", "green")],
			temporary: reminder,
		});
		assert.equal(
			(await accept(read, "new reminder", "Green.", replacement)).text,
			"Green.",
		);
		assert.deepEqual(session.modelHistory().slice(0, -2), before);
		assert.equal(
			(await begin(second, "repeat", { answer: "Green." })).text,
			"Green.",
		);
		assert.equal(
			(
				await begin("Count the names.", "edited", {
					answer: "One.",
					instructions: edited,
				})
			).text,
			"One.",
		);
		const available = tools.slice(1);
		assert.equal(
			(
				await begin(
					corrected,
					"corrected",
					{ answer, instructions: edited },
					available,
				)
			).text,
			answer,
		);
		const original = session.history();
		assert.doesNotMatch(
			JSON.stringify(original),
			/reminder|Temporary|observation|receipt/,
		);
		next = { stage: "summary", answer };
		assert.equal(
			await api.compactConversation(session, owner.harness.compaction, signal),
			"compacted",
		);
		assert.deepEqual(session.history(), original);
		assert.ok(
			JSON.stringify(session.modelHistory()).length <
				JSON.stringify(original).length,
		);
		if (reopen) {
			session.close();
			session = api.openSession({ directory, id });
			owner = build();
		}
		assert.equal(
			(
				await begin(
					final,
					"compacted",
					{ answer, instructions: edited },
					available,
				)
			).text,
			answer,
		);
		assert.deepEqual(lines, [book]);
		assert.deepEqual(
			ledger.map((r) => r.call.name),
			["read", "append", "read"],
		);
		assert.deepEqual(session.history().slice(-2), [
			{ role: "user", content: final },
			{ role: "assistant", content: answer },
		]);
		const elapsedMs = performance.now() - start;
		const report = [];
		for (const [
			i,
			{ stage, body, ingress, results, counts, temporary },
		] of requests.entries()) {
			const last = requests[i - 1]?.body;
			const matched = prefix(last?.messages ?? [], body.messages);
			const definitions = prefix(last?.tools ?? [], body.tools ?? []);
			const expected = provider === "openai" ? usage(i) : undefined;
			assert.equal(counts?.inputTokens, expected?.prompt_tokens);
			assert.equal(
				counts?.cachedTokens,
				expected?.prompt_tokens_details.cached_tokens,
			);
			if (!legacy)
				assert.equal(
					counts?.cacheWriteTokens,
					expected?.prompt_tokens_details.cache_write_tokens,
				);
			report.push({
				stage,
				matched,
				definitions,
				input: counts?.inputTokens ?? null,
				read: counts?.cachedTokens ?? null,
				written: counts?.cacheWriteTokens ?? null,
			});
			if (stage === "summary") {
				assert.equal(body.tools, undefined);
				assert.doesNotMatch(
					JSON.stringify(body),
					/observation|Temporary|reminder|tool_call/,
				);
				continue;
			}
			const catalog = ["corrected", "compacted"].includes(stage)
				? tools.slice(1)
				: tools;
			assert.deepEqual(
				body.tools,
				catalog.map(({ name, description, schema }) => ({
					type: "function",
					function: { name, description, parameters: schema },
				})),
			);
			if (legacy) continue;
			assert.deepEqual(ingress.temporary, temporary ? [temporary] : []);
			const visible = modelMessages({ results }, ingress);
			assert.deepEqual(
				visible.map((m) => m.role),
				body.messages.map((m) => m.role),
			);
			for (const [index, m] of visible.entries()) {
				const sent = body.messages[index];
				if (m.role === "tool") {
					assert.equal(sent.tool_call_id, m.callId);
					assert.equal(sent.content, m.content);
				} else if (!m.calls) assert.equal(sent.content, m.content);
				else
					assert.deepEqual(
						sent.tool_calls,
						m.calls.map(({ id, name, arguments: args }) => ({
							id,
							type: "function",
							function: { name, arguments: JSON.stringify(args) },
						})),
					);
			}
			if (i && ["ordinary", "batch", "accepted", "reminder"].includes(stage))
				assert.equal(matched, last.messages.length);
			if (stage === "new reminder") {
				assert.equal(matched, last.messages.length - 1);
				assert.equal(body.messages.at(-1).content, replacement);
				assert.ok(!body.messages.some((m) => m.content === reminder));
				assert.equal(
					new Set(
						body.messages
							.filter((m) => m.tool_call_id)
							.map((m) => m.tool_call_id),
					).size,
					3,
				);
			}
			if (stage === "repeat") {
				assert.equal(matched, last.messages.length - 1);
				assert.equal(
					body.messages.filter((m) => m.content === second).length,
					2,
				);
			}
			if (stage === "edited") {
				assert.equal(matched, 0);
				assert.equal(body.messages[0].content, edited);
				assert.deepEqual(
					last.messages.slice(1),
					body.messages.slice(1, last.messages.length),
				);
			}
			if (stage === "corrected") {
				assert.equal(definitions, 0);
				assert.equal(body.messages.at(-1).content, corrected);
				assert.doesNotMatch(JSON.stringify(body), /observation|blue"|"green"/);
				assert.equal(body.messages.filter((m) => m.role === "tool").length, 1);
			}
			if (stage === "compacted")
				assert.doesNotMatch(
					JSON.stringify(body),
					/Shelf 0\.|observation|reminder/,
				);
		}
		console.log(
			JSON.stringify({
				assembly: legacy ? "previous" : "current",
				provider,
				fixture: true,
				reopen,
				elapsedMs,
				report,
			}),
		);
		return requests.map((r) => r.body);
	} finally {
		session.close();
		server.closeAllConnections();
		server.close();
	}
}
try {
	const id = await initialize(previous || current);
	for (const route of ["local", "openai"]) {
		let baseline;
		for (const api of [previous, current].filter(Boolean)) {
			const uninterrupted = await compare(api, id, route, false);
			assert.deepEqual(await compare(api, id, route, true), uninterrupted);
			if (api === previous) baseline = uninterrupted;
			else if (baseline) {
				const changed = uninterrupted.findIndex(
					(request, i) => !isDeepStrictEqual(request, baseline[i]),
				);
				assert.equal(changed, 10);
				assert.equal(baseline[changed].messages.at(-2).content, reminder);
				assert.equal(uninterrupted[changed].messages.at(-1).content, reminder);
				assert.equal(
					baseline[changed].messages.some((m) => m.role === "tool"),
					false,
				);
				assert.equal(
					uninterrupted[changed].messages.filter((m) => m.role === "tool")
						.length,
					2,
				);
			}
		}
	}
} finally {
	rmSync(area, { recursive: true, force: true });
}
