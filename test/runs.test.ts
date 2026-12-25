import assert from "node:assert/strict";
import { test } from "node:test";
import {
	createHarness,
	protocolVersion,
	type Command,
	type Engine,
	type Event,
	type Model,
	type RunState,
	type Store,
	type ToolCall,
	type ToolResult,
	type Turn,
} from "../src/index.ts";
import { selectTools } from "../src/selection.ts";

const header = { version: protocolVersion, runId: "test" } as const;
const start = {
	...header,
	kind: "start",
	input: "Record two notes",
	instructions: "Use the notebook.",
	tools: [
		{
			name: "append",
			description: "Append one note",
			schema: { type: "object" },
		},
	],
} satisfies Command;
const a: ToolCall = { id: "A", name: "append", arguments: { text: "Iris" } };
const b: ToolCall = { id: "B", name: "append", arguments: { text: "Moss" } };
const receipts: ToolResult[] = [a, b].map((call, index) => ({
	runId: header.runId,
	call,
	outcome: {
		kind: "effect",
		receipt: { line: index + 1, text: call.arguments.text },
	},
}));
async function read(events: AsyncIterable<Event>) {
	const observed: Event[] = [];
	for await (const event of events) observed.push(event);
	return observed;
}
const pair: Model = async function* (turn) {
	if (!turn.results.length) yield { kind: "calls", calls: [a, b] };
	else yield { kind: "candidate", text: "Recorded both." };
};
function fixture(model: Model = pair, engine?: Engine) {
	const records = new Map<string, RunState>();
	const store: Store = {
		load: (id) => records.get(id),
		commit: (state, previous) => {
			if ((records.get(state.runId)?.revision ?? 0) !== previous) return false;
			records.set(state.runId, state);
			return true;
		},
	};
	const seen: Turn[] = [];
	const verifyResult = (result: ToolResult) => {
		if (result.outcome.kind !== "effect") return true;
		return receipts.some(
			(entry) =>
				entry.call.id === result.call.id &&
				entry.outcome.kind === "effect" &&
				result.outcome.kind === "effect" &&
				entry.outcome.receipt.text === result.outcome.receipt.text &&
				entry.outcome.receipt.line === result.outcome.receipt.line,
		);
	};
	function connect() {
		return createHarness({
			store,
			engine,
			verifyResult,
			model: (turn, signal) => {
				seen.push(structuredClone(turn));
				return model(turn, signal);
			},
		});
	}
	return {
		store,
		records,
		connect,
		seen,
		state: () => records.get(header.runId) as RunState,
	};
}

function notebookHost(state: () => RunState, allowed = true) {
	const notebook: string[] = [];
	const recorded: ToolResult[] = [];
	let attempts = 0;
	function handle(event: Event) {
		if (event.kind !== "calls") return;
		const saved = state();
		if (
			saved.status !== "waiting" ||
			saved.runId !== event.runId ||
			saved.revision !== event.revision
		)
			return;
		assert.deepEqual(event.calls, saved.pending);
		for (const call of event.calls) {
			if (!allowed) {
				recorded.push({
					runId: event.runId,
					call,
					outcome: { kind: "denied", reason: "No grant" },
				});
				continue;
			}
			attempts++;
			const { text } = call.arguments;
			assert.ok(typeof text === "string");
			notebook.push(text);
			recorded.push({
				runId: event.runId,
				call,
				outcome: { kind: "effect", receipt: { line: notebook.length, text } },
			});
		}
	}
	return { handle, recorded, notebook, attempts: () => attempts };
}

test("the stream separates an answer from evidence and the caller can swap engines", async () => {
	const model: Model = async function* (turn) {
		assert.equal(turn.input, start.input);
		assert.equal(turn.instructions, start.instructions);
		yield { kind: "progress", text: "Checking" };
		yield { kind: "candidate", text: "I did that." };
	};
	let invoked = 0;
	const substitute: Engine = async function* (turn, call, signal) {
		invoked++;
		yield* call(turn, signal);
	};
	const original = fixture(model);
	const other = fixture(model, substitute);
	const events = await read(original.connect().run(start));
	assert.deepEqual(
		events.map((e) => e.kind),
		["started", "progress", "candidate"],
	);
	assert.deepEqual(events.at(-1), {
		...header,
		revision: 2,
		kind: "candidate",
		text: "I did that.",
	});
	assert.deepEqual(original.state().results, []);
	assert.deepEqual(await read(other.connect().run(start)), events);
	assert.deepEqual(other.state(), original.state());
	assert.equal(invoked, 1);
});

