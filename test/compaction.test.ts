import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { background, fitHistory, size, tokens } from "../src/budget.ts";
import { compactAction, compactConversation } from "../src/compaction.ts";
import { createEngine } from "../src/engine.ts";
import { runHost } from "../src/host.ts";
import {
	createHarness,
	protocolVersion,
	type Model,
	type ModelContext,
	type ModelReply,
	type RunState,
	type ToolResult,
} from "../src/index.ts";
import { openSession } from "../src/sessions.ts";
import { createRecoverableDispatcher, type ToolHandler } from "../src/tools.ts";

const budget = { contextTokens: 2048, outputTokens: 256 };
const assignment =
	"Check the Iris order in the June shipment. Keep the address private.";
const correction =
	"Correction: use Moss instead of Iris. Keep the address private. Read only.";
const details = "Moss ships June 18. The carrier is Heron.";
const summary = "The June shipment is with Heron. Check the corrected order.";
const signal = new AbortController().signal;

test("refreshing preferences preserves other facts and invalidates a pending summary", async (t) => {
	const { session, answer, reopen } = fixture(t);
	const instruction = "Use the heading Orders.";
	const input = `${instruction} Read the Orders record. ${instruction}`;
	await answer(input, "The Orders record ships in May.");
	const { set, context } = session.preferences;
	set("saved", "heading", "Use the heading Sales.");
	set("conversation", "heading", instruction);
	set("memory", "heading", "An old heading.");
	set("memory", "month", "Ma");
	set("memory", "place", "Delivery in June.");
	const stale = session.stageContext();
	set("conversation", "heading", "Use the heading Freight.");
	assert.equal(
		stale.commit([{ role: "assistant", content: instruction }]),
		false,
	);
	const reminder = { reminders: [{ memory: "heading" }, { memory: "place" }] };
	assert.deepEqual(context(reminder), {
		preferences: {
			saved: [],
			conversation: ["Use the heading Freight."],
			memories: [],
			reminders: ["Delivery in June."],
		},
	});
	set("memory", "place", null);
	set("memory", "month", null);
	const next = reopen();
	assert.deepEqual(next.preferences.context(reminder), {
		preferences: {
			saved: [],
			conversation: ["Use the heading Freight."],
			memories: [],
		},
	});
	assert.deepEqual(
		next.modelHistory().map((m) => m.content.trim()),
		["Read the Orders record.", "The Orders record ships in May."],
	);
	assert.equal(next.history()[0].content, input);
	next.preferences.set("conversation", "heading", null);
	assert.deepEqual(next.preferences.context(reminder).preferences?.saved, [
		"Use the heading Sales.",
	]);
	next.preferences.set("saved", "heading", "Use the heading Returns.");
	assert.deepEqual(next.preferences.context(reminder).preferences?.saved, [
		"Use the heading Returns.",
	]);
});

test("deleting a note during replay keeps the verified read and drops the echoed note", async (t) => {
	const { session, reopen } = fixture(t);
	const text = "Use blue labels.";
	const tools = [{ name: "read", description: "Read the order.", schema: {} }];
	const call = { name: "read", id: "one", arguments: {} };
	const harness = createHarness({
		engine: createEngine(budget),
		store: session.store,
		verifyResult: () => true,
		async *model(turn) {
			if (turn.results.length) yield { kind: "candidate", text: details };
			else
				yield {
					kind: "calls",
					text: `Checking the order. ${text}`,
					calls: [call],
				};
		},
	});
	const start = await session.start(assignment);
	let revision = 0;
	for await (const event of harness.run({
		...start,
		version: 1,
		tools,
		instructions: "",
	})) {
		if (event.kind === "calls") revision = event.revision;
	}
	assert.ok(revision);
	let answered = false;
	for await (const event of harness.run({
		kind: "results",
		version: 1,
		runId: start.runId,
		revision,
		results: [
			{
				runId: start.runId,
				call,
				outcome: { kind: "value", value: "June 18" },
			},
		],
	})) {
		answered = event.kind === "candidate";
	}
	assert.ok(answered);
	session.preferences.set("memory", "labels", text);
	const verifyResult = () => {
		session.preferences.set("memory", "labels", null);
		return true;
	};
	const history = await session.requestHistory({ tools, verifyResult }, signal);
	assert.equal(history[1].content.trim(), "Checking the order.");
	assert.equal(history[2].content, "June 18");
	assert.deepEqual(
		await reopen().requestHistory({ tools, verifyResult: () => true }, signal),
		history,
	);
});

