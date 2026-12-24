import assert from "node:assert/strict";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { createDshEngine } from "@acuo/theseus/dsh";
import { connectMcpTool } from "@acuo/theseus/mcp";
import { createDispatcher } from "@acuo/theseus/tools";

assert.equal(protocolVersion, 1);
assert.equal(typeof connectMcpTool, "function");

async function exercise(engine, scenario) {
	const id = { version: protocolVersion, runId: "notebook" };
	const call = { id: "A", name: "append", arguments: { text: "Iris" } };
	const grant = new AbortController();
	let state;
	const store = {
		load: (runId) =>
			runId === state?.runId ? structuredClone(state) : undefined,
		commit(next, prev) {
			if ((state?.revision ?? 0) !== prev) return false;
			state = structuredClone(next);
			return true;
		},
	};
	let modelCalls = 0;
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	const lines = [];
	const permissions = [];
	const attempts = [];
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
		async authorize(request) {
			permissions.push(request);
			entered.resolve();
			await release.promise;
			return grant.signal;
		},
		execute(req, { signal }) {
			attempts.push(req.call.id);
			signal.throwIfAborted();
			return {
				...req,
				outcome: {
					kind: "effect",
					receipt: { line: lines.push(req.call.arguments.text) },
				},
			};
		},
	};
	const dispatcher = createDispatcher({ store, handlers: () => [handler] });
	const harness = createHarness({
		store,
		engine,
		async *model() {
			modelCalls++;
			if (scenario === "late") {
				entered.resolve();
				await release.promise;
			}
			yield { kind: "calls", calls: [call] };
		},
		verifyResult: () => false,
	});
	const send = (command) => Array.fromAsync(harness.run({ ...id, ...command }));
	const cancel = async () => {
		const stopped = await send({ kind: "cancel", revision: state.revision });
		assert.equal(stopped.at(-1).kind, "cancelled");
	};
	const start = send({
		kind: "start",
		tools: dispatcher.discover(),
		input: "Add Iris.",
		instructions: "",
	});
	if (scenario === "late") {
		await entered.promise;
		await cancel();
		release.resolve();
		assert.deepEqual(
			(await start).map((e) => e.kind),
			["started"],
		);
	} else {
		const event = (await start).at(-1);
		assert.equal(event.kind, "calls");
		assert.deepEqual(event.calls, [call]);
		if (scenario === "cancel") {
			await cancel();
			release.resolve();
			assert.equal((await dispatcher.dispatch(event)).status, "cancelled");
			await assert.rejects(
				send({
					kind: "results",
					revision: event.revision,
					results: [
						{
							runId: id.runId,
							call,
							outcome: { kind: "effect", receipt: { line: 1 } },
						},
					],
				}),
			);
		} else {
			const reply = dispatcher.dispatch(event);
			await entered.promise;
			grant.abort();
			release.resolve();
			const report = await reply;
			assert.equal(report.status, "complete");
			assert.deepEqual(report.results, [
				{
					runId: id.runId,
					call,
					outcome: { kind: "denied", reason: "Permission denied" },
				},
			]);
		}
	}
	assert.equal(modelCalls, 1);
	assert.deepEqual(state.results, []);
	if (scenario !== "revoke") assert.equal(state.status, "cancelled");
	assert.deepEqual(
		permissions,
		scenario === "revoke" ? [{ runId: id.runId, call }] : [],
	);
	assert.deepEqual(attempts, []);
	assert.deepEqual(lines, []);
	return { modelCalls, permissions, attempts, lines, status: state.status };
}

for (const scenario of ["cancel", "revoke", "late"]) {
	const direct = await exercise(undefined, scenario);
	const replacement = await exercise(
		createDshEngine({ contextTokens: 8192, outputTokens: 1024 }),
		scenario,
	);
	assert.deepEqual(replacement, direct);
	console.log(
		scenario,
		direct.attempts.length,
		"attempts",
		direct.lines.length,
		"writes",
	);
}
