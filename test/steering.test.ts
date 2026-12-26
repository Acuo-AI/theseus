import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { assignmentFactory } from "../src/assignment-host.ts";
import type { AssignmentOptions } from "../src/assignments.js";
import { createHarness, type ToolResult } from "../src/index.ts";
import type { Maintenance } from "../src/host.ts";
import { lastRequest, recordAssignment } from "../src/inspection-store.ts";
import { openSession } from "../src/sessions.ts";
import { steer } from "../src/steering.ts";
import {
	createRecoverableDispatcher,
	type ToolHandler,
	type ToolRequest,
} from "../src/tools.ts";

const guide = "Write a 200-word hiking guide for beginners.";
const change = "Write it for experienced hikers instead.";
const second = "Write a separate guide for families.";
const corrected = "Experienced hikers can follow the seven-mile ridge trail.";
const obsolete = "Beginner draft.";
const iris = { description: "Add a note?", details: ["target Iris"] };
const tool = {
	name: "notebook",
	description: "Add a note?",
	schema: {
		type: "object",
		properties: { target: { type: "string" } },
		required: ["target"],
		additionalProperties: false,
	},
};
const action = (target: string, id = "a") => ({
	id,
	name: tool.name,
	arguments: { target },
});

function setup(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "conversations "));
	let session = openSession({ directory });
	const history = () => session.history().map((m) => m.content);
	const reopen = () => {
		const { id } = session;
		session.close();
		session = openSession({ directory, id });
	};
	t.after(() => {
		session.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const ledger: ToolResult[] = [];
	const did = (request: ToolRequest) =>
		ledger.find(
			(r) =>
				r.runId === request.runId && isDeepStrictEqual(r.call, request.call),
		);
	const verifyResult = (result: ToolResult) =>
		isDeepStrictEqual(did(result), result);
	const handler: ToolHandler = {
		tool,
		authorize: (_, signal) => signal,
		execute(request) {
			const result: ToolResult = {
				...request,
				outcome:
					request.call.arguments.target === "map"
						? { kind: "value", value: "Seven miles" }
						: { kind: "effect", receipt: { line: ledger.length + 1 } },
			};
			ledger.push(result);
			return result;
		},
	};
	const progress: string[] = [];
	function run(
		model: AssignmentOptions["model"],
		applies?: AssignmentOptions["applies"],
		maintenance?: readonly Maintenance[],
	) {
		const { journal, store, requests } = session;
		const recovery = { journal, read: did, handlers: () => [handler] };
		const host = {
			maintenance,
			harness: createHarness({
				store,
				model: async function* () {},
				verifyResult,
			}),
			dispatcher: createRecoverableDispatcher({
				store,
				verifyResult,
				...recovery,
			}),
			journal,
		};
		const controller = new AbortController();
		const work = steer({
			host,
			factory: assignmentFactory({ model, verifyResult, recovery, applies }),
			queue: requests,
			session,
			signal: controller.signal,
			current() {},
			progress: (text) => progress.push(text),
		});
		return {
			...work,
			stop: () => controller.abort(),
			resume: () => work.start(undefined, undefined, session.lastTurn()?.input),
			next() {
				const [next] = requests.waiting();
				return work.start(next.input, next);
			},
		};
	}
	return {
		directory,
		ledger,
		handler,
		run,
		history,
		reopen,
		progress,
		get session() {
			return session;
		},
	};
}

test("correcting a request replaces its title work without restarting a separate assignment", async (t) => {
	const env = setup(t);
	const original = Promise.withResolvers<AbortSignal>();
	const independent = Promise.withResolvers<AbortSignal>();
	const release = Promise.withResolvers<void>();
	const stop = new AbortController();
	const labels: string[] = [];
	const answers: string[] = [];
	const prices: (() => void)[] = [];
	let separate = 0;
	const active = env.run(
		async function* ({ input }) {
			if (!input.includes(change)) {
				await release.promise;
				yield { kind: "progress", text: obsolete };
				yield { kind: "candidate", text: obsolete };
				return;
			}
			yield { kind: "candidate", text: corrected };
		},
		undefined,
		[
			{
				after: "start",
				owner: "reply",
				purpose: "title",
				async authorize(request, signal) {
					if (request.kind === "start" && request.input === guide) {
						original.resolve(signal);
						await release.promise;
					}
					return signal;
				},
				run(request, { reportUsage }) {
					if (request.kind === "start") labels.push(request.input);
					reportUsage({ totalTokens: 2 });
					prices.push(() => reportUsage({ cost: 0.02 }));
				},
			},
			{
				after: "start",
				owner: "independent",
				signal: stop.signal,
				purpose: "maintenance",
				authorize: (_, signal) => signal,
				async run(_, { signal, reportUsage }) {
					separate++;
					independent.resolve(signal);
					reportUsage({ totalTokens: 3 });
					prices.push(() => reportUsage({ cost: 0.28 }));
					await release.promise;
				},
			},
			{
				after: "answer",
				owner: "reply",
				purpose: "summary",
				authorize: (_, signal) => signal,
				run(request) {
					if (request.kind === "candidate") answers.push(request.text);
					throw new Error("Optional summary failed");
				},
			},
		],
	);
	const scope = { directory: env.directory, session: env.session.id };
	const result = await recordAssignment(
		scope,
		"guide",
		false,
		stop.signal,
		async () => {
			const pending = active.start(guide);
			const [before, other] = await Promise.all([
				original.promise,
				independent.promise,
			]);
			assert.equal(active.correct(change), true);
			assert.equal(before.aborted, true);
			assert.equal(other.aborted, false);
			return pending;
		},
	);
	assert.equal(result.answer, corrected);
	release.resolve();
	await setImmediate();
	assert.deepEqual(labels, [[guide, change].join("\n")]);
	assert.deepEqual(answers, [corrected]);
	assert.equal(separate, 1);
	assert.equal((await independent.promise).aborted, false);
	assert.deepEqual(env.progress, []);
	env.reopen();
	const saved = lastRequest(scope);
	assert.ok(saved?.maintenance);
	assert.deepEqual(
		saved.maintenance.map((task) => task.result),
		["cancelled", "completed", "completed", "failed"],
	);
	for (const price of prices.reverse()) {
		price();
		price();
	}
	saved.maintenance[1].usage = { totalTokens: 3, cost: 0.28 };
	saved.maintenance[2].usage = { totalTokens: 2, cost: 0.02 };
	assert.deepEqual(lastRequest(scope), saved);
	assert.deepEqual(env.history(), [labels[0], corrected]);
});

for (const order of ["old first", "old last"]) {
	test(`only the corrected guide finishes with verified facts, ${order}`, async (t) => {
		const env = setup(t);
		const ready = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const revised = Promise.withResolvers<void>();
		const active = env.run(async function* ({ input, results, evidence }) {
			if (input.includes(change)) {
				assert.ok(input.includes(guide));
				assert.deepEqual(evidence, env.ledger);
				await revised.promise;
				yield { kind: "candidate", text: corrected };
			} else if (!results.length) {
				yield { kind: "calls", calls: [action("map")] };
			} else {
				ready.resolve();
				await release.promise;
				yield { kind: "progress", text: "Stale progress" };
				yield { kind: "candidate", text: obsolete };
			}
		});
		const result = active.start(guide);
		await ready.promise;
		const queued = env.session.requests.add(second);
		active.correct(change);
		if (order === "old first") release.resolve();
		await setImmediate();
		revised.resolve();
		assert.equal((await result).outcome, "answered");
		release.resolve();
		await setImmediate();
		assert.deepEqual(env.progress, []);
		assert.deepEqual(env.history(), [[guide, change].join("\n"), corrected]);
		env.reopen();
		assert.deepEqual(env.session.requests.waiting(), [queued]);
		const next = env.run(async function* ({ input, evidence }) {
			assert.equal(input, second);
			assert.deepEqual(evidence, []);
			yield { kind: "candidate", text: "Family guide." };
		});
		await next.next();
		env.reopen();
		assert.deepEqual(env.session.requests.waiting(), []);
		assert.deepEqual(env.history(), [
			[guide, change].join("\n"),
			corrected,
			second,
			"Family guide.",
		]);
		assert.equal(env.ledger.length, 1);
	});
}

test("stop during a pending decision removes the old approval and preserves the queue", async (t) => {
	const env = setup(t);
	const asked = Promise.withResolvers<ToolRequest>();
	const replaced = Promise.withResolvers<ToolRequest>();
	const active = env.run(async function* ({ input }) {
		yield {
			kind: "calls",
			calls: [action(input.includes("Moss") ? "Moss" : "Iris")],
		};
	});
	env.handler.authorize = async (request, signal) => {
		assert.ok(await active.mayAsk(request));
		if (request.call.arguments.target === "Moss") replaced.resolve(request);
		else asked.resolve(request);
		await new Promise<void>((resolve) =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		return signal;
	};
	const result = active.start("Add Iris.");
	const first = await asked.promise;
	assert.equal(await active.mayAsk(first), false);
	const queued = env.session.requests.add(second);
	active.correct("Add Moss instead.");
	assert.equal(await active.mayAsk(first), false);
	const latest = await replaced.promise;
	assert.equal(await active.mayAsk(first), false);
	active.stop();
	assert.equal((await result).outcome, "cancelled");
	assert.equal(await active.mayAsk(latest), false);
	env.reopen();
	assert.equal(env.session.lastTurn()?.status, "cancelled");
	assert.deepEqual(env.session.requests.waiting(), [queued]);
	assert.deepEqual(env.history(), []);
	assert.deepEqual(env.ledger, []);
});

for (const sequential of [false, true]) {
	test(`a restored approval counts each change once across ${sequential ? "two batches" : "one batch"}`, async (t) => {
		const env = setup(t);
		const moss = { description: iris.description, details: ["target Moss"] };
		const calls = [action("Iris"), action("Moss", "second")];
		const model: AssignmentOptions["model"] = async function* ({ results }) {
			if (!results.length)
				yield { kind: "calls", calls: sequential ? calls.slice(0, 1) : calls };
			else if (results.length === 1)
				yield { kind: "calls", calls: calls.slice(1) };
			else {
				assert.deepEqual(
					results.map(({ call }) => call),
					calls,
				);
				yield { kind: "candidate", text: "Added both lines." };
			}
		};
		env.handler.authorize = ({ call }, signal) =>
			call.id === "second" ? undefined : signal;
		const pending = await env.run(model).start("Add Iris and Moss.");
		assert.equal(pending.outcome, "needs_approval");
		assert.equal(pending.effects, 1);
		env.reopen();
		const [before] = env.session.transcript();
		assert.deepEqual(before.changes, [iris]);
		assert.deepEqual(before.approval, moss);
		env.handler.authorize = (_, signal) => signal;
		const restored = await env.run(model).resume();
		assert.equal(restored.outcome, "answered");
		assert.equal(restored.effects, 2);
		env.reopen();
		const [after] = env.session.transcript();
		assert.deepEqual(after.changes, [iris, moss]);
		assert.equal(after.answer, "Added both lines.");
		assert.deepEqual(
			env.ledger.map(({ call }) => call),
			calls,
		);
	});
}

test("a late receipt is reconciled once after restart and can't authorize a second write", async (t) => {
	const env = setup(t);
	const ready = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	const original = env.handler.execute;
	env.handler.execute = async (request, context) => {
		ready.resolve();
		await reply.promise;
		return original(request, context);
	};
	const active = env.run(async function* () {
		yield { kind: "calls", calls: [action("Iris")] };
	});
	const result = active.start("Add Iris.");
	await ready.promise;
	active.correct("Explain this for experienced hikers.");
	assert.equal((await result).outcome, "unresolved");
	assert.deepEqual(env.session.transcript()[0].changes, []);
	let settled = false;
	const closing = active.settle().then(() => {
		settled = true;
	});
	await setImmediate();
	assert.equal(settled, false);
	reply.resolve();
	await closing;
	assert.equal(env.ledger.length, 1);
	env.reopen();
	const resumed = env.run(async function* ({ evidence }) {
		assert.deepEqual(evidence, env.ledger);
		yield { kind: "calls", calls: [action("Iris", "fresh")] };
	});
	assert.equal((await resumed.resume()).outcome, "answered");
	env.reopen();
	assert.equal(env.history().length, 2);
	assert.equal(env.ledger.length, 1);
	assert.deepEqual(env.session.transcript()[0].changes, [iris]);
	const explicit = env.run(async function* ({ results, evidence }) {
		assert.deepEqual(evidence, []);
		if (!results.length) yield { kind: "calls", calls: [action("Iris")] };
		else yield { kind: "candidate", text: "Added another line." };
	});
	await explicit.start("Add Iris again.");
	assert.equal(env.ledger.length, 2);
	assert.deepEqual(env.session.transcript()[1].changes, [iris]);
});

for (const when of [
	"immediately",
	"during generation",
	"after expiry",
	"after a new target",
]) {
	test(`Stop ${when} reports only applicable verified changes on reopen`, async (t) => {
		const env = setup(t);
		const first = Promise.withResolvers<void>();
		const revised = Promise.withResolvers<void>();
		const moved = when === "after a new target";
		const active = env.run(
			async function* ({ input, results }, signal) {
				if (input.includes("instead")) revised.resolve();
				else if (!results.length) {
					yield { kind: "calls", calls: [action("Iris")] };
					return;
				} else first.resolve();
				await new Promise<void>((resolve) =>
					signal.addEventListener("abort", () => resolve(), { once: true }),
				);
			},
			(_, input) => !input.includes("Moss"),
		);
		const result = active.start("Add Iris.");
		await first.promise;
		const queued = env.session.requests.add(second);
		active.correct(moved ? "Add Moss instead." : change);
		if (when !== "immediately") await revised.promise;
		if (when === "after expiry") env.ledger.length = 0;
		active.stop();
		assert.equal((await result).outcome, "cancelled");
		env.reopen();
		const [turn] = env.session.transcript();
		assert.equal(turn.stopped, true);
		assert.equal(turn.approval, undefined);
		assert.deepEqual(
			turn.changes,
			moved || when === "after expiry" ? [] : [iris],
		);
		assert.deepEqual(env.session.requests.waiting(), [queued]);
		await env
			.run(async function* () {
				yield { kind: "candidate", text: "Family guide." };
			})
			.next();
		env.reopen();
		assert.deepEqual(env.session.transcript()[1].changes, []);
		assert.deepEqual(env.history(), [second, "Family guide."]);
	});
}

test("a saved approval no longer shows an earlier change if the receipt expires before resume", async (t) => {
	const env = setup(t);
	const ready = Promise.withResolvers<void>();
	env.handler.authorize = (request, signal) =>
		request.call.arguments.target === "Moss" ? undefined : signal;
	const model: AssignmentOptions["model"] = async function* (
		{ input, results },
		signal,
	) {
		if (input.includes(change))
			yield { kind: "calls", calls: [action("Moss", "second")] };
		else if (!results.length) yield { kind: "calls", calls: [action("Iris")] };
		else {
			ready.resolve();
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve(), { once: true }),
			);
		}
	};
	const work = env.run(model);
	const result = work.start(guide);
	await ready.promise;
	work.correct(change);
	assert.equal((await result).outcome, "needs_approval");
	env.reopen();
	const [pending] = env.session.transcript();
	assert.deepEqual(pending.changes, [iris]);
	assert.deepEqual(pending.approval?.details, ["target Moss"]);
	env.ledger.length = 0;
	assert.equal((await env.run(model).resume()).outcome, "unresolved");
	env.reopen();
	const [suspended] = env.session.transcript();
	assert.deepEqual(suspended.changes, []);
	assert.equal(suspended.approval, undefined);
	assert.deepEqual(env.ledger, []);
});

