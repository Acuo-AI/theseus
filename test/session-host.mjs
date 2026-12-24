import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHarness } from "@acuo/theseus";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";
import { load, save } from "./recovery-host.mjs";

export const input = "Add Iris";
export const call = { id: "a", name: "append", arguments: { text: "Iris" } };
export const handler = {
	tool: {
		name: "append",
		description: "Append a line",
		schema: { type: "object" },
	},
	authorize: (_request, signal) => signal,
	execute(request) {
		const lines = load("lines.json") ?? [];
		lines.push(request.call.arguments.text);
		save("lines.json", lines);
		const result = {
			...request,
			outcome: { kind: "effect", receipt: { line: lines.length } },
		};
		save("receipt.json", result);
		return result;
	},
};

export function adapter(file) {
	return {
		async load(runId, offset) {
			const item = load(file);
			if (item?.runId === runId && item.offset === offset) return item;
		},
		async commit(next, previous) {
			if ((load(file)?.revision ?? 0) !== previous) return false;
			save(file, next);
			if (next.offset === 0 && next.revision === 1)
				save(join(dirname(file), "ready.json"), next);
			return true;
		},
	};
}

export function hostFor(store, journal) {
	const verifyResult = (result) =>
		isDeepStrictEqual(load("receipt.json"), result);
	const harness = createHarness({
		store,
		verifyResult,
		async *model(turn) {
			if (turn.input === input && !turn.results.length)
				yield { kind: "calls", calls: [call] };
			else yield { kind: "candidate", text: "Done" };
		},
	});
	const dispatcher = createRecoverableDispatcher({
		store,
		journal,
		handlers: () => [handler],
		verifyResult,
		read: () => load("receipt.json"),
	});
	return { store, journal, harness, dispatcher };
}

export function createHost() {
	return {
		...hostFor(adapter("run.json"), adapter("journal.json")),
		toolsPath: import.meta.resolve("@acuo/theseus/tools"),
	};
}
