import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { createEngine, modelMessages } from "../src/engine.ts";
import {
	createHarness,
	protocolVersion,
	type Command,
	type Event,
	type Engine,
	type Model,
	type ModelContext,
	type RunState,
	type Tool,
	type ToolCall,
	type ToolResult,
} from "../src/index.ts";

const tools: Tool[] = [
	{
		name: "read",
		description: "Read a host approved file.",
		schema: {
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
			additionalProperties: false,
		},
	},
	{
		name: "write",
		description: "Write a host approved file.",
		schema: {
			type: "object",
			properties: { path: { type: "string" }, content: { type: "string" } },
			required: ["path", "content"],
			additionalProperties: false,
		},
	},
];
const run = { version: protocolVersion, runId: "fixture" } as const;
const start = {
	...run,
	kind: "start",
	input: "Fix the project and verify the result.",
	instructions: "Complete the assignment and verify it.",
	tools,
} satisfies Command;
const budget = { contextTokens: 131072, outputTokens: 65536 };
const small = { contextTokens: 8192, outputTokens: 1024 };
const read = (id: string): ToolCall => ({
	id,
	name: "read",
	arguments: { path: "fixture.txt" },
});
const write: ToolCall = {
	id: "write-1",
	name: "write",
	arguments: { path: "fixture.txt", content: "2" },
};
const continuation =
	"Continue the assignment using the saved tool results. Do not repeat completed actions.";
const summary =
	"Read results verified. Preserve completed writes and continue the assignment.";

test("a resumed turn reads current instructions and reminders and omits a withdrawn observation", async () => {
	const request = read("private");
	let updated = false;
	const engine = createEngine({
		...budget,
		context(turn) {
			assert.equal(turn.instructions, start.instructions);
			return {
				instructions: updated ? "Use the new scope." : turn.instructions,
				history: [
					{ role: "user", content: "Earlier question." },
					{ role: "assistant", content: "Earlier answer." },
				],
				temporary: [updated ? "Fresh reminder." : "Old reminder."],
			};
		},
	});
	const observed: ModelContext[] = [];
	const h = harness(async function* (turn, _, context) {
		assert.ok(context);
		observed.push(context);
		assert.deepEqual(turn.results, []);
		if (!updated) yield { kind: "calls", calls: [request] };
		else {
			assert.deepEqual(turn.tools, [tools[1]]);
			yield { kind: "candidate", text: "Ready." };
		}
	}, engine);
	await h.send(start);
	assert.doesNotMatch(JSON.stringify(h.state()), /reminder|Earlier/);
	const result: ToolResult = {
		runId: run.runId,
		call: request,
		outcome: { kind: "value", value: "Private note." },
	};
	h.authorized.push(result);
	const stream = h
		.connect()
		.run({ ...run, kind: "results", results: [result], revision: 2 });
	assert.equal((await stream.next()).value?.kind, "accepted");
	await stream.return();
	await h.send({ ...run, kind: "suspend", revision: 3 });
	updated = true;
	const events: Event[] = [];
	for await (const event of h
		.connect()
		.run({ ...run, kind: "resume", revision: 4 }, () => new Set(["write"])))
		events.push(event);
	assert.equal(events.at(-1)?.kind, "candidate");
	assert.equal(observed.length, 2);
	assert.equal(
		modelMessages({ results: [] }, observed[0]).at(-1)?.content,
		"Old reminder.",
	);
	const resumed = modelMessages({ results: [] }, observed[1]);
	assert.equal(resumed[0].content, "Use the new scope.");
	assert.deepEqual(resumed.slice(1, 3), observed[0].history);
	assert.equal(resumed.at(-1)?.content, "Fresh reminder.");
	assert.doesNotMatch(
		JSON.stringify(resumed),
		/Old reminder|Complete the assignment|Private note|fixture.txt/,
	);
	assert.deepEqual(h.state().results, [result]);
});