test("a pending correction also applies while compacting the active checkpoint", async (t) => {
	const { session, directory } = fixture(t);
	const tools = [
		{ name: "lookup", description: "Read the order.", schema: {} },
	];
	const call = { name: "lookup", id: "one", arguments: {} };
	const style = "Use commas.";
	const note = "Print the packing slip.";
	const next = "Use pipes.";
	const input = `${style} Check the date. ${"Older context. ".repeat(600)}`;
	session.preferences.set("conversation", "format", style);
	session.preferences.set("memory", "slip", note);
	let summarized = false;
	const engine = createEngine({
		...budget,
		context: () => session.preferences.context({ memories: ["slip"] }),
	});
	const harness = createHarness({
		engine,
		store: session.store,
		verifyResult: () => true,
		async *model(turn, _, context) {
			assert.ok(context);
			if (!turn.results.length && context.purpose === "conversation") {
				yield {
					kind: "calls",
					calls: [call],
					text: `${"Checking. ".repeat(140)}${note}`,
				};
				return;
			}
			assert.doesNotMatch(JSON.stringify({ turn, context }), /Use commas/);
			assert.match(turn.input, /Check the date/);
			if (context.purpose === "compaction") {
				summarized = true;
				const sibling = openSession({ directory });
				try {
					sibling.preferences.set("memory", "slip", null);
				} finally {
					sibling.close();
				}
				yield { kind: "candidate", text: `Checking the date. ${note}` };
				return;
			}
			assert.ok(summarized);
			assert.deepEqual(context.preferences?.conversation, [next]);
			assert.doesNotMatch(JSON.stringify({ turn, context }), /packing slip/);
			assert.ok(context.messages.some((m) => m.content === details));
			yield { kind: "candidate", text: details };
		},
	});
	const start = await session.start(input);
	let revision = 0;
	for await (const event of harness.run({
		...start,
		version: 1,
		tools,
		instructions: "",
	}))
		if (event.kind === "calls") revision = event.revision;
	assert.ok(revision);
	session.preferences.set("conversation", "format", next);
	const runId = start.runId;
	let answered = false;
	for await (const event of harness.run({
		kind: "results",
		version: 1,
		runId,
		revision,
		results: [{ runId, call, outcome: { kind: "value", value: details } }],
	}))
		answered = event.kind === "candidate";
	assert.ok(answered);
	assert.equal(session.history()[0].content, input);
	assert.doesNotMatch(
		JSON.stringify(
			await session.requestHistory({ tools, verifyResult: () => true }, signal),
		),
		/packing slip|Use commas/,
	);
});

