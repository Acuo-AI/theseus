import { isDeepStrictEqual } from "node:util";
import { createHarness } from "@acuo/theseus";
import { createDispatcher } from "@acuo/theseus/tools";
import { request, scriptedModel } from "./calculator.mjs";

export async function calculate(handler, verifyResult, engine) {
	let saved;
	const store = {
		load: (id) => (saved?.runId === id ? saved : undefined),
		commit(next, previous) {
			if ((saved?.revision ?? 0) !== previous) return false;
			saved = next;
			return true;
		},
	};
	const dispatcher = createDispatcher({ store, handlers: () => [handler] });
	const harness = createHarness({
		store,
		model: scriptedModel,
		verifyResult,
		engine,
	});
	for await (const event of harness.run({
		...request,
		tools: dispatcher.discover(),
	})) {
		if (event.kind !== "calls") continue;
		const { status, results } = await dispatcher.dispatch(event);
		if (status !== "complete") throw new Error("Check the pending calculation");
		const { version, runId, revision } = event;
		for await (const reply of harness.run({
			kind: "results",
			version,
			runId,
			revision,
			results,
		})) {
			if (reply.kind === "candidate")
				return { answer: reply.text, results: saved.results };
		}
	}
	throw new Error("No answer received");
}

export function localCalculator() {
	const grant = new AbortController();
	const records = [];
	const handler = {
		tool: request.tools[0],
		authorize: () => grant.signal,
		execute(request) {
			const { left, right } = request.call.arguments;
			const result = {
				...request,
				outcome: { kind: "value", value: left + right },
			};
			records.push(structuredClone(result));
			return result;
		},
	};
	return {
		records,
		handler,
		verifyResult: (result) =>
			records.some((entry) => isDeepStrictEqual(entry, result)),
	};
}

if (import.meta.main) {
	const { handler, verifyResult } = localCalculator();
	const { answer } = await calculate(handler, verifyResult);
	console.log(answer);
}