function harness(model: Model, engine: Engine = createEngine(budget)) {
	let saved: RunState | undefined;
	const authorized: ToolResult[] = [];
	const observed: Event[] = [];
	function connect() {
		return createHarness({
			engine,
			model,
			verifyResult(result) {
				const evidence = authorized.find((a) => a.call.id === result.call.id);
				return isDeepStrictEqual(result, evidence);
			},
			store: {
				load: (id) => (id === saved?.runId ? saved : undefined),
				commit(next, expected) {
					if ((saved?.revision ?? 0) !== expected) return false;
					saved = JSON.parse(JSON.stringify(next));
					return true;
				},
			},
		});
	}
	async function send(cmd: Command) {
		const events: Event[] = [];
		for await (const event of connect().run(cmd)) {
			assert.ok(!("checkpoint" in event));
			events.push(event);
			observed.push(event);
		}
		return events.at(-1);
	}
	function state() {
		assert.ok(saved);
		return saved;
	}
	async function submit(outcomes: ToolResult["outcome"][]) {
		const { revision, pending } = state();
		const results = pending.map((call, i) => ({
			call,
			runId: run.runId,
			outcome: outcomes[i],
		}));
		authorized.push(...results);
		return send({ ...run, kind: "results", revision, results });
	}
	return { connect, send, submit, state, authorized, observed };
}

test("the engine restores the read, change and verification transcript", async () => {
	const messages: ModelContext["messages"] = [
		{ role: "system", content: start.instructions },
		{ role: "user", content: start.input },
	];
	const calls = [read("read-1"), write, read("verify-1")];
	const results = [
		"Failing assertion: expected 2, received 1",
		"Saved",
		"Checks passed",
	];
	let index = 0;
	const h = harness(async function* (turn, _, context) {
		assert.deepEqual(turn.tools, tools);
		assert.ok(!("checkpoint" in turn));
		assert.deepEqual(context, {
			...budget,
			toolChoice: "auto",
			purpose: "conversation",
			messages,
		});
		if (index < calls.length) yield { kind: "calls", calls: [calls[index++]] };
		else
			yield { kind: "candidate", text: "The correction passed verification." };
	});
	let response = await h.send(start);
	for (const [i, call] of calls.entries()) {
		assert.equal(response?.kind, "calls");
		assert.deepEqual(h.state().pending, [call]);
		messages.push(
			{ role: "assistant", content: "", calls: [call] },
			{ role: "tool", callId: call.id, content: results[i] },
			{ role: "user", content: continuation },
		);
		response = await h.submit([{ kind: "value", value: results[i] }]);
	}
	assert.deepEqual(response, {
		...run,
		revision: 8,
		kind: "candidate",
		text: "The correction passed verification.",
	});
	assert.deepEqual(h.state().results, h.authorized);
	assert.equal(h.state().checkpoint, undefined);
});

test("real compaction requests four summaries without losing the five verified results", async () => {
	const purposes: string[] = [];
	const h = harness(async function* (turn, _, context) {
		assert.ok(context);
		assert.equal(context.contextTokens, 8192);
		assert.equal(context.outputTokens, 1024);
		assert.deepEqual(turn.tools, tools);
		assert.equal(context.messages[0].content, start.instructions);
		assert.deepEqual(
			context.messages.filter((m) => m.role === "system"),
			[context.messages[0]],
		);
		purposes.push(context.purpose);
		if (context.purpose === "compaction") {
			assert.equal(context.toolChoice, "none");
			assert.ok(context.messages.at(-1)?.content.includes("compaction engine"));
			yield { kind: "candidate", text: summary };
			return;
		}
		const n = purposes.filter((p) => p === "conversation").length - 1;
		assert.equal(context.toolChoice, "auto");
		assert.deepEqual(
			context.messages.filter(
				(m) => m.role === "user" && m.content === start.input,
			),
			[{ role: "user", content: start.input }],
		);
		if (n > 1) assert.ok(context.messages[1].content.includes(summary));
		const active = context.messages.filter((m) => m.role === "tool");
		assert.equal(active.length, n === 0 ? 0 : 1);
		assert.deepEqual(
			turn.results.map((r) => r.call.id),
			active.map((m) => m.callId),
		);
		if (n) assert.ok(active[0].content.startsWith(`Receipt ${n - 1}:`));
		if (n === 5)
			yield { kind: "candidate", text: "Completed after compaction." };
		else yield { kind: "calls", calls: [read(n ? `next-${n - 1}` : "read-1")] };
	}, createEngine(small));
	await h.send(start);
	for (let i = 0; i < 5; i++)
		await h.submit([
			{
				kind: "value",
				value: `Receipt ${i}: ${"verified evidence ".repeat(600)}`,
			},
		]);
	assert.deepEqual(purposes, [
		"conversation",
		"conversation",
		...Array(4).fill(["compaction", "conversation"]).flat(),
	]);
	assert.equal(h.state().candidate, "Completed after compaction.");
	assert.equal(h.state().results.length, 5);
	assert.deepEqual(h.state().results, h.authorized);
});

