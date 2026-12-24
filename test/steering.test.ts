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
	) {
		const { journal, store, requests } = session;
		const recovery = { journal, read: did, handlers: () => [handler] };
		const host = {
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
	const explicit = env.run(async function* ({ results, evidence }) {
		assert.deepEqual(evidence, []);
		if (!results.length) yield { kind: "calls", calls: [action("Iris")] };
		else yield { kind: "candidate", text: "Added another line." };
	});
	await explicit.start("Add Iris again.");
	assert.equal(env.ledger.length, 2);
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