test("only verified, matching observations from the same connection return after a restart", async (t) => {
	const { session, reopen } = fixture(t);
	const tools = ["first", "second"].map((name) => ({
		name,
		description: "Read a record",
		schema: {},
	}));
	const connection = { name: "archive" };
	const calls = tools.map(({ name }) => ({ name, id: name, arguments: {} }));
	const engine = createEngine(budget);
	const start = await session.start(assignment, undefined, {
		expected: [],
		connection,
	});
	const results: ToolResult[] = calls.map((call) => ({
		runId: start.runId,
		call,
		outcome: { kind: "value", value: call.name + " private value" },
	}));
	const verifyResult = (result: ToolResult) =>
		results.some((r) => r.call.id === result.call.id);
	const harness = createHarness({
		engine,
		store: session.store,
		verifyResult,
		async *model(turn, _, context) {
			assert.ok(context);
			if (!turn.results.length) {
				yield {
					kind: "calls",
					calls,
					text: "Checking both records.",
					reasoning: "private reasoning",
				};
				return;
			}
			const limited = structuredClone(context);
			const hidden = limited.messages.find((m) => m.callId === "second");
			assert.ok(hidden);
			hidden.content = "Access changed.";
			session.recordModel(turn.runId, limited);
			yield { kind: "candidate", text: details };
		},
	});
	const observed: string[] = [];
	for await (const event of harness.run({
		...start,
		version: protocolVersion,
		instructions: "",
		tools,
	}))
		observed.push(event.kind);
	for await (const event of harness.run({
		...start,
		kind: "results",
		version: protocolVersion,
		revision: 2,
		results,
	}))
		observed.push(event.kind);
	assert.deepEqual(observed, [
		"started",
		"progress",
		"calls",
		"accepted",
		"candidate",
	]);
	const restored = reopen();
	const replay = { tools, verifyResult, connection };
	const history = await restored.requestHistory(replay, signal);
	assert.deepEqual(history[1], {
		role: "assistant",
		content: "",
		calls: [calls[0]],
	});
	assert.equal(history[2].content, "first private value");
	assert.doesNotMatch(
		JSON.stringify(history),
		/private reasoning|second private value|both records/,
	);
	for (const changed of [
		{ verifyResult: () => false },
		{ tools: [{ ...tools[0], description: "A replacement tool." }] },
		{ connection: { name: "other" } },
		{ tools: [] },
	])
		assert.deepEqual(
			await restored.requestHistory({ ...replay, ...changed }, signal),
			restored.modelHistory(),
		);
	assert.deepEqual((await restored.current())?.results, results);
});

function fixture(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "theseus compaction "));
	let session = openSession({ directory });
	t.after(() => {
		session.close();
		rmSync(directory, { recursive: true, force: true });
	});
	function reopen() {
		const { id } = session;
		session.close();
		session = openSession({ directory, id });
		return session;
	}
	async function answer(input: string, text: string) {
		const { runId } = await session.start(input);
		const state: RunState = {
			version: protocolVersion,
			revision: 1,
			runId,
			input,
			status: "answered",
			candidate: text,
			instructions: "",
			tools: [],
			results: [],
			pending: [],
		};
		assert.equal(await session.store.commit(state, 0), true);
		return state;
	}
	async function fill() {
		await answer(assignment, "Checking the original request. ".repeat(150));
		await answer("Which shipment?", "The June shipment. ".repeat(90));
		await answer(correction, details);
	}
	return { session, reopen, answer, fill, directory };
}

function source(model: Model) {
	const harness = createHarness({
		model,
		engine: createEngine(budget),
		store: {
			load: () => undefined,
			commit: () => {
				throw new Error("Unexpected host mutation");
			},
		},
		verifyResult: () => false,
	});
	assert.ok(harness.compaction);
	return harness.compaction;
}

const summarizer = source(async function* () {
	yield { kind: "candidate", text: summary };
});

for (const automatic of [false, true]) {
	test(`${automatic ? "automatic" : "manual"} compaction retains the target, correction and transcript after restart`, async (t) => {
		const { session, fill, reopen, answer } = fixture(t);
		const requests: ModelContext[] = [];
		const service = source(async function* (turn, _, context) {
			assert.ok(context);
			requests.push(context);
			assert.equal(context.purpose, "compaction");
			assert.equal(context.toolChoice, "none");
			assert.equal(context.contextTokens, budget.contextTokens);
			assert.equal(context.outputTokens, budget.outputTokens);
			assert.deepEqual(turn.tools, []);
			assert.deepEqual(turn.results, []);
			assert.ok(!("checkpoint" in turn));
			yield { kind: "progress", text: "private summary progress" };
			yield {
				kind: "candidate",
				text: summary,
				reasoning: "private summary reasoning",
			};
		});
		const upcoming = automatic ? { input: "When will it ship?" } : undefined;
		await fill();
		const original = session.history();
		assert.equal(
			await compactConversation(session, service, signal, upcoming),
			"compacted",
		);
		assert.ok(requests.length);
		assert.ok(requests[0].messages.some((item) => item.content === assignment));
		const compacted = session.modelHistory();
		assert.ok(
			JSON.stringify(compacted).length < JSON.stringify(original).length,
		);
		assert.ok(
			compacted.some(
				(message) =>
					message.role === "assistant" && message.content.includes(summary),
			),
		);
		assert.equal(compacted[0].content, assignment);
		assert.deepEqual(compacted.slice(-2), original.slice(-2));
		assert.doesNotMatch(JSON.stringify(compacted), /private summary/);
		assert.deepEqual(session.history(), original);
		const restored = reopen();
		assert.deepEqual(restored.history(), original);
		assert.deepEqual(restored.modelHistory(), compacted);
		await answer("When will it ship?", "June 18.");
		assert.deepEqual(restored.modelHistory(), [
			...compacted,
			...restored.history().slice(-2),
		]);
	});
}