test("a restored batch requires both results in order before continuing", async () => {
	const calls = [read("a"), read("b")];
	const requests: ModelContext[] = [];
	const h = harness(async function* (turn, _, context) {
		assert.ok(context);
		requests.push(context);
		if (!turn.results.length) {
			yield { kind: "calls", calls };
			return;
		}
		assert.deepEqual(turn.results, h.authorized);
		yield { kind: "candidate", text: "Both verified." };
	});
	await h.send(start);
	await h.send({ ...run, kind: "suspend", revision: 2 });
	assert.deepEqual(await h.send({ ...run, kind: "resume", revision: 3 }), {
		...run,
		kind: "resumed",
		revision: 4,
		pending: calls,
	});
	const results = calls.map((call, i) => ({
		runId: run.runId,
		call,
		outcome: { kind: "value" as const, value: i ? "B" : "A" },
	}));
	for (const batch of [
		results.slice(0, 1),
		[...results].reverse(),
		[results[0], results[0]],
	]) {
		await assert.rejects(
			h.send({ ...run, kind: "results", revision: 4, results: batch }),
			/one result|in order/,
		);
		assert.equal(h.state().revision, 4);
		assert.equal(requests.length, 1);
	}
	await h.submit(results.map((r) => r.outcome));
	assert.deepEqual(requests[1].messages.slice(2), [
		{ role: "assistant", content: "", calls },
		{ role: "tool", callId: "a", content: "A" },
		{ role: "tool", callId: "b", content: "B" },
		{ role: "user", content: continuation },
	]);
	assert.equal(h.state().candidate, "Both verified.");
});

test("corrupt checkpoints cannot authorize a resume or consume a receipt", async () => {
	const h = harness(async function* () {
		yield { kind: "calls", calls: [write] };
	});
	await h.send(start);
	h.state().pending[0].arguments.content = "changed";
	await assert.rejects(
		h.submit([{ kind: "effect", receipt: { line: 1 } }]),
		/Mismatched saved call/,
	);
	assert.equal(h.state().revision, 2);
	assert.deepEqual(h.state().results, []);
	await h.send({ ...run, kind: "suspend", revision: 2 });
	const resume = { ...run, kind: "resume", revision: 3 } as const;
	await assert.rejects(h.send(resume), /Mismatched saved call/);
	h.state().pending = [write];
	h.state().checkpoint = { engine: "dsh", version: 2 };
	await assert.rejects(h.send(resume), /Invalid engine checkpoint/);
	delete h.state().checkpoint;
	await assert.rejects(h.send(resume), /Missing engine checkpoint/);
	assert.equal(
		(await h.send({ ...run, kind: "cancel", revision: 3 }))?.kind,
		"cancelled",
	);
});

for (const [format, tag] of [
	["historical", "dsh"],
	["current", "theseus"],
]) {
	test(`a ${format} checkpoint must match the run, calls and receipts before resuming`, async () => {
		let requests = 0;
		const calls = [write, read("check"), read("next")];
		const h = harness(async function* (turn) {
			requests++;
			yield { kind: "calls", calls: [calls[turn.results.length]] };
		});
		await h.send(start);
		await h.submit([{ kind: "effect", receipt: { line: 1 } }]);
		await h.send({ ...run, kind: "suspend", revision: 4 });
		const resume = { ...run, kind: "resume", revision: 5 } as const;
		const checkpoint = h.state().checkpoint;
		assert.ok(
			checkpoint &&
				typeof checkpoint === "object" &&
				!Array.isArray(checkpoint),
		);
		assert.equal(checkpoint.engine, "theseus");
		assert.equal(checkpoint.version, 1);
		const original = { ...checkpoint, engine: tag };
		const before = structuredClone(original);
		const count = h.observed.length;
		for (const [field, value] of Object.entries({
			runId: "other",
			engine: "other",
			version: 2,
			resultKinds: ["value"],
		})) {
			h.state().checkpoint = { ...original, [field]: value };
			await assert.rejects(
				h.send(resume),
				/Invalid engine checkpoint|Mismatched saved result/,
			);
		}
		h.state().checkpoint = original;
		h.state().pending = [read("other")];
		await assert.rejects(h.send(resume), /Mismatched saved call/);
		h.state().pending = [calls[1]];
		const saved = h.state().results[0];
		h.state().results[0] = {
			...saved,
			outcome: { kind: "effect", receipt: { line: 2 } },
		};
		await assert.rejects(h.send(resume), /Mismatched saved result/);
		h.state().results[0] = saved;
		assert.equal(h.state().revision, 5);
		assert.equal(h.observed.length, count);
		assert.equal(requests, 2);
		assert.equal((await h.send(resume))?.kind, "resumed");
		assert.deepEqual(h.state().checkpoint, before);
		assert.deepEqual(h.state().pending, [calls[1]]);
		await h.submit([{ kind: "value", value: "Checked" }]);
		assert.deepEqual(original, before);
		const next = h.state().checkpoint;
		assert.ok(next && typeof next === "object" && !Array.isArray(next));
		assert.equal(next.engine, "theseus");
		assert.equal(next.sessionId, checkpoint.sessionId);
		assert.deepEqual(h.state().results, h.authorized);
		assert.deepEqual(h.state().pending, [calls[2]]);
		assert.equal(requests, 3);
	});
}

