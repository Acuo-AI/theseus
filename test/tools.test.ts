import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
	createHarness,
	protocolVersion,
	type Command,
	type Event,
	type RunState,
	type Tool,
	type ToolCall,
	type ToolResult,
} from "../src/index.ts";
import {
	createDispatcher,
	type DispatchTrace,
	type ToolHandler,
} from "../src/tools.ts";

const append: Tool = {
	name: "append",
	description: "Append one line.",
	schema: {
		type: "object",
		properties: { text: { type: "string", minLength: 1 } },
		required: ["text"],
		additionalProperties: false,
	},
};
const a: ToolCall = { id: "A", name: "append", arguments: { text: "Iris" } };
const b: ToolCall = { id: "B", name: "append", arguments: { text: "Moss" } };
const header = { version: protocolVersion, runId: "notebook" } as const;

async function notebook(calls = [a, b], tool = append) {
	let state: RunState | undefined;
	const store = {
		load: async (id: string) => (state?.runId === id ? state : undefined),
		commit(next: RunState, previous: number) {
			if ((state?.revision ?? 0) !== previous) return false;
			state = next;
			return true;
		},
	};
	const lines: string[] = [];
	const receipts: ToolResult[] = [];
	const attempts: string[] = [];
	const permissions: string[] = [];
	const grant = new AbortController();
	const handler: ToolHandler = {
		tool: structuredClone(tool),
		authorize({ call }) {
			permissions.push(call.id);
			return grant.signal;
		},
		execute(request, { progress, signal }) {
			if (signal.aborted) return;
			progress();
			attempts.push(request.call.id);
			const text = request.call.arguments.text;
			assert.equal(typeof text, "string");
			lines.push(String(text));
			const result: ToolResult = {
				...request,
				outcome: { kind: "effect", receipt: { line: lines.length, text } },
			};
			receipts.push(structuredClone(result));
			return result;
		},
	};
	const available = [handler];
	const trace: DispatchTrace[] = [];
	const dispatcher = createDispatcher({
		store,
		handlers: () => available,
		trace: (event) => trace.push(event),
	});
	const harness = createHarness({
		store,
		async *model({ results }) {
			if (!results.length) yield { kind: "calls", calls };
			else
				yield {
					kind: "candidate",
					text: results.map((r) => r.outcome.kind).join(","),
				};
		},
		verifyResult: (result) =>
			result.outcome.kind !== "effect" ||
			receipts.some((entry) => isDeepStrictEqual(entry, result)),
	});
	async function send(command: Command) {
		const events: Event[] = [];
		for await (const event of harness.run(command)) events.push(event);
		return events;
	}
	const started = await send({
		...header,
		kind: "start",
		input: "Record notes",
		instructions: "",
		tools: dispatcher.discover(),
	});
	const event = started.at(-1);
	assert.ok(event?.kind === "calls");
	const control = (kind: "suspend" | "cancel" | "resume") =>
		send({ ...header, kind, revision: state?.revision ?? 0 });
	const deliver = (results: ToolResult[]) =>
		send({
			...header,
			kind: "results",
			revision: state?.revision ?? 0,
			results,
		});
	return {
		state: () => state,
		store,
		handler,
		grant,
		available,
		trace,
		lines,
		receipts,
		attempts,
		permissions,
		event,
		control,
		deliver,
		...dispatcher,
	};
}

test("discovery copies only the public tool and dispatch binds the approved input", async () => {
	const f = await notebook();
	Object.assign(f.handler, { credentials: "private" });
	Object.assign(f.handler.tool, { credentials: "private" });
	const tools = f.discover();
	assert.deepEqual(tools, [append]);
	tools[0].schema.type = "number";
	const original = f.handler.authorize;
	let immutable = false;
	f.handler.authorize = (request, signal) => {
		immutable = Object.isFrozen(request.call.arguments);
		return original(request, signal);
	};
	const work = f.dispatch(f.event);
	f.event.calls[0].arguments.text = "different";
	const result = await work;
	assert.equal(immutable, true);
	assert.equal(result.status, "complete");
	assert.deepEqual(f.attempts, ["A", "B"]);
	assert.deepEqual(f.lines, ["Iris", "Moss"]);
	assert.deepEqual(result.results, f.receipts);
	assert.deepEqual(
		f.trace
			.filter((event) => event.kind === "progress")
			.map((event) => event.index),
		[0, 1],
	);
	const forged = structuredClone(result.results);
	forged[1].outcome = forged[0].outcome;
	await assert.rejects(f.deliver(forged), /verify/);
	assert.equal((await f.deliver(result.results)).at(-1)?.kind, "candidate");
	assert.deepEqual(f.state()?.results, f.receipts);
});

