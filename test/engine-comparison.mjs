import assert from "node:assert/strict";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { createEngine } from "@acuo/theseus/engine";
import { createDshEngine } from "@acuo/theseus/dsh";
import { createDispatcher } from "@acuo/theseus/tools";

const id = { version: protocolVersion, runId: "example" };
const tool = {
	name: "append",
	description: "Append to the test log.",
	schema: {
		type: "object",
		properties: { text: { type: "string" } },
		required: ["text"],
		additionalProperties: false,
	},
};
const call = { id: "a", name: tool.name, arguments: { text: "green" } };
const receipt = { line: 1 };
const expected = {
	runId: id.runId,
	call,
	outcome: { kind: "effect", receipt },
};
const proposal = { kind: "calls", calls: [call] };
const done = { kind: "candidate", text: "Saved." };

async function* fromTurn({ results }) {
	if (!results.length) yield proposal;
	else {
		assert.deepEqual(results, [expected]);
		yield done;
	}
}
async function* fromMessages(_, signal, { messages }) {
	signal.throwIfAborted();
	const result = messages.find((m) => m.role === "tool");
	if (!result) yield proposal;
	else {
		assert.equal(result.callId, call.id);
		assert.deepEqual(JSON.parse(result.content), receipt);
		yield done;
	}
}
async function* substitute(turn, model, signal) {
	assert.deepEqual(turn.tools, [tool]);
	yield* model(turn, signal);
}

async function execute(engine, model) {
	let saved;
	const store = {
		load: (runId) => (saved?.runId === runId ? saved : undefined),
		commit(next, revision) {
			if ((saved?.revision ?? 0) !== revision) return false;
			saved = structuredClone(next);
			return true;
		},
	};
	const permissions = [];
	const log = [];
	const evidence = [];
	const verified = [];
	const handler = {
		tool,
		authorize(request, signal) {
			permissions.push(request);
			return signal;
		},
		execute(request) {
			const line = log.push(request.call.arguments.text);
			const result = {
				...request,
				outcome: { kind: "effect", receipt: { line } },
			};
			evidence.push(structuredClone(result));
			return result;
		},
	};
	const dispatcher = createDispatcher({ store, handlers: () => [handler] });
	function verifyResult(result) {
		assert.deepEqual(result, evidence[0]);
		verified.push(result);
		return true;
	}
	const harness = createHarness({ store, engine, model, verifyResult });
	const events = [];
	for await (const event of harness.run({
		...id,
		kind: "start",
		input: "Log green",
		instructions: "Save one line.",
		tools: dispatcher.discover(),
	})) {
		events.push(event);
		if (event.kind !== "calls") continue;
		const { status, results } = await dispatcher.dispatch(event);
		assert.equal(status, "complete");
		for await (const reply of harness.run({
			...id,
			kind: "results",
			revision: event.revision,
			results,
		}))
			events.push(reply);
	}
	assert.equal(saved.candidate, done.text);
	assert.deepEqual(permissions, [{ runId: id.runId, call }]);
	assert.deepEqual(log, ["green"]);
	assert.deepEqual(evidence, [expected]);
	assert.deepEqual(verified, evidence);
	assert.deepEqual(saved.results, evidence);
	return { permissions, log, verified, events };
}
const options = { contextTokens: 8192, outputTokens: 1024 };
const engine = createEngine(options);
const first = await execute(engine, fromTurn);
assert.deepEqual(await execute(createDshEngine(options), fromMessages), first);
assert.deepEqual(await execute(undefined, fromTurn), first);
assert.deepEqual(await execute(engine, fromMessages), first);
assert.deepEqual(await execute(substitute, fromTurn), first);