test("a verified result survives interruption before the next engine turn", async () => {
	let requests = 0;
	const h = harness(async function* (turn) {
		requests++;
		if (!turn.results.length) yield { kind: "calls", calls: [write] };
		else yield { kind: "candidate", text: "Saved." };
	});
	await h.send(start);
	const result: ToolResult = {
		runId: run.runId,
		call: write,
		outcome: { kind: "effect", receipt: { line: 1 } },
	};
	h.authorized.push(result);
	const stream = h
		.connect()
		.run({ ...run, kind: "results", revision: 2, results: [result] });
	assert.equal((await stream.next()).value?.kind, "accepted");
	await stream.return();
	await h.send({ ...run, kind: "suspend", revision: 3 });
	h.state().results[0].outcome = { kind: "effect", receipt: { line: 2 } };
	await assert.rejects(
		h.send({ ...run, kind: "resume", revision: 4 }),
		/could not verify/,
	);
	assert.equal(requests, 1);
	assert.equal(h.state().revision, 4);
	assert.equal(h.state().status, "suspended");
	h.state().results[0] = result;
	await h.send({ ...run, kind: "resume", revision: 4 });
	assert.equal(requests, 2);
	assert.equal(h.state().candidate, "Saved.");
	assert.deepEqual(h.state().results, [result]);
	assert.equal(h.observed.filter((e) => e.kind === "calls").length, 1);
});

test("the model sees errors, receipts and previous reasoning without exposing private state in events", async () => {
	const calls = [read("a"), write, read("b")];
	const h = harness(async function* (turn, _, context) {
		if (!turn.results.length) {
			yield { kind: "progress", text: "Checking" };
			yield { kind: "calls", calls, reasoning: "internal", text: "Reading" };
			return;
		}
		assert.deepEqual(context?.messages.slice(2, -1), [
			{ role: "assistant", content: "Reading", reasoning: "internal", calls },
			{ role: "tool", callId: "a", content: "Unavailable" },
			{ role: "tool", callId: "write-1", content: '{"line":1}' },
			{ role: "tool", callId: "b", content: "Not allowed" },
		]);
		assert.ok(context);
		const visible = modelMessages(turn, context);
		assert.doesNotMatch(JSON.stringify(visible), /internal|"reasoning"|line/);
		assert.equal(visible.at(-3)?.content, '{"kind":"effect"}');
		assert.equal(context.messages.at(-3)?.content, '{"line":1}');
		yield {
			kind: "candidate",
			text: "Could not verify.",
			reasoning: "internal",
		};
	});
	await h.send(start);
	await h.submit([
		{ kind: "failed", reason: "Unavailable" },
		{ kind: "effect", receipt: { line: 1 } },
		{ kind: "denied", reason: "Not allowed" },
	]);
	assert.deepEqual(
		h.observed.filter((e) => e.kind === "progress").map((e) => e.text),
		["Checking", "Reading"],
	);
	assert.ok(!JSON.stringify(h.observed).includes("internal"));
	assert.equal(h.state().candidate, "Could not verify.");
	assert.deepEqual(h.state().results, h.authorized);
});

