import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createModelHost, modelDriver } from "../src/connections.ts";
import { runHost } from "../src/host.ts";
import type { ToolResult } from "../src/index.ts";
import type { RecoveryRecord } from "../src/tools.ts";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { type TestContext, test } from "node:test";
import {
	createHarness,
	type ModelContext,
	type RunState,
	type Turn,
} from "../src/index.ts";
import {
	ConnectionError,
	createProvider,
	protect,
	type Usage,
} from "../src/provider.ts";

async function collect<T>(stream: AsyncIterable<T>) {
	const output: T[] = [];
	for await (const value of stream) output.push(value);
	return output;
}

const turn: Turn = {
	version: 1,
	runId: "order",
	instructions: "Use the order record.",
	input: "When does it ship?",
	results: [],
	tools: [
		{
			name: "shippingDate",
			description: "Check the ship date.",
			schema: {
				type: "object",
				properties: { order: { type: "integer" } },
				required: ["order"],
			},
		},
	],
};

const budget = { contextTokens: 8192, outputTokens: 1024 };
const env = { MOCK_KEY: "test-value-only" };
const call = { id: "read1", name: "shippingDate", arguments: { order: 218 } };
const secret = "test-value-only";
const signal = new AbortController().signal;

test("model traffic keeps search and other configured tool credentials private", () => {
	const keys = {
		THESEUS_SEARCH_KEY: "search-demo-value",
		TOOL_TOKEN: "tool-demo-value",
	};
	const guard = protect([], keys, ["TOOL_TOKEN"]);
	for (const key of Object.values(keys)) {
		assert.throws(() => guard.inspect({ prompt: key }), { code: "sensitive" });
		assert.throws(() => guard.visible(key), { code: "private" });
		assert.equal(guard.visible(key.slice(0, -1)), 0);
	}
});

