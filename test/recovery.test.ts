import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
	createHarness,
	protocolVersion,
	type Command,
	type Event,
	type RunState,
	type ToolCall,
	type ToolResult,
} from "../src/index.ts";
import {
	createRecoverableDispatcher,
	type RecoveryRecord,
	type RecoveryOptions,
	type ToolHandler,
	type ToolRequest,
} from "../src/tools.ts";

const run = { version: protocolVersion, runId: "notes" } as const;
const call = (id: string, text: string): ToolCall => ({
	id,
	name: "append",
	arguments: { text },
});
const iris = call("A", "Iris");
const moss = call("B", "Moss");
const pair = [iris, moss];
const request = (call: ToolCall): ToolRequest => ({ runId: run.runId, call });
const receipt = (call: ToolCall, line: number): ToolResult => ({
	...request(call),
	outcome: { kind: "effect", receipt: { line, text: call.arguments.text } },
});
const expected = [receipt(iris, 1), receipt(moss, 2)];

async function notebook() {
	let saved: RunState | undefined;
	const journal = new Map<number, RecoveryRecord>();
	const effects: ToolResult[] = [];
	const receipts = new Map<string, ToolResult>();
	const attempts: string[] = [];
	const grants: string[] = [];
	const lookups: string[] = [];
	let models = 0;
	const store = {
		load: (id: string) =>
			id === saved?.runId ? structuredClone(saved) : undefined,
		commit(next: RunState, prev: number) {
			if ((saved?.revision ?? 0) !== prev) return false;
			saved = structuredClone(next);
			return true;
		},
	};
	const handler: ToolHandler = {
		tool: {
			name: "append",
			description: "Append one line",
			schema: {
				type: "object",
				properties: { text: { type: "string" } },
				required: ["text"],
				additionalProperties: false,
			},
		},
		authorize({ call }, signal) {
			grants.push(call.id);
			return signal;
		},
		execute({ call }) {
			attempts.push(call.id);
			const result = receipt(call, effects.length + 1);
			effects.push(result);
			receipts.set(call.id, result);
			return result;
		},
	};
	const options: RecoveryOptions = {
		store,
		handlers: () => [handler],
		journal: {
			load: (id, offset) =>
				id === run.runId ? structuredClone(journal.get(offset)) : undefined,
			commit(next, previous) {
				if ((journal.get(next.offset)?.revision ?? 0) !== previous)
					return false;
				journal.set(next.offset, structuredClone(next));
				return true;
			},
		},
		read: ({ call }) => receipts.get(call.id),
		lookup: ({ call }) => {
			lookups.push(call.id);
			const proof = effects.find((r) => r.call.id === call.id);
			if (proof) receipts.set(call.id, proof);
			return proof;
		},
		verifyResult(result) {
			if (result.outcome.kind === "denied" || result.outcome.kind === "failed")
				return true;
			if (result.outcome.kind === "effect")
				return isDeepStrictEqual(result, receipts.get(result.call.id));
			return Array.from(journal.values()).some((batch) =>
				batch.entries.some(
					(e) =>
						e.kind === "confirmed" &&
						isDeepStrictEqual(e.call, result.call) &&
						isDeepStrictEqual(result.outcome, {
							kind: "value",
							value: { confirmedBy: "user", occurred: e.occurred },
						}),
				),
			);
		},
	};
	const connect = () => createRecoverableDispatcher(options);
	async function send(cmd: Command) {
		const harness = createHarness({
			store,
			verifyResult: options.verifyResult,
			async *model(turn) {
				models++;
				if (!turn.results.length) yield { kind: "calls", calls: pair };
				else
					yield {
						kind: "candidate",
						text: turn.results.map((r) => r.outcome.kind).join(","),
					};
			},
		});
		let last: Event | undefined;
		for await (const event of harness.run(cmd)) last = event;
		return last;
	}
	const event = await send({
		...run,
		kind: "start",
		input: "Add Iris, then Moss",
		instructions: "",
		tools: connect().discover(),
	});
	assert.ok(event?.kind === "calls");
	const control = (kind: "suspend" | "resume" | "cancel") =>
		send({ ...run, kind, revision: saved?.revision ?? 0 });
	async function restart() {
		await control("suspend");
		const next = await control("resume");
		assert.ok(next?.kind === "resumed");
		return next;
	}
	const deliver = (results: ToolResult[]) =>
		send({ ...run, kind: "results", revision: saved?.revision ?? 0, results });
	function lose(secondSaved = false) {
		const invoke = handler.execute;
		handler.execute = async (req, context) => {
			const result = await invoke(req, context);
			if (req.call.id === "A") return result;
			if (!secondSaved) receipts.delete(req.call.id);
			return undefined;
		};
	}
	return {
		options,
		handler,
		connect,
		event,
		control,
		restart,
		deliver,
		lose,
		attempts,
		grants,
		lookups,
		effects,
		receipts,
		journal,
		models: () => models,
		state: () => saved,
	};
}