test("Stop reaches the active model and discards a late write", async () => {
	const entered = Promise.withResolvers<AbortSignal>();
	const release = Promise.withResolvers<void>();
	const h = harness(async function* (_, signal) {
		entered.resolve(signal);
		await release.promise;
		yield { kind: "calls", calls: [write] };
	});
	const connection = h.connect();
	const stream = connection.run(start);
	assert.equal((await stream.next()).value?.kind, "started");
	const late = stream.next();
	const signal = await entered.promise;
	for await (const event of connection.run({
		...run,
		kind: "cancel",
		revision: 1,
	}))
		assert.equal(event.kind, "cancelled");
	assert.ok(signal.aborted);
	release.resolve();
	assert.equal((await late).done, true);
	assert.equal(h.state().status, "cancelled");
	assert.deepEqual(h.state().pending, []);
	assert.equal(h.state().checkpoint, undefined);
});

test("invalid or incomplete responses cannot propose work or finish the run", async () => {
	const models: Model[] = [
		async function* () {
			yield { kind: "calls", calls: [write, write] };
		},
		async function* () {
			yield { kind: "calls", calls: [] };
		},
		async function* () {
			yield { kind: "calls", calls: [{ ...write, name: "unknown" }] };
		},
		async function* () {
			yield { kind: "calls", calls: [write], truncated: true };
		},
		async function* () {
			yield { kind: "candidate", text: "partial", truncated: true };
		},
		async function* () {
			yield { kind: "candidate", text: "   " };
		},
		async function* () {
			yield { kind: "progress", text: "Waiting" };
		},
		async function* () {
			yield { kind: "progress", text: "Checking" };
			throw new Error("provider failure");
		},
	];
	for (const model of models) {
		const h = harness(model);
		await assert.rejects(h.send(start));
		assert.equal(h.state().status, "running");
		assert.equal(h.state().candidate, undefined);
		assert.deepEqual(h.state().pending, []);
		assert.equal(h.state().checkpoint, undefined);
	}
});

test("previous evidence and each pending argument must agree with the engine log", async () => {
	const h = harness(async function* (turn) {
		yield {
			kind: "calls",
			calls: turn.results.length ? [read("check")] : [write],
		};
	});
	await h.send(start);
	await h.submit([{ kind: "effect", receipt: { line: 1 } }]);
	await h.send({ ...run, kind: "suspend", revision: 4 });
	const resume = { ...run, kind: "resume", revision: 5 } as const;
	const checkpoint = h.state().checkpoint as {
		events: { type: string; data: { arguments: string } }[];
	};
	const pending = checkpoint.events.at(-1);
	assert.equal(pending?.type, "tool/call");
	assert.ok(pending);
	const original = pending.data.arguments;
	pending.data.arguments = JSON.stringify({ path: "changed.txt" });
	await assert.rejects(h.send(resume), /Mismatched saved call/);
	pending.data.arguments = original;
	h.state().results[0].outcome = { kind: "effect", receipt: { line: 2 } };
	await assert.rejects(h.send(resume), /Mismatched saved result/);
	h.state().results[0] = h.authorized[0];
	assert.equal((await h.send(resume))?.kind, "resumed");
});

test("definition order and schema details survive engine setup", async () => {
	const reversed = [...tools].reverse();
	const h = harness(async function* (turn) {
		assert.deepEqual(turn.tools, reversed);
		yield { kind: "candidate", text: "Ready" };
	});
	await h.send({ ...start, tools: reversed });
	assert.equal(h.state().candidate, "Ready");
});

test("an interrupted progress stream cannot hand off an operation", async () => {
	const h = harness(async function* () {
		yield { kind: "progress", text: "Checking" };
		yield { kind: "progress", text: "Preparing" };
		yield { kind: "calls", calls: [write] };
	});
	const events = h.connect().run(start);
	await events.next();
	assert.equal((await events.next()).value?.kind, "progress");
	await events.return();
	assert.equal(h.state().status, "running");
	assert.deepEqual(h.state().pending, []);
	assert.equal(h.state().checkpoint, undefined);
});

test("a plain conversation works with no tools or instructions", async () => {
	const h = harness(async function* (turn, _, context) {
		assert.deepEqual(turn.tools, []);
		assert.deepEqual(context?.messages, [{ role: "user", content: "Hello" }]);
		yield { kind: "candidate", text: "Hi" };
	});
	await h.send({ ...start, input: "Hello", instructions: "", tools: [] });
	assert.equal(h.state().candidate, "Hi");
});

test("after denial only the corrected request is handed off", async () => {
	const h = harness(async function* (turn, _, context) {
		if (!turn.results.length) yield { kind: "calls", calls: [write] };
		else {
			assert.equal(
				context?.messages.find((m) => m.role === "tool")?.content,
				"Denied",
			);
			yield { kind: "calls", calls: [read("corrected")] };
		}
	});
	await h.send(start);
	await h.submit([{ kind: "denied", reason: "Denied" }]);
	assert.deepEqual(h.state().pending, [read("corrected")]);
	assert.deepEqual(h.state().results, h.authorized);
});