async function endpoint(
	t: TestContext,
	respond: (res: ServerResponse, index: number) => void,
) {
	const requests: {
		path?: string;
		auth?: string;
		body: Record<string, unknown>;
	}[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		req.setEncoding("utf8");
		for await (const data of req) body += data;
		requests.push({
			path: req.url,
			auth: req.headers.authorization,
			body: body ? JSON.parse(body) : {},
		});
		respond(res, requests.length - 1);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const url = `http://127.0.0.1:${addr.port}/v1`;
	return {
		requests,
		server,
		local: {
			name: "local",
			provider: "local" as const,
			model: "custom/name",
			url,
			...budget,
		},
		hosted: {
			name: "hosted",
			provider: "openai" as const,
			model: "chosen-model",
			url,
			keyEnv: "MOCK_KEY",
			...budget,
		},
	};
}

function sse(res: ServerResponse, ...messages: unknown[]) {
	res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
	res.write(": hello\r\n\r\n");
	for (const message of messages) {
		const event = Buffer.from(
			"data: " +
				(typeof message === "string" ? message : JSON.stringify(message)) +
				"\r\n\r\n",
		);
		for (let i = 0; i < event.length; i += 3)
			res.write(event.subarray(i, i + 3));
	}
}

function chunk(delta: unknown, finish_reason: string | null = null) {
	return { choices: [{ index: 0, delta, finish_reason }] };
}

const start = chunk({
	tool_calls: [
		{
			index: 0,
			type: "function",
			id: "read1",
			function: { name: call.name, arguments: '{"or' },
		},
	],
});
const end = chunk(
	{
		tool_calls: [
			{
				index: 0,
				id: null,
				type: null,
				function: { name: null, arguments: 'der": 218}' },
			},
		],
	},
	"tool_calls",
);
const stats = {
	choices: [],
	usage: {
		prompt_tokens: 54,
		completion_tokens: 8,
		total_tokens: 62,
		prompt_tokens_details: { cached_tokens: 0 },
	},
};
const answer = {
	choices: [
		{
			index: 0,
			message: { role: "assistant", content: "May 12" },
			finish_reason: "stop",
		},
	],
};

for (const route of ["local", "hosted", "anthropic", "openrouter"] as const) {
	test(
		route +
			" streams split calls and UTF-8, reports usage and replays the verified result in order",
		async (t) => {
			const fixture = await endpoint(t, (res, i) => {
				if (!i) sse(res, start, end, stats, "[DONE]");
				else
					sse(
						res,
						chunk({ role: "assistant", reasoning_content: "private" }),
						chunk({ content: "May " }),
						chunk({ content: "12 🔎" }, "stop"),
						"[DONE]",
					);
				res.end();
			});
			const usage: Usage[] = [];
			const profile =
				route === "local" || route === "hosted"
					? fixture[route]
					: { ...fixture.hosted, provider: route };
			const model = createProvider(profile, {
				env,
				history: [
					{ role: "user", content: "Order 218" },
					{
						role: "assistant",
						content: "What about it?",
						reasoning: "private",
					},
				],
				context: "Piped details",
				onUsage: (u) => usage.push(u),
			});
			const proposal = await collect(model(turn, signal));
			assert.deepEqual(proposal, [{ kind: "calls", calls: [call] }]);
			assert.deepEqual(usage, [
				{
					purpose: "conversation",
					inputTokens: 54,
					outputTokens: 8,
					totalTokens: 62,
					cachedTokens: 0,
				},
			]);
			const results = [
				{
					runId: turn.runId,
					call,
					outcome: { kind: "value" as const, value: "May 12" },
				},
			];
			const output = await collect(model({ ...turn, results }, signal));
			assert.deepEqual(output, [
				{ kind: "progress", text: "May " },
				{ kind: "progress", text: "12 🔎" },
				{ kind: "candidate", text: "May 12 🔎" },
			]);
			assert.equal(usage.length, 1);
			assert.equal(fixture.requests.length, 2);
			const [first, second] = fixture.requests;
			assert.equal(
				first.auth,
				route === "local" ? undefined : `Bearer ${secret}`,
			);
			assert.equal(first.path, "/v1/chat/completions");
			assert.equal(first.body.model, profile.model);
			assert.deepEqual(first.body.tools, [
				{
					type: "function",
					function: {
						name: call.name,
						description: turn.tools[0].description,
						parameters: turn.tools[0].schema,
					},
				},
			]);
			assert.equal(first.body.tool_choice, "auto");
			assert.equal(first.body.stream, true);
			assert.equal(
				first.body[route === "hosted" ? "max_completion_tokens" : "max_tokens"],
				1024,
			);
			assert.deepEqual(first.body.stream_options, { include_usage: true });
			assert.deepEqual(second.body.messages, [
				{ role: "system", content: turn.instructions },
				{ role: "user", content: "Order 218" },
				{ role: "assistant", content: "What about it?" },
				{ role: "user", content: "Piped details" },
				{ role: "user", content: turn.input },
				{
					role: "assistant",
					content: null,
					tool_calls: [
						{
							id: call.id,
							type: "function",
							function: {
								name: call.name,
								arguments: JSON.stringify(call.arguments),
							},
						},
					],
				},
				{ role: "tool", tool_call_id: call.id, content: "May 12" },
			]);
			assert.doesNotMatch(
				JSON.stringify([second.body, output, usage]),
				/private|test-value-only/,
			);
		},
	);
}

test("summary uses the supplied context without tools or visible partial text", async (t) => {
	const fixture = await endpoint(t, (res, i) => {
		if (!i) sse(res, chunk({ content: "Summary" }, "stop"), stats, "[DONE]");
		else sse(res, start, end, "[DONE]");
		res.end();
	});
	const usage: Usage[] = [];
	const model = createProvider(fixture.hosted, {
		env,
		onUsage: (u) => usage.push(u),
	});
	const context: ModelContext = {
		...budget,
		outputTokens: 256,
		toolChoice: "none",
		purpose: "compaction",
		messages: [
			{ role: "user", content: "Read an order" },
			{ role: "assistant", content: "", calls: [call] },
			{ role: "tool", callId: call.id, content: "Permission denied" },
			{ role: "user", content: "Summarize." },
		],
	};
	assert.deepEqual(await collect(model(turn, signal, context)), [
		{ kind: "candidate", text: "Summary" },
	]);
	assert.equal(usage[0].purpose, "compaction");
	const { body } = fixture.requests[0];
	assert.equal(body.tools, undefined);
	assert.equal(body.tool_choice, undefined);
	assert.equal(body.max_completion_tokens, 256);
	assert.deepEqual((body.messages as unknown[]).slice(2), [
		{ role: "tool", tool_call_id: call.id, content: "Permission denied" },
		{ role: "user", content: "Summarize." },
	]);
	await assert.rejects(collect(model(turn, signal, context)), {
		code: "tools",
	});
});

test("the provider shares verified values and keeps change receipts with the host, including in summaries", async (t) => {
	const fixture = await endpoint(t, (res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(answer));
	});
	const hold = { ...call, id: "write1", name: "hold" };
	const receipt = { order: 218, tracking: "private receipt" };
	const input = {
		...turn,
		results: [
			{
				runId: turn.runId,
				call,
				outcome: { kind: "value" as const, value: "May 12" },
			},
			{
				runId: turn.runId,
				call: hold,
				outcome: { kind: "effect" as const, receipt },
			},
		],
	};
	for (const route of [fixture.local, fixture.hosted]) {
		const model = createProvider(route, { env });
		for (const purpose of ["conversation", "compaction"] as const) {
			const context: ModelContext = {
				...budget,
				purpose,
				toolChoice: "none",
				messages: [
					{ role: "assistant", content: "", calls: [call, hold] },
					{ role: "tool", callId: call.id, content: "May 12" },
					{ role: "tool", callId: hold.id, content: JSON.stringify(receipt) },
				],
			};
			await collect(model(input, signal, context));
			const messages = fixture.requests.at(-1)?.body.messages as {
				content: string;
			}[];
			assert.equal(messages.at(-2)?.content, "May 12");
			assert.deepEqual(JSON.parse(messages.at(-1)?.content ?? ""), {
				kind: "effect",
			});
			assert.doesNotMatch(JSON.stringify(messages), /private/);
			assert.equal(context.messages.at(-1)?.content, JSON.stringify(receipt));
		}
	}
});

test("a plain JSON reply and verified denial retain their meaning without inventing usage", async (t) => {
	const fixture = await endpoint(t, (res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(answer));
	});
	const model = createProvider(fixture.local, { onUsage: () => assert.fail() });
	const result = await collect(
		model(
			{
				...turn,
				results: [
					{
						runId: turn.runId,
						call,
						outcome: { kind: "denied", reason: "Permission denied" },
					},
				],
			},
			signal,
		),
	);
	assert.deepEqual(result, [{ kind: "candidate", text: "May 12" }]);
	const messages = fixture.requests[0].body.messages as { content: string }[];
	assert.match(messages.at(-1)?.content ?? "", /denied/);
});