for (const [index, name] of ["Iris", "Clover", "Rose"].entries()) {
	test(`a restored correction shows each verified change once while ${name} is unconfirmed`, async (t) => {
		const env = setup(t);
		const ready = Promise.withResolvers<void>();
		const calls = [
			action("Clover"),
			action("Rose", "second"),
			action("Moss", "third"),
		];
		const changes = [
			iris,
			...calls.map(({ arguments: { target } }) => ({
				description: iris.description,
				details: [`target ${target}`],
			})),
		];
		env.handler.authorize = ({ call }, signal) =>
			call.id === "third" ? undefined : signal;
		const model: AssignmentOptions["model"] = async function* (
			{ input, results },
			signal,
		) {
			if (input.includes(change)) {
				const call = calls[results.length];
				if (call) yield { kind: "calls", calls: [call] };
				else yield { kind: "candidate", text: "Added all four lines." };
			} else if (!results.length)
				yield { kind: "calls", calls: [action("Iris")] };
			else {
				ready.resolve();
				await new Promise<void>((resolve) =>
					signal.addEventListener("abort", () => resolve(), { once: true }),
				);
			}
		};
		const work = env.run(model);
		const result = work.start(guide);
		await ready.promise;
		work.correct(change);
		assert.equal((await result).outcome, "needs_approval");
		env.reopen();
		assert.deepEqual(env.session.transcript()[0].changes, changes.slice(0, 3));
		const [expired] = env.ledger.splice(index, 1);
		assert.ok(expired);
		const paused = await env.run(model).resume();
		assert.equal(paused.outcome, "unresolved");
		assert.equal(paused.effects, 2);
		env.reopen();
		const [waiting] = env.session.transcript();
		assert.deepEqual(waiting.changes, changes.slice(0, 3).toSpliced(index, 1));
		assert.equal(waiting.approval, undefined);
		assert.equal(waiting.answer, undefined);
		env.ledger.splice(index, 0, expired);
		env.handler.authorize = (_, signal) => signal;
		const resumed = await env.run(model).resume();
		assert.equal(resumed.outcome, "answered");
		assert.equal(resumed.effects, 4);
		env.reopen();
		assert.deepEqual(env.session.transcript()[0].changes, changes);
		assert.deepEqual(
			env.ledger.map(({ call }) => call),
			[action("Iris"), ...calls],
		);
	});
}