test("two saved receipts require no service reads or new attempts after restart", async () => {
	const f = await notebook();
	f.lose(true);
	const first = await f.connect().dispatch(f.event);
	assert.equal(first.status, "missing");
	assert.deepEqual(first.results, expected.slice(0, 1));
	const resumed = await f.restart();
	const result = await f.connect().dispatch(resumed);
	assert.equal(result.status, "complete");
	assert.deepEqual(result.results, expected);
	assert.equal(result.assisted, false);
	assert.deepEqual(f.attempts, ["A", "B"]);
	assert.deepEqual(f.lookups, []);
	assert.deepEqual(f.grants, ["A", "B"]);
	assert.deepEqual(f.effects, expected);
	assert.equal(f.models(), 1);
	await f.deliver(result.results);
	assert.equal(f.models(), 2);
	assert.deepEqual(f.state()?.results, expected);
	assert.equal((await f.connect().dispatch(resumed)).status, "stale");
});

test("one independent lookup restores only the missing receipt and survives another restart", async () => {
	const f = await notebook();
	f.lose();
	await f.connect().dispatch(f.event);
	const resumed = await f.restart();
	const result = await f.connect().dispatch(resumed);
	assert.deepEqual(result.results, expected);
	assert.deepEqual(result.failures, [{ index: 1, reason: "missing" }]);
	assert.equal(result.assisted, false);
	const again = await f.connect().dispatch(await f.restart());
	assert.deepEqual(again.results, expected);
	assert.deepEqual(f.lookups, ["B"]);
	assert.deepEqual(f.attempts, ["A", "B"]);
	assert.equal(f.effects.length, 2);
	await f.deliver(again.results);
});

test("no evidence keeps just the second call open, a delivery retry cannot prove it", async () => {
	const f = await notebook();
	f.lose();
	delete f.options.lookup;
	await f.connect().dispatch(f.event);
	const resumed = await f.restart();
	const waiting = await f.connect().dispatch(resumed);
	assert.equal(waiting.status, "missing");
	assert.deepEqual(waiting.unresolved, request(moss));
	assert.deepEqual(waiting.results, [expected[0]]);
	assert.equal(waiting.assisted, false);
	const retry = await f.connect().retryDelivery(resumed);
	assert.equal(retry.userRetries, 1);
	assert.equal(retry.userConfirmations, 0);
	assert.equal(retry.status, "missing");
	assert.equal(retry.assisted, true);
	assert.equal(
		await f.connect().confirm(resumed, { ...request(iris), occurred: true }),
		false,
	);
	assert.equal(
		await f.connect().confirm(resumed, { ...request(moss), occurred: true }),
		true,
	);
	const result = await f.connect().dispatch(await f.restart());
	assert.equal(result.assisted, true);
	assert.equal(result.userRetries, 1);
	assert.equal(result.userConfirmations, 1);
	assert.equal(result.status, "complete");
	assert.deepEqual(result.results, [
		expected[0],
		{
			...request(moss),
			outcome: {
				kind: "value",
				value: { confirmedBy: "user", occurred: true },
			},
		},
	]);
	assert.deepEqual(f.lookups, []);
	assert.equal(f.receipts.size, 1);
	assert.deepEqual(f.attempts, ["A", "B"]);
	assert.deepEqual(f.effects, expected);
	assert.deepEqual(result.failures, [{ index: 1, reason: "missing" }]);
	await f.deliver(result.results);
});