test("bad responses never become finished answers or pending calls", async (t) => {
	const failures: [string, (res: ServerResponse) => void][] = [
		["credentials", (res) => res.writeHead(401).write(secret)],
		["model", (res) => res.writeHead(404).write(secret)],
		[
			"tools",
			(res) =>
				res
					.writeHead(400)
					.write(
						JSON.stringify({ error: { param: "tools", message: secret } }),
					),
		],
		[
			"tools",
			(res) =>
				sse(
					res,
					chunk(
						{
							tool_calls: [
								{
									index: 0,
									id: "bad",
									type: "function",
									function: { name: "remove", arguments: "{}" },
								},
							],
						},
						"tool_calls",
					),
					"[DONE]",
				),
		],
		["arguments", (res) => sse(res, start, chunk({}, "tool_calls"), "[DONE]")],
		[
			"arguments",
			(res) =>
				sse(
					res,
					start,
					chunk(
						{
							tool_calls: [
								{ index: 0, function: { arguments: 'der":218}' } },
								{
									index: 1,
									id: "other",
									type: "function",
									function: { name: call.name, arguments: "[]" },
								},
							],
						},
						"tool_calls",
					),
					"[DONE]",
				),
		],
		[
			"truncated",
			(res) => sse(res, chunk({ content: "Partial" }, "length"), "[DONE]"),
		],
		["interrupted", (res) => sse(res, start, end)],
		["interrupted", (res) => sse(res, chunk({ content: "Partial" }), "[DONE]")],
		["interrupted", (res) => sse(res, chunk({ content: "Partial" }, "stop"))],
		["invalid", (res) => sse(res, "{", "[DONE]")],
		[
			"private",
			(res) =>
				sse(
					res,
					chunk({ content: "test-value" }),
					chunk({ content: "-only" }, "stop"),
					"[DONE]",
				),
		],
	];
	const fixture = await endpoint(t, (res, i) => {
		failures[i][1](res);
		res.end();
	});
	for (const [code] of failures) {
		let state: RunState | undefined;
		const events: unknown[] = [];
		const harness = createHarness({
			model: createProvider(fixture.hosted, { env }),
			store: {
				load: () => state,
				commit(next) {
					state = next;
					return true;
				},
			},
			verifyResult: () => assert.fail(),
		});
		await assert.rejects(
			async () => {
				for await (const event of harness.run({ ...turn, kind: "start" }))
					events.push(event);
			},
			(e: unknown) => {
				assert.ok(e instanceof ConnectionError);
				assert.equal(e.code, code);
				assert.ok(!e.message.includes(secret));
				return true;
			},
		);
		assert.equal(state?.status, "running");
		assert.equal(state?.candidate, undefined);
		assert.deepEqual(state?.pending, []);
		assert.doesNotMatch(JSON.stringify(events), /test-value|private/);
	}
	assert.equal(fixture.requests.length, failures.length);
});

test("Stop reaches the active request and a new unreachable request cannot fall back", async (t) => {
	const stopped = Promise.withResolvers<void>();
	const fixture = await endpoint(t, (res) => {
		res.once("close", () => stopped.resolve());
		sse(res, chunk({ content: "Some progress" }));
	});
	const stop = new AbortController();
	const model = createProvider(fixture.local);
	const stream = model(turn, stop.signal)[Symbol.asyncIterator]();
	assert.deepEqual((await stream.next()).value, {
		kind: "progress",
		text: "Some progress",
	});
	stop.abort();
	await assert.rejects(stream.next(), { name: "AbortError" });
	await stopped.promise;
	fixture.server.closeAllConnections();
	fixture.server.close();
	await assert.rejects(collect(model(turn, signal)), {
		code: "unreachable",
	});
	assert.equal(fixture.requests.length, 1);
});

for (const route of ["local", "hosted"] as const) {
	test(`${route} returns only a verified order read and preserves a denial`, async (t) => {
		const fixture = await endpoint(t, (res, i) => {
			if (i % 2 === 0) sse(res, start, end, "[DONE]");
			else
				sse(
					res,
					chunk(
						{
							content: i === 1 ? "Ships May 12." : "I couldn't read the order.",
						},
						"stop",
					),
					"[DONE]",
				);
			res.end();
		});
		const { model, engine } = modelDriver(
			{ connection: fixture[route] },
			{ env },
		);
		let attempts = 0;
		for (const permitted of [true, false]) {
			let saved: RunState | undefined;
			let record: RecoveryRecord | undefined;
			let receipt: ToolResult | undefined;
			const host = createModelHost(
				{
					engine,
					store: {
						load: () => saved,
						commit(state, previous) {
							if ((saved?.revision ?? 0) !== previous) return false;
							saved = structuredClone(state);
							return true;
						},
					},
					journal: {
						load: () => structuredClone(record),
						commit(next, previous) {
							if ((record?.revision ?? 0) !== previous) return false;
							record = structuredClone(next);
							return true;
						},
					},
					handlers: () => handlers,
					read: () => receipt,
					verifyResult: (result) => isDeepStrictEqual(result, receipt),
				},
				model,
			);
			const handlers = [
				{
					tool: turn.tools[0],
					authorize(request: Pick<ToolResult, "call" | "runId">) {
						if (permitted) return signal;
						receipt = {
							...request,
							outcome: { kind: "denied", reason: "Permission denied" },
						};
						return false as const;
					},
					execute(request: Pick<ToolResult, "call" | "runId">) {
						attempts++;
						receipt = {
							...request,
							outcome: { kind: "value", value: "May 12" },
						};
						return receipt;
					},
				},
			];
			const response = await runHost(host, {
				kind: "start",
				runId: turn.runId,
				input: turn.input,
			});
			assert.equal(response.kind, "candidate");
			assert.equal(
				response.text,
				permitted ? "Ships May 12." : "I couldn't read the order.",
			);
			assert.equal(attempts, 1);
			assert.deepEqual(saved?.results, [receipt]);
			const messages = fixture.requests.at(-1)?.body.messages as {
				role: string;
				content: string;
			}[];
			assert.match(
				messages.find((m) => m.role === "tool")?.content ?? "",
				permitted ? /May 12/ : /denied/,
			);
		}
	});
}

test("the CLI engine preserves a provider failure and doesn't retry the request", async (t) => {
	const fixture = await endpoint(t, (res) => res.writeHead(401).end(secret));
	let saved: RunState | undefined;
	const harness = createHarness({
		...modelDriver(
			{ connection: fixture.hosted, confirm: () => assert.fail() },
			{ env },
		),
		store: {
			load: () => saved,
			commit(state) {
				saved = state;
				return true;
			},
		},
		verifyResult: () => false,
	});
	await assert.rejects(collect(harness.run({ ...turn, kind: "start" })), {
		code: "credentials",
	});
	assert.equal(fixture.requests.length, 1);
	assert.equal(saved?.status, "running");
	assert.doesNotMatch(JSON.stringify(saved), /test-value-only/);
});

