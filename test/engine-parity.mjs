import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { createDshEngine } from "@acuo/theseus/dsh";

const [route, snapshot] = process.argv.slice(2);
const reference = route === "reference";
const createEngine = reference
	? createDshEngine
	: (await import("@acuo/theseus/engine")).createEngine;
const budget = { contextTokens: 8192, outputTokens: 1024 };
const id = { version: protocolVersion, runId: "notebook" };
const tools = ["delegate", "read", "append"].map((name) => ({
	name,
	description: `Use ${name} for the selected note.`,
	schema: {
		type: "object",
		properties: { text: { type: "string" } },
		required: ["text"],
		additionalProperties: false,
	},
}));
const call = (id, name, text) => ({ id, name, arguments: { text } });
const batches = [
	[
		call("task", "delegate", "Which note?"),
		call("a", "append", "Iris"),
		call("b", "append", "Moss"),
	],
	[call("proof", "read", "Iris")],
	[call("other", "read", "Moss")],
];
const instructions = "Use confirmed facts.\nKeep the original order.";
const start = {
	...id,
	kind: "start",
	input: "Check the note. Add Iris and Moss.",
	instructions,
	tools: tools.map((tool) => ({ ...tool, hostOnly: "local" })),
};
const answer = "Iris was saved. Permission to add Moss was denied.";
const claims = [
	{ label: "add Iris", kind: "completed" },
	{ label: "add Moss", kind: "denied" },
];
const digest = (value) => createHash("sha256").update(value).digest("hex");
const traces = [];
function observe(kind, value) {
	traces.push([kind, digest(JSON.stringify(value))]);
}
function normalize(turn, context) {
	const request = structuredClone({ turn, context });
	if (context.purpose === "compaction") {
		assert.equal(context.toolChoice, "none");
		const last = request.context.messages.at(-1);
		if (reference) {
			assert.equal(
				digest(last.content),
				"3b7aa71f525b9a82afc2f1747c4434ceb7b3bc1fadf8b64c37c4e97db70d074b",
			);
			const estimated = Math.ceil(last.content.length / 4);
			last.content = last.content.replace(
				/empty section \p{Dash_Punctuation} never drop/u,
				"empty section, never drop",
			);
			assert.equal(Math.ceil(last.content.length / 4), estimated);
		}
		assert.ok(last.content.includes("empty section, never drop"));
	} else assert.equal(context.toolChoice, "auto");
	return request;
}

function memory() {
	let saved;
	return {
		load: () => structuredClone(saved),
		commit(state, revision) {
			if ((saved?.revision ?? 0) !== revision) return false;
			saved = JSON.parse(JSON.stringify(state));
			return true;
		},
	};
}
const started = performance.now();
const engine = createEngine(budget);
const delegate = createHarness({
	engine,
	store: memory(),
	verifyResult: () => false,
	async *model(turn, _, context) {
		observe("delegated request", { turn, context });
		yield { kind: "candidate", text: "The selected note is Iris." };
	},
});
async function delegateNote(input) {
	const events = await Array.fromAsync(
		delegate.run({ ...start, input, tools: [], runId: "delegate" }),
	);
	const result = events.at(-1);
	assert.equal(result.kind, "candidate");
	assert.equal(result.text, "The selected note is Iris.");
	return { text: result.text, details: "Delegated evidence. ".repeat(550) };
}