test("a hidden read stays verifiable across a selection checkpoint", async () => {
	const f = fixture();
	const lookup = {
		name: "date",
		description: "Look up a ship date.",
		schema: { type: "object" },
	};
	const call = { name: lookup.name, id: "date", arguments: { order: 218 } };
	const denial: ToolResult = {
		runId: header.runId,
		call,
		outcome: { kind: "denied", reason: "Permission denied" },
	};
	const connect = () =>
		createHarness(
			selectTools(
				{
					store: f.store,
					verifyResult: (result) => {
						assert.deepEqual(result, denial);
						return true;
					},
					async *model({ tools, results }) {
						if (!results.length) {
							assert.deepEqual(tools, [lookup]);
							yield { kind: "calls", calls: [call] };
						} else {
							assert.deepEqual(tools, []);
							assert.deepEqual(results, [denial]);
							yield { kind: "candidate", text: "Permission denied." };
						}
					},
				},
				() => ({
					kind: "reads",
					reads: [lookup],
					current: () => false,
					answer: () => assert.fail(),
				}),
			),
		);
	const tools = [...start.tools, lookup];
	const request = { ...start, tools, input: "When does order 218 ship?" };
	await read(connect().run(request, () => new Set([lookup.name])));
	assert.ok(f.state().checkpoint);
	assert.deepEqual(f.state().pending, [call]);
	const events = await read(
		connect().run(
			{ ...header, kind: "results", revision: 2, results: [denial] },
			() => new Set(),
		),
	);
	assert.equal(events.at(-1)?.kind, "candidate");
	assert.deepEqual(f.state().tools, tools);
	assert.deepEqual(f.state().results, [denial]);
});

test("hiding a background tool preserves its verified handoff but prevents another", async () => {
	const tool = {
		name: "research",
		description: "Start background research.",
		schema: { type: "object" },
	};
	const request = { ...start, tools: [tool], input: "Compare two telescopes." };
	const success = "I submitted the request for background research.";
	const failure = "I couldn’t start background research.";
	for (const mode of ["hidden", "completed", "replaced"]) {
		const f = fixture();
		let visible = mode !== "hidden";
		let selected = tool;
		let accepted: ToolResult | undefined;
		const run = (command: Command) =>
			read(
				createHarness(
					selectTools(
						{
							store: f.store,
							model: () => assert.fail(),
							verifyResult(result) {
								assert.deepEqual(result, accepted);
								return true;
							},
						},
						({ tools }) => {
							assert.deepEqual(tools, visible ? [tool] : []);
							return { kind: "background", tool: selected, argument: "task" };
						},
					),
				).run(command, () => new Set(visible ? [tool.name] : [])),
			);
		const first = (await run(request)).at(-1);
		if (!visible) {
			assert.equal(first?.kind, "candidate");
			assert.equal(first.text, failure);
			assert.deepEqual(f.state().results, []);
			continue;
		}
		assert.equal(first?.kind, "calls");
		const [call] = first.calls;
		assert.deepEqual(call.arguments, { task: request.input });
		accepted = {
			runId: header.runId,
			call,
			outcome: { kind: "effect", receipt: { submitted: true } },
		};
		visible = false;
		if (mode === "replaced") selected = { ...tool, description: "Other job." };
		const events = await run({
			...header,
			kind: "results",
			revision: first.revision,
			results: [accepted],
		});
		assert.deepEqual(
			events.map(({ kind }) => kind),
			["accepted", "candidate"],
		);
		assert.deepEqual(f.state().results, [accepted]);
		assert.equal(f.state().candidate, mode === "completed" ? success : failure);
	}
});

test("a saved pair resumes without dispatch and returns to the model in order", async () => {
	const f = fixture();
	const events = await read(f.connect().run(start));
	assert.deepEqual(events.at(-1), {
		...header,
		revision: 2,
		kind: "calls",
		calls: [a, b],
	});
	const last = events.at(-1);
	if (last?.kind === "calls") last.calls[0].arguments.text = "changed";
	assert.deepEqual(f.state().pending, [a, b]);
	await read(f.connect().run({ ...header, kind: "suspend", revision: 2 }));
	f.records.set(header.runId, JSON.parse(JSON.stringify(f.state())));
	const next = f.connect();
	const resumed = await read(
		next.run({ ...header, kind: "resume", revision: 3 }),
	);
	assert.deepEqual(resumed, [
		{ ...header, revision: 4, kind: "resumed", pending: [a, b] },
	]);
	assert.equal(f.seen.length, 1);
	const command = {
		...header,
		kind: "results",
		revision: 4,
		results: receipts,
	} satisfies Command;
	const done = await read(next.run(command));
	assert.deepEqual(
		done.map((e) => e.kind),
		["accepted", "candidate"],
	);
	assert.deepEqual(f.seen[1].results, receipts);
	assert.deepEqual(f.state().results, receipts);
	assert.deepEqual(f.state().pending, []);
	const before = structuredClone(f.state());
	await assert.rejects(read(next.run(command)), /revision|finished/i);
	assert.deepEqual(f.state(), before);
	assert.equal(f.seen.length, 2);
});