test("ambiguous argument objects never reach a tool", async (t) => {
	const tails = [
		'der":219,"order":218}',
		'der": {"id": 2, "id": 3}}',
		'der":1e10000}',
	];
	const fixture = await endpoint(t, (res, index) => {
		sse(
			res,
			start,
			chunk(
				{ tool_calls: [{ index: 0, function: { arguments: tails[index] } }] },
				"tool_calls",
			),
			"[DONE]",
		);
		res.end();
	});
	for (const _ of tails) {
		await assert.rejects(collect(createProvider(fixture.local)(turn, signal)), {
			code: "arguments",
		});
	}
});

test("cost and partial token counts survive interruption without revealing raw diagnostics", async (t) => {
	const fixture = await endpoint(t, (res) => {
		sse(res, chunk({ content: "Draft" }), {
			choices: [],
			usage: { prompt_tokens: 8, cost: 0, private: secret },
		});
		res.end();
	});
	const usage: Usage[] = [];
	const model = createProvider(fixture.hosted, {
		env,
		onUsage: (u) => usage.push(u),
	});
	await assert.rejects(collect(model(turn, signal)), { code: "interrupted" });
	assert.deepEqual(usage, [
		{ purpose: "conversation", inputTokens: 8, cost: 0 },
	]);
});

test("a qualified name maps back to the original tool even when another tool uses its alias", async (t) => {
	const tools = [
		{ ...turn.tools[0], name: "orders/shippingDate" },
		{ ...turn.tools[0], name: "tool_1" },
	];
	const fixture = await endpoint(t, (res) => {
		sse(
			res,
			chunk(
				{
					tool_calls: [
						{
							index: 1,
							id: "second",
							function: {
								name: "tool_1",
								arguments: '{"order":218,"value": "key:colon"}',
							},
						},
						{
							index: 0,
							id: "first",
							function: { name: "tool_2", arguments: '{"order":218}' },
						},
					],
				},
				"tool_calls",
			),
			"[DONE]",
		);
		res.end();
	});
	const [reply] = await collect(
		createProvider(fixture.local)({ ...turn, tools }, signal),
	);
	assert.equal(reply.kind, "calls");
	assert.deepEqual(
		reply.calls.map((c) => c.name),
		tools.map((tool) => tool.name),
	);
});

test("the count reported by a rejected request is attributed to the failure", async (t) => {
	const fixture = await endpoint(t, (res) => {
		res.writeHead(400).end(
			JSON.stringify({
				error: { message: "This model does not support tools." },
				usage: { prompt_tokens: 10 },
			}),
		);
	});
	const usage: Usage[] = [];
	const model = createProvider(fixture.local, {
		onUsage: (u) => usage.push(u),
	});
	await assert.rejects(collect(model(turn, signal)), { code: "tools" });
	assert.deepEqual(usage, [{ purpose: "conversation", inputTokens: 10 }]);
});

test("a private setting stays off the wire before JSON quoting", async (t) => {
	const fixture = await endpoint(t, () => assert.fail());
	const key = 'private"fixture';
	const model = createProvider(fixture.hosted, {
		env: { MOCK_KEY: key },
		userContext: () => ({
			preferences: { saved: [key], conversation: [], memories: [] },
		}),
	});
	await assert.rejects(collect(model(turn, signal)), { code: "sensitive" });
	assert.deepEqual(fixture.requests, []);
});

test("uncached input requires complete, consistent cache counts across frames", async (t) => {
	const fixture = await endpoint(t, (res, i) => {
		sse(
			res,
			{ choices: [], usage: { prompt_tokens: 20 } },
			chunk({ content: "Ready." }, "stop"),
			{ choices: [], usage: { cache_read_input_tokens: i === 2 ? 25 : 10 } },
			{ choices: [], usage: i === 1 ? {} : { cache_creation_input_tokens: 0 } },
			"[DONE]",
		);
		res.end();
	});
	const usage: Usage[] = [];
	const model = createProvider(fixture.local, {
		onUsage: (value) => usage.push(value),
	});
	for (let i = 0; i < 3; i++) await collect(model(turn, signal));
	assert.deepEqual(
		usage.map((item) => [
			item.cachedTokens,
			item.cacheWriteTokens,
			item.uncachedTokens,
		]),
		[
			[10, 0, 10],
			[10, undefined, undefined],
			[25, 0, undefined],
		],
	);
});

test("a preference changed during a summary is refreshed before dispatch", async (t) => {
	const fixture = await endpoint(t, (res) => {
		sse(res, chunk({ content: "Ready." }, "stop"), "[DONE]");
		res.end();
	});
	let saved = "Use columns.";
	let label = "Former dispatch note.";
	const history = () => [{ role: "assistant" as const, content: label }];
	const driver = modelDriver(
		{ connection: fixture.local },
		{
			userContext: () => ({
				preferences: {
					saved: [saved],
					conversation: [],
					memories: label ? [label] : [],
				},
			}),
			requestHistory: async () => history(),
			async compactHistory() {
				saved = "Use rows.";
				label = "";
				return undefined;
			},
		},
	);
	const temporary = 'Confirmed checklist step "date"';
	await collect(
		driver.model(turn, signal, {
			...budget,
			purpose: "conversation",
			toolChoice: "auto",
			messages: [{ role: "user", content: turn.input }],
			temporary: [temporary],
		}),
	);
	const messages = fixture.requests[0].body.messages;
	assert.ok(Array.isArray(messages));
	assert.deepEqual(messages.at(-1), { role: "user", content: temporary });
	const body = JSON.stringify(fixture.requests[0].body);
	assert.match(body, /Use rows/);
	assert.doesNotMatch(body, /Use columns|Former dispatch note/);
});