test("an unusable summary leaves both results in context for a fresh conversation request", async () => {
	for (const failed of [
		"offline",
		"cutoff",
		"calls",
		"empty",
		"mixed",
		"interrupted",
	]) {
		let requested = 0;
		let summaries = 0;
		const h = harness(async function* (turn, _, context) {
			assert.ok(context);
			if (context.purpose === "compaction") {
				summaries++;
				yield { kind: "progress", text: "private summary progress" };
				if (failed === "interrupted" || failed === "mixed") {
					yield { kind: "candidate", text: "partial" };
					if (failed === "interrupted") throw new Error("Interrupted");
					yield { kind: "calls", calls: [write] };
					return;
				}
				if (failed === "offline") throw new Error("Unavailable");
				if (failed === "calls") yield { kind: "calls", calls: [write] };
				else
					yield {
						kind: "candidate",
						text: failed === "cutoff" ? "partial" : "",
						truncated: failed === "cutoff",
					};
				return;
			}
			if (requested < 2) {
				yield { kind: "calls", calls: [read(String(++requested))] };
				return;
			}
			assert.deepEqual(turn.results, h.authorized);
			assert.deepEqual(
				context.messages.filter((m) => m.role === "tool").map((m) => m.callId),
				["1", "2"],
			);
			assert.ok(!context.messages.some((m) => m.content.includes("partial")));
			yield { kind: "candidate", text: "Read both." };
		}, createEngine(small));
		await h.send(start);
		for (let i = 0; i < 2; i++)
			await h.submit([
				{ kind: "value", value: "verified evidence ".repeat(600) },
			]);
		assert.equal(summaries, 1);
		assert.equal(h.state().candidate, "Read both.");
		assert.equal(h.observed.filter((e) => e.kind === "calls").length, 2);
		assert.doesNotMatch(JSON.stringify(h.observed), /private summary|partial/);
	}
});

test("a malformed argument in the recorded call cannot resume or accept a result", async () => {
	const h = harness(async function* () {
		yield { kind: "calls", calls: [write] };
	});
	await h.send(start);
	const checkpoint = h.state().checkpoint as {
		events: { data: { arguments: unknown } }[];
	};
	const event = checkpoint.events.at(-1);
	assert.ok(event);
	event.data.arguments = [event.data.arguments];
	await assert.rejects(
		h.submit([{ kind: "effect", receipt: { line: 1 } }]),
		/Invalid tool arguments/,
	);
	assert.equal(h.state().revision, 2);
	assert.deepEqual(h.state().results, []);
	await h.send({ ...run, kind: "suspend", revision: 2 });
	await assert.rejects(
		h.send({ ...run, kind: "resume", revision: 3 }),
		/Invalid tool arguments/,
	);
	assert.equal(h.state().revision, 3);
	assert.equal(h.observed.filter((e) => e.kind === "calls").length, 1);
});

test("object key order is immaterial to receipts and structured values but text is exact", async () => {
	const before = { text: "Iris", line: 1 };
	const reordered = { line: 1, text: "Iris" };
	const changed = { line: 2, text: "Iris" };
	const h = harness(async function* (turn) {
		yield {
			kind: "calls",
			calls: turn.results.length
				? [read("verify")]
				: [write, read("object"), read("text")],
		};
	});
	await h.send(start);
	await h.submit([
		{ kind: "effect", receipt: before },
		{ kind: "value", value: [before] },
		{ kind: "value", value: JSON.stringify(before) },
	]);
	await h.send({ ...run, kind: "suspend", revision: 4 });
	const resume = { ...run, kind: "resume", revision: 5 } as const;
	const results = h.state().results;
	results[0].outcome = { kind: "effect", receipt: reordered };
	results[1].outcome = { kind: "value", value: [changed] };
	await assert.rejects(h.send(resume), /Mismatched saved result/);
	results[1].outcome = { kind: "value", value: [reordered] };
	results[2].outcome = { kind: "value", value: JSON.stringify(reordered) };
	await assert.rejects(h.send(resume), /Mismatched saved result/);
	results[2].outcome = { kind: "value", value: JSON.stringify(before) };
	assert.equal((await h.send(resume))?.kind, "resumed");
	assert.deepEqual(h.state().pending, [read("verify")]);
});