test("an inconclusive check pauses only Moss and persists the user's negative answer", async () => {
	const f = await notebook();
	f.lose();
	f.options.lookup = ({ call }) => {
		f.lookups.push(call.id);
		return undefined;
	};
	await f.connect().dispatch(f.event);
	const event = await f.restart();
	const missing = await f.connect().dispatch(event);
	assert.deepEqual(missing.unresolved, request(moss));
	assert.deepEqual(missing.results, [expected[0]]);
	assert.deepEqual(f.lookups, ["B"]);
	const decision = { ...request(moss), occurred: false };
	assert.equal(await f.connect().confirm(f.event, decision), false);
	assert.equal(
		await f.connect().confirm(event, { ...decision, runId: "other" }),
		false,
	);
	assert.equal(
		await f
			.connect()
			.confirm(event, { ...decision, call: call("B", "different") }),
		false,
	);
	assert.equal(await f.connect().confirm(event, decision), true);
	assert.equal(
		await f.connect().confirm(event, { ...decision, occurred: true }),
		false,
	);
	const recovered = await f.connect().dispatch(await f.restart());
	assert.equal(recovered.status, "complete");
	assert.deepEqual(recovered.results[1].outcome, {
		kind: "value",
		value: { confirmedBy: "user", occurred: false },
	});
	assert.equal(recovered.assisted, true);
	assert.equal(recovered.userConfirmations, 1);
	assert.equal(recovered.userRetries, 0);
	assert.deepEqual(f.lookups, ["B"]);
	assert.deepEqual(f.attempts, ["A", "B"]);
});

test("a replacement worker checks an untouched batch and refuses a stale handoff", async () => {
	const f = await notebook();
	const event = await f.restart();
	assert.equal((await f.connect().dispatch(f.event)).status, "stale");
	assert.equal(
		(await f.connect().dispatch({ ...event, pending: [moss, iris] })).status,
		"stale",
	);
	assert.equal(
		(
			await f
				.connect()
				.dispatch({ ...event, pending: [iris, call("B", "changed")] })
		).status,
		"stale",
	);
	assert.equal(
		(await f.connect().dispatch({ ...event, runId: "another" })).status,
		"stale",
	);
	assert.equal(f.attempts.length, 0);
	assert.deepEqual((await f.connect().dispatch(event)).results, expected);
	assert.deepEqual(f.grants, ["A", "B"]);
});

test("suspension after A needs a new grant for untouched B, even after retrying delivery", async () => {
	const f = await notebook();
	const original = f.handler.execute;
	f.handler.execute = async (req, ctx) => {
		const result = await original(req, ctx);
		await f.control("suspend");
		return result;
	};
	const interrupted = await f.connect().dispatch(f.event);
	assert.equal(interrupted.status, "stale");
	assert.deepEqual(interrupted.results, [expected[0]]);
	const event = await f.control("resume");
	assert.ok(event?.kind === "resumed");
	const retry = await f.connect().retryDelivery(event);
	assert.equal(retry.status, "missing");
	assert.deepEqual(f.grants, ["A"]);
	f.handler.authorize = ({ call }) => {
		f.grants.push(call.id);
		return false;
	};
	const resumed = await f.connect().dispatch(event);
	assert.equal(resumed.status, "complete");
	assert.equal(resumed.results[1].outcome.kind, "denied");
	assert.deepEqual(f.grants, ["A", "B"]);
	assert.deepEqual(f.attempts, ["A"]);
	assert.deepEqual(f.effects, [expected[0]]);
	assert.deepEqual(
		(await f.connect().dispatch(await f.restart())).results,
		resumed.results,
	);
});

test("a pending authorization cannot outlive the revision that requested it", async () => {
	const f = await notebook();
	const pending = Promise.withResolvers<AbortSignal>();
	const entered = Promise.withResolvers<void>();
	const authorize = f.handler.authorize;
	f.handler.authorize = () => {
		entered.resolve();
		return pending.promise;
	};
	const dispatch = f.connect().dispatch(f.event);
	await entered.promise;
	const resumed = await f.restart();
	pending.resolve(new AbortController().signal);
	assert.equal((await dispatch).status, "stale");
	assert.deepEqual(f.attempts, []);
	f.handler.authorize = authorize;
	assert.deepEqual((await f.connect().dispatch(resumed)).results, expected);
	assert.deepEqual(f.grants, ["A", "B"]);
});

