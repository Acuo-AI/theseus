import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createHarness } from "@acuo/theseus";
import { scriptedModel } from "./calculator.mjs";

const { command, previous, authorized } = JSON.parse(readFileSync(0, "utf8"));
let state = previous;
const store = {
	load: (id) => (id === state?.runId ? state : undefined),
	commit(next, revision) {
		if ((state?.revision ?? 0) !== revision) return false;
		state = next;
		return true;
	},
};
const harness = createHarness({
	store,
	model: scriptedModel,
	async *engine(turn, model, signal) {
		if (!signal.aborted) yield* model(turn, signal);
	},
	verifyResult: (result) => isDeepStrictEqual(result, authorized),
});
try {
	for await (const event of harness.run(command))
		console.log(JSON.stringify({ event }));
} catch (error) {
	console.log(JSON.stringify({ error: error.message }));
}
console.log(JSON.stringify({ state }));