const store = memory();
const ledger = [];
const lines = [];
const attempts = [];
const approvals = [];
const requests = [];
const ready = Promise.withResolvers();
const release = Promise.withResolvers();
let batch = 0;
function connect() {
	return createHarness({
		engine,
		store,
		verifyResult: (result) =>
			ledger.some((entry) => isDeepStrictEqual(entry, result)),
		answers: {
			subjects: () =>
				claims.map(({ label }, i) => ({
					kind: "action",
					label,
					callId: i ? "b" : "a",
				})),
			claims: (text) => (text === answer ? claims : []),
			correct({ turn, draft, evidence }) {
				assert.deepEqual(turn.results, ledger);
				assert.deepEqual(evidence, claims);
				assert.equal(draft, "I saved both lines.");
				return answer;
			},
		},
		async *model(turn, signal, context) {
			signal.throwIfAborted();
			assert.deepEqual(turn.tools, tools);
			assert.equal(context.contextTokens, budget.contextTokens);
			assert.equal(context.outputTokens, budget.outputTokens);
			assert.deepEqual(context.messages[0], {
				role: "system",
				content: instructions,
			});
			assert.deepEqual(
				turn.results.map((r) => r.call.id),
				context.messages.filter((m) => m.role === "tool").map((m) => m.callId),
			);
			const request = normalize(turn, context);
			observe("model", request);
			requests.push(context.purpose);
			if (context.purpose === "compaction") {
				yield { kind: "progress", text: "private summary" };
				yield { kind: "candidate", text: "Iris was saved. Moss was denied." };
			} else if (batch < batches.length) {
				yield { kind: "progress", text: "Checking" };
				yield {
					kind: "calls",
					calls: batches[batch++],
					reasoning: "internal",
					text: "Reading",
				};
			} else {
				assert.ok(
					context.messages.some((m) =>
						m.content.includes("<compacted-summary>"),
					),
				);
				yield { kind: "candidate", text: "I saved both lines." };
			}
		},
	});
}

function capture(event) {
	const { checkpoint, ...state } = store.load();
	assert.doesNotMatch(
		JSON.stringify(event),
		/private summary|internal|checkpoint/,
	);
	observe(event.kind, {
		event,
		state,
		log: checkpoint && {
			runId: checkpoint.runId,
			version: checkpoint.version,
			resultKinds: checkpoint.resultKinds,
			calls: checkpoint.events
				.filter((e) => e.type === "tool/call")
				.map((e) => e.data),
			results: checkpoint.events
				.filter((e) => e.type === "tool/result")
				.map(({ data: { message } }) => [
					message.toolCallId,
					message.isError,
					message.content,
				]),
		},
	});
}
const current = (kind, fields = {}) => ({
	...id,
	kind,
	revision: store.load().revision,
	...fields,
});
async function send(command) {
	for await (const event of connect().run(command)) capture(event);
}
async function restart() {
	const before = store.load();
	await send(current("suspend"));
	await send(current("resume"));
	if (before.pending.length)
		assert.deepEqual(store.load().checkpoint, before.checkpoint);
}
async function service(request) {
	const {
		name,
		arguments: { text },
	} = request;
	if (name === "delegate")
		return { kind: "value", value: await delegateNote(text) };
	if (name === "append") {
		approvals.push(request.id);
		if (text === "Moss") return { kind: "denied", reason: "Permission denied" };
		attempts.push(request.id);
		return { kind: "effect", receipt: { line: lines.push(text), text } };
	}
	return text === "Iris"
		? { kind: "value", value: "Verified Iris. ".repeat(750) }
		: { kind: "failed", reason: "Unavailable" };
}

await send(start);
for (const [index, calls] of batches.entries()) {
	assert.deepEqual(store.load().pending, calls);
	await restart();
	const results = [];
	for (const call of calls)
		results.push({ runId: id.runId, call, outcome: await service(call) });
	const command = current("results", { results });
	if (!index) {
		await assert.rejects(send(command), /could not verify/);
		await restart();
		command.revision = store.load().revision;
	}
	ledger.push(...structuredClone(results));
	if (!index) {
		const stream = connect().run(command);
		const accepted = (await stream.next()).value;
		assert.equal(accepted.kind, "accepted");
		capture(accepted);
		await stream.return();
		await restart();
	} else await send(command);
	const saved = store.load();
	await assert.rejects(
		send(command),
		saved.status === "answered"
			? /Missing engine checkpoint/
			: /Stale revision/,
	);
	assert.deepEqual(store.load(), saved);
	if (index === 1 && snapshot) {
		assert.ok(
			saved.checkpoint.events.some((e) => e.surfaceOp?.op === "replace"),
		);
		if (reference || route === "save-native") {
			assert.equal(saved.checkpoint.engine, reference ? "dsh" : "theseus");
			writeFileSync(snapshot, JSON.stringify(saved));
		} else {
			const prior = JSON.parse(readFileSync(snapshot, "utf8"));
			assert.equal(
				prior.checkpoint.engine,
				route === "resume-native" ? "theseus" : "dsh",
			);
			assert.deepEqual(prior.pending, saved.pending);
			assert.deepEqual(prior.results, saved.results);
			assert.equal(store.commit(prior, saved.revision), true);
		}
	}
}
assert.equal(store.load().candidate, answer);
assert.deepEqual(store.load().results, ledger);
assert.deepEqual(approvals, ["a", "b"]);
assert.deepEqual(attempts, ["a"]);
assert.deepEqual(lines, ["Iris"]);
assert.deepEqual(requests, [
	"conversation",
	"conversation",
	"compaction",
	"conversation",
	"conversation",
]);
observe("service", { approvals, attempts, lines, ledger });
const final = store.load();
const stopStore = memory();
const cancelled = createHarness({
	store: stopStore,
	engine,
	verifyResult: () => false,
	async *model(turn, signal, context) {
		observe("stop", { turn, context });
		ready.resolve(signal);
		await release.promise;
		yield { kind: "calls", calls: [call("late", "append", "Moss")] };
	},
});
const stream = cancelled.run(start);
assert.equal((await stream.next()).value.kind, "started");
const next = stream.next();
const signal = await ready.promise;
for await (const event of cancelled.run({ ...id, kind: "cancel", revision: 1 }))
	observe("stop event", event);
