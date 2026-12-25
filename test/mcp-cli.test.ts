import assert from "node:assert/strict";
import { once } from "node:events";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runHost } from "../src/host.ts";
import { createHarness, type ToolCall } from "../src/index.ts";
import { mcpAction } from "../src/mcp-actions.ts";
import { mcpSettings } from "../src/mcp-settings.ts";
import {
	connectServer,
	mcpReceipts,
	mcpTools,
	testOperation,
	type McpOptions,
} from "../src/mcp-tools.ts";
import { resultFor } from "../src/output.ts";
import { createToolAccess, createToolPolicy } from "../src/permissions.ts";
import { openSession } from "../src/sessions.ts";
import { createToolSettings } from "../src/tool-settings.ts";
import { createRecoverableDispatcher } from "../src/tools.ts";

function studio(t: TestContext, mode = "success") {
	const directory = mkdtempSync(join(tmpdir(), "theseus mcp "));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const log = join(directory, "studio.log");
	const command = [
		process.execPath,
		fileURLToPath(new URL("./mcp-cli-server.mjs", import.meta.url)),
		mode,
		log,
	];
	const endpoint = { command };
	const records = () =>
		readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	const calls = () =>
		records().filter((record) => record.method === "tools/call");
	const scope = { directory, project: directory };
	const saved = mcpSettings(scope);
	const prompts: string[] = [];
	const signal = AbortSignal.timeout(15000);
	const options: McpOptions = {
		...scope,
		verify({ structuredContent }, { call }) {
			const entry = records().findLast((record) => record.stamps);
			if (
				entry &&
				entry.callId === calls().at(-1)?.id &&
				structuredContent &&
				typeof structuredContent === "object" &&
				"mark" in structuredContent &&
				"color" in structuredContent &&
				entry.stamps.at(-1).color === call.arguments.color &&
				entry.stamps.at(-1).mark === structuredContent?.mark &&
				typeof structuredContent?.mark === "string" &&
				structuredContent.color === call.arguments.color
			)
				return { kind: "effect", receipt: { mark: structuredContent.mark } };
		},
		approve(_request, _signal, label) {
			prompts.push(label);
			return true;
		},
	};
	const connect = (label = "art") =>
		connectServer(options, label, endpoint, signal);
	const invoke = (
		args: ToolCall["arguments"] = { color: "teal" },
		active = signal,
	) => testOperation(options, "art", "stamp", args, active);
	return {
		options,
		scope,
		endpoint,
		records,
		calls,
		saved,
		prompts,
		signal,
		connect,
		invoke,
	};
}

test("stdio inspection walks every page and a deliberate test checks one stamp without a model", async (t) => {
	const f = studio(t);
	const { server, tools } = await f.connect();
	assert.equal(server.name, "studio");
	assert.deepEqual(
		tools.map((tool) => tool.name),
		["other", "stamp"],
	);
	assert.deepEqual(tools[1].schema.required, ["color"]);
	assert.equal(f.calls().length, 0);
	assert.equal(f.records().at(-1).closed, true);
	assert.deepEqual(mcpTools(f.options), []);
	assert.equal(
		(await f.invoke({ color: "teal", extra: true })).status,
		"invalid",
	);
	assert.equal(f.calls().length, 0);
	assert.deepEqual(f.prompts, []);
	const report = await f.invoke();
	assert.equal(report.status, "complete");
	const result = report.results[0];
	assert.equal(result.outcome.kind, "effect");
	assert.equal(f.prompts.length, 1);
	assert.match(f.prompts[0], /art.*stamp.*teal/s);
	const [call] = f.calls();
	assert.equal(f.calls().length, 1);
	assert.equal(call.params.name, "stamp");
	assert.deepEqual(call.params.arguments, { color: "teal" });
	assert.equal(
		result.outcome.receipt.mark,
		f.records().find((entry) => entry.stamps).stamps[0].mark,
	);
	assert.equal(f.records().at(-1).closed, true);
	f.saved.remove(server);
	assert.equal(f.saved.list().length, 0);
	assert.deepEqual(mcpSettings(f.scope).read(result), result);
	assert.doesNotMatch(JSON.stringify(report), /Private|stderr/);
});