test("an old value cannot become a write receipt with the same model text", async () => {
	const h = harness(async function* (turn) {
		if (turn.results.length < 2)
			yield { kind: "calls", calls: [read(turn.results.length ? "y" : "x")] };
		else yield { kind: "candidate", text: "Read both" };
	});
	await h.send(start);
	await h.submit([{ kind: "value", value: { line: 1 } }]);
	h.state().results[0].outcome = { kind: "effect", receipt: { line: 1 } };
	await assert.rejects(
		h.submit([{ kind: "value", value: "b" }]),
		/Mismatched saved result/,
	);
	assert.equal(h.state().revision, 4);
	assert.equal(h.state().candidate, undefined);
});

test("a saved tool result cannot add a call to the model's history", async () => {
	let requests = 0;
	const h = harness(async function* (turn) {
		requests++;
		if (!turn.results.length) yield { kind: "calls", calls: [write] };
		else if (turn.results.length === 1)
			yield { kind: "calls", calls: [read("check")] };
		else yield { kind: "candidate", text: "Checked." };
	});
	await h.send(start);
	await h.submit([{ kind: "effect", receipt: { line: 1 } }]);
	function reply() {
		const checkpoint = h.state().checkpoint as {
			events: {
				type: string;
				data: { message: { role: string; content: unknown[] } };
			}[];
		};
		const saved = checkpoint.events.find((e) => e.type === "tool/result");
		assert.ok(saved);
		return saved.data.message;
	}
	const message = reply();
	message.role = "user";
	await assert.rejects(h.submit([{ kind: "value", value: "Saved" }]), /role/);
	message.role = "tool";
	message.content.push({
		type: "tool-call",
		id: "extra",
		name: "write",
		arguments: "{}",
	});
	await assert.rejects(
		h.submit([{ kind: "value", value: "Saved" }]),
		/Mismatched saved result/,
	);
	assert.equal(h.state().revision, 4);
	assert.equal(requests, 2);
	await h.send({ ...run, kind: "suspend", revision: 4 });
	const resume = { ...run, kind: "resume", revision: 5 } as const;
	const count = h.observed.length;
	await assert.rejects(h.send(resume), /Mismatched saved result/);
	assert.equal(h.state().revision, 5);
	assert.equal(h.observed.length, count);
	assert.equal(requests, 2);
	reply().content.pop();
	assert.equal((await h.send(resume))?.kind, "resumed");
	await h.submit([{ kind: "value", value: "Saved" }]);
	assert.equal(h.state().candidate, "Checked.");
	assert.equal(requests, 3);
});

test("a second value under the same JSON key cannot enter model history", async () => {
	let requests = 0;
	const h = harness(async function* (turn) {
		requests++;
		if (!turn.results.length)
			yield { kind: "calls", calls: [write, read("first")] };
		else if (turn.results.length === 2)
			yield { kind: "calls", calls: [read("check")] };
		else yield { kind: "candidate", text: "Checked." };
	});
	function replies() {
		const checkpoint = h.state().checkpoint as {
			events: {
				type: string;
				data: { message: { content: { text: string }[] } };
			}[];
		};
		return checkpoint.events
			.filter((e) => e.type === "tool/result")
			.map((e) => e.data.message.content[0]);
	}
	await h.send(start);
	await h.submit([
		{ kind: "effect", receipt: { line: 1 } },
		{ kind: "value", value: [{ line: 1 }] },
	]);
	replies()[0].text = '{"line":2,"line":1}';
	await assert.rejects(
		h.submit([{ kind: "value", value: "Saved" }]),
		/Mismatched saved result/,
	);
	assert.equal(h.state().revision, 4);
	await h.send({ ...run, kind: "suspend", revision: 4 });
	const resume = { ...run, kind: "resume", revision: 5 } as const;
	await assert.rejects(h.send(resume), /Mismatched saved result/);
	replies()[0].text = '{"line":1}';
	replies()[1].text = '[{"line":2,"line":1}]';
	await assert.rejects(h.send(resume), /Mismatched saved result/);
	assert.equal(h.state().revision, 5);
	assert.equal(requests, 2);
	replies()[1].text = '[{"line":1}]';
	await h.send(resume);
	await h.submit([{ kind: "value", value: "Saved" }]);
	assert.equal(h.state().candidate, "Checked.");
	assert.equal(requests, 3);
});