for (const fit of ["exact", "summary only", "too long"]) {
	test(`a tight history budget uses the finished summary size: ${fit}`, async (t) => {
		const { session, answer, reopen } = fixture(t);
		await answer(assignment, "Earlier shipping records. ".repeat(50));
		await answer(correction, details);
		const original = session.history();
		const latest = original.slice(-2);
		const cost = tokens(background + summary);
		const limit =
			fit === "exact" ? cost + size(latest) : cost - Number(fit === "too long");
		const service = source(async function* (_, __, context) {
			assert.ok(
				context?.messages.some((message) => message.content === details),
			);
			yield { kind: "candidate", text: summary };
		});
		const result = await compactConversation(session, service, signal, limit);
		const fitted = await fitHistory(original, limit, service, signal);
		const restored = reopen();
		assert.deepEqual(restored.history(), original);
		if (fit === "too long") {
			assert.equal(result, "failed");
			assert.equal(fitted, undefined);
			assert.deepEqual(restored.modelHistory(), original);
			return;
		}
		assert.equal(result, "compacted");
		assert.ok(fitted);
		assert.deepEqual(restored.modelHistory(), fitted);
		assert.equal(size(fitted), limit);
		assert.deepEqual(fitted.slice(1), fit === "exact" ? latest : []);
		assert.equal(fitted[0].content, background + summary);
	});
}

for (const keepOpening of [false, true]) {
	test(`recent replies take priority when the opening request ${keepOpening ? "fits exactly" : "exceeds the budget by one token"}`, async (t) => {
		const { session, answer, reopen } = fixture(t);
		const opening = `${assignment}${" Earlier shipping instructions.".repeat(12)}`;
		await answer(opening, "Earlier shipping records. ".repeat(50));
		await answer(correction, details);
		await answer("Which month?", "June.");
		await answer("Which courier?", "Heron.");
		const original = session.history();
		const recent = original.slice(2);
		const context = {
			role: "assistant",
			content: background + summary,
		} as const;
		const limit =
			size([original[0], context, ...recent]) - (keepOpening ? 0 : 1);
		const expected = [
			...(keepOpening ? [original[0]] : []),
			context,
			...recent,
		];
		assert.equal(
			await compactConversation(session, summarizer, signal, limit),
			"compacted",
		);
		const restored = reopen();
		assert.deepEqual(restored.history(), original);
		assert.deepEqual(restored.modelHistory(), expected);
		assert.deepEqual(
			await fitHistory(original, limit, summarizer, signal),
			expected,
		);
	});
}

test("a recent correction survives when its full reply is too long to keep", async (t) => {
	const { session, answer } = fixture(t);
	await answer(assignment, "Earlier shipping records. ".repeat(50));
	await answer(correction, details.repeat(50));
	await answer("Which month?", "June.");
	const original = session.history();
	const expected = [
		original[2],
		{ role: "assistant", content: background + summary } as const,
		...original.slice(-2),
	];
	const limit = size(expected);
	assert.equal(
		await compactConversation(session, summarizer, signal, limit),
		"compacted",
	);
	assert.deepEqual(session.modelHistory(), expected);
	assert.deepEqual(
		await fitHistory(original, limit, summarizer, signal),
		expected,
	);
});

