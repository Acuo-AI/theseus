import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHarness } from "@acuo/theseus";
import { request, scriptedModel } from "./calculator.mjs";

async function exercise(remote, start, permit) {
	let authorized;
	let current;
	const events = [];
	let localCalls = 0;
	let hostedCalls = 0;
	const store = {
		load: (id) => (id === current?.runId ? current : undefined),
		commit(state, revision) {
			if ((current?.revision ?? 0) !== revision) return false;
			current = state;
			return true;
		},
	};
	const harness = createHarness({
		store,
		model: scriptedModel,
		verifyResult: (result) => {
			assert.deepEqual(result, authorized);
			return true;
		},
	});
	async function send(command) {
		if (remote) {
			const lines = execFileSync(process.execPath, ["worker.mjs"], {
				input: JSON.stringify({ command, previous: current, authorized }),
				encoding: "utf8",
			})
				.trim()
				.split("\n");
			const messages = lines.map((line) => JSON.parse(line));
			current = messages.pop().state;
			for (const message of messages) {
				if (message.error) throw new Error(message.error);
				events.push(message.event);
			}
		} else {
			for await (const event of harness.run(command)) events.push(event);
		}
	}
	await send(start);
	if (!start.tools.length) {
		assert.deepEqual(
			events.map((e) => e.kind),
			["started", "progress", "candidate"],
		);
		assert.equal(events.at(-1).text, start.input);
		assert.equal(current.candidate, start.input);
		assert.deepEqual(current.results, []);
		assert.deepEqual(current.pending, []);
		return { events, current };
	}
	const { version, runId, calls, revision } = events.at(-1);
	assert.deepEqual(calls, [
		{ id: "C", name: "add", arguments: { left: 7, right: 5 } },
	]);
	const [call] = calls;
	const control = (kind) => ({
		version,
		runId,
		revision: current.revision,
		kind,
	});
	await send(control("suspend"));
	await send(control("resume"));
	assert.deepEqual(current.pending, calls);
	assert.equal(events.filter((e) => e.kind === "calls").length, 1);
	if (permit) {
		if (remote) hostedCalls++;
		else localCalls++;
		authorized = {
			runId,
			call,
			outcome: {
				kind: "value",
				value: call.arguments.left + call.arguments.right,
			},
		};
	} else {
		authorized = {
			runId,
			call,
			outcome: { kind: "denied", reason: "Permission denied" },
		};
	}
	const deliver = { ...control("results"), results: [authorized] };
	const before = structuredClone(current);
	await assert.rejects(send({ ...deliver, revision }), /revision/i);
	await assert.rejects(send({ ...deliver, version: 0 }), /version/i);
	assert.deepEqual(current, before);
	await send(deliver);
	const done = events.at(-1);
	assert.equal(done.kind, "candidate");
	assert.equal(done.text, permit ? "12" : "Calculation unavailable.");
	assert.deepEqual(
		[localCalls, hostedCalls],
		!permit ? [0, 0] : remote ? [0, 1] : [1, 0],
	);
	assert.deepEqual(current.results, [authorized]);
	assert.equal(
		current.results.filter((result) => result.outcome.kind === "effect").length,
		0,
	);
	return { events, current };
}
const plain = {
	...request,
	input: "Hello",
	instructions: "Repeat the input.",
	tools: [],
};
assert.deepEqual(await exercise(true, plain), await exercise(false, plain));
for (const permit of [true, false])
	assert.deepEqual(
		await exercise(true, request, permit),
		await exercise(false, request, permit),
	);
