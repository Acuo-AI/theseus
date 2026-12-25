import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { createEngine } from "@acuo/theseus/engine";
import { createDispatcher } from "@acuo/theseus/tools";

const range = "Is the range light available?";
const kitchen = "Are the kitchen lights on?";
const tool = {
	name: "read",
	description: "Read available light states for the room or named light.",
	schema: {
		type: "object",
		properties: { target: { type: "string" } },
		required: ["target"],
		additionalProperties: false,
	},
};

function predict({ turn, context, correction, misread }) {
	const { input, results } = turn;
	const request = (target) => ({
		kind: "calls",
		calls: [{ id: target, name: turn.tools[0].name, arguments: { target } }],
	});
	const answer = (text) => ({ kind: "candidate", text });
	const values = results.flatMap((r) =>
		r.outcome.kind === "value" ? [r.outcome.value] : [],
	);
	const states = Object.assign({}, ...values.map((v) => v.states));
	if (context?.purpose === "compaction")
		return answer("Counter state " + String(states.counter));
	if (!results.length) return request(input === range ? "range" : "kitchen");
	if (input === range) {
		const available = states.range.reachable;
		return answer(
			(misread && !correction ? !available : available)
				? "Available."
				: "Unavailable.",
		);
	}
	if (results.some((r) => r.outcome.kind === "failed"))
		return answer("Island state unknown.");
	if (!("island" in states)) return request("island");
	const counter =
		states.counter ??
		context.messages
			.find((m) => m.content.includes("Counter state "))
			?.content.split("Counter state ")[1]
			.startsWith("true");
	assert.equal(typeof counter, "boolean");
	return answer(
		counter !== states.island ? "Mixed." : counter ? "All on." : "All off.",
	);
}

function endpoint() {
	const log = [];
	return (request) => {
		const reply = predict(request);
		log.push(
			request.context?.purpose === "compaction"
				? "summary"
				: request.correction
					? "correction"
					: reply.kind === "candidate"
						? "answer"
						: request.turn.results.length
							? "lookup"
							: "select",
		);
		return { reply, log: [...log] };
	};
}

async function replay(engine, send, options) {
	const {
		input,
		partial,
		fail,
		large,
		misread,
		stop,
		toolDelay = 0,
		answerDelay = 0,
		pause = 0,
		verifyDelay = 0,
	} = options;
	const id = { version: protocolVersion, runId: "lights" };
	let saved;
	const store = {
		load: () => saved,
		commit(state, previous) {
			assert.equal(saved?.revision ?? 0, previous);
			saved = state;
			return true;
		},
	};
	let time = 0;
	const reads = [];
	const evidence = [];
	const requests = [];
	const accepted = [];
	const afterAcceptance = [];
	const drafts = [];
	let serviceLog;
	let lastReply;
	let observedAbort = false;
	const handler = {
		tool,
		authorize: (_, signal) => signal,
		execute(request) {
			const { target } = request.call.arguments;
			reads.push(target);
			time += 11 + toolDelay;
			const states =
				target === "range"
					? { range: options.range }
					: target === "island"
						? { island: options.island }
						: {
								counter: options.counter,
								...(partial ? {} : { island: options.island }),
							};
			const outcome =
				fail && target === "island"
					? { kind: "failed", reason: "Offline" }
					: {
							kind: "value",
							value: {
								states,
								detail: large ? "verified evidence ".repeat(600) : "",
							},
						};
			const result = { ...request, outcome };
			evidence.push(structuredClone(result));
			lastReply = time;
			return result;
		},
	};
	const dispatcher = createDispatcher({ store, handlers: () => [handler] });
	const harness = createHarness({
		store,
		engine,
		verifyResult(result) {
			assert.deepEqual(
				result,
				evidence.find((r) => r.call.id === result.call.id),
			);
			time += 2 + verifyDelay;
			return true;
		},
		async *model(turn, signal, context) {
			async function ask(correction) {
				const at = time;
				const { reply, log } = await send({
					turn,
					context,
					correction,
					misread,
				});
				serviceLog = log;
				const purpose =
					context?.purpose === "compaction"
						? "summary"
						: correction
							? "correction"
							: !turn.results.length
								? "select"
								: reply.kind === "calls"
									? "lookup"
									: "answer";
				requests.push({ at, purpose });
				time += 7 + (purpose === "answer" ? answerDelay : 0);
				return reply;
			}
			let response = await ask(false);
			if (context?.purpose !== "compaction") {
				yield { kind: "progress", text: "Reading" };
				yield { kind: "progress", text: "…" };
				if (response.kind === "candidate") {
					drafts.push(response.text);
					if (
						input === range &&
						(response.text === "Available.") !==
							turn.results[0].outcome.value.states.range.reachable
					)
						response = await ask(true);
					if (stop) {
						for await (const event of harness.run({
							...id,
							kind: "cancel",
							revision: saved.revision,
						}))
							assert.equal(event.kind, "cancelled");
						observedAbort = signal.aborted;
					}
				}
			}
			yield response;
		},
	});
	let command = {
		...id,
		kind: "start",
		input,
		instructions: "Answer using current light states.",
		tools: dispatcher.discover(),
	};
	const answers = [];
	while (command) {
		const events = harness.run(command);
		command = undefined;
		for await (const event of events) {
			if (event.kind === "accepted") {
				accepted.push(time);
				time += pause;
				afterAcceptance.push(time);
			}
			if (event.kind === "candidate")
				answers.push({ text: event.text, at: time });
			if (event.kind !== "calls") continue;
			const report = await dispatcher.dispatch(event);
			assert.equal(report.status, "complete");
			command = {
				...id,
				kind: "results",
				revision: event.revision,
				results: report.results,
			};
		}
	}
	const purposes = requests.map((r) => r.purpose);
	assert.deepEqual(serviceLog, purposes);
	assert.equal(
		requests.findLast((r) => r.purpose === "answer").at,
		afterAcceptance.at(-1) + (purposes.includes("summary") ? 7 : 0),
	);
	assert.deepEqual(saved.results, evidence);
	assert.ok(
		evidence.every((r) => ["value", "failed"].includes(r.outcome.kind)),
	);
	assert.deepEqual(answers, stop ? [] : [{ text: saved.candidate, at: time }]);
	assert.equal(saved.status, stop ? "cancelled" : "answered");
	assert.equal(observedAbort, Boolean(stop));
	return {
		reads,
		purposes,
		drafts,
		answer: saved.candidate,
		before: requests.filter((r) => r.at < lastReply).length,
		after: requests.filter((r) => r.at >= lastReply).length,
		evidence: lastReply,
		accepted: accepted.at(-1),
		tail: time - lastReply,
		total: time,
	};
}

