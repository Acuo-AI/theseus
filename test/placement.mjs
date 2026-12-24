import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { createDispatcher } from "@acuo/theseus/tools";
import { request } from "./calculator.mjs";
import { calculate, localCalculator } from "./dispatch.mjs";

const host = fileURLToPath(new URL("./tool-host.mjs", import.meta.url));
const sent = [];
async function exchange(mode, request, signal) {
	const child = spawn(
		process.execPath,
		[host, mode === "denied" ? "deny" : "allow"],
		{ signal, stdio: ["pipe", "pipe", "inherit"] },
	);
	const closed = once(child, "close");
	const replies = createInterface({ input: child.stdout })[
		Symbol.asyncIterator
	]();
	async function send(message) {
		child.stdin.write(`${JSON.stringify(message)}\n`);
		const reply = await replies.next();
		assert.ok(!reply.done, "Expected the separate host to reply");
		return JSON.parse(reply.value);
	}
	try {
		const approval = await send({ kind: "request", request });
		assert.deepEqual(approval, { permitted: mode !== "denied" });
		if (mode === "revoked")
			assert.deepEqual(await send({ kind: "revoke" }), { permitted: false });
		return await send({ kind: "execute", request });
	} finally {
		child.stdin.end();
		const [code] = await closed;
		assert.equal(code, 0);
	}
}

function hosted(tool, mode) {
	const grant = new AbortController();
	let ledger;
	return {
		handler: {
			tool,
			authorize: () => grant.signal,
			async execute(request, { signal }) {
				signal.throwIfAborted();
				sent.push(request);
				ledger = await exchange(mode, request, signal);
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
const app = hosted(request.tools[0], "authorized");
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

for (const mode of ["authorized", "denied", "revoked"]) {
	const allowed = mode === "authorized";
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
	const notebook = hosted(tool, mode);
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
	assert.deepEqual(ledger.permissions, [mode !== "denied", allowed]);
	assert.equal(ledger.attempts, allowed ? 1 : 0);
	assert.deepEqual(ledger.lines, allowed ? ["Iris"] : []);
	assert.deepEqual(ledger.records, results);
	const effects = ledger.records.filter(
		(record) => record.outcome.kind === "effect",
	);
	assert.equal(effects.length, allowed ? 1 : 0);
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
	console.log(mode, {
		attempts: ledger.attempts,
		writes: ledger.lines.length,
		receipts: effects.length,
	});
}