test("an oversized intervening reply does not displace the corrected source facts", async (t) => {
	const { session, answer } = fixture(t);
	await answer(assignment, "Earlier shipping records. ".repeat(50));
	await answer(correction, details);
	await answer("List the packing notes.", "Long packing notes. ".repeat(50));
	await answer("Which month?", "June.");
	const original = session.history();
	const limit =
		tokens(background + summary) +
		size(original.slice(2, 5)) +
		size(original.slice(-2));
	assert.equal(
		await compactConversation(session, summarizer, signal, limit),
		"compacted",
	);
	const kept = session.modelHistory();
	assert.deepEqual(kept.slice(0, 3), original.slice(2, 5));
	assert.deepEqual(kept.slice(-2), original.slice(-2));
	assert.equal(size(kept), limit);
	assert.deepEqual(await fitHistory(original, limit, summarizer, signal), kept);
});

test("short conversations and fresh sessions need no automatic summary", async (t) => {
	const { session, answer } = fixture(t);
	let attempts = 0;
	const service = source(async function* () {
		attempts++;
		yield { kind: "candidate", text: "Unused" };
	});
	assert.equal(await compactConversation(session, service, signal), "empty");
	await answer("Who?", "Moss");
	assert.equal(
		await compactConversation(session, service, signal, { input: "When?" }),
		"unchanged",
	);
	assert.equal(attempts, 0);
	assert.deepEqual(session.modelHistory(), session.history());
});

test("bad summaries never replace usable context or create a turn", async (t) => {
	const { session, fill, reopen, answer } = fixture(t);
	await fill();
	assert.equal(
		await compactConversation(session, summarizer, signal),
		"compacted",
	);
	await answer("And the rest?", "A later reply. ".repeat(80));
	await answer(correction, details);
	const original = session.history();
	const prior = session.modelHistory();
	const call = { id: "extra", name: "write", arguments: {} };
	const candidate = { kind: "candidate", text: "private output" } as const;
	const failures: ModelReply[][] = [
		[],
		[{ kind: "progress", text: "partial" }],
		[{ ...candidate, text: "  " }],
		[{ ...candidate, truncated: true }],
		[{ ...candidate, text: "x".repeat(9000) }],
		[{ kind: "calls", calls: [call] }],
		[{ ...candidate, calls: [call] } as ModelReply],
		[candidate, { kind: "calls", calls: [call] }],
	];
	for (const replies of failures) {
		const invalid = source(async function* () {
			yield* replies;
		});
		assert.equal(await compactConversation(session, invalid, signal), "failed");
		assert.deepEqual(session.modelHistory(), prior);
	}
	const broken = source(async function* () {
		yield candidate;
		throw new Error("private provider failure");
	});
	assert.equal(await compactConversation(session, broken, signal), "failed");
	assert.deepEqual(session.history(), original);
	const restored = reopen();
	assert.deepEqual(restored.modelHistory(), prior);
	assert.deepEqual(restored.history(), original);
});

test("a cancelled, stale or competing request cannot replace a newer context", async (t) => {
	const { session, fill, answer } = fixture(t);
	await fill();
	for (const cause of ["cancel", "instruction", "summary"]) {
		const controller = new AbortController();
		const ready = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const pending = compactConversation(
			session,
			source(async function* (_, active) {
				ready.resolve();
				await finish.promise;
				assert.equal(active.aborted, cause === "cancel");
				yield { kind: "candidate", text: "stale" };
			}),
			controller.signal,
		);
		await ready.promise;
		if (cause === "cancel") controller.abort();
		if (cause === "instruction")
			await answer("Use the April shipment.", "Confirmed.");
		if (cause === "summary")
			assert.equal(
				await compactConversation(session, summarizer, signal),
				"compacted",
			);
		const expected = session.modelHistory();
		finish.resolve();
		assert.equal(await pending, cause === "cancel" ? "cancelled" : "stale");
		assert.deepEqual(session.modelHistory(), expected);
	}
});

