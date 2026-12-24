import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { connectMcpTool } from "@acuo/theseus/mcp";
import { createDispatcher } from "@acuo/theseus/tools";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const identity = { version: protocolVersion, runId: "painting" };
const color = "teal";
const args = { color };
const schema = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	properties: { color: { type: "string" } },
	required: ["color"],
	unevaluatedProperties: false,
};
const handshake = ["initialize", "notifications/initialized"];
const discovery = [...handshake, "tools/list", "tools/list"];
const errors = {
	wait: "needs_approval",
	invalid: "invalid",
	cancel: "cancelled",
	"wrong-color": "missing",
	protocol: "error",
	"wrong-id": "error",
	"invalid-output": "error",
	disconnect: "error",
	revoke: "error",
};

const unavailable = {
	"wrong-server": handshake,
	unavailable: discovery,
	"listing-error": [...handshake, "tools/list"],
};

async function openStudio(mode, grant, permissions) {
	const records = [];
	const decoded = [];
	let connection;
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [process.argv[2], mode],
		stderr: "pipe",
	});
	createInterface({ input: transport.stderr }).on("line", (line) =>
		records.push(JSON.parse(line)),
	);
	const opening = connectMcpTool(
		{
			transport,
			server: mode === "wrong-server" ? "other" : "studio",
			tool: mode === "unavailable" ? "missing" : "stamp",
			authorize(request) {
				permissions.push(request);
				if (mode === "wait") return;
				return mode === "deny" ? false : grant.signal;
			},
			readResult(reply, request) {
				const { structuredContent: result } = reply;
				decoded.push({ result, request });
				if (result.color !== request.call.arguments.color) return;
				return { kind: "effect", receipt: { mark: result.mark } };
			},
		},
		AbortSignal.timeout(15000),
	);
	if (mode === "listing-error") await assert.rejects(opening, /discovery/);
	else connection = await opening;

	return { transport, connection, records, decoded };
}

function checkExchange(mode, { transport, records, decoded }, request) {
	const requests = records.filter((entry) => entry.method);
	assert.equal(transport.pid, null);
	assert.deepEqual(records.at(-1), { closed: true });
	assert.deepEqual(
		records.find((e) => e.server),
		{
			server: { name: "studio", version: "1.0.0" },
			client: {
				name: "theseus",
				version: JSON.parse(
					readFileSync("node_modules/@acuo/theseus/package.json", "utf8"),
				).version,
			},
			protocol: "2025-11-25",
		},
	);
	const cancelled = mode === "cancel" || mode === "revoke";
	const sent = !["invalid", "deny", "changed", "wait"].includes(mode);
	assert.deepEqual(
		requests.map((entry) => entry.method),
		[
			...discovery,
			...(mode === "changed" ? ["tools/list", "tools/list"] : []),
			...(sent ? ["tools/call"] : []),
			...(cancelled ? ["notifications/cancelled"] : []),
		],
	);
	assert.equal(requests[3].params.cursor, "next");
	const invocation = requests[4];
	if (sent) {
		assert.equal(invocation.params.name, "stamp");
		assert.deepEqual(invocation.params.arguments, args);
		if (cancelled) assert.equal(requests[5].params.requestId, invocation.id);
	}
	const replies = records.filter((e) => e.reply);
	const replied = sent && !cancelled && mode !== "disconnect";
	assert.equal(replies.length, replied ? 1 : 0);
	if (replied)
		assert.equal(
			replies[0].reply.id,
			mode === "wrong-id" ? "other" : invocation.id,
		);
	assert.equal(
		records.filter((e) => e.stamps).length,
		mode === "success" ? 1 : 0,
	);
	assert.equal(
		decoded.length,
		mode === "success" || mode === "wrong-color" ? 1 : 0,
	);
	if (decoded.length) assert.deepEqual(decoded[0].request, request);
}