test("usage combines fields from every frame with the last reported value", async (t) => {
	const fixture = await endpoint(t, (res) => {
		sse(
			res,
			{ choices: [], usage: { prompt_tokens: 7, cost: 0 } },
			chunk({ content: "OK" }, "stop"),
			{ choices: [], usage: { completion_tokens: 3 } },
			"[DONE]",
		);
		res.end();
	});
	const usage: Usage[] = [];
	const provider = createProvider(fixture.local, {
		onUsage: (value) => usage.push(value),
	});
	await collect(provider(turn, signal));
	assert.deepEqual(usage, [
		{ purpose: "conversation", inputTokens: 7, outputTokens: 3, cost: 0 },
	]);
});

test("a response is checked as a complete batch against the advertised schema", async (t) => {
	const proposal = (
		id: string,
		args: string,
		index?: number,
		name = call.name,
	) => ({ id, index, type: "function", function: { name, arguments: args } });
	const good = proposal("first", '{"order":218}');
	const invalid = [
		[proposal("first", '{"or', 0), proposal("first", 'der":218}', 0, "")],
		[good, proposal("second", '{"order":"218"}')],
		[good, proposal("second", "{}")],
		[good, proposal("first", '{"order":218}')],
		[good, proposal("second", '{"order":218}', 0)],
		[proposal("first", '{"order":218}', 1)],
		[{ ...good, type: undefined }],
		[{ ...good, function: { name: call.name } }],
	];
	const fixture = await endpoint(t, (res, index) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				choices: [
					{
						index: 0,
						finish_reason: "tool_calls",
						message: {
							role: "assistant",
							tool_calls: invalid[index] ?? [good],
						},
					},
				],
			}),
		);
	});
	const model = createProvider(fixture.local);
	for (const _ of invalid)
		await assert.rejects(collect(model(turn, signal)), { code: "arguments" });
	assert.deepEqual(await collect(model(turn, signal)), [
		{ kind: "calls", calls: [{ ...call, id: "first" }] },
	]);
});

test("normalizing split control sequences cannot reconstruct a credential", async (t) => {
	const parts = ["\u001b[0m", "\u0000", "\u200b", "\r\n"];
	const fixture = await endpoint(t, (res, index) => {
		const value = secret.slice(0, 6) + parts[index] + secret.slice(6);
		sse(
			res,
			...Array.from(value, (content) => chunk({ content })),
			chunk({}, "stop"),
			"[DONE]",
		);
		res.end();
	});
	const model = createProvider(fixture.hosted, { env });
	for (const _ of parts) {
		const seen: string[] = [];
		await assert.rejects(
			async () => {
				for await (const reply of model(turn, signal))
					if (reply.kind !== "calls") seen.push(reply.text);
			},
			{ code: "private" },
		);
		assert.deepEqual(seen, []);
	}
});

test("tool arguments and IDs cannot reconstruct credentials after display normalization", async (t) => {
	const value = `${secret.slice(0, 7)}\u001b[0m${secret.slice(7)}`;
	const fixture = await endpoint(t, (res, i) => {
		sse(
			res,
			chunk(
				{
					tool_calls: [
						{
							index: 0,
							id: i === 0 ? value : "normal",
							type: "function",
							function: {
								name: call.name,
								arguments: JSON.stringify({
									order: 218,
									nested: i === 1 ? { [value]: "x" } : [value],
								}),
							},
						},
					],
				},
				"tool_calls",
			),
			"[DONE]",
		);
		res.end();
	});
	for (let i = 0; i < 3; i++)
		await assert.rejects(
			collect(createProvider(fixture.hosted, { env })(turn, signal)),
			{ code: "private" },
		);
});

test("a short summary leaves room for recent exchanges without reducing the output budget", async (t) => {
	const fixture = await endpoint(t, (res) => {
		sse(res, chunk({ content: "Earlier orders." }, "stop"), stats, "[DONE]");
		res.end();
	});
	const config = { ...fixture.local, contextTokens: 512, outputTokens: 256 };
	const history: ModelContext["messages"] = [
		{ role: "user", content: "Find the June shipment." },
		{ role: "assistant", content: "Earlier order records. ".repeat(80) },
		{ role: "user", content: "Use Moss instead. Read only." },
		{ role: "assistant", content: "Moss ships June 18." },
		{ role: "user", content: "Which month?" },
		{ role: "assistant", content: "June." },
	];
	const model = createProvider(config, { history });
	await collect(model({ ...turn, tools: [], instructions: "" }, signal));
	assert.ok(fixture.requests.length > 1);
	for (const { body } of fixture.requests) {
		const messages = body.messages as { content: string }[];
		const size = messages.reduce(
			(sum, item) => sum + 8 + Math.ceil(item.content.length / 4),
			0,
		);
		assert.equal(body.max_tokens, config.outputTokens);
		assert.ok(size + config.outputTokens <= config.contextTokens);
	}
	const last = fixture.requests.at(-1)?.body
		.messages as ModelContext["messages"];
	assert.deepEqual(last.slice(-5, -1), history.slice(-4));
});