test("revocation while saving the attempt prevents execution", async () => {
	const f = await notebook();
	const grant = new AbortController();
	f.handler.authorize = () => grant.signal;
	const commit = f.options.journal.commit;
	f.options.journal.commit = (next, previous) => {
		if (next.entries[0].kind === "started") grant.abort();
		return commit(next, previous);
	};
	const denied = await f.connect().dispatch(f.event);
	assert.equal(denied.status, "complete");
	assert.deepEqual(
		denied.results.map((r) => r.outcome.kind),
		["denied", "denied"],
	);
	assert.deepEqual(f.attempts, []);
});

test("Stop before dispatch and Stop during a write survive worker replacement", async () => {
	const before = await notebook();
	await before.control("cancel");
	assert.equal(
		(await before.connect().dispatch(before.event)).status,
		"cancelled",
	);
	assert.equal(before.attempts.length, 0);
	assert.equal(before.grants.length, 0);
	const f = await notebook();
	const execute = f.handler.execute;
	const controller = new AbortController();
	f.handler.execute = async (req, ctx) => {
		const reply = await execute(req, ctx);
		controller.abort();
		await f.control("cancel");
		return reply;
	};
	const report = await f.connect().dispatch(f.event, controller.signal);
	assert.equal(report.status, "cancelled");
	assert.deepEqual(report.results, [expected[0]]);
	assert.equal(f.journal.get(0)?.entries[0].kind, "stored");
	assert.equal((await f.connect().dispatch(f.event)).status, "cancelled");
	await assert.rejects(f.control("resume"), /finished/);
	assert.deepEqual(f.attempts, ["A"]);
});

test("an explicit tool failure is delivered once and never treated as a lost receipt", async () => {
	const f = await notebook();
	const execute = f.handler.execute;
	f.handler.execute = (req, ctx) => {
		if (req.call.id === "A") return execute(req, ctx);
		f.attempts.push("B");
		return { ...req, outcome: { kind: "failed", reason: "Notebook full" } };
	};
	const result = await f.connect().dispatch(f.event);
	assert.equal(result.status, "complete");
	assert.deepEqual(result.failures, [{ index: 1, reason: "failed" }]);
	const after = await f.connect().retryDelivery(await f.restart());
	assert.equal(after.assisted, true);
	assert.deepEqual(after.results[1].outcome, {
		kind: "failed",
		reason: "Notebook full",
	});
	assert.deepEqual(after.failures, result.failures);
	assert.deepEqual(f.effects, [expected[0]]);
	assert.deepEqual(f.lookups, []);
	assert.deepEqual(f.attempts, ["A", "B"]);
});

test("a thrown error after the write is recovered without exposing sensitive details", async () => {
	const f = await notebook();
	const execute = f.handler.execute;
	f.handler.execute = async (req, ctx) => {
		const reply = await execute(req, ctx);
		if (req.call.id === "B") throw new Error("synthetic secret");
		return reply;
	};
	const lost = await f.connect().dispatch(f.event);
	assert.equal(lost.status, "error");
	assert.deepEqual(lost.results, [expected[0]]);
	assert.ok(!JSON.stringify(lost).includes("synthetic secret"));
	const after = await f.connect().dispatch(await f.restart());
	assert.equal(after.status, "complete");
	assert.deepEqual(after.failures, [{ index: 1, reason: "error" }]);
	assert.deepEqual(after.results, expected);
	assert.deepEqual(f.attempts, ["A", "B"]);
});