test("removed operations retain only the original receipt within its project and host", async (t) => {
	const f = studio(t);
	const { server, tools } = await f.connect();
	const selected = f.saved.select(server, tools[1], true);
	const result = (await f.invoke()).results[0];
	assert.equal(result.outcome.kind, "effect");
	f.saved.remove(selected);
	const before = f.records();
	const policy = createToolPolicy({
		settings: createToolSettings(f.scope),
		tools: () => mcpTools(f.options),
		archived: (request) => mcpReceipts(f.scope, request),
	});
	assert.deepEqual(policy.handlers(), []);
	assert.deepEqual(policy.inventory(), []);
	assert.deepEqual(await policy.read(result, f.signal), result);
	assert.equal(await policy.verifyResult(result), true);
	assert.equal(
		await policy.verifyResult({
			...result,
			outcome: { kind: "effect", receipt: { mark: "other" } },
		}),
		false,
	);
	for (const wrong of [
		{ ...result, runId: "other" },
		{ ...result, call: { ...result.call, id: "other" } },
		{ ...result, call: { ...result.call, name: "mcp/other/stamp" } },
		{ ...result, call: { ...result.call, name: "mcp/art/other" } },
		{ ...result, call: { ...result.call, arguments: { color: "gold" } } },
	]) {
		assert.equal(await policy.read(wrong, f.signal), undefined);
		assert.equal(await policy.verifyResult(wrong), false);
	}
	for (const scope of [
		{ ...f.scope, host: "other" },
		{ ...f.scope, project: process.cwd() },
	])
		assert.equal(mcpReceipts(scope, result)?.read(result), undefined);
	assert.equal(
		mcpReceipts(f.scope, {
			...result,
			call: { ...result.call, name: "stamp" },
		}),
		undefined,
	);
	assert.deepEqual(f.saved.list(true), []);
	assert.deepEqual(f.records(), before);
});

test("denial, revocation, replacement and removal while waiting prevent dispatch", async (t) => {
	const f = studio(t);
	const { server, tools } = await f.connect();
	const selected = f.saved.select(server, tools[1], true);
	const [bound] = mcpTools(f.options);
	const name = bound.handler.tool.name;
	f.options.approve = () => false;
	assert.equal((await f.invoke()).results[0].outcome.kind, "denied");
	f.options.approve = () => undefined;
	assert.equal((await f.invoke()).status, "needs_approval");
	const settings = createToolSettings(f.scope);
	f.options.approve = () => {
		settings.change(name, settings.read(name), { mode: "revoke" });
		return true;
	};
	assert.equal((await f.invoke()).results[0].outcome.kind, "denied");
	settings.change(name, settings.read(name), { mode: "default" });
	f.options.approve = async () => {
		f.saved.remove(selected);
		await f.connect();
		return true;
	};
	assert.equal((await f.invoke()).results[0].outcome.kind, "denied");
	assert.equal(bound.access(), "denied");
	f.saved.remove(f.saved.list()[0]);
	await assert.rejects(f.invoke(), /unavailable/i);
	assert.deepEqual(f.calls(), []);
});

for (const [mode, expected] of [
	["wrong-color", "missing"],
	["disconnect", "missing"],
	["reject", "failed"],
	["changed", "unavailable"],
] as const) {
	test(`stdio handles ${mode} without leaking or retrying a reply`, async (t) => {
		const f = studio(t, mode);
		await f.connect();
		const report = await f.invoke();
		assert.doesNotMatch(JSON.stringify(report), /Private|gold/);
		if (expected === "unavailable") {
			assert.match(JSON.stringify(report), /unavailable/i);
			assert.equal(f.calls().length, 0);
		} else {
			assert.equal(report.results[0]?.outcome.kind ?? report.status, expected);
			assert.equal(f.calls().length, 1);
		}
		assert.equal(f.records().at(-1).closed, true);
	});
}

