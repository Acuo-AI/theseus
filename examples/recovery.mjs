import { isDeepStrictEqual } from "node:util";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";

const run = { version: protocolVersion, runId: "notebook" };
const calls = ["Iris", "Moss"].map((text, i) => ({
	id: i ? "B" : "A",
	name: "append",
	arguments: { text },
}));
function records() {
	const values = new Map();
	const key = (id, offset) => JSON.stringify([id, offset]);
	return {
		load: (id, offset) => structuredClone(values.get(key(id, offset))),
		commit(next, previous) {
			const id = key(next.runId, next.offset);
			if ((values.get(id)?.revision ?? 0) !== previous) return false;
			values.set(id, structuredClone(next));
			return true;
		},
	};
}
const store = records();
const journal = records();
const lines = [];
const receipts = new Map();
const handler = {
	tool: {
		name: "append",
		description: "Add a line",
		schema: {
			type: "object",
			properties: { text: { type: "string" } },
			required: ["text"],
			additionalProperties: false,
		},
	},
	authorize: (_, signal) => signal,
	execute(request, { signal }) {
		signal.throwIfAborted();
		const { text } = request.call.arguments;
		const line = lines.push(text);
		const result = {
			...request,
			outcome: { kind: "effect", receipt: { text, line } },
		};
		receipts.set(request.call.id, structuredClone(result));
		if (request.call.id === "A") return result;
	},
};
const verifyResult = (r) => isDeepStrictEqual(receipts.get(r.call.id), r);
function connect() {
	const tools = createRecoverableDispatcher({
		store,
		journal,
		handlers: () => [handler],
		verifyResult,
		read: ({ call }) => receipts.get(call.id),
	});
	const harness = createHarness({
		store,
		verifyResult,
		async *model({ results }) {
			if (!results.length) yield { kind: "calls", calls };
			else
				yield {
					kind: "candidate",
					text: results.map((r) => r.outcome.receipt.text).join(" and "),
				};
		},
	});
	return {
		tools,
		send: async (command) =>
			(await Array.fromAsync(harness.run(command))).at(-1),
	};
}

const first = connect();
const event = await first.send({
	...run,
	kind: "start",
	input: "Add Iris and Moss.",
	instructions: "",
	tools: first.tools.discover(),
});
const lost = await first.tools.dispatch(event);
if (lost.status !== "missing") throw new Error("Expected a lost reply");
const paused = await first.send({
	...run,
	kind: "suspend",
	revision: event.revision,
});

const next = connect();
const resumed = await next.send({
	...run,
	kind: "resume",
	revision: paused.revision,
});
const recovered = await next.tools.dispatch(resumed);
if (recovered.status !== "complete")
	throw new Error("Check the pending change");
const answer = await next.send({
	...run,
	kind: "results",
	revision: resumed.revision,
	results: recovered.results,
});
console.log(`${answer.text}. ${lines.length} writes.`);