test("duplicate, foreign, changed, stale and reordered evidence cannot reach the model", async () => {
	const f = await notebook();
	f.lose();
	await f.connect().dispatch(f.event);
	const event = await f.restart();
	for (const wrong of [
		expected[0],
		{ ...expected[1], runId: "earlier" },
		{ ...expected[1], outcome: expected[0].outcome },
		{ ...expected[1], call: call("B", "Fern") },
	]) {
		f.options.read = () => wrong;
		const rejected = await f.connect().dispatch(event);
		assert.equal(rejected.status, "unexpected");
		assert.deepEqual(rejected.results, [expected[0]]);
	}
	for (const bad of [
		[expected[0]],
		[expected[0], expected[0]],
		[expected[1], expected[0]],
		[expected[0], { ...expected[1], outcome: expected[0].outcome }],
	])
		await assert.rejects(f.deliver(bad));
	assert.deepEqual(f.attempts, ["A", "B"]);
	assert.equal(f.state()?.revision, event.revision);
	assert.equal(f.models(), 1);
});

test("concurrent workers cannot both claim the same write or perform a second recovery lookup", async () => {
	const f = await notebook();
	f.lose();
	const reports = await Promise.all([
		f.connect().dispatch(f.event),
		f.connect().dispatch(f.event),
	]);
	assert.deepEqual(reports.map((r) => r.status).sort(), ["missing", "stale"]);
	const event = await f.restart();
	const checks = await Promise.all([
		f.connect().dispatch(event),
		f.connect().dispatch(event),
	]);
	assert.ok(checks.some((r) => r.status === "complete"));
	assert.deepEqual(f.attempts, ["A", "B"]);
	assert.deepEqual(f.lookups, ["B"]);
});

test("failure to reserve an operation prevents all attempts", async () => {
	const f = await notebook();
	const commit = f.options.journal.commit;
	f.options.journal.commit = (record, previous) =>
		previous === 0 && commit(record, previous);
	assert.equal((await f.connect().dispatch(f.event)).status, "stale");
	assert.equal(f.attempts.length, 0);
	f.options.journal.commit = commit;
	assert.deepEqual(
		(await f.connect().dispatch(await f.restart())).results,
		expected,
	);
});

test("an inconclusive lookup stays paused through repeated restarts until evidence arrives", async () => {
	const f = await notebook();
	f.lose();
	f.options.lookup = ({ call }) => {
		f.lookups.push(call.id);
		return undefined;
	};
	await f.connect().dispatch(f.event);
	for (let n = 0; n < 3; n++) {
		const report = await f.connect().dispatch(await f.restart());
		assert.equal(report.status, "missing");
		assert.deepEqual(report.unresolved, request(moss));
		assert.deepEqual(report.results, [expected[0]]);
		assert.equal(report.assisted, false);
	}
	f.receipts.set("B", expected[1]);
	const late = await f.connect().dispatch(await f.restart());
	assert.deepEqual(late.results, expected);
	assert.deepEqual(f.lookups, ["B"]);
	assert.deepEqual(f.attempts, ["A", "B"]);
});

test("an unavailable verifier cannot turn a denial into an unknown write or a new permission request", async () => {
	const f = await notebook();
	const verify = f.options.verifyResult;
	f.handler.authorize = ({ call }) => {
		f.grants.push(call.id);
		return false;
	};
	f.options.verifyResult = () => false;
	const denied = await f.connect().dispatch(f.event);
	assert.equal(denied.status, "unexpected");
	assert.deepEqual(denied.results, []);
	f.options.verifyResult = verify;
	const later = await f.connect().dispatch(await f.restart());
	assert.equal(later.status, "complete");
	assert.deepEqual(
		later.results.map((r) => r.outcome.kind),
		["denied", "denied"],
	);
	assert.deepEqual(f.grants, ["A", "B"]);
	assert.deepEqual(f.lookups, []);
	assert.deepEqual(f.attempts, []);
});

test("verifier failure after an effect preserves the failure and recovers from the host", async () => {
	const f = await notebook();
	const verify = f.options.verifyResult;
	f.options.verifyResult = () => {
		throw new Error("unavailable");
	};
	const report = await f.connect().dispatch(f.event);
	assert.equal(report.status, "error");
	assert.deepEqual(report.results, []);
	assert.deepEqual(report.failures, [{ index: 0, reason: "error" }]);
	f.options.verifyResult = verify;
	const next = await f.connect().dispatch(await f.restart());
	assert.deepEqual(next.results, expected);
	assert.deepEqual(next.failures, report.failures);
	assert.deepEqual(f.attempts, ["A", "B"]);
});

