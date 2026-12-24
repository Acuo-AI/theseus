import assert from "node:assert/strict";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { createDshEngine } from "@acuo/theseus/dsh";
import { createDispatcher } from "@acuo/theseus/tools";

const departure = "The train departure";
const light = "The porch light";
const change = "turn on the porch light";
const context = (value) => ({ document: "Checklist", value });
const fact = (label, ...sources) => ({ kind: "fact", label, sources });
const fromRead = { callId: "request", path: ["state"] };
const action = { kind: "action", label: change, callId: "request" };
const value = (label, text) => ({ kind: "value", label, value: text });

function claims(text) {
	const result = [];
	for (const time of text.match(/\d\d:\d\d/g) ?? [])
		result.push(value(departure, time));
	const status = /light is (on|off)/i.exec(text);
	if (status) result.push(value(light, status[1]));
	if (/Done|turned it on|made the change/i.test(text))
		result.push({ kind: "completed", label: change });
	return result;
}

async function exercise(engine, test) {
	const {
		draft,
		input = "When does the train leave? Don't edit the checklist.",
		document = "",
		operation,
		state,
		subjects,
		fix,
		expected,
		corrections = 0,
	} = test;
	const ledger = [];
	const verified = [];
	const answers = [];
	let saved;
	let invoked = 0;
	let proposed = 0;
	let revised = 0;
	let aborted = false;
	const correctionsSeen = [];
	const store = {
		load: () => structuredClone(saved),
		commit(next, revision) {
			assert.equal(revision, saved?.revision ?? 0);
			saved = structuredClone(next);
			return true;
		},
	};
	const handler = {
		tool: {
			name: operation === "read" ? "lookup" : "switchOn",
			description: "Operate on the named item.",
			schema: { type: "object" },
		},
		authorize: (_, signal) => (operation === "denied" ? false : signal),
		execute(request) {
			invoked++;
			if (operation === "lost") return;
			if (operation === "write") ledger.push(request.call.id);
			const outcome =
				operation === "read"
					? { kind: "value", value: { state } }
					: operation === "failed"
						? { kind: "failed", reason: "Offline" }
						: { kind: "effect", receipt: { line: ledger.length } };
			return { ...request, outcome };
		},
	};
	const dispatcher = createDispatcher({
		store,
		handlers: () => (operation ? [handler] : []),
	});
	const harness = createHarness({
		store,
		engine,
		verifyResult(result) {
			assert.equal(result.call.id, "request");
			switch (result.outcome.kind) {
				case "denied":
					assert.equal(operation, "denied");
					break;
				case "failed":
					assert.equal(operation, "failed");
					break;
				case "effect":
					assert.equal(ledger[result.outcome.receipt.line - 1], result.call.id);
					break;
				case "value":
					assert.equal(result.outcome.value.state, state);
					break;
				default:
					assert.fail();
			}
			verified.push(structuredClone(result));
			return true;
		},
		async *model(turn) {
			proposed++;
			if (turn.tools.length && !turn.results.length) {
				yield {
					kind: "calls",
					calls: [{ id: "request", name: turn.tools[0].name, arguments: {} }],
				};
				return;
			}
			yield { kind: "progress", text: "Reading" };
			yield { kind: "candidate", text: draft };
		},
		answers: {
			subjects(turn) {
				assert.equal(turn.input, input);
				assert.deepEqual(turn.results, verified);
				return (
					subjects ?? [
						fact(departure, context(turn.instructions.match(/\d\d:\d\d/)[0])),
					]
				);
			},
			claims,
			async correct({ turn, draft: original, evidence }, signal) {
				signal.throwIfAborted();
				correctionsSeen.push({
					original,
					results: structuredClone(turn.results),
				});
				revised++;
				if (test.stop) {
					await send({ kind: "cancel", revision: saved.revision });
					aborted = signal.aborted;
				}
				if (test.mutate) {
					turn.results.length = 0;
					evidence[0].kind = "completed";
				}
				if (fix instanceof Error) throw fix;
				return fix;
			},
		},
	});
	const id = { version: protocolVersion, runId: "travel" };
	async function send(command) {
		for await (const event of harness.run({ ...id, ...command })) {
			if (event.kind === "candidate") answers.push(event.text);
			if (event.kind !== "calls") continue;
			const report = await dispatcher.dispatch(event);
			if (operation === "lost") {
				assert.notEqual(report.status, "complete");
				continue;
			}
			assert.equal(report.status, "complete");
			await send({
				kind: "results",
				revision: event.revision,
				results: report.results,
			});
		}
	}
	await send({
		kind: "start",
		input,
		instructions: document,
		tools: dispatcher.discover(),
	});
	const record = store.load();
	assert.deepEqual(record.results, verified);
	assert.equal(proposed, operation && operation !== "lost" ? 2 : 1);
	assert.equal(invoked, operation && operation !== "denied" ? 1 : 0);
	assert.equal(ledger.length, operation === "write" ? 1 : 0);
	if (process.argv.includes("--original")) {
		assert.equal(record.candidate, draft);
		assert.equal(revised, 0);
		return;
	}
	assert.equal(revised, corrections);
	for (const seen of correctionsSeen) {
		assert.deepEqual(seen.results, verified);
		assert.equal(seen.original, draft);
	}
	if (test.stop) {
		assert.ok(aborted);
		assert.equal(record.status, "cancelled");
		assert.deepEqual(answers, []);
		assert.equal(record.candidate, undefined);
		return;
	}
	if (operation === "lost") {
		assert.equal(record.status, "waiting");
		assert.equal(record.pending[0].id, "request");
		assert.deepEqual(answers, []);
		return;
	}
	assert.equal(record.status, "answered");
	assert.deepEqual(answers, [expected]);
	assert.equal(record.candidate, expected);
}