for (const route of ["local", "hosted", "responses"] as const) {
	test(
		route +
			" budgets history, attachments, schemas and active messages before posting",
		async (t) => {
			const fixture = await endpoint(t, (res) => {
				if (route === "responses") {
					const event = completed(responseText("Order 218."));
					sse(res, {
						...event,
						response: { ...event.response, usage: responseUsage },
					});
				} else
					sse(res, chunk({ content: "Order 218." }, "stop"), stats, "[DONE]");
				res.end();
			});
			const field = route === "responses" ? "input" : "messages";
			const config = {
				...(route === "responses"
					? { ...fixture.hosted, ...responseOptions }
					: fixture[route]),
				contextTokens: 128,
				outputTokens: 32,
			};
			const plain = { ...turn, tools: [], instructions: "" };
			const long = Array.from(
				{ length: 100 },
				(_, i) => `${String(i).padStart(3, "0")} 0123456789ab`,
			).join("\n");
			const history: ModelContext["messages"] = [
				{ role: "user", content: "Order 218" },
				{ role: "assistant", content: long },
			];
			const usage: Usage[] = [];
			const model = createProvider(config, {
				env,
				history,
				onUsage: (event) => usage.push(event),
			});
			const replies = await collect(model(plain, signal));
			assert.equal(replies.at(-1)?.kind, "candidate");
			assert.equal(usage.at(-1)?.purpose, "conversation");
			assert.ok(
				usage.filter((event) => event.purpose === "compaction").length > 1,
			);
			assert.equal(usage.length, fixture.requests.length);
			const last = fixture.requests.at(-1)?.body[field] as {
				content: string;
			}[];
			assert.match(JSON.stringify(last), /Order 218/);
			assert.equal(last.at(-1)?.content, plain.input);
			assert.equal(history[1].content, long);
			for (const [index, { body, path }] of fixture.requests.entries()) {
				const messages = body[field] as { content: string }[];
				assert.equal(body.model, config.model);
				if (route === "responses") {
					assert.equal(path, "/v1/responses");
					assert.equal(body.max_output_tokens, config.outputTokens);
					assert.equal(body.store, false);
					assert.deepEqual(body.reasoning, { effort: "medium" });
				}
				assert.ok(
					messages.reduce(
						(sum, m) => sum + 8 + Math.ceil(m.content.length / 4),
						0,
					) <= 96,
				);
				if (index < fixture.requests.length - 1)
					assert.equal(body.tools, undefined);
			}
			const count = fixture.requests.length;
			const tooLarge = createProvider(config, {
				env,
				history,
				context: "read this line".repeat(800),
			});
			await assert.rejects(collect(tooLarge(plain, signal)), {
				code: "context",
			});
			const active = createProvider(config, { env });
			await assert.rejects(
				collect(
					active(
						{ ...turn, tools: [{ ...turn.tools[0], description: long }] },
						signal,
					),
				),
				{ code: "context" },
			);
			for (const purpose of ["conversation", "compaction"] as const) {
				await assert.rejects(
					collect(
						active(plain, signal, {
							...budget,
							purpose,
							toolChoice: "none",
							messages: [{ role: "system", content: long }],
						}),
					),
					{ code: "context" },
				);
			}
			assert.equal(fixture.requests.length, count);
		},
	);
}

for (const route of ["local", "hosted"] as const) {
	test(
		route +
			" rejects ambiguous response fields before dispatch in both formats",
		async (t) => {
			const changes = [
				['"arguments":', '"arguments":"{\\"order\\":219}","arguments":'],
				['"arguments":', '"\\u0061rguments":"{}","arguments":'],
				['"finish_reason":', '"finish_reason":"length","finish_reason":'],
				[
					'"finish_reason":"tool_calls"',
					'"finish_reason":"tool_calls","finish_reason":"length"',
				],
				['"choices":', '"choices":[],"choices":'],
				['"name":', '"name":"hold","name":'],
				['"tool_calls":', '"tool_calls":[],"tool_calls":'],
				['"index":', '"index":3,"index":'],
				['"index":0', '"index":1e-9000'],
				['"index":0', '"index":null'],
				['"tool_calls":[{"index":0', '"tool_calls":[{"index":-1e-9000'],
				['"id":', '"id":"second","id":'],
			];
			const fixture = await endpoint(t, (res, i) => {
				const stream = i >= changes.length;
				const data = JSON.stringify({
					choices: [
						{
							index: 0,
							[stream ? "delta" : "message"]: {
								role: "assistant",
								tool_calls: [
									{
										index: 0,
										id: call.id,
										type: "function",
										function: { name: call.name, arguments: '{"order":218}' },
									},
								],
							},
							finish_reason: "tool_calls",
						},
					],
				});
				const [from, to] = changes[i % changes.length];
				const ambiguous = data.replace(from, to);
				if (stream) sse(res, ambiguous, "[DONE]");
				else
					res
						.writeHead(200, { "content-type": "application/json" })
						.write(ambiguous);
				res.end();
			});
			const provider = createProvider(fixture[route], { env });
			for (let i = 0; i < changes.length * 2; i++)
				await assert.rejects(collect(provider(turn, signal)), {
					code: "invalid",
				});
			assert.equal(fixture.requests.length, changes.length * 2);
		},
	);
}

function proposed(args: string) {
	return {
		index: 0,
		id: call.id,
		type: "function",
		function: { name: call.name, arguments: args },
	};
}

function reply(
	res: ServerResponse,
	format: "json" | "stream",
	tools: unknown,
	finish = "tool_calls",
	extra: object = {},
) {
	const message = { role: "assistant", tool_calls: tools, ...extra };
	if (format === "stream")
		sse(res, chunk(message), chunk({}, finish), stats, "[DONE]");
	else
		res.writeHead(200, { "content-type": "application/json" }).write(
			JSON.stringify({
				choices: [{ index: 0, message, finish_reason: finish }],
				usage: stats.usage,
			}),
		);
	res.end();
}