async function loopback(t: TestContext) {
	const f = studio(t);
	const calls: Array<{
		path: string;
		name: string;
		arguments: ToolCall["arguments"];
	}> = [];
	const marks: string[] = [];
	const sessions = new Set<string>();
	const started = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	const secret: string = crypto.randomUUID();
	const state = {
		changed: false,
		failed: false,
		wait: false,
		lost: false,
		leak: false,
	};
	const server = createServer(async (request, response) => {
		if (request.headers.authorization !== `Bearer ${secret}`)
			return response.writeHead(401).end("Private credentials");
		if (request.method === "DELETE") {
			sessions.delete(String(request.headers["mcp-session-id"]));
			return response.writeHead(204).end();
		}
		if (request.method !== "POST") return response.writeHead(405).end();
		const { id, method, params } = JSON.parse(await text(request));
		function send(result: object) {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
		}
		if (method === "initialize") {
			const session = crypto.randomUUID();
			sessions.add(session);
			response.setHeader("mcp-session-id", session);
			return send({
				serverInfo: { name: "studio", version: "1" },
				protocolVersion: "2025-11-25",
				capabilities: { tools: {} },
			});
		}
		if (method === "tools/list") {
			const tool = {
				name: "stamp",
				description: state.leak ? secret : "Stamp a canvas.",
				inputSchema: {
					type: "object",
					$defs: {
						hidden: { type: "string", writeOnly: true },
						detail: {
							type: "object",
							properties: {
								public: { type: "string" },
								values: {
									type: "array",
									items: { $ref: "#/$defs/hidden" },
								},
							},
						},
					},
					properties: {
						color: { type: "string" },
						notes: {
							type: "array",
							items: { type: "string", description: "Sensitive detail" },
						},
						entries: {
							type: "array",
							items: { $ref: "#/$defs/hidden" },
						},
						details: { type: "array", items: { $ref: "#/$defs/detail" } },
						pair: {
							type: "array",
							prefixItems: [
								{ type: "string" },
								{ allOf: [{ $ref: "#/$defs/hidden" }] },
							],
							minItems: 2,
							maxItems: 2,
						},
						layers: {
							type: "array",
							items: {
								type: "object",
								properties: {
									label: { type: "string", writeOnly: true },
									cookie: { type: "string" },
									note: { description: "Sensitive detail", type: "string" },
								},
							},
						},
					},
					required: ["color"],
					additionalProperties: false,
				},
				annotations: { destructiveHint: state.changed },
			};
			return params?.cursor === "two"
				? send({ tools: [tool] })
				: send({ tools: [{ ...tool, name: "palette" }], nextCursor: "two" });
		}
		if (method !== "tools/call") return response.writeHead(202).end();
		calls.push({
			path: request.url ?? "",
			name: params.name,
			arguments: params.arguments,
		});
		started.resolve();
		if (state.wait) {
			response.on("close", closed.resolve);
			return;
		}
		if (state.failed)
			return send({
				isError: true,
				content: [{ type: "text", text: "Private error" }],
			});
		const mark = crypto.randomUUID();
		marks.push(mark);
		if (state.lost) return response.destroy();
		return send({
			content: [{ type: "text", text: "Private response" }],
			structuredContent: { color: params.arguments.color, mark, token: secret },
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const { options } = f;
	const env = { STUDIO_CREDENTIAL: secret };
	options.env = env;
	options.verify = ({ structuredContent }, { call }) => {
		if (
			!structuredContent ||
			typeof structuredContent !== "object" ||
			!("mark" in structuredContent) ||
			!("color" in structuredContent) ||
			typeof structuredContent.mark !== "string" ||
			structuredContent.color !== call.arguments.color ||
			!marks.includes(structuredContent.mark)
		)
			return;
		return { kind: "effect", receipt: { mark: structuredContent.mark } };
	};
	const connect = async (label = "art") => {
		const endpoint = {
			url: `http://127.0.0.1:${address.port}/${label}`,
			keyEnv: "STUDIO_CREDENTIAL",
		};
		const { server, tools } = await connectServer(
			options,
			label,
			endpoint,
			f.signal,
		);
		const operation = tools.find((tool) => tool.name === "stamp");
		assert.ok(operation);
		f.saved.select(server, operation, true);
	};
	return {
		...f,
		state,
		calls,
		marks,
		sessions,
		env,
		secret,
		connect,
		started,
		closed,
	};
}

test("loopback authentication and definition changes stop stale grants before a write", async (t) => {
	const f = await loopback(t);
	f.env.STUDIO_CREDENTIAL = "incorrect";
	await assert.rejects(f.connect(), (error: Error) => {
		assert.doesNotMatch(error.message, /incorrect|Private/);
		return /denied/i.test(error.message);
	});
	assert.deepEqual(f.saved.list(), []);
	f.env.STUDIO_CREDENTIAL = f.secret;
	f.state.leak = true;
	await assert.rejects(f.connect(), /credential/);
	assert.deepEqual(f.saved.list(), []);
	f.state.leak = false;
	await f.connect();
	f.options.approve = () => {
		f.state.changed = true;
		return true;
	};
	const unavailable = await f.invoke();
	const diagnostic = resultFor({ results: unavailable.results, expected: [] });
	assert.equal(diagnostic.outcome, "failed");
	assert.match(diagnostic.message, /unavailable.*\/mcp/);
	const forged = structuredClone(unavailable.results);
	forged[0].outcome = { kind: "failed", reason: "Private failure" };
	assert.doesNotMatch(
		JSON.stringify(resultFor({ results: forged, expected: [] })),
		/Private/,
	);
	assert.equal(f.calls.length, 0);
	assert.equal(f.sessions.size, 0);
	f.options.approve = () => true;
	f.state.changed = false;
	f.state.failed = true;
	const failed = await f.invoke();
	assert.equal(failed.results[0].outcome.kind, "failed");
	assert.equal(f.calls.length, 1);
	assert.equal(f.sessions.size, 0);
	assert.doesNotMatch(JSON.stringify(failed), /Private/);
	assert.ok(!JSON.stringify([f.saved.list(), failed]).includes(f.secret));
	assert.ok(
		!readFileSync(join(f.scope.directory, "mcp.sqlite")).includes(f.secret),
	);
});

test("stop releases the HTTP request and server session", async (t) => {
	const f = await loopback(t);
	await f.connect();
	f.state.wait = true;
	const stop = new AbortController();
	const waiting = f.invoke(undefined, AbortSignal.any([f.signal, stop.signal]));
	await f.started.promise;
	stop.abort();
	assert.equal((await waiting).status, "cancelled");
	await f.closed.promise;
	assert.equal(f.sessions.size, 0);
	assert.equal(f.calls.length, 1);
});

async function scripted(
	options: McpOptions,
	title: string,
	modelInputs: string[],
	sessionId?: string,
) {
	const session = openSession({ ...options, id: sessionId });
	try {
		const tools = mcpTools(options);
		const selected = tools.find((entry) => entry.title === title);
		assert.ok(selected);
		tools.push({
			...selected,
			title: "Local stamp",
			handler: {
				...selected.handler,
				tool: { ...selected.handler.tool, name: "stamp" },
				execute() {
					assert.fail("Local namesake was dispatched.");
				},
			},
		});
		const access = createToolAccess({
			...session,
			settings: createToolSettings(options),
			tools: () => tools,
			approve: options.approve,
		});
		const host = {
			store: session.store,
			journal: session.journal,
			dispatcher: createRecoverableDispatcher(access),
			harness: createHarness({
				...access,
				async *model(turn) {
					modelInputs.push(JSON.stringify(turn));
					if (!turn.results.length) {
						yield {
							kind: "calls",
							calls: [
								{
									id: "one",
									name: selected.handler.tool.name,
									arguments: { color: "teal" },
								},
							],
						};
					} else {
						yield {
							kind: "candidate",
							text:
								turn.results[0].outcome.kind === "effect"
									? "Stamped."
									: "No stamp confirmed.",
						};
					}
				},
			}),
		};
		const request = sessionId
			? await session.resume(host)
			: await session.start("Stamp teal", host);
		const result = await runHost(host, request, {
			onEvent: session.observe,
			signal: AbortSignal.timeout(15000),
		});
		return { id: session.id, result, state: await session.current(host) };
	} finally {
		session.close();
	}
}

test("direct, interactive and preauthorized scripted calls use the intended server and only verified evidence", async (t) => {
	const f = await loopback(t);
	await f.connect();
	await f.connect("second");
	const direct = (await f.invoke()).results[0];
	const inputs: string[] = [];
	const interactive = await scripted(f.options, "art / stamp", inputs);
	assert.equal(interactive.result.kind, "candidate");
	assert.equal(interactive.result.text, "Stamped.");
	assert.equal(f.prompts.length, 2);
	f.options.approve = () => undefined;
	const pending = await scripted(f.options, "second / stamp", inputs);
	assert.equal(pending.result.kind, "pending");
	assert.equal(pending.result.report.status, "needs_approval");
	assert.equal(f.calls.length, 2);
	f.options.access = (target, request) =>
		target.label === "second" &&
		target.operation === "stamp" &&
		request?.call.arguments.color === "teal"
			? "allowed"
			: "ask";
	const script = await scripted(
		f.options,
		"second / stamp",
		inputs,
		pending.id,
	);
	assert.equal(script.result.kind, "candidate");
	assert.equal(script.result.text, "Stamped.");
	assert.deepEqual(
		f.calls,
		["/art", "/art", "/second"].map((path) => ({
			path,
			name: "stamp",
			arguments: { color: "teal" },
		})),
	);
	const outcomes = [
		direct,
		interactive.state?.results[0],
		script.state?.results[0],
	].map((result) => result?.outcome);
	assert.deepEqual(
		outcomes,
		f.marks.map((mark) => ({ kind: "effect", receipt: { mark } })),
	);
	assert.equal(f.sessions.size, 0);
	assert.doesNotMatch(inputs.join(""), /Private|STUDIO_CREDENTIAL/);
	assert.ok(!inputs.join("").includes(f.secret));
});

test("an interrupted remote effect stays unresolved across restart without a second invocation", async (t) => {
	const f = await loopback(t);
	await f.connect();
	f.state.lost = true;
	const inputs: string[] = [];
	const first = await scripted(f.options, "art / stamp", inputs);
	assert.equal(first.result.kind, "pending");
	assert.equal(first.result.report.status, "missing");
	const resumed = await scripted(f.options, "art / stamp", inputs, first.id);
	assert.equal(resumed.result.kind, "pending");
	assert.equal(resumed.result.report.status, "missing");
	assert.equal(f.calls.length, 1);
	assert.equal(f.marks.length, 1);
	assert.equal(f.sessions.size, 0);
});

test("stopping a stdio call cancels the matching request and closes the process", async (t) => {
	const f = studio(t, "cancel");
	const { server, tools } = await f.connect();
	f.saved.select(server, tools[1], true);
	const stop = new AbortController();
	const testing = f.invoke(undefined, AbortSignal.any([f.signal, stop.signal]));
	while (!f.calls().length) {
		f.signal.throwIfAborted();
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	stop.abort();
	assert.equal((await testing).status, "cancelled");
	assert.equal(f.calls().length, 1);
	const cancellation = f
		.records()
		.find((entry) => entry.method === "notifications/cancelled");
	assert.equal(cancellation.params.requestId, f.calls()[0].id);
	assert.equal(f.records().at(-1).closed, true);
});

test("changed credentials invalidate approval and an unverified response never becomes evidence", async (t) => {
	const f = await loopback(t);
	await f.connect();
	f.options.approve = () => {
		f.env.STUDIO_CREDENTIAL = crypto.randomUUID();
		return true;
	};
	assert.equal((await f.invoke()).results[0].outcome.kind, "denied");
	assert.equal(f.calls.length, 0);
	f.options.approve = () => true;
	f.env.STUDIO_CREDENTIAL = f.secret;
	delete f.options.verify;
	const response = await f.invoke();
	assert.equal(response.status, "missing");
	assert.equal(response.replied, true);
	f.options.verify = () => ({ kind: "value", value: f.secret });
	assert.equal((await f.invoke()).status, "missing");
	assert.equal(f.calls.length, 2);
	assert.ok(
		!readFileSync(join(f.scope.directory, "mcp.sqlite")).includes(f.secret),
	);
});

test("the MCP menu inspects, tests, adds and removes operations without a model", async (t) => {
	const f = studio(t);
	delete f.options.approve;
	const command = mcpAction(() => f.options);
	type Shell = Parameters<typeof command.run>[0];
	let last: Parameters<Shell["present"]> = ["", [], () => {}];
	let notice = "";
	let input = "";
	let answer: number | undefined;
	const shell: Shell = {
		options: f.scope,
		editor: {
			insert(value) {
				input = value;
			},
		},
		show(value) {
			notice = value;
		},
		present(...menu) {
			last = menu;
			if (menu[1][1] === "Allow once") menu[2](answer, f.signal);
		},
	};
	const run = (value = "") => command.run(shell, value, f.signal);
	const choose = (label: string) => {
		const index = last[1].indexOf(label);
		assert.ok(index >= 0, label);
		return last[2](index, f.signal);
	};
	const reopen = async () => {
		await run();
		await choose("art");
		await choose("Reconnect and list tools");
		await choose("stamp");
	};
	await run(`add art stdio ${JSON.stringify(f.endpoint.command)}`);
	await choose("stamp");
	await choose("Inspect argument schema");
	assert.match(last[0], /"color"/);
	await reopen();
	await choose("Test with arguments");
	assert.equal(input, "/mcp test art stamp ");
	await run('test art stamp {"color":');
	assert.match(notice, /JSON/);
	await run('test art stamp {"color":"silver"}');
	assert.match(notice, /Approval/);
	assert.equal(f.calls().length, 0);
	answer = 0;
	await run('test art stamp {"color":"silver"}');
	assert.match(notice, /denied/i);
	assert.equal(f.calls().length, 0);
	answer = 1;
	await run('test art stamp {"color":"silver"}');
	assert.match(notice, /verified/);
	assert.equal(f.calls().length, 1);
	await reopen();
	await choose("Add to /tools");
	assert.deepEqual(
		mcpTools(f.options).map(({ title }) => title),
		["art / stamp"],
	);
	await run();
	await choose("art");
	await choose("Remove connection");
	assert.deepEqual(mcpTools(f.options), []);
	assert.equal(f.calls().length, 1);
});

test("approval shows the requested action and redacts nested private fields", async (t) => {
	const f = await loopback(t);
	await f.connect();
	const layers = [
		{
			label: "hidden layer",
			token: "hidden value",
			cookie: "hidden cookie",
			note: "hidden detail",
		},
	];
	const args = {
		color: "teal",
		layers,
		notes: ["hidden note"],
		entries: ["hidden value"],
		details: [{ public: "seaside", values: ["hidden reference"] }],
		pair: ["sunlit", "hidden tuple"],
	};
	const report = await f.invoke(args);
	assert.equal(report.results[0].outcome.kind, "effect");
	assert.equal(f.calls.length, 1);
	assert.deepEqual(f.calls[0].arguments, args);
	assert.match(f.prompts[0], /art.*stamp.*teal/);
	assert.match(f.prompts[0], /seaside/);
	assert.match(f.prompts[0], /sunlit/);
	assert.doesNotMatch(f.prompts[0], /hidden/);
});

test("read-only diagnostics leave missing profiles and existing schemas unchanged", async (t) => {
	const f = studio(t);
	const directory = join(f.scope.directory, "absent");
	assert.deepEqual(mcpSettings({ ...f.scope, directory }).list(true), []);
	assert.equal(existsSync(directory), false);
	const path = join(f.scope.directory, "mcp.sqlite");
	writeFileSync(path, "", { mode: 0o600 });
	const db = new DatabaseSync(path);
	try {
		db.exec("CREATE TABLE servers (scope TEXT, label TEXT, config TEXT)");
	} finally {
		db.close();
	}
	const before = readFileSync(path);
	assert.deepEqual(f.saved.list(true), []);
	assert.deepEqual(readFileSync(path), before);
});

test("reconnecting from an old menu cannot recreate a removed server", async (t) => {
	const f = studio(t);
	const { server } = await f.connect();
	assert.deepEqual(f.saved.list(true), [server]);
	f.saved.remove(server);
	const before = f.records();
	await assert.rejects(
		connectServer(f.options, server.label, server.endpoint, f.signal, server),
		/reopen/i,
	);
	assert.deepEqual(f.records(), before);
	assert.deepEqual(f.saved.list(true), []);
});