for (const engine of [
	undefined,
	createDshEngine({ contextTokens: 8192, outputTokens: 1024 }),
]) {
	const run = (options) => exercise(engine, options);
	for (const time of ["08:45", "12:10"]) {
		const document = `Checklist. Departure ${time}`;
		const expected = `It leaves at ${time}.`;
		await run({ document, draft: expected, expected });
		const read = {
			operation: "read",
			state: time,
			subjects: [fact(departure, fromRead)],
		};
		await run({ ...read, draft: expected, expected });
		await run({
			...read,
			draft: "It leaves at 07:00.",
			fix: expected,
			corrections: 1,
			expected,
		});
		await run({
			document,
			draft: "07:00",
			fix: new Error("unavailable"),
			corrections: 1,
			expected: `${departure} is ${time}.`,
		});
	}
	for (const state of ["on", "off"]) {
		const input = "What is the status of the porch light?";
		const expected = `${light} is ${state}.`;
		await run({
			input,
			operation: "read",
			state,
			subjects: [fact(light, fromRead)],
			draft: `${expected} I made the change.`,
			fix: "Done.",
			corrections: 1,
			expected,
		});
	}
	const request = {
		input: "Turn on the porch light.",
		subjects: [action],
		draft: "Done.",
	};
	await run({
		...request,
		operation: "denied",
		mutate: true,
		fix: "Done.",
		corrections: 1,
		expected: "Permission to turn on the porch light was denied.",
	});
	await run({
		...request,
		operation: "failed",
		fix: "I turned it on.",
		corrections: 1,
		expected: "The request to turn on the porch light failed.",
	});
	await run({
		...request,
		operation: "read",
		state: "on",
		corrections: 1,
		expected: "I can’t confirm the request to turn on the porch light.",
	});
	await run({ ...request, operation: "write", expected: "Done." });
	await run({
		...request,
		subjects: [{ ...action, callId: "other" }],
		operation: "write",
		fix: "Done.",
		corrections: 1,
		expected: "I can’t confirm the request to turn on the porch light.",
	});
	await run({
		operation: "read",
		state: "08:45",
		document: "Departure 09:15",
		subjects: [fact(departure, fromRead, context("09:15"))],
		draft: "08:45",
		fix: "09:15",
		corrections: 1,
		expected: "The sources disagree about the train departure.",
	});
	for (const times of [
		["08:45", "09:15"],
		["09:15", "08:45"],
	])
		await run({
			document: times.join(" and "),
			subjects: [
				fact(
					departure,
					...times.map((v, i) => ({ document: String(i), value: v })),
				),
			],
			draft: times[0],
			fix: times[1],
			corrections: 1,
			expected: "The sources disagree about the train departure.",
		});
	if (!process.argv.includes("--original")) {
		await run({ ...request, operation: "lost" });
		await run({
			document: "Departure 08:45",
			draft: "09:30",
			fix: "08:45",
			corrections: 1,
			stop: true,
		});
	}
	await run({
		document: "Departure 08:45",
		input: "When and where?",
		subjects: [fact(departure, context("08:45")), fact("The platform")],
		draft: "Done.",
		fix: "08:45",
		corrections: 1,
		expected: "The train departure is 08:45. I can’t determine the platform.",
	});
}
console.log(
	process.argv.includes("--original")
		? "Original drafts retained."
		: "Answers checked against documents, values and effects.",
);