for (const route of ["local", "hosted"] as const) {
	for (const format of ["json", "stream"] as const) {
		const label = `${route} ${format}`;
		test(`${label} preserves decimal identities through the tool contract`, async (t) => {
			const invalid = [
				"9007199254740993",
				"9.007199254740993e15",
				"218.000000000000001",
				"218000000000000001E-15",
				"-9007199254740993.0",
				"1000000000000000100",
				"1000000000000000128",
				"1e-9999",
				"-1e-9999",
				"1e9999",
			].map((n) => `{"order":${n}}`);
			invalid.push('{"order":218,"nested":[{"x":0.10000000000000001}]}');
			const valid =
				'{"order":2.1800E+002,"nested":[0.1,-0,1.000e-7,1e21,0.125,-1.35e+02,9.007199254740992e15,"9007199254740993"]}';
			const fixture = await endpoint(t, (res, index) =>
				reply(res, format, [proposed(invalid[index] ?? valid)]),
			);
			const model = createProvider(fixture[route], { env });
			for (const raw of invalid)
				await assert.rejects(
					collect(model(turn, signal)),
					{ code: "arguments" },
					raw,
				);
			assert.deepEqual(await collect(model(turn, signal)), [
				{
					kind: "calls",
					calls: [
						{
							...call,
							arguments: {
								order: 218,
								nested: [
									0.1,
									0,
									1e-7,
									1e21,
									0.125,
									-135,
									2 ** 53,
									"9007199254740993",
								],
							},
						},
					],
				},
			]);
		});
		test(`${label} checks supplied call fields before handing off the batch`, async (t) => {
			const good = proposed('{"order":218}');
			const invalid = [
				{ type: "" },
				{ type: " " },
				{ type: 42 },
				{ type: null },
				{ id: " " },
				{ id: 0 },
				{ id: null },
				{ id: false },
				{ type: false },
				{ index: null },
				{ index: false },
				{ index: "0" },
				{ index: 0.5 },
				{ function: null },
				{ function: [] },
				{ function: { name: 1, arguments: "{}" } },
				{ function: { name: call.name, arguments: { order: 218 } } },
				{ function: { name: "", arguments: "{}" } },
			];
			const fixture = await endpoint(t, (res, index) => {
				if (index < invalid.length)
					return reply(res, format, [{ ...good, ...invalid[index] }]);
				if (index === invalid.length)
					return reply(res, format, [good], "tool_calls", { role: "" });
				if (index === invalid.length + 1)
					return reply(res, format, [good], "tool_calls", {
						function_call: false,
					});
				return reply(res, format, [{ ...good, type: "custom" }]);
			});
			const model = createProvider(fixture[route], { env });
			for (const fields of invalid)
				await assert.rejects(
					collect(model(turn, signal)),
					{ code: "arguments" },
					JSON.stringify(fields),
				);
			for (const code of ["invalid", "tools", "tools"])
				await assert.rejects(collect(model(turn, signal)), { code });
		});
		test(`${label} reports a length cutoff before interpreting an unfinished proposal`, async (t) => {
			const cases = [
				[proposed('{"or')],
				[{ index: 0, function: { arguments: [] } }],
				{ index: 0 },
				[{ index: 0, type: "", function: null }],
				[proposed('{"order":218}')],
				undefined,
			];
			const fixture = await endpoint(t, (res, index) =>
				reply(
					res,
					format,
					cases[index],
					"length",
					cases[index] ? {} : { function_call: { arguments: '{"or' } },
				),
			);
			const usage: Usage[] = [];
			const model = createProvider(fixture[route], {
				env,
				onUsage: (u) => usage.push(u),
			});
			for (const _ of cases)
				await assert.rejects(collect(model(turn, signal)), {
					code: "truncated",
				});
			assert.deepEqual(
				usage.map((u) => u.totalTokens),
				cases.map(() => 62),
			);
		});
	}
}

test("streaming accepts split exponent notation but cannot replace a supplied type with an empty value", async (t) => {
	const fixture = await endpoint(t, (res, index) => {
		sse(
			res,
			chunk({ tool_calls: [proposed('{"order":2.180e')] }),
			chunk(
				{
					tool_calls: [
						{
							index: 0,
							...(index === 0 ? { type: "" } : {}),
							function: { arguments: "+2}" },
						},
					],
				},
				"tool_calls",
			),
			"[DONE]",
		);
		res.end();
	});
	const model = createProvider(fixture.local);
	await assert.rejects(collect(model(turn, signal)), { code: "arguments" });
	assert.deepEqual(await collect(model(turn, signal)), [
		{ kind: "calls", calls: [call] },
	]);
});

const responseOptions = {
	api: "responses" as const,
	reasoningEffort: "medium" as const,
	store: false,
};
const thinking = {
	type: "reasoning",
	id: "rs_one",
	summary: [],
	encrypted_content: "opaque-state",
};
const lookup = {
	type: "function_call",
	id: "fc_one",
	call_id: call.id,
	name: call.name,
	arguments: '{"order": 218}',
	status: "completed",
};
const responseUsage = {
	input_tokens: 54,
	input_tokens_details: { cached_tokens: 4, cache_write_tokens: 0 },
	output_tokens: 13,
	output_tokens_details: { reasoning_tokens: 6 },
	total_tokens: 67,
};
function responseText(text: string, phase = "final_answer") {
	return {
		type: "message",
		role: "assistant",
		status: "completed",
		phase,
		content: [{ type: "output_text", text, annotations: [] }],
	};
}
function completed(...output: unknown[]) {
	return {
		type: "response.completed",
		response: { status: "completed", output },
	};
}

