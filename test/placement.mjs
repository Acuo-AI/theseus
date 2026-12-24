import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { createDispatcher } from "@acuo/theseus/tools";
import { request } from "./calculator.mjs";
import { calculate, localCalculator } from "./dispatch.mjs";

const host = fileURLToPath(new URL("./tool-host.mjs", import.meta.url));
const sent = [];
function hosted(tool, allowed) {
	const grant = new AbortController();
	let ledger;
	return {
		handler: {
			tool,
			authorize: () => grant.signal,
			execute(request, { signal }) {
				signal.throwIfAborted();
				sent.push(request);
				ledger = JSON.parse(
					execFileSync(process.execPath, [host], {
						encoding: "utf8",
						input: JSON.stringify({ request, allowed }),
					}),
				);
				return ledger.result;
			},
		},
		ledger: () => ledger,
		verifyResult: (result) =>
			ledger.records.some((entry) => isDeepStrictEqual(entry, result)),
	};
}

const local = localCalculator();
const direct = await calculate(local.handler, local.verifyResult);
assert.equal(direct.answer, "12");
assert.deepEqual(direct.results, [
	{
		runId: request.runId,
		call: { id: "C", name: "add", arguments: { left: 7, right: 5 } },
		outcome: { kind: "value", value: 12 },
	},
]);
assert.deepEqual(local.records, direct.results);
assert.equal(sent.length, 0);
const app = hosted(request.tools[0], true);
const delegated = await calculate(app.handler, app.verifyResult);
assert.deepEqual(delegated, direct);
assert.equal(sent.length, 1);
assert.equal(local.records.length, 1);
assert.equal(app.ledger().calculations, 1);
assert.equal(app.ledger().attempts, 0);
assert.deepEqual(app.ledger().lines, []);
console.log(
	"sum",
	direct.answer,
	"local calculations",
	local.records.length,
	"host calculations",
	app.ledger().calculations,
);

for (const allowed of [true, false]) {
	const tool = {
		name: "append",
		description: "Append one line.",
		schema: {
			type: "object",
			properties: { text: { type: "string" } },
			required: ["text"],
			additionalProperties: false,
		},
	};
	const notebook = hosted(tool, allowed);
	let state;
	const store = {
		load: (id) => (id === state?.runId ? state : undefined),
		commit(next, previous) {
			if ((state?.revision ?? 0) !== previous) return false;
			state = next;
			return true;
		},
	};
	const call = { id: "A", name: "append", arguments: { text: "Iris" } };
	const harness = createHarness({
		store,
		async *model({ results }) {
			if (!results.length) yield { kind: "calls", calls: [call] };
			else
				yield {
					kind: "candidate",
					text:
						results[0].outcome.kind === "effect"
							? "I added Iris."
							: "I didn’t add Iris.",
				};
		},
		verifyResult: notebook.verifyResult,
	});
	const dispatcher = createDispatcher({
		store,
		handlers: () => [notebook.handler],
	});
	const start = {
		kind: "start",
		version: protocolVersion,
		runId: "notes",
		input: "Add Iris",
		instructions: "",
		tools: dispatcher.discover(),
	};
	const before = sent.length;
	const event = (await Array.fromAsync(harness.run(start))).at(-1);
	assert.equal(event.kind, "calls");
	const { status, results } = await dispatcher.dispatch(event);
	assert.equal(status, "complete");
	assert.equal(sent.length, before + 1);
	const ledger = notebook.ledger();
	assert.equal(ledger.attempts, allowed ? 1 : 0);
	assert.deepEqual(ledger.lines, allowed ? ["Iris"] : []);
	assert.deepEqual(ledger.records, results);
	assert.deepEqual(results, [
		{
			runId: start.runId,
			call,
			outcome: allowed
				? { kind: "effect", receipt: { text: "Iris", line: 1 } }
				: { kind: "denied", reason: "Permission denied" },
		},
	]);
	const reply = (
		await Array.fromAsync(
			harness.run({
				kind: "results",
				version: event.version,
				runId: event.runId,
				revision: event.revision,
				results,
			}),
		)
	).at(-1);
	assert.equal(reply.text, allowed ? "I added Iris." : "I didn’t add Iris.");
	console.log(allowed ? "authorized" : "denied", {
		attempts: ledger.attempts,
		writes: ledger.lines.length,
	});
}