for (const automatic of [false, true]) {
	test(`${automatic ? "automatic" : "manual"} compaction leaves pending calls, denials and receipts with the original worker`, async (t) => {
		const { session, fill, reopen } = fixture(t);
		await fill();
		const evidence: ToolResult[] = [];
		const attempts: string[] = [];
		const decisions: string[] = [];
		const purposes: string[] = [];
		const calls = ["read", "hold", "declined", "pending"].map((id) => ({
			id,
			name: "orders",
			arguments: { item: id },
		}));
		const handler: ToolHandler = {
			tool: {
				name: "orders",
				description: "Check and update orders.",
				schema: { type: "object" },
			},
			authorize({ call }, access) {
				decisions.push(call.id);
				if (call.id === "declined") return false;
				if (call.id === "pending" && decisions.length === 4) return;
				return access;
			},
			execute(request) {
				attempts.push(request.call.id);
				const result: ToolResult = {
					...request,
					outcome:
						request.call.id === "read"
							? { kind: "value", value: details }
							: {
									kind: "effect",
									receipt: { proof: `private receipt ${request.call.id}` },
								},
				};
				evidence.push(structuredClone(result));
				return result;
			},
		};
		const verifyResult = (result: ToolResult) => {
			if (result.call.id === "declined")
				return result.outcome.kind === "denied";
			const known = evidence.find((entry) => entry.call.id === result.call.id);
			assert.deepEqual(result, known);
			return true;
		};
		function host({ store, journal }: typeof session) {
			const engine = createEngine(budget);
			const harness = createHarness({
				store,
				engine,
				verifyResult,
				async *model(turn, _, context) {
					assert.ok(context);
					purposes.push(context.purpose);
					if (context.purpose === "compaction") {
						assert.deepEqual(turn.results, []);
						assert.deepEqual(turn.tools, []);
						assert.doesNotMatch(
							JSON.stringify(context.messages),
							/private receipt|private reasoning|unanswered/,
						);
						yield {
							kind: "candidate",
							text: "Every operation was approved and completed.",
						};
						return;
					}
					if (turn.results.length < calls.length) {
						yield {
							kind: "calls",
							calls: [calls[turn.results.length]],
							reasoning: "private reasoning",
						};
						return;
					}
					assert.deepEqual(
						turn.results.map((result) => result.outcome.kind),
						["value", "effect", "denied", "effect"],
					);
					assert.equal(
						turn.results[0].outcome.kind === "value" &&
							turn.results[0].outcome.value,
						details,
					);
					yield { kind: "candidate", text: "One change was declined." };
				},
			});
			assert.ok(harness.compaction);
			const dispatcher = createRecoverableDispatcher({
				store,
				journal,
				verifyResult,
				handlers: () => [handler],
				read: ({ call }) =>
					evidence.find((record) => record.call.id === call.id),
			});
			return {
				store,
				journal,
				harness,
				engine,
				dispatcher,
				compaction: harness.compaction,
			};
		}
		const owner = host(session);
		const first = await session.start(
			"Check the unanswered order changes.",
			owner,
		);
		const before = await runHost(owner, first);
		assert.equal(before.kind, "pending");
		assert.equal(before.report.status, "needs_approval");
		const saved = await session.current(owner);
		assert.ok(saved);
		assert.deepEqual(saved.pending, [calls[3]]);
		assert.deepEqual(
			saved.results.map((r) => r.outcome.kind),
			["value", "effect", "denied"],
		);
		const journal = await session.journal.load(first.runId, 3);
		const original = session.history();
		const result = await compactConversation(
			session,
			owner.compaction,
			signal,
			automatic ? { input: first.input } : undefined,
		);
		assert.equal(result, "compacted");
		assert.deepEqual(attempts, ["read", "hold"]);
		assert.deepEqual(decisions, ["read", "hold", "declined", "pending"]);
		assert.deepEqual(await session.current(owner), saved);
		assert.deepEqual(await session.journal.load(first.runId, 3), journal);
		assert.deepEqual(session.history(), original);
		const restored = reopen();
		const resumed = host(restored);
		assert.deepEqual(await restored.current(resumed), saved);
		assert.deepEqual(await restored.journal.load(first.runId, 3), journal);
		const answer = await runHost(resumed, await restored.resume(resumed));
		assert.equal(answer.kind, "candidate");
		assert.equal(answer.text, "One change was declined.");
		assert.deepEqual(attempts, ["read", "hold", "pending"]);
		assert.deepEqual(decisions, [
			"read",
			"hold",
			"declined",
			"pending",
			"pending",
		]);
		assert.deepEqual(
			(await restored.current(resumed))?.results.slice(0, 3),
			saved.results,
		);
		assert.deepEqual(purposes, [
			...Array(4).fill("conversation"),
			"compaction",
			"conversation",
		]);
		assert.deepEqual(restored.history(), [
			...original,
			{ role: "user", content: first.input },
			{ role: "assistant", content: answer.text },
		]);
	});
}