test("a withheld or revoked handler cannot use a previous grant", async () => {
	for (const mode of [
		"withheld",
		"replaced",
		"removed",
		"revoked",
		"changed",
	]) {
		const f = await notebook([a]);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		f.handler.authorize = async () => {
			entered.resolve();
			await release.promise;
			return f.grant.signal;
		};
		if (mode === "withheld") f.available.length = 0;
		const pending = f.dispatch(f.event);
		if (mode !== "withheld") await entered.promise;
		if (mode === "replaced")
			f.available[0] = {
				...f.handler,
				execute: (...args) => f.handler.execute(...args),
			};
		if (mode === "removed") f.available.length = 0;
		if (mode === "revoked") f.grant.abort();
		if (mode === "changed") f.handler.tool.schema = {};
		release.resolve();
		const result = await pending;
		assert.equal(result.status, "complete", mode);
		assert.equal(result.results[0].outcome.kind, "denied", mode);
		assert.deepEqual(f.attempts, []);
		assert.deepEqual(f.lines, []);
		assert.deepEqual(f.receipts, []);
	}
});

test("the entire batch must match the current run before the first authorization", async () => {
	const f = await notebook();
	for (const calls of [
		[b, a],
		[a, a],
		[a],
		[],
		[a, { ...b, name: "remove" }],
		[a, { ...b, arguments: { text: "Fern" } }],
	]) {
		assert.notEqual(
			(await f.dispatch({ ...f.event, calls })).status,
			"complete",
		);
	}
	assert.equal(
		(await f.dispatch({ ...f.event, runId: "different" })).status,
		"stale",
	);
	assert.equal(
		(await f.dispatch({ ...f.event, revision: f.event.revision - 1 })).status,
		"stale",
	);
	await f.control("suspend");
	assert.equal((await f.dispatch(f.event)).status, "stale");
	assert.deepEqual(f.permissions, []);
	assert.deepEqual(f.attempts, []);
	const [resume] = await f.control("resume");
	assert.ok(resume.kind === "resumed");
	assert.equal((await f.dispatch(resume)).status, "complete");
	assert.deepEqual(f.lines, ["Iris", "Moss"]);
});

test("malformed arguments anywhere in the batch prevent all effects", async () => {
	for (const args of [
		{ text: 1 },
		{ text: "" },
		{},
		{ text: "Moss", approved: true },
		{ text: ["Moss"] },
	]) {
		const f = await notebook([
			a,
			{ ...b, arguments: args as ToolCall["arguments"] },
		]);
		assert.equal((await f.dispatch(f.event)).status, "invalid");
		assert.deepEqual(f.permissions, []);
		assert.deepEqual(f.attempts, []);
		assert.deepEqual(f.lines, []);
	}
});

test("nested JSON Schemas, formats and composition are enforced without coercion", async () => {
	const tool: Tool = {
		...append,
		schema: {
			$schema: "https://json-schema.org/draft/2020-12/schema",
			type: "object",
			properties: {
				text: { type: "string" },
				data: {
					type: "array",
					items: {
						oneOf: [
							{ type: "integer", minimum: 2 },
							{ type: "string", format: "date" },
						],
					},
				},
			},
			required: ["data"],
		},
	};
	for (const data of [["2"], [1], ["2026-02-31"], [2, "2026-02-28"]]) {
		const f = await notebook(
			[{ ...a, arguments: { ...a.arguments, data } }],
			tool,
		);
		assert.equal(
			(await f.dispatch(f.event)).status,
			data.length === 2 ? "complete" : "invalid",
		);
		assert.equal(f.attempts.length, data.length === 2 ? 1 : 0);
	}
});

test("Stop before handoff and while authorizing precludes all attempts", async () => {
	for (const mode of ["before", "during", "cancel", "suspend"]) {
		const f = await notebook();
		const stop = new AbortController();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		f.handler.authorize = async ({ call }) => {
			f.permissions.push(call.id);
			entered.resolve();
			await release.promise;
			return f.grant.signal;
		};
		if (mode === "before") stop.abort();
		const pending = f.dispatch(f.event, stop.signal);
		if (mode !== "before") await entered.promise;
		if (mode === "during") stop.abort();
		if (mode === "cancel" || mode === "suspend") await f.control(mode);
		release.resolve();
		assert.equal(
			(await pending).status,
			mode === "suspend" ? "stale" : "cancelled",
		);
		assert.deepEqual(f.attempts, []);
		assert.deepEqual(f.lines, []);
		assert.deepEqual(f.receipts, []);
		if (mode === "suspend") {
			const [resume] = await f.control("resume");
			assert.ok(resume.kind === "resumed");
			const result = await f.dispatch(resume);
			assert.equal(result.status, "complete");
			assert.deepEqual(f.permissions, ["A", "A", "B"]);
			assert.deepEqual(f.attempts, ["A", "B"]);
			assert.deepEqual(f.lines, ["Iris", "Moss"]);
			assert.deepEqual(result.results, f.receipts);
			await f.deliver(result.results);
			assert.deepEqual(f.state()?.results, f.receipts);
		}
	}
});