test("bad, stale and unsupported inputs cannot modify a waiting run", async () => {
	const f = fixture();
	const h = f.connect();
	await read(h.run(start));
	const before = structuredClone(f.state());
	const [one, two] = receipts;
	const results = {
		...header,
		kind: "results",
		revision: 2,
		results: receipts,
	} satisfies Command;
	const invalid: unknown[] = [
		{ ...results, revision: 1 },
		{ ...results, runId: "other" },
		{ ...results, results: [one] },
		{ ...results, results: [two, one] },
		{ ...results, results: [one, one] },
		{ ...results, results: [one, { ...two, runId: "elsewhere" }] },
		{ ...results, results: [one, { ...two, call: { ...b, name: "erase" } }] },
		{
			...results,
			results: [one, { ...two, call: { ...b, arguments: a.arguments } }],
		},
		{ ...results, results: [one, { ...two, outcome: one.outcome }] },
		{ ...results, results: [one, { ...two, outcome: { kind: "effect" } }] },
		{ ...results, results: [one, { ...two, outcome: { kind: "unknown" } }] },
		{ ...results, kind: "bogus" },
		start,
	];
	for (const cmd of invalid) {
		await assert.rejects(read(h.run(cmd as Command)));
		assert.deepEqual(f.state(), before);
		assert.equal(f.seen.length, 1);
	}
	await assert.rejects(
		read(h.run({ ...results, version: 55 } as unknown as Command)),
		/version.*1/i,
	);
	assert.deepEqual(f.state(), before);
	const future = { ...f.state(), version: 77 } as unknown as RunState;
	f.records.set(header.runId, future);
	await assert.rejects(read(h.run(results)), /version.*1/i);
	assert.deepEqual(f.state(), { ...before, version: 77 });
});

test("denial returns no proof of a write", async () => {
	const f = fixture(async function* (turn) {
		if (!turn.results.length) yield { kind: "calls", calls: [a] };
		else yield { kind: "candidate", text: turn.results[0].outcome.kind };
	});
	const h = f.connect();
	const host = notebookHost(f.state, false);
	for await (const event of h.run(start)) host.handle(event);
	const out = await read(
		h.run({
			...header,
			revision: 2,
			kind: "results",
			results: host.recorded,
		}),
	);
	for (const event of out) host.handle(event);
	assert.equal(host.attempts(), 0);
	assert.deepEqual(host.notebook, []);
	assert.deepEqual(out.at(-1), {
		...header,
		revision: 4,
		kind: "candidate",
		text: "denied",
	});
	assert.equal(f.state().results[0].outcome.kind, "denied");
});

test("stop between proposal and handoff leaves zero results even after restart", async () => {
	const f = fixture();
	const h = f.connect();
	const host = notebookHost(f.state);
	const queued = await read(h.run(start));
	assert.equal(queued.at(-1)?.kind, "calls");
	for await (const event of h.run({ ...header, kind: "cancel", revision: 2 }))
		host.handle(event);
	for (const event of queued) host.handle(event);
	assert.equal(host.attempts(), 0);
	assert.deepEqual(host.notebook, []);
	assert.deepEqual(host.recorded, []);
	const stopped = structuredClone(f.state());
	assert.deepEqual(stopped.results, []);
	assert.equal(stopped.status, "cancelled");
	await assert.rejects(
		read(f.connect().run({ ...header, kind: "resume", revision: 3 })),
	);
	await assert.rejects(
		read(h.run({ ...header, kind: "results", revision: 3, results: receipts })),
	);
	assert.deepEqual(f.state(), stopped);
	assert.equal(f.seen.length, 1);
});

