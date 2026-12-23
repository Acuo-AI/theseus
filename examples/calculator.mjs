import { createHarness, protocolVersion } from "@acuo/theseus";

export const request = {
	version: protocolVersion,
	runId: "example",
	kind: "start",
	input: "What is 7 plus 5?",
	instructions: "Use the calculator.",
	tools: [
		{
			name: "add",
			description: "Add two numbers.",
			schema: {
				type: "object",
				properties: { left: { type: "number" }, right: { type: "number" } },
				required: ["left", "right"],
				additionalProperties: false,
			},
		},
	],
};

export async function* scriptedModel({ results, tools, input }) {
	if (!tools.length) {
		yield { kind: "progress", text: "Reading the request" };
		yield { kind: "candidate", text: input };
		return;
	}
	if (!results.length) {
		yield { kind: "progress", text: "Adding the numbers" };
		yield {
			kind: "calls",
			calls: [{ id: "C", name: "add", arguments: { left: 7, right: 5 } }],
		};
		return;
	}
	const [{ outcome }] = results;
	yield {
		kind: "candidate",
		text:
			outcome.kind === "value"
				? String(outcome.value)
				: "Calculation unavailable.",
	};
}

if (import.meta.main) {
	const records = new Map();
	const store = {
		load: (id) => records.get(id),
		commit(state, revision) {
			if ((records.get(state.runId)?.revision ?? 0) !== revision) return false;
			records.set(state.runId, state);
			return true;
		},
	};
	let answer;
	const harness = createHarness({
		store,
		model: scriptedModel,
		verifyResult: ({ outcome }) =>
			outcome.kind === "value" && outcome.value === answer,
	});
	for await (const event of harness.run(request)) {
		if (event.kind !== "calls") continue;
		const [call] = event.calls;
		const { left, right } = call.arguments;
		if (
			event.calls.length !== 1 ||
			call.name !== "add" ||
			typeof left !== "number" ||
			typeof right !== "number" ||
			Object.keys(call.arguments).length !== 2
		)
			throw new Error("Expected one addition");
		answer = left + right;
		const { version, runId, revision } = event;
		const results = [
			{ runId, call, outcome: { kind: "value", value: answer } },
		];
		for await (const reply of harness.run({
			version,
			runId,
			revision,
			kind: "results",
			results,
		})) {
			if (reply.kind === "candidate") console.log(reply.text);
		}
	}
}