test("a corrected answer restores its earlier receipt before delivery without another write", async (t) => {
	const env = setup(t);
	const first = Promise.withResolvers<void>();
	const model: AssignmentOptions["model"] = async function* (
		{ input, results },
		signal,
	) {
		if (input.includes(change)) yield { kind: "candidate", text: corrected };
		else if (!results.length) yield { kind: "calls", calls: [action("Iris")] };
		else {
			first.resolve();
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve(), { once: true }),
			);
		}
	};
	const work = env.run(model);
	env.session.requests.deliver = () => {
		throw new Error("Interrupted before delivery.");
	};
	const result = work.start(guide);
	await first.promise;
	work.correct(change);
	await assert.rejects(result, /Interrupted before delivery/);
	env.reopen();
	assert.deepEqual(env.history(), []);
	const restored = await env.run(model).resume();
	assert.equal(restored.outcome, "answered");
	assert.equal(restored.effects, 1);
	env.reopen();
	assert.deepEqual(env.session.transcript()[0].changes, [iris]);
	assert.deepEqual(env.history(), [[guide, change].join("\n"), corrected]);
	assert.equal(env.ledger.length, 1);
});

test("Stop during generation keeps unrelated waiting work on reopen", async (t) => {
	const env = setup(t);
	const ready = Promise.withResolvers<void>();
	const active = env.run(async function* (_, signal) {
		ready.resolve();
		await new Promise<void>((resolve) =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		yield { kind: "candidate", text: obsolete };
	});
	const result = active.start(guide);
	await ready.promise;
	const queued = env.session.requests.add(second);
	active.stop();
	assert.equal((await result).outcome, "cancelled");
	env.reopen();
	assert.equal(env.session.lastTurn()?.status, "cancelled");
	assert.deepEqual(env.session.requests.waiting(), [queued]);
	assert.deepEqual(env.history(), []);
});

test("a new operation identified by the host needs a fresh grant even with identical arguments", async (t) => {
	const env = setup(t);
	const first = Promise.withResolvers<void>();
	const grants: string[] = [];
	env.handler.authorize = (request, signal) => {
		grants.push(request.runId);
		return signal;
	};
	const active = env.run(
		async function* ({ input, results, evidence }, signal) {
			if (!results.length) {
				assert.deepEqual(evidence, []);
				yield { kind: "calls", calls: [action("Iris")] };
			} else if (input.includes("twice"))
				yield { kind: "candidate", text: "Two lines." };
			else {
				first.resolve();
				await new Promise<void>((resolve) =>
					signal.addEventListener("abort", () => resolve(), { once: true }),
				);
			}
		},
		(_, input) => !input.includes("twice"),
	);
	const result = active.start("Add Iris.");
	await first.promise;
	active.correct("Write the line twice.");
	assert.equal((await result).outcome, "answered");
	assert.equal(new Set(grants).size, 2);
	assert.equal(env.ledger.length, 2);
	assert.equal(env.history().at(-1), "Two lines.");
});

for (const repeat of [false, true]) {
	test(`a resumed correction checks a second operation ${repeat ? "with a new grant" : "without repeating a write"}`, async (t) => {
		const env = setup(t);
		const ready = Promise.withResolvers<void>();
		const grants: string[] = [];
		env.handler.authorize = (request, signal) => {
			grants.push(request.call.id);
			return signal;
		};
		const active = env.run(async function* ({ input, results }, signal) {
			if (!input.includes(change)) {
				ready.resolve();
				await new Promise<void>((resolve) =>
					signal.addEventListener("abort", () => resolve(), { once: true }),
				);
			} else if (!results.length) {
				yield { kind: "calls", calls: [action("Iris")] };
			} else throw new Error("Interrupted after writing.");
		});
		const result = active.start(guide);
		await ready.promise;
		active.correct(change);
		await assert.rejects(result, /Interrupted after writing/);
		env.reopen();
		assert.deepEqual(grants, ["a"]);
		const next = env.run(
			async function* ({ results }) {
				if (results.length === 1)
					yield {
						kind: "calls",
						calls: [action("Iris", "again"), action("map", "check")],
					};
				else yield { kind: "candidate", text: corrected };
			},
			() => !repeat,
		);
		assert.equal((await next.resume()).outcome, "answered");
		env.reopen();
		assert.deepEqual(grants, repeat ? ["a", "again", "check"] : ["a", "check"]);
		assert.deepEqual(
			env.ledger.map(({ call }) => call.id),
			grants,
		);
		assert.deepEqual(
			env.session.transcript()[0].changes,
			repeat ? [iris, iris] : [iris],
		);
		assert.deepEqual(env.history(), [[guide, change].join("\n"), corrected]);
	});
}

test("a corrected answer is never published if its trail fact expires during save", async (t) => {
	const env = setup(t);
	const ready = Promise.withResolvers<void>();
	let expired = false;
	const queue = env.session.requests;
	const commit = queue.commit;
	queue.commit = (state, previous, visible) => {
		const saved = commit(state, previous, visible);
		if (saved && !expired && state.current.status === "answered") {
			expired = true;
			env.ledger.length = 0;
		}
		return saved;
	};
	const work = env.run(async function* ({ input, results, evidence }, signal) {
		if (input.includes(change)) {
			yield {
				kind: "candidate",
				text: evidence.length
					? "Expired distance."
					: "Check the trail distance.",
			};
		} else if (!results.length) {
			yield { kind: "calls", calls: [action("map")] };
		} else {
			ready.resolve();
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve(), { once: true }),
			);
		}
	});
	const result = work.start(guide);
	await ready.promise;
	work.correct(change);
	try {
		await result;
	} finally {
		env.reopen();
		assert.ok(!env.history().includes("Expired distance."));
	}
	assert.deepEqual(env.history(), [
		[guide, change].join("\n"),
		"Check the trail distance.",
	]);
});

test("a saved answer can be delivered after interruption without another call", async (t) => {
	const env = setup(t);
	let generations = 0;
	const model: AssignmentOptions["model"] = async function* ({ results }) {
		generations++;
		if (!results.length) yield { kind: "calls", calls: [action("Iris")] };
		else yield { kind: "candidate", text: "Added Iris." };
	};
	env.session.requests.deliver = () => {
		throw new Error("Interrupted before delivery.");
	};
	await assert.rejects(
		env.run(model).start("Add Iris."),
		/Interrupted before delivery/,
	);
	assert.deepEqual(env.history(), []);
	assert.equal(env.ledger.length, 1);
	env.reopen();
	assert.equal((await env.run(model).resume()).outcome, "answered");
	env.reopen();
	assert.equal(generations, 2);
	assert.equal(env.ledger.length, 1);
	assert.deepEqual(env.history(), ["Add Iris.", "Added Iris."]);
});