test("stop signals the running adapter and suppresses a late proposal", async () => {
	const waiting = Promise.withResolvers<AbortSignal>();
	const late = Promise.withResolvers<void>();
	const f = fixture(async function* (_, signal) {
		waiting.resolve(signal);
		await late.promise;
		yield { kind: "calls", calls: [a] };
	});
	const h = f.connect();
	const stream = read(h.run(start));
	const signal = await waiting.promise;
	const stop = await read(h.run({ ...header, kind: "cancel", revision: 1 }));
	assert.equal(signal.aborted, true);
	late.resolve();
	assert.deepEqual(stop, [{ ...header, kind: "cancelled", revision: 2 }]);
	assert.deepEqual(
		(await stream).map((e) => e.kind),
		["started"],
	);
	assert.equal(f.state().status, "cancelled");
	assert.deepEqual(f.state().pending, []);
});

test("a replaced process cannot publish progress or overwrite a suspension", async () => {
	const f = fixture(async function* () {
		yield { kind: "progress", text: "partial" };
		yield { kind: "candidate", text: "late" };
	});
	const previous = f.connect().run(start);
	await previous.next();
	await read(f.connect().run({ ...header, kind: "suspend", revision: 1 }));
	assert.equal((await previous.next()).done, true);
	const resumed = await read(
		f.connect().run({ ...header, kind: "resume", revision: 2 }),
	);
	assert.deepEqual(
		resumed.map((e) => e.kind),
		["resumed", "progress", "candidate"],
	);
	assert.equal(f.state().candidate, "late");
});

test("only one delivery wins a race between two callers", async () => {
	const f = fixture();
	await read(f.connect().run(start));
	const cmd = {
		...header,
		kind: "results",
		revision: 2,
		results: receipts,
	} satisfies Command;
	const outcomes = await Promise.allSettled([
		read(f.connect().run(cmd)),
		read(f.connect().run(cmd)),
	]);
	assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, 1);
	assert.equal(f.seen.length, 2);
	assert.deepEqual(f.state().results, receipts);
});

test("stop suppresses a handoff when a remote commit acknowledges late", async () => {
	let saved: RunState | undefined;
	const written = Promise.withResolvers<number>();
	const acknowledge = Promise.withResolvers<void>();
	const h = createHarness({
		model: pair,
		verifyResult: () => false,
		store: {
			load: () => saved,
			async commit(next, previous) {
				if (previous !== (saved?.revision ?? 0)) return false;
				saved = next;
				if (next.status === "waiting") {
					written.resolve(next.revision);
					await acknowledge.promise;
				}
				return true;
			},
		},
	});
	const events = read(h.run(start));
	const revision = await written.promise;
	await read(h.run({ ...header, kind: "cancel", revision }));
	acknowledge.resolve();
	assert.deepEqual(
		(await events).map((e) => e.kind),
		["started"],
	);
	assert.equal(saved?.status, "cancelled");
});

test("a remote Stop aborts the replaced model before its generator closes", async () => {
	for (const timing of ["progress", "handoff"]) {
		let abortedAtExit = false;
		const f = fixture(async function* (_, signal) {
			try {
				yield { kind: "progress", text: "Working" };
				yield { kind: "calls", calls: [a] };
			} finally {
				abortedAtExit = signal.aborted;
			}
		});
		const stop = (revision: number) =>
			read(f.connect().run({ ...header, kind: "cancel", revision }));
		const stream = f.connect().run(start);
		await stream.next();
		await stream.next();
		if (timing === "progress") await stop(1);
		else {
			const { commit } = f.store;
			f.store.commit = async (next, previous) => {
				const saved = await commit(next, previous);
				if (next.status === "waiting") await stop(next.revision);
				return saved;
			};
		}
		assert.equal((await stream.next()).done, true);
		assert.equal(f.state().status, "cancelled");
		assert.equal(abortedAtExit, true, timing);
	}
});

test("unavailable, malformed and repeated proposals never reach a handler", async () => {
	for (const calls of [
		[],
		[a, a],
		[{ ...a, name: "remove" }],
		[{ ...a, id: "" }],
	]) {
		const f = fixture(async function* () {
			yield { kind: "calls", calls };
		});
		const stream = f.connect().run(start);
		await stream.next();
		await assert.rejects(stream.next());
		assert.deepEqual(f.state().pending, []);
	}
	const f = fixture(async function* () {
		yield { kind: "calls", calls: [a] };
	});
	const h = f.connect();
	await read(h.run(start));
	await assert.rejects(
		read(
			h.run({
				...header,
				kind: "results",
				revision: 2,
				results: [receipts[0]],
			}),
		),
		/unique/,
	);
	assert.deepEqual(f.state().results, [receipts[0]]);
	assert.deepEqual(f.state().pending, []);
});