test("Stop reaches a running handler and preserves a confirmed write delivered late", async () => {
	for (const mode of ["before write", "after write", "cancel run"]) {
		const f = await notebook();
		const stop = new AbortController();
		const entered = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		const execute = f.handler.execute;
		f.handler.execute = async (request, context) => {
			const result =
				mode === "before write" ? undefined : await execute(request, context);
			entered.resolve(context.signal);
			await release.promise;
			return result ?? execute(request, context);
		};
		const pending = f.dispatch(f.event, stop.signal);
		const signal = await entered.promise;
		if (mode === "cancel run") await f.control("cancel");
		else {
			stop.abort();
			assert.equal(signal.aborted, true);
		}
		release.resolve();
		const result = await pending;
		assert.equal(result.status, "cancelled");
		assert.deepEqual(f.permissions, ["A"]);
		assert.deepEqual(f.attempts, mode === "before write" ? [] : ["A"]);
		assert.deepEqual(f.lines, mode === "before write" ? [] : ["Iris"]);
		assert.deepEqual(result.results, f.receipts);
	}
});

test("permission and tool failures are ordered outcomes with no claimed effects", async () => {
	const f = await notebook([a, b, { ...b, id: "C" }, { ...b, id: "D" }]);
	const execute = f.handler.execute;
	f.handler.authorize = ({ call }) =>
		call.id === "B" ? false : f.grant.signal;
	f.handler.execute = (request, context) => {
		switch (request.call.id) {
			case "C":
				return {
					...request,
					outcome: { kind: "failed", reason: "Service declined the write" },
				};
			case "D":
				return { ...request, outcome: { kind: "value", value: false } };
			default:
				return execute(request, context);
		}
	};
	const result = await f.dispatch(f.event);
	assert.equal(result.status, "complete");
	assert.deepEqual(
		result.results.map((r) => r.outcome.kind),
		["effect", "denied", "failed", "value"],
	);
	assert.deepEqual(f.attempts, ["A"]);
	assert.deepEqual(f.lines, ["Iris"]);
	assert.equal(f.receipts.length, 1);
	await f.deliver(result.results);
	assert.deepEqual(f.state()?.results, result.results);
});

test("missing, malformed, repeated and foreign replies preserve only the matched prefix", async () => {
	const replies: unknown[] = [
		undefined,
		{ ...header, call: b, outcome: { kind: "value" } },
		{ ...header, call: b, outcome: { kind: "effect", receipt: {} } },
		{ runId: header.runId, call: b, outcome: { kind: "value", value: NaN } },
		{ runId: header.runId, call: b, outcome: { kind: "failed", reason: " " } },
		{ runId: header.runId, call: b, outcome: { kind: "bogus" } },
		{
			runId: header.runId,
			call: b,
			outcome: { kind: "value", value: 5, receipt: { line: 1 } },
		},
		{ runId: "foreign", call: b, outcome: { kind: "value", value: 12 } },
		{
			runId: header.runId,
			call: { ...b, name: "other" },
			outcome: { kind: "value", value: 12 },
		},
		{
			runId: header.runId,
			call: { ...b, arguments: a.arguments },
			outcome: { kind: "value", value: 12 },
		},
		"duplicate",
		"extra",
	];
	for (const reply of replies) {
		const f = await notebook([a, b, { ...b, id: "C" }]);
		const execute = f.handler.execute;
		f.handler.execute = (request, context) => {
			if (request.call.id === "A") return execute(request, context);
			if (reply === "duplicate") return f.receipts[0];
			if (reply === "extra")
				return [f.receipts[0], f.receipts[0]] as unknown as ToolResult;
			return reply as ToolResult;
		};
		const result = await f.dispatch(f.event);
		assert.equal(result.status, reply === undefined ? "missing" : "unexpected");
		assert.deepEqual(result.results, f.receipts);
		assert.deepEqual(f.attempts, ["A"]);
		assert.deepEqual(f.permissions, ["A", "B"]);
		await assert.rejects(f.deliver(result.results), /one result/);
	}
	const f = await notebook();
	f.handler.execute = () => ({
		runId: header.runId,
		call: b,
		outcome: { kind: "value", value: true },
	});
	assert.deepEqual(await f.dispatch(f.event), {
		status: "unexpected",
		results: [],
	});
});