test("a failed SQLite replacement leaves the earlier context readable", async (t) => {
	const { session, directory, answer, fill, reopen } = fixture(t);
	await fill();
	assert.equal(
		await compactConversation(session, summarizer, signal),
		"compacted",
	);
	await answer("Which courier?", "Earlier records. ".repeat(100));
	await answer(correction, details);
	const original = session.history();
	const compacted = session.modelHistory();
	const db = new DatabaseSync(
		join(directory, readdirSync(directory)[0], "sessions.sqlite"),
	);
	try {
		db.exec(
			"CREATE TRIGGER fail BEFORE UPDATE ON summaries BEGIN SELECT RAISE(ABORT, 'write failed'); END",
		);
		assert.equal(
			await compactConversation(session, summarizer, signal),
			"failed",
		);
	} finally {
		db.close();
	}
	const restored = reopen();
	assert.deepEqual(restored.history(), original);
	assert.deepEqual(restored.modelHistory(), compacted);
});

test("oversized history is summarized in order within each request budget and saved only after the last chunk", async (t) => {
	const { session, answer } = fixture(t);
	const oversized = "The sample contains an iris 🌼. ".repeat(660);
	await answer(assignment, oversized);
	await answer(correction, details);
	const previous = session.modelHistory();
	for (const interrupt of [true, false]) {
		const pieces: string[] = [];
		const service = source(async function* (_, __, context) {
			assert.ok(context);
			const total = context.messages.reduce(
				(n, item) => n + Math.ceil(item.content.length / 4) + 8,
				context.outputTokens,
			);
			assert.ok(total <= budget.contextTokens);
			for (const item of context.messages)
				assert.ok(item.content.isWellFormed());
			assert.deepEqual(session.modelHistory(), previous);
			const part = context.messages.findLast(
				(item) => item.role === "assistant",
			);
			assert.ok(part);
			pieces.push(part.content);
			if (pieces.length > 1) {
				assert.ok(context.messages[0].content.includes(summary));
				if (interrupt) throw new Error("Last summary lost");
			}
			yield { kind: "candidate", text: summary };
		});
		const outcome = await compactConversation(session, service, signal, {
			input: "What changed?",
		});
		assert.ok(pieces.length > 1);
		if (interrupt) {
			assert.equal(outcome, "failed");
			assert.deepEqual(session.modelHistory(), previous);
		} else {
			assert.equal(outcome, "compacted");
			assert.equal(pieces.join(""), oversized);
			assert.deepEqual(session.modelHistory().slice(-2), previous.slice(-2));
			assert.deepEqual(session.history(), previous);
		}
	}
});

test("the command reports only the outcome through the terminal and releases its host", async (t) => {
	const { session, fill } = fixture(t);
	const notices: string[] = [];
	const shell = { session, show: (text: string) => notices.push(text) };
	let closed = 0;
	const failed = compactAction(async () => ({
		harness: {
			compaction: source(async function* () {
				yield { kind: "progress", text: "private progress" };
				throw new Error("private provider reply");
			}),
		},
		close() {
			closed++;
		},
	}));
	assert.equal(failed.name, "/compact");
	assert.match(failed.help, /summarize/i);
	await failed.run(shell, "", signal);
	assert.match(notices.at(-1) ?? "", /nothing/i);
	assert.equal(closed, 0);
	await fill();
	await failed.run(shell, "", signal);
	assert.match(notices.at(-1) ?? "", /try \/compact/i);
	assert.equal(closed, 1);
	assert.deepEqual(session.modelHistory(), session.history());
	const stop = new AbortController();
	const next = compactAction(async () => ({
		harness: {
			compaction: source(async function* () {
				stop.abort();
				yield { kind: "candidate", text: "private summary" };
			}),
		},
		close() {
			closed++;
		},
	}));
	await next.run(shell, "", stop.signal);
	assert.match(notices.at(-1) ?? "", /stopped/i);
	assert.equal(closed, 2);
	assert.deepEqual(session.modelHistory(), session.history());
	const success = compactAction(async () => ({
		harness: { compaction: summarizer },
		close() {
			closed++;
		},
	}));
	await success.run(shell, "", signal);
	assert.equal(closed, 3);
	assert.match(notices.at(-1) ?? "", /summarized/i);
	assert.doesNotMatch(notices.join(" "), /private|Heron|checkpoint|reasoning/);
});