async function exercise(mode) {
	const permissions = [];
	const localCalls = [];
	const traces = [];
	const grant = new AbortController();
	const stop = new AbortController();
	const remote = mode !== "local";
	const studio = remote ? await openStudio(mode, grant, permissions) : {};
	const { transport, connection, records = [], decoded } = studio;
	if (unavailable[mode]) {
		assert.equal(connection, undefined);
		assert.deepEqual(
			records.filter((e) => e.method).map((e) => e.method),
			unavailable[mode],
		);
		assert.equal(transport.pid, null);
		assert.deepEqual(records.at(-1), { closed: true });
		assert.deepEqual(permissions, []);
		return;
	}
	const local = {
		tool: {
			name: "stamp",
			description: "Stamp a color on the canvas.",
			schema,
		},
		authorize(request) {
			permissions.push(request);
			return grant.signal;
		},
		execute(request) {
			localCalls.push(request.call.arguments);
			return {
				...request,
				outcome: { kind: "effect", receipt: { mark: "local" } },
			};
		},
	};
	let saved;
	const store = {
		load: (id) => (saved?.runId === id ? saved : undefined),
		commit(next, revision) {
			if ((saved?.revision ?? 0) !== revision) return false;
			saved = structuredClone(next);
			return true;
		},
	};
	const dispatcher = createDispatcher({
		store,
		handlers: () => (remote ? [local, connection.handler] : [local]),
		trace(event) {
			traces.push(event);
			if (event.kind === "progress") {
				if (mode === "cancel") stop.abort("Private cancellation");
				if (mode === "revoke") grant.abort("Private revocation");
			}
		},
	});
	const call = {
		id: "one",
		name: remote ? "studio/stamp" : "stamp",
		arguments: mode === "invalid" ? { ...args, extra: true } : args,
	};
	const request = { runId: identity.runId, call };
	const harness = createHarness({
		store,
		async *model({ results }) {
			if (!results.length) yield { kind: "calls", calls: [call] };
			else yield { kind: "candidate", text: "Stamped." };
		},
		verifyResult({ outcome }) {
			if (outcome.kind !== "effect") return false;
			if (!remote)
				return localCalls.length === 1 && outcome.receipt.mark === "local";
			const effects = records.filter((entry) => entry.stamps);
			const sent = records.find((entry) => entry.method === "tools/call");
			return (
				effects.length === 1 &&
				effects[0].callId === sent.id &&
				effects[0].stamps.length === 1 &&
				effects[0].stamps[0].color === color &&
				effects[0].stamps[0].mark === outcome.receipt.mark
			);
		},
	});
	let event;
	let report;
	try {
		const tools = dispatcher.discover();
		assert.deepEqual(tools.at(-1), { ...local.tool, name: call.name });
		const events = await Array.fromAsync(
			harness.run({
				...identity,
				kind: "start",
				tools,
				input: "Stamp teal",
				instructions: "",
			}),
		);
		event = events.at(-1);
		assert.equal(event.kind, "calls");
		report = await dispatcher.dispatch(
			event,
			AbortSignal.any([stop.signal, AbortSignal.timeout(15000)]),
		);
	} finally {
		await connection?.close();
	}
	assert.deepEqual(permissions, mode === "invalid" ? [] : [request]);
	assert.deepEqual(localCalls, remote ? [] : [args]);
	assert.doesNotMatch(
		JSON.stringify([traces, report, records.filter((e) => e.method)]),
		/Private/,
	);

	if (remote) checkExchange(mode, studio, request);
	if (mode === "deny" || mode === "changed" || mode === "reject") {
		const outcome =
			mode !== "reject"
				? { kind: "denied", reason: "Permission denied" }
				: { kind: "failed", reason: "The tool reported a failure" };
		assert.deepEqual(report, {
			status: "complete",
			results: [{ ...request, outcome }],
		});
	} else if (mode === "success" || mode === "local") {
		const mark = remote ? decoded[0].result.mark : "local";
		if (remote) {
			assert.match(mark, /^[0-9a-f-]{36}$/);
			assert.deepEqual(decoded[0].result, { color, mark });
		}
		const result = {
			...request,
			outcome: { kind: "effect", receipt: { mark } },
		};
		assert.deepEqual(report, { status: "complete", results: [result] });
		const deliver = (result) =>
			Array.fromAsync(
				harness.run({
					...identity,
					kind: "results",
					revision: event.revision,
					results: [result],
				}),
			);
		const forged = structuredClone(result);
		forged.outcome.receipt.mark = "other";
		await assert.rejects(deliver(forged), /verify/);
		assert.deepEqual(saved.results, []);
		await deliver(result);
		assert.deepEqual(saved.results, [result]);
		assert.equal(saved.candidate, "Stamped.");
		if (remote)
			console.log(
				"MCP",
				records.filter((e) => e.method === "tools/list").length,
				"discovery pages",
				records.filter((e) => e.method === "tools/call").length,
				"invocation",
				records.filter((e) => e.stamps).length,
				"stamp",
			);
	} else {
		assert.deepEqual(report, { status: errors[mode], results: [] });
		assert.deepEqual(saved.results, []);
		assert.equal(saved.status, "waiting");
	}
}

for (const mode of [
	"local",
	"success",
	"deny",
	"changed",
	"reject",
	...Object.keys(unavailable),
	...Object.keys(errors),
]) {
	try {
		await exercise(mode);
	} catch (error) {
		throw new Error(`MCP case ${mode} failed`, { cause: error });
	}
}