test("progress and errors omit private IDs, arguments, credentials, receipts and raw failures", async () => {
	const secret = "sensitive";
	const f = await notebook([
		{ ...a, id: secret, arguments: { text: secret } },
		b,
	]);
	const execute = f.handler.execute;
	f.handler.execute = (request, context) => {
		if (request.call.id === secret) return execute(request, context);
		throw new Error(secret);
	};
	const result = await f.dispatch(f.event);
	assert.equal(result.status, "error");
	assert.deepEqual(result.results, f.receipts);
	assert.equal(f.receipts.length, 1);
	assert.ok(f.trace.some((t) => t.kind === "effect"));
	assert.ok(f.trace.some((t) => t.kind === "error"));
	assert.doesNotMatch(JSON.stringify(f.trace), /sensitive|Moss|notebook/);
});

test("duplicate concurrent delivery cannot dispatch the same pending write twice", async () => {
	const f = await notebook([a]);
	const reports = await Promise.all([
		f.dispatch(f.event),
		f.dispatch(structuredClone(f.event)),
	]);
	assert.deepEqual(reports.map((r) => r.status).sort(), ["complete", "stale"]);
	assert.equal((await f.dispatch(f.event)).status, "stale");
	assert.deepEqual(f.lines, ["Iris"]);
	assert.deepEqual(f.attempts, ["A"]);
});

test("permission remains revocable during the final store read", async () => {
	for (const mode of ["withdraw", "revoke", "replace", "stop"]) {
		const f = await notebook([a]);
		const stop = new AbortController();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const load = f.store.load;
		f.handler.authorize = () => {
			f.store.load = async (id) => {
				entered.resolve();
				await release.promise;
				return load(id);
			};
			return f.grant.signal;
		};
		const pending = f.dispatch(f.event, stop.signal);
		await entered.promise;
		if (mode === "withdraw") f.available.length = 0;
		if (mode === "revoke") f.grant.abort();
		if (mode === "replace") {
			const execute = f.handler.execute;
			f.handler.execute = (...args) => execute(...args);
		}
		if (mode === "stop") stop.abort();
		release.resolve();
		const result = await pending;
		assert.equal(result.status, mode === "stop" ? "cancelled" : "complete");
		if (mode !== "stop") assert.equal(result.results[0].outcome.kind, "denied");
		assert.deepEqual(f.attempts, []);
		assert.deepEqual(f.lines, []);
	}
});

test("revocation while a handler waits reaches the resource before it writes", async () => {
	const f = await notebook([a]);
	const entered = Promise.withResolvers<AbortSignal>();
	const execute = f.handler.execute;
	f.handler.execute = async (request, context) => {
		entered.resolve(context.signal);
		await new Promise((resolve) =>
			context.signal.addEventListener("abort", resolve, { once: true }),
		);
		if (context.signal.aborted)
			return { ...request, outcome: { kind: "denied", reason: "Revoked" } };
		return execute(request, context);
	};
	const result = f.dispatch(f.event);
	const signal = await entered.promise;
	f.grant.abort();
	assert.equal(signal.aborted, true);
	assert.equal((await result).results[0].outcome.kind, "denied");
	assert.deepEqual(f.attempts, []);
	assert.deepEqual(f.lines, []);
});

test("a wait for a lost reply never causes an automatic second write", async () => {
	const f = await notebook();
	const execute = f.handler.execute;
	f.handler.execute = async (request, context) => {
		const reply = await execute(request, context);
		if (request.call.id === "A") return reply;
	};
	const result = await f.dispatch(f.event);
	assert.equal(result.status, "missing");
	assert.deepEqual(result.results, [f.receipts[0]]);
	assert.deepEqual(f.lines, ["Iris", "Moss"]);
	assert.deepEqual(f.attempts, ["A", "B"]);
	assert.equal(f.receipts.length, 2);
	await f.control("suspend");
	const [resumed] = await f.control("resume");
	assert.ok(resumed.kind === "resumed");
	assert.equal((await f.dispatch(resumed)).status, "stale");
	await f.deliver(f.receipts);
	assert.deepEqual(f.state()?.results, f.receipts);
	assert.deepEqual(f.attempts, ["A", "B"]);
});