async function compare(send, label, withEngine) {
	const engine = withEngine
		? createEngine({ contextTokens: 8192, outputTokens: 1024 })
		: undefined;
	const run = (overrides = {}) =>
		replay(engine, send(), {
			input: range,
			range: { reachable: true, on: false },
			counter: true,
			island: false,
			...overrides,
		});
	const normal = await run();
	assert.deepEqual(normal, {
		reads: ["range"],
		purposes: ["select", "answer"],
		drafts: ["Available."],
		answer: "Available.",
		before: 1,
		after: 1,
		evidence: 18,
		accepted: 20,
		tail: 9,
		total: 27,
	});
	const mixed = await run({ input: kitchen });
	assert.deepEqual(mixed, {
		...normal,
		reads: ["kitchen"],
		drafts: ["Mixed."],
		answer: "Mixed.",
	});
	assert.equal(
		(await run({ range: { reachable: false, on: false } })).answer,
		"Unavailable.",
	);
	assert.equal((await run({ input: kitchen, island: true })).answer, "All on.");
	assert.equal(
		(await run({ input: kitchen, counter: false })).answer,
		"All off.",
	);
	for (const fail of [false, true]) {
		const second = await run({ input: kitchen, partial: true, fail });
		assert.deepEqual(second.reads, ["kitchen", "island"]);
		assert.deepEqual(second.purposes, ["select", "lookup", "answer"]);
		assert.equal(second.answer, fail ? "Island state unknown." : "Mixed.");
	}
	const fixed = await run({ misread: true });
	assert.deepEqual(fixed.drafts, ["Unavailable."]);
	assert.equal(fixed.answer, "Available.");
	assert.deepEqual(fixed.purposes, ["select", "answer", "correction"]);
	assert.deepEqual(fixed.reads, ["range"]);
	assert.equal(fixed.after, 2);
	if (withEngine) {
		const compact = await run({ input: kitchen, partial: true, large: true });
		assert.equal(compact.answer, "Mixed.");
		assert.deepEqual(compact.purposes, [
			"select",
			"lookup",
			"summary",
			"answer",
		]);
	}
	await run({ stop: true });
	for (const delay of ["toolDelay", "verifyDelay", "answerDelay", "pause"]) {
		const slow = await run({ [delay]: 50 });
		assert.deepEqual(slow, {
			...normal,
			total: 77,
			evidence: delay === "toolDelay" ? 68 : 18,
			accepted: ["toolDelay", "verifyDelay"].includes(delay) ? 70 : 20,
			tail: delay === "toolDelay" ? 9 : 59,
		});
	}
	console.log(
		label,
		withEngine ? "Theseus" : "direct",
		"range and kitchen correct",
		normal.purposes.join(", "),
		normal.reads.length,
		"read each",
		normal.evidence,
		normal.accepted,
		normal.tail,
		normal.total,
		"simulated ms",
	);
}

if (process.argv[2] === "serve") {
	let predictNext;
	process.on("message", ({ reset, request }) => {
		if (reset) predictNext = endpoint();
		process.send(predictNext(request));
	});
} else {
	const service = fork(import.meta.filename, ["serve"]);
	try {
		for (const withEngine of [false, true]) {
			await compare(endpoint, "local", withEngine);
			await compare(
				() => {
					let reset = true;
					return async (request) => {
						const response = once(service, "message");
						service.send({ request, reset });
						reset = false;
						return (await response)[0];
					};
				},
				"remote",
				withEngine,
			);
		}
	} finally {
		service.disconnect();
	}
}