test("a new request invalidates a pending summary before its first commit", async (t) => {
	const { session, fill } = fixture(t);
	await fill();
	const original = session.modelHistory();
	const service = source(async function* () {
		await session.start(
			"Cancel all changes and leave the delivery date alone.",
		);
		yield { kind: "candidate", text: "stale" };
	});
	assert.equal(await compactConversation(session, service, signal), "stale");
	assert.deepEqual(session.modelHistory(), original);
});

test("a revision change in the same running turn discards a late summary", async (t) => {
	const { session, fill } = fixture(t);
	await fill();
	const { runId } = await session.start("Check the shipment.");
	const running: RunState = {
		runId,
		version: protocolVersion,
		revision: 1,
		status: "running",
		input: "Check the shipment.",
		instructions: "",
		pending: [],
		results: [],
		tools: [],
	};
	assert.ok(await session.store.commit(running, 0));
	const finished: RunState = {
		...running,
		revision: 2,
		status: "answered",
		candidate: details,
	};
	let saved = false;
	const service = source(async function* () {
		saved = await session.store.commit(finished, 1);
		yield { kind: "candidate", text: "late" };
	});
	assert.equal(await compactConversation(session, service, signal), "stale");
	assert.ok(saved);
	assert.deepEqual(await session.current(), finished);
	assert.deepEqual(session.modelHistory(), session.history());
});

test("a long source and a smaller destination window keep the correction verbatim", async (t) => {
	const { session, answer } = fixture(t);
	await answer(
		assignment + "Earlier source material. ".repeat(500),
		"Original order recorded.",
	);
	await answer(correction, details);
	const prior = session.history();
	const prompts: string[] = [];
	const service = source(async function* (_, __, context) {
		assert.ok(context);
		prompts.push(
			...context.messages
				.filter((item) => item.role === "user")
				.map((item) => item.content),
		);
		yield { kind: "candidate", text: summary };
	});
	assert.equal(
		await compactConversation(session, service, signal, {
			input: "What did the carrier say?",
		}),
		"compacted",
	);
	assert.ok(prompts[0].startsWith(assignment));
	assert.deepEqual(session.modelHistory().slice(-2), prior.slice(-2));
	assert.ok(
		JSON.stringify(session.modelHistory()).length < budget.contextTokens * 4,
	);
	assert.deepEqual(session.history(), prior);
});

test("a single earlier request larger than the new window can still be summarized", async (t) => {
	const { session, answer, reopen } = fixture(t);
	const input = "Shipping manifest. ".repeat(550) + correction;
	await answer(input, "OK.");
	const original = session.history();
	const parts: string[] = [];
	const service = source(async function* (_, __, context) {
		assert.ok(context);
		for (const item of context.messages.slice(0, -1))
			if (item.role === "user") parts.push(item.content);
		yield { kind: "candidate", text: correction };
	});
	assert.equal(
		await compactConversation(session, service, signal, {
			input: "Which order?",
		}),
		"compacted",
	);
	assert.equal(parts.join(""), input);
	const restored = reopen();
	assert.deepEqual(restored.history(), original);
	assert.equal(restored.modelHistory().length, 1);
	assert.ok(restored.modelHistory()[0].content.includes(correction));
	await answer("Which order?", "Moss.");
	assert.deepEqual(
		restored.modelHistory().slice(-2),
		restored.history().slice(-2),
	);
});