test("Responses replays ordered encrypted tool context after restart and reports only supplied usage", async (t) => {
	const preface = responseText("Looking.", "commentary");
	const fixture = await endpoint(t, (res, i) => {
		if (!i) {
			const event = completed(
				{ ...thinking, content: [{ text: "private chain" }] },
				preface,
				{ ...lookup, async_: false },
			);
			sse(
				res,
				{ type: "response.created", response: { status: "in_progress" } },
				{ type: "response.output_text.delta", delta: "Looking." },
				{ type: "response.function_call_arguments.delta", delta: '{"or' },
				{ type: "response.function_call_arguments.delta", delta: 'der": 218}' },
				{ ...event, response: { ...event.response, usage: responseUsage } },
			);
		} else {
			sse(
				res,
				{ type: "response.output_text.delta", delta: "May " },
				{ type: "response.output_text.delta", delta: "12 🔎" },
				completed(responseText("May 12 🔎")),
			);
		}
		res.end();
	});
	const usage: Usage[] = [];
	const open = () =>
		createProvider(
			{ ...fixture.hosted, ...responseOptions },
			{
				env,
				onUsage: (u) => usage.push(u),
			},
		);
	const messages: ModelContext["messages"] = [
		{ role: "system", content: turn.instructions },
		{ role: "user", content: turn.input },
	];
	const context: ModelContext = {
		...budget,
		purpose: "conversation",
		toolChoice: "auto",
		messages,
	};
	const proposal = await collect(open()(turn, signal, context));
	const reply = proposal.at(-1);
	assert.equal(reply?.kind, "calls");
	assert.deepEqual(reply.calls, [call]);
	assert.ok(reply.reasoning);
	assert.doesNotMatch(JSON.stringify(proposal), /private chain/);
	const result = {
		runId: turn.runId,
		call,
		outcome: { kind: "value" as const, value: "May 12" },
	};
	const followup = await collect(
		open()({ ...turn, results: [result] }, signal, {
			...context,
			messages: [
				...messages,
				{
					role: "assistant",
					content: "",
					calls: reply.calls,
					reasoning: reply.reasoning,
				},
				{ role: "tool", content: result.outcome.value, callId: call.id },
			],
		}),
	);
	assert.deepEqual(followup, [
		{ kind: "progress", text: "May " },
		{ kind: "progress", text: "12 🔎" },
		{ kind: "candidate", text: "May 12 🔎" },
	]);
	assert.deepEqual(usage, [
		{
			purpose: "conversation",
			inputTokens: 54,
			outputTokens: 13,
			totalTokens: 67,
			cachedTokens: 4,
			cacheWriteTokens: 0,
			uncachedTokens: 50,
			reasoningTokens: 6,
		},
	]);
	assert.equal(fixture.requests.length, 2);
	for (const { body, path, auth } of fixture.requests) {
		assert.equal(auth, `Bearer ${secret}`);
		assert.equal(path, "/v1/responses");
		assert.equal(body.model, fixture.hosted.model);
		assert.deepEqual(body.reasoning, { effort: "medium" });
		assert.equal(body.store, false);
		assert.equal(body.stream, true);
		assert.equal(body.max_output_tokens, budget.outputTokens);
		assert.deepEqual(body.tools, [
			{
				type: "function",
				name: call.name,
				description: turn.tools[0].description,
				parameters: turn.tools[0].schema,
				strict: false,
			},
		]);
		assert.doesNotMatch(
			JSON.stringify(body),
			/messages|tool_calls|previous_response_id|stream_options|private chain|async_|test-value-only/,
		);
	}
	assert.deepEqual(fixture.requests[0].body.input, messages);
	assert.deepEqual(fixture.requests[1].body.input, [
		...messages,
		thinking,
		preface,
		lookup,
		{ type: "function_call_output", call_id: call.id, output: "May 12" },
	]);
});

test("Responses waits for a complete result, validates the full batch and fails without fallback", async (t) => {
	const cases: [string, unknown][] = [
		["interrupted", { type: "response.output_item.done", item: lookup }],
		[
			"truncated",
			{
				type: "response.incomplete",
				response: {
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
					output: [lookup],
					usage: responseUsage,
				},
			},
		],
		[
			"rejected",
			{
				type: "response.failed",
				response: { status: "failed", error: { message: secret } },
			},
		],
		[
			"credentials",
			{ type: "error", code: "invalid_api_key", message: secret },
		],
		[
			"rejected",
			completed({
				...responseText(""),
				content: [{ type: "refusal", refusal: secret }],
			}),
		],
		["arguments", completed(lookup, lookup)],
		[
			"arguments",
			completed({ ...lookup, arguments: '{"order":218.000000000000001}' }),
		],
		[
			"arguments",
			completed({ ...lookup, arguments: '{"order":218,"order":219}' }),
		],
		["tools", completed({ ...lookup, name: "other" })],
		["private", completed(responseText(secret))],
		["private", completed({ ...thinking, encrypted_content: secret }, lookup)],
	];
	const fixture = await endpoint(t, (res, index) => {
		sse(res, cases[index][1], "[DONE]");
		res.end();
	});
	const usage: Usage[] = [];
	const model = createProvider(
		{ ...fixture.hosted, ...responseOptions },
		{ env, onUsage: (u) => usage.push(u) },
	);
	for (const [code] of cases) {
		await assert.rejects(collect(model(turn, signal)), { code });
	}
	assert.equal(fixture.requests.length, cases.length);
	assert.ok(fixture.requests.every((req) => req.path === "/v1/responses"));
	assert.equal(usage.length, 1);
	assert.equal(usage[0].reasoningTokens, 6);
});

test("Responses keeps summaries tool-free, honors omitted effort and stops during streaming", async (t) => {
	const closed = Promise.withResolvers<void>();
	const fixture = await endpoint(t, (res, i) => {
		const progress = { type: "response.output_text.delta", delta: "Checking." };
		if (i) {
			res.once("close", closed.resolve);
			sse(res, progress);
			return;
		}
		sse(
			res,
			progress,
			completed(
				responseText("Checking.", "commentary"),
				responseText("Ready."),
			),
		);
		res.end();
	});
	const selected = { ...fixture.hosted, api: "responses" as const };
	const model = createProvider(selected, { env });
	const summary = await collect(
		model(turn, signal, {
			...budget,
			purpose: "compaction",
			toolChoice: "none",
			messages: [{ role: "user", content: "Summarize." }],
		}),
	);
	assert.deepEqual(summary, [{ kind: "candidate", text: "Ready." }]);
	const body = fixture.requests[0].body;
	assert.equal(body.tools, undefined);
	assert.equal(body.reasoning, undefined);
	assert.equal(body.store, false);
	const stop = new AbortController();
	const iterator = model(turn, stop.signal)[Symbol.asyncIterator]();
	assert.deepEqual((await iterator.next()).value, {
		kind: "progress",
		text: "Checking.",
	});
	stop.abort();
	await assert.rejects(iterator.next(), { name: "AbortError" });
	await closed.promise;
	assert.equal(fixture.requests.length, 2);
});