test("closing progress cancels the model before its cleanup and never requests the next reply", async () => {
	let cleanup = false;
	let advanced = false;
	const h = harness(async function* (_, signal) {
		try {
			yield { kind: "progress", text: "Checking" };
			advanced = true;
			yield { kind: "calls", calls: [write] };
		} finally {
			cleanup = signal.aborted;
		}
	});
	const events = h.connect().run(start);
	await events.next();
	assert.equal((await events.next()).value?.kind, "progress");
	await events.return();
	assert.ok(cleanup);
	assert.ok(!advanced);
	assert.deepEqual(h.state().pending, []);
});

test("Stop during a summary keeps verified evidence and prevents the next request", async () => {
	const entered = Promise.withResolvers<AbortSignal>();
	const release = Promise.withResolvers<void>();
	let requests = 0;
	const h = harness(async function* (_, signal, context) {
		if (context?.purpose === "compaction") {
			entered.resolve(signal);
			await release.promise;
			yield { kind: "candidate", text: summary };
		} else yield { kind: "calls", calls: [read(String(++requests))] };
	}, createEngine(small));
	await h.send(start);
	const outcome = {
		kind: "value",
		value: "verified evidence ".repeat(600),
	} as const;
	await h.submit([outcome]);
	const connection = h.connect();
	const state = h.state();
	const result = { runId: run.runId, call: state.pending[0], outcome };
	h.authorized.push(result);
	const work = connection.run({
		...run,
		kind: "results",
		revision: state.revision,
		results: [result],
	});
	assert.equal((await work.next()).value?.kind, "accepted");
	const late = work.next();
	const signal = await entered.promise;
	const stop = connection.run({
		...run,
		kind: "cancel",
		revision: h.state().revision,
	});
	for await (const event of stop) assert.equal(event.kind, "cancelled");
	assert.ok(signal.aborted);
	release.resolve();
	assert.ok((await late).done);
	assert.equal(requests, 2);
	assert.deepEqual(h.state().results, h.authorized);
	assert.deepEqual(h.state().pending, []);
	assert.equal(h.state().candidate, undefined);
});

test("a saved summary cannot move a tool reply outside its batch", async () => {
	let requests = 0;
	const h = harness(async function* (_, __, context) {
		if (context?.purpose === "compaction")
			yield { kind: "candidate", text: summary };
		else yield { kind: "calls", calls: [read(String(++requests))] };
	}, createEngine(small));
	await h.send(start);
	for (let i = 0; i < 2; i++)
		await h.submit([
			{ kind: "value", value: "verified evidence ".repeat(600) },
		]);
	await h.send({ ...run, kind: "suspend", revision: h.state().revision });
	const saved = h.state().checkpoint as {
		events: {
			seq: number;
			type: string;
			surfaceOp?: { op: string; endSeq: number };
			sourceEventSeqs: number[];
		}[];
	};
	const changed = saved.events.find(
		(event) => event.surfaceOp?.op === "replace",
	);
	assert.ok(changed?.surfaceOp);
	const assistant = saved.events.findLast(
		(e) => e.seq < changed.seq && e.type === "assistant/message",
	);
	assert.ok(assistant);
	changed.surfaceOp.endSeq = assistant.seq;
	changed.sourceEventSeqs.push(assistant.seq);
	await assert.rejects(
		h.send({ ...run, kind: "resume", revision: h.state().revision }),
		/Invalid summary replacement/,
	);
	assert.equal(requests, 3);
	assert.deepEqual(h.state().results, h.authorized);
	assert.equal(h.state().status, "suspended");
});

test("a failed model cannot expose private errors or deliver a terminal reply after cleanup fails", async () => {
	const h = harness(async function* () {
		try {
			yield { kind: "calls", calls: [write] };
		} finally {
			await Promise.reject(new Error("private model details"));
		}
	});
	await assert.rejects(h.send(start), { message: "Model turn failed" });
	assert.equal(h.state().checkpoint, undefined);
	assert.deepEqual(h.state().pending, []);
});

test("cloning model output cannot turn non-JSON arguments into valid calls", async () => {
	class Input {
		path = "fixture.txt";
		content = "2";
	}
	for (const value of [new Input(), Object.create(null)]) {
		const h = harness(async function* () {
			yield { kind: "calls", calls: [{ ...write, arguments: value }] };
		});
		await assert.rejects(h.send(start), /Model turn failed/);
		assert.deepEqual(h.state().pending, []);
		assert.equal(h.state().checkpoint, undefined);
	}
});