test("a stopped result verification cannot restart the engine", async () => {
	const verifying = Promise.withResolvers<void>();
	const release = Promise.withResolvers<boolean>();
	const f = fixture();
	const h = createHarness({
		store: f.store,
		model: pair,
		verifyResult: () => {
			verifying.resolve();
			return release.promise;
		},
	});
	await read(h.run(start));
	const pending = read(
		h.run({ ...header, kind: "results", revision: 2, results: receipts }),
	);
	await verifying.promise;
	await read(h.run({ ...header, kind: "cancel", revision: 2 }));
	release.resolve(true);
	await assert.rejects(pending, /revision/i);
	assert.equal(f.state().status, "cancelled");
	assert.deepEqual(f.state().results, []);
});

test("a paused stream never advances its producer after Stop", async () => {
	let advanced = false;
	const f = fixture(async function* () {
		yield { kind: "progress", text: "Working" };
		advanced = true;
		yield { kind: "calls", calls: [a] };
	});
	const h = f.connect();
	const stream = h.run(start);
	await stream.next();
	await stream.next();
	await read(h.run({ ...header, kind: "cancel", revision: 1 }));
	assert.equal((await stream.next()).done, true);
	assert.equal(advanced, false);
});

function delayRead(store: Store, revision: number) {
	const captured = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const load = store.load;
	store.load = async (id) => {
		const snapshot = await load(id);
		if (snapshot?.revision === revision) {
			store.load = load;
			captured.resolve();
			await release.promise;
		}
		return snapshot;
	};
	return { captured: captured.promise, release: release.resolve };
}

test("a delayed start cannot take ownership from a resumed model", async () => {
	const running = Promise.withResolvers<AbortSignal>();
	const finish = Promise.withResolvers<void>();
	const f = fixture(async function* (_, signal) {
		running.resolve(signal);
		await finish.promise;
		yield { kind: "calls", calls: [a] };
	});
	const h = f.connect();
	const delayed = delayRead(f.store, 1);
	const original = h.run(start);
	const first = original.next();
	await delayed.captured;
	await read(h.run({ ...header, kind: "suspend", revision: 1 }));
	const resumed = read(h.run({ ...header, kind: "resume", revision: 2 }));
	const signal = await running.promise;
	delayed.release();
	const stale = await first;
	await read(h.run({ ...header, kind: "cancel", revision: 3 }));
	finish.resolve();
	assert.equal(signal.aborted, true);
	assert.equal(stale.done, true);
	assert.deepEqual(await resumed, [
		{ ...header, kind: "resumed", revision: 3, pending: [] },
	]);
	assert.equal(f.seen.length, 1);
	assert.equal(f.state().status, "cancelled");
});

test("Stop during a progress read does not advance the producer", async () => {
	let advanced = false;
	const f = fixture(async function* () {
		yield { kind: "progress", text: "Working" };
		advanced = true;
		yield { kind: "calls", calls: [a] };
	});
	const h = f.connect();
	const stream = h.run(start);
	await stream.next();
	await stream.next();
	const delayed = delayRead(f.store, 1);
	const next = stream.next();
	await delayed.captured;
	await read(h.run({ ...header, kind: "cancel", revision: 1 }));
	delayed.release();
	assert.equal((await next).done, true);
	assert.equal(advanced, false);
	assert.deepEqual(f.state().pending, []);
});

test("an interrupted delivery uses the saved evidence and performs exactly two writes", async () => {
	const f = fixture();
	const { notebook, recorded, attempts, handle } = notebookHost(f.state);
	for await (const event of f.connect().run(start)) handle(event);
	const saved = structuredClone(f.state());
	assert.deepEqual(notebook, ["Iris", "Moss"]);
	await assert.rejects(
		read(
			f.connect().run({
				...header,
				kind: "results",
				revision: 2,
				results: recorded.slice(0, 1),
			}),
		),
	);
	assert.deepEqual(f.state(), saved);
	for await (const event of f
		.connect()
		.run({ ...header, kind: "suspend", revision: 2 }))
		handle(event);
	const reconnect = f.connect();
	for await (const event of reconnect.run({
		...header,
		kind: "resume",
		revision: 3,
	}))
		handle(event);
	for await (const event of reconnect.run({
		...header,
		kind: "results",
		revision: 4,
		results: recorded,
	}))
		handle(event);
	assert.equal(attempts(), 2);
	assert.deepEqual(notebook, ["Iris", "Moss"]);
	assert.deepEqual(f.state().results, receipts);
	assert.equal(f.seen.length, 2);
});