test("changed tool definitions, operations or malformed reservations never authorize a write", async () => {
	const f = await notebook();
	f.lose();
	await f.connect().dispatch(f.event);
	const saved = f.journal.get(0);
	assert.ok(saved);
	const event = await f.restart();
	for (const bad of [
		{ ...saved, runId: "other" },
		{ ...saved, offset: 1 },
		{ ...saved, tools: [{ ...saved.tools[0], description: "Replace a line" }] },
		{
			...saved,
			entries: [
				saved.entries[0],
				{ ...saved.entries[1], call: call("B", "Fern") },
			],
		},
		{ ...saved, entries: [...saved.entries].reverse() },
		{
			...saved,
			entries: [saved.entries[0], { kind: "ready" as const, call: moss }],
		},
		{
			...saved,
			entries: [
				{ ...saved.entries[0], kind: "ready" as const },
				saved.entries[1],
			],
		},
	]) {
		f.journal.set(0, bad);
		assert.equal((await f.connect().dispatch(event)).status, "unexpected");
	}
	assert.deepEqual(f.attempts, ["A", "B"]);
	assert.deepEqual(f.lookups, []);
});

test("a failed check of a saved result survives a successful delivery retry", async () => {
	for (const reason of ["error", "unexpected"]) {
		const f = await notebook();
		const verify = f.options.verifyResult;
		const saved = await f.connect().dispatch(f.event);
		assert.deepEqual(saved.results, expected);
		f.options.verifyResult = (r) => {
			if (r.call.id === "A") return verify(r);
			if (reason === "error") throw new Error("verifier details");
			return false;
		};
		const replay = await f.restart();
		const blocked = await f.connect().dispatch(replay);
		assert.equal(blocked.status, reason);
		assert.deepEqual(blocked.results, [expected[0]]);
		assert.deepEqual(blocked.failures, [{ index: 1, reason }]);
		assert.equal(f.journal.get(0)?.entries[1].kind, "stored");
		assert.equal(blocked.assisted, false);
		f.options.verifyResult = verify;
		const result = await f.connect().retryDelivery(await f.restart());
		assert.equal(result.status, "complete");
		assert.deepEqual(result.results, expected);
		assert.deepEqual(result.failures, blocked.failures);
		assert.equal(result.userRetries, 1);
		assert.equal(result.userConfirmations, 0);
		assert.equal(result.assisted, true);
		assert.deepEqual(f.lookups, []);
		assert.deepEqual(f.attempts, ["A", "B"]);
	}
});

test("a failed permission check retains the failure while leaving the operation untouched", async () => {
	const f = await notebook();
	const grant = f.handler.authorize;
	f.handler.authorize = async (req, signal) => {
		if (req.call.id === "B") throw new Error("private authorization detail");
		return grant(req, signal);
	};
	const blocked = await f.connect().dispatch(f.event);
	assert.equal(blocked.status, "error");
	assert.deepEqual(blocked.results, [expected[0]]);
	assert.deepEqual(blocked.failures, [{ index: 1, reason: "authorization" }]);
	assert.equal(f.journal.get(0)?.entries[1].kind, "ready");
	f.handler.authorize = grant;
	const event = await f.restart();
	const retry = await f.connect().retryDelivery(event);
	assert.deepEqual(retry.failures, blocked.failures);
	assert.equal(retry.status, "missing");
	assert.equal(retry.unresolved, undefined);
	assert.equal(retry.userRetries, 1);
	assert.deepEqual(f.attempts, ["A"]);
	const result = await f.connect().dispatch(event);
	assert.deepEqual(result.results, expected);
	assert.deepEqual(result.failures, blocked.failures);
	assert.equal(result.assisted, true);
	assert.deepEqual(f.grants, ["A", "B"]);
	assert.deepEqual(f.attempts, ["A", "B"]);
	assert.deepEqual(f.lookups, []);
});