assert.ok(signal.aborted);
release.resolve();
assert.ok((await next).done);
assert.deepEqual(stopStore.load().pending, []);
assert.equal(stopStore.load().status, "cancelled");
assert.deepEqual(store.load(), final);
for (const model of [
	() => [{ kind: "candidate", text: "Ready." }],
	function* () {
		yield { kind: "progress", text: "Checking" };
		yield { kind: "candidate", text: "Ready." };
	},
]) {
	const script = createHarness({
		store: memory(),
		engine,
		verifyResult: () => false,
		model,
	});
	const events = await Array.fromAsync(script.run({ ...start, tools: [] }));
	assert.equal(events.at(-1).text, "Ready.");
	observe("scripted replies", events);
}

async function boundary(
	instructions,
	hide,
	size,
	expected,
	resumedOutput = 256,
) {
	const definitions = ["a", "b"].map((name) => ({
		name,
		description: "test",
		schema: { type: "object" },
	}));
	const store = memory();
	const requests = [];
	let serial = 0;
	const makeHarness = () =>
		createHarness({
			engine: createEngine({
				contextTokens: 1536,
				outputTokens: serial === 4 ? resumedOutput : 256,
			}),
			store,
			verifyResult: () => true,
			async *model(turn, signal, context) {
				signal.throwIfAborted();
				assert.equal(context.contextTokens, 1536);
				assert.equal(context.outputTokens, serial === 4 ? resumedOutput : 256);
				requests.push(context.purpose);
				observe("budget", normalize(turn, context));
				if (context.purpose === "compaction")
					yield { kind: "candidate", text: "short" };
				else if (serial === 4) yield { kind: "candidate", text: "Verified." };
				else
					yield {
						kind: "calls",
						text: "read",
						reasoning: "think",
						calls: [1, 2].map((x) => ({
							id: String(serial++),
							name: "a",
							arguments: { x },
						})),
					};
			},
		});
	const send = (command) =>
		Array.fromAsync(
			makeHarness().run(
				{ ...id, ...command },
				() => new Set(hide && serial === 2 ? ["a"] : ["a", "b"]),
			),
		);
	await send({
		kind: "start",
		input: "test",
		instructions,
		tools: definitions,
	});
	for (let i = 0; i < 2; i++) {
		const { pending, revision } = store.load();
		await send({
			kind: "results",
			revision,
			results: pending.map((call, i) => ({
				call,
				runId: id.runId,
				outcome: { kind: "value", value: "x".repeat(i ? size : 20) },
			})),
		});
	}
	assert.deepEqual(requests, [
		"conversation",
		"conversation",
		...(expected ? ["compaction"] : []),
		"conversation",
	]);
	assert.equal(store.load().candidate, "Verified.");
}

for (const [instructions, hide, threshold, resumedOutput] of [
	["", false, 1565],
	["", false, 1693, 512],
	["", false, 1501, 128],
	["", true, 1561],
	[" This is an instruction. ", false, 1545],
	[" This is an instruction. ", true, 1541],
]) {
	await boundary(instructions, hide, threshold - 1, false, resumedOutput);
	await boundary(instructions, hide, threshold, true, resumedOutput);
}

console.log(
	JSON.stringify({
		traces,
		requests,
		writes: lines.length,
		attempts: attempts.length,
		elapsedMs: performance.now() - started,
	}),
);