for (const point of ["store", "handlers"] as const) {
	test(`a throwing ${point} check after reservation leaves Moss eligible for fresh permission`, async () => {
		const f = await notebook();
		const { load } = f.options.store;
		const { handlers } = f.options;
		let injected = false;
		function fault() {
			if (!injected && f.journal.get(0)?.entries[1].kind === "started") {
				injected = true;
				throw new Error("private preflight detail");
			}
		}
		if (point === "store")
			f.options.store.load = (id) => {
				fault();
				return load(id);
			};
		else
			f.options.handlers = () => {
				fault();
				return handlers();
			};
		const stopped = await f.connect().dispatch(f.event);
		assert.equal(stopped.status, "error");
		assert.deepEqual(stopped.results, [expected[0]]);
		assert.deepEqual(f.attempts, ["A"]);
		assert.ok(injected);
		const entry = f.journal.get(0)?.entries[1].kind;
		const resumed = await f.connect().dispatch(await f.restart());
		assert.deepEqual(
			{
				entry,
				results: resumed.status,
				lookups: f.lookups,
				attempts: f.attempts,
				failures: resumed.failures,
			},
			{
				entry: "ready",
				results: "complete",
				lookups: [],
				attempts: ["A", "B"],
				failures: [{ index: 1, reason: "authorization" }],
			},
		);
		assert.deepEqual(stopped.failures, resumed.failures);
		assert.deepEqual(resumed.results, expected);
		assert.deepEqual(f.grants, ["A", "B", "B"]);
	});
}
test("throwing before a reservation or after a result preserves the real handoff state", async () => {
	for (const fault of [
		"before permission",
		"before reservation",
		"after saving",
	]) {
		const f = await notebook();
		const { load } = f.options.store;
		const { handlers } = f.options;
		let thrown = false;
		function once() {
			if (!thrown) {
				thrown = true;
				throw new Error("private host details");
			}
		}
		if (fault === "before permission") {
			f.options.handlers = () => {
				if (f.journal.get(0)?.entries[0].kind === "stored") once();
				return handlers();
			};
		} else {
			f.options.store.load = (id) => {
				const kind = f.journal.get(0)?.entries[1].kind;
				if (
					fault === "before reservation"
						? kind === "ready" && f.grants.includes("B")
						: kind === "stored"
				)
					once();
				return load(id);
			};
		}
		const interrupted = await f.connect().dispatch(f.event);
		assert.equal(interrupted.status, "error");
		const finished = fault === "after saving";
		assert.deepEqual(
			interrupted.results,
			finished ? expected : expected.slice(0, 1),
		);
		assert.deepEqual(interrupted.failures, [
			{ index: 1, reason: finished ? "error" : "authorization" },
		]);
		assert.deepEqual(f.attempts, finished ? ["A", "B"] : ["A"]);
		assert.equal(
			f.journal.get(0)?.entries[1].kind,
			finished ? "stored" : "ready",
		);
		const resumed = await f.restart();
		const result = finished
			? await f.connect().retryDelivery(resumed)
			: await f.connect().dispatch(resumed);
		assert.deepEqual(result.results, expected);
		assert.deepEqual(result.failures, interrupted.failures);
		assert.deepEqual(f.attempts, ["A", "B"]);
		assert.deepEqual(f.lookups, []);
	}
});

test("a second worker's error cannot release an in-flight reservation", async () => {
	const f = await notebook();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const execute = f.handler.execute;
	f.handler.execute = async (req, context) => {
		if (req.call.id === "B") {
			entered.resolve();
			await release.promise;
		}
		return execute(req, context);
	};
	const active = f.connect().dispatch(f.event);
	await entered.promise;
	const { load } = f.options.store;
	const second = createRecoverableDispatcher({
		...f.options,
		trace(e) {
			if (e.index === 1 && e.kind === "checking")
				f.options.store.load = () => {
					throw new Error("unavailable");
				};
		},
	});
	const stopped = await second.dispatch(f.event);
	f.options.store.load = load;
	assert.equal(stopped.status, "error");
	assert.equal(f.journal.get(0)?.entries[1].kind, "started");
	assert.equal((await f.connect().dispatch(f.event)).status, "stale");
	release.resolve();
	assert.deepEqual((await active).results, expected);
	assert.deepEqual(f.attempts, ["A", "B"]);
	assert.deepEqual(f.lookups, []);
});
